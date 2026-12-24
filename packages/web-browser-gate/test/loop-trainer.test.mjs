// REAL-BROWSER GATE (29C): the loop trainer's ⋯ menu toggle and its transport pill.
//
// Mounts the real PlayerView over a stand-in engine (onLoop, onSpeed and onTrainerSpeed are applied to the
// snapshot it renders, as Player's engine wiring does) with the chorus looped, opens the ⋯ menu,
// turns "Loop trainer" on, and asserts at 390x844 and 1280x800:
//   * the toggle is a >= 44px tall target, wholly inside the menu, and the menu itself is inside
//     the viewport with no horizontal overflow; the muted line under it is one line, inside the menu;
//   * turning it on sets 75% and the transport pill reads "75% · 1/3";
//   * with the menu closed, the pill fits its row: inside the transport, no overlap with the two
//     times beside it, the row does not overflow, and the pill is the topmost element at its centre;
//   * the same after three loop wraps ("90% · 1/3").
// Screenshots go to LOOP_TRAINER_SHOTS when set. It FAILS (does not skip) when Chromium or the page is missing.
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
const SHOTS = process.env.LOOP_TRAINER_SHOTS ?? null;
const SLUG = 'lucky-ticket';
const FIX = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${SLUG}.json`), 'utf8'));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SIZES = ['390x844', '1280x800'];

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import { deriveSections, beatGridFromLoops } from './src/lib/play/sections.ts';
        import './src/app/globals.css';
        const noop = () => {};
        const root = createRoot(document.getElementById('root'));
        function Rig({ o }) {
          const sections = React.useMemo(() => deriveSections(o.rows, { durationSec: o.snap.durationSec }), []);
          const [snap, setSnap] = React.useState({ ...o.snap, loop: sections[o.loopIndex] ?? null });
          window.__set = (over) => setSnap((s) => ({ ...s, ...over }));
          window.__loop = () => snap.loop;
          return React.createElement(PlayerView, {
            jobId: 'gate-' + o.slug, phase: { kind: 'ready' }, snapshot: snap,
            sections, beatGrid: beatGridFromLoops(o.rows), lightAudio: true,
            onSpeed: (r) => setSnap((s) => ({ ...s, playbackRate: r })),
            onTrainerSpeed: (r) => setSnap((s) => ({ ...s, playbackRate: r })),
            onLoop: (r) => setSnap((s) => ({ ...s, loop: r })),
            onSeek: (p) => setSnap((s) => ({ ...s, positionSec: p })),
            bpm: o.meta.bpm, musicalKey: o.meta.key, title: o.meta.title, artist: o.meta.artist,
            onPlay: noop, onPause: noop, onGain: noop, onMute: noop, onSolo: noop,
          });
        }
        window.__mount = (o) => root.render(React.createElement(Rig, { o }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'loop-trainer-entry.js',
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

const payload = { key: null, provider: 'klangio', provider_version: 'demo', duration_sec: FIX.duration_sec, model_ms: 1, segments: FIX.segments.map((s) => ({ ...s, confidence: 1 })) };
const rows = FIX.sections.map((s) => ({ section_label: s.label, start_sec: s.start_sec, end_sec: s.end_sec, bpm: FIX.bpm }));
const snap = { status: 'playing', positionSec: 0, durationSec: FIX.duration_sec, stems: STEMS.map((n) => ({ name: n, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })), loop: null, degraded: null, error: null, playbackRate: 1 };

const frames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/** The pill: inside the transport, no overlap with the times beside it, the row not overflowing, on top at its centre. */
const PILL = () => {
  const pill = document.querySelector('[data-testid="transport-speed"]');
  if (!pill) return { missing: true };
  const row = pill.parentElement;
  const tr = pill.closest('[data-testid="player"]').querySelector('[data-testid="transport-play"]').closest('section, div[class]');
  const r = pill.getBoundingClientRect();
  const sibs = [...row.children].filter((e) => e !== pill).map((e) => e.getBoundingClientRect());
  const overlaps = sibs.filter((s) => s.left < r.right - 0.5 && r.left < s.right - 0.5 && s.top < r.bottom - 0.5 && r.top < s.bottom - 0.5).length;
  const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
  return {
    text: pill.textContent.replace(/^Speed /, ''),
    rect: [r.left, r.top, r.right, r.bottom],
    vw: innerWidth, vh: innerHeight,
    overlaps,
    rowOverflow: row.scrollWidth - row.clientWidth,
    pillOverflow: pill.scrollWidth - pill.clientWidth,
    onTop: !!top && pill.contains(top),
    inRow: (() => { const b = row.getBoundingClientRect(); return r.left >= b.left - 0.5 && r.right <= b.right + 0.5; })(),
    tr: !!tr,
  };
};

async function run(browser, built, vp) {
  const [width, height] = vp.split('x').map(Number);
  const desktop = width >= 1000;
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: !desktop, hasTouch: !desktop });
  await ctx.addInitScript(() => localStorage.setItem('sl.play.sectionHintSeen.v1', '1'));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/jobs/gate-${SLUG}/play-chords`) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
    return route.fulfill({ status: 404, body: '' });
  });
  try {
    await page.goto('http://gate.test/');
    await page.waitForFunction(() => typeof window.__mount === 'function', null, { timeout: 30000 });
    // Loop the second part (a chorus-length region).
    await page.evaluate((o) => window.__mount(o), { slug: SLUG, rows, snap, loopIndex: 1, meta: { title: 'Lucky Ticket', artist: 'The Royal Sundowners', bpm: 102, key: 'A major' } });
    await page.waitForSelector('[data-testid="player-more"]', { timeout: 30000 });
    const loop = await page.evaluate(() => window.__loop());
    assert.ok(loop, 'a loop is set');
    await page.evaluate((l) => window.__set({ positionSec: l.startSec + 1 }), loop);
    await page.click('[data-testid="player-more"]');
    await page.waitForSelector('[data-testid="loop-trainer-toggle"]');
    await page.click('[data-testid="loop-trainer-toggle"]');
    await frames(page);
    const menu = await page.evaluate(() => {
      const m = document.getElementById('player-menu').getBoundingClientRect();
      const menuEl = document.getElementById('player-menu');
      const t = document.querySelector('[data-testid="loop-trainer-toggle"]');
      const r = t.getBoundingClientRect();
      const n = document.getElementById('player-loop-trainer-note').getBoundingClientRect();
      const inside = (b) => b.left >= m.left - 0.5 && b.right <= m.right + 0.5 && b.top >= m.top - 0.5 && b.bottom <= m.bottom + 0.5;
      const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return {
        pressed: t.getAttribute('aria-pressed'), h: r.height, w: r.width,
        toggleInside: inside(r), noteInside: inside(n), noteH: n.height,
        menuInView: m.left >= -0.5 && m.top >= -0.5 && m.right <= innerWidth + 0.5 && m.bottom <= innerHeight + 0.5,
        menuOverflowX: menuEl.scrollWidth - menuEl.clientWidth,
        toggleOverflowX: t.scrollWidth - t.clientWidth,
        onTop: !!top && t.contains(top),
      };
    });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/loop-trainer-menu-${vp}.png` });
    // Close the menu; the pill in the transport.
    await page.keyboard.press('Escape');
    await frames(page);
    if (await page.$('#player-menu')) await page.click('[data-testid="player-more"]');
    await page.waitForSelector('#player-menu', { state: 'detached', timeout: 5000 });
    const pill1 = await page.evaluate(PILL);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/loop-trainer-pill-${vp}.png` });
    // Three loop wraps: up to 90%.
    for (let i = 0; i < 3; i++) {
      await page.evaluate((l) => window.__set({ positionSec: l.endSec - 0.1 }), loop);
      await frames(page);
      await page.evaluate((l) => window.__set({ positionSec: l.startSec + 0.05 }), loop);
      await frames(page);
    }
    const pill2 = await page.evaluate(PILL);
    const live = await page.evaluate(() => document.querySelector('[data-testid="loop-trainer-live"]').textContent);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/loop-trainer-pill-90-${vp}.png` });
    assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
    return { menu, pill1, pill2, live };
  } finally {
    await ctx.close();
  }
}

function checkPill(vp, p, text) {
  assert.ok(!p.missing, `${vp}: no speed pill`);
  assert.equal(p.text, text, `${vp}: pill text`);
  const [l, t, r, b] = p.rect;
  assert.ok(l >= -0.5 && t >= -0.5 && r <= p.vw + 0.5 && b <= p.vh + 0.5, `${vp}: pill off-screen [${p.rect.map(Math.round)}]`);
  assert.equal(p.overlaps, 0, `${vp}: the pill overlaps the times beside it`);
  assert.ok(p.rowOverflow <= 0, `${vp}: the times row overflows by ${p.rowOverflow}px`);
  assert.ok(p.pillOverflow <= 0, `${vp}: the pill text is cut (${p.pillOverflow}px)`);
  assert.ok(p.inRow, `${vp}: the pill is outside its row`);
  assert.ok(p.onTop, `${vp}: something covers the pill`);
}

for (const vp of SIZES) {
  test(`${vp}: the Loop trainer toggle is a 44px target inside the ⋯ menu; the pill "75% · 1/3" fits the transport row`, async () => {
    const m = await run(browser, built, vp);
    if (process.env.CHORD_GATE_LOG === '1') console.log(JSON.stringify({ vp, m }));
    assert.equal(m.menu.pressed, 'true', `${vp}: the toggle turned on`);
    assert.ok(m.menu.h >= 43.99, `${vp}: the toggle is ${m.menu.h}px tall`);
    assert.ok(m.menu.toggleInside, `${vp}: the toggle is outside the menu`);
    assert.ok(m.menu.noteInside, `${vp}: the note line is outside the menu`);
    assert.ok(m.menu.noteH <= 20, `${vp}: the note is not one line (${m.menu.noteH}px)`);
    assert.ok(m.menu.menuInView, `${vp}: the menu is off-screen`);
    assert.ok(m.menu.menuOverflowX <= 0 && m.menu.toggleOverflowX <= 0, `${vp}: horizontal overflow (menu ${m.menu.menuOverflowX}, toggle ${m.menu.toggleOverflowX})`);
    assert.ok(m.menu.onTop, `${vp}: something covers the toggle`);
    checkPill(vp, m.pill1, '75% · 1/3');
    checkPill(vp, m.pill2, '90% · 1/3');
    assert.equal(m.live, 'Up to 90%');
  });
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
