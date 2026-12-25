// Run: pnpm --filter web test
//
// Q2 (review of #920, Jon: "wipe when the song expires or is deleted"): when /history loads the
// account's COMPLETE song list, the viewer's cached stem audio for jobs that list no longer has
// (expired or deleted songs leave it) is purged. Never on an error, a truncated list or a body
// without a songs array: then nothing is purged.
//
// HARNESS: real React, real effect (happy-dom via helpers/dom.mjs), the REAL page, the REAL
// lib/play/stem-cache.ts and stem-cache-scope.ts; stubbed: GET /api/library (fetch), the browser
// history, the Supabase browser client (a session for user X) and the Cache API (a fake).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const USER = '11111111-aaaa-4aaa-8aaa-111111111111';
const graph = buildModuleGraph({
  name: 'history-stem-cache-purge',
  entries: ['app/history/page.tsx', 'lib/play/stem-cache.ts'],
  overrides: {
    'lib/history.ts': 'export const getHistoryEntries = () => globalThis.__browserHistory ?? []; export const removeFromHistory = () => {};',
    'lib/auth/supabase.ts': `export const createBrowserClient = () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: '${USER}' } } } }) } });`,
  },
});
const React = (await import('react')).default;
const HistoryPage = (await import(graph.url('app/history/page.tsx'))).default;
const { scopeForUser, STEM_CACHE_PREFIX } = await import(graph.url('lib/play/stem-cache.ts'));
const SCOPE = await scopeForUser(USER);

const job = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LISTED = job(1);
const GONE = job(2);
const LOCAL = job(3);
const OTHER_SCOPE_GONE = job(4);

/** Minimal Cache API fake: one cache, keys are absolute URLs. */
function fakeCaches() {
  const entries = new Map();
  const abs = (k) => new URL(typeof k === 'string' ? k : k.url, 'https://app.test').href;
  const cache = {
    async match(k) {
      const e = entries.get(abs(k));
      return e ? new Response(e.slice()) : undefined;
    },
    async put(k, res) {
      entries.set(abs(k), new Uint8Array(await res.arrayBuffer()));
    },
    async delete(k) {
      return entries.delete(abs(k));
    },
    async keys() {
      return [...entries.keys()].map((u) => new Request(u));
    },
  };
  const put = (scope, jobId) => entries.set(`https://app.test${STEM_CACHE_PREFIX}/${scope}/${jobId}/bass`, new Uint8Array([1]));
  for (const j of [LISTED, GONE, LOCAL]) put(SCOPE, j);
  put('demo', OTHER_SCOPE_GONE);
  const index = {};
  for (const j of [LISTED, GONE, LOCAL]) index[`${SCOPE}/${j}`] = { scope: SCOPE, jobId: j, lastOpened: 1, retainedUntil: null };
  index[`demo/${OTHER_SCOPE_GONE}`] = { scope: 'demo', jobId: OTHER_SCOPE_GONE, lastOpened: 1, retainedUntil: null };
  entries.set(`https://app.test${STEM_CACHE_PREFIX}/index`, new TextEncoder().encode(JSON.stringify(index)));
  return {
    open: async () => cache,
    delete: async () => true,
    stemKeys: () =>
      [...entries.keys()]
        .map((u) => new URL(u).pathname.slice(STEM_CACHE_PREFIX.length + 1))
        .filter((p) => p !== 'index')
        .sort(),
    index: () => Object.keys(JSON.parse(new TextDecoder().decode(entries.get(`https://app.test${STEM_CACHE_PREFIX}/index`)))).sort(),
  };
}

const ALL_KEYS = [`${SCOPE}/${LISTED}/bass`, `${SCOPE}/${GONE}/bass`, `${SCOPE}/${LOCAL}/bass`, `demo/${OTHER_SCOPE_GONE}/bass`].sort();
const row = (id) => ({
  id, title: 'Song', original_filename: null, youtube_url: null, status: 'done',
  created_at: new Date(Date.now() - 3600_000).toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), is_demo: false,
});

/** Mount /history with GET /api/library answering `answer()`; resolve with the fake cache after the purge had time to run. */
async function visit(answer) {
  const caches = fakeCaches();
  const prevFetch = globalThis.fetch;
  const prevCaches = globalThis.caches;
  globalThis.__browserHistory = [{ id: LOCAL, at: Date.now() }];
  globalThis.fetch = async (url) => {
    assert.equal(String(url), '/api/library');
    const r = answer();
    if (r instanceof Error) throw r;
    const [status, body] = r;
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  globalThis.caches = caches;
  try {
    await withDom(async (dom) => {
      dom.window.document.cookie = 'sb-test-auth-token=x'; // signed in (QA-04, #555)
      await dom.mount(React.createElement(HistoryPage));
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      await dom.act(() => new Promise((r) => setTimeout(r, 30)));
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevCaches === undefined) delete globalThis.caches; else globalThis.caches = prevCaches;
    delete globalThis.__browserHistory;
  }
  return caches;
}

test('a complete library load purges this viewer\'s cached jobs it no longer lists, and keeps the listed, local and demo ones', async () => {
  const c = await visit(() => [200, { songs: [row(LISTED)], entries: [], truncated: false }]);
  assert.deepEqual(c.stemKeys(), [`${SCOPE}/${LISTED}/bass`, `${SCOPE}/${LOCAL}/bass`, `demo/${OTHER_SCOPE_GONE}/bass`].sort());
  assert.deepEqual(c.index(), [`${SCOPE}/${LISTED}`, `${SCOPE}/${LOCAL}`, `demo/${OTHER_SCOPE_GONE}`].sort());
});

for (const [label, answer] of [
  ['500', () => [500, {}]],
  ['a network error', () => new TypeError('offline')],
  ['401 (signed out)', () => [401, {}]],
  ['a truncated list (newest 500 only)', () => [200, { songs: [row(LISTED)], entries: [], truncated: true }]],
  ['a body with no songs array', () => [200, { entries: [], truncated: false }]],
  ['a body with no truncated flag', () => [200, { songs: [row(LISTED)], entries: [] }]],
]) {
  test(`library load with ${label}: nothing is purged`, async () => {
    const c = await visit(answer);
    assert.deepEqual(c.stemKeys(), ALL_KEYS);
  });
}
