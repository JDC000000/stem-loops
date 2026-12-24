// REAL-BROWSER GATE: the start card ("What do you play?", StartCard.tsx) in real Chromium,
// with the real PlayerView and the real CSS, at a phone, a small phone, a landscape phone and
// a desktop size.
//
// WHAT IT CHECKS, in each state (asking, a remembered part, a missing part, a waiting start):
//   * the card is on screen, under the header, and nothing in it is cut or needs scrolling;
//   * it covers no part pill, no transport control, nothing outside the chord stage;
//   * it does not move when the song becomes ready and the transport appears (on a computer the
//     transport's room is held while the song loads, 29C), nor when a part turns out missing;
//   * on a computer (29C) it lies over exactly the big chord: its top is the big chord's top, the
//     block is there but not drawn (transparent, no pointer, aria-hidden), the current bar line is
//     drawn; when all of the card and that line fit, the block is the card's height and the chord
//     grid starts below the card, and when not (1024x500) the card has its whole room and the block
//     ends where the line's room starts; no line of the big chord shows past the card's edge;
//   * neither the page nor the player scrolls; every target is >= 44x44;
//   * an open sheet (Song info) covers the card;
//   * text at twice the size (320 wide): the card scrolls inside itself and still covers no control.
// It FAILS (does not skip) when Chromium, the page or the card is missing.
// START_SHOTS=<dir> also saves a screenshot of each state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const SHOTS = process.env.START_SHOTS;
const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
// 1024x625 and 1024x768: the narrowest computer card, where five natural-width parts are tightest.
const SIZES = [[320, 568], [375, 812], [844, 390], [1024, 500], [1024, 625], [1024, 768], [1280, 800], [1366, 625]];
const SECTIONS = Array.from({ length: 6 }, (_, i) => ({ startSec: i * 35, endSec: (i + 1) * 35, label: 'x' }));
const IDLE = { status: 'idle', positionSec: 0, durationSec: 0, stems: [], loop: null, degraded: null, error: null };
const LOADING = { kind: 'loading', loaded: 3, total: 6 };
const ready = (missing = []) => ({
  status: 'ready', positionSec: 0, durationSec: 210, loop: null, error: null,
  degraded: missing.length ? { missing } : null,
  stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
});

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import './src/app/globals.css';
        const noop = () => {};
        const root = createRoot(document.getElementById('root'));
        // One mounted player, re-rendered: loading then ready is what the visitor sees.
        window.__show = (phase, snap, over = {}) => root.render(React.createElement(PlayerView, {
          jobId: 'start-gate', phase, snapshot: snap, sections: window.__sections, lightAudio: true,
          bpm: 102, musicalKey: 'A major', title: 'Lucky Ticket', artist: 'The Royal Sundowners',
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, ...over,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'start-card-entry.js',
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
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: nextCss(res) };
}

// `percent`: text drawn at that size (as a phone's or a browser's text setting does; a mobile
// context, as in player-large-text). `chordsMs`: the chords arrive that much later.
async function open(browser, built, [width, height], part = null, init = null, { percent = 100, chordsMs = 0 } = {}) {
  const phone = width < 1000;
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: phone || percent !== 100, hasTouch: phone || percent !== 100 });
  if (part) await ctx.addInitScript((p) => localStorage.setItem('sl.play.part.v1', p), part);
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css">' +
          (percent === 100 ? '' : `<style>html{-webkit-text-size-adjust:${percent}% !important;text-size-adjust:${percent}% !important}</style>`) +
          '</head><body style="margin:0"><div id="root"></div>' +
          `<script>window.__sections=${JSON.stringify(SECTIONS)};</script><script src="/out.js"></script></body></html>`,
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') {
      if (chordsMs) await new Promise((r) => setTimeout(r, chordsMs));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CHORDS) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto('http://gate.test/');
  const show = async (phase, snap, over) => {
    await page.evaluate(([p, s, o]) => window.__show(p, s, o), [phase, snap, over]);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  };
  await show(LOADING, IDLE);
  await page.waitForSelector('[data-testid="start-card"]', { timeout: 30000 });
  await page.waitForFunction(() => /[A-G]/.test(document.querySelector('[data-testid="player-harmony-track"]').textContent), null, { timeout: 30000 });
  return { ctx, page, errors, show };
}

const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));

const measure = () => {
  const card = document.querySelector('[data-testid="start-card"]');
  if (!card) return null;
  const c = card.getBoundingClientRect();
  const seen = (e) => { const s = getComputedStyle(e); const r = e.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && r.width >= 1 && r.height >= 1; };
  const name = (e) => e.getAttribute('data-testid') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 24);
  const hits = [];
  for (const e of document.querySelectorAll('button, a, input, select, [role="slider"], [data-testid="part-pills"], [data-testid="transport"]')) {
    if (card.contains(e) || e.closest('[data-testid="player-harmony-track"]') || !seen(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.left < c.right - 0.5 && c.left < r.right - 0.5 && r.top < c.bottom - 0.5 && c.top < r.bottom - 0.5) hits.push(name(e));
  }
  const player = document.querySelector('[data-testid="player"]');
  return {
    box: [c.left, c.top, c.right, c.bottom], head: player.querySelector('header').getBoundingClientRect().bottom,
    vw: innerWidth, vh: innerHeight, hits, inner: Math.max(...[card, ...card.querySelectorAll('div')].map((e) => e.scrollHeight - e.clientHeight)), innerX: Math.max(...[card, ...card.querySelectorAll('div')].map((e) => e.scrollWidth - e.clientWidth)),
    small: [...card.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.width < 43.99 || r.height < 43.99; }).map(name),
    cut: [...card.querySelectorAll('button')].filter((b) => b.scrollWidth > b.clientWidth).map(name),
    transport: !!document.querySelector('[data-testid="transport-play"]'),
    // The chord grid's top, and every line of the stage above it that shows and crosses the card's bottom edge.
    grid: (() => {
      const g = document.querySelector('[data-testid="phone-bar-lines"]');
      const r = g && g.getBoundingClientRect();
      return r && r.height >= 1 ? r.top : null;
    })(),
    // The big-chord block, how it is hidden, and what decides its height (29C).
    hero: (() => {
      const h = document.querySelector('[data-testid="phone-hero"]');
      if (!h) return null;
      const r = h.getBoundingClientRect();
      const s = getComputedStyle(h);
      return { top: r.top, bottom: r.bottom, covered: h.dataset.covered ?? null, opacity: s.opacity, visibility: s.visibility, pointer: s.pointerEvents, hidden: h.getAttribute('aria-hidden') };
    })(),
    area: document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect().bottom,
    lineMin: Number(document.querySelector('[data-testid="phone-bar-lines"]')?.dataset.lineMin ?? NaN),
    shownLine: document.querySelector('[data-testid="phone-bar-lines"]')?.dataset.shown === 'true' ? document.querySelector('[data-testid="phone-line-current"]')?.getBoundingClientRect().bottom ?? null : null,
    natural: c.height + Math.max(0, ...[...card.querySelectorAll('div')].map((e) => e.scrollHeight - e.clientHeight)),
    cutLines: (() => {
      const out = [];
      const st = document.querySelector('[data-testid="phone-chords"]');
      if (!st) return out;
      for (const e of st.querySelectorAll('*')) {
        if (e.closest('[data-testid="phone-bar-lines"]') || e.children.length > 0 || !seen(e) || getComputedStyle(e).clip !== 'auto') continue;
        // Not drawn: a transparent block (the covered big chord) shows nothing past the card.
        let a = e;
        while (a && a !== st && getComputedStyle(a).opacity !== '0') a = a.parentElement;
        if (a && a !== st) continue;
        const r = e.getBoundingClientRect();
        if (r.left >= c.right || c.left >= r.right) continue;
        if (r.top < c.bottom - 0.5 && r.bottom > c.bottom + 0.5) out.push(name(e) || e.getAttribute('style')?.slice(0, 40));
      }
      return out;
    })(),
    pageScroll: document.scrollingElement.scrollHeight - innerHeight, playerScroll: player.scrollHeight - player.clientHeight,
  };
};

async function check(page, tag, want = {}) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/start-${tag}.png` });
  const m = await page.evaluate(measure);
  assert.ok(m, `${tag}: no card`);
  const [l, t, r, b] = m.box;
  assert.ok(l >= 0 && r <= m.vw && t >= m.head - 0.5 && b <= m.vh, `${tag}: off screen or over the header ${JSON.stringify(m)}`);
  assert.deepEqual(m.hits, [], `${tag}: the card covers ${m.hits.join(', ')} (${JSON.stringify(m.box)})`);
  assert.deepEqual(m.small, [], `${tag}: targets under 44px`);
  assert.deepEqual(m.cut, [], `${tag}: cut labels`);
  assert.ok(m.innerX <= 0, `${tag}: the card scrolls sideways`);
  if (!want.bigText) {
    assert.equal(await page.locator('[data-testid="start-card"][data-more]').count(), 0, `${tag}: nothing is below, so no fade`);
    assert.ok(m.inner <= 0, `${tag}: ${m.inner}px of the card is out of sight`);
    assert.ok(m.pageScroll <= 0 && m.playerScroll <= 0, `${tag}: scrolls (${m.pageScroll}/${m.playerScroll})`);
  }
  if (want.transport !== undefined) assert.equal(m.transport, want.transport, `${tag}: transport`);
  // A computer (29C): the card lies over exactly the big chord, which is there, covered and not
  // drawn (transparent, no pointer, out of the accessibility tree). The current bar line is drawn
  // and inside the chord area. When all of the card and that line fit below the block's top, the
  // block is the card's height and the grid starts below the card; when not, the card takes the
  // room to the area's end and the block ends where the line's room begins. No line of the
  // big-chord block shows past the card's edge.
  if (m.vw >= 1024 && m.vh >= 500) {
    const h = m.hero;
    assert.ok(h, `${tag}: no big-chord block`);
    assert.deepEqual([h.covered, h.opacity, h.visibility, h.pointer, h.hidden], ['true', '0', 'visible', 'none', 'true'], `${tag}: the covered block is not hidden as it should be`);
    // At the CSS place (slow chords) the card may hang a little below the block's top.
    if (want.cssPlace) assert.ok(t >= h.top - 1, `${tag}: the card (${t}) is above the big chord (${h.top})`);
    else assert.ok(Math.abs(t - h.top) <= 1, `${tag}: the card's top (${t}) is not the big chord's top (${h.top})`);
    assert.ok(m.lineMin > 0 && m.grid !== null, `${tag}: no chord grid`);
    assert.ok(m.shownLine !== null && m.shownLine <= m.area + 0.5, `${tag}: the current bar line is not drawn inside the chord area (${m.shownLine} / ${m.area})`);
    if (m.natural + m.lineMin <= Math.floor(m.area - t)) {
      assert.ok(Math.abs(h.bottom - b) <= 1, `${tag}: the block (bottom ${h.bottom}) is not the card's height (bottom ${b})`);
      assert.ok(b <= m.grid + 0.5, `${tag}: the card (bottom ${b}) runs over the chord grid (top ${m.grid})`);
    } else {
      assert.ok(Math.abs(b - Math.min(t + m.natural, Math.floor(m.area))) <= 1, `${tag}: the card (bottom ${b}) does not take the room it needs (${t} + ${m.natural}, area ${m.area})`);
      assert.ok(Math.abs(h.bottom - Math.min(b, m.area - m.lineMin)) <= 1, `${tag}: the block (bottom ${h.bottom}) does not end above the bar line's room (${m.area} - ${m.lineMin})`);
    }
    assert.deepEqual(m.cutLines, [], `${tag}: the card cuts a line of the big chord`);
  }
  return m;
}

let browser;
let built;
test.before(async () => {
  built = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
});
test.after(async () => {
  await browser?.close();
});

for (const vp of SIZES) {
  const tag = vp.join('x');
  test(`${tag}: asking, loading then ready: clear of every control, and it does not move`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp);
    try {
      const a = await check(page, `${tag}-loading`, { transport: false });
      // The sentence stands close under the title, and the box it scrolls in does not cut its top.
      const near = await page.$eval('#start-title + div > p', (p) => { const at = (e) => e.getBoundingClientRect(); return [at(p).top - at(p.parentElement.previousElementSibling).bottom, at(p).top - at(p.parentElement).top]; });
      assert.ok(Math.abs(near[0] - 2) < 0.1, `the sentence is ${near[0]}px under the title, not 2px`);
      assert.ok(near[1] >= -0.1, 'the top of the sentence is cut');
      const bar = await page.$eval('[data-testid="start-progress"]', (e) => e.getBoundingClientRect().width);
      assert.ok(bar > 10, 'the load is not shown on the card that covers its notice');
      await show({ kind: 'ready' }, ready());
      const b = await check(page, `${tag}-ready`, { transport: true });
      assert.deepEqual(b.box, a.box, 'the card moved when the transport appeared');
      const rows = await page.$$eval('[data-testid^="start-part-"]', (els) => Object.values(els.reduce((n, e) => { const t = e.offsetTop; n[t] = (n[t] ?? 0) + 1; return n; }, {})));
      assert.deepEqual(rows, vp[0] < 560 ? [3, 2] : [5], 'the five parts: one row, or three then two');
      // Two parts missing: the longest card there is.
      await show({ kind: 'ready' }, ready(['keys', 'vocals']));
      const c = await check(page, `${tag}-missing`, { transport: true });
      // The card says which parts are missing, and stays where it was (on a computer the notice is
      // read, not drawn, while the card is up, so it pushes nothing down; 29C).
      assert.deepEqual([c.box[0], c.box[1], c.box[2]], [a.box[0], a.box[1], a.box[2]], 'the card moved when a part turned out missing');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

  test(`${tag}: a remembered part, then a waiting start`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, 'guitar');
    try {
      await check(page, `${tag}-again`, { transport: false });
      await page.click('[data-testid="start-part-guitar"]');
      await page.waitForSelector('[data-testid="start-pending"]');
      // The block takes the waiting card's height one render after the card has it: a frame later.
      await frames(page);
      await check(page, `${tag}-waiting`, { transport: false });
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'start-pending');
      await page.click('[data-testid="start-cancel"]');
      await show({ kind: 'ready' }, ready());
      await check(page, `${tag}-again-ready`, { transport: true });
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

// Review R1 of #1131 (M1): on a computer the card is never drawn in a place it then leaves. Every
// painted frame from the first, through loading, the chords arriving and the song becoming ready:
// one top and one height while the card shows, and (R2 m5) one height of the covered block, so the
// bar line below it does not shift a frame after the card shows (also with large text).
for (const [w, h, percent = 100] of [[1024, 500], [1024, 625], [1280, 800], [1366, 625], [1024, 768, 130], [1280, 800, 130]])
  test(`${w}x${h}${percent === 100 ? '' : `, text at ${percent} %`}: from the first frame to ready, the card shows in one place only`, async () => {
    const record = () => {
      window.__frames = [];
      const f = () => {
        const c = document.querySelector('[data-testid="start-card"]');
        if (c && getComputedStyle(c).visibility !== 'hidden') {
          const r = c.getBoundingClientRect();
          const b = document.querySelector('[data-testid="phone-hero"]')?.getBoundingClientRect();
          window.__frames.push(`${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)} block ${b ? Math.round(b.height) : '-'}`);
        }
        requestAnimationFrame(f);
      };
      requestAnimationFrame(f);
    };
    const { ctx, page, errors, show } = await open(browser, built, [w, h], null, record, { percent });
    try {
      const loading = await page.evaluate(() => window.__frames);
      assert.ok(loading.length > 0, 'the card never showed');
      assert.deepEqual([...new Set(loading)], [loading.at(-1)], 'while loading, the card or the block under it showed in more than one place or size');
      await show({ kind: 'ready' }, ready());
      await page.waitForTimeout(200);
      // The card's box from the first frame to ready. With large text its height changes once the
      // song is ready, as on f88253b (the sentence follows the parts there); its place does not.
      const frames = (await page.evaluate(() => window.__frames)).map((f) => f.split(' ')[0]).map((f) => (percent === 100 ? f : f.split(',').slice(0, 2).join(',')));
      assert.deepEqual([...new Set(frames)], [frames.at(-1)], 'the card showed in more than one place or size');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// Review R2 of #1131 (m1): slow chords do not keep the card hidden. It waits unseen for the chord
// stage only for a moment (StartCard CHORDS_WAIT_MS), then shows at its CSS place and stays there,
// through the chords arriving and the song becoming ready; the block under it takes its height.
for (const vp of [[1024, 625], [1280, 800]])
  test(`${vp.join('x')}: chords 2 s late, the card shows at once and in one place only`, async () => {
    const record = () => {
      window.__frames = [];
      window.__mounted = null;
      const f = () => {
        const c = document.querySelector('[data-testid="start-card"]');
        if (c && window.__mounted === null) window.__mounted = performance.now();
        if (c && getComputedStyle(c).visibility !== 'hidden') {
          const r = c.getBoundingClientRect();
          window.__frames.push([performance.now(), `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}`]);
        }
        requestAnimationFrame(f);
      };
      requestAnimationFrame(f);
    };
    const { ctx, page, errors, show } = await open(browser, built, vp, null, record, { chordsMs: 2000 });
    try {
      await show({ kind: 'ready' }, ready());
      await page.waitForTimeout(200);
      const [mounted, frames] = await page.evaluate(() => [window.__mounted, window.__frames]);
      assert.ok(frames.length > 0, 'the card never showed');
      assert.ok(frames[0][0] - mounted < 1000, `the card showed ${Math.round(frames[0][0] - mounted)} ms after it was mounted`);
      const boxes = frames.map(([, b]) => b);
      assert.deepEqual([...new Set(boxes)], [boxes.at(-1)], 'the card showed in more than one place or size');
      const m = await check(page, `${vp.join('x')}-late`, { transport: true, cssPlace: true });
      assert.ok(m.hero.top <= m.box[1] + 0.5, 'the card is above the big chord');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// Review R2 of #1131 (m3): with large text and a remembered part, the held row is the transport's
// size, words and all ("Play mutes guitar" over the seek line), so the card does not move. Nor
// does it when two parts turn out missing: with large text that notice is drawn (R2 M1), and the
// card, at its CSS place above the big chord, stays.
for (const percent of [130, 200])
  for (const vp of [[1024, 768], [1280, 800], [1366, 625]])
  test(`${vp.join('x')}, text at ${percent} %, a remembered part: the held row is the transport's box, and the card does not move`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, 'guitar', null, { percent });
    try {
      await frames(page);
      const box = (sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; });
      const card = () => page.$eval('[data-testid="start-card"]', (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; });
      assert.equal(await page.locator('[data-layout="desktop"][data-large-text]').count(), 1, 'not the large-text computer layout');
      const hold = await box('[data-testid="transport-hold"]');
      const before = await card();
      await show({ kind: 'ready' }, ready());
      assert.deepEqual(await box('[data-testid="transport"]'), hold, 'the transport is not where its room was held');
      assert.deepEqual(await card(), before, 'the card moved when the song became ready');
      await show({ kind: 'ready' }, ready(['keys', 'vocals']));
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/start-${vp.join('x')}-${percent}-again-missing.png` });
      assert.equal(await page.locator('[data-testid="player-degraded"]').first().evaluate((e) => getComputedStyle(e.closest('[data-testid="player-notice"]')).clip), 'auto', 'the missing-parts notice is not drawn');
      assert.deepEqual(await card(), before, 'the card moved when two parts turned out missing');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// Review R1 of #1131 (B1): with the card up on a computer the covered big chord is still
// "visible" to Playwright, by the journeys' own locator and wait (j1-first-run, j8-a11y), while a
// click there lands on the card (the Tab order is the Tab test's, below).
for (const vp of [[1280, 800], [1280, 900]])
  test(`${vp.join('x')}: the Now name the journeys wait for is visible under the card, and only the card takes the click`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp);
    try {
      await show({ kind: 'ready' }, ready());
      // Out of the Tab order and the accessibility tree (React 19 renders `inert: true` as `inert=""`).
      assert.equal(await page.locator('[data-testid="phone-hero"][data-covered][aria-hidden="true"][inert]').count(), 1, 'the covered block is not inert');
      const nowName = page.locator('[data-testid="phone-chords"] [data-testid="playhead-now-name"]').first();
      await nowName.waitFor({ state: 'visible', timeout: 5000 });
      assert.ok((await nowName.innerText()).trim().length > 0, 'the Now name is empty');
      assert.ok((await page.locator('[data-testid^="phone-slot-"]').count()) > 0, 'no bar slots');
      const onCard = await nowName.evaluate((e) => { const r = e.getBoundingClientRect(); return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('[data-testid="start-card"]'); });
      assert.ok(onCard, 'a click on the covered Now name does not land on the card');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// Review R1 of #1131 (m1, m4, m5): a window resized with the card up places it as opening there
// would (its old place is not kept), and below the computer query the card has no inline top left.
test('1024x625 resized to 1280x800, then to 1000x800: the card goes where it opens there', async () => {
  const fresh = await open(browser, built, [1280, 800]);
  let want;
  try {
    await fresh.show({ kind: 'ready' }, ready());
    want = (await fresh.page.evaluate(measure)).box;
  } finally {
    await fresh.ctx.close();
  }
  const { ctx, page, errors, show } = await open(browser, built, [1024, 625]);
  try {
    await show({ kind: 'ready' }, ready());
    const small = (await page.evaluate(measure)).box;
    assert.notDeepEqual(small[1], want[1], 'the two sizes place the card at one top, so this proves nothing');
    await page.setViewportSize({ width: 1280, height: 800 });
    await frames(page);
    assert.deepEqual((await page.evaluate(measure)).box, want, 'the card kept a place from the smaller window');
    await page.setViewportSize({ width: 1000, height: 800 });
    await frames(page);
    assert.equal(await page.$eval('[data-testid="start-card"]', (c) => c.style.top), '', 'the card kept its computer top below the query');
    assert.equal(await page.locator('[data-testid="phone-hero"][data-covered]').count(), 0, 'the big chord is still covered below the query');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('320x568 with the text twice as big: the card stays clear of the controls and every choice can be reached', async () => {
  const { ctx, page, errors, show } = await open(browser, built, [320, 568]);
  try {
    await show({ kind: 'ready' }, ready());
    await page.evaluate(() => {
      const els = [...document.querySelectorAll('[data-testid="player"] *')].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)]);
      for (const [e, px] of els) e.style.fontSize = `${px * 2}px`;
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await check(page, '320x568-bigtext', { bigText: true });
    await page.locator('[data-testid="start-whole"]').scrollIntoViewIfNeeded();
    const ok = await page.evaluate(() => {
      const b = document.querySelector('[data-testid="start-whole"]').getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return hit?.closest('[data-testid="start-whole"]') !== null;
    });
    assert.ok(ok, 'the last choice cannot be reached');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('375x812: an open sheet covers the card, so a tap there does not reach it', async () => {
  const { ctx, page, errors, show } = await open(browser, built, [375, 812]);
  try {
    await show({ kind: 'ready' }, ready());
    const hit = () => page.evaluate(() => {
      const c = document.querySelector('[data-testid="start-card"]').getBoundingClientRect();
      const e = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
      return e?.closest('[data-testid="start-card"]') ? 'card' : e?.closest('[data-testid="info-sheet-backdrop"]') ? 'sheet' : 'other';
    });
    assert.equal(await hit(), 'card', 'nothing is open yet');
    await page.click('[data-testid="player"] header button[aria-haspopup]');
    await page.getByText('Song info', { exact: true }).click();
    await page.waitForSelector('[data-testid="info-sheet"]');
    assert.equal(await hit(), 'sheet');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

/** Every Tab stop from here to the page's end (or with Shift+Tab, its start), and those the card lies over. */
async function tabStops(page, press = 'Tab') {
  const stops = [];
  await page.evaluate(() => { document.activeElement?.blur(); });
  for (let i = 0; i < 60; i += 1) {
    await page.keyboard.press(press);
    const s = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      const card = document.querySelector('[data-testid="start-card"]');
      const r = e.getBoundingClientRect();
      const c = card?.getBoundingClientRect();
      return {
        name: e.getAttribute('data-testid') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 30),
        under: !!c && !card.contains(e) && r.left < c.right && c.left < r.right && r.top < c.bottom && c.top < r.bottom,
      };
    });
    if (!s) break;
    stops.push(s);
  }
  return stops;
}
for (const vp of [[375, 812], [1280, 800]])
  test(`${vp.join('x')}: Tab never stops under the card; Escape closes it and gives the chords their stop back`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp);
    try {
      await show({ kind: 'ready' }, ready());
      const before = await tabStops(page);
      assert.ok(before.some((s) => s.name === 'start-close'), 'Tab reaches the card');
      assert.deepEqual(before.filter((s) => s.under), []);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('[data-testid="start-card"]').count(), 0);
      // Focus went to Play. On a phone Play is under the chords; on a computer it leads the
      // chords column (UI audit 12-23, 29C), first on screen and first in the Tab order (WCAG 2.4.3).
      const desk = vp[0] >= 1024;
      const after = await tabStops(page, desk ? 'Tab' : 'Shift+Tab');
      assert.ok(after.some((s) => s.name === 'now-shape'), JSON.stringify(after));
      if (desk) {
        const at = (n) => after.findIndex((s) => s.name === n);
        assert.ok(at('transport-loop') >= 0 && at('transport-loop') < at('transport-seek') && at('transport-seek') < at('now-shape'), `Tab order: Play, Loop, the timeline, then the chords: ${JSON.stringify(after.map((s) => s.name))}`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
