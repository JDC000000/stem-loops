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
function Rig({ ctl, speeds, seeks, loop = null, picks = null, refuse = false, onRender = null }) {
  const [speedOn, setSpeedOn] = React.useState(true);
  ctl.speedGone = () => setSpeedOn(false);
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
  const view = React.createElement(Player.PlayerView, {
    jobId: 'job-lt',
    phase: { kind: 'ready' },
    snapshot: snap,
    sections: SECTIONS,
    onPlay: noop, onPause: noop, onGain: noop, onMute: noop, onSolo: noop,
    onSeek: (p) => { seeks.push(p); setSnap((s) => ({ ...s, positionSec: p })); },
    onLoop: (r) => setSnap((s) => ({ ...s, loop: r })),
    ...(speedOn
      ? {
          onSpeed: (r) => { speeds.push(r); picks?.push(r); setSnap((s) => ({ ...s, playbackRate: r })); },
          // `refuse`: the engine does not take the rate (a stretch that failed): the snapshot stays at 100%.
          onTrainerSpeed: (r) => { speeds.push(r); if (!refuse) setSnap((s) => ({ ...s, playbackRate: r })); },
        }
      : {}),
    title: 'Lucky Ticket',
    bpm: 100,
  });
  return onRender ? React.createElement(React.Profiler, { id: 'player', onRender }, view) : view;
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

const toggle = (dom) => dom.find('[data-testid="loop-trainer-toggle"]');
const live = (dom) => dom.find('[data-testid="loop-trainer-live"]');
/** A rig's handles: `speeds` every rate asked for, `picks` only the manual (remembered) ones. */
const handles = () => ({ ctl: {}, speeds: [], picks: [] });

test('its own toggle turns it off: aria-pressed false, the earlier speed is back, no more step-ups', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, picks: r.picks, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    await wrap(dom, r.ctl);
    assert.equal(pill(dom), '75% · 2/3');
    await dom.act(() => toggle(dom).click());
    assert.equal(toggle(dom).getAttribute('aria-pressed'), 'false');
    assert.match(toggle(dom).textContent, /Loop trainer\s*Off/);
    assert.deepEqual(r.speeds, [0.75, 1], 'back to the 100% from before it started');
    assert.deepEqual(r.picks, [], 'neither is a manual (remembered) pick');
    assert.equal(pill(dom), null, 'the plain pill: none at 100%');
    assert.equal(live(dom), null, 'off: no live region (P1.2)');
    for (let i = 0; i < 4; i++) await wrap(dom, r.ctl);
    assert.deepEqual(r.speeds, [0.75, 1], 'off: no step-ups');
    await dom.unmountAll();
  });
});

test('looping a different part at 90% drops back to 75% and clears the live text', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    for (let i = 0; i < 3; i++) await wrap(dom, r.ctl);
    assert.equal(pill(dom), '90% · 1/3');
    assert.equal(live(dom).textContent, 'Up to 90%');
    await dom.act(() => r.ctl.set({ loop: { startSec: 9, endSec: 47 }, positionSec: 9 }));
    assert.deepEqual(r.speeds, [0.75, 0.9, 0.75]);
    assert.equal(pill(dom), '75% · 1/3');
    assert.equal(live(dom).textContent, '', 'a new run: the old step-up is cleared');
    // The same step-up again is a change the screen reader hears.
    const wrap2 = async () => {
      await dom.act(() => r.ctl.set({ positionSec: 30 }));
      await dom.act(() => r.ctl.set({ positionSec: 46.9 }));
      await dom.act(() => r.ctl.set({ positionSec: 9.05 }));
    };
    for (let i = 0; i < 3; i++) await wrap2();
    assert.equal(live(dom).textContent, 'Up to 90%');
    await dom.unmountAll();
  });
});

test('a repeated "Up to 90%" after off and on is announced again (the text is cleared on start)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    for (let i = 0; i < 3; i++) await wrap(dom, r.ctl);
    assert.equal(live(dom).textContent, 'Up to 90%');
    await dom.act(() => toggle(dom).click()); // off
    await dom.act(() => toggle(dom).click()); // on again, at the loop start
    assert.equal(live(dom).textContent, '', 'cleared on start');
    const seen = [];
    const mo = new window.MutationObserver(() => seen.push(live(dom)?.textContent));
    mo.observe(live(dom), { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 3; i++) await wrap(dom, r.ctl);
    await dom.act(() => Promise.resolve());
    mo.disconnect();
    assert.equal(live(dom).textContent, 'Up to 90%');
    assert.ok(seen.includes('Up to 90%'), 'the live region changed');
    await dom.unmountAll();
  });
});

test('wraps while paused or while the speed is still pending are not passes (the hook passes both through)', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    await dom.act(() => r.ctl.set({ status: 'paused' }));
    await wrap(dom, r.ctl);
    assert.equal(pill(dom), '75% · 1/3', 'paused');
    await dom.act(() => r.ctl.set({ status: 'playing', speedPending: true }));
    await wrap(dom, r.ctl);
    assert.equal(pill(dom), '75% · 1/3', 'speed pending');
    assert.equal(toggle(dom).getAttribute('aria-pressed'), 'true', 'still on while pending');
    await dom.act(() => r.ctl.set({ speedPending: false }));
    await wrap(dom, r.ctl);
    assert.equal(pill(dom), '75% · 2/3');
    await dom.unmountAll();
  });
});

test('speed no longer available: the trainer turns off', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    assert.equal(pill(dom), '75% · 1/3');
    await dom.act(() => r.ctl.speedGone());
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]'), null, 'no Speed group');
    assert.notEqual(pill(dom) ?? '', '75% · 1/3');
    assert.doesNotMatch(pill(dom) ?? '', /·/, 'no trainer text');
    assert.equal(live(dom), null);
    await dom.unmountAll();
  });
});

test('the engine does not take the trainer\'s rate (stretch failed): the trainer turns off, no "75%" at 100%', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP, refuse: true }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    assert.deepEqual(r.speeds, [0.75], 'asked');
    assert.equal(toggle(dom).getAttribute('aria-pressed'), 'false');
    assert.equal(pill(dom), null, 'no trainer pill: the song is at 100%');
    await dom.unmountAll();
  });
  // Pending first, then the engine settles at 100% (the stretch failed while warming up).
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP, refuse: true }));
    await openMenu(dom);
    await dom.act(() => r.ctl.set({ speedPending: true }));
    await dom.act(() => toggle(dom).click());
    assert.equal(toggle(dom).getAttribute('aria-pressed'), 'true', 'waiting for the stretch');
    await dom.act(() => r.ctl.set({ speedPending: false }));
    assert.equal(toggle(dom).getAttribute('aria-pressed'), 'false');
    assert.equal(pill(dom), null, 'no trainer pill: the song is at 100%');
    await dom.unmountAll();
  });
});

test('turned on near the loop end: the partial first pass is not counted', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const r = handles();
    await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP }));
    await dom.act(() => r.ctl.set({ positionSec: 65.8 }));
    await openMenu(dom);
    await dom.act(() => toggle(dom).click());
    await dom.act(() => r.ctl.set({ positionSec: 47.05 }));
    assert.equal(pill(dom), '75% · 1/3', 'the first wrap only arms the count');
    await wrap(dom, r.ctl);
    assert.equal(pill(dom), '75% · 2/3', 'a full pass counts');
    await dom.unmountAll();
  });
});

test('renders: the trainer on costs no extra render per frame (within 1)', async () => {
  const count = async (on) => {
    let renders = 0;
    await withDom(async (dom) => {
      setMedia(false);
      const r = handles();
      await dom.mount(React.createElement(Rig, { ctl: r.ctl, speeds: r.speeds, seeks: [], loop: LOOP, onRender: () => { renders += 1; } }));
      await openMenu(dom);
      if (on) await dom.act(() => toggle(dom).click());
      renders = 0;
      for (let i = 1; i <= 20; i++) await dom.act(() => r.ctl.set({ positionSec: 47 + i * 0.5 }));
      if (on) assert.equal(pill(dom), '75% · 1/3', 'running');
      await dom.unmountAll();
    });
    return renders;
  };
  const off = await count(false);
  const on = await count(true);
  assert.ok(off >= 20, `a render per frame (${off})`);
  assert.ok(Math.abs(on - off) <= 1, `trainer on ${on} renders vs off ${off} for 20 frames`);
});

// A stand-in engine that models a pending rate, as the real one does for the first slow-down of
// a session: the stretch warms up, so the snapshot stays at the old rate with `pendingRate` set
// until it settles. Turning the trainer off in that window must still end at the earlier speed.
function PendingRig({ ctl }) {
  const m = React.useRef({ rate: 1, want: 1, ready: false }).current;
  const [snap, setSnap] = React.useState({
    status: 'playing', positionSec: LOOP.startSec, durationSec: 120,
    stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
    loop: LOOP, degraded: null, error: null, playbackRate: 1,
  });
  const emit = () => setSnap((s) => {
    const { pendingRate, ...rest } = s; void pendingRate;
    const pending = m.want !== m.rate;
    return { ...rest, playbackRate: m.rate, speedPending: pending, ...(pending ? { pendingRate: m.want } : {}) };
  });
  const setRate = (r) => { m.want = r; if (r !== m.rate && (r === 1 || m.ready)) m.rate = r; emit(); };
  ctl.set = (over) => setSnap((s) => ({ ...s, ...over }));
  ctl.setRate = setRate;
  ctl.settle = () => { m.ready = true; m.rate = m.want; emit(); };
  ctl.m = m;
  return React.createElement(Player.PlayerView, {
    jobId: 'job-lt', phase: { kind: 'ready' }, snapshot: snap, sections: SECTIONS,
    onPlay: noop, onPause: noop, onGain: noop, onMute: noop, onSolo: noop,
    onSeek: (p) => setSnap((s) => ({ ...s, positionSec: p })),
    onLoop: (r) => setSnap((s) => ({ ...s, loop: r })),
    onSpeed: setRate, onTrainerSpeed: setRate,
    title: 'Lucky Ticket', bpm: 100,
  });
}
async function pendingScene(body) {
  await withDom(async (dom) => {
    setMedia(false);
    const ctl = {};
    await dom.mount(React.createElement(PendingRig, { ctl }));
    await openMenu(dom);
    const tog = () => dom.act(() => dom.find('[data-testid="loop-trainer-toggle"]').click());
    await body(dom, ctl, tog);
    await dom.unmountAll();
  });
}

test('off while the first 75% is still pending: the song ends at the earlier 100%, not 75%', async () => {
  await pendingScene(async (dom, ctl, tog) => {
    await tog();
    assert.equal(ctl.m.want, 0.75, 'the trainer asked for 75%');
    assert.equal(ctl.m.rate, 1, 'still warming up');
    await tog();
    await dom.act(() => ctl.settle());
    assert.equal(ctl.m.rate, 1, 'back at 100% once the engine settles');
    assert.ok(!/75%/.test(pill(dom) ?? ''), 'the pill does not read 75%');
  });
});

test('loop cleared while the first 75% is pending: ends at 100%', async () => {
  await pendingScene(async (dom, ctl, tog) => {
    await tog();
    await dom.act(() => ctl.set({ loop: null }));
    await dom.act(() => ctl.settle());
    assert.equal(ctl.m.rate, 1);
  });
});

test('a pending 90% when the trainer starts is the speed it puts back (start reads pendingRate)', async () => {
  await pendingScene(async (dom, ctl, tog) => {
    await dom.act(() => ctl.setRate(0.9)); // the user's own 90%, still warming up
    await tog();
    await tog();
    await dom.act(() => ctl.settle());
    assert.equal(ctl.m.rate, 0.9);
  });
});
