// REAL-BROWSER GATE: the line by Play that says who is playing, and its "Who are you playing
// for?" sheet, driven by REAL touch input against the REAL WebAudioPlayEngine (a real
// AudioContext and real GainNodes), in real Chromium. It took over from the part pills' gate.
//
// WHAT IT CHECKS
//   1. A part picked in the sheet: that GainNode goes to 0, the others stay at 1, the sheet closes
//      and the line says "Without guitar". Another part brings the first one back.
//   2. "Hear only guitar": every other GainNode goes to 0. "Whole song": all back to 1.
//   3. NEVER TOTAL SILENCE: after each of 40 seeded random picks a GainNode is above 0, and the
//      line says what the gains are.
//   4. No restart and no reseek through all of it: no new buffer source is started and the
//      playhead never moves backwards (Stories 2.5 / 2.6).
//   5. The line's words are whole beside Mix at 320, 360 and 390 px, for the longest line too.
//
// HOW IT IS KEPT HONEST. It FAILS (does not skip) when Chromium or the page is
// missing, and it asserts the engine actually reached `playing` and that the
// gain nodes it reads exist, so a page that never loaded cannot pass.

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

/** A GainNode is "audible" above this (the ramps are setTargetAtTime: never exactly 0). */
const AUDIBLE = 0.05;
/** Settling time after a mix change: setTargetAtTime's time constant is ~10-20 ms. */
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
window.__starts = 0;
const engine = new WebAudioPlayEngine({
  createAudioContext: (opts) => {
    const ctx = new AudioContext(opts);
    const orig = ctx.createBufferSource.bind(ctx);
    ctx.createBufferSource = () => { const s = orig(); const st = s.start.bind(s); s.start = (...a) => { window.__starts++; return st(...a); }; return s; };
    return ctx;
  },
});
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
    jobId: 'part-line-gate', phase, snapshot: snap, sections: SECTIONS, title: 'Part line gate',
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
    stdin: { contents: ENTRY, resolveDir: WEB, loader: 'js', sourcefile: 'part-line-gate-entry.js' },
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

async function openPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://part.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://part.test/');
  await page.waitForFunction(() => window.__snap && window.__snap.status === 'ready', null, { timeout: 30_000 });
  // The first visit asks. Closing the card says nothing, so the line asks instead.
  await page.waitForSelector('[data-testid="start-card"]', { timeout: 30_000 });
  await page.tap('[data-testid="start-close"]');
  await page.waitForSelector('[data-testid="part-change"]', { timeout: 30_000 });
  return { ctx, page, errors };
}

const settle = (page) => page.waitForTimeout(SETTLE_MS);
const gains = (page) => page.evaluate(() => window.__gains());
const line = (page) => page.locator('[data-testid="part-line-text"]').innerText();
const pick = async (page, id) => {
  await page.tap('[data-testid="part-change"]');
  await page.waitForSelector('[data-testid="part-sheet"]');
  await page.tap(`[data-testid="part-pick-${id}"]`);
  await page.waitForSelector('[data-testid="part-sheet"]', { state: 'detached' });
  await settle(page);
};
const ALL = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const PARTS = ['guitar', 'bass', 'keys', 'drums', 'vocals'];
/** Exactly `silent` are at 0, every other part at full. */
const mix = (g, silent, tag) => {
  for (const s of ALL) assert.ok(silent.includes(s) ? g[s] < 0.02 : g[s] > 0.95, `${tag}: ${s} is at ${g[s]}`);
};

test('the part sheet drives the real engine: a part out, another part, only mine, the whole song; no restart, no reseek', async () => {
  assert.ok(browser && built, 'setup did not run');
  const { ctx, page, errors } = await openPage(390, 844);
  try {
    // Nobody has said who they are: the line says what plays and asks.
    assert.equal(await line(page), 'Whole song');
    await page.evaluate(() => window.__engine.play());
    await page.waitForFunction(() => window.__snap.status === 'playing', null, { timeout: 10_000 });
    await settle(page);
    const starts0 = await page.evaluate(() => window.__starts);
    assert.ok(starts0 >= 6, `the engine started ${starts0} sources`);
    const g0 = await gains(page);
    assert.deepEqual(Object.keys(g0).sort(), [...ALL].sort(), 'the gain nodes exist');
    mix(g0, [], 'at the start');

    let lastPos = await page.evaluate(() => window.__snap.positionSec);
    for (const [id, silent, words] of [
      ['guitar', ['guitar'], 'Without guitar'],
      ['vocals', ['vocals'], 'Without vocals'],
      ['only', ALL.filter((s) => s !== 'vocals'), 'Only vocals'],
      ['whole', [], 'Whole song'],
      ['drums', ['drums'], 'Without drums'],
      ['whole', [], 'Whole song'],
    ]) {
      await pick(page, id);
      mix(await gains(page), silent, id);
      assert.equal(await line(page), words);
      const p = await page.evaluate(() => window.__snap.positionSec);
      assert.ok(p >= lastPos, `${id}: the playhead went back (${lastPos} -> ${p})`);
      lastPos = p;
      assert.equal(await page.evaluate(() => window.__snap.status), 'playing', `${id}: the song stopped`);
    }
    assert.equal(await page.evaluate(() => window.__starts), starts0, 'a mix change started new sources (a restart or reseek)');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('never total silence: 40 seeded random picks on the real engine always leave a part sounding, and the line says which', async () => {
  assert.ok(browser && built, 'setup did not run');
  const { ctx, page, errors } = await openPage(390, 844);
  try {
    await page.evaluate(() => window.__engine.play());
    await page.waitForFunction(() => window.__snap.status === 'playing', null, { timeout: 10_000 });
    const starts0 = await page.evaluate(() => window.__starts);
    let seed = 331;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const seen = new Set();
    let mine = null;
    for (let step = 0; step < 40; step++) {
      const from = mine ? [...PARTS, 'whole', 'only', 'only'] : PARTS;
      const id = from[Math.floor(rnd() * from.length)];
      await pick(page, id);
      seen.add(id);
      if (PARTS.includes(id)) mine = id;
      const g = await gains(page);
      const tag = `step ${step} (${id})`;
      assert.ok(Math.max(...Object.values(g)) > AUDIBLE, `${tag}: total silence ${JSON.stringify(g)}`);
      const on = ALL.filter((s) => g[s] > AUDIBLE);
      const want = on.length === ALL.length ? 'Whole song' : on.length === 1 ? `Only ${on[0]}` : `Without ${ALL.find((s) => !on.includes(s))}`;
      assert.equal(await line(page), want, tag);
    }
    assert.equal(seen.size, PARTS.length + 2, `only ${[...seen]} were picked`);
    assert.equal(await page.evaluate(() => window.__starts), starts0, 'no restart through 40 mix changes');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('the line is whole beside Mix at 320, 360 and 390, in every state', async () => {
  assert.ok(browser && built, 'setup did not run');
  for (const [w, h] of [[320, 568], [360, 800], [390, 844]]) {
    const { ctx, page } = await openPage(w, h);
    try {
      const fits = async (tag) => {
        const m = await page.evaluate(() => {
          const b = document.querySelector('[data-testid="part-change"]');
          const r = b.getBoundingClientRect();
          const mixButton = document.querySelector('[data-testid="transport-mix"]').getBoundingClientRect();
          return { text: b.innerText.replace(/\s+/g, ' '), h: r.height, right: r.right, mixLeft: mixButton.left, left: r.left, cut: [...b.querySelectorAll('span')].filter((s) => s.scrollWidth > s.clientWidth + 0.5 && getComputedStyle(s).overflow !== 'visible').map((s) => s.textContent) };
        });
        assert.deepEqual(m.cut, [], `${w} ${tag}: cut in "${m.text}"`);
        assert.ok(m.left >= 0 && m.right <= m.mixLeft, `${w} ${tag}: "${m.text}" runs under Mix (${m.right} > ${m.mixLeft})`);
        assert.ok(m.h >= 43.99, `${w} ${tag}: ${m.h}px tall`);
      };
      await fits('not asked yet'); // the longest action: "Pick your part"
      for (const p of PARTS) {
        await pick(page, p);
        await fits(p);
      }
      await page.evaluate(() => { window.__engine.setMute('vocals', true); window.__engine.setMute('drums', true); });
      await settle(page);
      assert.equal(await line(page), 'Your own mix');
      await fits('own mix');
    } finally {
      await ctx.close();
    }
  }
});
