// JW1's verdicts, kept pure so test/player-trace.test.mjs can prove each one fails when the
// player misbehaves. The journey only RECORDS snapshots; every pass/fail is decided here.
//
// A snapshot (taken in the page by jw1's probe) is:
//   label         the transport button's aria-label: Play | Pause | Replay | Tap to resume sound
//   pos, dur      the seek bar's value and max (seconds)
//   ctxState      state of the newest AudioContext the page created
//   ctxTime       its currentTime (seconds) — the audio clock itself, not the UI
//   active        AudioBufferSourceNodes started and not yet ended (voices sounding)
//   started       total AudioBufferSourceNode.start() calls so far
//   ctxCount      AudioContexts created so far (#562 rebuilds one after a stuck resume)
//
// Phases, in order: play0/play1 (playing, ADVANCE_WAIT_MS apart), paused0/paused1, idle (after
// the idle wait, still paused), resume0/resume1, ended, replay0/replay1.

/** Minimum clock movement over the ~1.5 s sample window for "it is playing". */
export const MIN_ADVANCE_SEC = 0.8;
/** Maximum movement for "it is frozen". */
export const MAX_FROZEN_SEC = 0.05;
/** Replay must restart: the first sample after the tap is within this many seconds of 0. */
export const REPLAY_START_MAX_SEC = 2;
/** Resume continues from the paused position: allowed drift either side of it. */
export const RESUME_BACK_SEC = 0.25;
export const RESUME_FWD_SEC = 1.5;

const BLOCKED = 'Tap to resume sound';
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
const moved = (a, b, key) => n(b?.[key]) - n(a?.[key]);
const fmt = (s) => (s ? `label=${s.label} pos=${n(s.pos).toFixed(2)} ctx=${s.ctxState}@${n(s.ctxTime).toFixed(2)} active=${s.active} started=${s.started}` : 'missing');

/** True when both the seek position and the AudioContext clock moved by at least MIN_ADVANCE_SEC. */
export function advancing(a, b) {
  return moved(a, b, 'pos') >= MIN_ADVANCE_SEC && moved(a, b, 'ctxTime') >= MIN_ADVANCE_SEC;
}

/** True when the player is truthfully playing across a and b: Pause shown, clocks moving, running context, voices on. */
export function playingBetween(a, b) {
  return (
    !!a && !!b &&
    a.label === 'Pause' && b.label === 'Pause' &&
    b.ctxState === 'running' &&
    n(b.active) > 0 &&
    advancing(a, b)
  );
}

/** Returns [{ name, ok, detail }] for the whole trace. A missing phase fails its checks. */
export function judgePlayerTrace(t = {}) {
  const out = [];
  const check = (name, ok, detail) => out.push({ name, ok: !!ok, detail });

  check('Play: transport says Pause, the position AND the AudioContext clock advance, voices sound',
    playingBetween(t.play0, t.play1), `${fmt(t.play0)} → ${fmt(t.play1)}`);

  const pausedFrozen = !!t.paused0 && !!t.paused1 && Math.abs(moved(t.paused0, t.paused1, 'pos')) <= MAX_FROZEN_SEC;
  check('Pause: transport says Play, the position stops, no voice is left sounding',
    t.paused1?.label === 'Play' && pausedFrozen && n(t.paused1?.active) === 0, `${fmt(t.paused0)} → ${fmt(t.paused1)}`);

  check('Idle while paused: nothing moves on its own, the button still offers Play',
    !!t.idle && t.idle.label === 'Play' && Math.abs(moved(t.paused1, t.idle, 'pos')) <= MAX_FROZEN_SEC && n(t.idle.active) === 0,
    fmt(t.idle));

  const from = n(t.paused1?.pos);
  const r0 = n(t.resume0?.pos);
  check('Resume after idle: continues from the paused position (not from 0), with new voices',
    r0 >= from - RESUME_BACK_SEC && r0 <= from + RESUME_FWD_SEC && n(t.resume0?.started) > n(t.idle?.started),
    `paused at ${from.toFixed(2)}; ${fmt(t.resume0)}`);
  check('Resume after idle: truly playing (never a silent "Pause" over a frozen clock — #562)',
    playingBetween(t.resume0, t.resume1) && t.resume1?.label !== BLOCKED, `${fmt(t.resume0)} → ${fmt(t.resume1)}`);

  check('Play to the end: the transport offers Replay, at the end, with no voice left',
    !!t.ended && t.ended.label === 'Replay' && n(t.ended.pos) >= n(t.ended.dur) - 0.5 && n(t.ended.active) === 0,
    `${fmt(t.ended)} dur=${n(t.ended?.dur).toFixed(2)}`);

  check('Replay after the end restarts from the top with new voices (#545)',
    n(t.replay0?.pos) <= REPLAY_START_MAX_SEC && n(t.replay0?.started) > n(t.ended?.started),
    fmt(t.replay0));
  check('Replay after the end: truly playing — Pause, position and AudioContext clock advance (#545)',
    playingBetween(t.replay0, t.replay1) && t.replay1?.label !== BLOCKED, `${fmt(t.replay0)} → ${fmt(t.replay1)}`);

  return out;
}
