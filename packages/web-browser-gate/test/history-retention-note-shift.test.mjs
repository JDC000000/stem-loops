// REAL-BROWSER GATE: no Free retention note flash, and no layout jump, for a paid viewer of
// /history (PR-20, 28C; Fable R1 finding 4 on #925).
//
// The page reads GET /api/library and GET /api/entitlements in parallel. Before this gate a
// paid viewer saw the signed-out note, then the Free note ("On Free, audio is deleted after
// 24 hours..."), then nothing; when the plan answered after the library, the painted rows
// jumped up by the note's height. Now the note is hidden until the page knows both that the
// viewer is signed in and which plan they are on.
//
// This renders the REAL page (src/app/history/page.tsx) with the real CSS in real Chromium and
// answers the two reads in a chosen order. A sampler in the page records, on every animation
// frame and on every DOM change, the first library row's top and the retention note's text.
// At 320x568 and 390x844 it checks, as exact sets:
//   * pro, studio (either order): the note is never in the DOM, and the first row has one top
//     from the frame it first appears in;
//   * free with the plan answering first: notes seen = { Free note }, one row top;
//   * free / entitlements 503 with the plan answering LAST: notes seen = { Free note } and the
//     first row never moves (UI audit 12-23: the note is a footnote under the song list, so
//     inserting it late moves nothing above it; it used to push the rows down once);
//   * no session cookie, one song on this browser: notes seen = { Free note };
//   * no session cookie, empty library: no note.
// It FAILS (never skips) when Chromium or the page is missing.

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
const FREE_NOTE = 'On Free, audio is deleted after 7 days. Download what you want to keep.';

function library() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const row = (n, title) => ({
    id: `aaaaaaaa-0000-4000-8000-0000000000b${n}`, title, original_filename: null,
    youtube_url: 'https://youtu.be/aaaaaaaaaaa', video_id: null, bpm: 120, musical_key: 'G major', status: 'done',
    created_at: iso(now - n * 60e3), expires_at: iso(now + 20 * 3600e3), is_demo: false,
  });
  return { songs: [row(1, 'First song'), row(2, 'Second song'), row(3, 'Third song')], entries: [], truncated: false };
}

// Runs in the page before any script: samples the first row's top and the note text.
const SAMPLER = `(() => {
  const seen = { tops: [], notes: [] };
  window.__shift = seen;
  const sample = () => {
    const note = document.querySelector('[data-testid="history-retention-note"]');
    if (note && !seen.notes.includes(note.textContent)) seen.notes.push(note.textContent);
    const li = document.querySelector('main ul > li');
    if (li) {
      const top = Math.round(li.getBoundingClientRect().top * 10) / 10;
      if (seen.tops[seen.tops.length - 1] !== top) seen.tops.push(top);
    }
  };
  const frame = () => { sample(); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  new MutationObserver(sample).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
})();`;

let browser;
let built;
test('Chromium launches and the real /history page bundles', async () => {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import HistoryPage from './src/app/history/page.tsx';
        import './src/app/globals.css';
        createRoot(document.getElementById('root')).render(React.createElement(HistoryPage));`,
      resolveDir: WEB,
      loader: 'js',
    },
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
  built = { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
});

const frames = (page, n = 3) => page.evaluate((k) => new Promise((r) => {
  const step = (i) => (i ? requestAnimationFrame(() => step(i - 1)) : r());
  step(k);
}), n);

/**
 * Loads /history with `ent` = [status, body] for GET /api/entitlements, answering the reads in
 * `order` ('plan-last': library, rows painted, then the plan; 'plan-first': the reverse).
 */
async function load([w, h], { ent, order, cookie = true, song = false }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
  if (cookie) await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', url: 'http://gate.test/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(SAMPLER);
  // Signed out, this browser has one song: the note is for a library with songs in it.
  if (song) await page.addInitScript(() => localStorage.setItem('stem-loops-history', JSON.stringify([{ id: 'cccccccc-0000-4000-8000-000000000001', at: Date.now() }])));
  const gates = {};
  const held = (name) => new Promise((r) => { gates[name] = r; });
  const waits = { lib: held('lib'), ent: held('ent') };
  const asked = [];
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === '/api/library') {
      asked.push(`${route.request().method()} /api/library`);
      await waits.lib;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(library()) });
    }
    if (u.pathname === '/api/entitlements') {
      asked.push(`${route.request().method()} /api/entitlements`);
      await waits.ent;
      return route.fulfill({ status: ent[0], contentType: 'application/json', body: JSON.stringify(ent[1]) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  try {
    await page.goto('http://gate.test/');
    await page.waitForSelector('h1', { timeout: 30000 });
    await frames(page);
    if (!cookie) {
      gates.lib(); gates.ent();
      await page.waitForSelector(song ? '[data-testid="history-retention-note"]' : '[data-testid="history-sign-in"]', { timeout: 10000 });
      await frames(page, 5);
    } else {
      // Both reads are asked before either is answered.
      for (let i = 0; i < 100 && asked.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      const [first, second] = order === 'plan-last' ? ['lib', 'ent'] : ['ent', 'lib'];
      gates[first]();
      if (first === 'lib') await page.waitForSelector('main ul > li', { timeout: 10000 });
      else await new Promise((r) => setTimeout(r, 300));
      await frames(page, 5);
      gates[second]();
      await page.waitForSelector('main ul > li', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 300));
      await frames(page, 5);
    }
    const seen = await page.evaluate(() => window.__shift);
    return { ...seen, asked: asked.sort(), errors };
  } finally {
    await ctx.close();
  }
}

const VIEWPORTS = [[320, 568], [390, 844]];
const measured = [];
for (const vp of VIEWPORTS) {
  const tag = `${vp[0]}x${vp[1]}`;
  for (const [plan, ent] of [['pro', [200, { plan_code: 'pro' }]], ['studio', [200, { plan_code: 'studio' }]]]) {
    for (const order of ['plan-last', 'plan-first']) {
      test(`${tag} ${plan}, ${order}: no retention note ever, first row never moves`, async () => {
        assert.ok(browser && built, 'setup test did not run or failed');
        const m = await load(vp, { ent, order });
        measured.push({ tag, plan, order, tops: m.tops, notes: m.notes });
        assert.deepEqual(m.errors, [], 'the page threw');
        assert.deepEqual(m.asked, ['GET /api/entitlements', 'GET /api/library']);
        assert.deepEqual(m.notes, [], `${tag} ${plan}: a retention note was in the DOM`);
        assert.equal(m.tops.length, 1, `${tag} ${plan}: the first row moved: ${JSON.stringify(m.tops)}`);
      });
    }
  }
  test(`${tag} free, plan-first: the Free note only, first row never moves`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const m = await load(vp, { ent: [200, { plan_code: 'free' }], order: 'plan-first' });
    measured.push({ tag, plan: 'free', order: 'plan-first', tops: m.tops, notes: m.notes });
    assert.deepEqual(m.errors, [], 'the page threw');
    assert.deepEqual(m.notes, [FREE_NOTE]);
    assert.equal(m.tops.length, 1, `${tag} free: the first row moved: ${JSON.stringify(m.tops)}`);
  });
  for (const [plan, ent] of [['free', [200, { plan_code: 'free' }]], ['entitlements 503', [503, { error: 'Entitlements unavailable.' }]]]) {
    test(`${tag} ${plan}, plan-last: the Free note only, inserted under the list (rows never move)`, async () => {
      assert.ok(browser && built, 'setup test did not run or failed');
      const m = await load(vp, { ent, order: 'plan-last' });
      measured.push({ tag, plan, order: 'plan-last', tops: m.tops, notes: m.notes });
      assert.deepEqual(m.errors, [], 'the page threw');
      assert.deepEqual(m.notes, [FREE_NOTE]);
      assert.equal(m.tops.length, 1, `${tag} ${plan}: the first row moved when the note came in: ${JSON.stringify(m.tops)}`);
    });
  }
  test(`${tag} no session cookie, one song on this browser: the Free note only, no request`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const m = await load(vp, { ent: [200, { plan_code: 'pro' }], cookie: false, song: true });
    assert.deepEqual(m.errors, [], 'the page threw');
    assert.deepEqual(m.asked, []);
    assert.deepEqual(m.notes, [FREE_NOTE]);
  });
  test(`${tag} no session cookie, empty library: no retention note, no request`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const m = await load(vp, { ent: [200, { plan_code: 'pro' }], cookie: false });
    assert.deepEqual(m.errors, [], 'the page threw');
    assert.deepEqual(m.asked, []);
    assert.deepEqual(m.notes, []);
  });
}

test('measurements (first row top, px, in order seen)', async () => {
  for (const r of measured) console.log(`SHIFT ${r.tag} ${r.plan} ${r.order} tops=${JSON.stringify(r.tops)} notes=${JSON.stringify(r.notes)}`);
  await browser?.close();
});
