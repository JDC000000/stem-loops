// QA round 3 F2 (29C): Escape closes the demo layer, as its back arrow does, but only when nothing inside
// the player used the key first. The player's ⋯ menu, its sheets and its start card each hear Escape on
// the document and call preventDefault; a modal sheet (aria-modal="true") keeps the key even if it did not.
//
// Instrument: the REAL DemoPlayerLayer under happy-dom, with JobView stubbed by a component that, like
// the player's menu, listens on the document (registered after the layer's own listener) and can be
// told to use the key, plus a switchable modal sheet.
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { rmSync } from 'node:fs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'demo-layer-escape', entries: ['components/landing/DemoPlayerLayer.tsx'],
  overrides: {
    'app/jobs/[id]/JobView.tsx': `import { createElement as h, useEffect } from 'react';
      export default function JobView() {
        useEffect(() => {
          const onKey = (e) => { if (e.key === 'Escape' && document.defaultView.__menuOpen) e.preventDefault(); };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, []);
        return h('main', null, h('button', { type: 'button', 'data-testid': 'inside' }, 'Play'),
          document.defaultView.__modal ? h('div', { role: 'dialog', 'aria-modal': 'true' }, 'Song info') : null);
      }`,
  } });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { default: DemoPlayerLayer } = await import(graph.url('components/landing/DemoPlayerLayer.tsx'));

async function layer(body) {
  await withDom(async (dom) => {
    dom.window.__menuOpen = false;
    dom.window.__modal = false;
    let closed = 0;
    const key = async (k, init = {}) => {
      const target = dom.find('[data-testid="inside"]') ?? dom.window.document.body;
      const e = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
      await dom.act(() => { target.dispatchEvent(e); });
      return e;
    };
    try {
      await dom.mount(React.createElement(DemoPlayerLayer, { jobId: 'demo-1', onClose: () => { closed++; } }));
      await body({ dom, key, closed: () => closed, set: (k, v) => { dom.window[k] = v; } });
    } finally { await dom.unmountAll(); }
  });
}

test('F2: Escape closes the demo layer, and is marked as used', async () => {
  await layer(async ({ key, closed }) => {
    const e = await key('Escape');
    assert.equal(closed(), 1, 'Escape did not close the layer');
    assert.equal(e.defaultPrevented, true, 'the key was not marked as used');
  });
});

test('F2 R1: a held Escape (auto-repeat) never closes the layer', async () => {
  await layer(async ({ key, closed }) => {
    await key('Escape', { repeat: true });
    assert.equal(closed(), 0, 'an auto-repeated Escape closed the layer');
  });
});

test('F2: other keys leave the layer open', async () => {
  await layer(async ({ key, closed }) => {
    for (const k of ['Enter', ' ', 'Esc', 'ArrowLeft', 'Tab']) await key(k);
    assert.equal(closed(), 0);
  });
});

test('F2: an open menu (or sheet, or start card) inside the player uses Escape first: the layer stays', async () => {
  await layer(async ({ key, closed, set }) => {
    set('__menuOpen', true);
    await key('Escape');
    assert.equal(closed(), 0, 'Escape closed the layer AND the menu');
    set('__menuOpen', false);
    await key('Escape');
    assert.equal(closed(), 1, 'with the menu shut, Escape closes the layer');
  });
});

test('F2: a modal sheet on the page keeps Escape, even one that did not mark it', async () => {
  await withDom(async (dom) => {
    dom.window.__modal = true;
    let closed = 0;
    try {
      await dom.mount(React.createElement(DemoPlayerLayer, { jobId: 'demo-1', onClose: () => { closed++; } }));
      await dom.act(() => { dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      assert.equal(closed, 0, 'Escape closed the layer under a modal sheet');
    } finally { await dom.unmountAll(); }
  });
});

test('F2: Escape while composing text (an IME) is the IME\'s, not the layer\'s', async () => {
  await layer(async ({ key, closed }) => {
    await key('Escape', { isComposing: true });
    assert.equal(closed(), 0);
  });
});

test('F2: once the layer is gone, Escape does nothing (the listener is removed)', async () => {
  await withDom(async (dom) => {
    let closed = 0;
    await dom.mount(React.createElement(DemoPlayerLayer, { jobId: 'demo-1', onClose: () => { closed++; } }));
    await dom.unmountAll();
    await dom.act(() => { dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    assert.equal(closed, 0, 'a closed layer still heard Escape');
  });
});
