// REAL-BROWSER GATE: on a laptop the green Play button is on the first screen of the player.
// A 1366x768 laptop leaves about 620 to 660px inside the browser. There, a song with two lines
// of chords pushed Play off the bottom, and a long song name cut the key off.
//
// Real Chromium, the real PlayerView and the real CSS, in Inter (the app's font), over a grid of
// window sizes, 1024 to 1920 wide and 500 to 800 high, plus 1920x937:
//   * a song on its own and in a set list ("Next song" row), one and two lines of chords, start
//     card open and closed, chord sheet open: Play, seek, times, restart, Loop, the current chord
//     and its bar line are whole, on top and in the window. From 560px high the player does not
//     scroll; at 500 to 559 only Play must be whole. The chords never sit under the parts row;
//   * a window made smaller while the song is open: the same as one opened at that size;
//   * with a notice as well: Play stays whole and on top, and Tab never lands under the transport;
//   * a phone with the chord sheet open: the player does not scroll;
//   * loading and error: the transport's hint is its own line, the timeline keeps its width;
//   * a very long song name, with and without an artist, alone and in a set with a long name: BPM and key are whole.
//
// It FAILS (does not skip) when Chromium is missing. FIT_SHOTS=<dir> saves screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(dirname(fileURLToPath(import.meta.url)), '../../../apps/web'));
const SHOTS = process.env.FIT_SHOTS;
const FONTS = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const WEIGHTS = [400, 500, 600, 700];
const FONT_CSS = WEIGHTS.map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(/font-${w}.woff2) format('woff2')}`).join('') + ':root,body{--font-sans:GateInter,sans-serif !important}';

const WIDTHS = [1024, 1100, 1280, 1366, 1440, 1920];
const HEIGHTS = [500, 520, 540, 541, 560, 580, 600, 625, 660, 700, 740, 760, 761, 800];
const GRID = [...WIDTHS.flatMap((w) => HEIGHTS.map((h) => [w, h])), [1920, 937]];
const LOOK = [[1366, 625], [1280, 720], [1440, 700], [1024, 600], [1920, 937]];

// 120 BPM, a chord a bar (2 s), 24 bars: four bars to a line.
const CHORDS = {
  segments: Array.from({ length: 24 }, (_, i) => ({ start_sec: i * 2, end_sec: i * 2 + 2, label: ['C:maj', 'G:maj', 'A:min', 'F:maj'][i % 4], confidence: 1 })),
  key: 'C:maj', provider: 'gate', provider_version: '1', duration_sec: 48, model_ms: 1,
};
const SECTIONS = [0, 16, 32].map((s) => ({ startSec: s, endSec: s + 16, label: 'x' }));
const LONG = 'The Very Long Song Name That Goes On And On Until Nobody Can Remember How It Started At All';
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const at = (positionSec, missing = []) => ({
  status: positionSec > 0 ? 'playing' : 'ready', positionSec, durationSec: 48, loop: null, error: null,
  degraded: missing.length ? { missing } : null,
  stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
});

let browser;
let built;
before(async () => {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import './src/app/globals.css';
        const noop = () => {};
        const o = window.__opts;
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'fit-gate', phase: { kind: 'ready' }, snapshot: o.snap, sections: o.sections, lightAudio: true,
          beatGrid: { beatSec: 0.5, anchorSec: 0, measured: true }, bpm: 120, musicalKey: 'A minor', title: o.title, artist: o.artist,
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, onSpeed: noop,
        }));`,
      resolveDir: WEB, loader: 'js', sourcefile: 'fit-desktop-entry.js',
    },
    bundle: true, write: false, outdir: 'out', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    plugins: [{
      name: 'stub-sentry',
      setup(b) {
        b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 'sentry-stub', namespace: 'gate-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
      },
    }],
  });
  built = { js: res.outputFiles.find((f) => f.path.endsWith('.js')).text, css: nextCss(res) };
  browser = await chromium.launch();
});
after(() => browser?.close());

const settle = (page) => page.evaluate(() => new Promise((r) => { let n = 3; const f = () => (n-- ? requestAnimationFrame(f) : r()); f(); }));

async function open([width, height], { snap = at(3), set = false, title = 'Wonderwall', artist = null, listName = 'Friday gig' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const json = (body) => ({ contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('http://gate.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css">' +
          `<style>${FONT_CSS}</style></head><body style="margin:0"><div id="root"></div>` +
          `<script>window.__opts=${JSON.stringify({ snap, sections: SECTIONS, title, artist })};</script><script src="/out.js"></script></body></html>`,
      });
    const font = /^\/font-(\d+)\.woff2$/.exec(pathname);
    if (font) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONTS, `inter-latin-${font[1]}-normal.woff2`)) });
    if (pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (pathname.endsWith('/play-chords')) return route.fulfill(json({ signed_url: '/signed.json', expires_in_sec: 60 }));
    if (pathname === '/signed.json') return route.fulfill(json(CHORDS));
    if (pathname === '/api/set-lists/demo')
      return route.fulfill(json({ list: { id: 'demo', name: listName, is_demo: true, items: ['fit-gate', 'next'].map((job_id, position) => ({ item_id: `i${position}`, position, source: 'demo', title: `Song ${position}`, state: 'ready', job_id })) } }));
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(`http://gate.test/${set ? '?set=demo' : ''}`);
  await page.waitForSelector(snap.positionSec > 0 ? '[data-testid="now-shape"]' : '[data-testid="start-card"]');
  await page.waitForSelector('[data-testid="phone-line-current"]');
  if (set) await page.waitForSelector('[data-testid="set-next"]');
  await page.evaluate((ws) => Promise.all(ws.map((w) => document.fonts.load(`${w} 16px GateInter`))), WEIGHTS);
  await settle(page);
  return { ctx, page, errors };
}

/** What is wrong on the screen now. `full`: the whole player must fit; else only Play. */
const faults = ({ full, card }) => {
  const q = (s) => document.querySelector(s);
  const out = [];
  const whole = (sel, onTop = true) => {
    const e = q(sel);
    if (!e) return out.push(`${sel} is missing`);
    const r = e.getBoundingClientRect();
    if (r.top < -0.5 || r.left < -0.5 || r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5) out.push(`${sel} is cut (${Math.round(r.top)}-${Math.round(r.bottom)} of ${innerHeight})`);
    // Its top, middle and bottom belong to it: nothing lies over it.
    else if (onTop) for (const y of [r.top + 2, (r.top + r.bottom) / 2, r.bottom - 2]) {
      const hit = document.elementFromPoint((r.left + r.right) / 2, y);
      if (!hit || !(e.contains(hit) || hit.contains(e))) { out.push(`${sel} is covered`); break; }
    }
  };
  const t = (id) => `[data-testid="${id}"]`;
  whole(t('transport-play'));
  if (!full) return out;
  if (q(t('transport-play')).offsetHeight < 72) out.push('Play is under 72px');
  for (const id of ['transport-seek', 'transport-restart', 'transport-loop']) whole(t(id));
  whole(`${t('transport')} [class*="times"]`);
  whole(t('playhead-now-name'), false);
  whole(t('phone-line-current'), !card);
  const player = q(t('player'));
  if (player.scrollHeight > player.clientHeight) out.push(`the player scrolls by ${player.scrollHeight - player.clientHeight}px`);
  if (document.scrollingElement.scrollHeight > innerHeight) out.push('the page scrolls');
  const strip = q(t('section-strip')).getBoundingClientRect();
  const area = q(t('player-harmony-track')).getBoundingClientRect();
  if (area.bottom > strip.top + 0.5) out.push('the chord area runs under the parts row');
  for (const id of ['playhead-now-name', 'phone-line-current', 'phone-line-next']) {
    const r = q(t(id))?.getBoundingClientRect();
    if (r && r.bottom > area.bottom + 0.5) out.push(`${id} is cut by the chord area`);
  }
  if (parseFloat(getComputedStyle(q(t('playhead-now-name'))).fontSize) < 44) out.push('the current chord is under 44px');
  return out;
};

const STATES = [
  { name: 'two lines of chords', snap: at(3) },
  { name: 'one line of chords', snap: at(43) },
  { name: 'start card open', snap: at(0), card: true },
  { name: 'chord sheet open', snap: at(3), sheet: true },
];
for (const set of [false, true]) for (const s of STATES)
  test(`${set ? 'in a set' : 'on its own'}, ${s.name}: Play on the first screen at ${GRID.length} window sizes`, async () => {
    const all = [];
    const { ctx, page, errors } = await open([1920, 937], { snap: s.snap, set });
    try {
      if (s.sheet) await page.click('[data-testid="now-shape"]');
      await settle(page);
      // The case holds what it names.
      assert.equal(await page.locator('[data-testid="phone-line-next"]').count(), s.name.startsWith('one') ? 0 : 1);
      assert.equal(await page.locator('[data-testid="start-card"]').count(), s.card ? 1 : 0);
      // From the largest window down, then the five sizes again: the size before must not matter.
      for (const [w, h] of [...GRID].reverse().concat(LOOK)) {
        await page.setViewportSize({ width: w, height: h });
        await settle(page);
        if (s.sheet) assert.equal(await page.locator('[data-testid="shape-sheet"]:visible').count(), 1, `${w}x${h}: the chord sheet closed`);
        for (const f of await page.evaluate(faults, { full: h >= 560, card: !!s.card })) all.push(`${w}x${h}: ${f}`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
    if (all.length) assert.fail(`GATE-FAIL ${all.length}:\n  ${all.join('\n  ')}`);
  });

for (const vp of LOOK) test(`opened at ${vp.join('x')}: Play is on the first screen`, async () => {
  const all = [];
  for (const set of [false, true]) for (const s of STATES) {
    const { ctx, page, errors } = await open(vp, { snap: s.snap, set });
    try {
      if (s.sheet) { await page.click('[data-testid="now-shape"]'); await settle(page); }
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${vp.join('x')}-${set ? 'set' : 'solo'}-${s.name.split(' ')[0]}.png` });
      if (process.env.FIT_LOG) console.log(`# ${vp.join('x')} ${set ? 'set' : 'solo'} ${s.name}: ${JSON.stringify(await page.evaluate(() => { const b = (id) => { const r = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect(); return r ? [Math.round(r.top), Math.round(r.bottom)] : null; }; const p = document.querySelector('[data-testid="player"]'); return { play: b('transport-play'), scroll: p.scrollHeight - p.clientHeight, now: getComputedStyle(document.querySelector('[data-testid="playhead-now-name"]')).fontSize, lines: [b('phone-line-current'), b('phone-line-next')], area: b('player-harmony-track') }; }))}`);
      for (const f of await page.evaluate(faults, { full: true, card: !!s.card })) all.push(`${set ? 'set' : 'solo'}, ${s.name}: ${f}`);
      // The gaps give way first: the second line of chords is still there on a common laptop, in a set too.
      // Not under the start card in a set (29C): the card now covers only the big chord and the bars
      // start below it, so there the second line gives way until the card closes (start-card gate).
      if (vp[0] === 1366 && !s.name.startsWith('one') && !(set && s.card) && await page.locator('[data-testid="phone-line-next"]').count() !== 1) all.push(`${set ? 'set' : 'solo'}, ${s.name}: the second line of chords is gone`);
      const now = await page.$eval('[data-testid="playhead-now-name"]', (e) => parseFloat(getComputedStyle(e).fontSize));
      if (vp[1] === 700 && now < 128) all.push(`${set ? 'set' : 'solo'}, ${s.name}: the current chord is ${now}px, not 128px`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  if (all.length) assert.fail(`GATE-FAIL ${all.length}:\n  ${all.join('\n  ')}`);
});

test('with a notice too: Play stays whole, and Tab never lands under the transport', async () => {
  const all = [];
  for (const set of [false, true]) for (const vp of [[1024, 500], [1024, 560], [1366, 625], [1440, 700]]) {
    const { ctx, page, errors } = await open(vp, { snap: at(3, ['keys']), set });
    const tag = `${vp.join('x')} ${set ? 'set' : 'solo'}`;
    try {
      await page.waitForSelector('[data-testid="player-notice"]');
      for (const f of await page.evaluate(faults, { full: false })) all.push(`${tag}: ${f}`);
      let stops = 0;
      for (let i = 0; i < 60; i += 1) {
        await page.keyboard.press('Tab');
        const r = await page.evaluate(() => {
          const e = document.activeElement;
          if (!e || e === document.body) return null;
          const b = e.getBoundingClientRect();
          const bar = document.querySelector('[data-testid="transport"]').getBoundingClientRect();
          const under = !e.closest('[data-testid="transport"]') && b.bottom > bar.top + 1 && b.top < bar.bottom && b.left < bar.right && b.right > bar.left;
          return { name: e.dataset.testid || e.getAttribute('aria-label') || e.textContent.trim(), under, out: b.bottom < 1 || b.top > innerHeight - 1 };
        });
        if (!r) break;
        stops += 1;
        if (r.under || r.out) all.push(`${tag}: Tab stop "${r.name}" is ${r.under ? 'under the transport' : 'off screen'}`);
      }
      assert.ok(stops > 15, `${tag}: only ${stops} Tab stops`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  if (all.length) assert.fail(`GATE-FAIL ${all.length}:\n  ${all.join('\n  ')}`);
});

// UI audit 12-23 (29C, review R1 of #1109): the transport is one row on a computer. A loading or
// error hint takes its own line under it, so the timeline keeps the row's width.
test('loading and error: the hint is its own line, the timeline keeps its width', async () => {
  const all = [];
  for (const vp of [[1024, 768], [1366, 625], [1920, 1080]]) {
    const widths = {};
    for (const status of ['playing', 'loading', 'error']) {
      const { ctx, page, errors } = await open(vp, { snap: { ...at(3), status } });
      try {
        await settle(page);
        const m = await page.evaluate(() => {
          const b = (id) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
          const hint = b('transport-hint');
          return { seek: b('transport-seek').width, play: b('transport-play'), hint: hint && [hint.top, hint.bottom] };
        });
        widths[status] = m.seek;
        if (status !== 'playing') {
          if (!m.hint) all.push(`${vp.join('x')} ${status}: no hint`);
          else if (m.hint[0] < m.play.bottom - 0.5) all.push(`${vp.join('x')} ${status}: the hint is beside the buttons, not under them`);
          if (Math.abs(m.seek - widths.playing) > 0.5) all.push(`${vp.join('x')} ${status}: the timeline is ${Math.round(m.seek)}px, not ${Math.round(widths.playing)}px`);
        }
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }
  }
  if (all.length) assert.fail(`GATE-FAIL ${all.length}:\n  ${all.join('\n  ')}`);
});

test('a very long song name: the name is shortened, BPM and key are whole', async () => {
  const all = [];
  for (const set of [false, true]) for (const artist of [null, 'The Royal Sundowners and the Midnight Ferry Orchestra']) {
    const { ctx, page, errors } = await open([1920, 937], { title: LONG, artist, set, listName: 'Saturday gig at The Crown with a rather long name for a list' });
    try {
      for (const w of WIDTHS) {
        await page.setViewportSize({ width: w, height: 700 });
        await settle(page);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/long-${w}-${set ? 'set' : 'solo'}${artist ? '-artist' : ''}.png` });
        for (const f of await page.evaluate(() => {
          const out = [];
          const facts = document.querySelector('[data-testid="player-facts"]');
          const range = document.createRange();
          range.selectNodeContents(facts);
          const f = [...range.getClientRects()].filter((r) => r.width > 2).reduce((a, r) => ({ l: Math.min(a.l, r.left), r: Math.max(a.r, r.right) }), { l: 1e9, r: 0 });
          for (let e = facts; e && e.tagName !== 'HEADER'; e = e.parentElement) {
            const b = e.getBoundingClientRect();
            if (f.r > b.right + 1 || f.l < b.left - 1) out.push(`BPM and key are cut by ${e.className} (${Math.round(f.r)} > ${Math.round(b.right)})`);
          }
          if (!/120 BPM · A minor/.test(facts.textContent)) out.push(`reads "${facts.textContent}"`);
          const name = document.querySelector('[data-testid="player-title"]').getBoundingClientRect();
          if (name.width < 80) out.push(`only ${Math.round(name.width)}px of the song name is left`);
          if (name.right > f.l + 1) out.push('the song name lies over the BPM');
          const more = document.querySelector('[data-testid="player-more"]').getBoundingClientRect();
          if (f.r > more.left || more.right > innerWidth) out.push('the menu button is covered or off the side');
          return out;
        })) all.push(`${w} ${set ? 'set' : 'solo'}${artist ? ', with an artist' : ''}: ${f}`);
      }
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  if (all.length) assert.fail(`GATE-FAIL ${all.length}:\n  ${all.join('\n  ')}`);
});

test('a phone: opening the chord sheet does not push the chords and Play down', async () => {
  const all = [];
  for (const [vp, set] of [[[390, 844], true], [[360, 740], false], [[360, 740], true]]) {
    const { ctx, page, errors } = await open(vp, { set });
    try {
      await page.click('[data-testid="now-shape"]');
      await settle(page);
      const by = await page.$eval('[data-testid="player"]', (p) => p.scrollHeight - p.clientHeight);
      if (by > 0) all.push(`${vp.join('x')} ${set ? 'set' : 'solo'}: the player scrolls by ${by}px`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(all, []);
});

test('every gate that bundles the player measures the CSS Next serves', () => {
  assert.equal(nextCss({ outputFiles: [{ path: 'x.css', text: 'a{flex:1 1 0}' }] }), 'a{flex:1 1}', 'nextCss gave back the CSS before the step');
  const dir = dirname(fileURLToPath(import.meta.url));
  const gates = readdirSync(dir).filter((f) => {
    const src = readFileSync(join(dir, f), 'utf8');
    return f.endsWith('.mjs') && /esbuild\.build\(/.test(src) && /components\/(play\/|ChordOverlay)/.test(src);
  });
  assert.ok(gates.includes('play-fit-desktop.test.mjs') && gates.includes('chord-phone-view.harness.mjs'), 'the gates were not found');
  assert.deepEqual(gates.filter((f) => !/css: nextCss\(res\)/.test(readFileSync(join(dir, f), 'utf8'))), [], 'take the CSS from next-css.mjs');
});
