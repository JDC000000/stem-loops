// REAL-BROWSER GATE: every chord name of the chord sheet fits its bar and can be read.
//
// The chord sheet ("All chords" in the player, and the chords of a shared song) draws the whole song,
// four bars to a line. apps/web/test/chord-sheet.test.mjs checks what is in it, in happy-dom, which has
// no layout engine: it cannot see a name that is cut off, broken in the middle, covered or unpainted.
// This file bundles the REAL components/ChordOverlay.tsx (view="chart") with the real CSS, feeds it
// chords through the REAL loader (GET .../play-chords -> signed_url -> JSON) in headless Chromium, at the
// widths the sheet really gets, and asks the browser where every chord name IS:
//
//   * FITS: each name's rendered text box is inside its bar, and no two names in a bar touch;
//   * WHOLE: the text is the full name (as many characters as the model gave), and it goes to a second
//     line only before its bass note or bracket ("C♯m7♭5" / "/G♯"), never inside a word;
//   * READABLE: 14 px or more, and at least 4.5:1 against its bar (every ancestor's opacity counted);
//   * PAINTED: two screenshots, one with the text paint switched off: every character changes pixels in
//     its own box, whatever could have hidden it;
//   * the bars themselves do not overlap and nothing makes the sheet scroll sideways.
//
// The data is not chosen by hand: a real 3:33 song (Detailed and Simple), the densest demo, a song in
// bars of up to four long names, and EVERY label the app's alphabet and the cross-layer Harte table can
// hold. It FAILS (never skips) when Chromium or the page is missing, and it asserts how many names it
// measured. scripts/prove-non-vacuous.mjs applies known-bad edits and watches each one turn it red.
//
// It replaces the gate of the zoom chart (chips on a time line, some too narrow for a name), and keeps
// its file name because the CI job "Chord chip fit (real Chromium)" and its docs point here.
//
// ENVIRONMENT (optional)
//   CHORD_GATE_SRC   path of an apps/web checkout to bundle (default: this one).
//   CHORD_GATE_LOG   set to 1 to print a line per pass on success as well.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LOG = process.env.CHORD_GATE_LOG === '1';

/** Layout is in 1/64 px units: above one unit, below two. Anything the browser can see is a failure. */
export const TOLERANCE_PX = 0.02;
export const MIN_FONT_PX = 14;
export const MIN_CONTRAST = 4.5;
/** Sheet widths: a 320 / 360 / 390 phone, a phone on its side (the player's drawer), a tablet, a computer. */
const WIDTHS = [288, 328, 358, 400, 720, 1088];
/** Under this the longest spellings cannot stay in one piece at 14 px; then, and only there, one may break inside. */
const WHOLE_WORDS_FROM = 328;

// The face the site ships, pinned: whether a name fits depends on the font, and the ambient one differs
// from machine to machine. Pinned on the root only, so a family set on a bar by mistake is still seen.
const FONT_DIR = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const WEIGHTS = [400, 500, 600, 700];
const FONT_CSS =
  WEIGHTS.map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(/font-${w}.woff2) format('woff2')}`).join('') +
  'body{font-family:GateInter,sans-serif !important}';
const PINNED_FAMILY = 'GateInter, sans-serif';

// ---------------------------------------------------------------------------
// DATA
// ---------------------------------------------------------------------------
const { decodeFactored, N_QUALITY, N_BASS, ROOT_N_INDEX } = await import(
  pathToFileURL(join(WEB, 'src/chord/alphabet.ts')).href
);

function alphabetLabels() {
  const out = new Set();
  for (let r = 0; r <= ROOT_N_INDEX; r++)
    for (let q = 0; q < N_QUALITY; q++)
      for (let b = 0; b < N_BASS; b++) {
        try {
          out.add(decodeFactored(r, q, b));
        } catch {
          // degenerate (root, quality, bass) combination: not a label
        }
      }
  const table = JSON.parse(
    readFileSync(join(WEB, '../../fixtures/contracts/harte-labels.json'), 'utf8'),
  );
  for (const row of table.labels) if (row.valid) out.add(row.label);
  out.add('N');
  out.add('X');
  return [...out].sort();
}

const REAL = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const LUCKY = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords/lucky-ticket.json'), 'utf8'));
const LABELS = alphabetLabels();
const song = (labels, sec) => ({ segments: labels.map((label, i) => ({ start_sec: i * sec, end_sec: (i + 1) * sec, label, confidence: 1 })) });
/** 32 bars at 120 BPM: one, two, three and four long names to a bar. */
const LONG = ['C#:hdim7/5', 'Bb:maj7/3', 'F#:min7/b7', 'Eb:sus4/b7', 'Ab:maj9', 'C#:min7', 'G:7/5', 'D:minmaj7'];
const CROWDED = (() => {
  const segments = [];
  let n = 0;
  for (let bar = 0; bar < 32; bar++) {
    const k = (bar % 4) + 1;
    const beats = k === 3 ? [2, 1, 1] : Array(k).fill(4 / k);
    let t = bar * 2;
    for (const b of beats) {
      segments.push({ start_sec: t, end_sec: t + b / 2, label: LONG[n++ % LONG.length], confidence: 1 });
      t += b / 2;
    }
  }
  return { segments };
})();
const DATASETS = [
  { name: 'a real 3:33 song, Detailed', payload: REAL, mode: 'sequence', names: REAL.segments.length, ink: true },
  { name: 'a real 3:33 song, Simple', payload: REAL, mode: 'sequence', simplify: true, ink: true },
  { name: 'Lucky Ticket in bars, Simple', payload: LUCKY, grid: { beatSec: 60 / LUCKY.bpm, anchorSec: LUCKY.sections[0].start_sec, measured: true }, mode: 'bars', simplify: true, ink: true },
  { name: 'up to four long names in a bar', payload: CROWDED, grid: { beatSec: 0.5, anchorSec: 0, measured: true }, mode: 'bars', names: 80, ink: true },
  { name: `every label there is (${LABELS.length})`, payload: song(LABELS, 1), mode: 'sequence', names: LABELS.length },
];

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------
async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ChordOverlay } from './src/components/ChordOverlay.tsx';
        import './src/app/globals.css';
        createRoot(document.getElementById('root')).render(
          React.createElement(ChordOverlay, { jobId: 'gate-job', view: 'chart', beatGrid: window.__grid, simplify: window.__simplify, positionSec: window.__pos, onJump: () => {} }),
        );
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'gate-entry.js',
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
  assert.ok(js, 'esbuild produced no JS for ChordOverlay');
  return { js: js.text, css: nextCss(res) };
}

async function open(ds, width) {
  const page = await browser.newPage({ viewport: { width: width + 32, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // A bar in the middle is being played, so the marked bar is measured too.
  const at = ds.payload.segments[ds.payload.segments.length >> 1].start_sec + 0.05;
  await page.route('http://gate.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="/out.css">' +
        `<style>${FONT_CSS}</style></head><body><main style="padding:16px"><div id="root" style="width:${width}px"></div></main>` +
        `<script>window.__grid=${JSON.stringify(ds.grid ?? null)};window.__simplify=${!!ds.simplify};window.__pos=${at};</script>` +
        `<script>Promise.all([${WEIGHTS}].map(function(w){return document.fonts.load(w+" 16px GateInter")})).then(function(){var s=document.createElement("script");s.src="/out.js";document.body.appendChild(s)})</script></body></html>` });
    const fm = /^\/font-(\d+)\.woff2$/.exec(u.pathname);
    if (fm) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONT_DIR, `inter-latin-${fm[1]}-normal.woff2`)) });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(ds.payload) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="chord-sheet"] [data-testid^="sheet-bar-"]', { timeout: 30000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return { page, errors };
}

/** Everything here is a question put to the layout engine. */
function measureInPage() {
  const sheet = document.querySelector('[data-testid="chord-sheet"]');
  const rgb = (c) => {
    const m = /rgba?\(([^)]*)\)/.exec(c);
    const p = m ? m[1].split(/[ ,/]+/).filter(Boolean).map(Number) : [0, 0, 0, 1];
    return p.length > 3 ? p : [...p, 1];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const lum = (c) => {
    const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const bars = [];
  const names = [];
  for (const bar of sheet.querySelectorAll('[data-testid^="sheet-bar-"]')) {
    const b = bar.getBoundingClientRect();
    bars.push({ id: bar.dataset.testid, l: b.left, r: b.right, t: b.top, b: b.bottom, current: bar.getAttribute('aria-current') === 'true' });
    const bcs = getComputedStyle(bar);
    let opacity = 1;
    for (let e = bar; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
    const bg = over(rgb(bcs.backgroundColor), rgb(getComputedStyle(document.body).backgroundColor));
    for (const el of bar.children) {
      const cs = getComputedStyle(el);
      const fill = rgb(cs.webkitTextFillColor);
      fill[3] *= opacity * Number(cs.opacity);
      const fg = over(fill, bg);
      const [hi, lo] = [lum(fg), lum(bg)].sort((a, c) => c - a);
      // Every character's own box, in order.
      const chars = [];
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let n = walk.nextNode(); n; n = walk.nextNode())
        for (let i = 0; i < n.data.length; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const r = range.getBoundingClientRect();
          chars.push({ ch: n.data[i], l: r.left, r: r.right, t: r.top, b: r.bottom });
        }
      names.push({ bar: bar.dataset.testid, text: el.textContent, shown: cs.visibility === 'visible' && cs.display !== 'none', fontPx: parseFloat(cs.fontSize), family: cs.fontFamily, contrast: (hi + 0.05) / (lo + 0.05), chars, bl: b.left, br: b.right, bt: b.top, bb: b.bottom });
    }
  }
  const de = document.documentElement;
  return { mode: sheet.dataset.mode, bars, names, sideways: Math.max(sheet.scrollWidth - sheet.clientWidth, de.scrollWidth - de.clientWidth) };
}

/** What is wrong with a measured sheet, in words. Pure: the self-test below feeds it bad ones. */
export function findings(m, { width }) {
  const f = [];
  for (const n of m.names) {
    const at = `"${n.text}" in ${n.bar}`;
    if (!n.shown || n.chars.length === 0 || n.chars.some((c) => c.r - c.l <= 0 || c.b - c.t <= 0)) { f.push(`${at} has no text box`); continue; }
    const l = Math.min(...n.chars.map((c) => c.l));
    const r = Math.max(...n.chars.map((c) => c.r));
    const t = Math.min(...n.chars.map((c) => c.t));
    const b = Math.max(...n.chars.map((c) => c.b));
    const out = Math.max(n.bl - l, r - n.br, n.bt - t, b - n.bb);
    if (out > TOLERANCE_PX) f.push(`${at} sticks out of its bar by ${out.toFixed(2)}px`);
    if (n.fontPx < MIN_FONT_PX) f.push(`${at} is ${n.fontPx}px`);
    if (n.family !== PINNED_FAMILY) f.push(`${at} is set in ${n.family}, not the page's font`);
    if (n.contrast < MIN_CONTRAST) f.push(`${at} is ${n.contrast.toFixed(2)}:1 on its bar`);
    if (width >= WHOLE_WORDS_FROM)
      for (let i = 1; i < n.chars.length; i++)
        if (n.chars[i].t - n.chars[i - 1].t > n.fontPx / 2 && !/[/(]/.test(n.chars[i].ch)) f.push(`${at} breaks inside a word, before "${n.chars[i].ch}"`);
    n.box = { l, r, t, b };
  }
  const hit = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > TOLERANCE_PX && Math.min(a.b, b.b) - Math.max(a.t, b.t) > TOLERANCE_PX;
  const inBar = Map.groupBy(m.names.filter((n) => n.box), (n) => n.bar);
  for (const ns of inBar.values())
    for (let i = 0; i < ns.length; i++)
      for (let j = i + 1; j < ns.length; j++) {
        // Line by line: two names may share a bar's height, never the same spot.
        if (ns[i].chars.some((a) => ns[j].chars.some((c) => Math.min(a.r, c.r) - Math.max(a.l, c.l) > TOLERANCE_PX && Math.min(a.b, c.b) - Math.max(a.t, c.t) > 2))) f.push(`"${ns[i].text}" and "${ns[j].text}" are drawn over each other in ${ns[i].bar}`);
      }
  // Bars come in reading order: one can only touch the next seven (eight across).
  for (let i = 0; i < m.bars.length; i++)
    for (let j = i + 1; j <= i + 8 && j < m.bars.length; j++) if (hit(m.bars[i], m.bars[j])) f.push(`${m.bars[i].id} and ${m.bars[j].id} overlap`);
  if (m.sideways > 0) f.push(`the sheet scrolls sideways by ${m.sideways}px`);
  return f;
}

/** Characters that change no pixel in their own box when the text paint goes off: not on screen. */
async function unpainted(page, helper, names) {
  const shot = async () => (await page.screenshot({ fullPage: true, animations: 'disabled' })).toString('base64');
  const a = await shot();
  await page.addStyleTag({ content: '[data-testid^="sheet-bar-"] *{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important}' });
  const b = await shot();
  const boxes = names.flatMap((n) => n.chars.map((c) => ({ of: `"${c.ch}" of "${n.text}" in ${n.bar}`, l: c.l, t: c.t, w: c.r - c.l, h: c.b - c.t })));
  return helper.evaluate(async ({ a, b, boxes }) => {
    const load = async (b64) => {
      const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const cx = new OffscreenCanvas(bm.width, bm.height).getContext('2d', { willReadFrequently: true });
      cx.drawImage(bm, 0, 0);
      return cx.getImageData(0, 0, bm.width, bm.height);
    };
    const [A, B] = [await load(a), await load(b)];
    return boxes.filter((x) => {
      for (let y = Math.floor(x.t); y < x.t + x.h; y++)
        for (let q = Math.floor(x.l); q < x.l + x.w; q++) {
          const i = (y * A.width + q) * 4;
          if (Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]) > 24) return false;
        }
      return true;
    }).map((x) => x.of);
  }, { a, b, boxes });
}

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------
let browser;
let built;

test('Chromium launches and the real ChordOverlay bundles', async () => {
  built = await bundle();
  browser = await chromium.launch({ args: ['--font-render-hinting=none', '--enable-font-subpixel-positioning'] });
  assert.ok(browser.isConnected(), 'chromium did not launch');
});

for (const ds of DATASETS)
  for (const width of WIDTHS)
    test(`chord sheet ${width}px wide, ${ds.name}: every name fits, whole, readable`, async () => {
      assert.ok(browser && built, 'setup test did not run or failed');
      const { page, errors } = await open(ds, width);
      try {
        const m = await page.evaluate(measureInPage);
        const f = findings(m, { width });
        // "0 clipped" must not come from "0 looked at".
        if (m.mode !== ds.mode) f.push(`the gate did not look at the dataset: mode ${m.mode}, want ${ds.mode}`);
        if (m.names.length < (ds.names ?? 40)) f.push(`the gate did not look at the dataset: ${m.names.length} names, want ${ds.names ?? 40} or more`);
        if (m.bars.filter((b) => b.current).length !== 1) f.push(`${m.bars.filter((b) => b.current).length} bars are marked as playing`);
        if (ds.ink) {
          const helper = await browser.newPage();
          for (const u of await unpainted(page, helper, m.names)) f.push(`${u} is not painted`);
          await helper.close();
        }
        if (LOG) console.log(`# ${width}px ${ds.name}: ${m.names.length} names in ${m.bars.length} bars, tallest bar ${Math.max(...m.bars.map((b) => b.b - b.t)).toFixed(0)}px`);
        assert.deepEqual(errors, [], 'the page threw');
        if (f.length) assert.fail(`GATE-FAIL ${f.length} finding(s):\n${f.slice(0, 20).map((x) => `  ${x}`).join('\n')}`);
      } finally {
        await page.close();
      }
    });

test('the checks themselves: each kind of bad sheet is found, a good one is not', () => {
  const chars = (text, l = 10, t = 10, breakAt = -1) => [...text].map((ch, i) => (breakAt >= 0 && i >= breakAt ? { ch, l: l + (i - breakAt) * 8, r: l + (i - breakAt + 1) * 8, t: t + 18, b: t + 34 } : { ch, l: l + i * 8, r: l + (i + 1) * 8, t, b: t + 16 }));
  const name = (o = {}) => ({ bar: 'sheet-bar-0', text: 'Am7/G', shown: true, fontPx: 14, family: PINNED_FAMILY, contrast: 10, chars: chars('Am7/G'), bl: 0, br: 80, bt: 0, bb: 48, ...o });
  const bar = (o = {}) => ({ id: 'sheet-bar-0', l: 0, r: 80, t: 0, b: 48, ...o });
  const run = (names, bars = [bar()], sideways = 0, width = 390) => findings({ names, bars, sideways }, { width });
  assert.deepEqual(run([name()]), []);
  assert.deepEqual(run([name({ chars: chars('Am7/G', 10, 6, 3) })]), [], 'a break before the bass note is fine');
  const one = (re, ...a) => { const f = run(...a); assert.equal(f.length, 1, f.join('; ')); assert.match(f[0], re); };
  one(/sticks out of its bar by 10\.00px/, [name({ br: 40 })]);
  one(/sticks out/, [name({ bb: 20 })]);
  one(/is 13px/, [name({ fontPx: 13 })]);
  one(/not the page's font/, [name({ family: 'monospace' })]);
  one(/is 3\.00:1/, [name({ contrast: 3 })]);
  one(/breaks inside a word, before "7"/, [name({ chars: chars('Am7/G', 10, 6, 2) })]);
  assert.deepEqual(run([name({ chars: chars('Am7/G', 10, 6, 2) })], [bar()], 0, 288), [], 'the narrowest phone may break a word');
  one(/no text box/, [name({ shown: false })]);
  one(/no text box/, [name({ chars: [] })]);
  one(/drawn over each other/, [name(), name({ text: 'F', chars: chars('F', 20) })]);
  one(/overlap/, [name()], [bar(), bar({ id: 'sheet-bar-1', l: 70, r: 150 })]);
  one(/sideways by 3px/, [name()], [bar()], 3);
});

test('teardown', async () => {
  await browser?.close();
});
