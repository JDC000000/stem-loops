// #742: where focus goes when the "All chords" sheet closes. Harness copied from play-player-screen.test.mjs.
// Verified in happy-dom only, not a browser.
// (original header follows)
// The play-along SCREEN (design v1.4, P1.1–P1.4, P2.1; Slice 1a):
// components/play/PlayerScreen.tsx, reached through PlayerView, rendered from
// the REAL module graph (test/helpers/module-graph.mjs). Only ChordOverlay is
// stubbed (it pulls onnxruntime-web): the stub reports which view it was asked
// for and, when told the song has no chords, renders the `emptyStage` it was
// handed — which is exactly what the real overlay does (ChordOverlay.tsx,
// view="stage").
//
// What this cannot cover: layout and paint (no layout engine). The 100svh
// screen, the sheet and the desktop columns are measured in real Chromium by
// packages/web-browser-gate (player-text-size, chord-phone-view).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 'play-chart-focus-return',
  entries: ['components/play/Player.tsx', 'components/play/Sheet.tsx', 'app/jobs/[id]/JobView.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement, useEffect } from 'react';
      export const ChordOverlay = (props) => {
        useEffect(() => {
          if (props.onNowNext && globalThis.__nowNext) props.onNowNext(globalThis.__nowNext);
        }, [props.onNowNext]);
        useEffect(() => {
          if (props.onHasChords) props.onHasChords(!globalThis.__noChords);
        }, [props.onHasChords]);
        if (props.view === 'stage' && globalThis.__noChords)
          return typeof props.emptyStage === 'function' ? props.emptyStage(globalThis.__noChordsReason ?? null) : props.emptyStage;
        return createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec), 'data-simplify': String(props.simplify), 'data-transpose': String(props.transpose), 'data-key': String(props.musicalKey), 'data-playing': String(props.playing) });
      };
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    'components/JobProgress.tsx': "export function JobProgress() { return null; }",
  },
  packages: {
    'next/link': "import { createElement } from 'react'; export default function Link(p) { return createElement('a', p); }",
  },
});

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const Player = await import(graph.url('components/play/Player.tsx'));
const Sheet = await import(graph.url('components/play/Sheet.tsx'));
const JobViewMod = await import(graph.url('app/jobs/[id]/JobView.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
  { startSec: 66, endSec: 104, label: 'verse' },
];
const snap = (over = {}) => ({
  status: 'ready',
  positionSec: 20,
  durationSec: 120,
  stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop: null,
  degraded: null,
  error: null,
  ...over,
});
const noop = () => {};
const viewProps = (over = {}) => ({
  jobId: 'job-1', phase: { kind: 'ready' }, snapshot: snap(), sections: SECTIONS,
  onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
  title: 'Lucky Ticket', bpm: 101.6, musicalKey: 'A# major',
  ...over,
});


/** A controllable desktop query: `setDesktop(v)` fires the registered change listeners, like a resize. */
function installMedia(initial) {
  const state = { desktop: initial, listeners: new Set() };
  globalThis.matchMedia = () => ({
    get matches() { return state.desktop; },
    addEventListener: (_t, f) => state.listeners.add(f),
    removeEventListener: (_t, f) => state.listeners.delete(f),
  });
  state.set = (v) => { state.desktop = v; for (const f of [...state.listeners]) f(); };
  return state;
}

// Compare by identity and print a short description: assert.equal on two DOM nodes
// builds an enormous diff and hangs the run when it fails.
const describe = (el) => (el ? `${el.tagName}${el.dataset?.testid ? '[' + el.dataset.testid + ']' : ''} "${(el.textContent || '').slice(0, 30)}"` : String(el));
function focusIs(dom, want, msg = '') {
  const got = dom.document.activeElement;
  assert.ok(got === want, `focus is on ${describe(got)}, want ${describe(want)} ${msg}`);
}
const more = (dom) => dom.find('[data-testid="player-more"]');
const asideBtn = (dom) => [...dom.find('aside[aria-labelledby="mix-h"]').querySelectorAll('button')].find((b) => b.textContent === 'Show all chords');
const menuItem = (dom, label) => [...dom.findAll('#player-menu button')].find((b) => b.textContent === label);
const chartOpen = (dom) => dom.find('[data-testid="chart-sheet-backdrop"]')?.hidden === false || !!dom.find('[data-testid="chart-sheet"]');

/** Keyboard path: Enter on ⋯ opens the menu, then Enter (click) on the focused item. */
async function openFromMenu(dom, label) {
  const m = more(dom);
  m.focus();
  await dom.act(() => m.click());
  const item = menuItem(dom, label);
  assert.ok(item, `menu has "${label}"`);
  item.focus();
  await dom.act(() => item.click());
}
const closeSheet = (dom, id) => [...dom.find(`[data-testid="${id}"]`).querySelectorAll('button')].find((b) => b.textContent === 'Close');

test('#742 desktop: "Show all chords" from the ⋯ menu, Escape -> focus on the ⋯ button', async () => {
  await withDom(async (dom) => {
    installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="player"]').dataset.layout, 'desktop');
    await openFromMenu(dom, 'Show all chords');
    assert.ok(dom.find('[data-testid="chart-sheet"]'), 'chord sheet open');
    assert.ok(dom.document.activeElement !== dom.document.body, 'focus is inside the sheet');
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="chart-sheet"]'), null, 'closed');
    focusIs(dom, more(dom), '');
    await dom.unmountAll();
  });
});

test('#742 desktop: "Show all chords" from the ⋯ menu, Close button -> focus on the ⋯ button', async () => {
  await withDom(async (dom) => {
    installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await openFromMenu(dom, 'Show all chords');
    const close = closeSheet(dom, 'chart-sheet');
    assert.ok(close);
    close.focus();
    await dom.act(() => close.click());
    assert.equal(dom.find('[data-testid="chart-sheet"]'), null, 'closed');
    focusIs(dom, more(dom), '');
    await dom.unmountAll();
  });
});

test('desktop: "All chords" opened by keyboard with the ⋯ menu still open: Escape closes the sheet, the next one the menu', async () => {
  for (const inSheet of [true, false])
    await withDom(async (dom) => {
      installMedia(true);
      await dom.mount(React.createElement(Player.PlayerView, viewProps()));
      more(dom).focus();
      await dom.act(() => more(dom).click());
      asideBtn(dom).focus();
      await dom.act(() => asideBtn(dom).click());
      assert.ok(dom.find('[data-testid="chart-sheet"]'), 'chord sheet open');
      const menuOpen = () => more(dom).getAttribute('aria-expanded');
      assert.equal(menuOpen(), 'true');
      await dom.keydown('Escape', { target: inSheet ? dom.document.activeElement : dom.document.body });
      assert.equal(dom.find('[data-testid="chart-sheet"]'), null, 'the sheet on top closed');
      assert.equal(menuOpen(), 'true', 'the menu stays');
      focusIs(dom, asideBtn(dom));
      await dom.keydown('Escape', { target: dom.document.activeElement });
      assert.equal(menuOpen(), 'false');
      focusIs(dom, more(dom));
      await dom.unmountAll();
    });
});

test('#742 desktop: opened from the aside "Show all chords" -> focus returns to that button (unchanged)', async () => {
  await withDom(async (dom) => {
    installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    const btn = asideBtn(dom);
    btn.focus();
    await dom.act(() => btn.click());
    assert.ok(dom.find('[data-testid="chart-sheet"]'));
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="chart-sheet"]'), null);
    focusIs(dom, btn, '');
    assert.ok(dom.document.activeElement !== more(dom), 'not on the ⋯ button');
    await dom.unmountAll();
  });
});

test('#742 phone: "Show all chords" from the ⋯ menu -> focus returns to the ⋯ button (unchanged)', async () => {
  await withDom(async (dom) => {
    installMedia(false);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="player"]').dataset.layout, 'phone');
    await openFromMenu(dom, 'Show all chords');
    assert.ok(dom.find('[data-testid="chart-sheet"]'));
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="chart-sheet"]'), null);
    focusIs(dom, more(dom), '');
    await dom.unmountAll();
  });
});

test('#742 isConnected: opened from the aside button, layout turns to phone while open (button gone) -> focus goes to ⋯', async () => {
  await withDom(async (dom) => {
    const media = installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    const btn = asideBtn(dom);
    btn.focus();
    await dom.act(() => btn.click());
    assert.ok(dom.find('[data-testid="chart-sheet"]'));
    await dom.act(() => media.set(false));
    assert.equal(btn.isConnected, false, 'the aside button left the page');
    assert.equal(dom.find('[data-testid="player"]').dataset.layout, 'phone');
    assert.ok(dom.find('[data-testid="chart-sheet"]'), 'sheet still open');
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="chart-sheet"]'), null);
    focusIs(dom, more(dom), '');
    await dom.unmountAll();
  });
});

test('#742 opener is per open: aside open + close, then ⋯ menu open + close on desktop -> ⋯ (not the aside button)', async () => {
  await withDom(async (dom) => {
    installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    const btn = asideBtn(dom);
    btn.focus();
    await dom.act(() => btn.click());
    await dom.keydown('Escape', { target: dom.document.activeElement });
    focusIs(dom, btn, '');
    await openFromMenu(dom, 'Show all chords');
    await dom.keydown('Escape', { target: dom.document.activeElement });
    focusIs(dom, more(dom), 'the menu opened this one, so ⋯, not the aside button');
    // and the other way round
    btn.focus();
    await dom.act(() => btn.click());
    await dom.keydown('Escape', { target: dom.document.activeElement });
    focusIs(dom, btn, 'aside again after a menu open');
    await dom.unmountAll();
  });
});

test('#742 guard: Song info from the ⋯ menu on desktop still returns to ⋯', async () => {
  await withDom(async (dom) => {
    installMedia(true);
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await openFromMenu(dom, 'Song info');
    assert.ok(dom.find('[data-testid="info-sheet"]'));
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="info-sheet"]'), null);
    focusIs(dom, more(dom), '');
    await dom.unmountAll();
  });
});

// ── The phone's Back closes what is open and the song stays (lib/ui/back-to-close.ts) ──────────
// happy-dom keeps a real history list and fires popstate, so the entries can be counted here.
// CANNOT COVER: Next's router on the same popstate, or an iPhone's edge swipe.
const depthOf = (dom) => dom.window.history.state?.sheetDepth ?? 0;
const settle = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 30)));
const pressBack = async (dom) => { await dom.act(() => { dom.window.history.back(); }); await settle(dom); };
const pageShow = (dom, persisted) => Object.assign(new dom.window.Event('pageshow'), { persisted });
async function song(dom) {
  installMedia(false);
  dom.window.history.replaceState({ __NA: true, tree: 'kept' }, '');
  await dom.mount(React.createElement(React.StrictMode, null, React.createElement(Player.PlayerView, viewProps())));
  await settle(dom);
}
const SHEETS = [['Show all chords', 'chart-sheet'], ['Song info', 'info-sheet']];

for (const [label, id] of SHEETS) {
  test(`Back closes "${label}", the player stays, and the next Back is the page's own`, async () => {
    await withDom(async (dom) => {
      await song(dom);
      await openFromMenu(dom, label);
      await settle(dom);
      assert.equal(depthOf(dom), 1, 'menu then sheet: one entry, not two');
      assert.equal(dom.window.history.state.tree, 'kept', "Next's own state is copied");
      await pressBack(dom);
      assert.equal(dom.find(`[data-testid="${id}"]`), null, 'sheet closed');
      assert.ok(dom.find('[data-testid="player"]'), 'player still there');
      assert.equal(depthOf(dom), 0);
      focusIs(dom, more(dom));
      await dom.unmountAll();
    });
  });

  test(`closing "${label}" with Close or Escape takes its entry away, so Back is not needed twice`, async () => {
    await withDom(async (dom) => {
      await song(dom);
      for (const how of ['Close', 'Escape']) {
        await openFromMenu(dom, label);
        await settle(dom);
        assert.equal(depthOf(dom), 1);
        if (how === 'Close') await dom.act(() => closeSheet(dom, id).click());
        else await dom.keydown('Escape', { target: dom.document.activeElement });
        await settle(dom);
        assert.equal(depthOf(dom), 0, how);
      }
      await dom.unmountAll();
    });
  });
}

test('Back closes the ⋯ menu', async () => {
  await withDom(async (dom) => {
    await song(dom);
    await dom.act(() => more(dom).click());
    await settle(dom);
    assert.ok(dom.find('#player-menu'));
    assert.equal(depthOf(dom), 1);
    await pressBack(dom);
    assert.equal(dom.find('#player-menu'), null);
    focusIs(dom, more(dom));
    await dom.unmountAll();
  });
});

test('reload with a sheet open: the entry left behind is stepped over', async () => {
  await withDom(async (dom) => {
    installMedia(false);
    dom.window.history.scrollRestoration = 'manual'; // as an open sheet leaves both entries
    dom.window.history.pushState({ __NA: true, sheetDepth: 1 }, '');
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await settle(dom);
    assert.equal(depthOf(dom), 0);
    assert.equal(dom.window.history.scrollRestoration, 'auto');
    await dom.unmountAll();
  });
});

test('two layers: Back closes the top one only; unmounting both takes both entries away', async () => {
  await withDom(async (dom) => {
    const closed = [];
    const Two = () => {
      const [a, setA] = React.useState(true);
      const [b, setB] = React.useState(true);
      return React.createElement(React.Fragment, null,
        React.createElement(Sheet.Sheet, { open: a, onClose: () => { closed.push('a'); setA(false); }, labelledBy: 'a' }, 'A'),
        React.createElement(Sheet.Sheet, { open: b, onClose: () => { closed.push('b'); setB(false); }, labelledBy: 'b' }, 'B'));
    };
    await dom.mount(React.createElement(Two));
    await settle(dom);
    assert.equal(depthOf(dom), 2);
    await pressBack(dom);
    assert.deepEqual(closed, ['b']);
    assert.equal(depthOf(dom), 1);
    await dom.unmountAll();
    await settle(dom);
    assert.equal(depthOf(dom), 0);
  });
});

test('a step back cut short by leaving the page does not break Back when the page is shown again', async () => {
  await withDom(async (dom) => {
    await song(dom);
    await openFromMenu(dom, 'Song info');
    await settle(dom);
    const real = dom.window.history.go;
    dom.window.history.go = () => {}; // the navigation won: no popstate
    await dom.act(() => closeSheet(dom, 'info-sheet').click());
    await settle(dom);
    dom.window.history.go = real;
    assert.equal(depthOf(dom), 1);
    await dom.act(() => { dom.window.dispatchEvent(pageShow(dom, true)); });
    await settle(dom);
    assert.equal(depthOf(dom), 0);
    await dom.unmountAll();
  });
});

test('reload: the pageshow of an ordinary load, before our step has landed, sends no second step', async () => {
  await withDom(async (dom) => {
    installMedia(false);
    dom.window.history.pushState({ __NA: true, sheetDepth: 1 }, '');
    const real = dom.window.history.go.bind(dom.window.history);
    const gos = [];
    dom.window.history.go = (n) => { gos.push(n); }; // held back: the page is still loading
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    await settle(dom);
    await dom.act(() => { dom.window.dispatchEvent(pageShow(dom, false)); });
    await settle(dom);
    assert.deepEqual(gos, [-1]);
    await dom.act(() => real(-1));
    await settle(dom);
    assert.deepEqual(gos, [-1]);
    assert.equal(depthOf(dom), 0);
    await dom.unmountAll();
  });
});

test('a step whose popstate never comes does not switch Back off for good', async () => {
  await withDom(async (dom) => {
    await song(dom);
    await openFromMenu(dom, 'Song info');
    await settle(dom);
    const real = dom.window.history.go;
    dom.window.history.go = () => {};
    await dom.act(() => closeSheet(dom, 'info-sheet').click());
    await settle(dom);
    dom.window.history.go = real;
    dom.window.history.replaceState({ __NA: true }, ''); // on an entry of the page's own again
    const now = Date.now;
    Date.now = () => now() + 600;
    try {
      await openFromMenu(dom, 'Show all chords');
      await settle(dom);
      assert.equal(depthOf(dom), 1, 'the next sheet gets its entry');
      await pressBack(dom);
      assert.equal(dom.find('[data-testid="chart-sheet"]'), null, 'Back closes the next sheet');
      assert.ok(dom.find('[data-testid="player"]'));
    } finally { Date.now = now; }
    await dom.unmountAll();
  });
});

test('a sheet opened while the step back of the last close is under way stays open and gets its entry', async () => {
  await withDom(async (dom) => {
    await song(dom);
    await openFromMenu(dom, 'Song info');
    await settle(dom);
    const real = dom.window.history.go.bind(dom.window.history);
    const gos = [];
    dom.window.history.go = (n) => { gos.push(n); };
    await dom.act(() => closeSheet(dom, 'info-sheet').click());
    await settle(dom);
    assert.deepEqual(gos, [-1]);
    await openFromMenu(dom, 'Show all chords');
    await settle(dom);
    dom.window.history.go = real;
    await dom.act(() => real(-1));
    await settle(dom);
    assert.ok(dom.find('[data-testid="chart-sheet"]'), 'still open');
    assert.equal(depthOf(dom), 1);
    await dom.unmountAll();
  });
});

test('two layers closed one after the other: no second step while the first is under way', async () => {
  await withDom(async (dom) => {
    let set;
    const Two = () => {
      const [open, setOpen] = React.useState({ a: true, b: true });
      set = setOpen;
      return ['a', 'b'].map((k) => React.createElement(Sheet.Sheet, { key: k, open: open[k], onClose: () => {}, labelledBy: k }, k));
    };
    await dom.mount(React.createElement(Two));
    await settle(dom);
    assert.equal(depthOf(dom), 2);
    const real = dom.window.history.go.bind(dom.window.history);
    const gos = [];
    dom.window.history.go = (n) => { gos.push(n); };
    await dom.act(() => set({ a: true, b: false }));
    await settle(dom);
    await dom.act(() => set({ a: false, b: false }));
    await settle(dom);
    assert.deepEqual(gos, [-1], 'the second close waits for the first step to land');
    dom.window.history.go = real;
    await dom.act(() => real(-1));
    await settle(dom);
    assert.equal(depthOf(dom), 0, 'then one more step takes the last entry away');
    await dom.unmountAll();
  });
});

// The last component that uses the hook goes while a step is under way, and a sheet opens within
// the step's 500 ms: one step only, and that sheet has its own Back entry (#1070 R4).
for (const [how, landsBefore] of [['with its sheet open', false], ['with its sheet open', true], ['just after its sheet closed', false], ['just after its sheet closed', true]]) {
  test(`the last sheet goes ${how}, a new one opens ${landsBefore ? 'after' : 'before'} the step lands: one step, and Back closes the new one`, async () => {
    await withDom(async (dom) => {
      let set;
      let closed = 0;
      const One = () => {
        const [s, setS] = React.useState('first');
        set = setS;
        const sheet = (key, open) => React.createElement(Sheet.Sheet, { key, open, onClose: () => { closed++; setS('new-closed'); }, labelledBy: key }, key);
        return s === 'first' || s === 'first-closed' ? sheet('first', s === 'first') : s === 'none' ? null : sheet('new', s === 'new');
      };
      await dom.mount(React.createElement(One));
      await settle(dom);
      assert.equal(depthOf(dom), 1);
      const real = dom.window.history.go.bind(dom.window.history);
      const gos = [];
      dom.window.history.go = (n) => { gos.push(n); };
      if (how.startsWith('just')) { await dom.act(() => set('first-closed')); await settle(dom); }
      await dom.act(() => set('none'));
      await settle(dom);
      const land = async () => { await dom.act(() => real(-1)); await settle(dom); };
      if (landsBefore) await land();
      await dom.act(() => set('new'));
      await settle(dom);
      if (!landsBefore) await land();
      assert.deepEqual(gos, [-1], 'one step');
      dom.window.history.go = real;
      assert.equal(depthOf(dom), 1, 'the new sheet has its entry');
      await pressBack(dom);
      assert.equal(closed, 1);
      assert.equal(depthOf(dom), 0);
      await dom.unmountAll();
      await settle(dom);
    });
  });
}
