// Loop trainer (29C) through the REAL Player: its load effect, onSpeed / onTrainerSpeed and the
// lock-screen wiring, over a fake engine and stem loader (the play-start-card.test.mjs rig).
// Pins the speed memory: the trainer's own steps are never written as the song's remembered
// speed; turning it off before it finishes puts the earlier speed back; finishing stays at 100%;
// a manual pick while it runs turns it off and IS remembered.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { COUNT_IN_KEY } from '../src/lib/play/count-in.ts';
import { PART_STORAGE_KEY } from '../src/lib/play/presets.ts';
import { SPEED_KEY_PREFIX } from '../src/lib/play/stretch.ts';

const graph = buildModuleGraph({
  name: 'play-loop-trainer-player',
  entries: ['components/play/Player.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = () => createElement('div', { 'data-testid': 'chord-overlay' });
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    'lib/play/engine.ts': `
      export const PLAYBACK_RATES = [1, 0.9, 0.75];
      export const isPlaybackRate = (r) => PLAYBACK_RATES.includes(r);
      export function createPlayEngine() { return globalThis.__trainerRig.makeEngine(); }`,
    'lib/play/load-stems.ts': `
      export class StemLoadError extends Error {}
      export function loadStems(jobId, o) { return globalThis.__trainerRig.load(jobId, o); }
      export function zeroSourceReason() { return null; }`,
    'lib/play/device-support.ts': `
      export const LIGHT_AUDIO_NOTE = 'Lower audio quality here.';
      export function readDeviceSignals() { return {}; }
      export function playbackProfile() { return { backgroundOutput: false, decodeSampleRate: 48000, reason: null }; }
      export function demoDecodeLanes() { return 1; }`,
    'lib/play/background-audio.ts': `
      export function createBackgroundOutput() { return null; }
      export function routeLatencySec() { return 0; }
      export function setPlaybackAudioSession() { return true; }
      export function wireAudioResume() { return () => {}; }
      export function wireMediaSession(_, o) { globalThis.__trainerRig.media = o; return null; }`,
  },
});
const React = (await import('react')).default;
const Player = (await import(graph.url('components/play/Player.tsx'))).default;

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const LOOP = { startSec: 47, endSec: 66 };
const JOB = 'job-trainer';
const KEY = SPEED_KEY_PREFIX + JOB;

class SilentCtx {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { return Promise.resolve(); }
}

function makeRig() {
  const rig = {
    rates: [], loads: [], engine: null, media: null,
    load(jobId, o) {
      return new Promise((resolve) => {
        rig.loads.push({ finish: () => resolve({
          sources: [{ name: 'drums', bytes: new ArrayBuffer(8) }], stemFailures: [], stemOutcome: {},
          healStem: async () => null, healOutcome: () => null, commitStem: async () => false, finish: async () => {},
        }) });
        void o;
      });
    },
    makeEngine() {
      const subs = new Set();
      let snap = { status: 'idle', positionSec: 0, durationSec: 0, loop: null, degraded: null, error: null, playbackRate: 1, stems: [] };
      const set = (over) => { snap = { ...snap, ...over }; for (const f of subs) f(snap); };
      rig.set = set;
      rig.engine = {
        canChangeSpeed: true,
        getSnapshot: () => snap,
        subscribe: (f) => { subs.add(f); return () => subs.delete(f); },
        async load() {
          set({ status: 'ready', durationSec: 120, stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })) });
        },
        prime() {}, play() { set({ status: 'playing' }); }, pause() { set({ status: 'ready' }); },
        seek(t) { set({ positionSec: t }); },
        setGain() {}, setMute() {}, setSolo() {},
        setLoop(loop) { set({ loop, ...(loop ? { positionSec: loop.startSec } : {}) }); },
        setPlaybackRate(r) {
          rig.rates.push(r);
          if (r !== 1 && !rig.engine.canChangeSpeed) return; // as the engine: refused, no emit
          set({ playbackRate: r });
        },
        resumeAudio() {},
        audioLatency: () => ({ outputLatency: 0, baseLatency: 0 }), stretchLatencySec: () => 0,
        onAudioStateChange: () => () => {}, dispose() {},
      };
      return rig.engine;
    },
  };
  return rig;
}

async function scene(saved, body) {
  await withDom(async (dom) => {
    const rig = makeRig();
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.__trainerRig = rig;
    globalThis.AudioContext = SilentCtx;
    for (const k of [COUNT_IN_KEY, PART_STORAGE_KEY, KEY]) globalThis.localStorage.removeItem(k);
    if (saved) globalThis.localStorage.setItem(KEY, saved);
    await dom.mount(React.createElement(Player, { jobId: JOB, loops: [], title: 'Lucky Ticket', bpm: 100, musicalKey: null }));
    const q = (id) => dom.find(`[data-testid="${id}"]`);
    await dom.act(async () => { rig.loads.at(-1).finish(); await new Promise((r) => setTimeout(r, 0)); });
    for (let i = 0; i < 6; i += 1) await dom.advance(1);
    const t = {
      dom, rig, q,
      tap: (id) => dom.act(() => q(id).click()),
      /** In the Speed sheet, opened when it is closed (it closes itself after a pick or the switch). */
      sheet: async (id) => { if (!q('speed-sheet')) await t.tap('transport-speed'); await t.tap(id); },
      at: (positionSec) => dom.act(() => rig.set({ positionSec })),
      /** Play to the loop's end and wrap to its start. */
      wrap: async () => { await t.at(60); await t.at(65.9); await t.at(47.05); },
      remembered: () => globalThis.localStorage.getItem(KEY),
      rate: () => rig.engine.getSnapshot().playbackRate,
      pill: () => q('transport-speed')?.textContent ?? null,
      /** The switch in the Speed sheet; looks, then closes the sheet again. */
      on: async () => {
        if (!q('speed-sheet')) await t.tap('transport-speed');
        const on = q('loop-trainer-toggle')?.getAttribute('aria-checked') === 'true';
        await dom.act(() => q('speed-sheet').querySelector('button').click());
        return on;
      },
    };
    try {
      await t.tap('start-whole');
      await dom.act(() => rig.engine.setLoop(LOOP));
      await body(t);
    } finally {
      await dom.unmountAll();
      delete globalThis.__trainerRig;
      delete globalThis.AudioContext;
      for (const k of [COUNT_IN_KEY, PART_STORAGE_KEY, KEY]) globalThis.localStorage.removeItem(k);
    }
  });
}

test('the trainer never writes the remembered speed; off mid-run puts the earlier speed back', async () => {
  await scene('0.9', async (t) => {
    assert.equal(t.rate(), 0.9, 'the song opened at its remembered 90%');
    await t.sheet('loop-trainer-toggle');
    assert.equal(await t.on(), true);
    assert.equal(t.rate(), 0.75);
    assert.equal(t.remembered(), '0.9', 'the 75% step is not remembered');
    await t.wrap();
    assert.equal(t.pill(), 'Speed 75% · 2 of 3 · 2/3');
    await t.sheet('loop-trainer-toggle');
    assert.equal(await t.on(), false);
    assert.equal(t.rate(), 0.9, 'back to the speed from before the trainer');
    assert.equal(t.remembered(), '0.9');
    // On again, then the loop goes away: the same.
    await t.sheet('loop-trainer-toggle');
    assert.equal(t.rate(), 0.75);
    await t.dom.act(() => t.rig.engine.setLoop(null));
    assert.equal(await t.on(), false);
    assert.equal(t.rate(), 0.9);
    assert.equal(t.remembered(), '0.9');
  });
});

test('finishing stays at 100% without writing; a manual pick while running turns it off and is remembered', async () => {
  await scene('0.9', async (t) => {
    await t.sheet('loop-trainer-toggle');
    for (let i = 0; i < 6; i++) await t.wrap();
    assert.equal(await t.on(), false, 'finished');
    assert.equal(t.rate(), 1, 'stays at 100%');
    assert.equal(t.remembered(), '0.9', 'not written: the song still opens at 90% next time');
    await t.sheet('loop-trainer-toggle');
    assert.equal(t.rate(), 0.75);
    await t.sheet('speed-75');
    assert.equal(await t.on(), false, 'a manual pick turns it off');
    assert.equal(t.rate(), 0.75, 'and keeps the pick');
    assert.equal(t.remembered(), '0.75', 'the manual pick is remembered, as before');
  });
  await scene(null, async (t) => {
    await t.sheet('loop-trainer-toggle');
    await t.sheet('speed-90');
    assert.equal(await t.on(), false);
    assert.equal(t.rate(), 0.9);
    assert.equal(t.remembered(), '0.9');
  });
});

test('a lock-screen seek resets the pass count like an on-screen one', async () => {
  await scene(null, async (t) => {
    await t.sheet('loop-trainer-toggle');
    await t.wrap();
    assert.equal(t.pill(), 'Speed 75% · 2 of 3 · 2/3');
    await t.at(64);
    await t.dom.act(() => t.rig.media.onSeek(47));
    assert.equal(t.rig.engine.getSnapshot().positionSec, 47, 'the engine seeked');
    assert.equal(t.pill(), 'Speed 75% · 1 of 3 · 1/3', 'passes reset');
  });
});

test('speed stops working after the start: the trainer turns off and nothing says 75%', async () => {
  await scene(null, async (t) => {
    await t.sheet('loop-trainer-toggle');
    assert.equal(t.pill(), 'Speed 75% · 1 of 3 · 1/3');
    // The stretch fails: the engine falls back to 100% and can no longer slow down.
    t.rig.engine.canChangeSpeed = false;
    await t.dom.act(() => t.rig.set({ playbackRate: 1 }));
    assert.equal(t.pill(), null, 'no Speed button, so nothing says 75%');
    assert.equal(t.q('speed-sheet'), null);
    assert.equal(t.remembered(), null, 'nothing written');
  });
});
