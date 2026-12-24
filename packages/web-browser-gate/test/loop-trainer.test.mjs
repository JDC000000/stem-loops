// REAL-BROWSER GATE (29C): "Speed up as I loop", its switch in the Speed sheet and the words on the Speed button.
//
// Mounts the real PlayerView over a stand-in engine (onLoop, onSpeed and onTrainerSpeed are applied to the
// snapshot it renders, as Player's engine wiring does) with the chorus looped, opens the Speed sheet,
// turns the switch on, and asserts at 320x568, 390x844, 844x390 and 1280x800:
//   * the switch is a >= 44px tall target with its name and its effect whole, inside the sheet, and the
//     sheet is inside the viewport with no horizontal overflow;
//   * turning it on sets 75%, the button says "75%" over "1 of 3", never cut, and it
//     does not move or grow: Loop beside it stays where it was;
//   * the button covers nothing, is covered by nothing and stays inside its row;
//   * the same after three loop wraps ("90%" over "1 of 3").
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
const SIZES = ['320x568', '390x844', '844x390', '1280x800'];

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

/** The Speed button: inside its row, over nothing, under nothing, its words whole. */
const PILL = () => {
  const pill = document.querySelector('[data-testid="transport-speed"]');
  if (!pill) return { missing: true };
  const row = pill.parentElement;
  const r = pill.getBoundingClientRect();
  const sibs = [...row.children].filter((e) => e !== pill).map((e) => e.getBoundingClientRect());
  const overlaps = sibs.filter((s) => s.left < r.right - 0.5 && r.left < s.right - 0.5 && s.top < r.bottom - 0.5 && r.top < s.bottom - 0.5).length;
  const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
  const state = pill.lastElementChild;
  const loop = document.querySelector('[data-testid="transport-loop"]').getBoundingClientRect();
  return {
    text: state.innerText, name: pill.firstElementChild.textContent, label: pill.getAttribute('aria-label'),
    // From the pill's edge to the first or last letter of either line.
    clear: Math.min(...[...pill.children].map((e) => { const g = document.createRange(); g.selectNodeContents(e); const w = g.getBoundingClientRect(); return Math.min(w.left - r.left, r.right - w.right); })), on: pill.dataset.state,
    rect: [r.left, r.top, r.right, r.bottom], loop: [loop.left, loop.right],
    vw: innerWidth, vh: innerHeight,
    overlaps,
    rowOverflow: row.scrollWidth - row.clientWidth,
    pillOverflow: Math.max(pill.scrollWidth - pill.clientWidth, state.scrollWidth - state.clientWidth),
    onTop: !!top && pill.contains(top),
    inRow: (() => { const b = row.getBoundingClientRect(); return r.left >= b.left - 0.5 && r.right <= b.right + 0.5; })(),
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
    await page.waitForSelector('[data-testid="transport-speed"]', { timeout: 30000 });
    const loop = await page.evaluate(() => window.__loop());
    assert.ok(loop, 'a loop is set');
    await page.evaluate((l) => window.__set({ positionSec: l.startSec + 1 }), loop);
    await frames(page);
    const pill0 = await page.evaluate(PILL);
    await page.click('[data-testid="transport-speed"]');
    await page.waitForSelector('[data-testid="loop-trainer-toggle"]');
    await page.waitForTimeout(300); // the sheet's opening move
    const sheet = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="speed-sheet"]');
      const m = el.getBoundingClientRect();
      const t = document.querySelector('[data-testid="loop-trainer-toggle"]');
      const r = t.getBoundingClientRect();
      const inside = (b) => b.left >= m.left - 0.5 && b.right <= m.right + 0.5 && b.top >= m.top - 0.5 && b.bottom <= m.bottom + 0.5;
      const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return {
        checked: t.getAttribute('aria-checked'), h: r.height,
        inside: [t, ...t.querySelectorAll('span')].every((e) => inside(e.getBoundingClientRect())),
        cut: [...t.querySelectorAll('span')].filter((e) => e.scrollWidth > e.clientWidth + 0.5 && getComputedStyle(e).overflow !== 'visible').length,
        inView: m.left >= -0.5 && m.top >= -0.5 && m.right <= innerWidth + 0.5 && m.bottom <= innerHeight + 0.5,
        overflowX: el.scrollWidth - el.clientWidth,
        onTop: !!top && t.contains(top),
        rates: [...el.querySelectorAll('[data-testid="speed-group"] button')].map((b) => b.textContent),
      };
    });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/loop-trainer-sheet-${vp}.png` });
    // The tap turns it on and closes the sheet, like a speed picked there.
    await page.click('[data-testid="loop-trainer-toggle"]');
    await page.waitForSelector('[data-testid="speed-sheet"]', { state: 'detached', timeout: 5000 });
    await frames(page);
    const pill1 = await page.evaluate(PILL);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/loop-trainer-pill-${vp}.png` });
    await page.click('[data-testid="transport-speed"]');
    sheet.after = await page.getAttribute('[data-testid="loop-trainer-toggle"]', 'aria-checked');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="speed-sheet"]', { state: 'detached', timeout: 5000 });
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
    return { sheet, pill0, pill1, pill2, live };
  } finally {
    await ctx.close();
  }
}

function checkPill(vp, p, before, rate) {
  assert.ok(!p.missing, `${vp}: no Speed button`);
  assert.deepEqual([p.name, p.text], [rate, '1 of 3'], `${vp}: two lines, like Loop`);
  assert.equal(p.label, `Speed ${rate}, 1 of 3`, `${vp}: its spoken name`);
  assert.ok(p.clear >= 8, `${vp}: only ${p.clear.toFixed(1)}px between its words and its edge`);
  assert.equal(p.on, 'on');
  const [l, t, r, b] = p.rect;
  assert.ok(l >= -0.5 && t >= -0.5 && r <= p.vw + 0.5 && b <= p.vh + 0.5, `${vp}: off-screen [${p.rect.map(Math.round)}]`);
  assert.deepEqual([p.rect, p.loop], [before.rect, before.loop], `${vp}: Speed or Loop moved`);
  assert.equal(p.overlaps, 0, `${vp}: it overlaps the buttons beside it`);
  assert.ok(p.rowOverflow <= 0, `${vp}: the row overflows by ${p.rowOverflow}px`);
  assert.ok(p.pillOverflow <= 0, `${vp}: its words are cut (${p.pillOverflow}px)`);
  assert.ok(p.inRow, `${vp}: it is outside its row`);
  assert.ok(p.onTop, `${vp}: something covers it`);
}

for (const vp of SIZES) {
  test(`${vp}: "Speed up as I loop" is a 44px switch in the Speed sheet; the climb fits the Speed button and moves nothing`, async () => {
    const m = await run(browser, built, vp);
    if (process.env.CHORD_GATE_LOG === '1') console.log(JSON.stringify({ vp, m }));
    assert.deepEqual([m.sheet.checked, m.sheet.after], ['false', 'true'], `${vp}: the switch turned on`);
    assert.ok(m.sheet.h >= 43.99, `${vp}: the switch is ${m.sheet.h}px tall`);
    assert.ok(m.sheet.inside, `${vp}: the switch or its words are outside the sheet`);
    assert.equal(m.sheet.cut, 0, `${vp}: its words are cut`);
    assert.ok(m.sheet.inView, `${vp}: the sheet is off-screen`);
    assert.ok(m.sheet.overflowX <= 0, `${vp}: horizontal overflow ${m.sheet.overflowX}`);
    assert.ok(m.sheet.onTop, `${vp}: something covers the switch`);
    assert.deepEqual(m.sheet.rates, ['100%', '90%', '75%']);
    checkPill(vp, m.pill1, m.pill0, '75%');
    checkPill(vp, m.pill2, m.pill0, '90%');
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
