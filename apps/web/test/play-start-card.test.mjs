// The start card ("What do you play?", components/play/StartCard.tsx).
//   * showStartCard: the whole rule for when it shows;
//   * the REAL Player (load effect, callbacks, count wiring) with a fake engine, stem loader
//     and phone output: a tap when ready, a tap while loading, Cancel, a hidden tab, a missing
//     part, no tempo, the count-in toggle, a second visit, a load error, a new song, focus;
//   * the real engine and click sink: prime() opens ONE context in the tap and load() reuses it.
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { COUNT_IN_KEY, createClickSink } from '../src/lib/play/count-in.ts';
import { MIXER_MEMORY_KEY_PREFIX } from '../src/lib/auth/sign-out-tabs.ts';
import { PART_STORAGE_KEY } from '../src/lib/play/presets.ts';
import { WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { unavailableMessage } from '../src/components/ChordOverlay.helpers.ts';

const graph = buildModuleGraph({
  name: 'play-start-card',
  entries: ['components/play/Player.tsx', 'components/play/StartCard.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = (p) => createElement('div', { 'data-testid': 'chord-overlay' }, p.view === 'stage' && globalThis.__noChords ? p.emptyStage(globalThis.__noChords.why) : null);
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    // The engine: state and calls live on globalThis.__startRig (set per test).
    'lib/play/engine.ts': `
      export const PLAYBACK_RATES = [1, 0.9, 0.75];
      export const isPlaybackRate = (r) => PLAYBACK_RATES.includes(r);
      export function createPlayEngine() { return globalThis.__startRig.makeEngine(); }`,
    'lib/play/load-stems.ts': `
      export class StemLoadError extends Error {}
      export function loadStems(jobId, o) { return globalThis.__startRig.load(jobId, o); }
      export function zeroSourceReason() { return null; }`,
    // The phone: the <audio> output route is taken.
    'lib/play/device-support.ts': `
      export const LIGHT_AUDIO_NOTE = 'Lower audio quality here.';
      export function readDeviceSignals() { return {}; }
      export function demoDecodeLanes() { return 1; }
      export function playbackProfile() { return { backgroundOutput: true, decodeSampleRate: 24000, reason: 'mobile' }; }`,
    'lib/play/background-audio.ts': `
      export function createBackgroundOutput() {
        const rig = globalThis.__startRig;
        return {
          routed: true,
          createOutput: () => ({}),
          play() { rig.calls.push('element.play'); },
          pause() { rig.calls.push('element.pause'); },
          ensurePlaying() {},
          dispose() {},
        };
      }
      export function routeLatencySec(src, routed) { return routed ? globalThis.__startRig.routeSec : 0; }
      export function setPlaybackAudioSession() { return true; }
      export function wireAudioResume() { return () => {}; }
      export function wireMediaSession(_, o) { globalThis.__startRig.media = o; return null; }`,
  },
});
const React = (await import('react')).default;
const Player = (await import(graph.url('components/play/Player.tsx'))).default;
const Card = await import(graph.url('components/play/StartCard.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const BPM = 240; // one bar = 1 s

class SilentCtx {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; globalThis.__startRig?.calls.push('click ctx'); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { return Promise.resolve(); }
  createOscillator() { return { frequency: {}, connect() {}, start() {}, stop() {} }; }
  createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
}

function makeRig({ missing = [] } = {}) {
  const rig = {
    calls: [], routeSec: 0, loads: [], engine: null,
    load(jobId, o) {
      return new Promise((resolve, reject) => {
        rig.loads.push({ jobId, progress: (n) => o.onProgress(n, 6), reject, finish: () => resolve({
          sources: [{ name: 'drums', bytes: new ArrayBuffer(8) }], stemFailures: [], stemOutcome: {},
          healStem: async () => null, healOutcome: () => null, commitStem: async () => false, finish: async () => {},
        }) });
      });
    },
    makeEngine() {
      const subs = new Set();
      let snap = { status: 'idle', positionSec: 0, durationSec: 0, loop: null, degraded: null, error: null, playbackRate: 1, stems: [] };
      const set = (over) => { snap = { ...snap, ...over }; for (const f of subs) f(snap); };
      const stem = (name, over) => set({ stems: snap.stems.map((s) => (s.name === name ? { ...s, ...over } : s)) });
      rig.engine = {
        canChangeSpeed: true,
        getSnapshot: () => snap,
        subscribe: (f) => { subs.add(f); return () => subs.delete(f); },
        async load() {
          set({ status: 'ready', durationSec: 120, degraded: missing.length ? { missing } : null, stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })) });
        },
        prime() { rig.calls.push('engine.prime'); },
        play() { rig.calls.push('engine.play'); set({ status: 'playing', audioBlocked: false }); },
        block() { set({ status: 'ready', audioBlocked: true }); }, // iOS would not start the sound
        setPlain() { set({ audioBlocked: false }); },
        pause() { rig.calls.push('engine.pause'); set({ status: 'ready' }); },
        seek(t) { set({ positionSec: t }); },
        setGain(n, gain) { stem(n, { gain }); },
        setMute(n, muted) { rig.calls.push(`mute ${n} ${muted}`); stem(n, { muted }); },
        setSolo(n, soloed) { stem(n, { soloed }); },
        setLoop(loop) { set({ loop }); }, setPlaybackRate() {}, resumeAudio() {},
        audioLatency: () => ({ outputLatency: 0, baseLatency: 0 }), stretchLatencySec: () => 0,
        onAudioStateChange: () => () => {}, dispose() {},
      };
      return rig.engine;
    },
  };
  return rig;
}

/** Mounts the real Player over a stem load the test finishes itself. */
async function scene(opts, body) {
  await withDom(async (dom) => {
    const rig = makeRig(opts);
    globalThis.matchMedia = (query) => ({ matches: opts?.desktop === true && query.startsWith('(min-width: 1024px)'), addEventListener() {}, removeEventListener() {} });
    globalThis.__startRig = rig;
    globalThis.AudioContext = SilentCtx;
    for (const k of [COUNT_IN_KEY, PART_STORAGE_KEY]) globalThis.localStorage.removeItem(k);
    globalThis.sessionStorage?.clear();
    if (opts?.part) globalThis.localStorage.setItem(PART_STORAGE_KEY, opts.part);
    if (opts?.countIn) globalThis.localStorage.setItem(COUNT_IN_KEY, '1');
    const el = (jobId, more) => React.createElement(Player, { ...more, jobId, loops: opts?.loops ?? [], title: 'Lucky Ticket', bpm: opts && 'bpm' in opts ? opts.bpm : BPM, musicalKey: null });
    let host = await dom.mount(el('job-a'));
    const q = (id) => dom.find(`[data-testid="${id}"]`);
    const t = {
      dom, rig, q,
      tap: (id) => dom.act(() => { q(id).focus(); q(id).click(); }),
      progress: async (n = 3) => { await dom.act(() => rig.loads.at(-1).progress(n)); },
      finish: async () => { await dom.act(async () => { rig.loads.at(-1).finish(); await new Promise((r) => setTimeout(r, 0)); }); for (let i = 0; i < 6; i += 1) await dom.advance(1); },
      fail: async () => { await dom.act(async () => { rig.loads.at(-1).reject(new Error('x')); }); for (let i = 0; i < 4; i += 1) await dom.advance(1); },
      song: (jobId) => dom.rerender(host, el(jobId)),
      loadAgain: () => dom.rerender(host, el('job-a', { isDemo: true })), // the same song, its load started over
      reload: async (jobId) => { await dom.unmountAll(); host = await dom.mount(el(jobId)); },
      beat: () => q('count-in')?.getAttribute('data-beat') ?? null,
      status: () => rig.engine.getSnapshot().status,
      muted: () => rig.engine.getSnapshot().stems.filter((s) => s.muted).map((s) => s.name),
      focus: () => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName,
    };
    try {
      await body(t);
    } finally {
      await dom.unmountAll();
      delete globalThis.__startRig;
      delete globalThis.AudioContext;
      for (const k of [COUNT_IN_KEY, PART_STORAGE_KEY]) globalThis.localStorage.removeItem(k);
    }
  });
}
const setHidden = (hidden) => Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });

test('showStartCard: before the song has started, once it can be played or is really loading', () => {
  const base = { phaseKind: 'ready', loaded: 0, playable: true, status: 'ready', positionSec: 0, counting: false, started: false, closed: false, mixOpen: false, known: false, pending: false };
  const at = (o) => Card.showStartCard({ ...base, ...o });
  const loading = { phaseKind: 'loading', playable: false, status: 'idle' };
  assert.equal(at({}), true);
  assert.equal(at({ playable: false }), false, 'ready with an engine error');
  assert.equal(at({ ...loading, loaded: 1 }), true);
  assert.equal(at({ ...loading, loaded: 0 }), false, 'nothing in hand: the audio may have expired');
  for (const phaseKind of ['idle', 'no-stems', 'load-error', 'unsupported']) assert.equal(at({ phaseKind, playable: false, loaded: 3 }), false, phaseKind);
  // The part is known: nothing to ask, unless a tap in the card is still waiting for the song.
  assert.equal(at({ known: true }), false);
  assert.equal(at({ ...loading, loaded: 1, known: true }), false);
  assert.equal(at({ ...loading, loaded: 1, known: true, pending: true }), true);
  for (const o of [{ status: 'playing' }, { status: 'ended' }, { positionSec: 4 }, { counting: true }, { started: true }, { closed: true }, { mixOpen: true }])
    assert.equal(at(o), false, JSON.stringify(o));
});

test('copy: plain words, no em-dash; the count is promised only when there is one', () => {
  assert.equal(Card.pendingText('guitar'), 'Starting without guitar as soon as the song is ready.');
  assert.equal(Card.pendingText(null), 'Starting as soon as the song is ready.');
  assert.equal(Card.withoutLabel('drums'), 'Play without drums');
  assert.match(Card.START_TEXT, /count one bar/, 'the first play counts with the menu\'s switch off, so it says how much');
  assert.doesNotMatch(Card.START_TEXT_NO_COUNT, /count/);
  for (const s of Object.values(Card).filter((v) => typeof v === 'string')) assert.doesNotMatch(s, /\u2014|\u2013/);
});

test('ready: one tap on a part remembers it, mutes it, counts one bar with the toggle off, then plays', async () => {
  await scene({}, async (t) => {
    assert.equal(t.q('start-card'), null, 'nothing before a stem is in hand');
    await t.finish();
    assert.equal(t.q('start-card').querySelector('h2').textContent, 'What do you play?');
    assert.deepEqual([...t.dom.findAll('[data-testid^="start-part-"]')].map((b) => b.textContent), ['Guitar', 'Bass', 'Keys', 'Drums', 'Vocals']);
    assert.equal(t.q('start-close').getAttribute('aria-label'), 'Close and show the chords');
    assert.equal(t.focus(), 'BODY', 'the card took focus when it appeared');
    await t.tap('start-part-bass');
    assert.equal(globalThis.localStorage.getItem(PART_STORAGE_KEY), 'bass');
    assert.deepEqual(t.muted(), ['bass']);
    assert.equal(t.beat(), '4');
    assert.equal(t.status(), 'ready', 'the music waits for the count');
    assert.equal(t.q('start-card'), null);
    assert.equal(t.focus(), 'transport-play');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    assert.equal(globalThis.localStorage.getItem(COUNT_IN_KEY), null, 'the stored toggle is not touched');
    // Paused: the card is gone for good, and Play goes back to the user's own setting (no count).
    await t.dom.act(() => t.rig.engine.pause());
    assert.equal(t.q('start-card'), null);
    await t.tap('transport-play');
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'playing');
  });
});

test('a forced count cancels like any other: Play during it stops it and does not start it again', async () => {
  await scene({}, async (t) => {
    await t.finish();
    await t.tap('start-part-guitar');
    assert.equal(t.beat(), '4');
    t.rig.calls.length = 0;
    // A real tap: the pointerdown cancels, then the same gesture's click must be swallowed.
    await t.dom.pointer('pointerdown', t.q('transport-play'), { pointerType: 'touch', clientX: 1, clientY: 1 });
    await t.dom.act(() => t.q('transport-play').click());
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'ready');
    assert.deepEqual(t.rig.calls, ['element.pause'], 'un-primed, nothing played');
    // A click with no pointerdown (assistive tech) cancels too.
    await t.dom.advance(650);
    await t.dom.act(() => t.q('transport-play').click());
    // Nothing has been heard yet, so this is still the first play: it counts too.
    assert.equal(t.beat(), '4');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
  });
  await scene({}, async (t) => {
    await t.finish();
    await t.tap('start-part-guitar');
    await t.dom.act(() => t.q('transport-play').click());
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'ready');
  });
});

test('"Play the whole song" plays every part and follows the count-in setting', async () => {
  await scene({}, async (t) => {
    await t.finish();
    await t.tap('start-whole');
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), []);
    assert.equal(globalThis.localStorage.getItem(PART_STORAGE_KEY), null);
  });
  await scene({ countIn: true }, async (t) => {
    await t.finish();
    await t.tap('start-whole');
    assert.equal(t.beat(), '4');
    assert.equal(globalThis.localStorage.getItem(COUNT_IN_KEY), '1');
  });
});

test('"Play the whole song" unmutes a part muted earlier in this session', async () => {
  await scene({}, async (t) => {
    const mod = await import(graph.url('components/play/Mixer.tsx'));
    globalThis.sessionStorage.setItem(mod.mixerMemoryKey('job-a'), JSON.stringify({ guitar: { gain: 1, muted: true, soloed: false } }));
    await t.finish();
    assert.deepEqual(t.muted(), ['guitar'], 'the test did not restore the remembered mix');
    await t.tap('start-whole');
    assert.deepEqual(t.muted(), []);
    assert.equal(t.status(), 'playing');
  });
});

test('a ready song is primed the old way (play then pause), never by engine.prime()', async () => {
  await scene({}, async (t) => {
    await t.finish();
    t.rig.calls.length = 0;
    await t.tap('start-part-guitar');
    assert.deepEqual(t.rig.calls.filter((c) => /^(engine|element)/.test(c)), ['element.play', 'engine.play', 'engine.pause', 'element.pause', 'element.play']);
  });
});

test('a tap during the decode (engine status "loading") primes the engine and never plays', async () => {
  await scene({}, async (t) => {
    await t.progress(6);
    const real = t.rig.engine.getSnapshot;
    const decoding = { ...real(), status: 'loading' };
    t.rig.engine.getSnapshot = () => decoding;
    t.rig.calls.length = 0;
    await t.tap('start-part-guitar');
    assert.deepEqual(t.rig.calls, ['click ctx', 'engine.prime', 'element.play']);
    t.rig.engine.getSnapshot = real;
  });
});

test('the click context is opened in the tap only when a count will follow', async () => {
  for (const [o, id, want] of [
    [{ bpm: null, countIn: true }, 'start-whole', 0],
    [{ bpm: null }, 'start-part-guitar', 0],
    [{ countIn: true }, 'start-whole', 1],
    [{}, 'start-part-guitar', 1],
  ])
    await scene(o, async (t) => {
      await t.progress();
      t.rig.calls.length = 0;
      await t.tap(id);
      assert.equal(t.rig.calls.filter((c) => c === 'click ctx').length, want, `${JSON.stringify(o)} ${id}`);
    });
});

test('the card shows what it covers: the load and the missing parts', async () => {
  await scene({ missing: ['keys', 'other'] }, async (t) => {
    await t.progress(3);
    assert.equal(t.q('start-progress').style.width, '50%');
    await t.tap('start-whole');
    // One loading line on screen, no counter; the notice under the card is only heard.
    assert.equal(t.q('start-pending').textContent, 'Starting as soon as the song is ready.');
    assert.doesNotMatch(t.q('player').textContent, /\d of \d/);
    assert.ok(t.q('player-notice').hasAttribute('data-heard'));
    assert.equal(t.q('player-notice').querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '3');
    await t.tap('start-cancel');
    await t.finish();
    assert.equal(t.q('start-progress'), null);
    assert.match(t.q('start-card').textContent, /Keys and Other are not available for this song\./);
  });
});

test('no usable tempo: no count is promised and the part plays at once', async () => {
  await scene({ bpm: null }, async (t) => {
    await t.finish();
    assert.match(t.q('start-card').textContent, /We mute it and the band plays\./);
    await t.tap('start-part-drums');
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), ['drums']);
  });
});

/** What the line by Play says, without its button word. */
const line = (t) => t.q('part-line-text')?.textContent ?? null;

test('a known part: no card; the line by Play says who is out, and Change asks again', async () => {
  await scene({ part: 'keys' }, async (t) => {
    await t.progress();
    assert.equal(t.q('start-card'), null, 'not while it loads either');
    await t.finish();
    assert.equal(t.q('start-card'), null);
    assert.equal(line(t), 'Without keys');
    assert.deepEqual(t.muted(), ['keys'], 'what the line says is already true');
    assert.equal(t.q('part-change').textContent, 'Without keys·Change');
    await t.tap('part-change');
    assert.equal(t.dom.findAll('[data-testid="part-sheet"] [data-testid^="part-pick-"]').length, 7, 'five parts, the whole song, only my part');
    await t.tap('part-pick-vocals');
    assert.equal(t.q('part-sheet'), null);
    assert.equal(t.focus(), 'part-change');
    assert.deepEqual(t.muted(), ['vocals']);
    assert.equal(line(t), 'Without vocals');
    assert.equal(globalThis.localStorage.getItem(PART_STORAGE_KEY), 'vocals');
    assert.equal(t.status(), 'ready', 'a choice is not a start');
  });
});

test('nobody has said a part: closed card, whole song, and the line offers "Pick your part"', async () => {
  await scene({}, async (t) => {
    await t.finish();
    assert.equal(t.q('part-change'), null, 'the card asks: the line does not report a choice nobody made');
    await t.tap('start-close');
    assert.equal(t.q('part-change').textContent, 'Whole song·Pick your part');
    await t.tap('part-change');
    assert.equal(t.q('part-pick-only'), null, 'no part to be only');
    await t.tap('part-pick-bass');
    assert.equal(t.q('part-change').textContent, 'Without bass·Change');
    await t.tap('part-change');
    await t.tap('part-pick-whole');
    assert.equal(line(t), 'Whole song');
    assert.deepEqual(t.muted(), []);
    assert.equal(globalThis.localStorage.getItem(PART_STORAGE_KEY), 'bass', 'the whole song today does not forget the part');
    await t.tap('part-change');
    await t.tap('part-pick-only');
    assert.equal(line(t), 'Only bass');
  });
});



test('a remembered part is out from the start and the first Play counts one bar; later Plays leave the mix alone', async () => {
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar');
    assert.equal(line(t), 'Without guitar');
    assert.deepEqual(t.muted(), ['guitar']);
    await t.tap('transport-play');
    assert.equal(t.beat(), '4', 'the switch is off: the first play counts all the same');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    await t.dom.act(() => t.rig.engine.pause());
    await t.tap('transport-play');
    assert.equal(t.beat(), null, 'the second one does not');
    assert.equal(t.status(), 'playing');
    await t.dom.act(() => { t.rig.engine.pause(); t.rig.engine.setMute('guitar', false); });
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play');
    assert.equal(line(t), 'Whole song');
    await t.tap('transport-play');
    assert.deepEqual(t.muted(), [], 'the part was put back: Play does not mute it again');
  });
  // The switch on: one bar, as for every Play.
  await scene({ part: 'drums', countIn: true }, async (t) => {
    await t.finish();
    await t.tap('transport-play');
    assert.deepEqual(t.muted(), ['drums']);
    assert.equal(t.beat(), '4');
    await t.dom.advance(1100);
    await t.dom.act(() => t.rig.engine.pause());
    await t.tap('transport-play');
    assert.equal(t.beat(), '4', 'every time');
  });
  // From the middle of the song it is still the first Play.
  await scene({ part: 'drums' }, async (t) => {
    await t.finish();
    await t.dom.act(() => t.rig.engine.seek(60));
    await t.tap('transport-play');
    assert.equal(t.beat(), '4');
    await t.dom.advance(1100);
    assert.deepEqual(t.muted(), ['drums']);
    assert.equal(t.rig.engine.getSnapshot().positionSec, 60);
    assert.equal(t.status(), 'playing');
  });
  // No tempo: no count, and it plays at once.
  await scene({ part: 'drums', bpm: null }, async (t) => {
    await t.finish();
    await t.tap('transport-play');
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), ['drums']);
  });
});

test('the line does not promise a mute that a song without the part cannot keep', async () => {
  await scene({ part: 'keys', missing: ['keys'] }, async (t) => {
    await t.finish();
    assert.equal(t.q('start-card'), null);
    assert.equal(t.q('part-change').textContent, 'Whole song·Change');
    await t.tap('part-change');
    assert.equal(t.q('part-pick-keys').getAttribute('aria-disabled'), 'true');
    assert.match(t.q('part-sheet').textContent, /Keys is not available for this song\./);
    await t.tap('part-pick-keys');
    assert.ok(t.q('part-sheet'), 'the tap does nothing');
  });
});



test('the part line and the Loop button each say their own thing after a tap on Loop', async () => {
  const loops = [[0, 9], [9, 47]].map(([start_sec, end_sec], i) => ({ stem: 'drums', section_label: ['intro', 'verse'][i], start_sec, end_sec, bpm: BPM }));
  await scene({ part: 'guitar', loops }, async (t) => {
    await t.finish();
    assert.equal(t.q('transport-loop').textContent, 'Loop Off');
    await t.tap('transport-loop');
    assert.equal(t.q('transport-loop').getAttribute('aria-pressed'), 'true');
    assert.equal(t.q('transport-loop').textContent, 'Loop Section 1');
    assert.equal(line(t), 'Without guitar');
    await t.tap('transport-play');
    assert.deepEqual(t.muted(), ['guitar']);
    assert.equal(t.q('transport-loop').textContent, 'Loop Section 1');
  });
});



test('"Tap to resume sound" only resumes: no count, no change to the mix; the next Play is the first one', async () => {
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await t.dom.act(() => t.rig.engine.block());
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Tap to resume sound');
    await t.tap('transport-play');
    assert.equal(t.beat(), null);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), ['guitar'], 'as the line says');
    await t.dom.act(() => t.rig.engine.pause());
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar');
    await t.tap('transport-play');
    assert.equal(t.beat(), '4');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    // Blocked again later: the first Play has been.
    await t.dom.act(() => { t.rig.engine.setMute('guitar', false); t.rig.engine.block(); });
    await t.tap('transport-play');
    await t.dom.act(() => t.rig.engine.pause());
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play');
    await t.tap('transport-play');
    assert.equal(t.beat(), null);
    assert.deepEqual(t.muted(), []);
  });
});



test('the first Play leaves the mix alone: nothing remembered, or a part this song lacks', async () => {
  for (const o of [{}, { part: 'keys', missing: ['keys'] }])
    await scene(o, async (t) => {
      await t.finish();
      assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play');
      await t.tap('transport-play');
      assert.deepEqual(t.muted(), []);
      assert.equal(t.status(), 'playing');
    });
});

const esc0 = (t) => t.dom.act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
/** One press in the mixer: on a phone in the Mix sheet, which is opened and closed for it. */
const mix = async (t, label, times = 1) => {
  const phone = !!t.q('transport-mix');
  if (phone) await t.tap('transport-mix');
  for (let i = 0; i < times; i += 1) await t.dom.act(() => t.dom.find(`[aria-label="${label}"]`).click());
  if (phone) await esc0(t);
};

test('the first Play leaves a mix the player touched alone, also when every part is on again', async () => {
  // [what the player does, before Play; screen; what is out afterwards]
  for (const [what, desktop, go, out] of [
    ['part put back in the Mix sheet', false, (t) => mix(t, 'Mute Guitar'), []],
    ['part put back, out and back', false, (t) => mix(t, 'Mute Guitar', 3), []],
    ['Reset in the Mix sheet', false, async (t) => { await t.tap('transport-mix'); await t.tap('mix-reset'); await esc0(t); }, []],
    ['the whole song, from the line', false, async (t) => { await t.tap('part-change'); await t.tap('part-pick-whole'); }, []],
    ['part put back in the mixer', true, (t) => mix(t, 'Mute Guitar'), []],
    ['solo twice', true, (t) => mix(t, 'Solo Bass', 2), ['guitar']],
    ['volume down and up again', true, async (t) => {
      await mix(t, 'Mute Guitar');
      const fader = t.dom.find('[aria-label="Guitar level"]');
      for (const v of ['40', '100']) {
        await t.dom.act(() => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fader), 'value').set.call(fader, v);
          fader.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await t.dom.nextFrame(); // the Mixer sends a drag on the next animation frame
      }
    }, []],
  ])
    await scene({ part: 'guitar', desktop }, async (t) => {
      await t.finish();
      await go(t);
      assert.deepEqual(t.muted(), out, `${what}: before Play`);
      assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play', what);
      assert.equal(line(t), out.length ? 'Without guitar' : 'Whole song', what);
      await t.tap('transport-play');
      assert.equal(t.beat(), out.length ? '4' : null, `${what}: the first play counts when their part is out`);
      await t.dom.advance(1100);
      assert.deepEqual(t.muted(), out, what);
      assert.equal(t.status(), 'playing', what);
    });
});



test('every song whose mix was touched in this tab is remembered, also after a reload', async () => {
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await mix(t, 'Mute Guitar');
    await t.song('job-b');
    await t.finish();
    await t.tap('part-change');
    await t.tap('part-pick-whole');
    await t.song('job-c');
    await t.finish();
    // The guitar is out; Reset puts it back: that is the player's own mix.
    assert.deepEqual(t.muted(), ['guitar'], 'a song nobody touched');
    await t.tap('transport-mix');
    await t.tap('mix-reset');
    await esc0(t);
    for (const id of ['job-a', 'job-b', 'job-c']) {
      await t.song(id);
      await t.finish();
      assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play', id);
      await t.tap('transport-play');
      assert.deepEqual(t.muted(), [], id);
    }
    await t.reload('job-a');
    await t.finish();
    await t.tap('transport-play');
    assert.deepEqual(t.muted(), [], 'after a reload');
    // Signing out clears the mixes by this prefix, and this with them.
    const keys = Object.keys(globalThis.sessionStorage).filter((k) => k.includes('touched'));
    assert.equal(keys.length, 3);
    for (const k of keys) assert.ok(k.startsWith(MIXER_MEMORY_KEY_PREFIX), k);
  });
});

test('the first Play leaves a mix from earlier in this tab alone', async () => {
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await mix(t, 'Mute Guitar');
    await mix(t, 'Mute Drums');
    assert.deepEqual(t.muted(), ['drums']);
    await t.reload('job-a');
    await t.finish();
    await t.tap('transport-play');
    assert.deepEqual(t.muted(), ['drums']);
  });
});

test('a mix the Mixer puts back by itself is not one the player touched', async () => {
  for (const desktop of [false, true])
    await scene({ part: 'guitar', desktop }, async (t) => {
      await t.finish(); // job-a: opened, nothing pressed
      await t.song('job-b');
      await t.finish();
      await t.tap('transport-play');
      assert.deepEqual(t.muted(), ['guitar']);
      assert.equal(t.beat(), '4');
      await t.song('job-a');
      assert.equal(t.beat(), null, 'the count was for the other song');
      assert.deepEqual(Object.keys(globalThis.sessionStorage).filter((k) => k.includes('touched')), []);
      await t.finish();
      await t.dom.advance(1100);
      assert.equal(t.status(), 'ready', 'and does not start this one');
      assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar');
      await t.tap('transport-play');
      assert.deepEqual(t.muted(), ['guitar']);
    });
});

const TWO_PARTS = [[0, 9], [9, 47]].map(([start_sec, end_sec], i) => ({ stem: 'drums', section_label: ['intro', 'verse'][i], start_sec, end_sec, bpm: BPM }));
const chip = (t) => t.dom.find('[data-testid="section-strip"] button[data-index="1"]');
const key = (el, init) => el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
const STARTS = {
  'a tap on a part': (t) => t.dom.act(() => chip(t).click()),
  'a long press on a part': async (t) => {
    await t.dom.act(() => chip(t).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch' })));
    await t.dom.advance(600);
  },
  // A keyboard sends the Shift first, as a key of its own.
  'Shift+Enter on a part': async (t) => {
    await t.dom.act(() => key(chip(t), { key: 'Shift', shiftKey: true }));
    await t.dom.act(() => key(chip(t), { key: 'Enter', shiftKey: true }));
  },
  Space: (t) => t.dom.act(() => key(document.body, { key: ' ', code: 'Space' })),
};
const lockPlay = (t) => t.dom.act(() => t.rig.media.onPlay());

test('every way to start a song for the first time counts one bar with the remembered part out, once', async () => {
  for (const [what, go] of Object.entries(STARTS)) {
    await scene({ part: 'guitar', loops: TWO_PARTS }, async (t) => {
      await t.finish();
      await go(t);
      assert.equal(t.beat(), '4', what);
      assert.equal(t.status(), 'ready', `${what}: the music waits for the count`);
      await t.dom.advance(1100);
      assert.equal(t.status(), 'playing', what);
      assert.deepEqual(t.muted(), ['guitar'], what);
      // Put back while it plays or after: later starts leave the mix alone, and do not count.
      await t.dom.act(() => { t.rig.engine.setMute('guitar', false); t.rig.engine.pause(); t.rig.engine.setLoop(null); });
      await go(t);
      assert.equal(t.beat(), null, `${what}, again`);
      assert.deepEqual(t.muted(), [], `${what}, again`);
    });
    await scene({ part: 'guitar', loops: TWO_PARTS }, async (t) => {
      await t.finish();
      await mix(t, 'Mute Guitar');
      await go(t);
      assert.equal(t.beat(), null, `${what}: everyone plays, nobody has to come in`);
      assert.equal(t.status(), 'playing', what);
      assert.deepEqual(t.muted(), [], `${what}: a mix the player touched`);
    });
    await scene({ part: 'guitar', loops: TWO_PARTS, countIn: true }, async (t) => {
      await t.finish();
      await mix(t, 'Mute Guitar');
      await go(t);
      assert.equal(t.beat(), '4', `${what}: the count-in switch is on`);
      assert.deepEqual(t.muted(), [], what);
    });
    await scene({ part: 'guitar', loops: TWO_PARTS }, async (t) => {
      await t.finish();
      await t.dom.act(() => t.rig.engine.block());
      await go(t);
      assert.equal(t.beat(), null, `${what}: it only brought the sound back`);
      await t.dom.act(() => t.rig.engine.pause());
      assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar', what);
    });
  }
});



test('Play in the open Mix sheet says what the green Play says, and counts the first bar the same way', async () => {
  const play = (t) => t.dom.find('[data-testid="mix-sheet"] button[aria-label^="Play"]');
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await t.tap('transport-mix');
    assert.equal(play(t).getAttribute('aria-label'), 'Play without guitar');
    await t.dom.act(() => play(t).click());
    assert.equal(t.beat(), '4');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), ['guitar']);
  });
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await t.tap('transport-mix');
    await t.dom.act(() => t.dom.find('[data-testid="mix-sheet"] [aria-label="Mute Guitar"]').click());
    assert.equal(play(t).getAttribute('aria-label'), 'Play');
    await t.dom.act(() => play(t).click());
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), []);
  });
});



/** The count that runs after "Tap to resume sound" */
const resumedCount = async (t) => {
  await t.finish();
  await t.dom.act(() => t.rig.engine.block());
  await t.tap('transport-play');
  await t.dom.act(() => t.rig.engine.setPlain());
  assert.equal(t.beat(), '4');
};

test('the count after "Tap to resume sound" (the switch on): Play is only Play while it runs', async () => {
  await scene({ part: 'guitar', countIn: true }, async (t) => {
    await resumedCount(t);
    // The press answers the block; what is left is the count.
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), ['guitar']);
    await t.dom.act(() => t.rig.engine.pause());
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar');
  });
});



test('Play on the lock screen or headphones: at once, no count, and the mix is what the line says', async () => {
  await scene({ part: 'guitar', countIn: true }, async (t) => {
    await t.finish();
    await lockPlay(t);
    assert.equal(t.status(), 'playing', 'at once: no count');
    assert.deepEqual(t.muted(), ['guitar']);
    await t.dom.act(() => { t.rig.engine.setMute('guitar', false); t.rig.engine.pause(); });
    await lockPlay(t);
    assert.deepEqual(t.muted(), [], 'only the first');
  });
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await mix(t, 'Mute Guitar');
    await mix(t, 'Mute Bass');
    await lockPlay(t);
    assert.deepEqual(t.muted(), ['bass'], 'a mix the player touched');
  });
  // It only brought the sound back: the next one is still the first.
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await t.dom.act(() => t.rig.engine.block());
    await lockPlay(t);
    await t.dom.act(() => t.rig.engine.pause());
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play without guitar');
    await lockPlay(t);
    assert.deepEqual(t.muted(), ['guitar']);
    await t.dom.act(() => t.rig.engine.pause());
    await t.tap('transport-play');
    assert.equal(t.beat(), null, 'the first start has been');
  });
});



test('Play on the lock screen or headphones during a count starts nothing: one start, when the count ends', async () => {
  for (const [what, opts, start] of [['the count-in switch', { countIn: true }, 'start-whole'], ['the start card', {}, 'start-part-guitar']]) {
    await scene(opts, async (t) => {
      await t.finish();
      await t.tap(start);
      assert.equal(t.beat(), '4', what);
      t.rig.calls.length = 0;
      await t.dom.advance(500);
      await lockPlay(t);
      await lockPlay(t);
      assert.equal(t.status(), 'ready', `${what}: the music still waits for the count`);
      assert.notEqual(t.beat(), null, `${what}: the count goes on`);
      await t.dom.advance(600);
      assert.equal(t.beat(), null);
      assert.equal(t.status(), 'playing', what);
      assert.deepEqual(t.rig.calls.filter((c) => c === 'engine.play'), ['engine.play'], `${what}: one start`);
    });
  }
});

test('Pause on the lock screen or headphones during a count cancels it, and the next Play works at once', async () => {
  for (const [what, opts, start] of [['the count-in switch', { countIn: true }, 'start-whole'], ['the start card', {}, 'start-part-guitar']]) {
    await scene(opts, async (t) => {
      await t.finish();
      await t.tap(start);
      assert.equal(t.beat(), '4', what);
      t.rig.calls.length = 0;
      await t.dom.act(() => t.rig.media.onPause());
      assert.equal(t.beat(), null, `${what}: the count is gone`);
      assert.ok(t.rig.calls.includes('element.pause'), `${what}: un-primed`);
      await t.dom.advance(1200);
      assert.ok(!t.rig.calls.includes('engine.play'), `${what}: nothing starts later`);
      assert.equal(t.status(), 'ready');
      await lockPlay(t);
      assert.equal(t.status(), 'playing', what);
      await t.dom.act(() => t.rig.media.onPause());
      assert.equal(t.status(), 'ready', `${what}: pause while playing is as before`);
    });
  }
});

test('after "Tap to resume sound" a tap or a hold on a section only moves the playing song: no pause, no count', async () => {
  for (const what of ['a tap on a part', 'a long press on a part', 'Shift+Enter on a part'])
    await scene({ part: 'guitar', loops: TWO_PARTS }, async (t) => {
      await t.finish();
      await t.dom.act(() => t.rig.engine.block());
      await t.tap('transport-play'); // the sound is back; the first real Play is still to come
      assert.equal(t.status(), 'playing');
      const before = t.rig.calls.filter((c) => c === 'engine.pause').length;
      await STARTS[what](t);
      assert.equal(t.beat(), null, what);
      assert.equal(t.status(), 'playing', what);
      assert.equal(t.rig.calls.filter((c) => c === 'engine.pause').length, before, `${what}: never paused`);
      assert.deepEqual(t.muted(), ['guitar'], what);
      // That first Play still counts its bar.
      await t.dom.act(() => t.rig.engine.pause());
      await t.tap('transport-play');
      assert.equal(t.beat(), '4', what);
    });
});

test('a song without chords: the card that covers the stage says why, once; closed, the stage says all of it', async () => {
  const long = 'Chord detection wasn\u2019t run for this song. Your stems and loops are unaffected, and chords may be added later.';
  try {
    for (const [why, said] of [
      [long, 'Chord detection wasn\u2019t run for this song.'],
      ['We couldn\u2019t load the chords. Refresh the page to try again.', 'We couldn\u2019t load the chords. Refresh the page to try again.'],
      [null, 'No chords for this song.'],
    ]) {
      globalThis.__noChords = { why };
      await scene({}, async (t) => {
        await t.finish();
        const line = t.dom.findAll('[data-testid="completed-job-message"]');
        assert.equal(line.length, 1, 'said once');
        assert.ok(t.q('start-card').contains(line[0]), 'on the card, not under it');
        assert.equal(line[0].getAttribute('role'), 'status');
        assert.equal(line[0].textContent, said);
        assert.equal(line[0].closest('.body'), null, 'outside the part that scrolls');
        await t.tap('start-close');
        assert.equal(t.q('completed-job-message')?.textContent ?? null, why, 'the stage has the whole reason again');
      });
    }
    globalThis.__noChords = null;
    await scene({}, async (t) => {
      await t.finish();
      assert.ok(t.q('start-card'));
      assert.equal(t.q('completed-job-message'), null, 'a song with chords says nothing');
    });
  } finally {
    delete globalThis.__noChords;
  }
});

test('on a short phone on its side the reason takes the sentence\u2019s place, but never the one that says why the first tap started nothing', () => {
  const css = readFileSync(new URL('../src/components/play/StartCard.module.css', import.meta.url), 'utf8');
  assert.match(css, /\.card:has\(\.noChords\) \.text:not\(\[data-missed\]\) \{ display: none; \}/);
  const src = readFileSync(new URL('../src/components/play/StartCard.tsx', import.meta.url), 'utf8');
  assert.match(src, /data-missed=\{missed \? '' : undefined\}>\{text\}<\/p>/);
});

test('the reason on the card: its first sentence, more while it is short, and always that uploading again will not help', () => {
  const say = (reason) => Card.shortWhy(unavailableMessage(reason));
  assert.equal(say('too_long'), 'Chords aren\u2019t available for this song: chord detection supports songs up to 5 minutes.');
  assert.equal(say('too_short'), 'Chords aren\u2019t available for this song: it\u2019s too short for chord detection.');
  assert.equal(say('provider_failed'), 'Chord detection didn\u2019t return a result for this song. Uploading it again won\u2019t help.');
  assert.equal(say('not_attempted'), 'Chord detection wasn\u2019t run for this song.');
  assert.equal(say('load_failed'), 'We couldn\u2019t load the chords. Refresh the page to try again.');
  assert.equal(say(null), 'No chords are available for this song.');
});

test('no regex lookbehind in the web source: Safari before 16.4 refuses the whole script file that holds one', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src, { recursive: true }).filter((f) => /\.(?:[jt]sx?|mjs)$/.test(f) && !/\.test\./.test(f));
  assert.ok(files.length > 100, `${files.length} files read`);
  assert.deepEqual(files.filter((f) => /\(\?<[=!]/.test(readFileSync(join(src, f), 'utf8'))), []);
});

test('a tap or hold on a section during a running count cuts it and starts its own, with the part still out', async () => {
  for (const what of ['a tap on a part', 'a long press on a part', 'Shift+Enter on a part'])
    for (const begin of [resumedCount, async (t) => { await t.finish(); await t.tap('transport-play'); }])
      await scene({ part: 'guitar', loops: TWO_PARTS, countIn: true }, async (t) => {
        await begin(t);
        assert.equal(t.beat(), '4');
        await t.dom.advance(300);
        assert.equal(t.beat(), '3');
        // A real tap: the press cuts the count, the click comes after the screen has drawn that.
        if (what === 'a tap on a part') {
          await t.dom.act(() => chip(t).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch' })));
          assert.equal(t.beat(), null);
          await t.dom.act(() => chip(t).dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'touch' })));
          await t.dom.advance(50); // a phone sends the click a little later
        }
        await STARTS[what](t);
        assert.equal(t.beat(), '4', what);
        assert.equal(t.rig.engine.getSnapshot().positionSec, 9, `${what}: from the start of that section`);
        await t.dom.advance(1100);
        assert.equal(t.status(), 'playing', what);
        assert.deepEqual(t.muted(), ['guitar'], what);
      });
});



test('a click on a section that comes without a press (a screen reader) starts its own count too', async () => {
  await scene({ part: 'guitar', loops: TWO_PARTS, countIn: true }, async (t) => {
    await resumedCount(t);
    await t.dom.advance(300);
    await t.dom.act(() => chip(t).click());
    assert.equal(t.beat(), '4');
    assert.deepEqual(t.muted(), ['guitar']);
  });
});



test('a resumed song does not leave its waiting first start to the next song', async () => {
  await scene({ part: 'guitar' }, async (t) => {
    await t.finish();
    await t.dom.act(() => t.rig.engine.block());
    await t.tap('transport-play');
    await t.song('job-b');
    await t.finish();
    await t.tap('transport-play');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
    await t.dom.act(() => t.rig.engine.pause());
    await t.tap('transport-play');
    assert.equal(t.beat(), null, 'the second play');
    await t.dom.act(() => { t.rig.engine.setMute('guitar', false); t.rig.engine.pause(); });
    assert.equal(t.q('transport-play').getAttribute('aria-label'), 'Play');
  });
});



test('Escape closes the card like its X, after an open menu or sheet has had the key; while a start waits it is Cancel', async () => {
  const esc = (t, el = document.activeElement ?? document.body) => t.dom.act(() => key(el, { key: 'Escape' }));
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-whole');
    assert.ok(t.q('start-pending'));
    await esc(t);
    assert.equal(t.q('start-pending'), null);
    assert.ok(t.q('start-card'), 'the choice is back');
    await t.finish();
    assert.equal(t.status(), 'ready', 'the waiting start is off');
    await t.tap('player-more');
    await esc(t);
    assert.equal(t.q('player-more').getAttribute('aria-expanded'), 'false');
    assert.ok(t.q('start-card'), 'the menu had the key');
    await t.dom.act(() => document.activeElement.blur());
    await esc(t);
    assert.equal(t.q('start-card'), null);
    assert.equal(t.focus(), 'transport-play');
    assert.equal(t.status(), 'ready');
  });
  await scene({}, async (t) => {
    await t.finish();
    await t.tap('player-more');
    await t.dom.act(() => [...document.querySelectorAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    assert.ok(t.q('info-sheet'));
    await esc(t, document.body); // focus lost to the page: the sheet still closes first
    assert.equal(t.q('info-sheet'), null);
    assert.ok(t.q('start-card'));
    // The menu does not trap Tab, and since QA F2 Tab out of it closes it: focus on the card's X
    // closes the menu and stays on the X; Escape then closes the card.
    await t.tap('player-more');
    await t.dom.act(() => t.q('start-close').focus());
    assert.equal(t.q('player-more').getAttribute('aria-expanded'), 'false');
    assert.ok(t.q('start-card'));
    assert.equal(t.focus(), 'start-close');
    await esc(t);
    assert.equal(t.q('start-card'), null, 'then the card');
    // A modal sheet over the open Mix sheet, focus on the page: the one on top closes.
    await t.tap('transport-mix');
    await t.tap('player-more');
    await t.dom.act(() => [...document.querySelectorAll('#player-menu button')].find((b) => b.textContent === 'Song info').click());
    await esc(t, document.body);
    assert.equal(t.q('info-sheet'), null);
    assert.equal(t.q('mix-sheet-backdrop').hidden, false, 'the Mix sheet stays');
    // The menu over the Mix sheet, with focus moved into the sheet by Tab: the menu closes (QA F2),
    // the Mix sheet stays, and the next Escape closes it.
    await t.tap('player-more');
    await t.dom.act(() => t.q('mix-reset').focus());
    assert.equal(t.q('player-more').getAttribute('aria-expanded'), 'false');
    assert.equal(t.q('mix-sheet-backdrop').hidden, false, 'the Mix sheet stays');
    await esc(t, document.body);
    assert.equal(t.q('mix-sheet-backdrop').hidden, true);
  });
});

test('"Play the whole song" tapped while loading holds for the green Play too', async () => {
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-whole');
    try {
      setHidden(true);
      await t.finish();
    } finally {
      delete document.hidden;
    }
    assert.equal(t.status(), 'ready', 'nobody was looking, so it waits');
    await t.tap('transport-play');
    assert.equal(t.status(), 'playing');
    assert.equal(t.beat(), null);
    assert.deepEqual(t.muted(), []);
  });
});

test('a tap while loading: audio is opened inside the tap, then the song starts by itself', async () => {
  await scene({}, async (t) => {
    await t.progress();
    assert.ok(t.q('start-card'));
    assert.equal(t.q('transport-play').disabled, true, 'laid out, not to be pressed yet');
    assert.ok(t.q('transport-play').closest('[data-coming]'), 'and not shown');
    t.rig.calls.length = 0;
    await t.dom.act(() => {
      t.q('start-part-guitar').focus();
      t.q('start-part-guitar').click();
      // Still inside the tap: the click context, the engine's context, then the element it made.
      assert.deepEqual(t.rig.calls, ['click ctx', 'engine.prime', 'element.play']);
    });
    assert.equal(t.q('start-pending').textContent, 'Starting without guitar as soon as the song is ready.');
    assert.equal(t.focus(), 'start-pending');
    await t.progress(5);
    assert.ok(t.q('start-pending'), 'more stems arriving do not drop it');
    t.rig.calls.length = 0;
    await t.finish();
    assert.equal(t.beat(), '4');
    assert.deepEqual(t.muted(), ['guitar']);
    assert.equal(t.rig.calls.filter((c) => c === 'click ctx').length, 0, 'the click context is reused');
    assert.equal(t.focus(), 'transport-play');
    await t.dom.advance(1100);
    assert.equal(t.status(), 'playing');
  });
});

test('a tap on the whole song while loading: starts by itself, no click context, no count, no mute', async () => {
  await scene({}, async (t) => {
    await t.progress();
    t.rig.calls.length = 0;
    await t.tap('start-whole');
    assert.deepEqual(t.rig.calls, ['engine.prime', 'element.play']);
    assert.equal(t.q('start-pending').textContent, 'Starting as soon as the song is ready.');
    await t.finish();
    assert.equal(t.status(), 'playing');
    assert.deepEqual(t.muted(), []);
  });
});

test('Cancel stops the silent element and nothing starts when the song is ready', async () => {
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-whole');
    t.rig.calls.length = 0;
    await t.tap('start-cancel');
    assert.deepEqual(t.rig.calls, ['element.pause']);
    assert.equal(t.q('start-pending'), null);
    assert.equal(t.focus(), 'start-part-guitar', 'focus moved to the first choice, not to the page');
    await t.finish();
    assert.equal(t.status(), 'ready');
    assert.equal(t.beat(), null);
    assert.ok(t.q('start-card'), 'the card is there to tap');
  });
  // A part was picked first: that is remembered, so the card has nothing left to ask.
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-part-guitar');
    await t.tap('start-cancel');
    assert.equal(t.q('start-card'), null);
    assert.equal(t.focus(), 'player-more', 'Play is not there yet');
    await t.finish();
    assert.equal(t.status(), 'ready');
    assert.equal(t.beat(), null);
    assert.equal(line(t), 'Without guitar');
  });
});

test('a hidden tab when the song becomes ready: no start, Play waits for a tap', async () => {
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-part-guitar');
    t.rig.calls.length = 0;
    try {
      setHidden(true);
      await t.finish();
    } finally {
      delete document.hidden;
    }
    assert.equal(t.status(), 'ready');
    assert.deepEqual(t.rig.calls, ['element.pause', 'mute guitar true'], 'nothing played; the element is stopped');
    assert.equal(t.q('start-card'), null, 'their part is known now');
    assert.equal(line(t), 'Without guitar');
    assert.equal(t.focus(), 'transport-play');
    await t.tap('transport-play');
    assert.equal(t.beat(), '4');
  });
  // The whole song was asked for: the card is still there, and says why.
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-whole');
    try {
      setHidden(true);
      await t.finish();
    } finally {
      delete document.hidden;
    }
    assert.equal(t.status(), 'ready');
    assert.match(t.q('start-card').textContent, /The song is ready\. Tap to start\./);
    assert.match(t.dom.find('[data-missed]').textContent, /Tap to start/, 'the styles keep this one on a short screen');
    const said = (id) => (t.q(id).getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean).map((x) => document.getElementById(x).textContent);
    assert.ok(t.q('start-part-guitar').hasAttribute('data-start-focus'));
    assert.deepEqual(['start-whole', 'start-part-guitar', 'start-part-bass'].map(said), [[Card.START_MISSED], [Card.START_MISSED], []]);
  });
  // Large text puts the sentence after the parts: the buttons still name it.
  await withDom(async (dom) => {
    const none = () => {};
    await dom.mount(React.createElement(Card.StartCard, {
      pending: null, stems: null, canCount: true, progress: null, missing: null, missed: true, largeText: true,
      areaRef: { current: null }, onStart: none, onCancel: none, onClose: none,
    }));
    for (const id of ['start-whole', 'start-part-guitar'])
      assert.equal(document.getElementById(dom.find(`[data-testid="${id}"]`).getAttribute('aria-describedby'))?.textContent, Card.START_MISSED, id);
    await dom.unmountAll();
  });
  // The first part is missing too: its reason is still said, after the line.
  await scene({ missing: ['guitar'] }, async (t) => {
    await t.progress();
    assert.equal(t.q('start-whole').getAttribute('aria-describedby'), null, 'nothing missed yet');
    await t.tap('start-whole');
    try {
      setHidden(true);
      await t.finish();
    } finally {
      delete document.hidden;
    }
    const ids = t.q('start-part-guitar').getAttribute('aria-describedby').split(' ');
    assert.deepEqual(ids.map((x) => document.getElementById(x).textContent), [Card.START_MISSED, 'Guitar is not available for this song.']);
  });
});

test('a song that was ready while nobody looked, then loads again, is not called ready until it is', async () => {
  const ready = /The song is ready\. Tap to start\./;
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-whole');
    try {
      setHidden(true);
      await t.finish();
    } finally {
      delete document.hidden;
    }
    assert.match(t.q('start-card').textContent, ready);
    await t.loadAgain();
    assert.equal(t.rig.loads.length, 2);
    await t.progress();
    assert.ok(t.q('start-card'), 'the card is back while the song loads');
    assert.doesNotMatch(t.q('start-card').textContent, ready);
    await t.finish();
    assert.match(t.q('start-card').textContent, ready);
  });
});

test('a part this song does not have: disabled with the reason; a waiting start for it falls back to the card', async () => {
  await scene({ missing: ['keys'] }, async (t) => {
    await t.finish();
    const b = t.q('start-part-keys');
    assert.equal(b.getAttribute('aria-disabled'), 'true');
    assert.equal(document.getElementById(b.getAttribute('aria-describedby')).textContent, 'Keys is not available for this song.');
    assert.equal(t.q('start-part-bass').getAttribute('aria-disabled'), null);
    await t.tap('start-part-keys');
    assert.equal(t.status(), 'ready');
    assert.equal(t.beat(), null);
    assert.equal(globalThis.localStorage.getItem(PART_STORAGE_KEY), null);
  });
  await scene({ missing: ['keys'] }, async (t) => {
    await t.progress();
    await t.tap('start-part-keys');
    assert.ok(t.q('start-pending'));
    await t.finish();
    assert.equal(t.status(), 'ready');
    assert.equal(t.beat(), null);
    assert.deepEqual(t.muted(), []);
    assert.equal(t.q('start-card'), null);
    assert.equal(line(t), 'Whole song', 'nothing is out, and the line says so');
    assert.match(t.q('player-notice').textContent, /Keys is not available for this song\./);
  });
});

test('a load error drops the waiting start: "Try again" loads the song and does not start it', async () => {
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-part-guitar');
    t.rig.calls.length = 0;
    await t.fail();
    assert.equal(t.q('start-card'), null);
    assert.ok(t.rig.calls.includes('element.pause'), 'un-primed');
    assert.equal(t.focus(), 'player-retry');
    await t.tap('player-retry');
    await t.finish();
    assert.equal(t.status(), 'ready');
    assert.equal(t.beat(), null);
    assert.equal(line(t), 'Without guitar');
  });
});

test('a new song: the waiting start is dropped, and a card that was closed or used comes back', async () => {
  await scene({}, async (t) => {
    await t.progress();
    await t.tap('start-part-guitar');
    await t.song('job-b');
    await t.progress();
    assert.equal(t.q('start-pending'), null);
    await t.finish();
    assert.equal(t.status(), 'ready');
    assert.equal(line(t), 'Without guitar');
  });
  await scene({}, async (t) => {
    await t.finish();
    await t.tap('start-close');
    assert.equal(t.q('start-card'), null);
    assert.equal(t.focus(), 'transport-play');
    await t.song('job-c');
    await t.finish();
    await t.tap('start-whole');
    assert.equal(t.status(), 'playing');
    await t.song('job-d'); // changed while playing
    await t.finish();
    assert.ok(t.q('start-card'), 'the old song playing hid the new song\'s card');
  });
});

test('the waiting start mutes over the mix this song was left with, so only the part is muted', async () => {
  await scene({}, async (t) => {
    // What the Mixer remembers for this song in this session: bass muted.
    const mod = await import(graph.url('components/play/Mixer.tsx'));
    globalThis.sessionStorage.setItem(mod.mixerMemoryKey('job-a'), JSON.stringify({ bass: { gain: 1, muted: true, soloed: false } }));
    await t.progress();
    await t.tap('start-part-guitar');
    await t.finish();
    assert.ok(t.rig.calls.includes('mute bass true'), 'the test did not restore the remembered mix');
    assert.deepEqual(t.muted(), ['guitar']);
  });
});

// ── the real engine and click sink ──────────────────────────────────────────

const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} });
function audioRig() {
  const ctxs = [];
  let outputs = 0;
  const engine = new WebAudioPlayEngine({
    createAudioContext: () => {
      const listeners = [];
      const c = {
        state: 'suspended', currentTime: 0, sampleRate: 8000, destination: {}, resumes: 0, listeners,
        addEventListener: (_t, cb) => listeners.push(cb), removeEventListener() {},
        resume() { c.resumes += 1; c.state = 'running'; for (const cb of listeners) cb(); return Promise.resolve(); },
        close() { c.state = 'closed'; return Promise.resolve(); },
        createGain: () => ({ gain: param(), connect() {}, disconnect() {} }),
        createBufferSource: () => ({ playbackRate: param(), connect() {}, disconnect() {}, start() {}, stop() {} }),
        async decodeAudioData() { const d = new Float32Array(80000); return { numberOfChannels: 1, length: 80000, sampleRate: 8000, duration: 10, getChannelData: () => d }; },
      };
      ctxs.push(c);
      return c;
    },
    createOutput: (c) => { outputs += 1; return c.destination; },
    scheduleFrame: () => () => {},
  });
  return { engine, ctxs, outputs: () => outputs };
}

test('engine.prime(): opens and resumes one context in the call, keeps the status, and load() reuses it', async () => {
  const r = audioRig();
  const seen = [];
  r.engine.subscribe((s) => seen.push(s.status));
  r.engine.prime();
  assert.equal(r.ctxs.length, 1);
  assert.equal(r.ctxs[0].resumes, 1, 'resumed synchronously, inside the tap');
  assert.equal(r.engine.getSnapshot().status, 'idle');
  assert.deepEqual(seen, []);
  r.engine.prime(); // a second tap
  await r.engine.load(STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  assert.equal(r.engine.getSnapshot().status, 'ready');
  assert.equal(r.ctxs.length, 1, 'load opened a second context');
  assert.equal(r.outputs(), 1, 'load built a second output');
  assert.equal(r.ctxs[0].listeners.length, 1, 'one state listener');
  r.engine.play();
  assert.equal(r.engine.getSnapshot().status, 'playing');
  assert.equal(r.ctxs[0].resumes, 1, 'already running: play() needed no tap');
  r.engine.dispose();
  r.engine.prime();
  assert.equal(r.ctxs.length, 1, 'nothing is opened after dispose');
});

test('engine.prime() during the decode resumes the context load() opened; no Web Audio is left to load() to report', async () => {
  const r = audioRig();
  const loading = r.engine.load(STEMS.map((name) => ({ name, bytes: new ArrayBuffer(8) })));
  assert.equal(r.engine.getSnapshot().status, 'loading');
  r.engine.prime();
  assert.equal(r.ctxs.length, 1);
  assert.equal(r.ctxs[0].state, 'running');
  assert.equal(r.engine.getSnapshot().status, 'loading');
  await loading;
  r.engine.dispose();

  const none = new WebAudioPlayEngine({ createAudioContext: () => { throw new Error('no audio'); } });
  assert.doesNotThrow(() => none.prime());
  assert.equal(none.getSnapshot().error, null);
  none.dispose();
});

test('ClickSink.prime(): one context, opened and resumed in the tap, reused by the clicks', () => {
  const made = [];
  const had = globalThis.AudioContext;
  globalThis.AudioContext = class extends SilentCtx { constructor() { super(); made.push(this); } };
  try {
    const sink = createClickSink();
    sink.prime();
    assert.equal(made.length, 1);
    assert.equal(made[0].state, 'running');
    sink.schedule(0, true);
    assert.equal(made.length, 1);
    sink.close();
  } finally {
    if (had === undefined) delete globalThis.AudioContext; else globalThis.AudioContext = had;
  }
});

test('the cards over the chords are under every sheet', () => {
  const css = (f) => readFileSync(new URL(`../src/components/play/${f}`, import.meta.url), 'utf8');
  const z = (f, cls) => Number(css(f).match(new RegExp(`\\n\\.${cls} \\{[^}]*?z-index: (\\d+)`))[1]);
  const sheet = z('Sheet.module.css', 'backdrop');
  assert.ok(z('StartCard.module.css', 'anchor') < sheet, 'start card');
  assert.ok(z('Player.module.css', 'signUp') < sheet, 'sign-up card');
});
