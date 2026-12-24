// JW1's verdicts, kept pure so test/player-trace.test.mjs can prove each one fails when the
// player misbehaves. The journey only RECORDS snapshots; every pass/fail is decided here.
//
// A snapshot (taken in the page by jw1's probe) is:
//   label         the transport button's aria-label: Play | Pause | Play again | Tap to resume sound
//   pos, dur      the seek bar's value and max (seconds)
//   ctxState      state of the newest AudioContext the page created
//   ctxTime       its currentTime (seconds) — the audio clock itself, not the UI
//   active        AudioBufferSourceNodes started and not yet ended (voices sounding)
//   started       total AudioBufferSourceNode.start() calls so far
//   ctxCount      AudioContexts created so far (#562 rebuilds one after a stuck resume)
//   route         'element' (mix → MediaStream → <audio>, the phone route) | 'destination'
//                 (mix straight to ctx.destination: the silent fallback) | 'none'
//   elSrc, elPaused, elTime   the phone route's <audio>: has a MediaStream, paused, currentTime
//   elMuted, elVolume         that <audio>'s muted flag and volume (null / NaN without one)
//   trackOn       its stream has an audio track that is enabled and live (null without one)
//   peak          max |sample| over the last analyser window on the node feeding that stream
//                 (NaN when there is no element, no feeder or no tap)
//   tapSec        that analyser window in seconds of the context clock (fftSize / sampleRate)
//   at            Date.now() in the page when the snapshot was taken
//
// Phases, in order: play0/play1 (playing, ADVANCE_WAIT_MS apart), paused0/paused1, idle (after
// the idle wait, still paused), resume0/resume1, seek (just after seeking near the end), ended,
// replay0/replay1.

/** Minimum clock movement over the ~1.5 s sample window for "it is playing". */
export const MIN_ADVANCE_SEC = 0.8;
/** Maximum movement for "it is frozen". */
export const MAX_FROZEN_SEC = 0.05;
/** Replay must restart: the first sample after the tap is within this many seconds of 0. */
export const REPLAY_START_MAX_SEC = 2;
/** Resume continues from the paused position: allowed drift either side of it. */
export const RESUME_BACK_SEC = 0.25;
export const RESUME_FWD_SEC = 1.5;
/** The idle step must really idle (jw1 waits 5 s). */
export const IDLE_MIN_MS = 4500;
/** The seek must land at least this far before the end, so the end is reached by playback. */
export const SEEK_LEAD_MIN_SEC = 1.5;
/** Slack allowed between the remaining song length and the AudioContext time it took to play out. */
export const RUNOUT_SLACK_SEC = 0.5;

/** #589: the feeder's signal peak must exceed this (−40 dBFS; the stack's stems peak near 1). */
export const MIN_PEAK = 0.01;
/** #589: the element's volume must be at least this (the app never lowers it: 1). */
export const MIN_EL_VOLUME = 0.5;

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const moved = (a, b, key) => n(b?.[key]) - n(a?.[key]);
const fmt = (s) =>
  s
    ? `label=${s.label} pos=${n(s.pos).toFixed(2)} ctx=${s.ctxState}@${n(s.ctxTime).toFixed(2)} active=${s.active} started=${s.started} route=${s.route} el=${s.elPaused === false ? 'playing' : s.elPaused === true ? 'paused' : 'none'}@${n(s.elTime).toFixed(2)} muted=${s.elMuted} vol=${s.elVolume} track=${s.trackOn} peak=${n(s.peak).toFixed(3)}/${n(s.tapSec).toFixed(2)}s`
    : 'missing';

/** True when both the seek position and the AudioContext clock moved by at least MIN_ADVANCE_SEC. */
export function advancing(a, b) {
  return moved(a, b, 'pos') >= MIN_ADVANCE_SEC && moved(a, b, 'ctxTime') >= MIN_ADVANCE_SEC;
}

/** True when the phone route carries the sound across a and b: mix wired to the <audio>, which plays and advances. */
export function soundingOnPhoneRoute(a, b) {
  return (
    !!a && !!b &&
    b.route === 'element' &&
    b.elSrc === true &&
    a.elPaused === false && b.elPaused === false &&
    moved(a, b, 'elTime') >= MIN_ADVANCE_SEC
  );
}

/** One snapshot of the phone route's element is open: unmuted, volume up, an enabled live track. */
export function elementAudible(s) {
  return s?.elMuted === false && n(s.elVolume) >= MIN_EL_VOLUME && s.trackOn === true;
}

/**
 * #589: the phone route is audible across a and b. The element is open at both samples. The
 * signal level is judged at b ONLY: a's analyser window can still hold audio from before the
 * tap (at Replay it holds the song's tail), so a's peak is ignored on purpose. b's window must
 * be fresh: the context clock moved at least one window (b.tapSec) since a, which itself is
 * after the tap. Then b's peak must exceed MIN_PEAK.
 */
export function audibleBetween(a, b) {
  return (
    elementAudible(a) && elementAudible(b) &&
    n(b?.tapSec) > 0 && moved(a, b, 'ctxTime') >= n(b?.tapSec) &&
    n(b?.peak) > MIN_PEAK
  );
}

/**
 * True when the player is truthfully playing across a and b: Pause shown on both (so never
 * "Tap to resume sound", #562's blocked state), clocks moving, running context, voices on, and
 * the phone route's <audio> element playing the mix.
 */
export function playingBetween(a, b) {
  return (
    !!a && !!b &&
    a.label === 'Pause' && b.label === 'Pause' &&
    b.ctxState === 'running' &&
    n(b.active) > 0 &&
    advancing(a, b) &&
    soundingOnPhoneRoute(a, b)
  );
}

/** The engine that actually launched must be the one asked for. */
export function engineCheck(expected, ran = {}) {
  const name = ran?.name ?? null;
  return {
    name: `engine: the browser that ran is ${expected}`,
    ok: typeof expected === 'string' && name === expected,
    detail: `asked=${expected} ran=${name ?? 'none'} ${ran?.version ?? ''}`.trim(),
  };
}

/** Returns [{ name, ok, detail }] for the whole trace. A missing phase fails its checks. */
export function judgePlayerTrace(t = {}) {
  const out = [];
  const check = (name, ok, detail) => out.push({ name, ok: !!ok, detail });

  check('Play: transport says Pause, the position AND the AudioContext clock advance, voices start, the phone-route <audio> plays',
    playingBetween(t.play0, t.play1), `${fmt(t.play0)} → ${fmt(t.play1)}`);

  check('Play: the phone route is audible — <audio> unmuted with volume up, track enabled, signal peak above the floor (#589)',
    audibleBetween(t.play0, t.play1), `${fmt(t.play0)} → ${fmt(t.play1)}`);

  const pausedFrozen = !!t.paused0 && !!t.paused1 && Math.abs(moved(t.paused0, t.paused1, 'pos')) <= MAX_FROZEN_SEC;
  check('Pause: transport says Play, the position stops, no voice is left sounding',
    t.paused1?.label === 'Play' && pausedFrozen && n(t.paused1?.active) === 0, `${fmt(t.paused0)} → ${fmt(t.paused1)}`);

  const idled = moved(t.paused1, t.idle, 'at');
  check('Idle while paused (≥ 4.5 s): nothing moves on its own, the button still offers Play',
    !!t.idle && t.idle.label === 'Play' && Math.abs(moved(t.paused1, t.idle, 'pos')) <= MAX_FROZEN_SEC && n(t.idle.active) === 0 && idled >= IDLE_MIN_MS,
    `idled ${idled} ms; ${fmt(t.idle)}`);

  const from = n(t.paused1?.pos);
  const r0 = n(t.resume0?.pos);
  check('Resume after idle: continues from the paused position (not from 0), with new voices',
    r0 >= from - RESUME_BACK_SEC && r0 <= from + RESUME_FWD_SEC && n(t.resume0?.started) > n(t.idle?.started),
    `paused at ${from.toFixed(2)}; ${fmt(t.resume0)}`);
  check('Resume after idle: truly playing on the phone route (never a silent "Pause" — #562)',
    playingBetween(t.resume0, t.resume1), `${fmt(t.resume0)} → ${fmt(t.resume1)}`);
  check('Resume after idle: the phone route is audible — unmuted, volume up, track enabled, signal peak (#589)',
    audibleBetween(t.resume0, t.resume1), `${fmt(t.resume0)} → ${fmt(t.resume1)}`);

  const remaining = n(t.seek?.dur) - n(t.seek?.pos);
  const ranFor = moved(t.seek, t.ended, 'ctxTime');
  check('Play to the end: the seek lands before the end and the song runs out on its own clock',
    t.seek?.label === 'Pause' && remaining >= SEEK_LEAD_MIN_SEC && ranFor >= remaining - RUNOUT_SLACK_SEC,
    `remaining ${remaining.toFixed(2)} s after the seek, AudioContext ran ${ranFor.toFixed(2)} s; ${fmt(t.seek)}`);
  check('Play to the end: the transport offers Replay, at the end, with no voice left',
    !!t.ended && t.ended.label === 'Play again' && n(t.ended.pos) >= n(t.ended.dur) - 0.5 && n(t.ended.active) === 0,
    `${fmt(t.ended)} dur=${n(t.ended?.dur).toFixed(2)}`);

  check('Replay after the end restarts from the top with new voices (#545)',
    n(t.replay0?.pos) <= REPLAY_START_MAX_SEC && n(t.replay0?.started) > n(t.ended?.started),
    fmt(t.replay0));
  check('Replay after the end: truly playing — Pause, clocks advance, the phone-route <audio> plays (#545)',
    playingBetween(t.replay0, t.replay1), `${fmt(t.replay0)} → ${fmt(t.replay1)}`);
  check('Replay after the end: the phone route is audible — unmuted, volume up, track enabled, signal peak (#589)',
    audibleBetween(t.replay0, t.replay1), `${fmt(t.replay0)} → ${fmt(t.replay1)}`);

  return out;
}
