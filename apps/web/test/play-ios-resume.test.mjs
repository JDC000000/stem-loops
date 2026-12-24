// #545 (second half): on a real iPhone, after a pause or an idle spell (screen
// lock, nothing playing), Play did not start the song again; only a reload did.
//
// iOS WebKit moves the AudioContext to 'suspended' or 'interrupted' while it is
// idle. resume() only takes when called synchronously inside the tap, and an
// interrupted context may never resume at all (the promise stays pending or
// rejects). The engine set 'playing' regardless, so the button showed Pause
// over silence, and nothing ever replaced the stuck context: a reload was the
// only way to get a fresh one. These fakes model exactly that.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as Engine from '../src/lib/play/engine.ts';

const { WebAudioPlayEngine } = Engine;
// Exported by the fix; 1500 ms before it, so this file runs (and fails) on the base.
const RESUME_WATCH_MS = Engine.RESUME_WATCH_MS ?? 1500;
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';
import { createBackgroundOutput } from '../src/lib/play/background-audio.ts';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

// Transport.tsx's pure affordance table, transpiled as play-replay-after-end does.
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const tdir = mkdtempSync(join(cache, 'ios-resume-545-'));
writeFileSync(join(tdir, 'css.mjs'), 'export default new Proxy({}, { get: (_, k) => String(k) });');
writeFileSync(
  join(tdir, 'Transport.mjs'),
  ts
    .transpileModule(readFileSync(join(WEB, 'src/components/play/Transport.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]\.\/Transport\.module\.css['"]/, "from './css.mjs'"),
);
const { affordanceFor } = await import(pathToFileURL(join(tdir, 'Transport.mjs')).href);

const SONG_SEC = 20;

// ─── gesture model ───────────────────────────────────────────────────────────
// `tap(fn)` runs fn as a user gesture: only calls made SYNCHRONOUSLY inside it
// count as "in the gesture", like iOS's transient activation.
let inGesture = false;
function tap(fn) {
  inGesture = true;
  try {
    fn();
  } finally {
    inGesture = false;
  }
}

const param = (value = 1) => ({
  value,
  setValueAtTime(v) { this.value = v; return this; },
  linearRampToValueAtTime(v) { this.value = v; return this; },
  setTargetAtTime(v) { this.value = v; return this; },
  cancelScheduledValues() { return this; },
  cancelAndHoldAtTime() { return this; },
});
const node = (extra = {}) => ({ outs: [], connect(d) { this.outs.push(d); return d; }, disconnect() {}, ...extra });
const monoBuffer = (sec, rate = 8000) => {
  const length = Math.round(sec * rate);
  const d = new Float32Array(length);
  return { numberOfChannels: 1, length, sampleRate: rate, duration: length / rate, getChannelData: () => d };
};

/**
 * An iOS-like AudioContext. resume() works only inside a gesture and only when
 * `stuck` is false; a stuck ('interrupted' for good) context leaves the promise
 * pending, or rejects it when `rejects` is set.
 */
class IosCtx {
  constructor({ sampleRate }) {
    this.sampleRate = sampleRate;
    this.currentTime = 1;
    this.state = 'running';
    this.destination = { kind: 'destination' };
    this.sources = [];
    this.resumes = [];
    this.stuck = false;
    this.rejects = false;
    this.listeners = [];
  }
  addEventListener(t, cb) { if (t === 'statechange') this.listeners.push(cb); }
  removeEventListener(t, cb) { this.listeners = this.listeners.filter((x) => x !== cb); }
  setState(s) { this.state = s; for (const cb of this.listeners) cb(); }
  createGain() {
    // `set` records only setValueAtTime: the value a gain is CREATED with
    // (startVoices' fade ramps to the target later, which would hide it).
    const g = node({ gain: { ...param(1), sets: [], setValueAtTime(v) { this.sets.push(v); this.value = v; return this; } } });
    (this.gains ??= []).push(g);
    return g;
  }
  createMediaStreamDestination() { return node({ kind: 'stream-dest', stream: { id: 'ms' } }); }
  createBufferSource() {
    const s = node({
      buffer: null, loop: false, loopStart: 0, loopEnd: 0, onended: null, playbackRate: { value: 1 },
      started: null, stops: [],
      start(when, offset) { s.started = { when, offset }; },
      stop(when) { s.stops.push(when); },
      /** The buffer ran out. */
      end() { if (typeof s.onended === 'function') s.onended(new Event('ended')); },
    });
    this.sources.push(s);
    return s;
  }
  createBuffer(ch, length, sampleRate) { return monoBuffer(length / sampleRate, sampleRate); }
  async decodeAudioData() { return monoBuffer(SONG_SEC); }
  resume() {
    this.resumes.push(inGesture);
    if (this.state === 'running') return Promise.resolve();
    if (this.state === 'closed') return Promise.reject(new Error('InvalidStateError'));
    if (!inGesture || this.stuck) {
      return this.rejects ? Promise.reject(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' })) : new Promise(() => {});
    }
    this.setState('running');
    return Promise.resolve();
  }
  close() { this.state = 'closed'; return Promise.resolve(); }
  live() { return this.sources.filter((s) => s.started && s.stops.length === 0); }
  /** Audible = sources running on a running context. */
  sounding() { return this.state === 'running' && this.live().length === PLAYABLE_STEMS.length; }
}

/** An iOS-like <audio>: play() outside a gesture rejects with NotAllowedError. */
function iosElement() {
  const listeners = { pause: [] };
  const el = {
    srcObject: null, paused: true, plays: [],
    setAttribute() {},
    addEventListener(t, cb) { (listeners[t] ??= []).push(cb); },
    removeEventListener(t, cb) { listeners[t] = (listeners[t] ?? []).filter((x) => x !== cb); },
    play() {
      el.plays.push(inGesture);
      if (!inGesture) return Promise.reject(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }));
      el.paused = false;
      return Promise.resolve();
    },
    pause() {
      const was = el.paused;
      el.paused = true;
      if (!was) queueMicrotask(() => { for (const cb of listeners.pause ?? []) cb(); });
    },
    /** The OS pauses it (idle, lock): a real 'pause' event. */
    osPause() { el.paused = true; for (const cb of listeners.pause ?? []) cb(); },
  };
  return el;
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rig({ phone = false } = {}) {
  const ctxs = [];
  const els = [];
  let engine = null;
  const output = phone
    ? createBackgroundOutput(
        { createElement: () => { const e = iosElement(); els.push(e); return e; } },
        { onExternalPause: () => engine?.pause() },
      )
    : null;
  engine = new WebAudioPlayEngine({
    createAudioContext: (o) => { const c = new IosCtx(o); ctxs.push(c); return c; },
    scheduleFrame: () => () => {},
    ...(output ? { createOutput: output.createOutput } : {}),
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  // Player.tsx: leaving 'playing' pauses the element.
  let wasPlaying = false;
  engine.subscribe((s) => {
    const playing = s.status === 'playing';
    if (wasPlaying && !playing) output?.pause();
    wasPlaying = playing;
  });
  // Player.tsx onPlay: element first, then the engine, inside the tap.
  const onPlay = () => tap(() => { output?.play(); engine.play(); });
  const onPause = () => tap(() => { engine.pause(); output?.pause(); });
  const ctx = () => ctxs[ctxs.length - 1];
  const el = () => els[els.length - 1];
  return { engine, output, ctxs, els, ctx, el, onPlay, onPause, done: () => { output?.dispose(); engine.dispose(); } };
}

test('#545 iOS: pause -> context goes interrupted -> Play resumes it inside the tap, with sound', async () => {
  const r = await rig();
  r.onPlay();
  assert.ok(r.ctx().sounding());
  r.ctx().currentTime += 4.05; // 50 ms start lead
  r.onPause();
  await settle(); // the element's queued 'pause' event, as a browser dispatches it
  r.ctx().setState('interrupted'); // idle / lock
  r.onPlay();
  assert.equal(r.ctx().resumes.at(-1), true, 'resume() was called synchronously in the tap');
  assert.equal(r.ctx().state, 'running');
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.ok(r.ctx().sounding(), 'six stems sounding on a running context');
  assert.equal(r.ctx().live()[0].started.offset, 4, 'from where it was paused');
  r.done();
});

test('#545 iOS: idle with the context suspended (never played) -> Play works', async () => {
  const r = await rig();
  r.ctx().setState('suspended');
  r.onPlay();
  assert.deepEqual(r.ctx().resumes, [true]);
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.ok(r.ctx().sounding());
  r.done();
});

test('#545 iOS phone route: element paused by the OS -> Play calls el.play() synchronously, sound back', async () => {
  const r = await rig({ phone: true });
  assert.equal(r.output.routed, true);
  r.onPlay();
  assert.equal(r.el().paused, false);
  r.el().osPause(); // the OS takes the element: engine pauses (onExternalPause)
  await settle();
  assert.equal(r.engine.getSnapshot().status, 'ready');
  r.ctx().setState('interrupted');
  const before = r.el().plays.length;
  r.onPlay();
  assert.deepEqual(r.el().plays.slice(before), [true], 'el.play() inside the gesture');
  await settle();
  assert.equal(r.el().paused, false);
  assert.equal(r.output.routed, true, 'still on the background route (no fallback)');
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.ok(r.ctx().sounding());
  r.done();
});

test('#545 iOS: resume rejects -> a visible "tap to resume" state, never a silent playing', async () => {
  const r = await rig();
  r.onPlay();
  r.ctx().currentTime += 3.05;
  r.onPause();
  await settle(); // the element's queued 'pause' event, as a browser dispatches it
  r.ctx().setState('interrupted');
  r.ctx().stuck = true;
  r.ctx().rejects = true;
  r.onPlay();
  await settle();
  const s = r.engine.getSnapshot();
  assert.notEqual(s.status, 'playing', 'not playing over a context that is not running');
  assert.equal(s.status, 'ready');
  assert.equal(s.audioBlocked, true, 'the UI is told');
  assert.equal(r.ctx().live().length, 0, 'no voices left scheduled on the dead context');
  assert.equal(s.positionSec, 3);
  r.done();
});

test('#545 iOS: resume never settles (stuck interrupted) -> the watch drops playing, next Play rebuilds the context', async () => {
  const r = await rig({ phone: true });
  r.onPlay();
  r.ctx().currentTime += 2.05;
  r.onPause();
  await settle(); // the element's queued 'pause' event, as a browser dispatches it
  const first = r.ctx();
  first.setState('interrupted');
  first.stuck = true; // WebKit: the promise stays pending
  r.onPlay();
  assert.equal(r.engine.getSnapshot().status, 'playing', 'inside the watch window it may still say playing');
  await sleep(RESUME_WATCH_MS + 50);
  assert.equal(r.engine.getSnapshot().status, 'ready');
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  assert.equal(r.el().paused, true, 'the element was paused with the engine');
  // The next tap: a fresh context, created in the gesture (what a reload did).
  r.onPlay();
  assert.equal(r.ctxs.length, 2, 'a new AudioContext');
  assert.equal(first.state, 'closed', 'the stuck one is closed');
  assert.notEqual(r.ctx(), first);
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.equal(r.engine.getSnapshot().audioBlocked, undefined);
  assert.ok(r.ctx().sounding(), 'sounding on the new context');
  assert.ok(Math.abs(r.ctx().live()[0].started.offset - 2) < 1e-9, 'same position');
  assert.equal(r.els.length, 2, 'the phone route was rebuilt on the new context');
  assert.equal(r.el().paused, false, 'and its element started in the same tap');
  assert.equal(r.el().plays.at(-1), true);
  assert.equal(r.output.routed, true);
  await settle();
  assert.equal(r.engine.getSnapshot().status, 'playing', 'the old element does not pause the new run');
  r.done();
});

test('#545 iOS: the context leaves running mid-song and never returns -> not stuck on playing', async () => {
  const r = await rig();
  r.onPlay();
  r.ctx().stuck = true;
  r.ctx().setState('interrupted'); // a call / Siri while playing
  await sleep(RESUME_WATCH_MS + 50);
  assert.equal(r.engine.getSnapshot().status, 'ready');
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  r.done();
});

test('#545 iOS: a short interruption that resumes clears itself (no false block)', async () => {
  const r = await rig();
  r.onPlay();
  r.ctx().setState('interrupted');
  r.ctx().setState('running');
  await sleep(RESUME_WATCH_MS + 50);
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.equal(r.engine.getSnapshot().audioBlocked, undefined);
  r.done();
});

test('#545 iOS: blocked, then the interruption ends on its own -> flag cleared, next Play reuses the context', async () => {
  const r = await rig();
  r.onPlay();
  r.ctx().rejects = true;
  r.ctx().stuck = true;
  r.onPause();
  await settle();
  r.ctx().setState('interrupted');
  r.onPlay();
  await settle();
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  r.ctx().stuck = false;
  r.ctx().setState('running'); // the OS gives the session back
  assert.equal(r.engine.getSnapshot().audioBlocked, undefined, 'the hint goes away');
  r.onPlay();
  assert.equal(r.ctxs.length, 1, 'no needless rebuild');
  assert.ok(r.ctx().sounding());
  r.done();
});

test('#545 iOS: a context that runs again without a statechange event is not blocked by the watch', async () => {
  const r = await rig();
  r.ctx().state = 'suspended';
  r.ctx().stuck = true; // the tap's resume() does nothing visible ...
  r.onPlay();
  r.ctx().state = 'running'; // ... then it runs, with no event (older engines)
  await sleep(RESUME_WATCH_MS + 50);
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.equal(r.engine.getSnapshot().audioBlocked, undefined);
  r.done();
});

test('#545 PR #562 R1: a rebuild keeps the mix (gain, mute, solo) on the new gain nodes', async () => {
  const r = await rig();
  r.engine.setGain('drums', 0.3);
  r.engine.setGain('bass', 0.6);
  r.engine.setMute('vocals', true);
  r.onPlay();
  r.ctx().currentTime += 1.05;
  r.onPause();
  await settle();
  const first = r.ctx();
  first.setState('interrupted');
  first.stuck = true;
  first.rejects = true;
  r.onPlay();
  await settle();
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  r.onPlay(); // the rebuild tap
  assert.equal(r.ctxs.length, 2);
  const created = r.ctx().gains.filter((g) => g.gain.sets.length > 0).map((g) => g.gain.sets[0]);
  assert.equal(created.length, PLAYABLE_STEMS.length, 'one gain per stem on the new context');
  const want = PLAYABLE_STEMS.map((n) => (n === 'drums' ? 0.3 : n === 'bass' ? 0.6 : n === 'vocals' ? 0 : 1));
  assert.deepEqual(created, want, 'each new gain starts at the current mix, not at 1');
  r.engine.pause();
  // Solo survives a rebuild too: only the soloed stem is open.
  r.engine.setSolo('guitar', true);
  r.ctx().setState('interrupted');
  r.ctx().stuck = true;
  r.ctx().rejects = true;
  r.onPlay();
  await settle();
  r.onPlay();
  assert.equal(r.ctxs.length, 3);
  const solo = r.ctx().gains.filter((g) => g.gain.sets.length > 0).map((g) => g.gain.sets[0]);
  assert.deepEqual(solo, PLAYABLE_STEMS.map((n) => (n === 'guitar' ? 1 : 0)), 'solo kept');
  r.done();
});

test('#545 PR #562 R1: Play on a closed context rebuilds it inside the tap', async () => {
  const r = await rig({ phone: true });
  r.onPlay();
  r.ctx().currentTime += 2.05;
  r.onPause();
  await settle();
  const first = r.ctx();
  first.state = 'closed'; // e.g. the OS tore it down; resume() would reject
  r.onPlay();
  assert.equal(r.ctxs.length, 2, 'a new AudioContext');
  assert.notEqual(r.ctx(), first);
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.ok(r.ctx().sounding());
  assert.ok(Math.abs(r.ctx().live()[0].started.offset - 2) < 1e-9, 'same position');
  assert.equal(r.el().paused, false, 'new element started in the tap');
  r.done();
});

// ─── PR #562 R1 (fable) ──────────────────────────────────────────────────────

test('#545 PR #562 R1 F1/F2: rebuild at 75% after a long session: stretched restart on the NEW clock, new stretch nodes', async () => {
  const ctxs = [];
  const made = [];
  const stretch = {
    released: 0,
    async register() {},
    create: (c) => { const n = node({ playbackRate: param(1), ctx: c }); made.push(n); return n; },
    ready: () => Promise.resolve(),
    latencySec: (r) => (r === 1 ? 0 : 0.1),
    release() { stretch.released++; },
  };
  const engine = new WebAudioPlayEngine({
    createAudioContext: (o) => { const c = new IosCtx(o); ctxs.push(c); return c; },
    scheduleFrame: () => () => {},
    stretch,
  });
  engine.setPlaybackRate(0.75);
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  await sleep(5);
  assert.equal(engine.getSnapshot().playbackRate, 0.75);
  const c0 = ctxs[0];
  c0.currentTime = 120; // two minutes on the page
  tap(() => engine.play());
  c0.currentTime += 8;
  tap(() => engine.pause());
  c0.currentTime += 60;
  c0.stuck = true;
  c0.setState('interrupted');
  tap(() => engine.play());
  await sleep(RESUME_WATCH_MS + 100);
  assert.equal(engine.getSnapshot().audioBlocked, true);
  tap(() => engine.play()); // the rebuild tap
  assert.equal(ctxs.length, 2);
  const c1 = ctxs[1];
  assert.ok(stretch.released >= PLAYABLE_STEMS.length, `old stretch nodes released (${stretch.released})`);
  await sleep(5); // the stretch nodes become ready; applyRate restarts the run
  const snap = engine.getSnapshot();
  assert.equal(snap.playbackRate, 0.75);
  assert.equal(snap.status, 'playing');
  const live = c1.live();
  assert.equal(live.length, PLAYABLE_STEMS.length);
  for (const v of live) {
    assert.ok(v.started.when - c1.currentTime < 0.5, `starts now on the new clock: when=${v.started.when} now=${c1.currentTime}`);
    const st = v.outs[0];
    assert.equal(st?.ctx, c1, 'through a stretch node created on the NEW context');
  }
  engine.dispose();
});

test('#545 PR #562 R1 F3: affordanceFor shows "Tap to resume sound" only for ready + blocked', () => {
  const a = affordanceFor('ready', 200, true);
  assert.equal(a.action, 'play');
  assert.equal(a.buttonLabel, 'Tap to resume sound');
  assert.equal(a.hint, 'Sound was interrupted. Tap Play to resume.');
  assert.notEqual(a.tone, 'normal', 'the hint is rendered (Transport shows it for non-normal tones)');
  assert.equal(affordanceFor('ready', 200, false).buttonLabel, 'Play');
  assert.equal(affordanceFor('ready', 200).buttonLabel, 'Play');
  assert.equal(affordanceFor('playing', 200, true).buttonLabel, 'Pause');
  assert.equal(affordanceFor('ended', 200, true).buttonLabel, 'Play again');
});

/** A run on a context whose resume stays pending: the watch is armed. */
async function pendingRig() {
  const r = await rig();
  r.ctx().state = 'suspended';
  r.ctx().stuck = true;
  return r;
}

test('#545 PR #562 R1 M1: pause() clears the watch; Play again gets a full window', async () => {
  const r = await pendingRig();
  r.onPlay();
  await sleep(RESUME_WATCH_MS - 500);
  r.onPause();
  r.onPlay(); // watch must start over here
  await sleep(700); // past the FIRST watch's deadline
  assert.equal(r.engine.getSnapshot().status, 'playing', 'the old watch did not fire early');
  await sleep(RESUME_WATCH_MS);
  assert.equal(r.engine.getSnapshot().audioBlocked, true, 'the new watch still works');
  r.done();
});

test('#545 PR #562 R1: the song ending clears the watch; Replay gets a full window', async () => {
  const r = await pendingRig();
  r.onPlay();
  await sleep(RESUME_WATCH_MS - 500);
  for (const v of r.ctx().live()) v.end();
  assert.equal(r.engine.getSnapshot().status, 'ended');
  r.onPlay();
  await sleep(700);
  assert.equal(r.engine.getSnapshot().status, 'playing', 'no early block from the ended run');
  r.done();
});

test('#545 PR #562 R1: a seek while playing restarts the watch', async () => {
  const r = await pendingRig();
  r.onPlay();
  await sleep(RESUME_WATCH_MS - 500);
  r.engine.seek(5);
  await sleep(700);
  assert.equal(r.engine.getSnapshot().status, 'playing', 'no early block after the seek');
  await sleep(RESUME_WATCH_MS);
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  r.done();
});

// #565 (from the #562 R2 review): prepareStretch() on the OLD context is still
// awaiting the worklet when the rebuild tap swaps in a new context and starts
// a fresh prepare there. If the old await then rejects, its catch must not
// touch the new context's stretch nodes (silence while showing "playing" at 75%).
async function staleStretchRig(failOn) {
  const ctxs = [];
  const made = [];
  let rejectOld = null;
  const stretch = {
    released: [],
    register(c) {
      if (failOn === 'register' && c === ctxs[0]) return new Promise((_, rej) => { rejectOld = rej; });
      return Promise.resolve();
    },
    create: (c) => { const n = node({ playbackRate: param(1), ctx: c }); made.push(n); return n; },
    ready(n) {
      if (failOn === 'ready' && n.ctx === ctxs[0]) return new Promise((_, rej) => { rejectOld = rej; });
      return Promise.resolve();
    },
    latencySec: (r) => (r === 1 ? 0 : 0.1),
    release(n) { stretch.released.push(n); },
  };
  const engine = new WebAudioPlayEngine({
    createAudioContext: (o) => { const c = new IosCtx(o); ctxs.push(c); return c; },
    scheduleFrame: () => () => {},
    stretch,
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  const c0 = ctxs[0];
  tap(() => engine.play());
  tap(() => engine.pause());
  c0.stuck = true;
  c0.setState('interrupted');
  tap(() => engine.play());
  await sleep(RESUME_WATCH_MS + 100);
  assert.equal(engine.getSnapshot().audioBlocked, true);
  // First-ever speed pick while audio is blocked: the old context's prepare hangs.
  engine.setPlaybackRate(0.75);
  await settle();
  assert.ok(rejectOld, `the old context's ${failOn} is pending`);
  tap(() => engine.play()); // the rebuild tap; a fresh prepare runs on the new context
  assert.equal(ctxs.length, 2);
  const c1 = ctxs[1];
  await sleep(5);
  assert.equal(engine.getSnapshot().playbackRate, 0.75, 'new context stretched before the stale rejection');
  rejectOld(new Error('stale worklet load failed'));
  await sleep(5);
  return { engine, stretch, made, c1 };
}

for (const failOn of ['register', 'ready']) {
  test(`#565: old context's ${failOn}() rejects after a rebuild -> the NEW context's stretch nodes stay, sound at 75%`, async () => {
    const { engine, stretch, made, c1 } = await staleStretchRig(failOn);
    const fresh = made.filter((n) => n.ctx === c1);
    assert.equal(fresh.length, PLAYABLE_STEMS.length, 'stretch nodes built on the new context');
    const releasedFresh = stretch.released.filter((n) => n.ctx === c1);
    assert.equal(releasedFresh.length, 0, `new context's stretch nodes released by the stale catch (${releasedFresh.length})`);
    const snap = engine.getSnapshot();
    assert.equal(snap.status, 'playing');
    assert.equal(snap.playbackRate, 0.75);
    assert.equal(engine.canChangeSpeed, true, 'speed control not marked failed by the old context');
    const live = c1.live();
    assert.equal(live.length, PLAYABLE_STEMS.length);
    for (const v of live) {
      const st = v.outs[0];
      assert.equal(st?.ctx, c1, 'each voice feeds a stretch node on the new context');
      assert.ok(!stretch.released.includes(st), 'and that node was not released');
    }
    engine.dispose();
  });
}

test('#565 M4: the old context\'s ready() RESOLVING after a rebuild does not apply 75% before the new nodes are warm', async () => {
  const ctxs = [];
  const pending = new Map(); // ctx -> resolvers of its ready() calls
  const stretch = {
    released: [],
    register: () => Promise.resolve(),
    create: (c) => node({ playbackRate: param(1), ctx: c }),
    ready(n) {
      return new Promise((res) => { const l = pending.get(n.ctx) ?? []; l.push(res); pending.set(n.ctx, l); });
    },
    latencySec: (r) => (r === 1 ? 0 : 0.1),
    release(n) { stretch.released.push(n); },
  };
  const engine = new WebAudioPlayEngine({
    createAudioContext: (o) => { const c = new IosCtx(o); ctxs.push(c); return c; },
    scheduleFrame: () => () => {},
    stretch,
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  const c0 = ctxs[0];
  tap(() => engine.play());
  tap(() => engine.pause());
  c0.stuck = true;
  c0.setState('interrupted');
  tap(() => engine.play());
  await sleep(RESUME_WATCH_MS + 100);
  engine.setPlaybackRate(0.75);
  await settle();
  assert.equal(pending.get(c0)?.length, PLAYABLE_STEMS.length, 'old nodes warming');
  tap(() => engine.play()); // rebuild
  const c1 = ctxs[1];
  await settle();
  assert.equal(pending.get(c1)?.length, PLAYABLE_STEMS.length, 'new nodes warming');
  for (const res of pending.get(c0)) res();
  await sleep(5);
  let snap = engine.getSnapshot();
  assert.equal(snap.playbackRate, 1, 'still at 100% while the new nodes warm');
  assert.equal(snap.speedPending, true);
  for (const res of pending.get(c1)) res();
  await sleep(5);
  snap = engine.getSnapshot();
  assert.equal(snap.playbackRate, 0.75);
  assert.equal(snap.status, 'playing');
  for (const v of c1.live()) assert.equal(v.outs[0]?.ctx, c1);
  engine.dispose();
});

// ─── PR #578 R1: the rest of prepareStretch's guards, and kickContext's ─────
/** register()/ready() per context are held until the test settles them. */
async function heldStretchRig({ holdReady = false } = {}) {
  const ctxs = [];
  const made = [];
  const reg = new Map(); // ctx -> { res, rej }
  const rdy = new Map(); // ctx -> [{ res, rej }]
  const stretch = {
    released: [],
    register: (c) => new Promise((res, rej) => reg.set(c, { res, rej })),
    create: (c) => { const n = node({ playbackRate: param(1), ctx: c }); made.push(n); return n; },
    ready: (n) => holdReady
      ? new Promise((res, rej) => { const l = rdy.get(n.ctx) ?? []; l.push({ res, rej }); rdy.set(n.ctx, l); })
      : Promise.resolve(),
    latencySec: (r) => (r === 1 ? 0 : 0.1),
    release(n) { stretch.released.push(n); },
  };
  const engine = new WebAudioPlayEngine({
    createAudioContext: (o) => { const c = new IosCtx(o); ctxs.push(c); return c; },
    scheduleFrame: () => () => {},
    stretch,
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  return { engine, stretch, ctxs, made, reg, rdy };
}

/** Block audio on c0, pick 0.75 (old prepare held), then the rebuild tap. */
async function blockPickRebuild(r) {
  const c0 = r.ctxs[0];
  tap(() => r.engine.play());
  tap(() => r.engine.pause());
  c0.stuck = true;
  c0.setState('interrupted');
  tap(() => r.engine.play());
  await sleep(RESUME_WATCH_MS + 100);
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  r.engine.setPlaybackRate(0.75);
  await settle();
  assert.ok(r.reg.has(c0), 'old register() pending');
  tap(() => r.engine.play());
  assert.equal(r.ctxs.length, 2);
  const c1 = r.ctxs[1];
  await settle();
  assert.ok(r.reg.has(c1), 'new register() pending');
  return { c0, c1 };
}

function assertStretchedOn(r, c1) {
  const snap = r.engine.getSnapshot();
  assert.equal(snap.status, 'playing');
  assert.equal(snap.playbackRate, 0.75);
  const live = c1.live();
  assert.equal(live.length, PLAYABLE_STEMS.length);
  for (const v of live) {
    assert.equal(v.outs[0]?.ctx, c1, 'voice feeds a stretch node on the new context');
    assert.ok(!r.stretch.released.includes(v.outs[0]), 'and that node is live');
  }
}

test('#578 R1: a genuine ready() failure on the current context releases the built nodes and stops offering slow-down', async () => {
  const r = await heldStretchRig({ holdReady: true });
  const c0 = r.ctxs[0];
  tap(() => r.engine.play());
  r.engine.setPlaybackRate(0.75);
  await settle();
  r.reg.get(c0).res();
  await settle();
  const built = r.made.filter((n) => n.ctx === c0);
  assert.equal(built.length, PLAYABLE_STEMS.length, 'nodes built before warming');
  r.rdy.get(c0)[0].rej(new Error('worklet failed to warm'));
  await sleep(5);
  for (const n of built) assert.ok(r.stretch.released.includes(n), 'every built stretch node is released');
  assert.equal(r.engine.canChangeSpeed, false);
  const snap = r.engine.getSnapshot();
  assert.equal(snap.playbackRate, 1);
  assert.equal(snap.status, 'playing', 'normal speed keeps playing');
  for (const v of c0.live()) assert.ok(!built.includes(v.outs[0]), 'voices bypass the released nodes');
  r.engine.dispose();
});

test('#578 R1 F1: the OLD register() resolving after a rebuild builds nothing; the new context builds its own nodes', async () => {
  const r = await heldStretchRig();
  const { c0, c1 } = await blockPickRebuild(r);
  r.reg.get(c0).res();
  await sleep(5);
  assert.equal(r.made.filter((n) => n.ctx === c0).length, 0, 'no stretch node created on the replaced context');
  assert.equal(r.engine.getSnapshot().playbackRate, 1, 'still waiting for the new context');
  r.reg.get(c1).res();
  await sleep(5);
  assert.equal(r.made.filter((n) => n.ctx === c1).length, PLAYABLE_STEMS.length);
  assertStretchedOn(r, c1);
  r.engine.dispose();
});

test('#578 R1 F2: the OLD register() rejecting while the new prepare is pending keeps the 0.75 pick', async () => {
  const r = await heldStretchRig();
  const { c0, c1 } = await blockPickRebuild(r);
  r.reg.get(c0).rej(new Error('addModule on a closed context'));
  await sleep(5);
  let snap = r.engine.getSnapshot();
  assert.equal(snap.status, 'playing');
  assert.equal(snap.playbackRate, 1);
  assert.equal(snap.speedPending, true, 'the 0.75 pick is still pending');
  assert.equal(r.engine.canChangeSpeed, true);
  r.reg.get(c1).res();
  await sleep(5);
  assertStretchedOn(r, c1);
  r.engine.dispose();
});

test('#578 R1 F4: a late resume() rejection from the replaced context does not block the new one', async () => {
  const r = await rig();
  const c0 = r.ctx();
  r.onPlay();
  r.onPause();
  let rejectOld = null;
  c0.stuck = true;
  c0.setState('interrupted');
  c0.resume = function () { this.resumes.push(inGesture); return new Promise((_, rej) => { rejectOld = rej; }); };
  r.onPlay();
  await sleep(RESUME_WATCH_MS + 100);
  assert.equal(r.engine.getSnapshot().audioBlocked, true);
  assert.ok(rejectOld, 'old resume() pending');
  r.onPlay(); // rebuild
  assert.equal(r.ctxs.length, 2);
  assert.ok(r.ctx().sounding());
  rejectOld(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }));
  await sleep(5);
  const snap = r.engine.getSnapshot();
  assert.equal(snap.status, 'playing');
  assert.ok(!snap.audioBlocked, 'the new, running context is not blocked');
  assert.ok(r.ctx().sounding());
  r.done();
});
