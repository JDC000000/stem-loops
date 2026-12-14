// REAL-BROWSER GATE: the part-pill first-use hint (27C PR-3 #918) across a
// rotation (27C N3, Jon 2026-12-13).
//
// WHAT IT CHECKS, in real Chromium with the real PlayerView, the real CSS and
// the real WebAudioPlayEngine, on a touch phone:
//   1. N3: a tap on a pill in LANDSCAPE (844x390), where the hint is not drawn
//      (PartPills.module.css hides it there), still counts as the first tap:
//      the tab's sessionStorage flag is written, and after rotating to portrait
//      (390x844) the hint does not appear, neither on the same screen nor on a
//      reload in the same tab. The tap still steps Gtr 100% -> 30% (N8 not
//      adopted).
//   2. A fresh portrait visit (new tab, nothing tapped) shows the hint, and a
//      portrait tap still clears and remembers it.
//   3. A landscape visit with nothing tapped writes nothing, and rotating to
//      portrait then shows the hint (the flag comes from the tap, not from
//      being in landscape or from rendering).
//   4. A sessionStorage that throws (blocked: the getter throws; full: setItem
//      throws; getThrows: getItem throws, pinning readPillHintSeen's own
//      try/catch, R1 B1) never crashes the screen: the landscape tap still
//      works and no page error is raised.
//
// It FAILS (does not skip) when Chromium or the page is missing.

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

const KEY = 'sl.play.pillHintSeen.v1';
const LANDSCAPE = { width: 844, height: 390 };
const PORTRAIT = { width: 390, height: 844 };
const SETTLE_MS = 250;

const ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PlayerView } from './src/components/play/Player.tsx';
import { WebAudioPlayEngine } from './src/lib/play/engine.ts';
import './src/app/globals.css';

const SR = 24000, SECS = 30;
function wav(freq) {
  const n = SR * SECS; const buf = new ArrayBuffer(44 + n * 2); const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * freq * i / SR) * 4000), true);
  return buf;
}
const engine = new WebAudioPlayEngine();
window.__gains = () => Object.fromEntries(Array.from(engine.gains.entries()).map(([k, g]) => [k, g.gain.value]));
const NAMES = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const FREQ = { drums: 110, bass: 82, guitar: 330, keys: 440, vocals: 523, other: 660 };
const SECTIONS = [{ startSec: 0, endSec: 15, label: 'verse' }, { startSec: 15, endSec: 30, label: 'chorus' }];
function App() {
  const [snap, setSnap] = useState(engine.getSnapshot());
  const [phase, setPhase] = useState({ kind: 'loading' });
  useEffect(() => {
    const un = engine.subscribe((s) => { window.__snap = s; setSnap(s); });
    engine.load(NAMES.map((name) => ({ name, bytes: wav(FREQ[name]) }))).then(() => setPhase({ kind: 'ready' }));
    return un;
  }, []);
  return React.createElement(PlayerView, {
    jobId: 'hint-gate', phase, snapshot: snap, sections: SECTIONS, title: 'Hint gate',
    onPlay: () => engine.play(), onPause: () => engine.pause(), onSeek: (s) => engine.seek(s),
    onGain: (s, g) => engine.setGain(s, g), onMute: (s, m) => engine.setMute(s, m),
    onSolo: (s, m) => engine.setSolo(s, m), onLoop: (r) => engine.setLoop(r),
  });
}
createRoot(document.getElementById('root')).render(React.createElement(App));
`;

let browser = null;
let built = null;

test('setup: bundle the real PlayerView + WebAudioPlayEngine and launch Chromium', async () => {
  const res = await esbuild.build({
    stdin: { contents: ENTRY, resolveDir: WEB, loader: 'js', sourcefile: 'hint-gate-entry.js' },
    bundle: true, write: false, outdir: 'out', format: 'iife', jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    logLevel: 'error',
    plugins: [{
      name: 'stub-sentry',
      setup(b) {
        b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 's', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
      },
    }],
  });
  built = { js: res.outputFiles.find((f) => f.path.endsWith('.js')).text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
});

/** A new tab (its own sessionStorage) at `viewport`. `storage`: 'ok' | 'blocked' | 'full' | 'getThrows'. */
async function openPage(viewport, storage = 'ok') {
  const ctx = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  if (storage === 'blocked') {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
    });
  } else if (storage === 'full') {
    await page.addInitScript(() => {
      Storage.prototype.setItem = function setItem() { throw new DOMException('full', 'QuotaExceededError'); };
    });
  } else if (storage === 'getThrows') {
    await page.addInitScript(() => {
      Storage.prototype.getItem = () => { throw new DOMException('read', 'SecurityError'); };
    });
  }
  await page.route('http://hint.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://hint.test/');
  await ready(page);
  return { ctx, page, errors };
}

async function ready(page) {
  await page.waitForFunction(() => window.__snap && window.__snap.status === 'ready', null, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="part-pills"] button[data-stem="guitar"]', { timeout: 30_000 });
  await page.waitForTimeout(SETTLE_MS);
}

const GTR = '[data-testid="part-pills"] button[data-stem="guitar"]';
/** Is the hint drawn (in the DOM and not display:none)? */
const hintShown = (page) => page.evaluate(() => {
  const h = document.querySelector('[data-testid="part-pills-hint"]');
  return !!h && getComputedStyle(h).display !== 'none' && h.getBoundingClientRect().height > 0;
});
const pillsShown = (page) => page.evaluate(() => {
  const p = document.querySelector('[data-testid="part-pills"]');
  return !!p && getComputedStyle(p).display !== 'none';
});
const flag = (page) => page.evaluate((k) => window.sessionStorage.getItem(k), KEY);

test('N3: a landscape tap on a pill marks the hint seen; rotating to portrait (and reloading the tab) does not bring it back', async () => {
  const { ctx, page, errors } = await openPage(LANDSCAPE);
  try {
    assert.equal(await pillsShown(page), true, 'the pills row is shown in landscape 844x390');
    assert.equal(await hintShown(page), false, 'landscape never draws the hint (PartPills.module.css)');
    assert.equal(await flag(page), null, 'nothing written before a tap');
    await page.tap(GTR);
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await page.locator(GTR).getAttribute('data-level'), 'partial', 'N8 not adopted: the first tap still steps 100% -> 30%');
    const g = await page.evaluate(() => window.__gains());
    assert.ok(Math.abs(g.guitar - 0.3) < 0.03, `guitar gain ${g.guitar}, want 0.3`);
    assert.equal(await flag(page), '1', 'the landscape tap is remembered for the session');
    await page.setViewportSize(PORTRAIT);
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await pillsShown(page), true, 'pills shown in portrait 390x844');
    assert.equal(await hintShown(page), false, 'rotated to portrait: the hint stays gone');
    assert.equal(await page.locator('[data-testid="part-pills-hint"]').count(), 0, 'not even hidden in the DOM');
    await page.reload();
    await ready(page);
    assert.equal(await hintShown(page), false, 'a reload in the same tab: still gone');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('N3: a fresh portrait tab shows the hint; a portrait tap still clears and remembers it', async () => {
  const { ctx, page, errors } = await openPage(PORTRAIT);
  try {
    assert.equal(await flag(page), null);
    assert.equal(await hintShown(page), true, 'first visit in portrait: the hint is drawn');
    await page.tap(GTR);
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await page.locator(GTR).getAttribute('data-level'), 'partial');
    assert.equal(await hintShown(page), false, 'gone after the first portrait tap');
    assert.equal(await flag(page), '1', 'and remembered');
    await page.setViewportSize(LANDSCAPE);
    await page.waitForTimeout(SETTLE_MS);
    await page.setViewportSize(PORTRAIT);
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await hintShown(page), false, 'a round trip through landscape does not bring it back');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('N3: landscape with no tap writes nothing; rotating to portrait then shows the hint', async () => {
  const { ctx, page, errors } = await openPage(LANDSCAPE);
  try {
    assert.equal(await hintShown(page), false);
    // A tap elsewhere (the transport's Mix button) is not a pill tap.
    await page.tap('[data-testid="transport-mix"]');
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await flag(page), null, 'only a pill tap marks the hint seen');
    await page.keyboard.press('Escape');
    await page.setViewportSize(PORTRAIT);
    await page.waitForTimeout(SETTLE_MS);
    // Close the Mix sheet if it is open in portrait, so the pills are not inert.
    if (await page.locator('[data-testid="mix-sheet"]').count()) await page.keyboard.press('Escape');
    await page.waitForTimeout(SETTLE_MS);
    assert.equal(await hintShown(page), true, 'never tapped: portrait shows the hint');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

for (const storage of ['blocked', 'full', 'getThrows']) {
  test(`N3: a ${storage} sessionStorage never crashes the landscape tap or the rotation`, async () => {
    const { ctx, page, errors } = await openPage(LANDSCAPE, storage);
    try {
      await page.tap(GTR);
      await page.waitForTimeout(SETTLE_MS);
      assert.equal(await page.locator(GTR).getAttribute('data-level'), 'partial', 'the tap still steps the part');
      await page.setViewportSize(PORTRAIT);
      await page.waitForTimeout(SETTLE_MS);
      assert.equal(await pillsShown(page), true, 'the screen is still up after the rotation');
      assert.equal(await hintShown(page), false, 'this screen saw the tap: no hint');
      assert.deepEqual(errors, [], 'no page error from the storage');
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  await browser?.close();
});
