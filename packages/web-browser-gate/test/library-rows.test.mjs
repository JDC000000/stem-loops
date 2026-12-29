// REAL-BROWSER GATE: the library rows on a phone (QA A-06).
//
// QA track A (2026-11-18), /history at 390x844 signed in:
//   * "The Royal Sun…": the title got 105 px, because "deleted in 22 hours" took
//     the rest of a one-line row, and was cut to ~13 characters;
//   * the DOWNLOAD_PRIVATE job looked exactly like a ready song;
//   * a thumbnail that failed to load showed the browser's broken-image icon.
// This renders the REAL /history page (src/app/history/page.tsx) with the real
// CSS in real Chromium, its GET /api/library answered here, and the i.ytimg.com
// thumbnails answered 404 (so every image breaks). At 390x844 and 360x800 it
// checks that:
//   * a long title gets most of the row's width and up to two lines (it is
//     never cut to one line while a second would fit);
//   * a failed song shows a visible "Didn’t finish" (plain words on their own line) and no video
//     still; a processing song a "Processing" chip (UI audit 12-23: a quiet 18 px
//     filled chip whose 11 px+ text fits it); a ready song no chip;
//   * no <img> is left on the page in a broken state, and each broken one is
//     replaced by a placeholder of the same size;
//   * the page does not scroll sideways, and every row is a >= 44 px target (the
//     audit's rows are 60 px).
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
const LONG_TITLE = 'The Royal Sundowners — Lucky Ticket (Official Audio, Remastered 2026 Extended Version)';
// The row shows the song first and the artist on the line below (lib/song-title.ts).
const LONG_SONG = 'Lucky Ticket (Official Audio, Remastered 2026 Extended Version)';
const LONG_ARTIST = 'The Royal Sundowners';
// An artist and key too long for one line on a phone: both are shown whole, on two lines.
const WIDE_ARTIST = 'Creedence Clearwater Revival Band';

function rows() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const base = { original_filename: null, created_at: iso(now - 3600e3), expires_at: iso(now + 22 * 3600e3) };
  return [
    { ...base, id: 'aaaaaaaa-0000-4000-8000-0000000000a1', title: LONG_TITLE, youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'done', created_at: iso(now - 60e3) },
    { ...base, id: 'aaaaaaaa-0000-4000-8000-0000000000a2', title: null, youtube_url: 'https://www.youtube.com/watch?v=9bZkp7q19f0', status: 'failed', created_at: iso(now - 120e3) },
    { ...base, id: 'aaaaaaaa-0000-4000-8000-0000000000a3', title: 'Still cooking', youtube_url: 'https://youtu.be/kJQP7kiw5Fk', status: 'separating', created_at: iso(now - 180e3) },
    { ...base, id: 'aaaaaaaa-0000-4000-8000-0000000000a4', title: null, original_filename: 'take-5.mp3', youtube_url: null, status: 'done', created_at: iso(now - 240e3) },
    { ...base, id: 'aaaaaaaa-0000-4000-8000-0000000000a5', title: `${WIDE_ARTIST} — Born Down`, youtube_url: 'https://youtu.be/kJQP7kiw5Fk', status: 'done', bpm: 128, musical_key: 'C# minor', created_at: iso(now - 300e3) },
  ];
}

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
  browser = await chromium.launch();
  assert.ok(browser.isConnected());
});

for (const [w, h] of [[390, 844], [360, 800]]) {
  test(`A-06 library rows @ ${w}x${h}: two-line titles, failed and processing chips, no broken images`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
    // Signed in: since QA-04 (#555) the page reads /api/library only with a session cookie.
    await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', url: 'http://gate.test/' }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    let thumbs = 0;
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === 'i.ytimg.com') { thumbs++; return route.fulfill({ status: 404, body: '' }); }
      if (u.hostname !== 'gate.test') return route.abort();
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      if (u.pathname === '/api/library') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ songs: rows(), truncated: false }) });
      return route.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('http://gate.test/');
      await page.waitForSelector('li a[href^="/jobs/"]', { timeout: 30000 });
      // Let the thumbnails fail and the page react.
      await page.waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: 10000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const m = await page.evaluate(() => {
        const out = [];
        const WANT = { a1: 'ready', a2: 'failed', a3: 'processing', a4: 'ready', a5: 'ready' };
        for (const a of document.querySelectorAll('li a[href^="/jobs/"]')) {
          // The row's title: the page's title element, else (an older page) the row's text span.
          const t = a.querySelector('[data-testid="song-title"]') ?? a.querySelector('.jp-row-id') ?? a;
          const chip = a.querySelector('[data-testid="song-status"]');
          const ph = a.querySelector('[data-testid="song-thumb-placeholder"]');
          const meta = a.querySelector('[data-testid="song-meta"]');
          // One entry per line of text, by its top edge; `cut` when any part is clipped or runs out of its box.
          // The letters' own boxes only: an inline-block's box starts a few px above its letters on the same line.
          const lines = (el) => {
            const tops = new Set();
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let n = walk.nextNode(); n; n = walk.nextNode()) { const r = document.createRange(); r.selectNodeContents(n); for (const c of r.getClientRects()) if (c.width > 1) tops.add(Math.round(c.top)); }
            return tops.size;
          };
          const cut = (el) => [el, ...el.querySelectorAll('*')].some((e) => getComputedStyle(e).textOverflow === 'ellipsis' || (e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1) || e.getBoundingClientRect().right > a.getBoundingClientRect().right);
          const tcs = getComputedStyle(t);
          const lh = parseFloat(tcs.lineHeight) || parseFloat(tcs.fontSize) * 1.2; // 'normal' -> ~1.2em
          const ar = a.getBoundingClientRect();
          const cs = chip ? getComputedStyle(chip) : null;
          const cr = chip?.getBoundingClientRect();
          out.push({
            state: WANT[a.getAttribute('href').slice(-2)],
            title: t.textContent,
            text: a.textContent,
            meta: meta ? { text: meta.textContent, lines: lines(meta), cut: cut(meta), keyLines: meta.lastElementChild ? lines(meta.lastElementChild) : 0 } : null,
            titleW: t.getBoundingClientRect().width,
            titleLines: Math.round(t.getBoundingClientRect().height / lh),
            titleClipped: t.scrollHeight > t.clientHeight + 1,
            rowW: ar.width,
            rowH: ar.height,
            chip: chip ? {
              text: chip.textContent, h: cr.height, w: cr.width, r: cs.borderTopLeftRadius, visible: cr.width > 0 && cs.visibility !== 'hidden',
              font: parseFloat(cs.fontSize), fits: chip.scrollWidth <= chip.clientWidth + 1 && chip.scrollHeight <= chip.clientHeight + 1,
              color: cs.color,
            } : null,
            imgs: [...a.querySelectorAll('img')].map((i) => ({ broken: i.complete && i.naturalWidth === 0 })),
            ph: ph ? { w: ph.getBoundingClientRect().width, h: ph.getBoundingClientRect().height } : null,
          });
        }
        return { rows: out, docOver: document.scrollingElement.scrollWidth - innerWidth };
      });
      const f = [];
      const tag = `${w}x${h}`;
      if (m.rows.length !== 5) f.push(`${tag}: ${m.rows.length} rows rendered, want 5`);
      if (thumbs === 0) f.push(`${tag}: no thumbnail was requested, so the broken-image case tested nothing`);
      const long = m.rows.find((r) => r.title === LONG_SONG);
      if (!long) f.push(`${tag}: the long title is not listed`);
      else {
        if (long.titleW < long.rowW * 0.6) f.push(`${tag}: the title gets ${long.titleW.toFixed(0)}px of a ${long.rowW.toFixed(0)}px row`);
        if (long.titleLines < 2) f.push(`${tag}: the long title is on ${long.titleLines} line(s), want 2`);
        if (!long.text.includes(LONG_ARTIST)) f.push(`${tag}: the artist is not on the row`);
        if (long.titleLines > 2) f.push(`${tag}: the long title runs to ${long.titleLines} lines, want at most 2`);
      }
      const wide = m.rows.find((r) => r.title === 'Born Down')?.meta;
      if (!wide || !wide.text.startsWith(`${WIDE_ARTIST} · `) || !/C(#|♯) minor$/.test(wide.text)) f.push(`${tag}: artist and key are not whole: ${JSON.stringify(wide)}`);
      else if (wide.lines !== 2 || wide.cut || wide.keyLines !== 1) f.push(`${tag}: artist and key must take two lines, uncut, the key on one: ${JSON.stringify(wide)}`);
      for (const r of m.rows) {
        const rt = `${tag} [${r.state}] "${r.title}"`;
        if (r.rowH < 44) f.push(`${rt}: row is ${r.rowH.toFixed(1)}px tall`);
        for (const i of r.imgs) if (i.broken) f.push(`${rt}: a broken <img> is still on the page`);
        if (r.state === 'failed') {
          if (!r.chip || r.chip.text !== 'Didn’t finish' || !r.chip.visible) f.push(`${rt}: no visible "Didn’t finish" (${JSON.stringify(r.chip)})`);
          if (r.imgs.length) f.push(`${rt}: a failed song shows a video still`);
          if (/https?:/.test(r.title)) f.push(`${rt}: the title is the raw URL`);
        } else if (r.state === 'processing') {
          if (!r.chip || r.chip.text !== 'Processing') f.push(`${rt}: no "Processing" chip`);
        } else if (r.chip) f.push(`${rt}: a ${r.state} song carries a chip "${r.chip.text}"`);
        // "Didn’t finish" is plain words, 14px, on a line of its own; the neutral chip is 18px, filled.
        // Either way its text is >= 13px, fits inside it, and the row stays a >= 60px target.
        if (r.chip && r.state === 'failed' && (r.chip.font !== 14 || parseFloat(r.chip.r) !== 0 || r.chip.w < r.titleW - 1)) f.push(`${rt}: ${JSON.stringify(r.chip)} (want 14px words on their own line, no pill)`);
        if (r.chip && r.state !== 'failed' && Math.abs(r.chip.h - 18) > 0.5) f.push(`${rt}: chip is ${r.chip.h}px tall (want the 18px chip)`);
        if (r.chip && (r.chip.font < 13 || !r.chip.fits)) f.push(`${rt}: chip text is not readable (${r.chip.font}px, fits ${r.chip.fits})`);
        if (r.chip && r.chip.color === 'rgba(0, 0, 0, 0)') f.push(`${rt}: chip text is transparent`);
        if (r.rowH < 60 - 0.5) f.push(`${rt}: row is ${r.rowH.toFixed(1)}px tall, want the 60px row`);
      }
      // Every linked song had its thumbnail fail and the upload never had one: each row has a stand-in.
      for (const r of m.rows) {
        if (!r.ph) f.push(`${tag} [${r.state}] "${r.title}": no placeholder where there is no picture`);
        else if (Math.abs(r.ph.w - 64) > 0.5 || Math.abs(r.ph.h - 36) > 0.5) f.push(`${tag}: placeholder is ${r.ph.w}x${r.ph.h}, want 64x36`);
      }
      if (m.docOver > 0) f.push(`${tag}: the page scrolls sideways by ${m.docOver}px`);
      // R1 review of PR 1111: the list is one card that clips its rows (overflow: hidden), so a
      // row's keyboard focus ring must be drawn inside the row, whole, on the first and last row.
      const links = page.locator('ul.jp-list > li > a.jp-row');
      const n = await links.count();
      for (const i of [0, n - 1]) {
        await links.nth(i).evaluate((a) => {
          const all = [...document.querySelectorAll('a[href], button, input, select')];
          const before = all[all.indexOf(a) - 1];
          before.focus();
        });
        await page.keyboard.press('Tab');
        const ring = await links.nth(i).evaluate((a) => {
          const list = a.closest('ul');
          const cs = getComputedStyle(a);
          const lcs = getComputedStyle(list);
          const grow = (parseFloat(cs.outlineOffset) || 0) + (parseFloat(cs.outlineWidth) || 0);
          const r = a.getBoundingClientRect();
          const l = list.getBoundingClientRect();
          const bw = parseFloat(lcs.borderLeftWidth) || 0;
          return {
            focused: document.activeElement === a && a.matches(':focus-visible'),
            style: cs.outlineStyle, w: parseFloat(cs.outlineWidth) || 0, clips: lcs.overflowX !== 'visible',
            inside: r.left - grow >= l.left + bw - 0.5 && r.right + grow <= l.right - bw + 0.5 && r.top - grow >= l.top + bw - 0.5 && r.bottom + grow <= l.bottom - bw + 0.5,
          };
        });
        if (!ring.focused) f.push(`${tag} row ${i + 1}: the row link did not take keyboard focus`);
        if (ring.style === 'none' || ring.w < 2) f.push(`${tag} row ${i + 1}: no 2px focus ring (${ring.style} ${ring.w}px)`);
        if (!ring.clips) f.push(`${tag}: the list no longer clips: the focus check is vacuous, update it`);
        if (!ring.inside) f.push(`${tag} row ${i + 1}: the focus ring reaches outside the list, which clips it`);
      }
      assert.deepEqual(errors, [], 'the page threw');
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// Review of #301, F-5: signed out, /history's "Sign in →" link (QA A-14) is a >= 24px target.
for (const [w, h] of [[390, 844], [360, 800], [844, 390]]) {
  test(`A-14 / F-5 signed-out /history @ ${w}x${h}: "Sign in →" is a >= 24px tap target`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: w < h, hasTouch: w < h });
    const page = await ctx.newPage();
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname !== 'gate.test') return route.abort();
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      if (u.pathname === '/api/library') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"AUTH_REQUIRED"}' });
      return route.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('http://gate.test/');
      const link = page.locator('a[href="/login?return_to=/history"]');
      await link.waitFor({ timeout: 30000 });
      const r = await link.boundingBox();
      assert.ok(r.height >= 24 && r.width >= 24, `"Sign in" link is ${r.width.toFixed(1)}x${r.height.toFixed(1)}px`);
    } finally {
      await ctx.close();
    }
  });
}

// QA round 3: the confirm sheet opens under the finger, so with the bin level with "Delete song"
// the second tap of a double tap pressed it. Each case puts the bin exactly there first.
for (const [w, h, touch] of [[390, 844, true], [320, 568, true], [1280, 800, false]]) {
  test(`Delete song @ ${w}x${h}: a double or triple ${touch ? 'tap' : 'click'} on the bin, or a held Enter, only asks`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: touch, hasTouch: touch });
    await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', url: 'http://gate.test/' }]);
    const page = await ctx.newPage();
    const now = Date.now();
    const songs = Array.from({ length: 30 }, (_, i) => ({
      id: `aaaaaaaa-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, title: `Take ${i}`, original_filename: `take-${i}.mp3`, youtube_url: null,
      status: 'done', created_at: new Date(now - i * 60e3).toISOString(), expires_at: new Date(now + 22 * 3600e3).toISOString(),
    }));
    const sent = [];
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname !== 'gate.test') return route.abort();
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      if (u.pathname === '/api/library') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ songs, truncated: false }) });
      if (route.request().method() === 'DELETE') { sent.push(u.pathname); return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); }
      return route.fulfill({ status: 404, body: '' });
    });
    const sheet = page.locator('[data-testid="library-remove-sheet"]');
    const yes = page.locator('[data-testid="library-remove-confirm"]');
    const bin = page.locator('[data-testid="library-delete"]').nth(12);
    const mid = async (l) => { const b = await l.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
    const press = (at) => (touch ? page.touchscreen.tap(at.x, at.y) : page.mouse.click(at.x, at.y));
    try {
      await page.goto('http://gate.test/');
      await bin.waitFor({ timeout: 30000 });
      await bin.click();
      await sheet.waitFor();
      const target = await yes.boundingBox();
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'detached' });

      const level = await mid(bin);
      await page.evaluate((dy) => scrollBy(0, dy), level.y - (target.y + target.height / 2));
      const at = await mid(bin);
      const hits = at.x > target.x && at.x < target.x + target.width && at.y > target.y && at.y < target.y + target.height;
      assert.ok(hits, `the bin is not level with "Delete song", so this proves nothing: ${JSON.stringify([at, target])}`);
      for (const taps of [2, 3]) {
        for (let i = 0; i < taps; i++) {
          if (i) await page.waitForTimeout(250); // three of these outlast the wait from opening
          await press(at);
        }
        await page.waitForTimeout(100);
        assert.deepEqual(sent, [], `${taps} quick presses deleted the song`);
        assert.equal(await sheet.count(), 1, `${taps} quick presses: the question is still there`);
        await page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'detached' });
      }

      // A busy phone: the second tap waits in line, and still counts as made when the finger made it.
      await page.evaluate(() => {
        const seen = new MutationObserver(() => {
          if (!document.querySelector('[data-testid="library-remove-sheet"]')) return;
          seen.disconnect();
          setTimeout(() => { const until = performance.now() + 900; while (performance.now() < until); }, 0);
        });
        seen.observe(document.body, { childList: true, subtree: true });
      });
      await press(at);
      await Promise.all([page.waitForTimeout(60).then(() => press(at)), page.waitForTimeout(1300)]);
      assert.deepEqual(sent, [], 'a second press on a stalled page deleted the song');
      assert.equal(await sheet.count(), 1, 'a stalled page: the question is still there');
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'detached' });

      // Playwright sends a second down without an up as a repeat, as a held key does.
      await bin.focus();
      await page.keyboard.down('Enter');
      await page.waitForTimeout(600); // a keyboard's own pause before it repeats
      for (let i = 0; i < 4; i++) {
        await page.keyboard.down('Enter');
        await page.waitForTimeout(40);
        assert.equal(await sheet.count(), 1, 'a held Enter answered the question');
      }
      await page.keyboard.up('Enter');
      assert.deepEqual(sent, [], 'a held Enter deleted the song');
      assert.equal(await sheet.count(), 1, 'a held Enter: the question is still there');

      await page.waitForTimeout(600);
      await yes.click();
      await sheet.waitFor({ state: 'detached' });
      assert.deepEqual(sent, [`/api/library/songs/${songs[12].id}`], 'a press of its own deletes that song');
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  if (browser) await browser.close();
});
