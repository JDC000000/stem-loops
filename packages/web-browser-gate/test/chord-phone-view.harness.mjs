// Shared harness for the chord-phone-view*.test.mjs gates (s29a CI speed).
//
// Moved VERBATIM out of chord-phone-view.test.mjs when that file was split along
// its loop groups so `node --test` can run the groups as separate files in
// parallel: fixture truth, the spellings, the page harness, the in-page
// measurement and the checks. This file is not a test file (no .test.mjs), so
// `node --test test/*.test.mjs` never runs it on its own. Each
// chord-phone-view*.test.mjs launches its own Chromium (its first test) and
// closes it (its last test), exactly as the single file did.
//
// The split, and what each file runs (the header of each file repeats it):
//   chord-phone-view.test.mjs            fixture sweep, loop, gap, no grid, 2+2 bars,
//                                        long names, QA-01, meter, bar total, A-03,
//                                        F-8, squeeze, degrade order
//   chord-phone-view-demo.test.mjs       3 demos x 2 views x 2 phones, every 0.37 s
//   chord-phone-view-stage-460.test.mjs  stage 460px, 3 demos x 2 views x 2 phones
//   chord-phone-view-stage-420.test.mjs  stage 420px, 3 demos x 2 views x 2 phones
//   chord-phone-view-small-a.test.mjs    pills + strip + hint @ 390x844, 360x800
//   chord-phone-view-small-b.test.mjs    pills + strip + hint @ 375x667, 390x664
// SPELL / SPOKEN: the "long names" test (in chord-phone-view.test.mjs) adds its
// long labels to these objects, as it always did. It stays in the same file, in
// the same order, as every test that ran after it and calls checkSlots, and the
// other files never call checkSlots or spell, so no test sees a different table.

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
const NOW_MIN_PX = 24;
const NAME_MIN_PX = 14;
const TEXT_CONTRAST = 4.5;
const NONTEXT_CONTRAST = 3;

const FONT_DIR = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const FONT_CSS =
  [400, 500, 600, 700].map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(/font-${w}.woff2) format('woff2')}`).join('') +
  '[data-testid="chord-overlay"]{font-family:GateInter,sans-serif !important}';

// ---------------------------------------------------------------------------
// Fixture truth (independent of the component)
// ---------------------------------------------------------------------------
const FIX = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-4m-two-chord-bars.json'), 'utf8'));
const F = FIX._fixture;
const BEAT = 60 / F.bpm;
const BAR = 4 * BEAT;
const DOWN = F.first_downbeat_sec;
const GRID = { beatSec: BEAT, anchorSec: F.anchor_sec, measured: true };
// The planted sections are intro, verse, chorus, verse, chorus, bridge, chorus,
// outro. D2 (Jon 2026-11-21): the player names them neutrally by position and
// never shows the worker's labels, so these are the names the gate expects.
const NAMES = ['Section 1', 'Section 2', 'Section 3', 'Section 4', 'Section 5', 'Section 6', 'Section 7', 'Section 8'];
const CHORUS_2 = 4; // the planted second chorus
const BRIDGE = 5;
// Section i's true first bar: its worker start is one beat before the downbeat (intro: the first downbeat).
const SEC_FIRST_BAR = F.sections.map((s, i) => (i === 0 ? 0 : Math.round((s.startSec + BEAT - DOWN) / BAR)));
const SEC_BARS = SEC_FIRST_BAR.map((b, i) => (i + 1 < SEC_FIRST_BAR.length ? SEC_FIRST_BAR[i + 1] : F.bars) - b);

// Independent lead-sheet spelling for the labels this fixture uses: what is
// PAINTED (guitarist notation with the ♭/♯ glyphs, design v1.4 P1.5) and what
// is SPOKEN (the accessible name says "flat"/"sharp" in words).
const SPELL = {
  'C:maj': 'C', 'G:maj': 'G', 'A:min': 'Am', 'F:maj': 'F', 'A:min7': 'Am7', 'D:min7': 'Dm7', 'G:7': 'G7', 'E:min7': 'Em7',
  'C:maj/3': 'C/E', 'E:min': 'Em', 'Bb:maj': 'B\u266d', 'G:maj/3': 'G/B', 'C#:hdim7/5': 'C\u266fm7\u266d5/G\u266f', N: 'N.C.',
};
const SPOKEN = {
  'C:maj': 'C', 'G:maj': 'G', 'A:min': 'A minor', 'F:maj': 'F', 'A:min7': 'A minor 7', 'D:min7': 'D minor 7', 'G:7': 'G 7',
  'E:min7': 'E minor 7', 'C:maj/3': 'C over E', 'E:min': 'E minor', 'Bb:maj': 'B flat', 'G:maj/3': 'G over B',
  'C#:hdim7/5': 'C sharp minor 7 flat 5 over G sharp', N: 'No chord',
};
const speak = (l) => {
  assert.ok(l in SPOKEN, `test has no spoken name for ${l}`);
  return SPOKEN[l];
};
const spell = (l) => {
  assert.ok(l in SPELL, `test has no spelling for ${l}`);
  return SPELL[l];
};

function truthAt(t, segs = FIX.segments) {
  const k = Math.floor((t - DOWN) / BAR + 1e-9);
  const sec = SEC_FIRST_BAR.findLastIndex((b) => b <= k);
  const inSec = k - SEC_FIRST_BAR[sec];
  const heard = segs.find((s) => s.start_sec <= t && t < s.end_sec) ?? null;
  const nxt = segs.find((s) => s.start_sec > t && s.label !== 'N' && (!heard || s.label !== heard.label)) ?? null;
  const lineFirst = SEC_FIRST_BAR[sec] + 4 * Math.floor(inSec / 4);
  const lineLast = Math.min(lineFirst + 3, SEC_FIRST_BAR[sec] + SEC_BARS[sec] - 1);
  const nextLineFirst = lineLast + 1 < F.bars ? lineLast + 1 : null;
  return {
    k,
    label: `${NAMES[sec]} · bar ${inSec + 1}/${SEC_BARS[sec]}`,
    beat: Math.floor((t - (DOWN + k * BAR)) / BEAT + 1e-9) + 1,
    heard,
    next: nxt,
    count: nxt ? Math.max(1, Math.ceil((nxt.start_sec - t) / BEAT - 0.05)) : null,
    lineBars: Array.from({ length: lineLast - lineFirst + 1 }, (_, i) => barTag(lineFirst + i)),
    nextLineFirst: nextLineFirst === null ? null : barTag(nextLineFirst),
  };
}
function barTag(k) {
  const sec = SEC_FIRST_BAR.findLastIndex((b) => b <= k);
  // The bar's chords in order: every segment holding at least half a beat of it.
  const bs = DOWN + k * BAR;
  const chords = FIX.segments
    .filter((s) => Math.min(s.end_sec, bs + BAR) - Math.max(s.start_sec, bs) >= 0.5 * BEAT)
    .map((s) => speak(s.label));
  return `Bar ${k - SEC_FIRST_BAR[sec] + 1} of ${SEC_BARS[sec]}, ${NAMES[sec]}: ${chords.join(', ')}`;
}

const snapAt = (positionSec, loop = null, degraded = null) => ({
  status: 'playing',
  positionSec,
  durationSec: FIX.duration_sec,
  stems: ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'].map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop,
  degraded,
  error: null,
});

// ---------------------------------------------------------------------------
// Harness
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
          jobId: 'phone-gate', phase: { kind: 'ready' }, snapshot,
          sections: window.__sections, beatGrid: window.__grid,
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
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

async function open(browser, built, [w, h], { pos, grid = GRID, sections = F.sections, payload = FIX, loop = null, degraded = null, chordMode = 'detailed', stageH = null }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<link rel="stylesheet" href="/out.css"><style>${FONT_CSS}${stageH ? `[data-testid="player"] [class*="stage"]{flex:0 0 ${stageH}px !important;height:${stageH}px !important;min-height:0 !important;box-sizing:border-box}` : ''}</style></head><body>` +
        '<main style="max-width:960px;margin:0 auto;padding:24px var(--sl-gutter,16px) 96px"><div id="root"></div></main>' +
        // The chord view (Phase A, D6). The sweeps below check the DETECTED segments, so
        // they pin Detailed; the Simple test passes 'simple' (the app's default).
        `<script>try{localStorage.setItem("sl.play.chordMode.v1",${JSON.stringify(chordMode)})}catch(e){}</script>` +
        `<script>window.__snap=${JSON.stringify(snapAt(pos, loop, degraded))};window.__sections=${JSON.stringify(sections)};window.__grid=${JSON.stringify(grid)};</script>` +
        '<script>Promise.all([400,500,600,700].map(function(w){return document.fonts.load(w+" 16px GateInter")})).then(function(){var s=document.createElement("script");s.src="/out.js";document.body.appendChild(s)})</script>' +
        '</body></html>' });
    const fm = /^\/font-(\d+)\.woff2$/.exec(u.pathname);
    if (fm) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONT_DIR, `inter-latin-${fm[1]}-normal.woff2`)) });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="phone-chords"]', { timeout: 30000 });
  await settle(page);
  return { ctx, page, errors };
}

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
async function moveTo(page, pos, loop = null, degraded = null) {
  await page.evaluate((s) => window.__render(s), snapAt(pos, loop, degraded));
  await settle(page);
}

// ---------------------------------------------------------------------------
// In-page measurement
// ---------------------------------------------------------------------------
function measure() {
  const px = (v) => parseFloat(v) || 0;
  const parse = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return [0, 0, 0, 0];
    const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
  const effBg = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let base = [255, 255, 255];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return base;
  };
  const lum = (rgb) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const textContrast = (el) => {
    const bg = effBg(el);
    return ratio(over(parse(getComputedStyle(el).color), bg), bg);
  };
  const root = document.querySelector('[data-testid="phone-chords"]');
  const out = { countdown: null, mode: root?.dataset.mode, beatsPerBar: root?.dataset.beatsPerBar, reason: root?.dataset.reason, now: null, position: null, beat: null, dots: [], next: null, curCells: [], curSlots: [], lineCur: [], lineNextFirst: null, slots: [], barNumbers: [], sectionStarts: [], live: 0, primaries: 0, cellsMulti: 0 };
  if (!root) return out;
  const name = root.querySelector('[data-testid="playhead-now-name"]');
  if (name) {
    const cs = getComputedStyle(name);
    const rg = document.createRange();
    rg.selectNodeContents(name);
    const t = rg.getBoundingClientRect();
    const clippedBy = [];
    for (let e = name.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const ecs = getComputedStyle(e);
      if (ecs.overflowX !== 'visible' || ecs.overflowY !== 'visible') {
        const er = e.getBoundingClientRect();
        if (t.left < er.left - 0.02 || t.right > er.right + 0.02 || t.top < er.top - 0.02 || t.bottom > er.bottom + 0.02) clippedBy.push(e.tagName);
      }
      // The player is a position:fixed screen (Slice 1a): nothing above its
      // containing block (the viewport) can clip it, so the walk ends here.
      if (ecs.position === 'fixed') break;
    }
    const nx = root.querySelector('[data-testid="phone-next"]');
    let overlap = null;
    if (nx) {
      // Every box Next paints (label and chord) against the Now name's text box.
      for (const el of [nx, ...nx.querySelectorAll('*')]) {
        const r = el.getBoundingClientRect();
        const ix = Math.min(t.right, r.right) - Math.max(t.left, r.left);
        const iy = Math.min(t.bottom, r.bottom) - Math.max(t.top, r.top);
        if (ix > 0.5 && iy > 0.5) overlap = `${el.dataset.testid ?? el.tagName} ${ix.toFixed(1)}x${iy.toFixed(1)}px`;
      }
    }
    out.now = { text: name.textContent, fontPx: px(cs.fontSize), weight: Number(cs.fontWeight), h: t.height, inX: t.left >= -0.02 && t.right <= innerWidth + 0.02, clippedBy, overlap, fit: name.dataset.fit };
  }
  out.position = root.querySelector('[data-testid="phone-position"]')?.textContent ?? null;
  out.beat = root.querySelector('[data-testid="phone-beats"]')?.dataset.beat ?? null;
  out.dots = [...root.querySelectorAll('[data-testid="phone-beat-dot"]')].map((d) => ({ on: d.dataset.on === 'true', c: ratio(over(parse(getComputedStyle(d).backgroundColor), effBg(d.parentElement)), effBg(d.parentElement)) }));
  const cd = root.querySelector('[data-testid="phone-countdown"]');
  if (cd) {
    const tx = cd.querySelector('[data-testid="phone-countdown-text"]');
    out.countdown = {
      kind: cd.dataset.kind,
      beatsLeft: cd.dataset.beatsLeft === undefined ? null : Number(cd.dataset.beatsLeft),
      lit: [...cd.querySelectorAll('[data-testid="phone-countdown-seg"]')].filter((x) => x.dataset.on === 'true').length,
      segs: cd.querySelectorAll('[data-testid="phone-countdown-seg"]').length,
      text: tx?.textContent ?? '',
      hasText: !!tx,
      textPx: tx ? px(getComputedStyle(tx).fontSize) : null,
      textC: tx ? textContrast(tx) : null,
      // Design audit #14: with no grid the bar alone fills the row (no empty text slot).
      trackW: (() => { const tr = cd.querySelector('[data-testid="phone-countdown-track"]'); return tr ? tr.getBoundingClientRect().width : null; })(),
      rowW: cd.getBoundingClientRect().width,
    };
  }
  const nx = root.querySelector('[data-testid="phone-next"]');
  if (nx) out.next = { name: nx.querySelector('[data-testid="phone-next-name"]').textContent, when: nx.querySelector('[data-testid="phone-next-when"]').textContent, wraps: nx.dataset.wraps === 'true' };
  out.curCells = [...root.querySelectorAll('[role="group"][aria-current="true"]')].map((c) => ({ label: c.getAttribute('aria-label'), inCurLine: !!c.closest('[data-testid="phone-line-current"]'), cell: c.dataset.testid }));
  // Chord cells (Phase A): plain role="img" text while playing / with no editor, so
  // they are found by test id, not by tag.
  const SLOT = '[data-testid^="phone-slot-"]';
  out.curSlots = [...root.querySelectorAll(`${SLOT}[aria-current="true"]`)].map((b) => ({ title: b.title, cell: `phone-cell-${b.dataset.cell}` }));
  out.lineCur = [...root.querySelectorAll('[data-testid="phone-line-current"] [role="group"]')].map((c) => c.getAttribute('aria-label'));
  out.lineNextFirst = root.querySelector('[data-testid="phone-line-next"] [role="group"]')?.getAttribute('aria-label') ?? null;
  out.groups = [];
  for (const g of root.querySelectorAll('[role="group"]')) {
    out.groups.push({ cell: g.dataset.cell, label: g.getAttribute('aria-label') ?? '', texts: [...g.querySelectorAll(SLOT)].map((b) => b.textContent), titles: [...g.querySelectorAll(SLOT)].map((b) => b.title) });
  }
  for (const b of root.querySelectorAll(`[data-testid="phone-line-current"] ${SLOT}, [data-testid="phone-line-next"] ${SLOT}`)) {
    const r = b.getBoundingClientRect();
    out.slots.push({
      groupCell: b.closest('[role="group"]')?.dataset.cell ?? null,
      runStart: Number(b.dataset.startSec),
      runEnd: Number(b.dataset.endSec),
      barStart: Number(b.closest('[data-start-sec][data-cell]:not([data-run-index])')?.dataset.startSec),
      barEnd: Number(b.closest('[data-start-sec][data-cell]:not([data-run-index])')?.dataset.endSec),
      cell: b.dataset.cell,
      title: b.title,
      text: b.textContent,
      aria: b.getAttribute('aria-label') ?? '',
      fontPx: px(getComputedStyle(b).fontSize),
      overX: b.scrollWidth - b.clientWidth,
      overY: b.scrollHeight - b.clientHeight,
      contrast: textContrast(b),
      kind: b.title === 'N' ? 'none' : 'chord',
      w: r.width,
      h: r.height,
    });
  }
  out.barNumbers = [...root.querySelectorAll('[data-testid="phone-bar-number"]')].map((n) => ({ text: n.textContent, c: textContrast(n) }));
  out.sectionStarts = [...root.querySelectorAll('[data-testid="phone-section-start"]')].map((n) => {
    const a = n.getBoundingClientRect();
    const b = n.parentElement.getBoundingClientRect();
    return { text: n.textContent, c: textContrast(n), px: parseFloat(getComputedStyle(n).fontSize), group: n.parentElement.getAttribute('aria-label') ?? '', out: Math.max(b.left - a.left, a.right - b.right, b.top - a.top) };
  });
  out.cellsMulti = [...root.querySelectorAll('[role="group"], [data-testid^="phone-cell-"]')].filter((c) => Number(c.dataset.slots) > 1).length;
  out.live = root.querySelectorAll('[aria-live]').length;
  out.primaries = [...document.querySelectorAll('[data-testid^="chord-chip-"]')].filter((c) => /^chord-chip-\d+$/.test(c.dataset.testid)).length;
  return out;
}

function checkSlots(m, f, ctx) {
  if (m.slots.length === 0) f.push(`no chord slots in the lines @ ${ctx}`);
  if (m.mode === 'bars') {
    // No bar ever shows a chord that is not sounding during that bar.
    for (const s of m.slots) {
      const ov = Math.min(s.runEnd, s.barEnd) - Math.max(s.runStart, s.barStart);
      if (!(ov > 0.05)) f.push(`chord ${s.title} (${s.runStart}-${s.runEnd}s) is drawn in a bar it does not sound in (${s.barStart}-${s.barEnd}s) @ ${ctx}`);
    }
    for (const s of m.slots) if (s.groupCell !== s.cell) f.push(`chord ${s.title} is not inside its bar's group (in ${s.groupCell}, belongs to ${s.cell}) @ ${ctx}`);
    for (const g of m.groups) {
      if (g.texts.length === 0) f.push(`bar group "${g.label}" holds no chord buttons @ ${ctx}`);
      const words = g.titles.map((t) => (t in SPOKEN ? SPOKEN[t] : t));
      if (!g.label.endsWith(`: ${words.join(', ')}`)) f.push(`bar group "${g.label}" does not name its chords [${words.join(', ')}] in order @ ${ctx}`);
    }
  }
  for (const s of m.slots) {
    const want = s.title in SPELL ? SPELL[s.title] : null;
    if (!s.text) f.push(`slot ${s.title} renders NO NAME @ ${ctx}`);
    else if (want !== null && s.text !== want) f.push(`slot ${s.title} reads "${s.text}", want "${want}" @ ${ctx}`);
    if (s.fontPx < NAME_MIN_PX) f.push(`slot ${s.title} "${s.text}" is ${s.fontPx}px < ${NAME_MIN_PX}px @ ${ctx}`);
    if (s.overX > 0 || s.overY > 0) f.push(`slot ${s.title} "${s.text}" is clipped (${s.overX}/${s.overY}px) @ ${ctx}`);
    // The accessible name is the chord in WORDS (design v1.4 P1.5: "flat" /
    // "sharp", never a glyph) — the spoken form of exactly what is painted.
    const said = s.title in SPOKEN ? SPOKEN[s.title] : null;
    if (said !== null && !s.aria.startsWith(said)) f.push(`slot ${s.title}: accessible name "${s.aria}" does not start with its spoken name "${said}" @ ${ctx}`);
    if (/[\u266d\u266f#]/.test(s.aria)) f.push(`slot ${s.title}: accessible name "${s.aria}" carries a glyph @ ${ctx}`);
    if (s.contrast < TEXT_CONTRAST) f.push(`slot ${s.title} "${s.text}" contrast ${s.contrast.toFixed(2)} < ${TEXT_CONTRAST} @ ${ctx}`);
    if (s.h < 24 || s.w < 24) f.push(`slot ${s.title} target ${s.w.toFixed(1)}x${s.h.toFixed(1)} < 24px @ ${ctx}`);
  }
  for (const n of m.barNumbers) {
    if (!(Number(n.text) >= 1)) f.push(`bar number "${n.text}" is not >= 1 @ ${ctx}`);
    if (n.c < TEXT_CONTRAST) f.push(`bar number ${n.text} contrast ${n.c.toFixed(2)} @ ${ctx}`);
  }
  // Where a section starts, its name stands where the 1 would be.
  for (const n of m.sectionStarts) {
    if (!/^Bar 1\b/.test(n.group) || !n.group.includes(n.text)) f.push(`section name "${n.text}" on ${n.group} @ ${ctx}`);
    if (n.c < TEXT_CONTRAST) f.push(`section name ${n.text} contrast ${n.c.toFixed(2)} @ ${ctx}`);
    if (n.px < 12) f.push(`section name ${n.text} at ${n.px}px @ ${ctx}`);
    if (n.out > 0.5) f.push(`section name ${n.text} leaves its bar by ${n.out.toFixed(1)}px @ ${ctx}`);
  }
  if (m.live) f.push(`aria-live inside the phone view @ ${ctx}`);
}

function checkNow(m, f, ctx, wantText) {
  if (!m.now) return f.push(`no Now name @ ${ctx}`);
  if (m.now.text !== wantText) f.push(`Now reads "${m.now.text}", want "${wantText}" @ ${ctx}`);
  if (m.now.fontPx < NOW_MIN_PX || m.now.h < NOW_MIN_PX) f.push(`Now ${m.now.fontPx}px / box ${m.now.h.toFixed(1)}px < ${NOW_MIN_PX} @ ${ctx}`);
  if (m.now.weight < 600) f.push(`Now weight ${m.now.weight} @ ${ctx}`);
  if (!m.now.inX || m.now.clippedBy.length) f.push(`Now off screen or clipped (${JSON.stringify(m.now)}) @ ${ctx}`);
  if (m.now.fontPx < 28) f.push(`Now "${m.now.text}" shrank to ${m.now.fontPx}px < 28px @ ${ctx}`);
  if (m.now.overlap) f.push(`Now "${m.now.text}" (${m.now.fit}) overlaps Next: ${m.now.overlap} @ ${ctx}`);
}

// Phase A (J5): the countdown under Now. `n` = beats to the change, from the fixture.
function checkCountdown(m, f, ctx, n) {
  const c = m.countdown;
  if (!c) return f.push(`no countdown @ ${ctx}`);
  if (c.kind !== 'beats' || c.beatsLeft !== n) f.push(`countdown ${c.kind} ${c.beatsLeft}, want ${n} beats @ ${ctx}`);
  if (c.text !== `${n} beat${n === 1 ? '' : 's'}`) f.push(`countdown reads "${c.text}" @ ${ctx}`);
  if (c.textPx < 20) f.push(`countdown text ${c.textPx}px < 20 @ ${ctx}`);
  if (c.textC < TEXT_CONTRAST) f.push(`countdown text contrast ${c.textC.toFixed(2)} @ ${ctx}`);
  if (c.segs !== 4 || c.lit !== (n <= 4 ? 5 - n : 0)) f.push(`countdown ${c.lit}/${c.segs} lit for ${n} beats @ ${ctx}`);
}

const fail = (f, n = 25) => f.length && assert.fail(`GATE-FAIL ${f.length} finding(s):\n  ${f.slice(0, n).join('\n  ')}`);

// Synthetic songs: bars of [label, beats], on a grid that starts on the first chord.
function synth(bars, bpm) {
  const beat = 60 / bpm;
  const segments = [];
  let b = 0;
  for (const bar of bars)
    for (const [label, beats] of bar) {
      const prev = segments.at(-1);
      const s = 0.5 + b * beat;
      b += beats;
      if (prev && prev.label === label) prev.end_sec = 0.5 + b * beat;
      else segments.push({ start_sec: s, end_sec: 0.5 + b * beat, label, confidence: 1 });
    }
  return { payload: { segments, duration_sec: segments.at(-1).end_sec + 0.5 }, grid: { beatSec: beat, anchorSec: 0.5, measured: true }, beat };
}

const DEMO_SLUGS = ['lucky-ticket', 'im-asking-you', 'offline'];

// Measured at the round-2 fix (1 point below): Next falls to 32px only where
// 44px (not growing) cannot keep Now at 72 with the next line.
const SMALL_NEXT44_FLOOR = Object.fromEntries(
  ['390x844', '360x800', '375x667', '390x664'].flatMap((v) => ['simple', 'detailed'].flatMap((m) => DEMO_SLUGS.map((d) => [`${d} ${m} ${v}`, 0.99]))),
);
SMALL_NEXT44_FLOOR['lucky-ticket simple 390x664'] = 0.91;
SMALL_NEXT44_FLOOR['offline simple 390x664'] = 0.93;

export {
  WEB, NOW_MIN_PX, NAME_MIN_PX, TEXT_CONTRAST, NONTEXT_CONTRAST, FONT_DIR, FONT_CSS, FIX,
  F, BEAT, BAR, DOWN, GRID, NAMES, CHORUS_2, BRIDGE,
  SEC_FIRST_BAR, SEC_BARS, SPELL, SPOKEN, speak, spell, truthAt, barTag,
  snapAt, bundle, open, settle, moveTo, measure, checkSlots, checkNow,
  checkCountdown, fail, synth, DEMO_SLUGS, SMALL_NEXT44_FLOOR, chromium, esbuild,
};
