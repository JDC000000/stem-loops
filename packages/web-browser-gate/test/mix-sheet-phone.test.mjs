// REAL-BROWSER GATE: the phone Mix sheet after design audit #6 (Jon, 2026-11-30),
// driven by real touch input against the REAL WebAudioPlayEngine in real Chromium.
//
// WHAT IT CHECKS, at 320x568, 390x844 and a short 360x540:
//   1. No presets row and no helper text: no [data-preset], no fieldset, no
//      "Practice presets", no "Your part", and no "80%" readouts anywhere visible.
//   2. Six rows in the order people play (guitar first), each exactly name · Mute · Solo · slider, on
//      ONE line, inside the sheet, no word clipped, every control >= 44 px tall.
//   3. One Reset, in the header: fully on screen and >= 44x44 with the
//      list scrolled to the top AND to the bottom; the last row ("Other") is
//      reachable by scrolling the list.
//   4. Reset drives the engine: change the mix from the sheet (Mute, Solo, a slider),
//      tap Reset, and every GainNode is back at 1; the line by Play says "Whole song".
//   5. Desktop (1280x800): the mixer column has the same six parts in the same order; no sheet, no presets.
//
// HOW IT IS KEPT HONEST. It FAILS (does not skip) when Chromium or the page is
// missing; it asserts the engine reached `playing` and that the gain nodes it
// reads exist, and it waits on the gains themselves, never on a fixed sleep.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));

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
window.__engine = engine;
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
    jobId: 'mix-sheet-gate', phase, snapshot: snap, sections: SECTIONS, title: 'Mix sheet gate',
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
    stdin: { contents: ENTRY, resolveDir: WEB, loader: 'js', sourcefile: 'mix-sheet-gate-entry.js' },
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
  built = { js: res.outputFiles.find((f) => f.path.endsWith('.js')).text, css: nextCss(res) };
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
});

test.after(async () => {
  await browser?.close();
});

async function openPage(width, height, { mobile = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://mixsheet.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://mixsheet.test/');
  await page.waitForFunction(() => window.__snap && window.__snap.status === 'ready', null, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="player"][data-phase="ready"]', { timeout: 30_000 });
  // The first visit asks what they play; the mixer is what this is about.
  await page.click('[data-testid="start-close"]');
  return { ctx, page, errors };
}

const STEMS = ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other']; // lib/play/mix-parts.ts MIX_ORDER
const label = (page) => page.locator('[data-testid="part-line-text"]').innerText();

/** Everything the sheet shows, measured in the page. */
const MEASURE = () => {
  const sheet = document.querySelector('[data-testid="mix-sheet"]');
  const list = sheet.querySelector('[role="group"][aria-label="Parts"]');
  const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height }; };
  const shown = (el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 1 && r.height > 1; };
  const rows = [...sheet.querySelectorAll('[data-layout="rows"][data-stem]')].map((row) => {
    const name = [...row.children].find((c) => c.tagName === 'SPAN' && c.textContent.trim());
    const controls = [...row.querySelectorAll('button, input')].filter(shown);
    const parts = [name, ...controls].map(box);
    const mids = parts.map((b) => (b.top + b.bottom) / 2);
    return {
      stem: row.dataset.stem,
      name: name?.textContent ?? '',
      nameClipped: !name || name.scrollWidth > name.clientWidth + 1,
      clipped: controls.filter((c) => c.tagName === 'BUTTON' && c.scrollWidth > c.clientWidth + 0.5).map((c) => c.textContent),
      kinds: controls.map((c) => (c.tagName === 'INPUT' ? c.type : c.textContent)),
      oneLine: Math.max(...mids) - Math.min(...mids) < 8,
      boxes: parts.map((b) => [Math.round(b.left), Math.round(b.top), Math.round(b.w), Math.round(b.h)]),
      right: Math.max(...parts.map((b) => b.right)),
      minH: Math.min(...controls.map((c) => c.getBoundingClientRect().height)),
      // M and S boxes, and the slider's width (design audit #6 review: widths pinned too).
      toggles: controls.filter((c) => c.tagName === 'BUTTON').map((c) => [c.getBoundingClientRect().width, c.getBoundingClientRect().height]),
      sliderW: controls.find((c) => c.tagName === 'INPUT')?.getBoundingClientRect().width ?? 0,
      // every visible text node in the row, so a "%" readout cannot hide anywhere
      text: [...row.querySelectorAll('*')].filter((el) => shown(el) && el.children.length === 0 && !el.closest('[aria-hidden="true"]')).map((el) => el.textContent).join('|'),
    };
  });
  const reset = sheet.querySelector('[data-testid="mix-reset"]');
  return {
    vw: innerWidth,
    vh: innerHeight,
    sheet: box(sheet),
    list: box(list),
    listScroll: { top: list.scrollTop, max: list.scrollHeight - list.clientHeight },
    rows,
    // The visible word, and the size of the screen-reader-only " mix" after it.
    reset: reset && shown(reset) ? { ...box(reset), text: reset.firstChild.textContent, srW: reset.querySelector('span')?.getBoundingClientRect().width ?? -1 } : null,
    resets: sheet.querySelectorAll('[data-testid="mix-reset"]').length,
    presets: sheet.querySelectorAll('[data-preset], fieldset').length,
    visibleText: sheet.innerText,
  };
};

function assertSheet(m, tag) {
  assert.equal(m.presets, 0, `${tag}: no presets row`);
  assert.doesNotMatch(m.visibleText, /Practice presets|Custom|Mute my part|Solo my part|Full song|Whole song|Your part|Which part/, `${tag}: no presets or helper text`);
  assert.doesNotMatch(m.visibleText, /\d%/, `${tag}: no percent readouts`);
  assert.deepEqual(m.rows.map((r) => r.stem), STEMS, `${tag}: six rows`);
  for (const r of m.rows) {
    assert.deepEqual(r.kinds, ['Mute', 'Solo', 'range'], `${tag} ${r.stem}: name · Mute · Solo · slider`);
    assert.deepEqual(r.clipped, [], `${tag} ${r.stem}: a cut word`);
    assert.ok(r.oneLine, `${tag} ${r.stem}: on one line ${JSON.stringify(r.boxes)}`);
    assert.ok(!r.nameClipped, `${tag} ${r.stem}: "${r.name}" clipped`);
    assert.ok(r.right <= m.sheet.right + 0.5, `${tag} ${r.stem}: right edge ${r.right} past the sheet ${m.sheet.right}`);
    assert.ok(r.minH >= 44, `${tag} ${r.stem}: a control ${r.minH}px tall`);
    for (const [bw, bh] of r.toggles) assert.ok(bw >= 44 && bh >= 44, `${tag} ${r.stem}: Mute/Solo ${bw}x${bh}, want >= 44x44`);
    // 320 wide leaves the slider 104 px (measured); 100 is the floor at any phone width.
    assert.ok(r.sliderW >= 100, `${tag} ${r.stem}: slider ${r.sliderW}px wide, want >= 100`);
    assert.doesNotMatch(r.text, /%/, `${tag} ${r.stem}: "${r.text}"`);
  }
  assert.equal(m.resets, 1, `${tag}: one Reset`);
  assert.ok(m.reset, `${tag}: Reset is shown`);
  assert.equal(m.reset.text, 'Reset', `${tag}: Reset says "Reset"`);
  assert.ok(m.reset.srW >= 0 && m.reset.srW <= 1, `${tag}: " mix" is for screen readers only (${m.reset.srW}px)`);
  assert.ok(m.reset.h >= 44 && m.reset.w >= 44, `${tag}: Reset ${m.reset.w}x${m.reset.h}`);
  assert.ok(m.reset.top >= m.sheet.top && m.reset.bottom <= Math.min(m.vh, m.list.top) + 0.5, `${tag}: Reset on screen, above the list (${m.reset.top}-${m.reset.bottom}, list ${m.list.top}, vh ${m.vh})`);
  assert.ok(m.sheet.bottom <= m.vh + 0.5 && m.sheet.right <= m.vw + 0.5, `${tag}: the sheet fits the screen`);
}

async function openMix(page) {
  await page.tap('[data-testid="transport-mix"]');
  await page.waitForSelector('[data-testid="mix-sheet-backdrop"]:not([hidden])', { timeout: 10_000 });
  // Sheet's open animation: wait until its box stops moving (two equal frames).
  await page.waitForFunction(() => {
    const t = document.querySelector('[data-testid="mix-sheet"]').getBoundingClientRect().top;
    const same = window.__lastTop === t;
    window.__lastTop = t;
    return same;
  }, null, { polling: 'raf', timeout: 10_000 });
}

for (const [w, h] of [[320, 568], [390, 844], [360, 540]]) {
  test(`design audit #6 at ${w}x${h}: name · Mute · Solo · slider rows and one pinned Reset`, async () => {
    assert.ok(browser && built, 'setup did not run');
    const { ctx, page, errors } = await openPage(w, h);
    try {
      await openMix(page);
      const top = await page.evaluate(MEASURE);
      assertSheet(top, `${w}x${h} top`);
      // Scroll the stem list to its end: the last row is reachable, Reset stays put.
      await page.evaluate(() => { const l = document.querySelector('[data-testid="mix-sheet"] [role="group"][aria-label="Parts"]'); l.scrollTop = l.scrollHeight; });
      await page.waitForFunction(() => { const l = document.querySelector('[data-testid="mix-sheet"] [role="group"][aria-label="Parts"]'); return l.scrollTop >= l.scrollHeight - l.clientHeight - 1; });
      const end = await page.evaluate(MEASURE);
      assertSheet(end, `${w}x${h} scrolled`);
      assert.ok(Math.abs(end.reset.top - top.reset.top) < 0.5, 'Reset is pinned, it does not scroll with the rows');
      const last = await page.locator('[data-testid="mix-sheet"] [data-stem="other"] input[type="range"]').boundingBox();
      assert.ok(last.y >= end.list.top - 0.5 && last.y + last.height <= end.list.bottom + 0.5, `the Other slider is reachable (${last.y}..${last.y + last.height} in ${end.list.top}..${end.list.bottom})`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

test('design audit #6: Reset in the sheet puts the REAL engine back to the full song (Mute, Solo and a slider undone)', async () => {
  assert.ok(browser && built, 'setup did not run');
  const { ctx, page, errors } = await openPage(360, 540);
  try {
    await page.evaluate(() => window.__engine.play());
    await page.waitForFunction(() => window.__snap.status === 'playing', null, { timeout: 10_000 });
    const g0 = await page.evaluate(() => window.__gains());
    assert.deepEqual(Object.keys(g0).sort(), [...STEMS].sort(), 'the gain nodes exist');
    await openMix(page);
    const reset = page.locator('[data-testid="mix-reset"]');
    assert.equal(await page.getByRole('button', { name: 'Reset mix', exact: true }).count(), 1, 'its accessible name is "Reset mix"');
    assert.equal(await reset.getAttribute('aria-disabled'), 'true', 'nothing to reset yet');
    // The unavailable look is real paint: the disabled tokens, not the live ones.
    const look = () => page.evaluate(() => {
      const r = document.querySelector('[data-testid="mix-reset"]');
      const cs = getComputedStyle(r);
      const probe = document.createElement('span');
      document.body.append(probe);
      const tok = (v, prop) => { probe.style[prop] = `var(${v})`; const out = getComputedStyle(probe)[prop]; probe.style[prop] = ''; return out; };
      const want = { disabled: tok('--text-disabled', 'color'), primary: tok('--text-primary', 'color'), subtle: tok('--border-subtle', 'color'), control: tok('--border-control', 'color') };
      probe.remove();
      return { color: cs.color, border: cs.borderTopColor, cursor: cs.cursor, want };
    });
    const off = await look();
    assert.notEqual(off.want.disabled, off.want.primary, 'the two tokens differ, so the check can tell them apart');
    assert.deepEqual([off.color, off.border, off.cursor], [off.want.disabled, off.want.subtle, 'default'], `clean Reset looks unavailable: ${JSON.stringify(off)}`);
    // Keyboard focus (Tab away and back, so :focus-visible applies) shows the ring.
    await page.focus('[data-testid="mix-reset"]');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    const ring = await page.evaluate(() => { const r = document.activeElement; const cs = getComputedStyle(r); return { id: r.dataset.testid, style: cs.outlineStyle, width: cs.outlineWidth }; });
    assert.deepEqual(ring, { id: 'mix-reset', style: 'solid', width: '2px' }, 'keyboard focus ring on Reset');
    // A lowered level alone (26C fable B1): one slider, no mute, no solo, makes Reset live,
    // and Reset puts that level back to 100% in the engine.
    await page.focus('[data-testid="mix-sheet"] input[aria-label="Bass level"]');
    for (let i = 0; i < 5; i++) await page.keyboard.press('PageDown');
    await page.waitForFunction(() => window.__snap.stems.find((s) => s.name === 'bass').gain < 0.95, null, { timeout: 5_000 });
    assert.ok((await page.evaluate(() => window.__snap.stems.filter((s) => s.muted || s.soloed).length)) === 0, 'no mute, no solo');
    assert.equal(await reset.getAttribute('aria-disabled'), null, 'a lowered level alone is something to reset');
    await page.tap('[data-testid="mix-reset"]');
    await page.waitForFunction(() => window.__snap.stems.find((s) => s.name === 'bass').gain === 1 && window.__gains().bass > 0.95, null, { timeout: 5_000 });
    assert.equal(await reset.getAttribute('aria-disabled'), 'true');
    // A mute alone (no slider moved) makes Reset live, and Reset unmutes it in the engine.
    await page.tap('[data-testid="mix-sheet"] button[aria-label="Mute Keys"]');
    await page.waitForFunction(() => window.__gains().keys < 0.02, null, { timeout: 5_000 });
    assert.equal(await reset.getAttribute('aria-disabled'), null, 'a mute alone is something to reset');
    const on = await look();
    assert.deepEqual([on.color, on.border, on.cursor], [on.want.primary, on.want.control, 'pointer'], `live Reset looks live: ${JSON.stringify(on)}`);
    await page.tap('[data-testid="mix-reset"]');
    await page.waitForFunction(() => window.__gains().keys > 0.95, null, { timeout: 5_000 });
    assert.equal(await reset.getAttribute('aria-disabled'), 'true');
    // A solo alone, too.
    await page.tap('[data-testid="mix-sheet"] button[aria-label="Solo Guitar"]');
    await page.waitForFunction(() => window.__gains().bass < 0.02, null, { timeout: 5_000 });
    assert.equal(await page.locator('[data-testid="mix-sheet"] button[aria-label="Solo Guitar"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await reset.getAttribute('aria-disabled'), null, 'a solo alone is something to reset');
    await page.tap('[data-testid="mix-reset"]');
    await page.waitForFunction(() => Object.values(window.__gains()).every((v) => v > 0.95), null, { timeout: 5_000 });
    assert.equal(await page.locator('[data-testid="mix-sheet"] button[aria-label="Solo Guitar"]').getAttribute('aria-pressed'), 'false');
    await page.tap('[data-testid="mix-sheet"] button[aria-label="Mute Drums"]');
    await page.tap('[data-testid="mix-sheet"] button[aria-label="Solo Vocals"]');
    // A slider moved by keyboard (a real key event on the real range input).
    await page.focus('[data-testid="mix-sheet"] input[aria-label="Bass level"]');
    for (let i = 0; i < 5; i++) await page.keyboard.press('PageDown');
    await page.waitForFunction(() => window.__snap.stems.find((s) => s.name === 'bass').gain < 0.95, null, { timeout: 5_000 });
    await page.waitForFunction(() => { const g = window.__gains(); return g.vocals > 0.95 && g.drums < 0.02 && g.guitar < 0.02; }, null, { timeout: 5_000 });
    assert.equal(await label(page), 'Only vocals');
    assert.equal(await reset.getAttribute('aria-disabled'), null, 'something to reset');
    await page.tap('[data-testid="mix-reset"]');
    await page.waitForFunction(() => Object.values(window.__gains()).every((v) => v > 0.95), null, { timeout: 5_000 });
    const snap = await page.evaluate(() => window.__snap.stems.map((s) => ({ n: s.name, g: s.gain, m: s.muted, s: s.soloed })));
    assert.ok(snap.every((s) => s.g === 1 && !s.m && !s.s), JSON.stringify(snap));
    assert.equal(await label(page), 'Whole song');
    assert.equal(await reset.getAttribute('aria-disabled'), 'true');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('design audit #6: desktop (1280x800) has the same parts in the same order in its mixer column; no presets, no Mix sheet, no Reset', async () => {
  assert.ok(browser && built, 'setup did not run');
  const { ctx, page, errors } = await openPage(1280, 800, { mobile: false });
  try {
    const d = await page.evaluate(() => ({
      layout: document.querySelector('[data-testid="player"]').dataset.layout,
      parts: [...document.querySelectorAll('aside [data-stem]')].filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.dataset.stem),
      presets: document.querySelectorAll('[data-testid="desk-presets"], [data-preset]').length,
      change: document.querySelector('[data-testid="part-change"]')?.getBoundingClientRect().height > 0,
      sheet: !!document.querySelector('[data-testid="mix-sheet"]'),
      reset: !!document.querySelector('[data-testid="mix-reset"]'),
    }));
    assert.deepEqual(d, { layout: 'desktop', parts: STEMS, presets: 0, change: true, sheet: false, reset: false });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
