// /history when GET /api/library fails (#776): the REAL page in happy-dom, fetch stubbed.
// With no songs on this browser, a load error must not say "No songs yet" (it reads as a lost
// library) nor "Showing the songs on this browser" (there is no list), and must offer a plain
// "Try again" link. With local songs the page is unchanged. Layout is out of reach here (no
// layout engine); this was not checked in a real browser.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const emptyGraph = buildModuleGraph({
  name: 'history-load-error-empty',
  entries: ['app/history/page.tsx'],
  overrides: { 'lib/history.ts': 'export const getHistoryEntries = () => [];' },
});
const LOCAL_ID = 'cccccccc-0000-4000-8000-000000000001';
const oneGraph = buildModuleGraph({
  name: 'history-load-error-one',
  entries: ['app/history/page.tsx'],
  overrides: {
    'lib/history.ts': `export const getHistoryEntries = () => [{ id: '${LOCAL_ID}', at: Date.now() }];`,
  },
});
const React = (await import('react')).default;
const EmptyPage = (await import(emptyGraph.url('app/history/page.tsx'))).default;
const OnePage = (await import(oneGraph.url('app/history/page.tsx'))).default;

const SHORT = 'We could not load your library just now. This is on our end.';
const LONG = `${SHORT} Showing the songs on this browser.`;

function stubFetch(handler) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), signal: init.signal });
    const r = handler(String(url), init);
    if (r instanceof Error) throw r;
    const [status, body] = r;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}
/** A Supabase session cookie. Without one the page shows signed out and makes no request (QA-04, #555). */
const SESSION_COOKIE = 'sb-test-auth-token=x';
async function mountPage(dom, Page) {
  dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
  await dom.mount(React.createElement(Page));
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
  await dom.act();
}
const text = (dom) => dom.window.document.body.textContent;
// Not the demo sets' own line for screen readers (demo-sets.test.mjs), which is always there.
const status = (dom) => dom.find('[role="status"]:not([data-testid="demo-sets-status"])');
const retry = (dom) => dom.find('[data-testid="history-retry"]');
// UI audit 12-23: the start link is the header's "+ New song" (StarterSongs has no link of its own now).
const startLink = (dom) => dom.findAll('a').find((a) => /\+ New song|Start a new song/.test(a.textContent)) ?? null;

function assertErrorNoSongs(dom) {
  const s = status(dom);
  assert.ok(s, 'the error paragraph has role="status"');
  assert.equal(s.textContent, SHORT, 'exact short sentence');
  assert.equal(text(dom).includes('Showing the songs on this browser'), false);
  assert.equal(text(dom).includes('No songs yet'), false);
  assert.equal(startLink(dom) === null, true, 'no "+ New song" start link');
  const a = retry(dom);
  assert.ok(a, 'the retry link is shown');
  assert.equal(a.tagName, 'A');
  assert.equal(a.getAttribute('href'), '/history');
  assert.equal(a.textContent, 'Try again');
  assert.equal(a.style.minHeight, 'var(--touch-min)');
  // min-height does nothing on an inline box: the 44 px target needs inline-flex.
  assert.equal(a.style.display, 'inline-flex');
  assert.equal(dom.findAll('[role="status"]').length, 1, 'one status region only (the link is not announced as a status)');
  assert.equal(s.contains(a), false, 'the retry link is outside the status region');
}

test('500 with no local songs: short error sentence, Try again, no "No songs yet"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [500, {}]);
    try {
      await mountPage(dom, EmptyPage);
      assertErrorNoSongs(dom);
    } finally {
      f.restore();
    }
  });
});

test('network failure (fetch throws) with no local songs: same as a 500', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => new TypeError('Failed to fetch'));
    try {
      await mountPage(dom, EmptyPage);
      assertErrorNoSongs(dom);
    } finally {
      f.restore();
    }
  });
});

test('500 with one local song: full sentence, the list, no Try again, no "No songs yet"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [500, {}]);
    try {
      await mountPage(dom, OnePage);
      const s = status(dom);
      assert.ok(s, 'the error paragraph has role="status"');
      assert.equal(s.textContent, LONG);
      assert.ok(dom.find(`a[href="/jobs/${LOCAL_ID}"]`), 'the local song is listed');
      assert.equal(retry(dom) === null, true, 'no retry link when songs are shown');
      assert.equal(text(dom).includes('No songs yet'), false);
    } finally {
      f.restore();
    }
  });
});

test('200 with zero songs: "No songs yet" and the start link; no error, no retry', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { songs: [], entries: [], truncated: false }]);
    try {
      await mountPage(dom, EmptyPage);
      assert.match(text(dom), /No songs yet\./);
      assert.match(dom.find('[data-testid="library-empty-panel"]').textContent, /^No songs yet\.Use \+ New song to paste a link, then play along with its parts\.$/);
      const a = startLink(dom);
      assert.ok(a, 'the + New song start link shows');
      assert.equal(a, dom.find('[data-testid="history-new-song"]'), 'one start link: the header action');
      assert.equal(a.getAttribute('href'), '/#tool');
      assert.equal(dom.findAll('[data-testid="starter-songs"] a:not([data-demo])').length, 0, 'no second start link in the empty panel');
      // 30B item 2: a new account lands here, so the empty library offers the three demo songs.
      assert.deepEqual(dom.findAll('a[data-demo]').map((x) => x.getAttribute('href')), ['/demo/lucky-ticket', '/demo/im-asking-you', '/demo/offline']);
      assert.match(text(dom), /Lucky Ticket/);
      // 29C: the row's "›" is an aria-hidden span, so it is not in the link's accessible name.
      const named = (x) => [...x.childNodes].filter((c) => c.nodeType !== 1 || c.getAttribute('aria-hidden') !== 'true').map((c) => c.textContent).join('');
      assert.deepEqual(dom.findAll('a[data-demo]').map(named), ['Lucky TicketThe Royal Sundowners · 102 BPM · A major', 'I’m Asking YouThe Royal Sundowners · 128 BPM · A minor', 'OfflineThe Royal Sundowners · 95 BPM · G major'], 'each demo row shows title, artist, BPM and key');
      assert.ok(dom.findAll('a[data-demo]').every((x) => x.lastElementChild.textContent === '›' && x.lastElementChild.getAttribute('aria-hidden') === 'true'), 'the › is decorative');
      assert.equal(dom.find('[data-testid="starter-songs"] h2').textContent, 'Play one of ours', 'the demo list has a real heading');
      assert.equal(dom.find('[data-testid="library-loading"]') === null, true, 'the placeholder is gone');
      assert.equal(status(dom) === null, true, 'no error paragraph');
      assert.equal(text(dom).includes('We could not load your library'), false);
      assert.equal(retry(dom) === null, true, 'no retry link');
    } finally {
      f.restore();
    }
  });
});

test('401 with no local songs: "Sign in to see your library."; no error, no retry, no "No songs yet"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [401, {}]);
    try {
      await mountPage(dom, EmptyPage);
      assert.match(dom.find('[data-testid="history-sign-in"]').textContent, /Sign in to see your library\./);
      assert.equal(status(dom) === null, true, 'no error paragraph');
      assert.equal(text(dom).includes('We could not load your library'), false);
      assert.equal(retry(dom) === null, true, 'no retry link');
      assert.equal(text(dom).includes('No songs yet'), false);
    } finally {
      f.restore();
    }
  });
});

test('unmount while the request is in flight aborts it and shows no error', async () => {
  await withDom(async (dom) => {
    let signal;
    const real = globalThis.fetch;
    globalThis.fetch = (url, init = {}) => {
      signal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    };
    try {
      dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
      await dom.mount(React.createElement(EmptyPage));
      await dom.act();
      assert.equal(text(dom).includes('We could not load your library'), false, 'no error while loading');
      assert.equal(retry(dom) === null, true, 'no retry link while loading');
      assert.equal(text(dom).includes('No songs yet'), false, 'no "No songs yet" while loading');
      assert.equal(startLink(dom) === null, true, 'no "+ New song" start link while loading');
      assert.match(dom.find('[data-testid="library-loading"] [role="status"]').textContent, /Loading your songs/, 'never a blank page');
      assert.equal(dom.findAll('a[data-demo]').length, 0, 'no demo songs until the library is known to be empty');
      assert.equal(signal.aborted, false);
      await dom.unmountAll();
      assert.equal(signal.aborted, true, 'unmount aborts the request');
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal(text(dom).includes('We could not load your library'), false, 'an aborted fetch is not shown as an error');
    } finally {
      globalThis.fetch = real;
    }
  });
});
