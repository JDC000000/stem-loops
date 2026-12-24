// REAL-BROWSER GATE: QA-68 + QA-73, every bar of the "All chords" sheet is a tap target, on every
// kind of screen: phones (upright and on their side), tablets both ways round, desktop.
//
// The sheet was a zoomable strip of chips as wide as their chords were long, and some of those were
// 2 to 4 px wide (#312 M-1). It is now a chord sheet: four bars to a line, and each bar is a button
// that goes to that bar (the song keeps playing, or stays paused). This gate renders the real PlayerView (real CSS, real chord
// loader), opens the sheet through the ⋯ menu, and measures EVERY bar with the layout engine:
//
//   * width and height >= 44px: a thumb on a phone that stands on a music stand;
//   * no two bars share a pixel, every bar is inside the sheet, nothing scrolls sideways;
//   * every bar of the song is there, with that bar's chords in it, read in the order they are heard
//     (a song without a beat to trust: every chord, one to a cell);
//   * one bar is marked, it is the bar being heard, and it is in view when the sheet opens;
//   * a real touchscreen tap on a bar lands on that bar, goes to that bar's start and leaves the
//     sheet open, and the mark follows the song there;
//   * Close can be reached without scrolling.
//
// It FAILS (never skips) when Chromium or the page is missing. Expected values come from the songs
// built HERE, never from the component's helpers. The app's own floor for small controls
// (src/components/tapTarget.ts) is checked against the literal 24 (brand floor, WCAG 2.5.8).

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
const MIN_BAR = 44; // a literal, not the component's own number
const AMBER = 'rgb(245, 158, 11)'; // --chord-now, as the browser reports it
const VIEWPORTS = [[320, 568], [360, 800], [390, 844], [844, 390], [768, 1024], [1024, 768], [1280, 800], [1440, 900]];

const FONT_DIR = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const FONT_CSS =
  [400, 500, 600, 700].map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(/font-${w}.woff2) format('woff2')}`).join('') +
  '[data-testid="chord-overlay"]{font-family:GateInter,sans-serif !important}';

// ---------------------------------------------------------------------------
// Songs (truth built here)
// ---------------------------------------------------------------------------
function songOf(bars, bpm) {
  const beat = 60 / bpm;
  const off = 0.5;
  const segs = [];
  let b = 0;
  for (const bar of bars)
    for (const [label, beats] of bar) {
      const s = off + b * beat;
      b += beats;
      const last = segs.at(-1);
      if (last && last.label === label) last.end_sec = off + b * beat;
      else segs.push({ start_sec: s, end_sec: off + b * beat, label, confidence: 1 });
    }
  return { segments: segs, grid: { beatSec: beat, anchorSec: off, measured: true }, durationSec: off + b * beat + 0.25 };
}
// The QA-01 progression (as in the #312 review): half-beat F and G between long chords.
const QA01 = [
  [['C:maj', 4]], [['A:min', 3.5], ['F:maj', 0.5]], [['G:maj', 4]], [['E:min', 2], ['C:maj', 1.5], ['G:maj', 0.5]],
  [['A:min', 0.5], ['F:maj', 3.5]], [['G:maj', 4]], [['C:maj', 2], ['F:maj', 2]], [['G:7', 4]],
];
// Dense, long names: bars of eight half-beat chords between plain bars.
const LONG = ['C#:hdim7/5', 'Bb:maj7/3', 'F#:min7/b7', 'Eb:sus4/b7', 'Ab:maj9', 'C#:min7', 'G:7/5', 'D:min'];
const DENSE = [
  LONG.map((l) => [l, 0.5]),
  [['C:maj', 1], ['F:maj', 1], ['G:maj', 1], ['A:min', 1]],
  [['E:min', 3.5], ['B:dim', 0.5]],
];
const SONGS = [
  { name: 'qa01', bars: Array.from({ length: 32 }, (_, i) => QA01[i % QA01.length]), bpm: 100 },
  { name: 'dense', bars: Array.from({ length: 33 }, (_, i) => DENSE[i % DENSE.length]), bpm: 120 },
  // Short: the whole sheet fits a tablet screen, so nothing may depend on it scrolling.
  { name: 'short', bars: Array.from({ length: 8 }, (_, i) => QA01[i % QA01.length]), bpm: 100 },
].map((s) => {
  const song = { ...s, ...songOf(s.bars, s.bpm) };
  const at = (bar) => song.grid.anchorSec + bar * 4 * song.grid.beatSec;
  // Two parts (the player calls them Section 1 and Section 2), so the sheet has headings between its lines.
  const sections = [
    { label: 'verse', name: 'Verse', startSec: 0, endSec: at(4) },
    { label: 'chorus', name: 'Chorus', startSec: at(4), endSec: song.durationSec },
  ];
  // What the sheet must draw. Eight chords in a bar are more than a bar can show, and thirteen chords
  // are too few to trust a beat by: those songs get no bars, their chords stand one to a cell.
  const inBars = s.name === 'qa01';
  const cells = inBars
    ? s.bars.map((b, i) => ({ start: at(i), names: b.map(([l]) => l) }))
    : song.segments.map((g) => ({ start: g.start_sec, names: [g.label] }));
  return { ...song, at, sections, cells, word: inBars ? 'Bar' : 'Chord' };
});

const snapAt = (song, positionSec) => ({
  status: 'playing',
  positionSec,
  durationSec: song.durationSec,
  stems: ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'].map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop: null,
  degraded: null,
  error: null,
});

// ---------------------------------------------------------------------------
// Harness (the same shape as chord-phone-view.test.mjs)
// ---------------------------------------------------------------------------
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
        window.__render = (snapshot) => root.render(React.createElement(PlayerView, {
          jobId: 'sheet-tap-gate', phase: { kind: 'ready' }, snapshot,
          sections: window.__sections, beatGrid: window.__grid,
          onPlay: noop, onPause: noop, onSeek: (sec) => window.__seeks.push(sec), onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
        window.__render(window.__snap);`,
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
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    logLevel: 'silent',
    plugins: [{
      name: 'stub-sentry',
      setup(b) {
        b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 's', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
      },
    }],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  return { js: js.text, css: nextCss(res) };
}

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

async function open(browser, built, [w, h], song, pos, chordMode = 'detailed') {
  // Phones and tablets are mobile; desktops are not, but get a touchscreen so a
  // real tap can be made (touch laptops exist, and the floor is the same).
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: w < 1200, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<link rel="stylesheet" href="/out.css"><style>${FONT_CSS}</style></head><body>` +
        '<main style="max-width:960px;margin:0 auto;padding:24px var(--sl-gutter,16px) 96px"><div id="root"></div></main>' +
        // Pinned to the DETAILED chord view (Phase A, D6): the gate
        // knows every detected chord of its songs. Simple is measured further down.
        `<script>try{localStorage.setItem("sl.play.chordMode.v1",${JSON.stringify(chordMode)})}catch(e){}</script>` +
        `<script>window.__snap=${JSON.stringify(snapAt(song, pos))};window.__grid=${JSON.stringify(song.grid)};window.__sections=${JSON.stringify(song.sections)};window.__seeks=[];</script>` +
        '<script>Promise.all([400,500,600,700].map(function(w){return document.fonts.load(w+" 16px GateInter")})).then(function(){var s=document.createElement("script");s.src="/out.js";document.body.appendChild(s)})</script>' +
        '</body></html>' });
    const fm = /^\/font-(\d+)\.woff2$/.exec(u.pathname);
    if (fm) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONT_DIR, `inter-latin-${fm[1]}-normal.woff2`)) });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ segments: song.segments }) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="phone-chords"]', { timeout: 30000 });
  await page.click('[data-testid="player-more"]');
  await page.click('#player-menu button:has-text("See all chords")');
  await page.waitForSelector('[data-testid="chart-sheet"] [data-testid^="sheet-bar-"]', { timeout: 30000 });
  await settle(page);
  return { ctx, page, errors };
}

/** Only the DOM and the layout engine. */
function measureSheet() {
  const sheet = document.querySelector('[data-testid="chart-sheet"]');
  const s = sheet.getBoundingClientRect();
  const bars = [...sheet.querySelectorAll('[data-testid^="sheet-bar-"]')].map((b) => {
    const r = b.getBoundingClientRect();
    return {
      id: b.dataset.testid, tag: b.tagName, label: b.getAttribute('aria-label') ?? '', current: b.getAttribute('aria-current') === 'true', edge: getComputedStyle(b).outlineStyle === 'none' ? '' : `${getComputedStyle(b).outlineWidth} ${getComputedStyle(b).outlineColor}`,
      names: [...b.children].map((c) => c.textContent), x: r.left, y: r.top, w: r.width, h: r.height,
    };
  });
  // Anything wider than the sheet makes it scroll sideways.
  let overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  for (let e = sheet.querySelector('[data-testid="chord-sheet"]'); e && e !== sheet.parentElement; e = e.parentElement) overflowX = Math.max(overflowX, e.scrollWidth - e.clientWidth);
  const close = [...sheet.querySelectorAll('button')].find((b) => /^close/i.test((b.getAttribute('aria-label') ?? b.textContent).trim()));
  const c = close?.getBoundingClientRect();
  return {
    sheet: { l: s.left, r: s.right, t: s.top, b: s.bottom }, vh: innerHeight, bars, overflowX,
    headings: [...sheet.querySelectorAll('[data-testid="chord-sheet"] h3')].map((h) => h.textContent),
    close: c ? { w: c.width, h: c.height, hit: close.contains(document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)) } : null,
  };
}

/** The letter and sign a detected chord starts with, as the sheet writes it. */
const rootOf = (harte) => harte.split(':')[0].replace('#', '\u266f').replace(/(?<=.)b/, '\u266d');

function check(m, song, pos, f, ctx, mode) {
  const { cells } = song;
  // Simple merges chords. In bars that never takes a bar away; one chord to a cell, it does.
  const merged = mode === 'simple' && song.word === 'Chord';
  if (merged ? !(m.bars.length >= 8 && m.bars.length < cells.length) : m.bars.length !== cells.length) f.push(`${m.bars.length} bars drawn, the song has ${cells.length} @ ${ctx}`);
  const part1 = cells.filter((c) => c.start < song.at(4) - 1e-6).length;
  for (const [i, b] of m.bars.entries()) {
    if (b.tag !== 'BUTTON') f.push(`${b.id} is a ${b.tag}, not a button @ ${ctx}`);
    if (b.w < MIN_BAR || b.h < MIN_BAR) f.push(`${b.id} is ${b.w.toFixed(1)}x${b.h.toFixed(1)}px < ${MIN_BAR} @ ${ctx}`);
    if (b.x < m.sheet.l - 0.5 || b.x + b.w > m.sheet.r + 0.5) f.push(`${b.id} spans ${b.x.toFixed(1)}-${(b.x + b.w).toFixed(1)}, outside the sheet @ ${ctx}`);
    if (merged) {
      if (b.names.length !== 1 || !/^Chord \d+, Section [12]: /.test(b.label)) f.push(`${b.id} shows ${b.names.join(' ')} and is called "${b.label}" @ ${ctx}`);
      continue;
    }
    // Its spoken name says where it is: bars and chords are counted inside their part.
    const [n, of, part] = i < part1 ? [i + 1, part1, 1] : [i + 1 - part1, cells.length - part1, 2];
    const place = song.word === 'Bar' ? `Bar ${n} of ${of}, Section ${part}: ` : `Chord ${n}, Section ${part}: `;
    if (!b.label.startsWith(place)) f.push(`${b.id} is called "${b.label}", want "${place}" @ ${ctx}`);
    const want = cells[i]?.names.map(rootOf) ?? [];
    const right = b.names.length === want.length && b.names.every((x, k) => x.startsWith(want[k]));
    if (mode === 'detailed' && !right) f.push(`${b.id} shows ${b.names.join(' ')}, the song plays ${want.join(' ')} @ ${ctx}`);
    if (mode === 'simple' && !(b.names.length >= 1 && b.names.length <= want.length)) f.push(`${b.id} shows ${b.names.length} chords in Simple, the song has ${want.length} @ ${ctx}`);
  }
  if (m.overflowX > 0.5) f.push(`the sheet scrolls sideways by ${m.overflowX.toFixed(1)}px @ ${ctx}`);
  for (let i = 0; i < m.bars.length; i++)
    for (let j = i + 1; j < m.bars.length; j++) {
      const [a, b] = [m.bars[i], m.bars[j]];
      const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ix > 0.01 && iy > 0.01) f.push(`${a.id} and ${b.id} overlap by ${ix.toFixed(1)}x${iy.toFixed(1)}px @ ${ctx}`);
    }
  // Read line by line, left to right, the bars are in the order they are heard.
  const reading = [...m.bars].sort((a, b) => (Math.abs(a.y - b.y) > 1 ? a.y - b.y : a.x - b.x));
  reading.forEach((b, i) => { if (b !== m.bars[i]) f.push(`${b.id} is read in place ${i + 1} @ ${ctx}`); });
  if (!(m.headings.length === 2 && /^Section 1 /.test(m.headings[0]) && /^Section 2 /.test(m.headings[1]))) f.push(`headings are ${JSON.stringify(m.headings)} @ ${ctx}`);
  if (!m.close) f.push(`no Close button @ ${ctx}`);
  else if (!m.close.hit || m.close.w < MIN_BAR || m.close.h < MIN_BAR) f.push(`Close is ${m.close.w}x${m.close.h}, reachable: ${m.close.hit} @ ${ctx}`);
  if (merged) {
    const marked = m.bars.filter((b) => b.current);
    if (marked.length !== 1) f.push(`${marked.length} bars are marked @ ${ctx}`);
    inView(m, marked, f, ctx);
  } else checkMark(m, song, pos, f, ctx);
}

const inView = (m, bars, f, ctx) => {
  for (const b of bars) if (b.y < m.sheet.t - 0.5 || b.y + b.h > Math.min(m.sheet.b, m.vh) + 0.5) f.push(`the marked bar is out of view (${b.y.toFixed(0)}-${(b.y + b.h).toFixed(0)} of ${m.vh}) @ ${ctx}`);
};

/** One bar is marked: the one being heard, all of it on the screen. */
function checkMark(m, song, pos, f, ctx) {
  const heard = `sheet-bar-${song.cells.findLastIndex((c) => c.start <= pos)}`;
  const marked = m.bars.filter((b) => b.current);
  if (marked.length !== 1 || marked[0].id !== heard) f.push(`marked ${marked.map((b) => b.id).join(', ') || 'nothing'}, heard ${heard} @ ${ctx}`);
  // The mark is the stage's: a 2px amber edge (--chord-now), on that bar alone.
  const edged = m.bars.filter((b) => b.edge === `2px ${AMBER}`);
  if (edged.length !== 1 || !edged[0].current) f.push(`the amber edge is on ${edged.map((b) => b.id).join(', ') || 'no bar'}; the marked bar has "${marked[0]?.edge}" @ ${ctx}`);
  inView(m, marked, f, ctx);
}

/** Tap bars for real: the tap lands on the bar it is on, and goes to that bar's start. */
async function tapBars(page, song, f, ctx) {
  for (const i of [1, Math.floor(song.cells.length / 2), song.cells.length - 1]) {
    const sel = `[data-testid="chart-sheet"] [data-testid="sheet-bar-${i}"]`;
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
    await settle(page);
    const p = await page.evaluate((s) => {
      window.__seeks.length = 0;
      const r = document.querySelector(s).getBoundingClientRect();
      const at = (x, y) => document.elementFromPoint(x, y)?.closest('[data-testid^="sheet-bar-"]')?.dataset.testid ?? null;
      const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
      return { x, y, hits: [at(x, y), at(r.left + 2, y), at(r.right - 2, y), at(x, r.top + 2), at(x, r.bottom - 2)] };
    }, sel);
    for (const h of p.hits) if (h !== `sheet-bar-${i}`) f.push(`a point inside sheet-bar-${i} lands on ${h} @ ${ctx}`);
    await page.touchscreen.tap(p.x, p.y);
    await settle(page);
    const seeks = await page.evaluate(() => [...window.__seeks]);
    if (seeks.length !== 1 || Math.abs(seeks[0] - song.cells[i].start) > 0.01) f.push(`tapping bar ${i + 1} went to ${JSON.stringify(seeks)}, it starts at ${song.cells[i].start.toFixed(3)} @ ${ctx}`);
    if (!(await page.locator('[data-testid="chart-sheet"]').isVisible())) return void f.push(`tapping bar ${i + 1} closed the sheet @ ${ctx}`);
    const pos = song.cells[i].start + 0.05;
    await page.evaluate((s) => window.__render(s), snapAt(song, pos));
    await settle(page);
    checkMark(await page.evaluate(measureSheet), song, pos, f, `${ctx} after a tap on bar ${i + 1}`);
  }
}

function fail(f) {
  if (f.length) assert.fail(`${f.length} finding(s):\n  ${f.slice(0, 40).join('\n  ')}${f.length > 40 ? `\n  ... and ${f.length - 40} more` : ''}`);
}

let browser;
let built;
test('Chromium launches and the real PlayerView bundles', async () => {
  built = await bundle();
  browser = await chromium.launch({ args: ['--font-render-hinting=none'] });
  assert.ok(browser.isConnected());
});

async function gate(vp, song, mode) {
  // Late in the song, in the middle of a chord: on a phone the sheet must scroll to it by itself.
  const pos = song.cells.at(-3).start + 0.1;
  const { ctx, page, errors } = await open(browser, built, vp, song, pos, mode);
  const f = [];
  try {
    const name = `${vp.join('x')} ${song.name} ${mode}`;
    check(await page.evaluate(measureSheet), song, pos, f, name, mode);
    if (mode === 'detailed') await tapBars(page, song, f, name);
    assert.deepEqual(errors, [], 'the page threw');
    fail(f);
  } finally {
    await ctx.close();
  }
}

for (const song of SONGS)
  for (const vp of VIEWPORTS)
    test(`QA-68/QA-73 every bar >= ${MIN_BAR}px and goes to its own start @ ${vp.join('x')}, ${song.name} (${song.bars.length} bars)`, () => gate(vp, song, 'detailed'));

// Review of #333 (M-2): the same in the DEFAULT "Simple" view, one viewport per class. Simple draws
// fewer chords in a bar, never fewer bars.
for (const song of SONGS.filter((s) => s.name !== 'short'))
  for (const vp of [[390, 844], [360, 800], [1024, 768], [1440, 900]])
    test(`M-2 Simple (default) every bar >= ${MIN_BAR}px @ ${vp.join('x')}, ${song.name}`, () => gate(vp, song, 'simple'));

test('QA-73: the app has ONE floor for small controls, and it is 24', async () => {
  const { MIN_TAP_PX } = await import(join(WEB, 'src/components/tapTarget.ts'));
  assert.equal(MIN_TAP_PX, 24);
});

test('teardown', async () => {
  await browser?.close();
});
