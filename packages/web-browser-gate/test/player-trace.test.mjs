// T1a: JW1's verdicts (journeys/player-trace.mjs). Each check must FAIL on the misbehaviour it
// names — including the #545 shapes (Replay that does nothing; Replay with the phone-route
// <audio> left paused) and #562's silent "Pause" over a frozen AudioContext.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  advancing,
  elementAudible,
  audibleBetween,
  engineCheck,
  IDLE_MIN_MS,
  judgePlayerTrace,
  MAX_FROZEN_SEC,
  MIN_EL_VOLUME,
  MIN_PEAK,
  playingBetween,
  RESUME_FWD_SEC,
  soundingOnPhoneRoute,
} from '../journeys/player-trace.mjs';

const S = (o) => ({
  at: 0, label: 'Pause', pos: 0, dur: 40, ctxState: 'running', ctxTime: 0, active: 6, started: 6, ctxCount: 1,
  route: 'element', elSrc: true, elPaused: false, elTime: 0, elMuted: false, elVolume: 1, trackOn: true, peak: 1.23, tapSec: 0.68, ...o, // #589 values from the local run
});
// The real Chromium trace from the T1a R2 local run, rounded.
const GOOD = () => ({
  play0: S({ at: 0, pos: 0.26, ctxTime: 2.93, elTime: 0.32 }),
  play1: S({ at: 1500, pos: 1.77, ctxTime: 4.44, elTime: 1.83 }),
  paused0: S({ at: 2300, label: 'Play', pos: 1.99, ctxTime: 4.97, active: 0, elPaused: true, elTime: 2.03 }),
  paused1: S({ at: 3300, label: 'Play', pos: 1.99, ctxTime: 5.97, active: 0, elPaused: true, elTime: 2.03 }),
  idle: S({ at: 8304, label: 'Play', pos: 1.99, ctxTime: 10.98, active: 0, elPaused: true, elTime: 2.03 }),
  resume0: S({ at: 8700, pos: 2.25, ctxTime: 11.33, started: 12, elTime: 2.35 }),
  resume1: S({ at: 10200, pos: 3.75, ctxTime: 12.84, started: 12, elTime: 3.86 }),
  seek: S({ at: 10210, pos: 37, ctxTime: 12.85, started: 12, elTime: 3.87 }),
  ended: S({ at: 14100, label: 'Play again', pos: 40, ctxTime: 16.66, active: 0, started: 18, elPaused: true, elTime: 7.06 }),
  replay0: S({ at: 14600, pos: 0.24, ctxTime: 17.14, started: 24, elTime: 7.37 }),
  replay1: S({ at: 16100, pos: 1.76, ctxTime: 18.65, started: 24, elTime: 8.88 }),
});
const CHECKS = 12;
const failing = (t) => judgePlayerTrace(t).filter((r) => !r.ok).map((r) => r.name);
/** Exactly the checks matching `re` fail (at least one). */
const only = (t, re) => {
  const f = failing(t);
  assert.ok(f.length > 0, 'expected a failure');
  for (const name of f) assert.match(name, re, `unexpected failing check: ${name}`);
};
const passes = (t) => assert.deepEqual(failing(t), []);

test(`the real local trace passes every check (${CHECKS} checks)`, () => {
  const r = judgePlayerTrace(GOOD());
  assert.equal(r.length, CHECKS);
  passes(GOOD());
});

test('an empty trace fails every check (a journey that aborted early never passes)', () => {
  assert.equal(judgePlayerTrace({}).filter((x) => x.ok).length, 0);
  assert.equal(judgePlayerTrace().length, CHECKS);
  assert.equal(judgePlayerTrace().every((x) => !x.ok), true);
});

test('advancing needs BOTH the seek position and the AudioContext clock to move ≥ 0.8 s', () => {
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 0.8, ctxTime: 0.8 })), true);
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 0.79, ctxTime: 2 })), false);
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 2, ctxTime: 0.79 })), false);
  assert.equal(advancing(S({ pos: 2, ctxTime: 2 }), S({ pos: 0, ctxTime: 0 })), false, 'backwards is not advancing');
  assert.equal(advancing(S({ pos: NaN }), S({ pos: 5, ctxTime: 5 })), false);
});

test('soundingOnPhoneRoute: mix wired to the <audio>, which has a stream, plays and advances ≥ 0.8 s', () => {
  const a = S({ elTime: 0 });
  const b = S({ elTime: 0.8 });
  assert.equal(soundingOnPhoneRoute(a, b), true);
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.79 })), false, 'element clock frozen');
  assert.equal(soundingOnPhoneRoute(S({ elPaused: true }), b), false, 'paused at the first sample');
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.8, elPaused: true })), false, 'paused at the second sample');
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.8, elPaused: null })), false, 'no element');
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.8, elSrc: false })), false, 'no MediaStream on the element');
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.8, route: 'destination' })), false, 'silent fallback to ctx.destination');
  assert.equal(soundingOnPhoneRoute(a, S({ elTime: 0.8, route: 'none' })), false);
  assert.equal(soundingOnPhoneRoute(null, b), false);
  assert.equal(soundingOnPhoneRoute(a, undefined), false);
});

test('playingBetween: Pause on both, running context, voices on, advancing, phone route sounding', () => {
  const a = S({ pos: 0, ctxTime: 0, elTime: 0 });
  const b = S({ pos: 1.5, ctxTime: 1.5, elTime: 1.5 });
  assert.equal(playingBetween(a, b), true);
  assert.equal(playingBetween(S({ ...a, label: 'Play' }), b), false);
  assert.equal(playingBetween(a, S({ ...b, label: 'Play again' })), false);
  assert.equal(playingBetween(a, S({ ...b, label: 'Tap to resume sound' })), false);
  assert.equal(playingBetween(a, S({ ...b, ctxState: 'interrupted' })), false);
  assert.equal(playingBetween(a, S({ ...b, ctxState: 'suspended' })), false);
  assert.equal(playingBetween(a, S({ ...b, active: 0 })), false);
  assert.equal(playingBetween(a, S({ ...b, elPaused: true })), false);
  assert.equal(playingBetween(a, S({ ...b, route: 'destination' })), false);
  assert.equal(playingBetween(null, b), false);
  assert.equal(playingBetween(a, undefined), false);
});

test('Play check: each wrong term at Play fails it — frozen clock, label, context state, no voice, silent element', () => {
  const variants = [
    { play1: { pos: 0.26, ctxTime: 2.93, elTime: 0.32 } },
    { play0: { label: 'Play' } },
    { play1: { label: 'Tap to resume sound' } },
    { play1: { ctxState: 'suspended' } },
    { play1: { ctxState: 'interrupted' } },
    { play1: { active: 0 } },
    { play0: { elPaused: true } },
    { play1: { elTime: 0.32 } },
    { play1: { route: 'destination' } },
  ];
  for (const v of variants) {
    const t = GOOD();
    for (const [k, patch] of Object.entries(v)) t[k] = { ...t[k], ...patch };
    only(t, /^Play:/);
  }
});

test('Pause that keeps playing, leaves a voice sounding, or still says Pause fails the Pause check', () => {
  const t = GOOD();
  t.paused1 = { ...t.paused1, pos: 3.2 };
  t.idle = { ...t.idle, pos: 3.2 };
  t.resume0 = { ...t.resume0, pos: 3.4 };
  t.resume1 = { ...t.resume1, pos: 4.9 };
  only(t, /^Pause:/);
  const u = GOOD();
  u.paused1 = { ...u.paused1, active: 1 };
  only(u, /^Pause:/);
  const w = GOOD();
  w.paused1 = { ...w.paused1, label: 'Pause' };
  only(w, /^Pause:/);
});

test('MAX_FROZEN boundary: drift of ≤ 0.05 s while paused is still "frozen", 0.06 s is not', () => {
  assert.equal(MAX_FROZEN_SEC, 0.05);
  const ok = GOOD();
  ok.paused1 = { ...ok.paused1, pos: 1.99 + 0.04 };
  ok.idle = { ...ok.idle, pos: 1.99 + 0.04 };
  passes(ok);
  const bad = GOOD();
  bad.paused1 = { ...bad.paused1, pos: 1.99 + 0.06 };
  bad.idle = { ...bad.idle, pos: 1.99 + 0.06 };
  only(bad, /^Pause:/);
});

test('Idle: moving, a voice left sounding, a changed button, or too short an idle fails the Idle check', () => {
  const moved = GOOD();
  moved.idle = { ...moved.idle, pos: 2.5 };
  assert.ok(failing(moved).some((n) => /^Idle/.test(n)));
  const voice = GOOD();
  voice.idle = { ...voice.idle, active: 1 };
  only(voice, /^Idle/);
  const label = GOOD();
  label.idle = { ...label.idle, label: 'Tap to resume sound' };
  only(label, /^Idle/);
  const short = GOOD();
  short.idle = { ...short.idle, at: short.paused1.at + 50 };
  only(short, /^Idle/);
  assert.equal(IDLE_MIN_MS, 4500);
  const edge = GOOD();
  edge.idle = { ...edge.idle, at: edge.paused1.at + IDLE_MIN_MS };
  passes(edge);
  const under = GOOD();
  under.idle = { ...under.idle, at: under.paused1.at + IDLE_MIN_MS - 1 };
  only(under, /^Idle/);
});

test('resume that restarts from 0, jumps ahead, or starts no new voice fails the resume-position check', () => {
  const t = GOOD();
  t.resume0 = { ...t.resume0, pos: 0.3 };
  t.resume1 = { ...t.resume1, pos: 1.8 };
  only(t, /^Resume after idle: continues/);
  const u = GOOD();
  u.resume0 = { ...u.resume0, pos: 5 };
  u.resume1 = { ...u.resume1, pos: 6.5 };
  only(u, /^Resume after idle: continues/);
  const w = GOOD();
  w.resume0 = { ...w.resume0, started: 6 };
  only(w, /^Resume after idle: continues/);
});

test('resume window edges: paused − 0.25 s and paused + 1.5 s pass; just outside each fails', () => {
  assert.equal(RESUME_FWD_SEC, 1.5);
  const at = (p) => {
    const t = GOOD();
    t.resume0 = { ...t.resume0, pos: p };
    t.resume1 = { ...t.resume1, pos: p + 1.5 };
    return t;
  };
  passes(at(1.99 - 0.25));
  passes(at(1.99 + 1.2));
  passes(at(1.99 + 1.5));
  only(at(1.99 - 0.26), /^Resume after idle: continues/);
  only(at(1.99 + 1.51), /^Resume after idle: continues/);
});

test('#562 shape: resume says Pause over a frozen / interrupted context, or the element stays paused → resume-playing fails', () => {
  const t = GOOD();
  t.resume1 = { ...t.resume1, pos: 2.25, ctxTime: 11.33, ctxState: 'interrupted' };
  only(t, /^Resume after idle: (truly playing|the phone route is audible)/); // a frozen clock is also no fresh level
  const u = GOOD();
  u.resume1 = { ...u.resume1, label: 'Tap to resume sound' };
  only(u, /^Resume after idle: truly playing/);
  const el = GOOD();
  el.resume0 = { ...el.resume0, elPaused: true, elTime: 2.03 };
  el.resume1 = { ...el.resume1, elPaused: true, elTime: 2.03 };
  only(el, /^Resume after idle: truly playing/);
});

test('run-out: a seek that lands at (or within 1.5 s of) the end, or an end reached without playing, fails', () => {
  const atEnd = GOOD();
  atEnd.seek = { ...atEnd.seek, pos: 40 };
  only(atEnd, /^Play to the end: the seek lands/);
  const near = GOOD();
  near.seek = { ...near.seek, pos: 38.6 };
  only(near, /^Play to the end: the seek lands/);
  const edge = GOOD();
  edge.seek = { ...edge.seek, pos: 38.5 };
  passes(edge);
  const jumped = GOOD(); // Replay shown, but the AudioContext barely ran after the seek
  jumped.ended = { ...jumped.ended, ctxTime: jumped.seek.ctxTime + 1 };
  only(jumped, /^Play to the end: the seek lands/);
  const replaySeek = GOOD();
  replaySeek.seek = { ...replaySeek.seek, label: 'Play again' };
  only(replaySeek, /^Play to the end: the seek lands/);
  const slack = GOOD();
  slack.ended = { ...slack.ended, ctxTime: slack.seek.ctxTime + 3 - 0.5 };
  passes(slack);
  const under = GOOD();
  under.ended = { ...under.ended, ctxTime: slack.seek.ctxTime + 3 - 0.51 };
  only(under, /^Play to the end: the seek lands/);
});

test('not reaching the end (no Replay, short of the end, or voices left) fails the end check', () => {
  for (const patch of [{ label: 'Play' }, { label: 'Pause' }, { pos: 39 }, { active: 2 }]) {
    const t = GOOD();
    t.ended = { ...t.ended, ...patch };
    only(t, /^Play to the end: the transport offers Replay/);
  }
  const edge = GOOD();
  edge.ended = { ...edge.ended, pos: 39.5 };
  passes(edge);
});

test('#545 shape: Replay after the end does nothing → both replay checks fail', () => {
  const t = GOOD();
  const stuck = { ...t.ended }; // label Replay, pos 40, no new voices
  t.replay0 = stuck;
  t.replay1 = { ...stuck, ctxTime: stuck.ctxTime + 1.5 };
  const f = failing(t);
  assert.ok(f.some((n) => /^Replay after the end restarts/.test(n)));
  assert.ok(f.some((n) => /^Replay after the end: truly playing/.test(n)));
  for (const n of f) assert.match(n, /^Replay after the end/);
});

test('#545 element shape: Replay restarts the engine but the phone-route <audio> stays paused → fails', () => {
  const t = GOOD();
  t.replay0 = { ...t.replay0, elPaused: true, elTime: 7.06 };
  t.replay1 = { ...t.replay1, elPaused: true, elTime: 7.06 };
  only(t, /^Replay after the end: truly playing/);
});

test('Replay that plays from where it was, starts no voice, or is silent fails a replay check', () => {
  const far = GOOD();
  far.replay0 = { ...far.replay0, pos: 2.1 };
  far.replay1 = { ...far.replay1, pos: 3.6 };
  only(far, /^Replay after the end restarts/);
  const noVoice = GOOD();
  noVoice.replay0 = { ...noVoice.replay0, started: 18 };
  only(noVoice, /^Replay after the end restarts/);
  const silent = GOOD();
  silent.replay1 = { ...silent.replay1, pos: 0.24, ctxTime: 17.14 };
  only(silent, /^Replay after the end: (truly playing|the phone route is audible)/); // frozen clock: no fresh level either
  const blocked = GOOD();
  blocked.replay1 = { ...blocked.replay1, label: 'Tap to resume sound' };
  only(blocked, /^Replay after the end: truly playing/);
  const edge = GOOD();
  edge.replay0 = { ...edge.replay0, pos: 2 };
  edge.replay1 = { ...edge.replay1, pos: 3.5 };
  passes(edge);
});

test('engineCheck: passes only when the launched browser is the one asked for', () => {
  assert.equal(engineCheck('webkit', { name: 'webkit', version: '26.0' }).ok, true);
  assert.match(engineCheck('webkit', { name: 'webkit', version: '26.0' }).detail, /ran=webkit 26\.0/);
  assert.equal(engineCheck('webkit', { name: 'chromium', version: '158' }).ok, false);
  assert.equal(engineCheck('chromium', { name: 'chromium' }).ok, true);
  assert.equal(engineCheck('webkit', {}).ok, false);
  assert.equal(engineCheck('webkit').ok, false);
  assert.equal(engineCheck('webkit', null).ok, false);
  assert.equal(engineCheck(undefined, { name: undefined }).ok, false);
  assert.match(engineCheck('webkit', { name: 'webkit' }).name, /webkit/);
});

test('jw1 wiring: engine check first, every verdict recorded, real audio probed, waits bounded, idle and lead pinned', () => {
  const src = readFileSync(new URL('../journeys/jw1-player-ios.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ engineCheck, judgePlayerTrace \} from '\.\/player-trace\.mjs';/);
  assert.match(src, /for \(const r of judgePlayerTrace\(t\)\) j\.check\(r\.name, r\.ok, r\.detail\);/);
  assert.match(src, /const ran = \{ name: browser\.browserType\(\)\.name\(\), version: browser\.version\(\) \};/);
  assert.match(src, /const ec = engineCheck\(ENGINE, ran\);\n\s+j\.check\(ec\.name, ec\.ok, ec\.detail\);/);
  assert.match(src, /await ctx\.addInitScript\(AUDIO_PROBE\);/);
  assert.match(src, /const snap = \(page\) => page\.evaluate\(SNAPSHOT\);/);
  assert.match(src, /newContext\(\{ iphone: true \}\)/);
  // the uncached signed-out player route (/demo/<id> reads a cached demo list: a fresh demo 404s)
  assert.match(src, /await page\.goto\(`\/jobs\/\$\{demoId\}`\);/);
  assert.doesNotMatch(src, /page\.goto\(`\/demo\//);
  for (const phase of ['play0', 'play1', 'paused0', 'paused1', 'idle', 'resume0', 'resume1', 'seek', 'ended', 'replay0', 'replay1']) {
    assert.match(src, new RegExp(`t\\.${phase} = await snap\\(page\\);`), phase);
  }
  assert.match(src, /export const IDLE_MS = 5000;/);
  assert.match(src, /export const END_LEAD_SEC = 3;/);
  assert.match(src, /const target = Math\.max\(0, dur - END_LEAD_SEC\);\n\s+await seekTo\(page, target\);/);
  assert.match(src, /await sleep\(IDLE_MS\);/);
  assert.equal((src.match(/await waitLabel\(page, 'Pause'\);/g) ?? []).length, 3, 'Play, resume, Replay each wait for Pause');
  assert.equal((src.match(/await waitLabel\(page, 'Play'\);/g) ?? []).length, 1);
  // #589: the second sample of each pair is ADVANCE_WAIT_MS (1.5 s) after the first; the tap
  // window is 16384 samples (0.68 s at 24 kHz), so the judge's freshness term has ~2x margin.
  assert.match(src, /const ADVANCE_WAIT_MS = 1500;/);
  assert.match(src, /const TAP_FFT = 16384;/);
  // Both catch blocks record a FAIL; never 'info' (an abort must not read as NOT RUN).
  assert.match(src, /j\.step\('aborted', 'fail',/);
  assert.match(src, /j\.step\('journey aborted', 'fail',/);
});

// ─── #589: the phone route must be AUDIBLE, not only "playing" ─────────────────────────────

test('#589 thresholds are pinned: peak floor 0.01 (−40 dBFS), element volume ≥ 0.5', () => {
  assert.equal(MIN_PEAK, 0.01);
  assert.equal(MIN_EL_VOLUME, 0.5);
});

test('elementAudible: every term — unmuted, volume ≥ 0.5, an enabled live track — and its boundary', () => {
  assert.equal(elementAudible(S()), true);
  assert.equal(elementAudible(S({ elMuted: true })), false, 'muted <audio>');
  assert.equal(elementAudible(S({ elMuted: null })), false, 'no element: muted unknown');
  assert.equal(elementAudible(S({ elMuted: undefined })), false, 'muted not read');
  assert.equal(elementAudible(S({ elVolume: 0 })), false, 'volume 0');
  assert.equal(elementAudible(S({ elVolume: 0.49 })), false, 'volume just under the floor');
  assert.equal(elementAudible(S({ elVolume: 0.5 })), true, 'volume at the floor');
  assert.equal(elementAudible(S({ elVolume: NaN })), false, 'volume not read');
  assert.equal(elementAudible(S({ elVolume: undefined })), false);
  assert.equal(elementAudible(S({ elVolume: Infinity })), false, 'a non-finite volume is not a reading');
  assert.equal(elementAudible(S({ elVolume: '1' })), false, 'only a number counts');
  assert.equal(elementAudible(S({ trackOn: false })), false, 'track disabled / ended');
  assert.equal(elementAudible(S({ trackOn: null })), false, 'no track read');
  assert.equal(elementAudible(S({ trackOn: 1 })), false, 'only a real true counts');
  assert.equal(elementAudible(S({ peak: 0 })), true, 'the level is not judged per sample');
  assert.equal(elementAudible(null), false);
  assert.equal(elementAudible(undefined), false);
});

// a, then b one ADVANCE_WAIT later (1.5 s of context time), window 0.68 s.
const A = (o) => S({ ctxTime: 10, ...o });
const B = (o) => S({ ctxTime: 11.5, ...o });

test('audibleBetween: element open at BOTH samples; the level is judged at b only (a may be stale)', () => {
  assert.equal(audibleBetween(A(), B()), true);
  assert.equal(audibleBetween(A({ peak: 0 }), B()), true, "a's peak is ignored on purpose: its window can predate the tap");
  assert.equal(audibleBetween(A({ peak: NaN, tapSec: NaN }), B()), true);
  for (const k of [{ elMuted: true }, { elVolume: 0 }, { trackOn: false }]) {
    assert.equal(audibleBetween(A(k), B()), false, `a ${JSON.stringify(k)}`);
    assert.equal(audibleBetween(A(), B(k)), false, `b ${JSON.stringify(k)}`);
  }
  assert.equal(audibleBetween(A(), null), false);
  assert.equal(audibleBetween(undefined, B()), false);
});

test("audibleBetween: b's peak must be a finite number strictly above 0.01", () => {
  assert.equal(audibleBetween(A(), B({ peak: 0 })), false, 'bus gain 0: no signal');
  assert.equal(audibleBetween(A(), B({ peak: 0.01 })), false, 'peak AT the floor is not above it');
  assert.equal(audibleBetween(A(), B({ peak: 0.0101 })), true, 'just above the floor');
  assert.equal(audibleBetween(A(), B({ peak: NaN })), false, 'no analyser tap (vacuity guard)');
  assert.equal(audibleBetween(A(), B({ peak: undefined })), false, 'peak not read');
  assert.equal(audibleBetween(A(), B({ peak: Infinity })), false, 'a non-finite peak is not a reading');
});

test("audibleBetween: b's window must be fresh — context clock moved ≥ b.tapSec since a — and tapSec must be read", () => {
  assert.equal(audibleBetween(A(), B({ tapSec: 1.5 })), true, 'moved exactly one window');
  assert.equal(audibleBetween(A(), B({ tapSec: 1.51 })), false, 'window longer than the time since a: may hold pre-tap audio');
  assert.equal(audibleBetween(A(), B({ ctxTime: 10.6 })), false, 'a stalled audio thread (0.6 s of context time)');
  assert.equal(audibleBetween(A({ ctxTime: NaN }), B()), false);
  assert.equal(audibleBetween(A(), B({ ctxTime: NaN })), false);
  assert.equal(audibleBetween(A({ tapSec: 9 }), B()), true, "a's own tapSec plays no part");
  assert.equal(audibleBetween(A(), B({ tapSec: NaN })), false, 'tapSec not read');
  assert.equal(audibleBetween(A(), B({ tapSec: undefined })), false);
  assert.equal(audibleBetween(A(), B({ tapSec: 0 })), false, 'a zero window is no window');
  assert.equal(audibleBetween(A(), B({ tapSec: -1 })), false);
  assert.equal(audibleBetween(A(), B({ tapSec: Infinity })), false);
});

// The silent-phone app mutants of #589, at each of the three points: the element terms at either
// sample, the level at the second sample (the first sample's level is not judged).
const SILENT_EL = { muted: { elMuted: true }, volume0: { elVolume: 0 }, trackDisabled: { trackOn: false } };
const SILENT_LEVEL = { busGain0: { peak: 0 }, noTap: { peak: NaN, tapSec: NaN }, staleWindow: { tapSec: 2 } };
for (const [point, a, b, re] of [
  ['Play', 'play0', 'play1', /^Play: the phone route is audible/],
  ['Resume', 'resume0', 'resume1', /^Resume after idle: the phone route is audible/],
  ['Replay', 'replay0', 'replay1', /^Replay after the end: the phone route is audible/],
]) {
  test(`#589 ${point}: muted, volume 0, track disabled, bus gain 0, no tap or a stale window fail ONLY the ${point} audible check`, () => {
    const cases = [
      ...Object.entries(SILENT_EL).flatMap(([name, p]) => [[name, a, p], [name, b, p]]),
      ...Object.entries(SILENT_LEVEL).map(([name, p]) => [name, b, p]),
    ];
    for (const [name, k, patch] of cases) {
      const t = GOOD();
      t[k] = { ...t[k], ...patch };
      only(t, re);
      assert.ok(failing(t).length === 1, `${name}@${k}`);
    }
    const stale = GOOD(); // the first sample's window still holds the previous audio: not judged
    stale[a] = { ...stale[a], peak: 0 };
    passes(stale);
  });
}

test('#589 Replay (fable L3): the first sample still holds the song tail, the bus is already silent → red', () => {
  const t = GOOD();
  t.replay0 = { ...t.replay0, peak: 1.012 };
  t.replay1 = { ...t.replay1, peak: 0 };
  only(t, /^Replay after the end: the phone route is audible/);
});

test('#589: the audible checks look only at Play/Resume/Replay samples (paused, idle and ended samples are not judged for level)', () => {
  const t = GOOD();
  for (const k of ['paused0', 'paused1', 'idle', 'ended']) t[k] = { ...t[k], elMuted: true, elVolume: 0, trackOn: false, peak: 0 };
  passes(t);
});
