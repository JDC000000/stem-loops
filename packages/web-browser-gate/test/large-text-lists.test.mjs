// REAL-BROWSER GATE: the song library, Set lists and Download loops with large text, the part
// headings' level, and the song's name in the browser tab.
//
//   * Download loops: the part buttons stand three to a row at the normal text size, with the loop
//     counts showing (parts with different numbers of loops, the usual song), on a 344 px phone and
//     wider; at every size of text and screen no name or count leaves its button.
//   * Each part's heading is one level under the song's: h1 then h2 on a phone, h2 then h3 beside
//     the list on a wide screen.
//   * Song library: with text at 200 % a long "artist · key" line keeps its own lines apart, stays
//     inside the row, and "New" drops under the page title instead of leaving the screen.
//   * The tab: Next takes its <title> out and puts the next page's in a moment later. The name goes
//     into Next's own element whenever it lands, and no second <title> is ever made.
// It FAILS (never skips) when Chromium or a page is missing.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(dirname(fileURLToPath(import.meta.url)), '../../../apps/web'));
const JOB = '33333333-3333-4333-8333-333333333333';
const PARTS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];

async function bundle(contents) {
  const res = await esbuild.build({
    stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client';\n${contents}`, resolveDir: WEB, loader: 'js' },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  return { js: res.outputFiles.find((f) => f.path.endsWith('.js')).text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
}

let browser;
let loopsPage;
let libraryPage;
let titlePage;
before(async () => {
  loopsPage = await bundle(`
    import LoopsView from './src/app/loops/LoopsView.tsx';
    import './src/app/globals.css';
    import './src/styles/loops-page.css';
    createRoot(document.getElementById('root')).render(React.createElement(LoopsView, { initialJobId: '${JOB}', chordsShown: true }));`);
  libraryPage = await bundle(`
    import HistoryPage from './src/app/history/page.tsx';
    import './src/app/globals.css';
    createRoot(document.getElementById('root')).render(React.createElement(HistoryPage));`);
  titlePage = await bundle(`
    import { flushSync } from 'react-dom';
    import { usePageTitle } from './src/lib/use-page-title.ts';
    const root = createRoot(document.getElementById('root'));
    const Page = ({ name }) => { usePageTitle(name); return React.createElement('p', null, name ?? 'none'); };
    window.show = (key, name) => new Promise((done) => {
      root.render(key ? React.createElement(Page, { key, name }) : null);
      setTimeout(done, 30);
    });
    // The next page's title lands and this page leaves in one go.
    window.leaveFor = (title) => { document.querySelector('title').textContent = title; flushSync(() => root.render(null)); return document.title; };`);
  browser = await chromium.launch();
});
after(() => browser?.close());

async function open(built, width, height, api = {}, head = '') {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', domain: 'gate.test', path: '/' }]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}` +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname in api) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api[u.pathname]) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  return { ctx, page };
}

/** Text drawn `k` times as large, boxes left alone: what a larger text setting does. */
const enlarge = (k) => {
  const all = [...document.querySelectorAll('body *')];
  const sizes = all.map((e) => parseFloat(getComputedStyle(e).fontSize));
  all.forEach((e, i) => e.style.setProperty('font-size', `${sizes[i] * k}px`, 'important'));
};

const iso = (ms) => new Date(Date.now() + ms).toISOString();
const song = (over) => ({ id: JOB, title: 'Proud Mary', youtube_url: null, original_filename: null, status: 'done', created_at: iso(-3600e3), updated_at: iso(-3600e3), expires_at: iso(22 * 3600e3), ...over });
/** `counts`: how many loops each part has. */
const withLoops = (counts) => song({
  bpm: 120,
  musical_key: 'C major',
  loops: PARTS.flatMap((stem, p) => Array.from({ length: counts[p] }, (_, i) => ({
    id: `${stem}-${i}`, stem, section_label: 'verse', energy_class: 'mid', start_sec: i * 8, end_sec: i * 8 + 8, start_bar: i * 4, bar_count: 4,
    r2_key: `job/${stem}/4bar_verse_000${i}.wav`, filename: `${stem}-${i}.wav`, created_at: iso(0), cut_at: iso(0), signed_url: null,
  }))),
});
const COUNTS = { one: [8, 7, 6, 5, 4, 3], two: [12, 11, 10, 12, 11, 10], none: [2, 2, 2, 2, 2, 2] };

async function openLoops(width, counts, k = 1) {
  const job = withLoops(COUNTS[counts]);
  const { ctx, page } = await open(loopsPage, width, 844, {
    [`/api/jobs/${JOB}`]: job,
    [`/api/jobs/${JOB}/loops`]: { request: null },
    '/api/library': { songs: [song({})], truncated: false },
  });
  await page.waitForSelector('[data-testid="lp-chip"]');
  if (k !== 1) await page.evaluate(enlarge, k);
  await page.evaluate(() => document.fonts.ready);
  const m = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('[data-testid="lp-chip"]')];
    const tops = chips.map((c) => Math.round(c.getBoundingClientRect().top));
    return {
      rows: [...new Set(tops)].map((t) => tops.filter((x) => x === t).length),
      counts: document.querySelectorAll('.lp-chip-n').length,
      // The room left over in the fullest button.
      spare: Math.min(...chips.map((c) => {
        const name = c.querySelector('.lp-chip-name');
        const words = document.createRange();
        words.selectNodeContents(name);
        return name.getBoundingClientRect().width - words.getBoundingClientRect().width;
      })),
      out: chips.filter((c) => {
        const b = c.getBoundingClientRect();
        return [...c.children].some((e) => { const r = e.getBoundingClientRect(); return r.left < b.left || r.right > b.right; });
      }).map((c) => c.textContent),
      side: document.scrollingElement.scrollWidth - innerWidth,
      heads: [...document.querySelectorAll('h1, h2, h3, h4')].filter((h) => !h.classList.contains('lp-sr')).map((h) => `${h.tagName} ${h.textContent.trim()}`),
    };
  });
  await ctx.close();
  return m;
}

for (const width of [344, 360, 375, 390, 430])
  for (const counts of ['none', 'one', 'two'])
    test(`${width} px, loop counts: ${counts}: three part buttons to a row, every word inside its button`, async () => {
      const m = await openLoops(width, counts);
      assert.equal(m.counts, counts === 'none' ? 0 : 6, 'the counts are not shown as this case needs');
      assert.deepEqual(m.rows, [3, 3]);
      assert.deepEqual(m.out, []);
      assert.ok(m.spare >= 2.5, `only ${m.spare}px to spare: another phone's letters would not fit`);
      assert.ok(m.side <= 0, `the page scrolls sideways by ${m.side}px`);
    });

for (const [width, k] of [[320, 1], [320, 1.3], [320, 2], [390, 1.3], [390, 2], [1100, 1], [1100, 2]])
  test(`${width} px, text at ${k * 100} %: no part's name or count leaves its button`, async () => {
    const m = await openLoops(width, 'two', k);
    assert.deepEqual(m.out, []);
    if (width === 320 && k === 2) assert.ok(m.rows.every((n) => n < 3), `rows of ${m.rows}: the text was not enlarged`);
  });

test('320 px, no counts: three part buttons to a row', async () => {
  assert.deepEqual((await openLoops(320, 'none')).rows, [3, 3]);
});

for (const [width, songTag, partTag] of [[390, 'H1', 'H2'], [1100, 'H2', 'H3']])
  test(`${width} px: the parts are one heading level under the song`, async () => {
    const { heads } = await openLoops(width, 'one');
    const at = heads.indexOf(`${songTag} Proud Mary`);
    assert.ok(at >= 0, `no ${songTag} for the song: ${heads.join(' | ')}`);
    const parts = heads.slice(at + 1);
    assert.equal(parts.length, 6, heads.join(' | '));
    for (const h of parts) assert.ok(h.startsWith(`${partTag} `), heads.join(' | '));
  });

async function openLibrary(width, k) {
  const songs = [
    song({ id: 'aaaaaaaa-0000-4000-8000-0000000000a1', title: 'Creedence Clearwater Revival Band — Born Down', bpm: 128, musical_key: 'C# minor' }),
    song({ id: 'aaaaaaaa-0000-4000-8000-0000000000a2', title: 'Ann — Born Down', bpm: 128, musical_key: 'C# minor' }),
  ];
  const { ctx, page } = await open(libraryPage, width, 844, { '/api/library': { songs, entries: [], truncated: false } });
  await page.waitForSelector('[data-testid="song-meta"]');
  if (k !== 1) await page.evaluate(enlarge, k);
  await page.evaluate(() => document.fonts.ready);
  const m = await page.evaluate(() => {
    const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    // The tops of the lines of text in `e` (the text's own boxes, not its elements').
    const tops = (e) => {
      const seen = new Set();
      const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) if (r.width > 1) seen.add(Math.round(r.top));
      }
      return [...seen].sort((a, b) => a - b);
    };
    const metas = [...document.querySelectorAll('[data-testid="song-meta"]')].map((e) => {
      const lines = tops(e);
      const row = e.closest('a').getBoundingClientRect();
      const facts = e.lastElementChild;
      const fr = document.createRange();
      fr.selectNodeContents(facts);
      return {
        font: parseFloat(getComputedStyle(e).fontSize),
        step: Math.min(...lines.slice(1).map((t, i) => t - lines[i])),
        lines: lines.length,
        factLines: tops(facts).length,
        factsRight: Math.max(...[...fr.getClientRects()].map((r) => r.right)),
        rowRight: row.right,
      };
    });
    const h1 = document.querySelector('h1');
    const button = h1.parentElement.querySelector('a, button');
    return { metas, h1: box(h1), button: button && box(button), side: document.scrollingElement.scrollWidth - innerWidth };
  });
  await ctx.close();
  return m;
}

for (const width of [320, 390])
  test(`${width} px, text at 200 %: the artist and key line keeps its lines apart and inside the row`, async () => {
    const m = await openLibrary(width, 2);
    const wide = m.metas[0];
    assert.ok(wide.lines > 1, 'the long line was expected to wrap');
    for (const r of m.metas) {
      if (r.lines > 1) assert.ok(r.step >= r.font, `lines ${r.step}px apart for ${r.font}px text: they overlap`);
      assert.ok(r.factsRight <= r.rowRight + 0.5, `the key ends ${Math.round(r.factsRight - r.rowRight)}px past the row`);
    }
    assert.ok(m.side <= 0, `the page scrolls sideways by ${m.side}px`);
  });

test('normal text: the tempo and key are never split between two lines', async () => {
  for (const width of [320, 340, 360, 375, 390, 412, 430])
    for (const r of (await openLibrary(width, 1)).metas) assert.equal(r.factLines, 1, `${width} px`);
});

test('the header button stands beside the title, and under it once the title needs the room', async () => {
  const normal = await openLibrary(390, 1);
  assert.ok(normal.button.left >= normal.h1.left && normal.button.top < normal.h1.bottom, 'beside, at the normal size');
  const larger = await openLibrary(320, 1.3);
  assert.ok(larger.button.left >= larger.h1.right && larger.button.top < larger.h1.bottom, 'still beside at 130 %, the title on two lines');
  const large = await openLibrary(320, 2);
  assert.ok(large.button.top >= large.h1.bottom - 1, 'under it, with text at 200 % on the smallest phone');
  assert.ok(large.button.right <= 320 && large.h1.right <= 320, 'both on the screen');
  assert.ok(large.button.top - large.h1.bottom < 6, 'and close under it');
});

test('the tab follows the song when Next takes its <title> away and brings the next page’s later', async () => {
  const { ctx, page } = await open(titlePage, 390, 844, {}, '<title>Play along · stem-loops</title>');
  const state = () => page.evaluate(() => ({ tab: document.title, titles: document.querySelectorAll('title').length }));
  const swapOut = () => page.evaluate(() => document.querySelector('title')?.remove());
  const swapIn = (text) => page.evaluate((t) => {
    const e = document.createElement('title');
    e.textContent = t;
    document.head.appendChild(e);
  }, text);
  await page.evaluate(() => window.show('a', 'Proud Mary'));
  assert.deepEqual(await state(), { tab: 'Proud Mary · stem-loops', titles: 1 });

  // The name first, Next's title after it.
  await swapOut();
  await page.evaluate(() => window.show('b', 'Valerie'));
  assert.equal((await state()).titles, 0, 'the browser was made to add a <title> of its own');
  await swapIn('Set list · stem-loops');
  assert.deepEqual(await state(), { tab: 'Valerie · stem-loops', titles: 1 });

  // Next's title first, the name after it.
  await swapOut();
  await page.evaluate(() => window.show('c', null));
  await swapIn('Play along · stem-loops');
  await page.evaluate(() => window.show('c', 'Dreams'));
  assert.deepEqual(await state(), { tab: 'Dreams · stem-loops', titles: 1 });

  // Next writes into the element it has: the name comes back, and leaving gives Next's words back.
  await page.evaluate(() => { document.querySelector('title').firstChild.data = 'Song library · stem-loops'; });
  assert.equal((await state()).tab, 'Dreams · stem-loops');
  await page.evaluate(() => window.show(null));
  assert.deepEqual(await state(), { tab: 'Song library · stem-loops', titles: 1 });
  await page.evaluate(() => window.show('d', 'Africa'));
  assert.equal(await page.evaluate(() => window.leaveFor('Set lists · stem-loops')), 'Set lists · stem-loops');
  await ctx.close();
});

test('something else that keeps its own tab title never freezes the page', async () => {
  const { ctx, page } = await open(titlePage, 390, 844, {}, '<title>Play along · stem-loops</title>');
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    window.answers = 0;
    const keep = () => {
      const title = document.querySelector('title');
      // The cap is this test's own end, so that a page that would freeze fails here instead.
      if (title.textContent !== 'My band' && window.answers < 500) { window.answers += 1; title.textContent = 'My band'; }
    };
    new MutationObserver(keep).observe(document.head, { childList: true, subtree: true, characterData: true });
  });
  await page.evaluate(() => window.show('a', 'Proud Mary'));
  const { answers, tab } = await page.evaluate(() => ({ answers: window.answers, tab: document.title }));
  assert.ok(answers >= 1 && answers <= 25, `${answers} answers: the two kept waking each other`);
  assert.equal(tab, 'My band');
  await page.evaluate(() => window.show(null));
  assert.equal(await page.evaluate(() => document.title), 'My band');
  await ctx.close();
});
