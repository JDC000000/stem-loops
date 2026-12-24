// REAL-BROWSER GATE: text sizes in the play-along player (Stories 3.7 and 4.8).
//
// WHAT IT CHECKS (brand book v2.2 Appendix A, decided by Jon 2026-11-14)
//   A11  The CURRENT chord name (the chord stage's "Now", Slice 1a) is at least
//        CURRENT_MIN_PX, measured as rendered: computed font-size, the rendered
//        text box, and the height of the INK actually painted (two screenshots,
//        text paint on and off). At 1280 / 1024 / 390 px viewports, and for the
//        longest chord name in the song (it must not be clipped either). It must
//        name the chord the chart's playhead ring is on, at the default zoom and
//        at the zoom ceiling of the "All chords" chart (the ⋯ menu's sheet).
//        Upcoming chords (the chips after the current one) may be smaller but
//        not below the A15 floor.
//   A15  No visible text in the player is below the floor: 11px for readable
//        text, 12px for monospace labels and tags. The ONE exemption the brand
//        book grants inside the player is the mixer's level readout ("80%"),
//        which may be 10px. Every visible text node inside [data-testid=player]
//        is checked, and the count checked is printed and must be non-trivial.
//   A16  Song-section chips: at least 44px tall, the name not clipped inside the
//        chip, and fully rounded pill corners (22px). A16 AMENDED, approved by
//        Jon 2026-11-17: pills replace the row's original 4px corners.
//   Kept  Chord-root hues on the chord chips (Jon: "I like the colour
//        separations"): every chord root maps to ONE background, and different
//        roots to different backgrounds.
//   Kept  Mixer channel order drums, bass, guitar, keys, vocals, other (Story 2.1).
//   1024  The page does not scroll sideways at 1024px or 1280px.
//
// WHAT IT RENDERS. The real PlayerView (src/components/play/Player.tsx: the
// hook-free render of the player) with the real ChordOverlay, Transport, Mixer
// and SectionLoop and the real CSS (globals.css plus each CSS module), bundled
// with esbuild exactly as chord-chip-fit.test.mjs does, fed the 3:33 production
// chord artifact through the real loader. The engine is not run: the snapshot is
// a fixed "ready, paused at T" state, which is what a user sees before pressing
// play, and the chord playhead reads the same `positionSec` either way.
//
// HOW IT IS KEPT HONEST. It FAILS (does not skip) when Chromium or the page is
// missing; it asserts it measured a non-trivial number of text nodes and every
// section chip; it asserts the "Now" readout is visible and names the chord the
// playhead ring is on. It is not a contrast check and not a layout review.
//
// ENVIRONMENT (optional)
//   CHORD_GATE_SRC      path of an apps/web checkout to bundle (default: this one).
//   PLAYER_GATE_SHOTS   a directory: also save a full-page PNG of the player at
//                       each viewport (used for the PR's before/after screenshots).
//   CHORD_GATE_LOG      set to 1 to print the measurements on success as well.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LOG = process.env.CHORD_GATE_LOG === '1';
const SHOTS = process.env.PLAYER_GATE_SHOTS ? resolve(process.env.PLAYER_GATE_SHOTS) : null;

// ---------------------------------------------------------------------------
// The numbers. These are the GATE's statement of the brand book, not values
// read from the component, so a component change cannot lower them.
// ---------------------------------------------------------------------------
/** A11: the current chord name, in CSS px. */
export const CURRENT_MIN_PX = 20;
/** A11 "weight 600". */
export const CURRENT_MIN_WEIGHT = 600;
/**
 * The painted ink of the current chord name must be at least this fraction of
 * CURRENT_MIN_PX tall. A chord name always has a capital root letter, and the
 * cap height of a text sans face is ~0.7em (Inter 0.727, DejaVu Sans 0.729), so
 * 0.6 is a floor with room for any ordinary face. It is here to catch a name
 * that DECLARES 20px and renders smaller (a transform, a zoom, an SVG text
 * scale): computed font-size would not see any of those.
 */
export const CURRENT_MIN_INK_RATIO = 0.6;
/** A15: readable text. */
export const MIN_TEXT_PX = 11;
/** A15: monospace labels and tags. */
export const MIN_MONO_PX = 12;
/** A15: the mixer level readout, the one exemption inside the player. */
export const MIXER_READOUT_MIN_PX = 10;
/** A16, amended (approved by Jon 2026-11-17): 22px pills, not 4px corners. */
export const SECTION_MIN_HEIGHT_PX = 44;
export const SECTION_RADIUS_PX = 22;
/** Story 2.1. */
export const STEM_ORDER = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
/** How the mixer lists them: what people play first (lib/play/mix-parts.ts). */
const MIX_ORDER = ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other'];
/** Layout-unit slack (1/64 px) for "inside" comparisons. */
const EPS = 0.02;

const VIEWPORTS = [1280, 1024, 390];
// null = default zoom (what a user first sees); 1000 = the zoom ceiling.
const SLIDER_STOPS = [null, 1000];

// Same pinned face as chord-chip-fit.test.mjs, scoped to the chord overlay
// only (that is where the chip measurer reads its font). The rest of the player
// renders in whatever the app's own stack resolves to on this machine.
const FONT_DIR = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const WEIGHTS = [400, 500, 600, 700];
const FONT_CSS =
  WEIGHTS.map((w) => `@font-face{font-family:GateInter;font-weight:${w};font-style:normal;src:url(/font-${w}.woff2) format('woff2')}`).join('') +
  '[data-testid="chord-overlay"]{font-family:GateInter,sans-serif !important}';

// ---------------------------------------------------------------------------
// DATA
// ---------------------------------------------------------------------------
const REAL = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const DURATION = Math.ceil(Math.max(...REAL.segments.map((s) => s.end_sec)));
const SECTIONS = [
  { startSec: 0, endSec: 15.089, label: 'intro' },
  { startSec: 15.089, endSec: 47.5, label: 'verse' },
  { startSec: 47.5, endSec: 79.2, label: 'chorus' },
  { startSec: 79.2, endSec: 111.6, label: 'verse' },
  { startSec: 111.6, endSec: 143.9, label: 'chorus' },
  { startSec: 143.9, endSec: 176.3, label: 'bridge' },
  { startSec: 176.3, endSec: DURATION, label: 'outro' },
];
// Two playhead positions: an ordinary chord, and the chord with the longest
// Harte label in the song (the longest "Now" text, so the clip check bites).
const mid = (s) => (s.start_sec + s.end_sec) / 2;
const chordSegs = REAL.segments.filter((s) => s.label !== 'N' && s.label !== 'X');
const longest = chordSegs.reduce((a, b) => (b.label.length > a.label.length ? b : a));
const POSITIONS = [
  { name: 'ordinary', sec: mid(REAL.segments[10]) },
  { name: `longest(${longest.label})`, sec: mid(longest) },
];

function snapshotAt(positionSec) {
  return {
    status: 'ready',
    positionSec,
    durationSec: DURATION,
    stems: STEM_ORDER.map((name) => ({
      name,
      // One stem unavailable so the per-channel note (a sentence) renders and
      // is measured too.
      availability: name === 'other' ? 'unavailable' : 'ready',
      gain: 0.8,
      muted: false,
      soloed: false,
      effectivelySilent: false,
    })),
    // A loop is active so the "Looping" badge renders and is measured.
    loop: SECTIONS[2],
    degraded: { missing: ['other'] },
    error: null,
  };
}

// ---------------------------------------------------------------------------
// BUNDLE the real PlayerView.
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
        // onLoop behaves like the engine: the loop it is handed is in the next
        // snapshot (so the screen shows "Looping" only when the engine does), and
        // every call is recorded for the R1 long-press check.
        const draw = () => root.render(
          React.createElement(PlayerView, {
            jobId: 'gate-job',
            phase: { kind: 'ready' },
            snapshot: window.__gateSnapshot,
            sections: window.__gateSections,
            onPlay: noop, onPause: noop, onSeek: noop, onGain: noop,
            onMute: noop, onSolo: noop, onSpeed: noop,
            onLoop: (r) => {
              (window.__loops = window.__loops || []).push(r);
              window.__gateSnapshot = { ...window.__gateSnapshot, loop: r };
              draw();
            },
          }),
        );
        draw();
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'player-gate-entry.js',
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
    // The player reports stem-fetch failures to Sentry (src/lib/play/report-failure.ts).
    // @sentry/nextjs drags Node built-ins into a browser bundle, and nothing is
    // reported in this gate, so it is replaced by a no-op of the one call used.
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

async function openPlayer(browser, built, width, positionSec, height = 900, { notice = true, touch = false, chordMode = 'simple', patch = null, chords = null } = {}) {
  const page = touch
    ? await (await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true })).newPage()
    : await browser.newPage({ viewport: { width, height } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css">' +
          `<style>${FONT_CSS}</style>` +
          '</head><body>' +
          // The job page's own frame: max 960px, centred, the app gutter.
          '<main style="max-width:960px;margin:0 auto;padding:48px var(--sl-gutter,16px) 96px"><div id="root"></div></main>' +
          // The chord view (Phase A, D6): Simple is the app's default and what every
          // check here sees unless a test asks for Detailed (review of #333, M-2:
          // the floors hold in BOTH views).
          `<script>try{localStorage.setItem("sl.play.chordMode.v1",${JSON.stringify(chordMode)})}catch(e){}</script>` +
          `<script>window.__gateSnapshot=${JSON.stringify({ ...snapshotAt(positionSec), ...(notice ? {} : { degraded: null }), ...(patch ?? {}) })};window.__gateSections=${JSON.stringify(SECTIONS)};</script>` +
          '<script>Promise.all([400,500,600,700].map(function(w){return document.fonts.load(w+" 16px GateInter")}))' +
          ".then(function(){var s=document.createElement('script');s.src='/out.js';document.body.appendChild(s)})</script>" +
          '</body></html>',
      });
    const fm = /^\/font-(\d+)\.woff2$/.exec(u.pathname);
    if (fm) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONT_DIR, `inter-latin-${fm[1]}-normal.woff2`)) });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords'))
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(chords ?? REAL) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="player"]', { timeout: 30000 });
  await page.waitForSelector('[data-testid="phone-chords"] [data-testid="playhead-now-name"]', { timeout: 30000 });
  await settle(page);
  return { page, pageErrors };
}

/** Open the full chord chart (Slice 1a: a sheet) — the aside's button on desktop, the ⋯ menu on a phone. */
async function openChart(page, width) {
  if (width >= 1024) await page.click('aside button:has-text("See all chords")');
  else {
    await page.click('[data-testid="player-more"]');
    await page.click('#player-menu button:has-text("See all chords")');
  }
  await page.waitForSelector('[data-testid="chart-sheet"] [data-testid^="chord-chip-"]', { timeout: 30000 });
  await page.waitForFunction(() => {
    const s = document.querySelector('[data-testid="chart-sheet"] [data-testid="zoom-slider"]');
    return s && !s.disabled;
  }, null, { timeout: 30000 });
  await settle(page);
}

const settle = (page) =>
  page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));

async function setSlider(page, thousandths) {
  const before = await page.evaluate(() => document.querySelector('[data-testid="chart-sheet"] [data-testid="chord-timeline"]').dataset.pxPerSec);
  const sliderBefore = await page.evaluate(() => document.querySelector('[data-testid="chart-sheet"] [data-testid="zoom-slider"]').value);
  await page.evaluate((v) => {
    const el = document.querySelector('[data-testid="chart-sheet"] [data-testid="zoom-slider"]');
    // React 18 installs its own `value` setter; the prototype's fires onChange.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, thousandths);
  if (String(thousandths) !== sliderBefore)
    await page.waitForFunction(
      (b) => document.querySelector('[data-testid="chart-sheet"] [data-testid="chord-timeline"]').dataset.pxPerSec !== b,
      before,
      { timeout: 10000 },
    );
  await settle(page);
}

// ---------------------------------------------------------------------------
// MEASURE, in the page.
// ---------------------------------------------------------------------------
function measurePlayer() {
  const px = (v) => parseFloat(v) || 0;
  const root = document.querySelector('[data-testid="player"]');
  const out = { texts: [], sections: [], current: null, upcoming: [], hues: [], stems: [], overflow: null };

  // Is this element's text actually on screen? Not display:none, not
  // visibility:hidden, not a 1px visually-hidden span, not clipped to nothing.
  const shown = (el, rect) => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      if (cs.clip && cs.clip !== 'auto') return false;
      if (cs.clipPath && cs.clipPath !== 'none') return false;
    }
    return rect.width > 1.5 && rect.height > 1.5;
  };

  // A15: every visible text node in the player.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode()); ) {
    if (!n.data.trim()) continue;
    const el = n.parentElement;
    const rg = document.createRange();
    rg.selectNodeContents(n);
    const r = rg.getBoundingClientRect();
    if (!shown(el, r)) continue;
    const cs = getComputedStyle(el);
    const mono = /mono|monospace|consolas|courier|menlo/i.test(cs.fontFamily);
    const channel = el.closest('[role="group"][data-stem]');
    const isReadout =
      !!channel && el.getAttribute('aria-hidden') === 'true' && /^(\d+%|—)$/.test(n.data.trim()) && el.parentElement?.parentElement === channel;
    out.texts.push({
      text: n.data.trim().slice(0, 40),
      tag: el.tagName.toLowerCase(),
      testid: el.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
      cls: el.className && typeof el.className === 'string' ? el.className : '',
      fontPx: px(cs.fontSize),
      mono,
      isReadout,
      family: cs.fontFamily.slice(0, 40),
    });
  }

  // A16: section chips (and the Clear loop button, which shares the style).
  const sec = root.querySelector('[data-testid="section-strip"]');
  for (const b of sec ? sec.querySelectorAll('button') : []) {
    const cs = getComputedStyle(b);
    const r = b.getBoundingClientRect();
    const name = b.querySelector('span') ?? b;  // the chip's own text node since Slice 1a
    const nr = (() => {
      const rg = document.createRange();
      rg.selectNodeContents(name);
      return rg.getBoundingClientRect();
    })();
    const contentL = r.left + px(cs.borderLeftWidth) + px(cs.paddingLeft);
    const contentR = r.right - px(cs.borderRightWidth) - px(cs.paddingRight);
    out.sections.push({
      text: b.textContent,
      h: r.height,
      w: r.width,
      radii: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius],
      nameFontPx: px(getComputedStyle(name).fontSize),
      nameOverL: contentL - nr.left,
      nameOverR: nr.right - contentR,
      scrollOver: b.scrollWidth - b.clientWidth,
      right: r.right,
    });
  }

  // A11: the current chord.
  // The STAGE's Now (Slice 1a); the chart may render its own readout too.
  const stage = root.querySelector('[data-testid="phone-chords"]') ?? root;
  const now = stage.querySelector('[data-testid="playhead-now"]');
  const name = stage.querySelector('[data-testid="playhead-now-name"]');
  const ring = root.querySelector('[data-testid="chord-playhead-ring"]');
  if (now) {
    const target = name ?? now;
    const cs = getComputedStyle(target);
    const rg = document.createRange();
    rg.selectNodeContents(target);
    const t = rg.getBoundingClientRect();
    // Every ancestor that clips (overflow other than visible) must contain the
    // whole text box: a name that is cut off is not read.
    const clippedBy = [];
    for (let e = target.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const ecs = getComputedStyle(e);
      if (ecs.overflowX !== 'visible' || ecs.overflowY !== 'visible') {
        const er = e.getBoundingClientRect();
        if (t.left < er.left - 0.02 || t.right > er.right + 0.02 || t.top < er.top - 0.02 || t.bottom > er.bottom + 0.02)
          clippedBy.push(e.getAttribute('data-testid') || e.tagName.toLowerCase());
      }
      // The player is a position:fixed screen (Slice 1a): its containing block
      // is the viewport, so nothing above it can clip it.
      if (ecs.position === 'fixed') break;
    }
    let alpha = 1;
    for (let e = target; e; e = e.parentElement) alpha *= Number(getComputedStyle(e).opacity);
    out.current = {
      hasNameEl: !!name,
      text: target.textContent,
      fontPx: px(cs.fontSize),
      weight: Number(cs.fontWeight),
      visibility: getComputedStyle(now).visibility,
      alpha,
      box: { x: t.left, y: t.top, w: t.width, h: t.height },
      inViewport: t.left >= -0.02 && t.right <= innerWidth + 0.02,
      clippedBy,
      runIndex: now.dataset.runIndex,
      ringRunIndex: ring ? ring.dataset.runIndex : null,
    };
    // Upcoming chords: the next few chips after the current run.
    const idx = Number(now.dataset.runIndex);
    for (let i = idx + 1; i <= idx + 4; i++) {
      const c = root.querySelector(`[data-testid="chord-chip-${i}"]`);
      if (!c) continue;
      out.upcoming.push({ id: c.dataset.testid, density: c.dataset.density, text: c.textContent, fontPx: px(getComputedStyle(c).fontSize) });
    }
  }

  // Chord-root hues.
  for (const c of root.querySelectorAll('[data-testid^="chord-chip-"][data-kind="chord"]')) {
    // The chip's name is guitarist notation ("F♯m7", "B♭", "G7/D"), or Harte
    // ("Bb:add9") where the formatter cannot spell a label exactly. The root is
    // the leading letter and accidental either way; ♯ / ♭ are folded to # / b so
    // "B♭" and "Bb:add9" count as the one root they are.
    const label = c.getAttribute('title') || '';
    const rootName = (/^[A-G](?:#|b|\u266f|\u266d)?/.exec(label)?.[0] ?? label).replace('\u266f', '#').replace('\u266d', 'b');
    out.hues.push({ root: rootName, bg: getComputedStyle(c).backgroundColor });
  }

  // Mixer order.
  out.stems = [...root.querySelectorAll('[role="group"][data-stem]')].map((g) => g.dataset.stem);

  const se = document.scrollingElement;
  out.overflow = { scrollW: se.scrollWidth, clientW: se.clientWidth, playerRight: root.getBoundingClientRect().right, innerW: innerWidth };
  return out;
}

// Ink of the current chord name: rows of pixels that change when its text
// paint is switched off. Layout does not move between the two shots.
async function inkHeight(page, helper) {
  // Bring the name into the viewport first: the player is taller than the
  // window, and a capture of an off-screen rectangle is blank.
  const box = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="phone-chords"] [data-testid="playhead-now-name"]');
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rg = document.createRange();
    rg.selectNodeContents(el);
    const t = rg.getBoundingClientRect();
    return { x: t.left, y: t.top, w: t.width, h: t.height };
  });
  const clip = { x: Math.max(0, Math.floor(box.x) - 2), y: Math.max(0, Math.floor(box.y) - 2), width: Math.ceil(box.w) + 4, height: Math.ceil(box.h) + 4 };
  const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  const docClip = { ...clip, x: clip.x + scroll.x, y: clip.y + scroll.y, scale: 1 };
  const cdp = await page.context().newCDPSession(page);
  const a = (await cdp.send('Page.captureScreenshot', { format: 'png', clip: docClip })).data;
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.id = '__gate_hide_now';
    s.textContent =
      '[data-testid="phone-chords"] [data-testid="playhead-now-name"],[data-testid="phone-chords"] [data-testid="playhead-now-name"] *{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important}';
    document.head.appendChild(s);
    return document.body.offsetHeight;
  });
  const b = (await cdp.send('Page.captureScreenshot', { format: 'png', clip: docClip })).data;
  await page.evaluate(() => document.getElementById('__gate_hide_now')?.remove());
  await cdp.detach();
  return helper.evaluate(
    async ({ a, b }) => {
      const load = async (b64) => {
        const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
        const cv = new OffscreenCanvas(bm.width, bm.height);
        const cx = cv.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bm, 0, 0);
        return cx.getImageData(0, 0, bm.width, bm.height);
      };
      const A = await load(a);
      const B = await load(b);
      let top = Infinity;
      let bottom = -Infinity;
      let n = 0;
      for (let y = 0; y < A.height; y++)
        for (let x = 0; x < A.width; x++) {
          const i = (y * A.width + x) * 4;
          const d = Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2]));
          if (d >= 24) {
            n++;
            top = Math.min(top, y);
            bottom = Math.max(bottom, y);
          }
        }
      return { pixels: n, height: n ? bottom - top + 1 : 0 };
    },
    { a, b },
  );
}

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------
let browser;
let built;
const summary = [];

test('Chromium launches and the real PlayerView bundles', async () => {
  built = await bundle();
  browser = await chromium.launch({ args: ['--font-render-hinting=none', '--enable-font-subpixel-positioning'] });
  assert.ok(browser.isConnected(), 'chromium did not launch');
});

for (const chordMode of ['simple', 'detailed']) for (const width of VIEWPORTS) {
  for (const pos of POSITIONS) {
    test(`player text sizes @ ${width}px, playhead on the ${pos.name} chord (${chordMode})`, async () => {
      assert.ok(browser && built, 'setup test did not run or failed');
      const { page, pageErrors } = await openPlayer(browser, built, width, pos.sec, 900, { chordMode });
      const helper = await browser.newPage();
      try {
        const findings = [];
        // A11's ink is measured on the stage BEFORE the chart sheet covers it.
        const ink0 = await inkHeight(page, helper);
        await openChart(page, width);
        for (const stop of SLIDER_STOPS) {
          if (stop !== null) await setSlider(page, stop);
          const zoom = stop === null ? 'default zoom' : `slider ${stop}/1000`;
          const ctx = `${width}px, ${pos.name}, ${zoom}, ${chordMode}`;
          const m = await page.evaluate(measurePlayer);

          // ---- A11: the current chord --------------------------------------
          const c = m.current;
          if (!c) findings.push(`A11 no "Now" readout is rendered @ ${ctx}`);
          else {
            if (!c.hasNameEl) findings.push(`A11 the "Now" readout has no separate name element (data-testid=playhead-now-name) @ ${ctx}`);
            if (c.visibility !== 'visible' || c.alpha < 0.4) findings.push(`A11 the current chord is not shown (visibility ${c.visibility}, alpha ${c.alpha}) @ ${ctx}`);
            if (!c.text || c.text === '—') findings.push(`A11 the current chord readout names no chord ("${c.text}") @ ${ctx}`);
            if (c.runIndex !== c.ringRunIndex) findings.push(`A11 the readout is on run ${c.runIndex} but the playhead ring is on ${c.ringRunIndex} @ ${ctx}`);
            if (c.fontPx < CURRENT_MIN_PX) findings.push(`A11 current chord "${c.text}" font-size ${c.fontPx}px < ${CURRENT_MIN_PX}px @ ${ctx}`);
            if (c.weight < CURRENT_MIN_WEIGHT) findings.push(`A11 current chord "${c.text}" weight ${c.weight} < ${CURRENT_MIN_WEIGHT} @ ${ctx}`);
            if (c.box.h < CURRENT_MIN_PX) findings.push(`A11 current chord "${c.text}" rendered text box ${c.box.h.toFixed(2)}px tall < ${CURRENT_MIN_PX}px @ ${ctx}`);
            if (!c.inViewport) findings.push(`A11 current chord "${c.text}" runs off the viewport (${JSON.stringify(c.box)}) @ ${ctx}`);
            if (c.clippedBy.length) findings.push(`A11 current chord "${c.text}" is clipped by ${c.clippedBy.join(', ')} @ ${ctx}`);
            const ink = ink0;
            c.ink = ink;
            if (ink.pixels === 0) findings.push(`A11 current chord "${c.text}" paints no pixels @ ${ctx}`);
            else if (ink.height < CURRENT_MIN_INK_RATIO * CURRENT_MIN_PX)
              findings.push(`A11 current chord "${c.text}" ink is ${ink.height}px tall < ${CURRENT_MIN_INK_RATIO} x ${CURRENT_MIN_PX}px (renders smaller than it declares) @ ${ctx}`);
          }
          // Upcoming chords: smaller is fine, below the A15 floor is not.
          for (const u of m.upcoming)
            if (u.text && u.fontPx < MIN_TEXT_PX) findings.push(`A11/A15 upcoming chord ${u.id} "${u.text}" [${u.density}] is ${u.fontPx}px < ${MIN_TEXT_PX}px @ ${ctx}`);

          // ---- A15: every visible text node --------------------------------
          if (m.texts.length < 40) findings.push(`A15 only ${m.texts.length} text nodes measured (the player renders far more): the gate looked at nothing @ ${ctx}`);
          let readouts = 0;
          for (const t of m.texts) {
            const floor = t.isReadout ? MIXER_READOUT_MIN_PX : t.mono ? MIN_MONO_PX : MIN_TEXT_PX;
            if (t.isReadout) readouts++;
            if (t.fontPx + EPS < floor)
              findings.push(
                `A15 "${t.text}" <${t.tag}${t.testid ? ` in ${t.testid}` : ''}> is ${t.fontPx}px < ${floor}px (${t.isReadout ? 'mixer readout' : t.mono ? 'mono label' : 'text'}; ${t.family}) @ ${ctx}`,
              );
          }
          // The exemption must not swallow more than the six readouts.
          if (readouts > STEM_ORDER.length) findings.push(`A15 ${readouts} text nodes took the mixer-readout exemption; there are ${STEM_ORDER.length} readouts @ ${ctx}`);

          // ---- A16: section chips ------------------------------------------
          if (m.sections.length < SECTIONS.length) findings.push(`A16 ${m.sections.length} section buttons rendered for ${SECTIONS.length} sections @ ${ctx}`);
          for (const s of m.sections) {
            if (s.h + EPS < SECTION_MIN_HEIGHT_PX) findings.push(`A16 section chip "${s.text}" is ${s.h.toFixed(2)}px tall < ${SECTION_MIN_HEIGHT_PX}px @ ${ctx}`);
            if (!s.radii.every((r) => r === `${SECTION_RADIUS_PX}px`)) findings.push(`A16 section chip "${s.text}" corners are ${s.radii.join(' ')}, want ${SECTION_RADIUS_PX}px @ ${ctx}`);
            if (s.nameOverL > EPS || s.nameOverR > EPS || s.scrollOver > 0) findings.push(`A16 section chip "${s.text}" label is clipped (${s.nameOverL.toFixed(2)} / ${s.nameOverR.toFixed(2)} px, scroll ${s.scrollOver}) @ ${ctx}`);
            if (s.nameFontPx < MIN_TEXT_PX) findings.push(`A16 section chip "${s.text}" label is ${s.nameFontPx}px @ ${ctx}`);
          }

          // ---- kept: chord-root hues ---------------------------------------
          const byRoot = new Map();
          const byBg = new Map();
          for (const h of m.hues) {
            if (!byRoot.has(h.root)) byRoot.set(h.root, new Set());
            byRoot.get(h.root).add(h.bg);
            if (!byBg.has(h.bg)) byBg.set(h.bg, new Set());
            byBg.get(h.bg).add(h.root);
          }
          if (byRoot.size < 2) findings.push(`hues: only ${byRoot.size} chord root(s) on the page @ ${ctx}`);
          for (const [r, bgs] of byRoot) if (bgs.size !== 1) findings.push(`hues: root ${r} has ${bgs.size} backgrounds (${[...bgs].join(' | ')}) @ ${ctx}`);
          for (const [bg, roots] of byBg) if (roots.size !== 1) findings.push(`hues: roots ${[...roots].join(', ')} share one background ${bg} (colour separation lost) @ ${ctx}`);

          // ---- kept: mixer order -------------------------------------------
          if (m.stems.join(',') !== MIX_ORDER.join(',')) findings.push(`mixer order is ${m.stems.join(',')}, want ${MIX_ORDER.join(',')} @ ${ctx}`);

          // ---- desktop widths: no sideways scroll --------------------------
          if (width >= 1024 && (m.overflow.scrollW > m.overflow.clientW || m.overflow.playerRight > m.overflow.innerW + EPS))
            findings.push(`layout: page scrolls sideways (scrollWidth ${m.overflow.scrollW} > ${m.overflow.clientW}, player right ${m.overflow.playerRight}) @ ${ctx}`);

          summary.push(
            `${ctx}: current "${c?.text}" ${c?.fontPx}px/${c?.weight} box ${c?.box.h.toFixed(1)}px ink ${c?.ink?.height}px; ` +
              `texts ${m.texts.length} (min ${Math.min(...m.texts.filter((t) => !t.isReadout).map((t) => t.fontPx))}px excl. readout); ` +
              `sections ${m.sections.length} min-h ${Math.min(...m.sections.map((s) => s.h)).toFixed(1)}px; roots ${byRoot.size}`,
          );
        }
        if (SHOTS && pos.name === 'ordinary') {
          mkdirSync(SHOTS, { recursive: true });
          await setSlider(page, 0).catch(() => {});
          // Back to the default zoom for the picture: reload is the honest reset.
          const fresh = await openPlayer(browser, built, width, pos.sec);
          const png = await fresh.page.locator('[data-testid="player"]').screenshot();
          writeFileSync(join(SHOTS, `player-${width}.png`), png);
          await fresh.page.close();
        }
        if (LOG) for (const l of summary.splice(0)) console.log(`# ${l}`);
        assert.deepEqual(pageErrors, [], 'the page threw');
        if (findings.length) assert.fail(`GATE-FAIL ${findings.length} finding(s):\n${findings.slice(0, 20).map((f) => '  ' + f).join('\n')}`);
      } finally {
        await page.close();
        await helper.close();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// WCAG 1.4.10 (review S1 on #288): the player is one fixed screen that does NOT
// scroll when it fits, and DOES scroll when it cannot (a short window, 400%
// zoom), so every transport control stays reachable by pointer and touch.
// ---------------------------------------------------------------------------
const FITS = [[390, 844], [390, 664], [360, 800], [320, 568], [360, 520], [600, 500], [1440, 900], [1024, 768], [1366, 600], [1024, 520], [1024, 500], [667, 375], [844, 390], [800, 360]];
const ZOOMED = [[320, 256], [320, 225]];
// D4 (2026-11-21): the −5 s / +5 s skips were replaced by ⟲ (back to the start of this section).
const CONTROLS = ['[data-testid="transport-restart"]', '[data-testid="transport-play"]', '[data-testid="transport-loop"]', '[data-testid="transport-mix"]'];

test('S1: no scroll at the sizes the screen fits', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const [w, h] of FITS) {
    // No notice bar: these are the sizes the screen fits as a user normally sees it.
    const { page, pageErrors } = await openPlayer(browser, built, w, POSITIONS[0].sec, h, { notice: false });
    try {
      const m = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="player"]');
        return { sh: r.scrollHeight, ch: r.clientHeight, doc: document.scrollingElement.scrollHeight - innerHeight };
      });
      if (m.sh > m.ch) f.push(`${w}x${h}: the player scrolls (${m.sh} > ${m.ch}) although it should fit`);
      if (m.doc > 0) f.push(`${w}x${h}: the page behind scrolls by ${m.doc}px`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// PR #331 review M1: the same, WITH the notice bar a degraded song always shows
// (the engine sets `degraded` for a missing stem). The line that says who is playing never
// steps aside for it. Each case also proves what it names: the notice is there, and the line is.
const FITS_WITH_NOTICE = [[320, 568], [360, 560], [375, 667], [390, 664], [390, 844], [360, 800]];
test('S1 (M1): no scroll with the notice bar showing, and the line that names the part in view', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const [w, h] of FITS_WITH_NOTICE) {
    const { page, pageErrors } = await openPlayer(browser, built, w, POSITIONS[0].sec, h, { notice: true, touch: true });
    try {
      const m = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="player"]');
        const line = document.querySelector('[data-testid="part-change"]')?.getBoundingClientRect();
        return {
          sh: r.scrollHeight, ch: r.clientHeight, doc: document.scrollingElement.scrollHeight - innerHeight,
          notice: !!document.querySelector('[data-testid="player-notice"]'),
          line: !!line && line.height >= 44 && line.top >= 0 && line.bottom <= innerHeight,
        };
      });
      if (!m.notice) f.push(`${w}x${h}: no notice bar, so this case does not test what it names`);
      if (!m.line) f.push(`${w}x${h}: the line that names the part is not on the first screen`);
      if (m.sh > m.ch) f.push(`${w}x${h}: the player scrolls with a notice (${m.sh} > ${m.ch})`);
      if (m.doc > 0) f.push(`${w}x${h}: the page behind scrolls by ${m.doc}px`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

test('S1: at 400% zoom (320x256, 320x225) the screen scrolls and ⟲, Play, Loop and Mix are reachable by pointer', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const [w, h] of ZOOMED) {
    const { page, pageErrors } = await openPlayer(browser, built, w, POSITIONS[0].sec, h);
    try {
      const m = await page.evaluate((sels) => {
        const root = document.querySelector('[data-testid="player"]');
        const out = { sh: root.scrollHeight, ch: root.clientHeight, oy: getComputedStyle(root).overflowY, controls: [] };
        for (const sel of sels) {
          const el = document.querySelector(sel);
          if (!el) { out.controls.push({ sel, missing: true }); continue; }
          el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          out.controls.push({ sel, inView: r.top >= -0.5 && r.bottom <= innerHeight + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5, hits: !!hit && (hit === el || el.contains(hit)), w: r.width, h: r.height });
        }
        return out;
      }, CONTROLS);
      if (!(m.sh > m.ch)) f.push(`${w}x${h}: the content (${m.sh}) does not overflow the ${m.ch}px screen — this case would test nothing`);
      if (m.oy !== 'auto' && m.oy !== 'scroll') f.push(`${w}x${h}: the player cannot scroll (overflow-y ${m.oy})`);
      for (const c of m.controls) {
        if (c.missing) f.push(`${w}x${h}: ${c.sel} is not rendered`);
        else if (!c.inView || !c.hits) f.push(`${w}x${h}: ${c.sel} cannot be reached by pointer after scrolling (inView ${c.inView}, hit ${c.hits})`);
        else if (c.w < 44 || c.h < 44) f.push(`${w}x${h}: ${c.sel} is ${c.w}x${c.h}`);
      }
      // ...and the real gesture: scroll the screen with the wheel, then click Mix.
      await page.evaluate(() => (document.querySelector('[data-testid="player"]').scrollTop = 0));
      await page.mouse.move(w / 2, h / 2);
      await page.mouse.wheel(0, 2000);
      await settle(page);
      await page.click('[data-testid="transport-mix"]', { timeout: 5000 });
      const open = await page.evaluate(() => !document.querySelector('[data-testid="mix-sheet-backdrop"]').hidden);
      if (!open) f.push(`${w}x${h}: clicking Mix after scrolling did not open the sheet`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// Review R2/R3 on #288: at EVERY size, with a notice bar showing (the gate's
// snapshot is degraded), the chord stage never draws under the section strip:
// the current bar line and the Now name sit inside the chord area and end at or
// above the strip's top (when they share a column). Short or zoomed windows
// scroll instead. Removing the chord floor (.chords min-height) fails this at
// 320x256/320x225, where the Now name would be drawn below its own area.
const SWEEP = [[390, 844], [390, 664], [360, 640], [360, 520], [320, 568], [320, 256], [320, 225], [600, 500], [1024, 500], [1024, 520], [1100, 540], [1280, 600], [1366, 600], [1440, 900], [667, 375], [844, 390], [800, 360]];
test('R2/R3: the current bar line and the Now name never sit under the section strip (sweep, with a notice)', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  let measured = 0;
  for (const [w, h] of SWEEP) {
    const { page, pageErrors } = await openPlayer(browser, built, w, POSITIONS[0].sec, h);
    try {
      const m = await page.evaluate(() => {
        const rect = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
        const nameEl = document.querySelector('[data-testid="phone-chords"] [data-testid="playhead-now-name"]');
        let name = null;
        if (nameEl) { const rg = document.createRange(); rg.selectNodeContents(nameEl); const r = rg.getBoundingClientRect(); name = { l: r.left, r: r.right, t: r.top, b: r.bottom }; }
        return { notice: !!document.querySelector('[data-testid="player-notice"]'), area: rect('[data-testid="chord-overlay"][data-view="stage"]'), line: rect('[data-testid="phone-line-current"]'), name, strip: rect('[data-testid="section-strip"]') };
      });
      const tag = `${w}x${h}`;
      if (!m.notice) f.push(`${tag}: no notice bar, so this case does not test what it names`);
      if (!m.area || !m.line || !m.name || !m.strip) { f.push(`${tag}: missing ${JSON.stringify(m)}`); continue; }
      measured++;
      const inside = (x) => x.t >= m.area.t - 0.5 && x.b <= m.area.b + 0.5;
      if (!inside(m.line)) f.push(`${tag}: the current bar line (${m.line.t.toFixed(1)}–${m.line.b.toFixed(1)}) is outside the chord area (${m.area.t.toFixed(1)}–${m.area.b.toFixed(1)})`);
      if (!inside(m.name)) f.push(`${tag}: the Now name (${m.name.t.toFixed(1)}–${m.name.b.toFixed(1)}) is outside the chord area (${m.area.t.toFixed(1)}–${m.area.b.toFixed(1)})`);
      const sameColumn = (x) => x.l < m.strip.r && x.r > m.strip.l;
      for (const [what, x] of [['current bar line', m.line], ['Now name', m.name]]) {
        if (sameColumn(x) && x.b > m.strip.t + 0.5) f.push(`${tag}: the ${what} ends at ${x.b.toFixed(1)}, under the strip (top ${m.strip.t.toFixed(1)})`);
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }
  }
  if (measured < SWEEP.length) f.push(`only ${measured}/${SWEEP.length} sizes measured`);
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// Review R4: landscape phones keep every control >= 44x44 (Loop was 31.6px wide).
test('R4: landscape (667x375, 740x360, 800x360, 844x390): every player control is at least 44x44', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const [w, h] of [[667, 375], [740, 360], [800, 360], [844, 390]]) {
    const { page } = await openPlayer(browser, built, w, POSITIONS[0].sec, h, { notice: false });
    try {
      const small = await page.evaluate(() => {
        const out = [];
        let n = 0;
        for (const el of document.querySelectorAll('[data-testid="player"] button, [data-testid="player"] a[href], [data-testid="player"] input')) {
          if (el.closest('[hidden]') || el.matches('[data-testid^="phone-slot-"]')) continue; // chord slots: width is musical time (j7 carve-out 2)
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          n++;
          if (r.width < 44 - 0.01 || r.height < 44 - 0.01) out.push(`${(el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 30)} ${r.width.toFixed(1)}x${r.height.toFixed(1)}`);
        }
        return { n, out };
      });
      if (small.n < 10) f.push(`${w}x${h}: only ${small.n} controls measured`);
      for (const s of small.out) f.push(`${w}x${h}: ${s}`);
    } finally {
      await page.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// Review R1: a long-press held for 2 s (mouse AND touch) must leave the chip
// looping: its release click is swallowed however long the hold was.
// D4 (2026-11-21): a long-press LOOPS; held on another chip while a loop runs,
// it EXTENDS the run (the P2 model). This gate's snapshot is already looping
// SECTIONS[2], so a hold on chip 4 must leave the run 2..4 looping. The
// release click must still be swallowed: were it read as a tap, it would land
// on a chip of the running loop and STOP it (the last loop call would be null).
test('R1: a 2-second long-press loops (here: extends the running loop), by mouse and by touch (the release click is swallowed)', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const touch of [false, true]) {
    const { page } = await openPlayer(browser, built, 390, POSITIONS[0].sec, 844, { notice: false, touch });
    try {
      const chip = page.locator('[data-testid="section-strip"] button').nth(4);
      await chip.scrollIntoViewIfNeeded();
      const b = await chip.boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      if (touch) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.waitForTimeout(2000);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.waitForTimeout(2000);
        await page.mouse.up();
      }
      await page.waitForTimeout(300);
      const loops = await page.evaluate(() => window.__loops ?? []);
      const pressed = await page.locator('[data-testid="section-strip"] button[aria-pressed="true"]').count();
      const want = { startSec: SECTIONS[2].startSec, endSec: SECTIONS[4].endSec };
      const last = loops[loops.length - 1];
      const how = touch ? 'touch' : 'mouse';
      if (loops.length === 0) f.push(`${how}: the long-press set no loop`);
      else if (!last || Math.abs(last.startSec - want.startSec) > 0.01 || Math.abs(last.endSec - want.endSec) > 0.01)
        f.push(`${how}: after a 2 s hold the last loop call was ${JSON.stringify(last)} (calls ${JSON.stringify(loops)}); the release click undid the long-press`);
      else if (pressed !== 3) f.push(`${how}: ${pressed} chips pressed after the long-press, want 3 (the run 2..4)`);
    } finally {
      await page.context().close().catch(() => {});
      await page.close().catch(() => {});
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// ---------------------------------------------------------------------------
// The controls by Play: the line that says who is playing, Mix, the restart arrow, Play, Loop and
// Speed. At every phone size and on its side, with and without a notice, in the machine's font AND
// in Inter (wider than CI's faces): each one >= 44px, on screen, apart, its words whole, clear of
// the section strip, the notice and Now; and none of them moves when a loop turns on.
// ---------------------------------------------------------------------------
const BY_PLAY = ['part-change', 'transport-mix', 'transport-restart', 'transport-play', 'transport-loop', 'transport-speed'];
const BY_PLAY_SIZES = [[320, 568], [375, 667], [390, 844], [412, 915], [600, 500], [600, 800], [560, 320], [568, 320], [600, 340], [639, 360], [640, 360], [667, 375], [740, 360], [844, 390]];
/** Chromium's own computed accessible name for the first match (CDP), not a DOM guess. */
async function axName(page, sel) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
    if (!nodeId) return null;
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    return nodes[0]?.name?.value ?? null;
  } finally {
    await cdp.detach().catch(() => {});
  }
}
const BY_PLAY_INTER = '[data-testid="transport"],[data-testid="transport"] *{font-family:GateInter,sans-serif !important}';
const sixStems = (stems) => stems.map((x) => ({ ...x, availability: 'ready', gain: 1, muted: x.name === 'vocals' }));

for (const notice of [false, true])
  test(`the controls by Play fit every phone, upright and on its side, ${notice ? 'with a notice' : 'without a notice'}: >= 44px, on screen, apart, words whole; none moves when Loop turns on`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    let measured = 0;
    for (const inter of [false, true]) for (const [w, h] of BY_PLAY_SIZES) {
      const boxes = {};
      for (const looping of [false, true]) {
        const base = snapshotAt(POSITIONS[1].sec);
        const stems = sixStems(base.stems).map((x) => (notice && x.name === 'keys' ? { ...x, availability: 'unavailable' } : x));
        const patch = { loop: looping ? SECTIONS[2] : null, stems, degraded: notice ? { missing: ['keys'] } : null };
        const { page, pageErrors } = await openPlayer(browser, built, w, POSITIONS[1].sec, h, { notice, touch: true, patch });
        const tag = `${inter ? 'Inter ' : ''}${w}x${h} loop ${looping ? 'on' : 'off'}`;
        try {
          if (inter) {
            await page.addStyleTag({ content: BY_PLAY_INTER });
            await settle(page);
          }
          const m = await page.evaluate((ids) => {
            const q = (id) => document.querySelector(`[data-testid="${id}"]`);
            const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
            const around = [...['player-notice', 'transport-seek', 'transport-time'].map(q), ...document.querySelectorAll('[data-testid="section-strip"] button, [data-testid="phone-chords"] [data-testid="playhead-now-name"]')].filter(Boolean);
            return {
              vw: innerWidth, vh: innerHeight, hscroll: document.documentElement.scrollWidth - innerWidth,
              notice: !!q('player-notice'),
              controls: ids.map((id) => { const el = q(id); return el ? { id, ...box(el), cut: [el, ...el.querySelectorAll('*')].some((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflowX !== 'visible') } : { id, missing: true }; }),
              around: around.map((el) => ({ id: el.dataset.testid ?? el.textContent, ...box(el) })),
              loop: q('transport-loop')?.getAttribute('aria-pressed'),
            };
          }, BY_PLAY);
          measured += 1;
          if (m.notice !== notice) f.push(`${tag}: notice bar ${m.notice ? 'shown' : 'missing'}, so this case does not test what it names`);
          if (m.loop !== String(looping)) f.push(`${tag}: Loop is ${m.loop}`);
          if (m.hscroll > 0) f.push(`${tag}: the page scrolls sideways by ${m.hscroll}px`);
          const mixName = await axName(page, '[data-testid="transport-mix"]');
          if (mixName !== 'Mix') f.push(`${tag}: Mix is named "${mixName}"`);
          const r1 = (x) => Math.round(x * 10) / 10;
          m.controls.forEach((c, i) => {
            if (c.missing) return f.push(`${tag}: ${c.id} is not there`);
            if (c.w < 44 - EPS || c.h < 44 - EPS) f.push(`${tag}: ${c.id} is ${r1(c.w)}x${r1(c.h)}, under 44x44`);
            // 600x500 with a notice is a short window that scrolls (R2/R3 above); everything else is one screen.
            const scrolls = notice && w === 600 && h === 500;
            if (c.l < -EPS || c.r > m.vw + EPS || (!scrolls && (c.t < -EPS || c.b > m.vh + EPS))) f.push(`${tag}: ${c.id} is off the screen (${r1(c.l)}..${r1(c.r)} x ${r1(c.t)}..${r1(c.b)})`);
            if (c.cut) f.push(`${tag}: ${c.id}'s words are cut`);
            for (const o of [...m.controls.slice(i + 1), ...m.around]) if (!o.missing && byPlayHit(c, o)) f.push(`${tag}: ${c.id} (${r1(c.l)}..${r1(c.r)} x ${r1(c.t)}..${r1(c.b)}) lies over ${o.id} (${r1(o.l)}..${r1(o.r)} x ${r1(o.t)}..${r1(o.b)})`);
          });
          boxes[looping] = m.controls;
          assert.deepEqual(pageErrors, []);
        } finally {
          await page.context().close().catch(() => {});
          await page.close().catch(() => {});
        }
      }
      boxes[false].forEach((c, i) => {
        const d = boxes[true][i];
        if (!c.missing && !d.missing && (Math.abs(c.l - d.l) > 0.5 || Math.abs(c.t - d.t) > 0.5)) f.push(`${inter ? 'Inter ' : ''}${w}x${h}: ${c.id} moved when Loop turned on`);
      });
    }
    assert.equal(measured, BY_PLAY_SIZES.length * 4, 'every size, loop off and on, in both faces');
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  });
const byPlayHit = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;

// ---------------------------------------------------------------------------
// 28C PR-21 (#922 part 2, Jon's option A'): landscape under 640px wide. Now at 568x320, for short
// and long names: at least v3/main's size, and the name not clipped by the chord area.
// ---------------------------------------------------------------------------
/** Harte label at the playhead -> the name the stage shows -> Now on v3/main bf469c0 at 568x320 (CSS px, this harness, CI's faces). */
const PR21_NOW = [
  ['C:maj', 'C', 72], ['A:min', 'Am', 72], ['F#:min7', 'F♯m7', 72], ['G:7', 'G7', 72], ['D:maj/3', 'D/F♯', 72],
  ['Bb:maj7', 'B♭maj7', 44], ['E:sus4(b7)', 'E7sus4', 72], ['C#:hdim7', 'C♯m7♭5', 44], ['C#:hdim7/5', 'C♯m7♭5/G♯', 40],
];
const PR21_SEG = 10;
const pr21Chords = (label) => ({ ...REAL, segments: REAL.segments.map((x, i) => (i === PR21_SEG ? { ...x, label } : x)) });
const pr21Pos = mid(REAL.segments[PR21_SEG]);
const pr21Measure = () => {
  const q = (s) => document.querySelector(s);
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } : null; };
  const now = q('[data-testid="phone-chords"] [data-testid="playhead-now-name"]');
  return { nowText: now?.textContent ?? null, nowPx: now ? parseFloat(getComputedStyle(now).fontSize) : null, nowBox: box(now), phone: box(q('[data-testid="phone-chords"]')) };
};

test('PR-21 (#922 part 2, option A\'): at 568x320 Now is never smaller than on v3/main, for short and long chord names', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const [label, shown, floor] of PR21_NOW) {
    const base = snapshotAt(pr21Pos);
    const { page, pageErrors } = await openPlayer(browser, built, 568, pr21Pos, 320, { notice: false, touch: true, chordMode: 'detailed', chords: pr21Chords(label), patch: { stems: sixStems(base.stems), degraded: null } });
    try {
      const m = await page.evaluate(pr21Measure);
      if (m.nowText !== shown) f.push(`${label}: Now reads "${m.nowText}", want "${shown}"`);
      else if (!(m.nowPx >= floor)) f.push(`${shown}: Now is ${m.nowPx}px at 568x320, v3/main has ${floor}px`);
      if (m.nowBox && m.phone && m.nowBox.r > m.phone.r + 0.5) f.push(`${shown}: Now (right ${m.nowBox.r}) is clipped by the chord area (right ${m.phone.r})`);
      console.log(`# PR-21 Now 568x320 ${shown}: ${m.nowPx}px (v3/main ${floor}); chord area ${m.phone && m.phone.w}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.context().close().catch(() => {});
      await page.close().catch(() => {});
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

test('teardown', async () => {
  if (browser) await browser.close();
});
