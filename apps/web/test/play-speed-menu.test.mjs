// Phase C C1 (Beta): the Speed button by Play and the sheet it opens (SpeedSheet.tsx).
// Rendered from the real module graph, like play-player-screen.test.mjs.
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
  name: 'play-speed-menu',
  entries: ['components/play/Player.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = (props) => createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view) });
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
  },
});

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const Player = await import(graph.url('components/play/Player.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const snap = (over = {}) => ({
  status: 'ready', positionSec: 20, durationSec: 120,
  stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop: null, degraded: null, error: null, ...over,
});
const noop = () => {};
const viewProps = (over = {}) => ({
  jobId: 'job-1', phase: { kind: 'ready' }, snapshot: snap(), sections: [{ startSec: 0, endSec: 60, label: 'verse' }, { startSec: 60, endSec: 120, label: 'chorus' }],
  onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
  title: 'Lucky Ticket', ...over,
});
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const openMenu = async (dom) => dom.act(() => dom.find('[data-testid="player-more"]').click());
const openSpeed = async (dom) => dom.act(() => dom.find('[data-testid="transport-speed"]').click());
const pick = async (dom, pct) => { await openSpeed(dom); await dom.act(() => dom.find(`[data-testid="speed-${pct}"]`).click()); };

test('Speed → 100% · 90% · 75% (Beta); no 50%; picking calls onSpeed and closes the sheet; the playing speed is pressed', async () => {
  await withDom(async (dom) => {
    const picks = [];
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: (r) => picks.push(r) })));
    assert.equal(dom.find('[data-testid="speed-sheet"]'), null);
    await openSpeed(dom);
    const sheet = dom.find('[data-testid="speed-sheet"]');
    assert.match(dom.find('#speed-sheet-title').textContent, /^Speed\s*Beta$/);
    assert.match(sheet.textContent, /Slower, in the same key\./);
    const group = dom.find('[data-testid="speed-group"]');
    assert.equal(group.getAttribute('role'), 'group');
    assert.deepEqual([...group.querySelectorAll('button')].map((b) => b.textContent), ['100%', '90%', '75%']);
    assert.ok(!/50%/.test(sheet.textContent), '50% is not offered');
    assert.equal(dom.find('[data-testid="loop-trainer-toggle"]'), null, 'no loop on: nothing to speed up in');
    assert.equal(dom.find('[data-testid="speed-100"]').getAttribute('aria-pressed'), 'true');
    assert.equal(dom.find('[data-testid="speed-75"]').getAttribute('aria-pressed'), 'false');
    await dom.act(() => dom.find('[data-testid="speed-75"]').click());
    assert.equal(dom.find('[data-testid="speed-sheet"]'), null, 'one tap is all');
    await pick(dom, 90);
    await pick(dom, 100);
    assert.deepEqual(picks, [0.75, 0.9, 1]);
    // It is by Play now, not in the menu too.
    await openMenu(dom);
    assert.doesNotMatch(dom.find('#player-menu').textContent, /speed/i);
    assert.doesNotMatch(dom.find('[data-testid="player-more"]').getAttribute('aria-label'), /speed/i);
    await dom.unmountAll();
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop, snapshot: snap({ playbackRate: 0.75 }) })));
    await openSpeed(dom);
    assert.equal(dom.find('[data-testid="speed-75"]').getAttribute('aria-pressed'), 'true');
    assert.equal(dom.find('[data-testid="speed-100"]').getAttribute('aria-pressed'), 'false');
    await dom.unmountAll();
    // Still getting ready to play slower: the speed asked for is shown, and says it is on its way.
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop, snapshot: snap({ playbackRate: 1, pendingRate: 0.75, speedPending: true }) })));
    assert.equal(dom.find('[data-testid="transport-speed"]').textContent, 'Speed 75%');
    assert.equal(dom.find('[data-testid="transport-speed"]').getAttribute('aria-busy'), 'true');
    await openSpeed(dom);
    assert.equal(dom.find('[data-testid="speed-75"]').getAttribute('aria-busy'), 'true');
    assert.equal(dom.find('[data-testid="speed-90"]').getAttribute('aria-busy'), null);
  });
});

test('"Speed up as I loop" is in the sheet only while a loop is on', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop, onTrainerSpeed: noop, snapshot: snap({ loop: { startSec: 0, endSec: 60 } }) })));
    await openSpeed(dom);
    const up = dom.find('[data-testid="loop-trainer-toggle"]');
    assert.equal(up.getAttribute('role'), 'switch');
    assert.equal(up.getAttribute('aria-checked'), 'false');
    assert.equal(up.textContent, 'Speed up as I loop Starts at 75%, faster every 3 loops.');
  });
});

test('no Speed button where the browser cannot slow down (no onSpeed)', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Player.PlayerView, viewProps()));
    assert.equal(dom.find('[data-testid="transport-speed"]'), null);
    await openMenu(dom);
    assert.ok(dom.find('#player-menu'), 'the menu is still there');
  });
});

test('the Speed button always says the speed, also at 100%', () => {
  for (const [rate, label] of [[1, '100%'], [0.9, '90%'], [0.75, '75%']]) {
    const h = renderToStaticMarkup(React.createElement(Player.PlayerView, viewProps({ onSpeed: noop, snapshot: snap({ playbackRate: rate }) })));
    const button = h.match(/<button[^>]*data-testid="transport-speed"[^>]*>(.*?)<\/button>/)[1];
    assert.equal(button.replace(/<[^>]+>/g, ''), `Speed ${label}`);
  }
});

test('styles: selected = #222 fill + 2px white edge, >= 44 px targets, no lime or amber, no animation', () => {
  const css = read('src/components/play/PracticeSheets.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (sel) => css.split(`${sel} {`)[1].split('}')[0];
  assert.match(rule('\n.choice'), /min-height: 52px/);
  assert.match(rule('\n.up'), /min-height: 48px/);
  assert.match(rule(".choice[aria-pressed='true']"), /border: 2px solid var\(--text-primary\);\s*background: var\(--bg-selected\)/);
  assert.match(rule('\n.three'), /grid-template-columns: repeat\(3, 1fr\)/);
  const outsideFocus = css.replace(/[^{}]*:focus-visible[^{]*\{[^}]*\}/g, '');
  assert.doesNotMatch(outsideFocus, /accent|chord-now|#a3e635|#f59e0b|transition|animation/);
  const beta = read('src/components/play/Player.module.css').match(/\.beta \{[^}]*\}/)[0];
  assert.ok(!/accent|lime|amber|warn|background/i.test(beta), beta);
});

test('R2-1: route latency is wall-clock; at speed r the chord playhead holds back latency × r song-seconds', () => {
  const ready = { kind: 'ready' };
  for (const rate of [1, 0.9, 0.75]) {
    for (const L of [0, 0.1, 0.25]) {
      const s = snap({ status: 'playing', positionSec: 40, playbackRate: rate });
      const got = Player.chordPositionFor(ready, s, L);
      assert.ok(Math.abs(got - (40 - L * rate)) < 1e-12, `r=${rate} L=${L}: ${got}`);
    }
  }
  // No playbackRate in the snapshot = 100%, exactly as before.
  assert.equal(Player.chordPositionFor(ready, snap({ status: 'playing', positionSec: 40 }), 0.25), 39.75);
  // Loop-head fold (QA C-11) in song time: 0.1 s after the wrap at 75% with 250 ms latency,
  // 0.1875 song-s of the loop's end is still being heard.
  const loop = { startSec: 20, endSec: 30 };
  const got = Player.chordPositionFor(ready, snap({ status: 'playing', positionSec: 20.1, playbackRate: 0.75, loop }), 0.25);
  assert.ok(Math.abs(got - (30 - 0.0875)) < 1e-12, String(got));
  // Paused: never shifted.
  assert.equal(Player.chordPositionFor(ready, snap({ status: 'ready', positionSec: 40, playbackRate: 0.75 }), 0.25), 40);
});
