// REAL-BROWSER GATE: the library and /loops headers are short (design audit 2026-11-30, #1 #11 #15).
//
// Before: on /history at 390 wide the 57-word retention paragraph ran to eight lines, and the
// tools (a visible "Search your songs" label, the box, three sort pills) took ~120 px more, so
// the first song started far down the screen. /loops had ~200 words of intro before "Pick a song".
// This renders the REAL /history page and the REAL signed-in /loops view (LoopsView) with the
// real CSS in real Chromium, the APIs answered here, at 390x844 and 360x800, and checks:
//   * /history: the retention note is the one-line sentence, at most two lines tall; the search
//     box has no visible <label> but the accessible name "Search your songs"; the sort pills are
//     exactly Recent and A–Z; the first song row starts within FIRST_ROW_MAX px of the heading;
//   * /loops: the intro (lede + note) is at most LOOPS_INTRO_MAX_WORDS words, still says
//     "Download what you want to keep", and "Pick a song" starts within PICK_MAX px of the heading;
//   * neither page scrolls sideways.
// It FAILS (never skips) when Chromium or a page is missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));

// Measured on this change (top of the first row / "Pick a song" minus top of the h1):
// /history: 418 px (390 wide) and 438 px (360) before -> 273 px after;
// /loops:   246 px (390) and 288 px (360) before -> 204 px after; intro 80 -> 45 words.
// The bars sit between, so either long version fails.
const FIRST_ROW_MAX = 330;
const PICK_MAX = 225;
const LOOPS_INTRO_MAX_WORDS = 46;

async function bundle(contents) {
  const res = await esbuild.build({
    stdin: { contents, resolveDir: WEB, loader: 'js' },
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
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  return { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
}

function songs() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  return [1, 2, 3].map((i) => ({
    id: `aaaaaaaa-0000-4000-8000-00000000000${i}`,
    title: `Song ${i}`,
    youtube_url: null,
    original_filename: null,
    status: 'done',
    created_at: iso(now - i * 60e3),
    expires_at: iso(now + 22 * 3600e3),
  }));
}

async function open(browser, built, w, h, api) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
  // A session cookie, so a page that reads the library only when one may exist (QA-04) still reads it.
  await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', domain: 'gate.test', path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === '/api/library') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  return { ctx, page, errors };
}

let browser;
let history;
let loops;
test('Chromium launches and the real /history and /loops views bundle', async () => {
  history = await bundle(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import HistoryPage from './src/app/history/page.tsx';
    import './src/app/globals.css';
    createRoot(document.getElementById('root')).render(React.createElement(HistoryPage));`);
  loops = await bundle(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import LoopsView from './src/app/loops/LoopsView.tsx';
    import './src/app/globals.css';
    import './src/styles/loops-page.css';
    createRoot(document.getElementById('root')).render(React.createElement(LoopsView, { initialJobId: null, chordsShown: true }));`);
  browser = await chromium.launch();
  assert.ok(browser.isConnected());
});

for (const [w, h] of [[390, 844], [360, 800]]) {
  test(`#1 #11 /history @ ${w}x${h}: one-line note, no visible search label, Recent and A–Z, songs start high`, async () => {
    assert.ok(browser && history, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, history, w, h, { songs: songs(), entries: [], truncated: false });
    try {
      await page.waitForSelector('li a[href^="/jobs/"]', { timeout: 30000 });
      const box = page.getByRole('searchbox', { name: 'Search your songs', exact: true });
      assert.equal(await box.count(), 1, 'no search box named "Search your songs"');
      const m = await page.evaluate(() => {
        const note = document.querySelector('[data-testid="history-retention-note"]');
        const cs = getComputedStyle(note);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const top = document.querySelector('h1').getBoundingClientRect().top;
        const tools = document.querySelector('[data-testid="library-tools"]');
        return {
          note: note.textContent,
          noteLines: Math.round(note.getBoundingClientRect().height / lh),
          labels: tools.querySelectorAll('label').length,
          visibleText: tools.innerText.trim(),
          placeholder: document.querySelector('[data-testid="library-search"]').placeholder,
          sorts: [...document.querySelectorAll('[data-testid="library-sort"] button')].map((b) => b.textContent),
          firstRow: document.querySelector('li').getBoundingClientRect().top - top,
          docOver: document.scrollingElement.scrollWidth - innerWidth,
        };
      });
      const tag = `${w}x${h}`;
      const f = [];
      if (m.note !== 'On Free, audio is deleted after 24 hours. You can re-make any song.') f.push(`${tag}: note reads "${m.note}"`);
      if (m.noteLines > 2) f.push(`${tag}: the note runs to ${m.noteLines} lines, want at most 2`);
      if (m.labels !== 0) f.push(`${tag}: ${m.labels} visible <label> in the tools`);
      if (m.visibleText !== 'Recent\nA–Z' && m.visibleText !== 'RecentA–Z' && m.visibleText !== 'Recent A–Z') f.push(`${tag}: the tools show "${m.visibleText}" (want only the two pills)`);
      if (m.placeholder !== 'Search your songs') f.push(`${tag}: placeholder is "${m.placeholder}"`);
      if (JSON.stringify(m.sorts) !== JSON.stringify(['Recent', 'A–Z'])) f.push(`${tag}: sorts are ${JSON.stringify(m.sorts)}`);
      if (m.firstRow > FIRST_ROW_MAX) f.push(`${tag}: the first song starts ${m.firstRow.toFixed(0)}px below the heading, want <= ${FIRST_ROW_MAX}`);
      if (m.docOver > 0) f.push(`${tag}: the page scrolls sideways by ${m.docOver}px`);
      console.log(`# ${tag} /history first row at +${m.firstRow.toFixed(0)}px, note ${m.noteLines} line(s)`);
      assert.deepEqual(errors, [], 'the page threw');
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });

  test(`#15 /loops @ ${w}x${h}: a ~40-word intro that keeps "Download what you want to keep"`, async () => {
    assert.ok(browser && loops, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, loops, w, h, { songs: [], entries: [], truncated: false });
    try {
      await page.waitForSelector('#lp-songs-h', { timeout: 30000 });
      const m = await page.evaluate(() => {
        const top = document.querySelector('h1').getBoundingClientRect().top;
        const intro = [...document.querySelectorAll('.lp-head p')].map((p) => p.innerText).join(' ');
        return {
          intro,
          words: intro.split(/\s+/).filter(Boolean).length,
          pick: document.querySelector('#lp-songs-h').getBoundingClientRect().top - top,
          docOver: document.scrollingElement.scrollWidth - innerWidth,
        };
      });
      const tag = `${w}x${h}`;
      const f = [];
      if (!/Download what you want to keep\./.test(m.intro)) f.push(`${tag}: the intro lost "Download what you want to keep." (${m.intro})`);
      if (m.words > LOOPS_INTRO_MAX_WORDS) f.push(`${tag}: the intro is ${m.words} words, want <= ${LOOPS_INTRO_MAX_WORDS}`);
      if (m.pick > PICK_MAX) f.push(`${tag}: "Pick a song" starts ${m.pick.toFixed(0)}px below the heading, want <= ${PICK_MAX}`);
      if (m.docOver > 0) f.push(`${tag}: the page scrolls sideways by ${m.docOver}px`);
      console.log(`# ${tag} /loops "Pick a song" at +${m.pick.toFixed(0)}px, intro ${m.words} words`);
      assert.deepEqual(errors, [], 'the page threw');
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  if (browser) await browser.close();
});
