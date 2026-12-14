// REAL-BROWSER GATE: design audit #4 and #5 (2026-11-30) on the phone player.
//
// WHAT IT CHECKS, in real Chromium with the real PlayerView and the real CSS, on
// the light-audio path (a phone) at a first visit (empty localStorage):
//   * no notice bar: the old one-time "Phones get lighter audio" hint is gone;
//   * the "my part" pills row is displayed and every pill is fully on screen at
//     320x568 and 360x560 (heights 500-599, where a notice bar hid the row) and
//     at 375x667 and 390x844;
//   * the page does not scroll (the S1 rule);
//   * the notice slot still works for a real problem: a missing stem shows the
//     notice bar (and, below 600px tall, the pills step aside as before);
//   * Song info (design D14): two short paragraphs (the detected-facts caveat
//     with the short phone clause, then the trim note), no title or BPM/key, no
//     plan sentence, no "mono" or "kHz", each paragraph at most two rendered
//     rows at 320 px (two lines, not just two paragraphs), and the sheet's
//     text and Rename parts button on screen at 320x568.
//
// It FAILS (does not skip) when Chromium or the page is missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SHORT = [[320, 568], [360, 560]];
const TALL = [[375, 667], [390, 844]];
const TRIM = 'Using the first 5:00 of a 6:12 song.';
const SECTIONS = Array.from({ length: 6 }, (_, i) => ({ startSec: i * 35, endSec: (i + 1) * 35, label: 'x' }));

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import './src/app/globals.css';
        const noop = () => {};
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'light-gate', phase: { kind: 'ready' }, snapshot: window.__snap, sections: window.__sections,
          lightAudio: true, songInfo: window.__songInfo,
          bpm: 102, musicalKey: 'A major', title: 'Lucky Ticket', artist: 'The Royal Sundowners',
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'light-gate-entry.js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-sentry',
        setup(b) {
          b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 'sentry-stub', namespace: 'gate-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
        },
      },
    ],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  const css = res.outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: css?.text ?? '' };
}

async function open(browser, built, [width, height], { degraded = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const snap = {
    status: 'ready', positionSec: 10, durationSec: 210,
    stems: STEMS.map((name) => ({ name, availability: degraded?.missing?.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded, error: null,
  };
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div>' +
          `<script>window.__snap=${JSON.stringify(snap)};window.__sections=${JSON.stringify(SECTIONS)};window.__songInfo=${JSON.stringify([TRIM])};</script>` +
          '<script src="/out.js"></script></body></html>',
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CHORDS) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="phone-chords"]', { timeout: 30000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return { ctx, page, errors };
}

const measure = () => {
  const pl = document.querySelector('[data-testid="part-pills"]');
  const shown = !!pl && getComputedStyle(pl).display !== 'none';
  const pills = shown
    ? [...pl.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent, onScreen: r.width > 0 && r.height > 0 && r.top >= -0.5 && r.bottom <= innerHeight + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5 };
      })
    : [];
  const p = document.querySelector('[data-testid="player"]');
  return {
    notice: document.querySelector('[data-testid="player-notice"]')?.textContent ?? null,
    lightHint: !!document.querySelector('[data-testid="player-light-audio"]'),
    shown,
    pills,
    pageScroll: document.scrollingElement.scrollHeight - innerHeight,
    playerScroll: p.scrollHeight - p.clientHeight,
  };
};

let browser;
let built;
test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

for (const vp of [...SHORT, ...TALL]) {
  test(`light audio @ ${vp[0]}x${vp[1]}, first visit: no notice bar, every part pill on screen, no page scroll`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp);
    try {
      const m = await page.evaluate(measure);
      const f = [];
      if (m.notice !== null || m.lightHint) f.push(`a notice bar shows: ${JSON.stringify(m.notice)}`);
      if (!m.shown) f.push('the pills row is hidden');
      if (m.pills.length < STEMS.length) f.push(`${m.pills.length} pills, want ${STEMS.length}`);
      for (const x of m.pills) if (!x.onScreen) f.push(`pill "${x.text}" is off screen`);
      if (m.pageScroll > 0 || m.playerScroll > 0) f.push(`the screen scrolls (page ${m.pageScroll}px, player ${m.playerScroll}px)`);
      assert.deepEqual(errors, []);
      if (f.length) assert.fail(`GATE-FAIL @ ${vp.join('x')}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

test('light audio @ 320x568 with a missing stem: the notice slot still shows the real problem; no page scroll', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [320, 568], { degraded: { missing: ['other'] } });
  try {
    const m = await page.evaluate(measure);
    assert.match(m.notice ?? '', /Other is not available/);
    assert.equal(m.lightHint, false);
    assert.equal(m.shown, false, 'below 600px tall a real notice still makes the pills step aside (unchanged rule)');
    assert.ok(m.pageScroll <= 0 && m.playerScroll <= 0, `scrolls: ${m.pageScroll}/${m.playerScroll}`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('Song info @ 320x568 (D14 + 27C PR-2 R6): the full song title, then two paragraphs of at most two rows each, the short phone clause, then the trim note; no BPM/key or plan sentence; all on screen', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [320, 568]);
  try {
    await page.click('[data-testid="player-more"]');
    await page.click('#player-menu button:has-text("Song info")');
    await page.waitForSelector('[data-testid="info-sheet"] p');
    const s = await page.evaluate(() => {
      const sheet = document.querySelector('[data-testid="info-sheet"]');
      return {
        paras: [...sheet.querySelectorAll('p')].map((p) => {
          const r = p.getBoundingClientRect();
          const lh = parseFloat(getComputedStyle(p).lineHeight) || parseFloat(getComputedStyle(p).fontSize) * 1.2;
          return { text: p.textContent, rows: Math.round(r.height / lh), onScreen: r.top >= -0.5 && r.bottom <= innerHeight + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5 };
        }),
        rename: (() => {
          const b = sheet.querySelector('[data-testid="info-rename-parts"]');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { onScreen: r.top >= -0.5 && r.bottom <= innerHeight + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5 };
        })(),
        text: sheet.textContent,
      };
    });
    // 27C PR-2 R6 (Jon 12-13): the one-line header cuts long titles, so Song info leads with the
    // full title (reachable on touch); D14's two short lines follow, unchanged.
    assert.deepEqual(s.paras.map((p) => p.text), [
      'Lucky Ticket',
      'Tempo and key are detected automatically and can be off. Lower audio quality here.',
      TRIM,
    ]);
    for (const p of s.paras) assert.ok(p.onScreen, `off screen: ${p.text}`);
    for (const p of s.paras.slice(1)) assert.ok(p.rows >= 1 && p.rows <= 2, `${p.rows} rendered rows at 320 px (D14: at most two): ${p.text}`);
    assert.equal(s.paras[0].rows, 1, 'a short title is one row');
    assert.ok(s.rename && s.rename.onScreen, 'Rename parts button missing or off screen');
    assert.doesNotMatch(s.text, /102 BPM|A major|mono|kHz|24 hours|deleted/);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('teardown', async () => {
  if (browser) await browser.close();
});
