// Loop trainer (29C) on the play-along SCREEN: PlayerView from the REAL module
// graph (as play-player-screen.test.mjs), with a stand-in engine that applies
// onSpeed and onLoop to the snapshot it renders. Layout is measured in Chromium
// by packages/web-browser-gate/test/loop-trainer.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({
  name: 'play-loop-trainer-screen',
  entries: ['components/play/Player.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement, useEffect } from 'react';
      export const ChordOverlay = (props) => {
        useEffect(() => { if (props.onHasChords) props.onHasChords(true); }, [props.onHasChords]);
        return createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view) });
      };
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
  },
});

const React = (await import('react')).default;
const Player = await import(graph.url('components/play/Player.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
];
const LOOP = { startSec: 47, endSec: 66 };
const noop = () => {};
function setMedia(desktop) {
  globalThis.matchMedia = () => ({ matches: desktop, addEventListener() {}, removeEventListener() {} });
}

/** The view over a snapshot the test drives through `ctl`; onSpeed sets playbackRate, as the engine does. */
function Rig({ ctl, speeds, seeks, loop = null, picks = null }) {
  const [snap, setSnap] = React.useState({
    status: 'playing',
    positionSec: loop ? loop.startSec : 50, // a pass counts only from the loop start
    durationSec: 120,
    stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
    loop,
    degraded: null,
    error: null,
    playbackRate: 1,
  });
  ctl.set = (over) => setSnap((s) => ({ ...s, ...over }));
  return React.createElement(Player.PlayerView, {
    jobId: 'job-lt',
    phase: { kind: 'ready' },
    snapshot: snap,
    sections: SECTIONS,
    onPlay: noop, onPause: noop, onGain: noop, onMute: noop, onSolo: noop,
    onSeek: (p) => { seeks.push(p); setSnap((s) => ({ ...s, positionSec: p })); },
    onLoop: (r) => setSnap((s) => ({ ...s, loop: r })),
    onSpeed: (r) => { speeds.push(r); picks?.push(r); setSnap((s) => ({ ...s, playbackRate: r })); },
    onTrainerSpeed: (r) => { speeds.push(r); setSnap((s) => ({ ...s, playbackRate: r })); },
    title: 'Lucky Ticket',
    bpm: 100,
  });
}

const openMenu = (dom) => dom.act(() => dom.find('[data-testid="player-more"]').click());
const pill = (dom) => dom.find('[data-testid="transport-speed"]')?.textContent.replace(/^Speed /, '') ?? null; // "Speed " is screen-reader text
/** Play to the loop's end and wrap to its start. */
async function wrap(dom, ctl) {
  await dom.act(() => ctl.set({ positionSec: 60 }));
  await dom.act(() => ctl.set({ positionSec: 65.9 }));
  await dom.act(() => ctl.set({ positionSec: 47.05 }));
}

test('no loop: the Loop trainer toggle is disabled and says why (screen readers)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const ctl = {};
    await dom.mount(React.createElement(Rig, { ctl, speeds: [], seeks: [] }));
    await openMenu(dom);
    const t = dom.find('[data-testid="loop-trainer-toggle"]');
    assert.ok(t, 'in the ⋯ menu');
    assert.ok(t.closest('[data-testid="speed-group"]'), 'inside the Speed group');
    assert.equal(t.disabled, true);
    assert.equal(t.getAttribute('aria-pressed'), 'false');
    assert.equal(t.getAttribute('aria-describedby'), 'player-loop-trainer-why');
    const why = dom.find('#player-loop-trainer-why');
    assert.equal(why.textContent, 'Hold a part to loop it first');
    assert.match(why.className, /\bsr\b/);
    assert.equal(dom.find('#player-loop-trainer-note').textContent, '75% → 90% → 100%, 3 loops each');
    await dom.unmountAll();
  });
});

test('with a loop: enabled; pressing it sets 75% and the pill reads "75% · 1/3"; wraps count and step up', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const ctl = {};
    const speeds = [];
    await dom.mount(React.createElement(Rig, { ctl, speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    const t = dom.find('[data-testid="loop-trainer-toggle"]');
    assert.equal(t.disabled, false);
    assert.equal(t.getAttribute('aria-describedby'), 'player-loop-trainer-note');
    await dom.act(() => t.click());
    assert.deepEqual(speeds, [0.75], 'onSpeed(0.75)');
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]').getAttribute('aria-pressed'), 'true');
    assert.match(dom.find('[data-testid="loop-trainer-toggle"]').textContent, /Loop trainer\s*On/);
    assert.equal(pill(dom), '75% · 1/3');
    assert.equal(dom.find('[data-testid="speed-75"]').getAttribute('aria-pressed'), 'true', 'not a manual pick: the trainer stays on');
    await wrap(dom, ctl);
    assert.equal(pill(dom), '75% · 2/3');
    await wrap(dom, ctl);
    await wrap(dom, ctl);
    assert.deepEqual(speeds, [0.75, 0.9]);
    assert.equal(pill(dom), '90% · 1/3');
    assert.equal(dom.find('[data-testid="loop-trainer-live"]').textContent, 'Up to 90%');
    assert.equal(dom.find('[data-testid="loop-trainer-live"]').getAttribute('aria-live'), 'polite');
    await wrap(dom, ctl);
    await wrap(dom, ctl);
    await wrap(dom, ctl);
    assert.deepEqual(speeds, [0.75, 0.9, 1]);
    assert.equal(pill(dom), null, 'finished at 100%: no pill');
    assert.equal(dom.find('[data-testid="loop-trainer-live"]').textContent, 'Up to 100%');
    await dom.unmountAll();
  });
});

test('a manual speed pick turns the trainer off; clearing the loop does too', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const ctl = {};
    const speeds = [];
    await dom.mount(React.createElement(Rig, { ctl, speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => dom.find('[data-testid="loop-trainer-toggle"]').click());
    await dom.act(() => dom.find('[data-testid="speed-90"]').click());
    assert.deepEqual(speeds, [0.75, 0.9]);
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]').getAttribute('aria-pressed'), 'false');
    assert.equal(pill(dom), '90%', 'the plain speed pill');
    for (let i = 0; i < 3; i++) await wrap(dom, ctl);
    assert.deepEqual(speeds, [0.75, 0.9], 'off: no step-ups');
    // On again, then the loop goes away.
    await dom.act(() => dom.find('[data-testid="loop-trainer-toggle"]').click());
    assert.equal(pill(dom), '75% · 1/3');
    await dom.act(() => ctl.set({ loop: null }));
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]').getAttribute('aria-pressed'), 'false');
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]').disabled, true);
    assert.equal(pill(dom), '90%', 'off before finishing: the speed from before the trainer (the manual 90%) is back');
    await dom.unmountAll();
  });
});

test('a user seek resets the pass count (its jump back is not a pass)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const ctl = {};
    const seeks = [];
    await dom.mount(React.createElement(Rig, { ctl, speeds: [], seeks, loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => dom.find('[data-testid="loop-trainer-toggle"]').click());
    await wrap(dom, ctl);
    assert.equal(pill(dom), '75% · 2/3');
    await dom.act(() => ctl.set({ positionSec: 64 }));
    // ⟲ in a loop: back to the loop start, through onSeek.
    await dom.act(() => dom.find('[data-testid="transport-restart"]').click());
    assert.ok(seeks.length > 0, 'seeked');
    assert.equal(pill(dom), '75% · 1/3');
    await dom.unmountAll();
  });
});
