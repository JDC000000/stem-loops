// /jobs/[id] design D13: a song this page saw ONLY as `queued` (queued -> done between two
// polls, or a stalled-queued panel that later finishes) is announced "Your song is ready.",
// like one it saw separating. RETRO849 survivor I: every flip test in job-view-poll starts
// from `separating`, so a "queued does not count as watched" mutant survived. Kept in its own
// file so it does not touch job-view-poll.test.mjs.
//
// Instrument: the REAL JobView and job-poll (module graph; the player and progress stubbed), a stubbed global fetch and a virtual setTimeout queue that the
// test runs by hand. Not covered: a real screen reader.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const stub = (name, testid) => `import { createElement } from 'react';
  export function ${name}() { return createElement('div', { 'data-testid': '${testid}' }); }
  export default ${name};`;
const GRAPH = buildModuleGraph({
  name: 'job-ready-queued',
  entries: ['app/jobs/[id]/JobView.tsx'],
  overrides: {
    'components/play/Player.tsx': stub('Player', 'player'),
    'components/JobProgress.tsx': stub('JobProgress', 'job-progress'),
  },
  packages: {
    'next/link': `import { createElement } from 'react';
      export default function Link({ href, children, ...rest }) { return createElement('a', { href: String(href), ...rest }, children); }`,
  },
});
const React = (await import('react')).default;
const { default: JobView, SONG_READY_ANNOUNCEMENT } = await import(GRAPH.url('app/jobs/[id]/JobView.tsx'));

const ANNOUNCE = '[data-testid="job-ready-announce"]';
const job = (status) => ({
  id: 'job-q-1', status, original_filename: 'q.mp3', youtube_url: null, error_message_user: null,
  expires_at: null, updated_at: new Date().toISOString(), events: [], loops: [],
});

// Installed once, before withDom(), so the harness's global snapshot already holds it.
let current = 'queued';
globalThis.fetch = async () => ({
  status: 200,
  ok: true,
  headers: { get: (k) => (String(k).toLowerCase() === 'date' ? new Date().toUTCString() : null) },
  json: async () => job(current),
});

test('D13: a job seen only as QUEUED that flips to done is announced (RETRO849 I)', async () => {
  current = 'queued';
  await withDom(async (dom) => {
    await dom.act(() => {}); // load React's scheduler while the real timers are installed
    const queue = [];
    const savedSet = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
    const savedClear = Object.getOwnPropertyDescriptor(globalThis, 'clearTimeout');
    const realSetTimeout = savedSet.value;
    const settle = () => dom.act(() => new Promise((r) => realSetTimeout(r, 0)));
    Object.defineProperty(globalThis, 'setTimeout', { ...savedSet, value: (fn) => queue.push(fn) });
    Object.defineProperty(globalThis, 'clearTimeout', { ...savedClear, value: () => {} });
    try {
      await dom.mount(React.createElement(JobView, { id: 'job-q-1' }));
      await settle();
      assert.ok(dom.find('[data-testid="job-progress"]'), 'precondition: the page shows the queued song');
      const region = dom.find(ANNOUNCE);
      assert.equal(region.textContent, '', 'nothing is announced while queued');
      assert.ok(queue.length > 0, 'precondition: the page polls again');
      current = 'done';
      const next = queue.pop();
      await dom.act(async () => { await next(); });
      await settle();
      assert.ok(dom.find('[data-testid="player"]'), 'precondition: the player mounted');
      assert.equal(dom.find(ANNOUNCE).textContent, SONG_READY_ANNOUNCEMENT);
      assert.equal(dom.find(ANNOUNCE), region, 'the same live node says it');
    } finally {
      Object.defineProperty(globalThis, 'setTimeout', savedSet);
      Object.defineProperty(globalThis, 'clearTimeout', savedClear);
    }
  });
});

test('D13 control: a page opened on an already-finished song still announces nothing', async () => {
  current = 'done';
  await withDom(async (dom) => {
    await dom.mount(React.createElement(JobView, { id: 'job-q-1' }));
    await dom.act(() => new Promise((r) => setTimeout(r, 0)));
    assert.ok(dom.find('[data-testid="player"]'));
    assert.equal(dom.find(ANNOUNCE).textContent, '');
  });
});
