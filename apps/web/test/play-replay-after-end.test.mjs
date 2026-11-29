// #545: after a song plays to the end, pressing Play must start it again from 0.
//
// The REAL engine against a fake AudioContext whose clock the test drives, a
// fake stretch provider (75%) and hand-run animation frames. Each case plays a
// song to its end, then presses Play the way the UI does, and asserts that six
// sources start again from offset 0 and the status goes to 'playing'.
//
// Root cause pinned here: the engine only ever learnt that a run was over from
// the sources' `onended` (plus, when stretched, a setTimeout after it). When
// that event never reached the page (lost, or still in flight when the clock
// had already run past the end), the engine stayed 'playing' at position ==
// duration FOREVER: the Transport showed Pause over a silent, full bar, the
// lock screen said 'playing', and engine.play() was a no-op because the status
// was 'playing'. Only a reload got out of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';
import { playbackStateFor, wireMediaSession } from '../src/lib/play/background-audio.ts';

// The Transport's own affordance table decides what the button calls in each
// state, so the tests press the button exactly as the UI does. Transpiled the
// way play-transport.test.mjs does it (node cannot strip TSX).
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'replay-545-'));
writeFileSync(join(dir, 'css.mjs'), 'export default new Proxy({}, { get: (_, k) => String(k) });');
writeFileSync(
  join(dir, 'Transport.mjs'),
  ts
    .transpileModule(readFileSync(join(WEB, 'src/components/play/Transport.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]\.\/Transport\.module\.css['"]/, "from './css.mjs'"),
);
const { affordanceFor } = await import(pathToFileURL(join(dir, 'Transport.mjs')).href);

const SONG_SEC = 20;

// ─── fakes ───────────────────────────────────────────────────────────────────

const param = (value = 1) => ({
  value,
  setValueAtTime(v) { this.value = v; return this; },
  linearRampToValueAtTime(v) { this.value = v; return this; },
  setTargetAtTime(v) { this.value = v; return this; },
  cancelScheduledValues() { return this; },
});

const node = (extra = {}) => ({ outs: [], connect(d) { this.outs.push(d); return d; }, disconnect() {}, ...extra });

const monoBuffer = (sec, rate = 8000) => {
  const length = Math.round(sec * rate);
  const d = new Float32Array(length);
  return { numberOfChannels: 1, length, sampleRate: rate, duration: length / rate, getChannelData: () => d };
};

class Ctx {
  constructor({ sampleRate }, { nativeFails = false } = {}) {
    this.sampleRate = sampleRate;
    this.currentTime = 1;
    this.state = 'running';
    this.destination = { kind: 'destination' };
    this.sources = [];
    this.nativeFails = nativeFails;
    this.decodes = 0;
  }
  createGain() { return node({ gain: param(1) }); }
  createConstantSource() { return node({ offset: { value: 0 }, start() {}, stop() {} }); }
  createBufferSource() {
    const ctx = this;
    const s = node({
      buffer: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      onended: null,
      playbackRate: { value: 1 },
      started: null,
      stops: [],
      start(when, offset) { s.started = { when, offset }; },
      stop(when) { s.stops.push(when); },
      /** The buffer ran out: what the browser fires. */
      end() { s.ended = true; if (typeof s.onended === 'function') s.onended(new Event('ended')); },
    });
    ctx.sources.push(s);
    return s;
  }
  createBuffer(ch, length, sampleRate) { return monoBuffer(length / sampleRate, sampleRate); }
  async decodeAudioData() {
    this.decodes++;
    if (this.nativeFails) throw new Error('EncodingError: Safari cannot decode Ogg/Opus');
    return monoBuffer(SONG_SEC);
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
  live() { return this.sources.filter((s) => s.started && !s.ended && s.stops.length === 0); }
}

function fakeStretch(latency = 0.121) {
  return {
    register: async () => {},
    create: () => node({ playbackRate: param(1) }),
    ready: () => Promise.resolve(),
    latencySec: (r) => (r === 1 ? 0 : latency),
    release() {},
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rig({ stretch = false, nativeFails = false, fallback = false } = {}) {
  let ctx = null;
  const frames = [];
  const fallbackCalls = [];
  const engine = new WebAudioPlayEngine({
    createAudioContext: (o) => (ctx = new Ctx(o, { nativeFails })),
    scheduleFrame: (cb) => {
      const f = { cb, cancelled: false, ran: false };
      frames.push(f);
      return () => { f.cancelled = true; };
    },
    ...(stretch ? { stretch: fakeStretch() } : {}),
    ...(fallback
      ? {
          fallbackDecode: async (bytes, c) => {
            fallbackCalls.push(bytes.byteLength);
            return c.createBuffer(1, 48000 * SONG_SEC, 48000);
          },
        }
      : {}),
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  const runFrames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      const f = frames.find((x) => !x.cancelled && !x.ran);
      if (!f) return;
      f.ran = true;
      f.cb();
    }
  };
  return { engine, ctx, runFrames, fallbackCalls };
}

async function slowTo(engine, rate) {
  engine.setPlaybackRate(rate);
  for (let i = 0; i < 10 && engine.getSnapshot().playbackRate !== rate; i++) await settle();
  assert.equal(engine.getSnapshot().playbackRate, rate);
}

/** What the Transport button does in the snapshot's state (Transport.tsx onButton). */
function pressButton(engine) {
  const s = engine.getSnapshot();
  const a = affordanceFor(s.status, s.durationSec).action;
  if (a === 'pause') engine.pause();
  else if (a === 'replay') { engine.seek(0); engine.play(); }
  else if (a === 'play') engine.play();
  return a;
}

/** Sources started by the newest run, and their offsets. */
function lastRun(ctx) {
  const live = ctx.live();
  return { count: live.length, offsets: new Set(live.map((s) => s.started.offset)) };
}

function assertRestartedFromZero(engine, ctx, msg) {
  const snap = engine.getSnapshot();
  assert.equal(snap.status, 'playing', `${msg}: status goes to playing`);
  const run = lastRun(ctx);
  assert.equal(run.count, PLAYABLE_STEMS.length, `${msg}: all six stems start again`);
  assert.deepEqual([...run.offsets], [0], `${msg}: from the top`);
  assert.equal(snap.positionSec, 0, `${msg}: the playhead is back at 0`);
}

// ─── the happy paths (guards: these already worked) ──────────────────────────

test('rate 1: play to the end, the button reads Replay, pressing it restarts from 0', async () => {
  const { engine, ctx } = await rig();
  engine.play();
  ctx.currentTime += 0.05 + SONG_SEC;
  for (const s of ctx.live()) s.end();
  assert.equal(engine.getSnapshot().status, 'ended');
  assert.equal(engine.getSnapshot().positionSec, SONG_SEC);
  assert.equal(pressButton(engine), 'replay');
  assertRestartedFromZero(engine, ctx, 'Replay button');
  // And engine.play() on its own (Space / Mix sheet Play) restarts too.
  ctx.currentTime += 0.05 + SONG_SEC;
  for (const s of ctx.live()) s.end();
  engine.play();
  assertRestartedFromZero(engine, ctx, 'bare play() at the end');
  engine.dispose();
});

test('75%: the deferred ended arrives after the pipeline latency, then Replay restarts from 0', async () => {
  const { engine, ctx } = await rig({ stretch: true });
  await slowTo(engine, 0.75);
  engine.play();
  ctx.currentTime += 1 + SONG_SEC / 0.75;
  for (const s of ctx.live()) s.end();
  assert.equal(engine.getSnapshot().status, 'playing', 'the tail is still in the pipeline');
  await sleep(200); // > 121 ms latency
  assert.equal(engine.getSnapshot().status, 'ended');
  assert.equal(pressButton(engine), 'replay');
  assertRestartedFromZero(engine, ctx, '75% Replay');
  assert.ok(ctx.live().every((s) => s.playbackRate.value === 0.75), 'still at 75%');
  engine.dispose();
});

test('#544 WASM-fallback-decoded stems: play to the end, Play restarts from 0', async () => {
  const { engine, ctx, fallbackCalls } = await rig({ nativeFails: true, fallback: true });
  assert.equal(fallbackCalls.length, PLAYABLE_STEMS.length, 'every stem came from the fallback');
  assert.equal(engine.getSnapshot().durationSec, SONG_SEC);
  engine.play();
  ctx.currentTime += 0.05 + SONG_SEC;
  for (const s of ctx.live()) s.end();
  assert.equal(engine.getSnapshot().status, 'ended');
  pressButton(engine);
  assertRestartedFromZero(engine, ctx, 'fallback Replay');
  engine.dispose();
});

test('lock screen: after ended the session says paused, and its Play restarts from 0', async () => {
  const { engine, ctx } = await rig();
  const handlers = {};
  const ms = { playbackState: 'none', setActionHandler: (a, h) => { handlers[a] = h; }, setPositionState() {} };
  const wiring = wireMediaSession(
    { navigator: { mediaSession: ms } },
    {
      title: 't',
      onPlay: () => engine.play(),
      onPause: () => engine.pause(),
      onSeek: (s) => engine.seek(s),
      getPosition: () => engine.getSnapshot().positionSec,
      getDuration: () => engine.getSnapshot().durationSec,
    },
  );
  engine.subscribe((s) => wiring.update(s));
  engine.play();
  ctx.currentTime += 0.05 + SONG_SEC;
  for (const s of ctx.live()) s.end();
  assert.equal(playbackStateFor(engine.getSnapshot().status), 'paused');
  assert.equal(ms.playbackState, 'paused');
  handlers.play();
  assertRestartedFromZero(engine, ctx, 'lock-screen play');
  assert.equal(ms.playbackState, 'playing');
  wiring.dispose();
  engine.dispose();
});

test('quick presses around the end never leave a state Play cannot start', async () => {
  // rate 1: pause/play hammered in the last few ms, with the browser still
  // delivering the stopped runs' queued 'ended' events.
  const a = await rig();
  a.engine.play();
  a.ctx.currentTime += 0.05 + SONG_SEC - 0.01;
  const old = a.ctx.live();
  a.engine.pause();
  a.engine.play();
  for (const s of old) s.end(); // stale, from the run pause() stopped
  a.ctx.currentTime += 0.02;
  a.engine.pause();
  a.engine.play();
  assert.equal(a.engine.getSnapshot().status, 'playing');
  for (const s of a.ctx.live()) s.end();
  assert.equal(a.engine.getSnapshot().status, 'ended');
  pressButton(a.engine);
  assertRestartedFromZero(a.engine, a.ctx, 'after hammering');
  a.engine.dispose();

  // 75%: a pause inside the latency window drops the deferred 'ended' (the
  // runId bump). That must land on 'ready', never a stuck 'playing', and Play
  // from there restarts the song.
  const b = await rig({ stretch: true });
  await slowTo(b.engine, 0.75);
  b.engine.play();
  b.ctx.currentTime += 1 + SONG_SEC / 0.75 + 0.2;
  for (const s of b.ctx.live()) s.end();
  assert.equal(pressButton(b.engine), 'pause', 'inside the window the button still reads Pause');
  await sleep(200);
  assert.equal(b.engine.getSnapshot().status, 'ready', 'the dropped ended leaves a playable state');
  assert.equal(pressButton(b.engine), 'play');
  assertRestartedFromZero(b.engine, b.ctx, '75% after a pause in the window');
  b.engine.dispose();
});

// ─── the bug: the end of the song is never announced ─────────────────────────

test('#545 rate 1: when onended never arrives, the run still ends and Play restarts it', async () => {
  const { engine, ctx, runFrames } = await rig();
  engine.play();
  ctx.currentTime += 0.05 + SONG_SEC + 1; // the clock is well past the end; no 'ended' came
  runFrames(1);
  const snap = engine.getSnapshot();
  assert.equal(snap.status, 'ended', 'a run past its end is over, ended event or not');
  assert.equal(snap.positionSec, SONG_SEC);
  assert.equal(ctx.live().length, 0, 'its sources are stopped');
  assert.equal(pressButton(engine), 'replay', 'the button offers Replay, not a dead Pause');
  assertRestartedFromZero(engine, ctx, 'after a lost ended');
  engine.dispose();
});

test('#545 rate 1: play() itself recovers a run stuck past its end (no frame ran: background tab, lock screen)', async () => {
  const { engine, ctx } = await rig();
  engine.play();
  ctx.currentTime += 0.05 + SONG_SEC + 1;
  assert.equal(engine.getSnapshot().positionSec, SONG_SEC);
  engine.play();
  assertRestartedFromZero(engine, ctx, 'play() past the end');
  engine.dispose();
});

test('#545 75%: when the ended never arrives, the run still ends and Play restarts it at 75%', async () => {
  const { engine, ctx, runFrames } = await rig({ stretch: true });
  await slowTo(engine, 0.75);
  engine.play();
  ctx.currentTime += 1 + SONG_SEC / 0.75 + 1;
  runFrames(1);
  assert.equal(engine.getSnapshot().status, 'ended');
  pressButton(engine);
  assertRestartedFromZero(engine, ctx, '75% after a lost ended');
  assert.ok(ctx.live().every((s) => s.playbackRate.value === 0.75));
  engine.dispose();
});

test('#545 no false end: inside the grace, while looping, or with the clock stopped, playing stays playing', async () => {
  // Just past the end, the real onended (or the 75% tail) is still allowed to arrive.
  const a = await rig();
  a.engine.play();
  const firstA = a.ctx.live();
  a.ctx.currentTime += 0.05 + SONG_SEC + 0.1;
  a.runFrames(1);
  assert.equal(a.engine.getSnapshot().status, 'playing', 'the frame loop waits out the grace');
  a.engine.play();
  assert.equal(a.engine.getSnapshot().status, 'playing', 'not before the grace');
  assert.deepEqual(a.ctx.live(), firstA, 'and nothing was stopped or restarted');
  assert.equal(a.ctx.sources.length, PLAYABLE_STEMS.length);
  // The real ended still lands normally afterwards.
  for (const s of a.ctx.live()) s.end();
  assert.equal(a.engine.getSnapshot().status, 'ended');
  a.engine.dispose();

  // Mid-song: never.
  const m = await rig();
  m.engine.play();
  m.ctx.currentTime += 0.05 + SONG_SEC / 2;
  m.runFrames(1);
  assert.equal(m.engine.getSnapshot().status, 'playing');
  m.engine.dispose();

  // A loop never runs out, however long it plays.
  const b = await rig();
  b.engine.setLoop({ startSec: 10, endSec: 14 });
  b.engine.play();
  const firstB = b.ctx.live();
  b.ctx.currentTime += 0.05 + SONG_SEC * 10;
  b.runFrames(1);
  assert.equal(b.engine.getSnapshot().status, 'playing', 'a loop is never "past the end"');
  b.engine.play();
  assert.deepEqual(b.ctx.live(), firstB, 'the looping sources keep running');
  assert.equal(b.ctx.sources.length, PLAYABLE_STEMS.length, 'nothing was restarted');
  b.engine.dispose();

  // 75%: the end is measured in SONG time, so a run that started late in the
  // song is not ended early, nor one at 75% judged at 100%'s pace.
  const c = await rig({ stretch: true });
  await slowTo(c.engine, 0.75);
  c.engine.seek(SONG_SEC - 3);
  c.engine.play();
  const firstC = c.ctx.live();
  c.ctx.currentTime += 3.5; // at 100% this would be past the end + grace; at 75% it is 2.6 s of 3
  c.runFrames(1);
  assert.equal(c.engine.getSnapshot().status, 'playing');
  assert.deepEqual(c.ctx.live(), firstC, 'the 75% run is left alone');
  c.engine.dispose();
});
