// 29B round 2 A-Q3 (round 1 R11, for the demo card): on a slow phone "Play the full song" shows seconds
// before the page's scripts run, and a tap in that window was lost. The landing's inline boot script now
// remembers it (a class on <html>, lib/home-switch.ts DEMO_EARLY_TAP_BOOT), and HomeDemo, once mounted,
// opens the player as if tapped. The same pattern as the chorus switch (test/home-switch-early-tap.test.mjs).
//
// Instrument: the boot snippet run against happy-dom's document, and the REAL HomeDemo mounted with
// the player layer stubbed and /api/demos answered by this file. Not covered: a real slow network.
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { DEMO_EARLY_TAP_BOOT, DEMO_EARLY_TAP_CLASS, SWITCH_EARLY_TAP_CLASS } from '../src/lib/home-switch.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const graph = buildModuleGraph({ name: 'home-demo-early-tap', entries: ['components/landing/HomeDemo.tsx'],
  overrides: {
    'components/landing/DemoPlayerLayer.tsx': `import { createElement } from 'react';
      export default function DemoPlayerLayer(p) { return createElement('button', { 'data-testid': 'demo-layer', 'data-job': p.jobId, onClick: p.onClose }, 'Back'); }`,
  } });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { HomeDemo } = await import(graph.url('components/landing/HomeDemo.tsx'));

const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const html = (dom) => dom.window.document.documentElement.classList;
const runBoot = (dom) => new dom.window.Function(DEMO_EARLY_TAP_BOOT)();

test('boot snippet: a tap on a full-song button that is not ready yet is remembered; on a ready one, or elsewhere, it is not', async () => {
  await withDom(async (dom) => {
    const d = dom.window.document;
    d.body.innerHTML = '<button data-testid="home-demo-play">Play the full song<span>x</span></button>' +
      '<button data-testid="home-demo-line"><svg><path></path></svg>Try a demo song</button>' +
      '<button data-testid="home-demo-song-offline">Offline</button><button data-testid="home-switch-play">p</button>';
    runBoot(dom);
    for (const other of ['home-demo-song-offline', 'home-switch-play']) {
      q(dom, other).click();
      assert.equal(html(dom).contains(DEMO_EARLY_TAP_CLASS), false, other);
    }
    for (const id of ['home-demo-play', 'home-demo-line']) {
      const b = q(dom, id);
      b.setAttribute('data-ready', 'true');
      b.click();
      assert.equal(html(dom).contains(DEMO_EARLY_TAP_CLASS), false, `${id}: a ready button is React\u2019s to handle`);
      b.removeAttribute('data-ready');
      b.firstElementChild.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      assert.equal(html(dom).contains(DEMO_EARLY_TAP_CLASS), true, `${id}: a tap inside the button counts`);
      html(dom).remove(DEMO_EARLY_TAP_CLASS);
    }
    assert.equal(html(dom).contains(SWITCH_EARLY_TAP_CLASS), false, 'the chorus switch is not started by these');
    d.body.innerHTML = '';
  });
});

test('the landing layout runs the demo boot snippet', () => {
  const src = readFileSync(join(WEB, 'src/app/(landing)/layout.tsx'), 'utf8').replace(/\/\/.*$/gm, '');
  const boot = src.match(/const INLINE_BOOT =([\s\S]*?)\n\n/)?.[1] ?? '';
  assert.match(boot, /^\s*DEMO_EARLY_TAP_BOOT \+$/m);
  assert.match(src, /__html: INLINE_BOOT/);
});

async function card(body, { early, lineOnly = false }) {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    // No layout under happy-dom: say which full-song button is on screen.
    const proto = dom.window.HTMLElement.prototype;
    const rects = Object.getOwnPropertyDescriptor(proto, 'getClientRects');
    if (lineOnly) proto.getClientRects = function () { return this.getAttribute('data-testid') === 'home-demo-line' ? [{}] : []; };
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }, { id: 'demo-2', slug: 'im-asking-you' }, { id: 'demo-3', slug: 'offline' }] }) };
    };
    try {
      if (early) html(dom).add(DEMO_EARLY_TAP_CLASS);
      await dom.mount(React.createElement(HomeDemo));
      for (let i = 0; i < 20 && !q(dom, 'demo-layer'); i++) await dom.act(() => new Promise((r) => setTimeout(r, 20)));
      await body({ dom, calls });
    } finally {
      globalThis.fetch = prev; html(dom).remove(DEMO_EARLY_TAP_CLASS); await dom.unmountAll();
      if (lineOnly) { if (rects) Object.defineProperty(proto, 'getClientRects', rects); else delete proto.getClientRects; }
    }
  });
}

test('mounted after an early tap: the full song opens by itself, once; both full-song buttons are marked ready', async () => {
  await card(async ({ dom, calls }) => {
    assert.equal(html(dom).contains(DEMO_EARLY_TAP_CLASS), false, 'the early tap is taken once');
    assert.equal(q(dom, 'home-demo-play').getAttribute('data-ready'), 'true');
    assert.equal(q(dom, 'home-demo-line').getAttribute('data-ready'), 'true');
    assert.ok(q(dom, 'demo-layer'), 'no second tap needed');
    assert.equal(q(dom, 'demo-layer').dataset.job, 'demo-1', 'the full song, not another demo');
    assert.deepEqual(calls.filter((u) => u === '/api/demos').length, 1);
    // Closing it returns focus to the card's button.
    await dom.act(() => { q(dom, 'demo-layer').click(); });
    await dom.act();
    assert.equal(q(dom, 'demo-layer'), null);
    assert.ok(dom.document.activeElement === q(dom, 'home-demo-play'), 'focus goes back to Play the full song');
  }, { early: true });
});

test('mounted with no early tap: nothing opens until a tap', async () => {
  await card(async ({ dom }) => {
    assert.equal(q(dom, 'demo-layer'), null);
    assert.equal(q(dom, 'home-demo').getAttribute('data-demo-state'), 'poster');
    assert.equal(q(dom, 'home-demo-play').getAttribute('data-ready'), 'true');
  }, { early: false });
});

test('early tap with the one line on screen instead of the card (a returning player\u2019s phone): focus goes back to the line', async () => {
  await card(async ({ dom }) => {
    assert.ok(q(dom, 'demo-layer'));
    await dom.act(() => { q(dom, 'demo-layer').click(); });
    await dom.act();
    assert.ok(dom.document.activeElement === q(dom, 'home-demo-line'), 'focus goes back to Try a demo song');
  }, { early: true, lineOnly: true });
});

test('a tap the page handles itself leaves no early-tap memory behind', async () => {
  await card(async ({ dom }) => {
    // What the boot script does for a tap that lands after mount but before data-ready is on the button.
    html(dom).add(DEMO_EARLY_TAP_CLASS);
    await dom.act(() => { q(dom, 'home-demo-play').click(); });
    for (let i = 0; i < 20 && !q(dom, 'demo-layer'); i++) await dom.act(() => new Promise((r) => setTimeout(r, 20)));
    assert.ok(q(dom, 'demo-layer'));
    assert.equal(html(dom).contains(DEMO_EARLY_TAP_CLASS), false, 'or the player would open by itself the next time this card mounts');
  }, { early: false });
});

test('returning phone (the card is hidden, the one line shows): the early tap opens from the line, and focus returns to it', async () => {
  await withDom(async (dom) => {
    const proto = dom.window.Element.prototype;
    const real = proto.getClientRects;
    proto.getClientRects = function () { return this.dataset.testid === 'home-demo-play' ? [] : [{}]; };
    const prev = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
    try {
      html(dom).add(DEMO_EARLY_TAP_CLASS);
      await dom.mount(React.createElement(HomeDemo));
      for (let i = 0; i < 20 && !q(dom, 'demo-layer'); i++) await dom.act(() => new Promise((r) => setTimeout(r, 20)));
      await dom.act(() => { q(dom, 'demo-layer').click(); });
      await dom.act();
      assert.ok(dom.document.activeElement === q(dom, 'home-demo-line'), 'focus goes back to the one line');
    } finally { proto.getClientRects = real; globalThis.fetch = prev; html(dom).remove(DEMO_EARLY_TAP_CLASS); await dom.unmountAll(); }
  });
});
