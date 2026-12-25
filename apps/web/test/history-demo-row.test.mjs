// Run: pnpm --filter web test
//
// /history (the library list) shows NO per-song deletion countdown on any row (Jon, 2026-11-30:
// "remove 'deleted in 356 days' (count) from every song"). Before, a regular row read
// "deleted in 19 days" and only a DEMO song (V3 Slice 0, migration 040; retained to the finite
// DEMO_RETAINED_UNTIL, 2099-12-31) hid it. Now no row has it: demo, Free, paid, or a
// browser-only entry when signed out. The API still returns expires_at (asserted unchanged
// in library-route.test.mjs); only the UI stopped showing it.
//
// HARNESS: real React, real effect (happy-dom via helpers/dom.mjs), the REAL page, the REAL
// lib/library.ts, lib/job-label.ts and lib/retention.ts (transpiled), a stubbed fetch for
// GET /api/library and a stubbed browser history. The page's only data source is the fetch,
// so what is asserted is what a signed-in user's browser renders.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';

/** A Supabase session cookie. Without one the page shows signed out and makes no request (QA-04, #555). */
const SESSION_COOKIE = 'sb-test-auth-token=x';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

// Phase B, B1: the page now renders components/library/LibraryList.tsx (search, sort, the
// expired rows); the REAL module graph is loaded (helpers/module-graph.mjs), only the browser
// history is stubbed.
const graph = buildModuleGraph({
  name: 'history-demo-row',
  entries: ['app/history/page.tsx', 'lib/retention.ts'],
  overrides: { 'lib/history.ts': 'export const getHistoryEntries = () => globalThis.__browserHistory ?? []; export const removeFromHistory = () => {};' },
});
const React = (await import('react')).default;
const HistoryPage = (await import(graph.url('app/history/page.tsx'))).default;
const { DEMO_RETAINED_UNTIL } = await import(graph.url('lib/retention.ts'));

// Installed ONCE before any withDom() (see job-view-poll.test.mjs): each test swaps `songs`.
let songs = [];
let libraryStatus = 200;
globalThis.fetch = async (url) => {
  assert.equal(String(url), '/api/library');
  if (libraryStatus !== 200) return { status: libraryStatus, ok: false, json: async () => ({ error: 'AUTH_REQUIRED' }) };
  return { status: 200, ok: true, json: async () => ({ songs, truncated: false }) };
};

const DAY = 24 * 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const DEMO = 'dddddddd-0000-4000-8000-000000000001';
const MINE = 'aaaaaaaa-0000-4000-8000-000000000002';

async function render(rows) {
  songs = rows;
  return withDom(async (dom) => {
    dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
    const host = await dom.mount(React.createElement(HistoryPage));
    await dom.act(() => new Promise((r) => setTimeout(r, 0)));
    return [...host.querySelectorAll('li')].map((li) => ({
      href: li.querySelector('a')?.getAttribute('href'),
      text: li.textContent,
      thumb: li.querySelector('img[data-testid="song-thumb"]'),
      // Empty, childless <span>s: the countdown's old meta line rendered with nothing in it.
      emptySpans: [...li.querySelectorAll('span')].filter((x) => x.children.length === 0 && x.textContent === '' && x.dataset.testid !== 'song-thumb-placeholder').length,
    }));
  });
}

// Any countdown wording the old formatter could produce ("deleted in 19 days", "in 5 hours",
// "in under a minute", "expired") and any bare "deleted".
const COUNTDOWN = /deleted|\bin \d[\d,]* (days?|hours?|minutes?)\b|in under a minute|expired/i;

test('/history signed in: no row shows "deleted in …" (demo, Free 24 h, paid 20 days, far-future without is_demo)', async () => {
  const now = Date.now();
  const H = 3600 * 1000;
  const FREE = 'aaaaaaaa-0000-4000-8000-000000000003';
  const LEGACY = 'aaaaaaaa-0000-4000-8000-000000000004';
  const items = await render([
    {
      id: DEMO, title: 'Lucky Ticket', original_filename: null, youtube_url: null, status: 'done',
      created_at: iso(now - 2 * DAY), expires_at: DEMO_RETAINED_UNTIL, is_demo: true,
      bpm: 120, musical_key: 'A minor',
    },
    {
      id: MINE, title: null, original_filename: 'take-5.mp3', youtube_url: null, status: 'done',
      created_at: iso(now - 1 * DAY), expires_at: iso(now + 20 * DAY), is_demo: false,
      bpm: 101.6, musical_key: 'C major',
    },
    {
      id: FREE, title: 'Free song', original_filename: null, youtube_url: null, status: 'done',
      created_at: iso(now - 1 * H), expires_at: iso(now + 23 * H), is_demo: false,
    },
    // No is_demo at all and a 2099 expiry: once read "deleted in 2xxxx days".
    {
      id: LEGACY, title: 'Old row', original_filename: null, youtube_url: null, status: 'done',
      created_at: iso(now - 2 * DAY), expires_at: DEMO_RETAINED_UNTIL,
    },
  ]);
  const byHref = Object.fromEntries(items.map((i) => [i.href, i.text]));
  // Every row is LISTED (a finite expiry keeps it), so the negatives are not vacuous.
  assert.match(byHref[`/jobs/${DEMO}`], /Lucky Ticket/);
  assert.match(byHref[`/jobs/${DEMO}`], /120 BPM · A minor|A minor/, 'the demo row keeps its meta line');
  assert.match(byHref[`/jobs/${MINE}`], /take-5\.mp3/);
  assert.match(byHref[`/jobs/${MINE}`], /C major/, 'the paid row keeps its meta line');
  assert.match(byHref[`/jobs/${FREE}`], /Free song/);
  assert.match(byHref[`/jobs/${LEGACY}`], /Old row/);
  for (const id of [DEMO, MINE, FREE, LEGACY]) {
    assert.doesNotMatch(byHref[`/jobs/${id}`], COUNTDOWN, `row ${id} shows a deletion countdown: ${byHref[`/jobs/${id}`]}`);
  }
  // A ready row with no BPM/key and no chip has no meta line left at all (not an empty one
  // that only held the countdown).
  for (const item of items.filter((i) => i.href === `/jobs/${FREE}` || i.href === `/jobs/${LEGACY}`)) {
    assert.equal(item.emptySpans, 0, `${item.href}: an empty meta line is left where the countdown was`);
  }
});

test('/history signed out (GET /api/library 401): a browser-only entry shows no "deleted in …"', async () => {
  const now = Date.now();
  const BROWSER = 'bbbbbbbb-0000-4000-8000-000000000005';
  songs = [];
  libraryStatus = 401;
  globalThis.__browserHistory = [{ id: BROWSER, at: now - 60 * 60 * 1000 }];
  try {
    const items = await withDom(async (dom) => {
      const host = await dom.mount(React.createElement(HistoryPage));
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      return [...host.querySelectorAll('li')].map((li) => ({
        href: li.querySelector('a')?.getAttribute('href'),
        text: li.textContent,
        emptySpans: [...li.querySelectorAll('span')].filter((x) => x.children.length === 0 && x.textContent === '' && x.dataset.testid !== 'song-thumb-placeholder').length,
      }));
    });
    const row = items.find((i) => i.href === `/jobs/${BROWSER}`);
    assert.ok(row, `the browser-only entry is listed: ${JSON.stringify(items)}`);
    assert.doesNotMatch(row.text, COUNTDOWN, `a signed-out browser row shows a countdown: ${row.text}`);
    assert.equal(row.emptySpans, 0, 'a signed-out browser row keeps an empty meta line where the countdown was');
  } finally {
    libraryStatus = 200;
    delete globalThis.__browserHistory;
  }
});

// ── P5.1 (Slice 1b): titles and thumbnails in the library ──
test('/history: a linked song shows its title and its i.ytimg.com thumbnail; an upload shows neither image', async () => {
  const now = Date.now();
  const LINKED = 'eeeeeeee-0000-4000-8000-000000000003';
  const items = await render([
    {
      id: LINKED, title: 'Lucky Ticket', original_filename: null,
      youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'done',
      created_at: iso(now - 1 * DAY), expires_at: iso(now + 20 * DAY),
    },
    {
      id: MINE, title: 'take-5', original_filename: 'take-5.mp3', youtube_url: null, status: 'done',
      created_at: iso(now - 2 * DAY), expires_at: iso(now + 20 * DAY),
    },
  ]);
  const linked = items.find((i) => i.href === `/jobs/${LINKED}`);
  assert.match(linked.text, /^Lucky Ticket/, 'the title, not the URL');
  assert.doesNotMatch(linked.text, /youtube\.com/);
  assert.ok(linked.thumb, 'a linked song has a thumbnail');
  assert.equal(linked.thumb.getAttribute('src'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  assert.equal(linked.thumb.getAttribute('alt'), '', 'decorative: the title beside it names the song');
  assert.equal(linked.thumb.getAttribute('referrerpolicy'), 'no-referrer');
  const upload = items.find((i) => i.href === `/jobs/${MINE}`);
  assert.match(upload.text, /^take-5/);
  assert.equal(upload.thumb, null, 'an upload has no thumbnail');
});

// ── QA A-06 (track A, 2026-11-18): failed songs looked playable; broken thumbnails ──
// The DOWNLOAD_PRIVATE job was listed "https://www.yo…" in the same style as a ready
// song, with no status; a thumbnail that failed to load showed the browser's broken-image
// icon. The two-line title is a layout property: see the real-Chromium gate
// packages/web-browser-gate/test/library-rows.test.mjs.
async function renderRows(rows, poke) {
  songs = rows;
  return withDom(async (dom) => {
    dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
    const host = await dom.mount(React.createElement(HistoryPage));
    await dom.act(() => new Promise((r) => setTimeout(r, 0)));
    if (poke) await dom.act(async () => poke(host));
    return [...host.querySelectorAll('li a')].map((a) => ({
      href: a.getAttribute('href'),
      state: a.getAttribute('data-state'),
      title: a.querySelector('[data-testid="song-title"]')?.textContent ?? null,
      chip: a.querySelector('[data-testid="song-status"]')?.textContent ?? null,
      img: a.querySelector('img'),
      placeholder: a.querySelector('[data-testid="song-thumb-placeholder"]'),
    }));
  });
}

test('A-06: a failed song says "Didn’t finish" and no thumbnail; a processing one says so; a ready one has no chip', async () => {
  const now = Date.now();
  const FAILED = 'ffffffff-0000-4000-8000-000000000004';
  const BUSY = 'bbbbbbbb-0000-4000-8000-000000000005';
  const READY = 'cccccccc-0000-4000-8000-000000000006';
  const base = { original_filename: null, created_at: iso(now - DAY / 2), expires_at: iso(now + DAY / 2) };
  const rows = await renderRows([
    { ...base, id: FAILED, title: null, youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'failed' },
    { ...base, id: BUSY, title: 'Still cooking', youtube_url: 'https://www.youtube.com/watch?v=9bZkp7q19f0', status: 'separating' },
    { ...base, id: READY, title: 'Lucky Ticket', youtube_url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', status: 'done' },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r.href.slice(6), r]));
  assert.equal(by[FAILED].state, 'failed');
  assert.equal(by[FAILED].chip, 'Didn’t finish', 'a failed song does not say so');
  assert.equal(by[FAILED].img, null, 'a failed song still shows a video still (looks playable)');
  assert.ok(by[FAILED].placeholder, 'a failed song has no neutral stand-in for its picture');
  assert.equal(by[FAILED].title, 'YouTube song', 'a link with no title is listed as "YouTube song", not the raw URL or a video ID');
  assert.equal(by[BUSY].chip, 'Processing');
  assert.ok(by[BUSY].img, 'a processing link song keeps its thumbnail');
  assert.equal(by[READY].chip, null, 'a ready song carries no chip');
  assert.equal(by[READY].state, 'ready');
  assert.ok(by[READY].img);
});

test('A-06: a thumbnail that fails to load is replaced by a neutral placeholder, not the broken-image icon', async () => {
  const now = Date.now();
  const id = 'abababab-0000-4000-8000-000000000007';
  const row = { id, title: 'Lucky Ticket', original_filename: null, youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'done', created_at: iso(now - DAY / 2), expires_at: iso(now + DAY / 2) };
  const [before] = await renderRows([row]);
  assert.ok(before.img, 'harness: the thumbnail renders before the error');
  const [after] = await renderRows([row], (host) => {
    const img = host.querySelector('img[data-testid="song-thumb"]');
    img.dispatchEvent(new host.ownerDocument.defaultView.Event('error'));
  });
  assert.equal(after.img, null, 'the broken <img> is still on the page');
  assert.ok(after.placeholder, 'no placeholder took its place');
  assert.equal(after.placeholder.textContent, '', 'a ready song\'s placeholder is neutral (no failure mark)');
});

// ── QA A-14: signed out, "No songs yet" read as a lost library ──
test('A-14: signed out (GET /api/library 401) with nothing on this browser says "Sign in to see your library"', async () => {
  songs = [];
  libraryStatus = 401;
  try {
    const text = await withDom(async (dom) => {
      dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
      const host = await dom.mount(React.createElement(HistoryPage));
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      return { all: host.textContent, link: host.querySelector('[data-testid="history-sign-in"] a')?.getAttribute('href') };
    });
    assert.match(text.all, /Sign in to see your library\./);
    assert.doesNotMatch(text.all, /No songs yet/, 'a signed-out visitor is told they have no songs');
    assert.equal(text.link, '/login?return_to=/history');
  } finally {
    libraryStatus = 200;
  }
  // Signed in with an empty library still says "No songs yet" (the prompt is for signed-out only).
  const empty = await withDom(async (dom) => {
    dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
    const host = await dom.mount(React.createElement(HistoryPage));
    await dom.act(() => new Promise((r) => setTimeout(r, 0)));
    return host.textContent;
  });
  assert.match(empty, /No songs yet/);
});
