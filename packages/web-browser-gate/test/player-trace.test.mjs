// T1a: JW1's verdicts (journeys/player-trace.mjs). Each check must FAIL on the misbehaviour it
// names — including the #545 shapes: Replay that does nothing, and a silent "Pause" over a
// frozen AudioContext (#562).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { advancing, judgePlayerTrace, playingBetween } from '../journeys/player-trace.mjs';

const S = (o) => ({ label: 'Pause', pos: 0, dur: 40, ctxState: 'running', ctxTime: 0, active: 6, started: 6, ctxCount: 1, ...o });
// The real Chromium trace from the T1a local run, rounded.
const GOOD = () => ({
  play0: S({ pos: 0.37, ctxTime: 1.72 }),
  play1: S({ pos: 1.88, ctxTime: 3.24 }),
  paused0: S({ label: 'Play', pos: 2.18, ctxTime: 4.04, active: 0 }),
  paused1: S({ label: 'Play', pos: 2.18, ctxTime: 5.05, active: 0 }),
  idle: S({ label: 'Play', pos: 2.18, ctxTime: 10.04, active: 0 }),
  resume0: S({ pos: 2.52, ctxTime: 10.49, started: 12 }),
  resume1: S({ pos: 4.02, ctxTime: 11.99, started: 12 }),
  ended: S({ label: 'Replay', pos: 40, ctxTime: 15.82, active: 0, started: 18 }),
  replay0: S({ pos: 0.33, ctxTime: 16.39, started: 24 }),
  replay1: S({ pos: 1.87, ctxTime: 17.9, started: 24 }),
});
const verdicts = (t) => Object.fromEntries(judgePlayerTrace(t).map((r) => [r.name, r.ok]));
const failing = (t) => judgePlayerTrace(t).filter((r) => !r.ok).map((r) => r.name);
const only = (t, re) => {
  const f = failing(t);
  assert.ok(f.length > 0, 'expected a failure');
  for (const name of f) assert.match(name, re, `unexpected failing check: ${name}`);
};

test('the real local trace passes every check (8 checks)', () => {
  const r = judgePlayerTrace(GOOD());
  assert.equal(r.length, 8);
  assert.deepEqual(r.filter((x) => !x.ok), []);
});

test('an empty trace fails every check (a journey that aborted early never passes)', () => {
  const r = judgePlayerTrace({});
  assert.equal(r.length, 8);
  assert.equal(r.filter((x) => x.ok).length, 0);
  assert.equal(judgePlayerTrace().every((x) => !x.ok), true);
});

test('advancing needs BOTH the seek position and the AudioContext clock to move ≥ 0.8 s', () => {
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 0.8, ctxTime: 0.8 })), true);
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 0.79, ctxTime: 2 })), false);
  assert.equal(advancing(S({ pos: 0, ctxTime: 0 }), S({ pos: 2, ctxTime: 0.79 })), false);
  assert.equal(advancing(S({ pos: 2, ctxTime: 2 }), S({ pos: 0, ctxTime: 0 })), false, 'backwards is not advancing');
  assert.equal(advancing(S({ pos: NaN }), S({ pos: 5, ctxTime: 5 })), false);
});

test('playingBetween: Pause on both, running context, voices on, advancing', () => {
  const a = S({ pos: 0, ctxTime: 0 });
  const b = S({ pos: 1.5, ctxTime: 1.5 });
  assert.equal(playingBetween(a, b), true);
  assert.equal(playingBetween(S({ ...a, label: 'Play' }), b), false);
  assert.equal(playingBetween(a, S({ ...b, label: 'Replay' })), false);
  assert.equal(playingBetween(a, S({ ...b, ctxState: 'interrupted' })), false);
  assert.equal(playingBetween(a, S({ ...b, ctxState: 'suspended' })), false);
  assert.equal(playingBetween(a, S({ ...b, active: 0 })), false);
  assert.equal(playingBetween(null, b), false);
  assert.equal(playingBetween(a, undefined), false);
});

test('Play that never sounds (clock frozen while the button says Pause) fails the Play check', () => {
  const t = GOOD();
  t.play1 = S({ pos: 0.37, ctxTime: 1.72 });
  only(t, /^Play:/);
});

test('Pause that keeps playing, or leaves a voice sounding, fails the Pause check', () => {
  const t = GOOD();
  t.paused1 = { ...t.paused1, pos: 3.2 };
  t.idle = { ...t.idle, pos: 3.2 };
  t.resume0 = { ...t.resume0, pos: 3.4 };
  t.resume1 = { ...t.resume1, pos: 4.9 };
  assert.ok(failing(t).some((n) => /^Pause:/.test(n)));
  const u = GOOD();
  u.paused1 = { ...u.paused1, active: 1 };
  assert.ok(failing(u).some((n) => /^Pause:/.test(n)));
  const w = GOOD();
  w.paused1 = { ...w.paused1, label: 'Pause' };
  assert.ok(failing(w).some((n) => /^Pause:/.test(n)));
});

test('the player moving or changing while idle fails the Idle check', () => {
  const t = GOOD();
  t.idle = { ...t.idle, pos: 2.5 };
  assert.ok(failing(t).some((n) => /^Idle/.test(n)));
  const u = GOOD();
  u.idle = { ...u.idle, label: 'Tap to resume sound' };
  only(u, /^Idle/);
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
  const edge = GOOD();
  edge.resume0 = { ...edge.resume0, pos: 2.18 - 0.25 };
  edge.resume1 = { ...edge.resume1, pos: 2.18 - 0.25 + 1.5 };
  assert.deepEqual(failing(edge), []);
});

test('#562 shape: resume says Pause over a frozen / interrupted context → the resume-playing check fails', () => {
  const t = GOOD();
  t.resume1 = { ...t.resume1, pos: 2.52, ctxTime: 10.49, ctxState: 'interrupted' };
  only(t, /^Resume after idle: truly playing/);
  const u = GOOD();
  u.resume1 = { ...u.resume1, label: 'Tap to resume sound' };
  only(u, /^Resume after idle: truly playing/);
});

test('not reaching the end (no Replay, short of the end, or voices left) fails the end check', () => {
  for (const patch of [{ label: 'Play' }, { label: 'Pause' }, { pos: 39 }, { active: 2 }]) {
    const t = GOOD();
    t.ended = { ...t.ended, ...patch };
    assert.ok(failing(t).some((n) => /^Play to the end/.test(n)), JSON.stringify(patch));
  }
  const edge = GOOD();
  edge.ended = { ...edge.ended, pos: 39.5 };
  assert.deepEqual(failing(edge), []);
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

test('Replay that plays from where it was, starts no voice, or is silent fails a replay check', () => {
  const far = GOOD();
  far.replay0 = { ...far.replay0, pos: 2.1 };
  far.replay1 = { ...far.replay1, pos: 3.6 };
  only(far, /^Replay after the end restarts/);
  const noVoice = GOOD();
  noVoice.replay0 = { ...noVoice.replay0, started: 18 };
  only(noVoice, /^Replay after the end restarts/);
  const silent = GOOD();
  silent.replay1 = { ...silent.replay1, pos: 0.33, ctxTime: 16.39 };
  only(silent, /^Replay after the end: truly playing/);
  const blocked = GOOD();
  blocked.replay1 = { ...blocked.replay1, label: 'Tap to resume sound' };
  only(blocked, /^Replay after the end: truly playing/);
  const edge = GOOD();
  edge.replay0 = { ...edge.replay0, pos: 2 };
  edge.replay1 = { ...edge.replay1, pos: 3.5 };
  assert.deepEqual(failing(edge), []);
});

test('jw1 records every judgePlayerTrace verdict and probes the real audio objects', () => {
  const src = readFileSync(new URL('../journeys/jw1-player-ios.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ judgePlayerTrace \} from '\.\/player-trace\.mjs';/);
  assert.match(src, /for \(const r of judgePlayerTrace\(t\)\) j\.check\(r\.name, r\.ok, r\.detail\);/);
  assert.match(src, /await ctx\.addInitScript\(AUDIO_PROBE\);/);
  assert.match(src, /newContext\(\{ iphone: true \}\)/);
  for (const phase of ['play0', 'play1', 'paused0', 'paused1', 'idle', 'resume0', 'resume1', 'ended', 'replay0', 'replay1']) {
    assert.match(src, new RegExp(`t\\.${phase} = await snap\\(page\\);`), phase);
  }
  assert.match(src, /ctxTime: ctx \? ctx\.currentTime : NaN/);
});
