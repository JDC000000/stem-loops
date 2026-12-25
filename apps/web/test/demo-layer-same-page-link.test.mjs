// 29B round 2 A-Q6: on the demo's error screen (JobView inside the home page's demo layer) "Start a new
// song" is a link to / , the page the layer is open over, so following it changed nothing and the
// overlay stayed up. DemoPlayerLayer now treats a link to the page under it as "close the layer".
//
// Instrument: the REAL DemoPlayerLayer mounted under happy-dom at http://localhost:3000/, with JobView
// stubbed by links like its own. Not covered: JobView's wording ("your song"), which is in a held file.
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { rmSync } from 'node:fs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'demo-layer-same-page-link', entries: ['components/landing/DemoPlayerLayer.tsx'],
  overrides: {
    'app/jobs/[id]/JobView.tsx': `import { createElement as h } from 'react';
      export default function JobView() {
        return h('main', null,
          h('a', { href: '/', 'data-testid': 'start-new' }, h('span', null, 'Start a new song \u2192')),
          h('a', { href: '/#tool', 'data-testid': 'to-box' }, 'Paste a song'),
          h('a', { href: '/help', 'data-testid': 'help' }, 'Help'),
          h('a', { href: '/', target: '_blank', 'data-testid': 'new-tab' }, 'New tab'));
      }`,
  } });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { default: DemoPlayerLayer } = await import(graph.url('components/landing/DemoPlayerLayer.tsx'));

async function layer(body) {
  await withDom(async (dom) => {
    let closed = 0;
    const followed = [];
    // Last in line: record whether the click would still navigate, then stop happy-dom doing it.
    const onWin = (e) => {
      const a = e.target.closest?.('a[href]');
      if (a) followed.push([a.getAttribute('data-testid'), !e.defaultPrevented]);
      e.preventDefault();
    };
    dom.window.addEventListener('click', onWin);
    try {
      await dom.mount(React.createElement(DemoPlayerLayer, { jobId: 'demo-1', onClose: () => { closed++; } }));
      const click = async (id, init = {}) => {
        const a = dom.find(`[data-testid="${id}"]`);
        await dom.act(() => { (a.firstElementChild ?? a).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })); });
      };
      await body({ dom, click, closed: () => closed, followed });
    } finally { dom.window.removeEventListener('click', onWin); await dom.unmountAll(); }
  });
}

test('"Start a new song" (a link to the page under the layer) closes the layer and does not navigate', async () => {
  await layer(async ({ click, closed, followed }) => {
    assert.equal(closed(), 0);
    await click('start-new');
    assert.equal(closed(), 1, 'the layer is asked to close');
    assert.deepEqual(followed, [['start-new', false]], 'the link is not followed');
  });
});

test('links to another page, another place on this page, a new tab, or a modified click are left alone', async () => {
  await layer(async ({ click, closed, followed }) => {
    await click('help');
    await click('to-box');
    await click('new-tab');
    await click('start-new', { metaKey: true });
    await click('start-new', { ctrlKey: true });
    assert.equal(closed(), 0);
    assert.deepEqual(followed.map(([, go]) => go), [true, true, true, true, true]);
  });
});
