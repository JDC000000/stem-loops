// "Next song starts by itself" in a set (lib/play/auto-next.ts, components/setlists/SetListNext.tsx).
//   * the hand-over module: one request, one job, once, and nothing it kept is ever left open;
//   * the real engine and phone route: the next song uses the context and the element a tap started;
//   * the REAL Player with a fake engine, stem loader and set route: the countdown, Stop, Next now,
//     every reason not to count, and how the next player starts.
import { test, mock } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { COUNT_IN_KEY } from '../src/lib/play/count-in.ts';
import { PART_STORAGE_KEY } from '../src/lib/play/presets.ts';
import { WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { createBackgroundOutput } from '../src/lib/play/background-audio.ts';
import * as lib from '../src/lib/play/auto-next.ts';
import { beingMadeNext } from '../src/lib/set-lists.ts';

const graph = buildModuleGraph({
  name: 'play-auto-next',
  entries: ['components/play/Player.tsx', 'lib/play/auto-next.ts', 'lib/play/set-start.ts'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = () => createElement('div');
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    'lib/play/engine.ts': `
      export const PLAYBACK_RATES = [1, 0.9, 0.75];
      export const isPlaybackRate = (r) => PLAYBACK_RATES.includes(r);
      export function createPlayEngine(o) { return globalThis.__nextRig.makeEngine(o); }`,
    'lib/play/load-stems.ts': `
      export class StemLoadError extends Error { constructor() { super('x'); this.code = 'HTTP'; } }
      export function loadStems(jobId, o) { return globalThis.__nextRig.load(jobId, o); }
      export function zeroSourceReason() { return null; }`,
    'lib/play/device-support.ts': `
      export const LIGHT_AUDIO_NOTE = 'Lower audio quality here.';
      export function readDeviceSignals() { return {}; }
      export function demoDecodeLanes() { return 1; }
      export function playbackProfile() { return { backgroundOutput: true, decodeSampleRate: 24000, reason: 'mobile' }; }`,
    'lib/play/background-audio.ts': `
      export function createBackgroundOutput(_, o) { return globalThis.__nextRig.makeOutput(o); }
      export function routeLatencySec() { return 0; }
      export function setPlaybackAudioSession() { return true; }
      export function wireAudioResume() { return () => {}; }
      export function wireMediaSession() { return null; }`,
  },
});
const React = (await import('react')).default;
const Player = (await import(graph.url('components/play/Player.tsx'))).default;
const { SetNextRow } = await import(graph.url('components/setlists/SetListNext.tsx'));
const auto = await import(graph.url('lib/play/auto-next.ts'));
const { onPlaySetLink } = await import(graph.url('lib/play/set-start.ts'));

const SET = 'demo';
const song = (n, state = 'ready', over = {}) => ({
  item_id: `item-${n}`, position: n, source: 'link', title: `Song ${n}`, state,
  job_id: state === 'ready' || state === 'processing' ? `job-${n}` : null, ...over,
});
const listOf = (...items) => ({ list: { id: SET, name: 'Friday gig', is_demo: true, items } });

// ── the hand-over module ─────────────────────────────────────────────────────

const fakeCtx = (state = 'running') => ({ state, closed: 0, close() { this.closed += 1; this.state = 'closed'; return Promise.resolve(); } });
const fakeOut = () => ({ disposed: 0, dispose() { this.disposed += 1; } });
const fakeSink = () => ({ closed: 0, close() { this.closed += 1; } });

test('hand-over: the job that was asked for takes the start, the sound and the clicks once each', () => {
  assert.equal(lib.leavingForNext('a'), false, 'nothing asked for');
  lib.requestNext('b');
  assert.equal(lib.leavingForNext('a'), true);
  assert.equal(lib.leavingForNext('b'), false, 'the next song itself closing is not leaving for it');
  const audio = { ctx: fakeCtx(), output: fakeOut() };
  const sink = fakeSink();
  lib.keepAudio(audio);
  lib.keepClicks(sink);
  // PlayerScreen's effects run before Player's: the start is taken first and must not close the sound.
  assert.equal(lib.takeStart('b'), true);
  assert.equal(lib.takeStart('b'), false, 'once');
  assert.equal(lib.takeClicks('b'), sink);
  assert.equal(lib.takeAudio('b'), audio);
  assert.equal(lib.takeAudio('b'), null);
  assert.deepEqual([audio.ctx.closed, audio.output.disposed, sink.closed], [0, 0, 0]);
  assert.equal(lib.leavingForNext('c'), false, 'a request that was picked up keeps nothing more');
  lib.dropNext();
});

test('hand-over: another song, a newer request, Stop or a minute closes what was kept', () => {
  const kept = () => {
    lib.requestNext('b');
    const k = { ctx: fakeCtx(), output: fakeOut(), sink: fakeSink() };
    lib.keepAudio(k);
    lib.keepClicks(k.sink);
    return k;
  };
  const closed = (k) => [k.ctx.closed, k.output.disposed, k.sink.closed];
  let k = kept();
  assert.equal(lib.takeStart('other'), false);
  assert.equal(lib.takeAudio('other'), null);
  assert.deepEqual(closed(k), [1, 1, 1]);
  assert.equal(lib.takeStart('b'), false, 'gone');
  k = kept();
  lib.requestNext('c');
  assert.deepEqual(closed(k), [1, 1, 1]);
  k = kept();
  lib.dropNext();
  assert.deepEqual(closed(k), [1, 1, 1]);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    k = kept();
    mock.timers.tick(lib.REQUEST_MS - 1);
    assert.deepEqual(closed(k), [0, 0, 0]);
    mock.timers.tick(1);
    assert.deepEqual(closed(k), [1, 1, 1]);
    assert.equal(lib.takeStart('b'), false);
  } finally {
    mock.timers.reset();
  }
  // Nobody asked (Stop came while the page was opening): closed at once.
  const late = { ctx: fakeCtx(), output: fakeOut() };
  const lateSink = fakeSink();
  lib.keepAudio(late);
  lib.keepClicks(lateSink);
  assert.deepEqual([late.ctx.closed, late.output.disposed, lateSink.closed], [1, 1, 1]);
});

test('hand-over: a context that closed in between is not handed on', () => {
  lib.requestNext('b');
  const audio = { ctx: fakeCtx('closed'), output: fakeOut() };
  lib.keepAudio(audio);
  assert.equal(lib.takeAudio('b'), null);
  assert.equal(audio.output.disposed, 1);
  lib.dropNext();
});

test('opening: the app\'s own navigation when there is one, else the page loads anew', () => {
  const went = [];
  const was = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign: (h) => went.push(`load ${h}`) } });
  try {
    lib.openNext('b', '/jobs/b?set=demo');
    lib.setInAppGo((h) => went.push(`app ${h}`));
    lib.openNext('b', '/jobs/b?set=demo');
    lib.setInAppGo(null);
    lib.openNext('b', '/jobs/b?set=demo');
  } finally {
    if (was) Object.defineProperty(globalThis, 'location', was);
    else delete globalThis.location;
    lib.dropNext();
  }
  assert.deepEqual(went, ['load /jobs/b?set=demo', 'app /jobs/b?set=demo', 'load /jobs/b?set=demo']);
});

test('opening: a page that closes late clears only its own navigation, not the next page\'s', () => {
  const went = [];
  const was = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign: (h) => went.push(`load ${h}`) } });
  try {
    const closeSet = lib.setInAppGo((h) => went.push(`set ${h}`));
    const closeSong = lib.setInAppGo((h) => went.push(`song ${h}`));
    closeSet();
    lib.openNext('b', '/b');
    closeSong();
    lib.openNext('b', '/b');
  } finally {
    if (was) Object.defineProperty(globalThis, 'location', was);
    else delete globalThis.location;
    lib.setInAppGo(null);
    lib.dropNext();
  }
  assert.deepEqual(went, ['song /b', 'load /b']);
});

// ── the real engine and phone route ──────────────────────────────────────────

test('engine: it hands its open context over, and the next one starts on it without opening another', () => {
  let opened = 0;
  const make = () => {
    opened += 1;
    return { state: 'running', currentTime: 0, destination: { id: 'speakers' }, closed: 0, resumed: 0, close() { this.closed += 1; return Promise.resolve(); }, resume() { this.resumed += 1; return Promise.resolve(); }, addEventListener() {}, removeEventListener() {} };
  };
  const outputs = [];
  const opts = { createAudioContext: make, createOutput: (c) => { outputs.push(c); return c.destination; } };
  const a = new WebAudioPlayEngine(opts);
  a.prime();
  const ctx = a.disposeKeepingContext();
  assert.ok(ctx);
  assert.equal(ctx.closed, 0);
  assert.equal(a.disposeKeepingContext(), null, 'already given away');
  a.dispose();
  assert.equal(ctx.closed, 0, 'dispose() after it must not close what it gave away');
  ctx.state = 'suspended';
  const b = new WebAudioPlayEngine({ ...opts, audioContext: ctx });
  b.prime();
  assert.equal(opened, 1);
  assert.equal(ctx.resumed, 1);
  assert.deepEqual(outputs, [ctx, ctx]);
  b.dispose();
  assert.equal(ctx.closed, 1, 'the new owner closes it');
});

test('phone route: the same context gets the same bus and element back; a new one gets a new element', () => {
  const els = [];
  const doc = { createElement: () => { const l = {}; const el = { plays: 0, paused: true, setAttribute() {}, addEventListener: (t, f) => { l[t] = f; }, removeEventListener: (t) => { delete l[t]; }, play() { this.plays += 1; this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; l.pause?.(); }, fire: () => l.pause?.() }; els.push(el); return el; } };
  const node = () => ({ connect() {}, disconnect() {} });
  const ctx = () => ({ destination: node(), createGain: node, createMediaStreamDestination: () => ({ ...node(), stream: {} }) });
  const heard = [];
  const out = createBackgroundOutput(doc, { onExternalPause: () => heard.push('first') });
  const c = ctx();
  const bus = out.createOutput(c);
  out.play();
  assert.equal(out.createOutput(c), bus);
  assert.equal(els.length, 1);
  out.onExternalPause(() => heard.push('second'));
  els[0].fire();
  assert.deepEqual(heard, ['second'], 'an unplugged headset pauses the song now on, not the old one');
  assert.notEqual(out.createOutput(ctx()), bus);
  assert.equal(els.length, 2);
  out.dispose();
});

// ── the row's rules ──────────────────────────────────────────────────────────

test('beingMadeNext: the first song still being made, only when nothing after it can open', () => {
  assert.equal(beingMadeNext([song(1), song(2, 'expired'), song(3, 'processing')], 0).title, 'Song 3');
  assert.equal(beingMadeNext([song(1), song(2, 'processing'), song(3)], 0), null, 'song 3 can play');
  assert.equal(beingMadeNext([song(1), song(2, 'processing'), song(3, 'expired', { chart: true })], 0), null);
  assert.equal(beingMadeNext([song(1, 'processing'), song(2)], 1), null, 'earlier songs do not count');
  assert.equal(beingMadeNext([song(1), song(2, 'processing')], -1), null);
});

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
class SilentCtx {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; globalThis.__nextRig.clickCtx.push(this); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
  createOscillator() { return { frequency: {}, connect() {}, start() {}, stop() {} }; }
  createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
}

/** The real Player on /jobs/job-1?set=demo over a fake engine; `sets` answers each read of the set in turn (the last one repeats). */
async function scene({ sets, part, countIn, missing = [], signUpHref = null, jobId = 'job-1', desktop = false }, body) {
  await withDom(async (dom) => {
    const now = Date.now;
    let ahead = 0;
    Date.now = () => now() + ahead;
    const rig = {
      calls: [], loads: [], engines: [], outputs: [], clickCtx: [], reads: 0, went: [],
      makeOutput(o) {
        const out = { pause: o.onExternalPause, disposed: false, routed: true, createOutput: () => ({}), play() { rig.calls.push('element.play'); }, pause() {}, ensurePlaying() {}, onExternalPause() { rig.calls.push('element rebound'); }, dispose() { out.disposed = true; } };
        rig.outputs.push(out);
        return out;
      },
      load: (id, o) => new Promise((resolve, reject) => rig.loads.push({ id, o, reject, finish: () => resolve({ sources: [{ name: 'drums', bytes: new ArrayBuffer(8) }], stemFailures: [], stemOutcome: {}, healStem: async () => null, healOutcome: () => null, commitStem: async () => false, finish: async () => {} }) })),
      makeEngine(o) {
        const subs = new Set();
        let snap = { status: 'idle', positionSec: 0, durationSec: 0, loop: null, degraded: null, error: null, playbackRate: 1, stems: [] };
        const set = (over) => { snap = { ...snap, ...over }; for (const f of subs) f(snap); };
        const stem = (name, over) => set({ stems: snap.stems.map((s) => (s.name === name ? { ...s, ...over } : s)) });
        const e = {
          ctx: o.audioContext ?? fakeCtx(), given: o.audioContext ?? null, primed: 0, disposed: false,
          canChangeSpeed: true, set, getSnapshot: () => snap, subscribe: (f) => { subs.add(f); return () => subs.delete(f); },
          async load() { set({ status: 'ready', durationSec: 120, stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })) }); },
          prime() { e.primed += 1; }, play() { rig.calls.push('engine.play'); set({ status: 'playing', audioBlocked: false }); }, pause() { set({ status: 'ready' }); },
          seek(t) { set({ positionSec: t, status: snap.status === 'ended' ? 'ready' : snap.status }); },
          setGain() {}, setMute: (n, muted) => stem(n, { muted }), setSolo() {}, setLoop() {}, setPlaybackRate() {}, resumeAudio() {},
          audioLatency: () => ({}), stretchLatencySec: () => 0, onAudioStateChange: () => () => {},
          dispose() { e.disposed = true; void e.ctx.close(); }, disposeKeepingContext() { e.disposed = true; return e.ctx; },
        };
        rig.engines.push(e);
        return e;
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (!String(url).startsWith('/api/set-lists/')) return { ok: false, status: 404, json: async () => ({}) };
      const answer = sets[Math.min(rig.reads, sets.length - 1)];
      rig.reads += 1;
      if (answer === 'fail') throw new Error('offline');
      if (answer === 'hang') return new Promise(() => {});
      return { ok: true, status: 200, json: async () => answer };
    };
    globalThis.matchMedia = (query) => ({ matches: desktop && /min-width/.test(query), addEventListener() {}, removeEventListener() {} });
    globalThis.__nextRig = rig;
    globalThis.AudioContext = SilentCtx;
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    if (part) globalThis.localStorage.setItem(PART_STORAGE_KEY, part);
    if (countIn) globalThis.localStorage.setItem(COUNT_IN_KEY, '1');
    auto.setInAppGo((h) => rig.went.push(h));
    const el = (id) => React.createElement(Player, { jobId: id, loops: [], title: id, bpm: 240, musicalKey: null, signUpHref });
    const q = (id) => dom.find(`[data-testid="${id}"]`);
    const t = {
      dom, rig, q,
      settle: async () => { for (let i = 0; i < 6; i += 1) await dom.advance(1); },
      open: async (id) => { await dom.mount(el(id)); await t.settle(); },
      loaded: async () => { await dom.act(async () => { rig.loads.at(-1).finish(); await new Promise((r) => setTimeout(r, 0)); }); await t.settle(); },
      engine: () => rig.engines.at(-1),
      end: async () => { await dom.act(() => t.engine().set({ status: 'ended', positionSec: 120 })); await t.settle(); },
      /** The clock jumps; the row's own 200 ms tick then sees it. */
      wait: async (ms) => { ahead += ms; await dom.advance(230); },
      text: () => q('set-next-count')?.textContent ?? q('set-next-text')?.textContent ?? null,
      tap: (id) => dom.act(() => { q(id).focus(); q(id).click(); }),
      muted: () => t.engine().getSnapshot().stems.filter((s) => s.muted).map((s) => s.name),
      status: () => t.engine().getSnapshot().status,
    };
    try {
      await t.open(jobId);
      await body(t);
    } finally {
      await dom.unmountAll();
      auto.dropNext();
      auto.setInAppGo(null);
      Date.now = now;
      globalThis.fetch = realFetch;
      delete globalThis.__nextRig;
      delete globalThis.AudioContext;
      globalThis.localStorage.clear();
    }
  }, { url: `http://localhost:3000/jobs/${jobId}?set=${SET}` });
}
const played = async (t) => { await t.loaded(); await t.dom.act(() => t.engine().play()); };

test('the end of a song: the next one is named, counted down from 5 and opened once', async () => {
  await scene({ sets: [listOf(song(1), song(2), song(3))] }, async (t) => {
    await played(t);
    assert.equal(t.q('set-next-stop'), null, 'no countdown while the song plays');
    await t.end();
    assert.equal(t.text(), 'Starts in 5');
    const card = t.q('next-card');
    assert.equal(card.querySelector('h2').textContent, 'Next: Song 2');
    const status = card.querySelector('[role="status"]');
    assert.equal(status.textContent.trim(), 'Next: Song 2, starts in 5 seconds.');
    // The card has it all, so the row under the header only says where you are.
    assert.equal(t.q('set-next-text').textContent, '1 of 3 · Friday gig');
    assert.equal(t.q('set-next'), null, 'one "Next song", not two');
    assert.equal(t.q('transport-play').textContent, 'Next song', 'what comes next has the one green button');
    assert.deepEqual([...card.querySelectorAll('button, a')].map((b) => b.textContent), ['Stay here', 'Play again']);
    assert.ok(t.q('transport-play').parentElement.hasAttribute('data-end-card'), 'Loop and Speed are away');
    assert.equal(t.q('part-change'), null);
    assert.equal(t.q('transport-mix'), null);
    assert.equal(t.dom.findAll('[data-testid="set-next-stop"]').length, 1);
    assert.equal(t.q('end-card'), null, 'never both cards');
    assert.equal(t.q('section-strip'), null);
    assert.equal(t.q('set-next-count').getAttribute('aria-hidden'), 'true', 'a screen reader does not hear every second');
    await t.wait(2000);
    assert.equal(t.text(), 'Starts in 3');
    assert.deepEqual(t.rig.went, []);
    await t.wait(3000);
    assert.deepEqual(t.rig.went, ['/jobs/job-2?set=demo']);
    await t.wait(3000);
    assert.equal(t.rig.went.length, 1);
  });
});

test('Stay here: it does not start, focus goes to the green button, "Next song ›" is still there, and the next end counts again', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.tap('set-next-stop');
    assert.equal(t.q('set-next-stop'), null);
    assert.equal(document.activeElement, t.q('transport-play'));
    assert.equal(t.q('transport-play').textContent, 'Play again');
    assert.equal(t.q('next-card'), null);
    assert.ok(t.q('end-card'), 'the usual end card is back, at once');
    assert.equal(t.text(), '1 of 2 · Friday gig');
    await t.wait(9000);
    assert.deepEqual(t.rig.went, []);
    await t.dom.act(() => t.engine().play());
    await t.end();
    assert.equal(t.text(), 'Starts in 5');
  });
});

test('Stop while the next page is already opening: it opens without starting', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.wait(5000);
    assert.equal(auto.leavingForNext('job-1'), true);
    await t.tap('set-next-stop');
    assert.equal(auto.takeStart('job-2'), false);
  });
});

test('the green "Next song" and Space start it now; "Play again" on the card plays this one again', async () => {
  for (const start of [(t) => t.tap('transport-play'), (t) => t.dom.keydown(' ', { code: 'Space' })])
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await t.end();
      await start(t);
      assert.deepEqual(t.rig.went, ['/jobs/job-2?set=demo']);
    });
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.tap('next-again');
    await t.settle();
    assert.equal(t.status(), 'playing');
    assert.equal(t.engine().getSnapshot().positionSec, 0);
    assert.equal(t.q('next-card'), null);
    assert.equal(document.activeElement, t.q('transport-play'));
    await t.wait(9000);
    assert.deepEqual(t.rig.went, [], 'the countdown is taken back');
  });
});

test('"Next song ›" in the row, during a countdown under an open sheet, starts it now; with a modifier key, or with no countdown, it stays a link', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    const click = (init) => { const e = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }); t.q('set-next').dispatchEvent(e); return e.defaultPrevented; };
    await t.dom.act(() => assert.equal(click({}), false, 'while the song plays'));
    // The row counts only while a chord sheet is open over the card (chord-shape gate): here on its own.
    let now = 0;
    await t.dom.unmountAll();
    await t.dom.mount(React.createElement(SetNextRow, { list: listOf(song(1), song(2)).list, at: 0, songEnded: true, countdown: { left: 3, onStop() {}, onNow: () => { now += 1; return true; } } }));
    for (const other of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])
      await t.dom.act(() => assert.equal(click(other), false, `a new tab: ${JSON.stringify(other)}`));
    assert.equal(now, 0);
    await t.dom.act(() => assert.equal(click({}), true));
    assert.equal(now, 1);
  });
});

test('Replay or a seek takes the countdown back', async () => {
  for (const act of [(e) => e.play(), (e) => e.seek(3)]) {
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await t.end();
      await t.dom.act(() => act(t.engine()));
      assert.equal(t.q('set-next-stop'), null);
      await t.wait(9000);
      assert.deepEqual(t.rig.went, []);
    });
  }
});

test('a replay or a seek while the next page is opening: it opens without starting', async () => {
  for (const act of [(e) => e.play(), (e) => e.seek(3)]) {
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await t.end();
      await t.wait(5000);
      assert.deepEqual(t.rig.went, ['/jobs/job-2?set=demo']);
      assert.equal(t.text(), 'Starting…');
      assert.ok(t.q('set-next-stop'), 'it can still be stopped');
      await t.dom.act(() => act(t.engine()));
      assert.equal(auto.takeStart('job-2'), false);
      assert.equal(t.q('set-next-stop'), null);
      // The song ends again before that page came: it is asked for again.
      await t.end();
      await t.wait(5000);
      assert.equal(t.rig.went.length, 2);
      assert.equal(auto.takeStart('job-2'), true);
    });
  }
});

test('the next page is asked for once: a second tap, or a menu closed meanwhile, asks for nothing', async () => {
  await scene({ sets: [listOf(song(1), song(2))], signUpHref: '/signup' }, async (t) => {
    await played(t);
    await t.end();
    const loads = [];
    const click = async () => {
      const was = Object.getOwnPropertyDescriptor(globalThis, 'location');
      Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign: (h) => loads.push(h) } });
      try { await t.tap('transport-play'); } finally { Object.defineProperty(globalThis, 'location', was); }
    };
    await click();
    await click();
    assert.deepEqual(loads, [], 'a double tap must not load the page itself');
    await t.tap('player-more');
    await t.tap('player-more');
    await t.wait(5100);
    assert.equal(t.text(), 'Starting…');
    assert.equal(t.q('player-signup'), null, 'the sign-up card does not flash');
    assert.equal(t.rig.went.length, 1);
    await click();
    assert.deepEqual(loads, ['/jobs/job-2?set=demo'], 'still not here: now the button loads it');
  });
});

test('a next page that never comes: the row stops saying "Starting…" when the request is over', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    const real = globalThis.setTimeout;
    let over = null;
    globalThis.setTimeout = (f, ms, ...a) => { if (ms === auto.REQUEST_MS) over = f; return real(f, ms, ...a); };
    try {
      await t.wait(5000);
    } finally {
      globalThis.setTimeout = real;
    }
    await t.dom.act(() => over());
    assert.equal(t.text(), '1 of 2 · Friday gig');
    assert.equal(t.q('set-next-stop'), null);
  });
});

test('Stop while the next page is opening, with the menu open: the end card takes focus, so the menu closes with its Back entry (QA F2)', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.wait(5000);
    await t.tap('player-more');
    await t.settle();
    assert.equal(history.state?.sheetDepth ?? 0, 0);
    // A click that does not move focus (a screen reader's), as a pointer tap outside closes the menu anyway.
    await t.dom.act(() => document.querySelector('[data-testid="set-next-stop"]').click());
    await t.settle();
    assert.equal(document.querySelector('[data-testid="player-more"]').getAttribute('aria-expanded'), 'false', 'focus went to the end card, out of the menu');
    assert.equal(history.state?.sheetDepth ?? 0, 0, 'no Back entry left for a closed menu');
  });
});

test('the next song opens at 5 seconds, not before', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.wait(4000);
    assert.equal(t.text(), 'Starts in 1');
    assert.deepEqual(t.rig.went, []);
  });
});

test('a page that slept through the countdown counts again; a hidden one with slow timers just opens', async () => {
  const hide = (v) => Object.defineProperty(document, 'hidden', { configurable: true, get: () => v });
  for (const [hidden, late, opens] of [[false, 1000, true], [false, 10_000, false], [false, 20 * 60_000, false], [true, 60_000, true], [true, 20 * 60_000, false]]) {
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await t.end();
      hide(hidden);
      try {
        await t.wait(5000 + late);
        assert.equal(t.rig.went.length, opens ? 1 : 0, `hidden ${hidden}, ${late} ms late`);
        if (opens) return;
        assert.equal(t.text(), 'Starts in 5');
        await t.wait(5000);
        assert.equal(t.rig.went.length, 1);
      } finally {
        delete document.hidden;
      }
    });
  }
});

test('the open Mix sheet and Song info hold it too', async () => {
  const open = {
    mix: (t) => t.tap('transport-mix'),
    info: async (t) => {
      await t.tap('player-more');
      const item = [...document.querySelectorAll('#player-menu button')].find((b) => /song info/i.test(b.textContent));
      await t.dom.act(() => item.click());
    },
  };
  for (const [name, go] of Object.entries(open)) {
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await go(t);
      assert.equal(t.q('player-menu'), null);
      await t.end();
      if (name === 'mix') assert.equal(t.q('next-card'), null, 'not behind the sheet');
      assert.doesNotMatch(document.body.textContent, /Starts in|Starting/, name);
      await t.wait(9000);
      assert.deepEqual(t.rig.went, [], name);
    });
  }
});

test('the part sheet and the Speed sheet hold it: 5 seconds again once they are closed', async () => {
  for (const [button, sheet] of [['part-change', 'part-sheet'], ['transport-speed', 'speed-sheet']])
    await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
      await played(t);
      await t.tap(button);
      assert.ok(t.q(sheet), sheet);
      await t.end();
      assert.doesNotMatch(document.body.textContent, /Starts in|Starting/, sheet);
      await t.wait(9000);
      assert.deepEqual(t.rig.went, [], sheet);
      await t.dom.act(() => t.q(sheet).querySelector('.sheetClose').click());
      await t.settle();
      assert.match(document.body.textContent, /Starts in 5/, `${sheet}: closed, it counts from the start`);
    });
});

test('an open menu holds it: 5 seconds again once it is closed', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.tap('player-more');
    await t.end();
    assert.equal(t.text().trim(), '', 'nothing counts');
    await t.wait(9000);
    assert.deepEqual(t.rig.went, []);
    await t.tap('player-more');
    await t.settle();
    assert.equal(t.text(), 'Starts in 5');
  });
});

test('the set is read again at the end: a song that was still being made is the next one when it is ready', async () => {
  await scene({ sets: [listOf(song(1), song(2, 'processing'), song(3)), listOf(song(1), song(2), song(3))] }, async (t) => {
    await played(t);
    assert.equal(t.q('set-next').getAttribute('href'), '/jobs/job-3?set=demo');
    await t.end();
    assert.equal(t.dom.find('#next-title').textContent, 'Next: Song 2');
    await t.wait(5000);
    assert.deepEqual(t.rig.went, ['/jobs/job-2?set=demo']);
  });
});

test('no answer to that read: the set as it was is used, after 3 seconds at most', async () => {
  await scene({ sets: [listOf(song(1), song(2)), 'fail'] }, async (t) => {
    await played(t);
    await t.end();
    assert.equal(t.text(), 'Starts in 5');
  });
  await scene({ sets: [listOf(song(1), song(2)), 'hang'] }, async (t) => {
    await played(t);
    await t.end();
    assert.equal(t.q('set-next-stop'), null);
    await t.dom.advance(3100);
    assert.equal(t.text(), 'Starts in 5');
  });
});

test('songs that cannot play are skipped, and the countdown says how many', async () => {
  await scene({ sets: [listOf(song(1), song(2, 'expired'), song(3))] }, async (t) => {
    await played(t);
    await t.end();
    assert.equal(t.text(), 'Starts in 5');
    assert.match(t.q('next-card').textContent, /Skipped 1 song that can’t play now\./);
  });
});

test('nothing starts by itself at the last song, or when only a chart comes next', async () => {
  for (const [items, text, href] of [
    [[song(1)], null, null],
    [[song(1), song(2, 'expired')], 'Skipped 1 song that can’t play now.', null],
    [[song(1), song(2, 'expired', { chart: true }), song(3)], 'Next: Song 2 (chords only)', '/sets/demo?song=item-2'],
  ]) {
    await scene({ sets: [listOf(...items)] }, async (t) => {
      await played(t);
      await t.end();
      assert.equal(t.q('set-next-stop'), null);
      assert.equal(t.text(), text);
      assert.equal(t.q('set-next')?.getAttribute('href') ?? null, href);
      await t.wait(9000);
      assert.deepEqual(t.rig.went, []);
    });
  }
});

test('the next song is still being made: the row names it, then offers it, and never starts it by surprise', async () => {
  const waiting = listOf(song(1), song(2, 'processing'));
  await scene({ sets: [waiting, waiting, listOf(song(1), song(2))] }, async (t) => {
    const real = globalThis.setInterval;
    let poll = null;
    globalThis.setInterval = (f, ms, ...a) => { if (ms === 10_000) poll = f; return real(f, ms, ...a); };
    try {
      await played(t);
      assert.equal(t.text(), 'Skipped 1 song that can’t play now.', 'as before while the song plays');
      await t.end();
      assert.equal(t.text(), 'Still being made: Song 2');
      assert.equal(t.q('set-next'), null);
      await t.dom.act(() => poll());
      await t.settle();
      assert.equal(t.q('set-next').getAttribute('href'), '/jobs/job-2?set=demo');
      assert.equal(t.q('set-next-stop'), null);
      await t.wait(9000);
      assert.deepEqual(t.rig.went, []);
    } finally {
      globalThis.setInterval = real;
    }
  });
});

test('a song still being made is looked for 60 times at most', async () => {
  await scene({ sets: [listOf(song(1), song(2, 'processing'))] }, async (t) => {
    const real = [globalThis.setInterval, globalThis.clearInterval];
    let poll = null;
    let id = null;
    let cleared = false;
    globalThis.setInterval = (f, ms, ...a) => { const h = real[0](f, ms, ...a); if (ms === 10_000) { poll = f; id = h; } return h; };
    globalThis.clearInterval = (h) => { if (h === id) cleared = true; return real[1](h); };
    try {
      await played(t);
      await t.end();
      for (let i = 0; i < 59; i += 1) await t.dom.act(() => poll());
      assert.equal(cleared, false);
      await t.dom.act(() => poll());
      assert.equal(cleared, true);
    } finally {
      [globalThis.setInterval, globalThis.clearInterval] = real;
    }
  });
});

test('on a computer the Mix is part of the page, so it does not hold the countdown', async () => {
  await scene({ sets: [listOf(song(1), song(2))], desktop: true }, async (t) => {
    await played(t);
    assert.equal(t.q('player').getAttribute('data-layout'), 'desktop');
    await t.end();
    assert.equal(t.text(), 'Starts in 5');
    // The green "Next song" stands in the card, and "Stay here" keeps it in the card that follows.
    assert.ok(t.q('next-card').contains(t.q('transport-play')));
    assert.equal(t.q('transport-play').textContent, 'Next song');
    await t.tap('set-next-stop');
    assert.ok(t.q('end-card').contains(t.q('transport-play')));
    assert.equal(document.activeElement, t.q('transport-play'));
  });
});

test('signed out: the sign-up card waits for the countdown, and shows after Stop and after the last song', async () => {
  await scene({ sets: [listOf(song(1), song(2))], signUpHref: '/signup' }, async (t) => {
    await played(t);
    await t.end();
    assert.equal(t.q('player-signup'), null);
    await t.tap('set-next-stop');
    assert.ok(t.q('player-signup'));
  });
  await scene({ sets: [listOf(song(1))], signUpHref: '/signup' }, async (t) => {
    await played(t);
    await t.end();
    assert.ok(t.q('player-signup'));
  });
});

// ── the next player ──────────────────────────────────────────────────────────

/** Song 1 ends, its page goes and song 2's opens, as the app's navigation does it. */
async function toSecond(t) {
  await played(t);
  await t.end();
  await t.wait(5000);
  assert.deepEqual(t.rig.went, ['/jobs/job-2?set=demo']);
  await t.dom.unmountAll();
  await t.open('job-2');
}

test('the next song starts when it has loaded, with no tap, on the first song\'s context and element', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    const [a, b] = t.rig.engines;
    assert.equal(b.given, a.ctx);
    assert.equal(b.primed, 1, 'woken at once, not when the stems are in');
    assert.equal(a.ctx.closed, 0);
    assert.equal(t.rig.outputs.length, 1, 'no second <audio>');
    assert.ok(t.rig.calls.includes('element rebound'));
    await t.dom.act(() => t.rig.loads.at(-1).o.onProgress(3, 6));
    assert.equal(t.q('start-pending').textContent, 'Starting as soon as the song is ready.');
    assert.equal(t.status(), 'idle');
    await t.loaded();
    assert.equal(t.status(), 'playing');
    assert.equal(t.q('start-card'), null);
    assert.equal(document.activeElement, t.q('transport-play'));
    await t.dom.unmountAll();
    assert.equal(a.ctx.closed, 1, 'closed with the last song');
    assert.equal(t.rig.outputs[0].disposed, true);
  });
});

test('on the next song\'s page phone Back closes an open menu as usual', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    await t.loaded();
    await t.tap('player-more');
    await t.settle();
    assert.equal(history.state?.sheetDepth, 1);
  });
});

test('it starts behind another tab too: a set plays on while the musician looks elsewhere', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      await t.loaded();
      assert.equal(t.status(), 'playing');
    } finally {
      delete document.hidden;
    }
  });
});

test('your part is muted: the next song counts one bar in, but behind another tab it starts at once', async () => {
  for (const hidden of [false, true])
    await scene({ sets: [listOf(song(1), song(2))], part: 'bass' }, async (t) => {
      await toSecond(t);
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      try {
        await t.loaded();
        assert.deepEqual(t.muted(), ['bass']);
        assert.equal(t.status(), hidden ? 'playing' : 'ready');
        assert.equal(t.q('count-in') === null, hidden);
      } finally {
        delete document.hidden;
      }
    });
});

test('it starts as Play would: the remembered part is muted, and the count-in counts when it is on', async () => {
  await scene({ sets: [listOf(song(1), song(2))], part: 'bass', countIn: true }, async (t) => {
    await toSecond(t);
    await t.loaded();
    assert.deepEqual(t.muted(), ['bass']);
    assert.equal(t.q('count-in').getAttribute('data-beat'), '4');
    assert.equal(t.status(), 'ready');
    await t.dom.advance(1200);
    assert.equal(t.status(), 'playing');
  });
  await scene({ sets: [listOf(song(1), song(2))], part: 'bass', missing: ['bass'] }, async (t) => {
    await toSecond(t);
    await t.loaded();
    assert.equal(t.status(), 'playing', 'a song without that part plays whole');
    assert.deepEqual(t.muted(), []);
  });
});

test('the count-in clicks keep their context too', async () => {
  await scene({ sets: [listOf(song(1), song(2))], countIn: true }, async (t) => {
    await t.loaded();
    await t.tap('start-whole');
    await t.dom.advance(1200);
    assert.equal(t.rig.clickCtx.length, 1);
    await t.end();
    await t.wait(5000);
    await t.dom.unmountAll();
    await t.open('job-2');
    await t.loaded();
    assert.equal(t.rig.clickCtx.length, 1);
    assert.notEqual(t.rig.clickCtx[0].state, 'closed');
    await t.dom.unmountAll();
    assert.equal(t.rig.clickCtx[0].state, 'closed');
  });
});

test('it can be cancelled while it loads, and a song that does not load says so and starts nothing', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    await t.dom.act(() => t.rig.loads.at(-1).o.onProgress(3, 6));
    await t.dom.act(() => t.q('start-cancel').click());
    await t.loaded();
    assert.equal(t.status(), 'ready');
    assert.ok(t.q('start-card'));
  });
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    await t.dom.act(async () => t.rig.loads.at(-1).reject(new Error('x')));
    await t.settle();
    assert.ok(t.q('player-notice'));
    assert.equal(t.q('start-pending'), null);
  });
});

test('a browser that still refuses the sound: "Tap to resume sound" is the next tap', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await toSecond(t);
    await t.loaded();
    await t.dom.act(() => t.engine().set({ status: 'ready', audioBlocked: true }));
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Tap to resume sound');
    await t.tap('transport-play');
    assert.equal(t.status(), 'playing');
  });
});

test('any other way in shows the start card: nobody asked, or another song was asked for', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await t.loaded();
    assert.equal(t.status(), 'ready');
    assert.ok(t.q('start-card'));
    await t.dom.unmountAll();
    assert.equal(t.rig.engines[0].ctx.closed, 1, 'an ordinary leave closes the sound');
    auto.requestNext('job-2');
    await t.open('job-3');
    await t.loaded();
    assert.equal(t.status(), 'ready');
    assert.equal(auto.takeStart('job-2'), false);
  });
});

test('"Play the set" on the set page: the tap opens the sound, and song 1 starts by itself with one bar of count when a part is saved', async () => {
  for (const part of ['guitar', undefined]) {
    await scene({ sets: [listOf(song(1), song(2))], part, jobId: 'job-9' }, async (t) => {
      await t.dom.unmountAll(); // the set page has no player
      const before = [t.rig.outputs.length, t.rig.clickCtx.length];
      const tap = (over = {}) => {
        const e = { button: 0, defaultPrevented: false, prevented: 0, preventDefault() { this.prevented += 1; }, ...over };
        onPlaySetLink(e, 'job-1', '/jobs/job-1?set=demo');
        return e.prevented;
      };
      for (const over of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) assert.equal(tap(over), 0, 'a new tab is the browser’s own');
      assert.deepEqual([t.rig.went, t.rig.clickCtx.length], [[], before[1]]);
      assert.equal(tap(), 1);
      assert.equal(tap(), 1, 'a double tap: the second is not the browser’s either');
      assert.deepEqual(t.rig.went, ['/jobs/job-1?set=demo'], 'and opens the player once');
      const opened = t.rig.clickCtx.slice(before[1]);
      assert.deepEqual(opened.map((c) => c.state), ['running', 'running'], 'the song’s and the count’s, both started inside the tap');
      await t.open('job-1');
      assert.equal(t.engine().given, opened[0], 'the player goes on with the sound the tap opened');
      assert.equal(t.rig.outputs.length, before[0] + 1, 'and with its phone route');
      assert.equal(t.q('start-card'), null, 'no question first');
      await t.loaded();
      if (part) {
        assert.deepEqual(t.muted(), [part]);
        assert.equal(t.q('count-in').getAttribute('data-beat'), '4');
        await t.dom.advance(1300); // four beats at 240 BPM
      }
      assert.equal(t.status(), 'playing');
      assert.equal(t.q('count-in'), null);
    });
  }
});

// ── phone QA 12-24, P1: no signal ────────────────────────────────────────────

const signal = (on) => {
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => on });
  if (on) globalThis.window.dispatchEvent(new window.Event('online'));
};
const clickNext = async (t, init) => {
  const e = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  await t.dom.act(() => { t.q('set-next').dispatchEvent(e); });
  return e.defaultPrevented;
};

test('P1: "Next song" with no signal keeps the song playing and says so; with the signal back it opens', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    signal(false);
    assert.equal(await clickNext(t), true, 'the browser must not leave the page');
    assert.equal(t.text(), 'No connection. Try again.');
    assert.equal(t.q('set-next-text').getAttribute('role'), 'status', 'a screen reader hears it');
    assert.equal(t.status(), 'playing');
    assert.ok(t.q('set-next'), 'it can be tried again');
    assert.equal(await clickNext(t, { metaKey: true }), false, 'a new tab stays a new tab');
    await t.dom.act(() => signal(true));
    assert.equal(t.text(), '1 of 2 · Friday gig');
    assert.equal(await clickNext(t), false);
  });
});

test('P1: with no signal the countdown opens nothing, says why, and the next tap works once it is back', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    signal(false);
    await t.wait(5000);
    await t.settle();
    assert.deepEqual(t.rig.went, []);
    assert.equal(t.q('next-card'), null);
    assert.equal(t.text(), 'No connection. Try again.');
    await t.dom.act(() => signal(true));
    assert.equal(await clickNext(t), false, 'an ordinary link again');
  });
});

test('P1: without a signal the green button of the countdown does not load the page either', async () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'location');
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    const loads = [];
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign: (h) => loads.push(h) } });
    try {
      await played(t);
      await t.end();
      signal(false);
      assert.ok(t.q('next-card'), 'the countdown card is up');
      await t.tap('transport-play');
      await t.settle();
      assert.deepEqual(loads, [], 'the green button must not load the page');
      assert.deepEqual(t.rig.went, []);
      assert.equal(t.status(), 'ended', 'the song is not started again by that tap');
      assert.ok(t.q('set-next'), 'the link is there to try again');
    } finally {
      if (real) Object.defineProperty(globalThis, 'location', real); else delete globalThis.location;
      signal(true);
    }
  });
});

test('P1: signal lost while the next page is opening: the request is taken back', async () => {
  await scene({ sets: [listOf(song(1), song(2))] }, async (t) => {
    await played(t);
    await t.end();
    await t.tap('transport-play');
    assert.equal(auto.willStart('job-2'), true);
    signal(false);
    await t.tap('transport-play');
    assert.equal(auto.willStart('job-2'), false);
    signal(true);
  });
});
