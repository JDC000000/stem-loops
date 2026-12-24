// REAL-BROWSER GATE: design audit #8 and #9, the two pages that lost lines.
//
//  #8 The processing page (JobView's frame: ProcessingHeading + JobProgress). It has ONE status
//     line: "Getting your song ready · 61%" (D13), the words then the percentage on the same text
//     line, with the bar under it, and nothing else but the heading: no "Processing…", no stage name,
//     no seconds counter. Nothing runs off a 320/360/390 px screen.
//  #9 The home form's small print is ONE note under the button (the 5-minute rule, the account
//     rule and the rights line: three short sentences), at most three text lines at 320 px, and the
//     helper line under the input is gone. The form fits the screen sideways.
//  No stem picker (2026-12-24): link box, "Or choose a file", the button and its note follow each
//     other with even gaps and nothing between them, at 1440, 1024 and 390 px.
//
// Real components, real CSS (landing.css for the form, globals.css for the job page).
// FAILS (never skips) when Chromium or the bundle is missing.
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
const VIEWPORTS = [[320, 568], [360, 800], [390, 844]];

const bundle = async (entry, youtube) => {
  const res = await esbuild.build({
    stdin: { contents: entry, resolveDir: WEB, loader: 'js' },
    bundle: true, write: false, outdir: 'out', format: 'iife', jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_ALLOW_YOUTUBE_INPUT': JSON.stringify(youtube ?? 'true'), 'process.env': '{}' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  return { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
};

const HOME_ENTRY = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { ToolForm } from './src/components/landing/ToolForm.tsx';
    import './src/app/globals.css';
    import './src/styles/landing.css';
    createRoot(document.getElementById('root')).render(React.createElement(ToolForm));`;

let browser;
let job;
let home;
let homePaused;
test('Chromium launches and the real components bundle', async () => {
  job = await bundle(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { ProcessingHeading } from './src/components/ProcessingHeading.tsx';
    import { JobProgress } from './src/components/JobProgress.tsx';
    import './src/app/globals.css';
    createRoot(document.getElementById('root')).render(React.createElement(React.Fragment, null,
      React.createElement(ProcessingHeading, { job: window.__job }),
      React.createElement(JobProgress, { job: window.__job })));`);
  home = await bundle(HOME_ENTRY, 'true');
  homePaused = await bundle(HOME_ENTRY, 'false');
  browser = await chromium.launch();
  assert.ok(browser.isConnected());
});

const serve = async (page, b, bodyHtml, data = '') => {
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<link rel="stylesheet" href="/out.css"></head><body>${bodyHtml}${data}<script src="/out.js"></script></body></html>` });
    }
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: b.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: b.css });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
};

const JOB = (status, pct) => ({
  id: 'j', status, title: 'Lucky Ticket', original_filename: null, youtube_url: null,
  events: [{ stage: status, phase: 'started', pct, created_at: new Date(Date.now() - 39_000).toISOString() }],
});

for (const [w, h] of VIEWPORTS) {
  test(`#8 processing page @ ${w}x${h}: one status line, the bar and the percentage, nothing else`, async () => {
    assert.ok(browser && job, 'setup did not run');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    try {
      await serve(page, job,
        '<main style="max-width:960px;margin:0 auto;padding:48px var(--sl-gutter,16px) 96px;font-family:var(--font-sans);display:flex;flex-direction:column;align-items:center;gap:28px"><div id="root" style="display:contents"></div></main>',
        `<script>window.__job=${JSON.stringify(JOB('separating', 61))};</script>`);
      await page.waitForSelector('[role="progressbar"]', { timeout: 30000 });
      await page.waitForTimeout(1500); // a ticking counter would have changed the text by now
      const m = await page.evaluate(() => {
        const main = document.querySelector('main');
        const bar = document.querySelector('[role="progressbar"]');
        const row = bar.previousElementSibling;
        const [say, , pct] = [...row.children];
        const rect = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, h: r.height }; };
        return {
          rowTag: row.tagName, rowKids: row.children.length,
          text: main.innerText.split('\n').map((s) => s.trim()).filter(Boolean),
          say: rect(say), pct: rect(pct), bar: rect(bar), row: rect(row),
          lineHeight: parseFloat(getComputedStyle(row).lineHeight) || parseFloat(getComputedStyle(row).fontSize) * 1.5,
          docOver: document.scrollingElement.scrollWidth - innerWidth, vw: innerWidth,
          fill: bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width,
        };
      });
      assert.deepEqual(m.text, ['Lucky Ticket', 'Getting your song ready · 61%'], 'the page shows more than the heading and ONE status line with its percentage');
      assert.equal(m.rowTag, 'P', 'the status line is not the one <p>');
      assert.equal(m.rowKids, 3, 'the status line is the words, the dot and the figure');
      assert.ok(m.row.h <= m.lineHeight * 1.2, `the status row is ${m.row.h}px tall: it wrapped to two lines (line height ${m.lineHeight})`);
      assert.ok(Math.abs(m.say.t - m.pct.t) < 3, 'the percentage is not on the same line as the status');
      assert.ok(m.pct.l > m.say.r, 'the percentage should be to the right of the status');
      assert.ok(m.bar.t >= m.row.b - 1, 'the bar sits under the status line');
      assert.ok(m.bar.l >= -0.5 && m.bar.r <= m.vw + 0.5, `the bar runs off the ${m.vw}px screen`);
      assert.ok(m.bar.h >= 8, 'the bar is not drawn');
      assert.ok(Math.abs(m.fill - 0.61) < 0.02, `the fill is ${m.fill}, not the 61% shown`);
      assert.equal(m.docOver, 0, 'the page scrolls sideways');
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
}

for (const [w, h] of [[1440, 900], [1024, 768], [390, 844]]) {
  test(`no stem picker @ ${w}x${h}: link box, "Or choose a file", button, note, evenly spaced, no hole`, async () => {
    assert.ok(browser && home, 'setup did not run');
    const phone = w < 760;
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: phone, hasTouch: phone });
    const page = await ctx.newPage();
    try {
      await serve(page, home, '<main style="max-width:560px;margin:0 auto;padding:24px 16px"><div id="root"></div></main>');
      await page.waitForSelector('form#tool', { timeout: 30000 });
      await page.evaluate(() => document.fonts.ready);
      const m = await page.evaluate(() => {
        const form = document.querySelector('form#tool');
        const box = (s) => { const r = form.querySelector(s).getBoundingClientRect(); return { t: r.top, b: r.bottom }; };
        // What is drawn in the form, top to bottom (screen-reader-only lines take no room).
        const drawn = [...form.children].filter((e) => e.getClientRects().length && !e.classList.contains('sr-only')).map((e) => e.id || e.className);
        return { drawn, choices: form.querySelectorAll('input[type="checkbox"], input[type="radio"], select, fieldset').length,
          source: box('#source-wrap'), file: box('#file-btn'), cta: box('#cta'), note: box('.cta-note') };
      });
      assert.equal(m.choices, 0, 'the form offers a choice');
      assert.deepEqual(m.drawn, ['field', 'file-btn', 'cta', 'hint cta-note']);
      const gaps = [m.file.t - m.source.b, m.cta.t - m.file.b, m.note.t - m.cta.b];
      assert.ok(m.file.b - m.file.t >= 44, 'the file button is under 44px tall');
      for (const g of gaps) assert.ok(Math.abs(g - 8) <= 0.5, `uneven gaps: ${gaps.join(', ')}`);
    } finally {
      await ctx.close();
    }
  });
}

for (const [w, h] of VIEWPORTS) {
  test(`#9 home form @ ${w}x${h}: one note under the button, no helper under the input, fits the screen`, async () => {
    assert.ok(browser && home, 'setup did not run');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    try {
      await serve(page, home, '<main style="max-width:560px;margin:0 auto;padding:24px 16px"><div id="root"></div></main>');
      await page.waitForSelector('form#tool', { timeout: 30000 });
      const m = await page.evaluate(() => {
        const form = document.querySelector('form#tool');
        const note = form.querySelector('.cta-note');
        const cta = form.querySelector('button[type="submit"], .cta, #cta');
        const lh = parseFloat(getComputedStyle(note).lineHeight) || parseFloat(getComputedStyle(note).fontSize) * 1.5;
        const nr = note.getBoundingClientRect();
        const hints = [...form.querySelectorAll('.hint')].filter((e) => !e.hidden && e.getClientRects().length && e.textContent.trim());
        return {
          noteText: note.textContent.replace(/\s+/g, ' ').trim(),
          noteLines: Math.round(nr.height / lh),
          noteL: nr.left, noteR: nr.right,
          noteBelowCta: cta ? nr.top >= cta.getBoundingClientRect().bottom - 1 : null,
          hintTexts: hints.map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
          helper: !!form.querySelector('#source-help'),
          docOver: document.scrollingElement.scrollWidth - innerWidth, vw: innerWidth,
        };
      });
      assert.equal(m.noteText, 'Free account to play your own songs. Long songs: we use the first 5 minutes. Use audio you have the rights to.');
      assert.ok(m.noteLines <= 3, `the note is ${m.noteLines} lines at ${w}px`);
      assert.ok(m.noteL >= -0.5 && m.noteR <= m.vw + 0.5, 'the note runs off the screen');
      assert.equal(m.noteBelowCta, true, 'the note is not under the button');
      assert.equal(m.helper, false, 'the helper line under the input is back');
      assert.deepEqual(m.hintTexts, [m.noteText], `visible small print on the form: ${JSON.stringify(m.hintTexts)}`);
      assert.equal(m.docOver, 0, 'the form scrolls sideways');
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
}

test('#9 home form with YouTube links paused: the pause notice is the one extra line, and the note is unchanged', async () => {
  assert.ok(browser && homePaused, 'setup did not run');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  try {
    await serve(page, homePaused, '<main style="max-width:560px;margin:0 auto;padding:24px 16px"><div id="root"></div></main>');
    await page.waitForSelector('form#tool', { timeout: 30000 });
    const hints = await page.evaluate(() => [...document.querySelectorAll('form#tool .hint')].filter((e) => !e.hidden && e.getClientRects().length && e.textContent.trim()).map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    assert.deepEqual(hints, ['YouTube links are paused right now. Upload an audio or video file.', 'Free account to play your own songs. Long songs: we use the first 5 minutes. Use audio you have the rights to.']);
  } finally {
    await ctx.close();
  }
});

test('teardown', async () => {
  if (browser) await browser.close();
});
