// REAL-BROWSER GATE: tap a chord to see its shape (ChordShapeSheet.tsx) in real Chromium, with
// the real PlayerView and the real CSS, at a small phone, a phone, a phone on its side, two small desktop windows and a desktop
// (and 1024x625 to 1920x1080 with the signed-out sign-up bar showing).
//
//   * a real tap on the Now chord and on a chord cell opens the sheet, and nothing pauses;
//   * the Now chord stays in view, clear of the sheet; on desktop so do every chord and the transport, and from 1200px wide the mixer;
//   * nothing in the sheet is cut or out of sight, every target is >= 44x44, and neither the
//     page nor the player scrolls, for each instrument, with "Follow the song" off and on;
//   * the hint takes no height; closing puts the chords back exactly where they were.
// It FAILS (does not skip) when Chromium or the page is missing.
// SHAPE_SHOTS=<dir> also saves a screenshot of each state.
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
const SHOTS = process.env.SHAPE_SHOTS;
const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SIZES = [[320, 568], [375, 812], [844, 390], [1024, 500], [1024, 768], [1200, 680], [1280, 800]];
const AT = 41; // seconds: a chord sounds, with one after it
const SECTIONS = Array.from({ length: 6 }, (_, i) => ({ startSec: i * 35, endSec: (i + 1) * 35, label: 'x' }));
const ready = (missing = []) => ({
  status: 'ready', positionSec: 0, durationSec: 210, loop: null, error: null,
  degraded: missing.length ? { missing } : null,
  stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
});

const playingAt = (positionSec, over = {}) => ({ ...ready(), status: 'playing', positionSec, ...over });

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import { setInAppGo } from './src/lib/play/auto-next.ts';
        import './src/app/globals.css';
        // Where the app goes: the next song of a set, and the steps back of a closed sheet or menu.
        window.__went = [];
        setInAppGo((href) => window.__went.push(href));
        const step = history.go.bind(history);
        history.go = (n) => { window.__went.push(n); step(n); };
        addEventListener('popstate', () => window.__went.push('stepped'));
        const noop = () => {};
        // A song whose every chord is this one: the job id carries the label to the route below.
        window.__relabel = (l) => { window.__job = 'song-' + encodeURIComponent(encodeURIComponent(l)); };
        const root = createRoot(document.getElementById('root'));
        // One mounted player, re-rendered: loading then ready is what the visitor sees.
        window.__show = (phase, snap, over = {}) => root.render(React.createElement(PlayerView, {
          jobId: window.__job ?? 'shape-gate', phase, snapshot: snap, sections: window.__sections, lightAudio: true,
          bpm: 102, musicalKey: 'A major', title: 'Lucky Ticket', artist: 'The Royal Sundowners',
          onPlay: noop, onPause: () => { window.__paused = (window.__paused ?? 0) + 1; }, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, ...over,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'chord-shape-entry.js',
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

async function open(browser, built, [width, height], stored = {}, phone = width < 1000, search = '') {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone });
  await ctx.addInitScript((kv) => { for (const [k, v] of Object.entries(kv)) if (localStorage.getItem(k) === null) localStorage.setItem(k, v); }, stored);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div>' +
          `<script>window.__sections=${JSON.stringify(SECTIONS)};</script><script src="/out.js"></script></body></html>`,
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) {
      const m = /song-([^/]+)/.exec(decodeURIComponent(u.pathname));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: `/signed.json?l=${m ? m[1] : ''}`, expires_in_sec: 60 }) });
    }
    if (u.pathname === '/api/set-lists/demo') {
      const item = (job_id, i) => ({ item_id: `i${i}`, position: i, source: 'demo', title: `Song ${i}`, state: 'ready', job_id });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: 'demo', name: 'Friday gig', is_demo: true, items: [item('shape-gate', 0), item('next-job', 1)] } }) });
    }
    if (u.pathname === '/signed.json') {
      const l = u.searchParams.get('l');
      const body = l ? { ...CHORDS, segments: CHORDS.segments.map((s) => ({ ...s, label: l })) } : CHORDS;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(`http://gate.test/${search}`);
  const show = async (phase, snap, over) => {
    await page.evaluate(([p, s, o]) => window.__show(p, s, o), [phase, snap, over]);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  };
  await show({ kind: 'ready' }, playingAt(AT));
  await page.waitForSelector('[data-testid="now-shape"]', { timeout: 8000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return { ctx, page, errors, show };
}


const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const box = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map((n) => Math.round(n * 10) / 10); });
const over = (a, b) => a[0] < b[2] - 0.5 && b[0] < a[2] - 0.5 && a[1] < b[3] - 0.5 && b[1] < a[3] - 0.5;

async function check(page, tag) {
  const vp = tag.split('-')[0].split('x').map(Number); // on its side the panel takes the full height, as Mix does
  await settle(page);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/shape-${tag}.png` });
  const m = await page.evaluate(() => {
    const sheet = document.querySelector('[data-testid="shape-sheet"]');
    const s = sheet.getBoundingClientRect();
    const player = document.querySelector('[data-testid="player"]');
    const name = (e) => e.getAttribute('data-testid') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 24);
    const inside = [...sheet.querySelectorAll('button, svg, p, h2, [data-testid="shape-next"]')].filter((e) => !e.closest('button svg'));
    return {
      out: inside.filter((e) => { const r = e.getBoundingClientRect(); return r.left < s.left - 0.5 || r.right > s.right + 0.5 || r.top < s.top - 0.5 || r.bottom > s.bottom + 0.5; }).map(name),
      small: [...sheet.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.width < 43.99 || r.height < 43.99; }).map(name),
      inner: sheet.scrollHeight - sheet.clientHeight,
      diagram: sheet.querySelector('[data-testid="shape-diagram"], [data-testid="shape-piano"]')?.getBoundingClientRect().height ?? 0,
      onScreen: s.left >= 0 && s.top >= 0 && s.right <= innerWidth + 0.5 && s.bottom <= innerHeight + 0.5,
      scroll: [document.scrollingElement.scrollHeight - innerHeight, player.scrollHeight - player.clientHeight],
    };
  });
  assert.ok(m.onScreen, `${tag}: off screen`);
  assert.deepEqual(m.out, [], `${tag}: sticks out of the sheet`);
  assert.deepEqual(m.small, [], `${tag}: targets under 44px`);
  assert.ok(m.inner <= 0, `${tag}: ${m.inner}px of the sheet is out of sight`);
  assert.ok(m.diagram >= 90, `${tag}: the diagram is only ${m.diagram}px tall`);
  assert.ok(m.scroll[0] <= 0 && m.scroll[1] <= 0, `${tag}: scrolls ${m.scroll}`);
  const sheet = await box(page, '[data-testid="shape-sheet"]');
  const keep = ['[data-testid="playhead-now-name"]', ...(vp[1] < 500 ? [] : ['header']), ...(vp[0] >= 1000 ? ['[data-testid="transport"]', '[data-testid="section-strip"]', '[data-testid="player-harmony-track"]'] : []), ...(vp[0] >= 1200 && vp[1] >= 720 ? ['aside[aria-labelledby="mix-h"]'] : [])];
  for (const sel of keep) assert.ok(!over(sheet, await box(page, sel)), `${tag}: the sheet covers ${sel}`);
  return m;
}

let browser;
let built;
// The panel sits at the top right on a small desktop window, which is where "Next song" is.
for (const vp of [[1024, 500], [1024, 768], [1200, 680], [1280, 800]])
  test(`${vp.join('x')}, opened from a set list: "Next song" stays reachable while the sheet is open`, async () => {
    const { ctx, page, errors } = await open(browser, built, vp, {}, false, '?set=demo');
    try {
      await page.waitForSelector('[data-testid="set-next"]');
      await page.click('[data-testid="now-shape"]');
      await check(page, `${vp.join('x')}-set`);
      const hit = await page.$eval('[data-testid="set-next"]', (e) => {
        const r = e.getBoundingClientRect();
        return [[r.left + 2, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.left + r.width / 2, r.bottom - 2]].map(([x, y]) => e.contains(document.elementFromPoint(x, y)));
      });
      assert.deepEqual(hit, [true, true, true], 'the sheet covers "Next song"');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
// The end of a song in a set: the row counts down to the next one, in the same row, with Stop.
for (const vp of [[320, 568], [375, 812], [844, 390], [1024, 500], [1024, 768], [1280, 800]])
  test(`${vp.join('x')}, the end of a song in a set: the countdown and Stop fit the row, and nothing moves`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, {}, vp[0] < 1000, '?set=demo');
    try {
      await page.waitForSelector('[data-testid="set-next"]');
      const before = await box(page, '[data-testid="set-next-row"]');
      const wide = vp[0] >= 1000;
      if (wide) await page.click('[data-testid="now-shape"]'); // the sheet opens at the right, near these buttons
      await show({ kind: 'ready' }, { ...ready(), status: 'ended', positionSec: AT });
      await page.waitForSelector('[data-testid="set-next-stop"]');
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/next-${vp.join('x')}.png` });
      assert.deepEqual(await box(page, '[data-testid="set-next-row"]'), before, 'the row changed size');
      const m = await page.evaluate(() => {
        const at = (id) => document.querySelector(`[data-testid="${id}"]`);
        const hit = (e) => { const r = e.getBoundingClientRect(); return [[r.left + 2, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 2, r.top + r.height / 2]].every(([x, y]) => e.contains(document.elementFromPoint(x, y))); };
        const size = (e) => { const r = e.getBoundingClientRect(); return Math.min(r.width, r.height); };
        const count = at('set-next-count');
        // The end card holds the count and the buttons; behind an open sheet the row still does.
        // With the card, "Next song" is the green button.
        const next = at('set-next') ?? at('transport-play');
        const row = (at('next-card') ?? at('set-next-row')).getBoundingClientRect();
        const c = count.getBoundingClientRect();
        return {
          nextSays: next.textContent.includes('Next song'),
          hits: [at('set-next-stop'), next].map(hit),
          sizes: [at('set-next-stop'), next].map(size),
          cut: count.scrollWidth > count.clientWidth,
          inside: c.top >= row.top && c.bottom <= row.bottom,
          title: at('set-next-text').getBoundingClientRect().width,
          scroll: document.documentElement.scrollWidth - innerWidth,
        };
      });
      assert.equal(m.nextSays, true, 'no way to start the next song now');
      assert.deepEqual(m.hits, [true, true], 'Stop or "Next song" is covered');
      assert.ok(m.sizes.every((n) => n >= 44), `targets ${m.sizes}`);
      assert.equal(m.cut, false, '"Starts in 5" is cut');
      assert.equal(m.inside, true, 'the count leaves its card');
      assert.ok(m.title >= 90, `only ${m.title}px for the song's name`);
      assert.ok(m.scroll <= 0, 'the page scrolls sideways');
      await page.click('[data-testid="set-next-stop"]');
      await page.waitForSelector('[data-testid="set-next-stop"]', { state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

for (const vp of [[375, 812], [1280, 800]])
  test(`${vp.join('x')}, the next song of a set is opened with a chord shape open: no step back undoes it`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, {}, vp[0] < 1000, '?set=demo');
    const went = async () => { await page.waitForTimeout(100); return page.evaluate(() => window.__went); };
    try {
      await page.waitForSelector('[data-testid="set-next"]');
      await page.click('[data-testid="now-shape"]');
      await show({ kind: 'ready' }, { ...ready(), status: 'ended', positionSec: AT });
      await page.waitForSelector('[data-testid="set-next-stop"]');
      await page.click('[data-testid="set-next"]'); // this tap closes the sheet as well
      const all = await went();
      assert.deepEqual(all.slice(-3), [-1, 'stepped', '/jobs/next-job?set=demo'], 'the sheet steps back first, then the page is opened');
      const n = all.length;
      // The menu, opened and closed while the next page is on its way.
      await page.click('[data-testid="player-more"]');
      await page.waitForSelector('#player-menu');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#player-menu', { state: 'detached' });
      assert.equal((await went()).length, n, 'the menu stepped back over the page that is opening');
      // After Stop, Back closes an open menu again instead of leaving the page.
      await page.click('[data-testid="set-next-stop"]');
      await page.click('[data-testid="player-more"]');
      await page.waitForSelector('#player-menu');
      await went();
      assert.equal(await page.evaluate(() => history.state?.sheetDepth), 1);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// UI audit 12-23 (29C, review R1 of #1109): the signed-out sign-up bar sits in the flow under the
// header on a computer. The sheet opens under it: never over the timeline, nor the bar's own buttons.
for (const [vp, search] of [[[1024, 625], ''], [[1024, 768], ''], [[1100, 800], ''], [[1200, 625], ''], [[1200, 720], ''], [[1280, 720], ''], [[1366, 625], ''], [[1366, 768], ''], [[1440, 900], ''], [[1920, 1080], ''], [[1024, 768], '?set=demo'], [[1200, 720], '?set=demo'], [[1280, 720], '?set=demo'], [[1280, 800], '?set=demo']])
  test(`${vp.join('x')}${search ? ', from a set list' : ''}, the sign-up bar showing: the sheet covers neither the timeline nor the bar's buttons`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, {}, false, search);
    try {
      if (search) await page.waitForSelector('[data-testid="set-next"]');
      await show({ kind: 'ready' }, { ...ready(), status: 'ended', positionSec: AT }, { signUpHref: '/login' });
      if (search) await page.click('[data-testid="set-next-stop"]'); // the bar waits while the next song is about to start
      await page.waitForSelector('[data-testid="player-signup"]');
      await page.click('[data-testid="now-shape"]');
      await check(page, `${vp.join('x')}-signup${search ? '-set' : ''}`);
      const sheet = await box(page, '[data-testid="shape-sheet"]');
      for (const sel of ['[data-testid="transport-seek"]', '[data-testid="transport-play"]', '[data-testid="player-signup-action"]', '[data-testid="player-signup-close"]', ...(search ? ['[data-testid="set-next"]'] : [])])
        assert.ok(!over(sheet, await box(page, sel)), `the sheet ${JSON.stringify(sheet)} covers ${sel}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
// Review R2 of #1109: the transport sits in another place on each side of 1024px; a resize across it
// keeps the keyboard focus on the same control (it fell to <body>).
for (const [from, to] of [[[1280, 800], [1000, 800]], [[1000, 800], [1280, 800]]])
  for (const id of ['transport-play', 'transport-seek'])
    test(`${from.join('x')} to ${to.join('x')}: ${id} keeps the focus`, async () => {
      const { ctx, page, errors } = await open(browser, built, from, {}, false);
      try {
        await page.focus(`[data-testid="${id}"]`);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), id);
        await page.setViewportSize({ width: to[0], height: to[1] });
        await page.waitForFunction((d) => document.querySelector('[data-testid="player"]')?.dataset.layout === d, to[0] >= 1024 ? 'desktop' : 'phone');
        await settle(page);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid ?? document.activeElement?.tagName), id);
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    });
// A real press moves the focus, which jsdom does not do: Space must still be Play and Pause.
for (const [w, h] of [[1280, 800], [999, 800]])
  test(`${w}x${h}, a mouse: Space plays and pauses after any click on a chord`, async () => {
    const { ctx, page, errors } = await open(browser, built, [w, h], {}, false);
    const paused = () => page.evaluate(() => window.__paused ?? 0);
    try {
      await page.click('[data-testid="now-shape"]');
      await page.click('[data-testid^="phone-slot-"][data-shape-tap]:not([data-current])');
      await page.click('[data-testid^="phone-slot-"][data-shape-tap]:not([data-current])');
      if (w >= 1024) {
        await page.keyboard.press('Space');
        assert.equal(await paused(), 1);
      }
      const n = await paused();
      await page.keyboard.press('Escape');
      await settle(page);
      assert.equal(await page.$('[data-testid="shape-sheet"]'), null);
      const ring = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
      assert.equal(ring, 'none', 'no ring around the whole chord area');
      await page.keyboard.press('Space');
      await settle(page);
      assert.equal(await paused(), n + 1);
      assert.equal(await page.$('[data-testid="shape-sheet"]'), null, 'Space opened it again');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
test.before(async () => {
  built = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
});
test.after(async () => {
  await browser?.close();
});

for (const vp of SIZES) {
  const tag = vp.join('x');
  const phone = vp[0] < 1000;
  test(`${tag}: a tap on a chord shows its shape, clear of what must stay in view`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp);
    const tap = (sel) => (phone ? page.tap(sel) : page.click(sel));
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/shape-${tag}-before.png` });
      const before = await box(page, '[data-testid="playhead-now-name"]');
      const hint = await page.$('[data-testid="shape-hint"]');
      assert.ok(hint, 'no hint before the first tap');
      const [hb, pb] = [await box(page, '[data-testid="shape-hint"]'), await box(page, '[data-testid="phone-position"]')];
      assert.ok(!over(hb, pb) && hb[2] <= vp[0] && hb[3] <= before[1] + 2, `the hint is in the way: ${hb} / ${pb}`);
      await tap('[data-testid="now-shape"]');
      await page.waitForSelector('[data-testid="shape-sheet"]');
      assert.equal(await page.$('[data-testid="shape-hint"]'), null, 'the hint outlives the first tap');
      const name = await page.textContent('[data-testid="playhead-now-name"]');
      assert.equal(await page.textContent('[data-testid="shape-name"]'), name);
      await check(page, `${tag}-guitar`);
      await tap('[data-testid="shape-tab-ukulele"]');
      await check(page, `${tag}-ukulele`);
      await tap('[data-testid="shape-tab-piano"]');
      await check(page, `${tag}-piano`);
      await tap('[data-testid="shape-follow"]');
      await check(page, `${tag}-piano-follow`);
      await tap('[data-testid="shape-tab-guitar"]');
      await check(page, `${tag}-guitar-follow`);
      assert.ok(await page.$('[data-testid="shape-next"]'), 'no next chord while following');
      await show({ kind: 'ready' }, playingAt(AT + 12));
      await check(page, `${tag}-follow-later`);
      assert.equal(await page.textContent('[data-testid="shape-name"]'), await page.textContent('[data-testid="playhead-now-name"]'));
      await show({ kind: 'ready' }, playingAt(AT));
      await tap('[data-testid="shape-close"]');
      await settle(page);
      assert.equal(await page.$('[data-testid="shape-sheet"]'), null);
      assert.deepEqual(await box(page, '[data-testid="playhead-now-name"]'), before, 'the chords did not go back');
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), phone ? 'now-shape' : 'player-harmony-track', 'focus did not go back to the chords');
      if (phone && vp[1] > 500) {
        const cell = '[data-testid^="phone-slot-"][data-shape-tap]';
        if (await page.$(cell)) {
          await tap(cell);
          await check(page, `${tag}-cell`);
          await page.touchscreen.tap(vp[0] / 2, 30); // the header: outside
          await settle(page);
          assert.equal(await page.$('[data-testid="shape-sheet"]'), null, 'a tap outside did not close it');
        }
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

  test(`${tag}: a drag is not a tap, and a count-in is never under the sheet`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp, { 'sl.play.countIn.v1': '1' });
    try {
      const n = await box(page, '[data-testid="now-shape"]');
      await page.mouse.move(n[0] + 5, n[1] + 10);
      await page.mouse.down();
      await page.mouse.move(n[0] + 60, n[1] + 14, { steps: 4 });
      await page.mouse.up();
      await settle(page);
      assert.equal(await page.$('[data-testid="shape-sheet"]'), null, 'a drag opened the sheet');
      await show({ kind: 'ready' }, playingAt(AT, { status: 'ready' }));
      await page.click('[data-testid="now-shape"]');
      await page.click('[data-testid="shape-play"]');
      await page.waitForSelector('[data-testid="count-in"]');
      await settle(page);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/shape-${tag}-count.png` });
      if (await page.$('[data-testid="shape-sheet"]')) assert.ok(!over(await box(page, '[data-testid="shape-sheet"]'), await box(page, '[data-testid="count-in"] > span')), 'the sheet hides the count');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

  test(`${tag}: a barre up the neck and a slash chord fit too`, async () => {
    const { ctx, page, errors, show } = await open(browser, built, vp);
    try {
      for (const [label, name] of [['F#:min', 'barre'], ['C#:hdim7/b7', 'slash'], ['C:min11', 'none']]) {
        await page.evaluate((l) => window.__relabel(l), label);
        await show({ kind: 'ready' }, playingAt(AT));
        await page.waitForSelector('[data-testid="now-shape"]');
        await (phone ? page.tap('[data-testid="now-shape"]') : page.click('[data-testid="now-shape"]'));
        await settle(page);
        if (name === 'none') {
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/shape-${tag}-none.png` });
          assert.match(await page.textContent('[data-testid="shape-view"]'), /No shape yet/);
          assert.equal(await page.$('[data-testid="shape-diagram"]'), null);
        } else await check(page, `${tag}-${name}`);
        if (name !== 'none') {
          // Every chord of this song is a barre: the capo pill, then the open shape it gives.
          const pill = '[data-testid="shape-capo"]';
          const cut = () => page.$eval('[data-testid="shape-name"]', (e) => e.scrollWidth - e.clientWidth);
          assert.equal(await cut(), 0, 'the chord name is cut beside the capo pill');
          assert.equal(await page.textContent(pill), name === 'barre' ? 'Easiest: Capo 2' : 'Easiest: Capo 4');
          await (phone ? page.tap(pill) : page.click(pill));
          await check(page, `${tag}-${name}-capo`);
          assert.equal(await page.getAttribute(pill, 'aria-pressed'), 'true');
          assert.equal(await cut(), 0, 'the chord name is cut beside the capo pill, capo on');
          if (name === 'barre') assert.equal(await page.textContent('[data-testid="shape-name"]'), 'Em');
        }
        await page.click('[data-testid="shape-close"]');
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

// Review R2 of PR 1135: the end of a demo hides the chord that opened the sheet, so focus goes to the chord area.
for (const vp of [[390, 844], [1280, 800]]) {
  test(`${vp.join('x')}: a shape left open when a demo ends, then closed by keyboard: focus is on the chord area, not on the page`, async () => {
    const { ctx, page, show } = await open(browser, built, vp);
    try {
      const over = { jobId: '9c5ba587-2222-4222-8222-222222222222', signUpHref: '/signup' };
      for (let t = AT - 16; t <= AT; t++) await show({ kind: 'ready' }, playingAt(t), over);
      await show({ kind: 'ready' }, { ...ready(), positionSec: AT }, over);
      await page.locator('[data-testid="now-shape"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="shape-sheet"]');
      await show({ kind: 'ready' }, { ...ready(), status: 'ended', positionSec: 210 }, over);
      await page.waitForSelector('[data-testid="player-demo-end"]');
      await page.locator('[data-testid="shape-close"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="shape-sheet"]', { state: 'detached' });
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid ?? document.activeElement?.tagName), 'player-harmony-track');
    } finally {
      await ctx.close();
    }
  });
}
