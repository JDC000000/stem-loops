// REAL-BROWSER GATE: the player with text drawn at 200 % (issue #1039), in real Chromium, with the
// real PlayerView and the real CSS. A phone's text-size setting enlarges the letters only: the px
// boxes and media queries stay, so words were cut in their pills and ran over each other.
//
// WHAT IT CHECKS at 390x844, 360x800 and 1024x768, with the player itself, the menu, the chord
// shape sheet and (phones) the Mix sheet open:
//   * no word is cut by its box (a scroll area may hold more than it shows; the song title is one
//     line with an ellipsis at every size, and Song info has it whole);
//   * no two words lie over each other;
//   * every control can be scrolled to and tapped; Play is on the first screen;
//   * nothing sticks out sideways.
// And with the "What do you play?" card up, at 320x568, 360x800 and 390x844: the card covers no part
// button and no transport control, and every one of its own buttons can be reached. On a computer
// (1024x768 at 200 %; 1024x600 and 1024x625 at 100 %, short, in a set, parts missing; 1280x800,
// 1024x768 and 1366x625 at 130 % and 200 % with parts missing) no choice the card showed on
// f88253b is out of view (29C).
// The transport while slowed, looping and with a changed mix: every word whole and in its own box.
// A phone on its side (844x390) keeps the normal layout: at 130 % every section chip can be tapped.
// At 100 % the large-text layout is off. It FAILS (does not skip) when Chromium is missing.
// LARGE_SHOTS=<dir> also saves a screenshot of each state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(dirname(fileURLToPath(import.meta.url)), '../../../apps/web'));
const SHOTS = process.env.LARGE_SHOTS;
const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = Array.from({ length: 6 }, (_, i) => ({ startSec: i * 35, endSec: (i + 1) * 35, label: 'x' }));
const SNAP = {
  status: 'playing', positionSec: 41, durationSec: 210, loop: null, error: null, degraded: null,
  stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: name === 'vocals', soloed: false, effectivelySilent: false })),
};
const LIST = { id: 'demo', name: 'Friday gig', is_demo: true, items: ['large-gate', 'next'].map((job_id, position) => ({ item_id: `i${position}`, position, source: 'demo', title: `Song ${position}`, state: 'ready', job_id })) };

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
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'large-gate', phase: { kind: 'ready' }, snapshot: window.__snap, sections: window.__sections, lightAudio: true,
          bpm: 120, musicalKey: 'A minor', title: 'Everybody Sings Along', artist: 'The Royal Sundowners',
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, onSpeed: noop,
        }));`,
      resolveDir: WEB, loader: 'js', sourcefile: 'large-text-entry.js',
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

const settle = (page) => page.evaluate(() => new Promise((r) => { let n = 6; const f = () => (n-- ? requestAnimationFrame(f) : r()); f(); }));

async function open([width, height], percent, snap = SNAP, stored = {}, inSet = true, chords = CHORDS) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  await ctx.addInitScript((kv) => { for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v); }, stored);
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
          `<style>html{-webkit-text-size-adjust:${percent}% !important;text-size-adjust:${percent}% !important}</style></head><body style="margin:0"><div id="root"></div>` +
          `<script>window.__snap=${JSON.stringify(snap)};window.__sections=${JSON.stringify(SECTIONS)};</script><script src="/out.js"></script></body></html>`,
      });
    if (pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (pathname.endsWith('/play-chords')) return route.fulfill(json({ signed_url: '/signed.json', expires_in_sec: 60 }));
    if (pathname === '/signed.json') return route.fulfill(json(chords));
    if (pathname === '/api/set-lists/demo') return route.fulfill(json({ list: LIST }));
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(`http://gate.test/${inSet ? '?set=demo' : ''}`);
  await page.waitForSelector(snap.positionSec > 0 ? '[data-testid="now-shape"]' : '[data-testid="start-card"]');
  if (inSet) await page.waitForSelector('[data-testid="set-next"]');
  await settle(page);
  return { ctx, page, errors };
}

/** Everything wrong with the words and controls inside `scope` now. */
const faults = (scope) => {
  const root = document.querySelector(scope);
  const out = [];
  const texts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const word = n.data.trim();
    const el = n.parentElement;
    if (!word || el.tagName === 'H1' || !el.checkVisibility({ visibilityProperty: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (r.width < 2) continue;
    // The letters, not the line box: about a fifth of the box above and below is empty.
    const slack = r.height * 0.2;
    let hidden = false;
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.clip !== 'auto') { hidden = true; break; } // for screen readers only
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const b = a.getBoundingClientRect();
      if (r.left < b.left - 1 || r.right > b.right + 1) out.push(`cut sideways: "${word}"`);
      if (cs.overflowY === 'hidden' && (r.top + slack < b.top - 1 || r.bottom - slack > b.bottom + 1)) out.push(`cut: "${word}"`);
      if (cs.overflowY !== 'hidden') {
        if (r.bottom - slack > b.bottom || r.top + slack < b.top) hidden = true; // scrolled out of view, not cut
        if (a !== document.querySelector('[data-testid="player"]')) continue;
      }
    }
    if (!hidden && !el.closest('[data-testid="transport"]')) texts.push({ word, el, l: r.left, r: r.right, t: r.top + slack, b: r.bottom - slack });
  }
  for (let i = 0; i < texts.length; i += 1)
    for (let j = i + 1; j < texts.length; j += 1) {
      const a = texts[i];
      const b = texts[j];
      if (a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1) out.push(`"${a.word}" lies over "${b.word}"`);
    }
  for (const c of root.querySelectorAll('button, a, input')) {
    if (c.disabled || !c.checkVisibility() || c.closest('[inert]')) continue;
    c.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = c.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const name = c.getAttribute('data-testid') || c.getAttribute('aria-label') || c.textContent.trim();
    if (!hit || !(c === hit || c.contains(hit))) out.push(`cannot be tapped: ${name}`);
    if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push(`off the side: ${name}`);
  }
  document.querySelector('[data-testid="player"]').scrollTop = 0;
  return [...new Set(out)];
};

for (const vp of [[320, 568], [390, 844], [1024, 768]])
  test(`${vp.join('x')}, text at 200 %: the countdown to the next song of a set is whole`, async () => {
    const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ended' });
    try {
      await page.waitForSelector('[data-testid="set-next-stop"]');
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-next.png` });
      assert.deepEqual(await page.evaluate(faults, '[data-testid="set-next-row"]'), []);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

for (const vp of [[390, 844], [360, 800], [320, 800], [1024, 768]]) {
  const tag = vp.join('x');
  const phone = vp[0] < 1024;
  test(`${tag}, text at 200 %: no word cut or covered, every control in reach`, async () => {
    const { ctx, page, errors } = await open(vp, 200);
    const all = [];
    const look = async (name, scope) => {
      await settle(page);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${tag}-${name}.png` });
      for (const f of await page.evaluate(faults, scope)) all.push(`${name}: ${f}`);
      await settle(page);
    };
    try {
      const play = await page.$eval('[data-testid="transport-play"]', (e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
      if (!play) all.push('Play is not on the first screen');
      await look('player', '[data-testid="player"]');
      if (SHOTS) {
        await page.$eval('[data-testid="player"]', (e) => { e.scrollTop = 9999; });
        await page.screenshot({ path: `${SHOTS}/large-${tag}-end.png` });
        await page.$eval('[data-testid="player"]', (e) => { e.scrollTop = 0; });
      }
      await page.tap('[data-testid="player-more"]');
      await look('menu', '#player-menu');
      await page.keyboard.press('Escape');
      await page.tap('[data-testid="now-shape"]');
      await look('shape', '[data-testid="shape-sheet"]');
      const next = await page.$eval('[data-testid="set-next"]', (e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
      if (!next) all.push('the shape sheet covers "Next song"');
      await page.tap('[data-testid="shape-close"]');
      if (phone) {
        await page.tap('[data-testid="transport"] button[aria-label^="Mix"], [data-testid="transport"] button:has-text("Mix")');
        await look('mix', '[data-testid="mix-sheet"]');
      }
      assert.deepEqual(all, []);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

// Every chord a barre with a long name, so the easiest capo shows in the menu and on the chord shape.
const HARD = (label) => ({ ...CHORDS, segments: CHORDS.segments.map((s, i) => ({ ...s, label: i % 2 ? 'F#:min' : label })) });
for (const [w, h, percent] of [[320, 568, 130], [320, 568, 200], [390, 844, 200], [1024, 768, 200]])
  for (const label of ['C#:min7', 'G#:min7/b7'])
    test(`${w}x${h}, text at ${percent} %, the easiest capo with ${label}: no word cut or covered, before and after it is picked`, async () => {
      const { ctx, page, errors } = await open([w, h], percent, SNAP, {}, false, HARD(label));
      const all = [];
      const look = async (name, scope) => {
        await settle(page);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${w}-${percent}-${label.replace(/\W/g, '')}-${name}.png` });
        for (const f of await page.evaluate(faults, scope)) all.push(`${name}: ${f}`);
      };
      try {
        await page.tap('[data-testid="player-more"]');
        assert.match(await page.textContent('[data-testid="easiest-capo"]'), /^Easiest: Capo \d/);
        await look('menu', '#player-menu');
        await page.keyboard.press('Escape');
        await page.tap('[data-testid="now-shape"]');
        assert.ok(await page.$('[data-testid="shape-capo"]'));
        await look('shape', '[data-testid="shape-sheet"]');
        await page.tap('[data-testid="shape-capo"]');
        await look('shape-on', '[data-testid="shape-sheet"]');
        assert.deepEqual(all, []);
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    });

// Up to 115 % the large-text layout is off, yet at 320 px a long name and the capo pill do not fit one row.
for (const [w, h] of [[320, 568], [360, 800]])
  for (const percent of [100, 112, 115])
    test(`${w}x${h}, text at ${percent} %, the easiest capo beside a long chord name: the name is whole`, async () => {
      const all = [];
      for (const label of ['C#:hdim7/b5', 'G#:minmaj7', 'G#:min7/b7', 'G#:sus4(b7)']) {
        const { ctx, page, errors } = await open([w, h], percent, SNAP, {}, false, HARD(label));
        try {
          assert.equal(await page.locator('[data-large-text]').count(), 0);
          await page.tap('[data-testid="now-shape"]');
          assert.ok(await page.$('[data-testid="shape-capo"]'), label);
          await settle(page);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/small-${w}-${percent}-${label.replace(/\W/g, '')}.png` });
          const [name, cut] = await page.evaluate(() => {
            const e = document.querySelector('[data-testid="shape-name"]');
            return [e.textContent, e.scrollWidth - e.clientWidth];
          });
          if (cut > 0) all.push(`${name}: cut by ${cut} px`);
          for (const f of await page.evaluate(faults, '[data-testid="shape-sheet"]')) all.push(`${name}: ${f}`);
          assert.deepEqual(errors, []);
        } finally {
          await ctx.close();
        }
      }
      assert.deepEqual(all, []);
    });

/** The controls whose centre is not theirs, once each is scrolled into view. */
const unreachable = (sel) => [...document.querySelectorAll(sel)].filter((c) => {
  c.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const r = c.getBoundingClientRect();
  return !c.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
}).map((c) => c.getAttribute('data-testid') || c.getAttribute('aria-label') || c.textContent.trim());

for (const vp of [[320, 568], [360, 800], [390, 844]]) {
  test(`${vp.join('x')}, text at 200 %, the start card up: it covers no control and all of it can be reached`, async () => {
    const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ready', positionSec: 0 });
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-start.png` });
      assert.equal(await page.locator('[data-large-text]').count(), 1);
      assert.deepEqual(await page.evaluate(unreachable, '[data-testid="start-card"] button'), []);
      const covered = await page.evaluate(() => {
        const c = document.querySelector('[data-testid="start-card"]').getBoundingClientRect();
        return [...document.querySelectorAll('[data-testid="part-pills"] button, [data-testid="transport"], [data-testid="transport"] button')]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.top < c.bottom - 0.5 && c.top < r.bottom - 0.5; })
          .map((e) => e.getAttribute('data-testid') || e.textContent.trim());
      });
      assert.deepEqual(covered, []);
      assert.deepEqual(await page.evaluate(unreachable, '[data-testid="transport"] button'), []);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

/** The buttons of the start card that are not whole on the first screen, inside the card. */
const partsOutOfView = () => {
  const card = document.querySelector('[data-testid="start-card"]').getBoundingClientRect();
  return [...document.querySelectorAll('[data-testid^="start-part-"], [data-testid="start-close"]')].filter((e) => {
    const r = e.getBoundingClientRect();
    const own = (y) => e.contains(document.elementFromPoint(r.left + r.width / 2, y));
    return r.bottom > Math.min(card.bottom, innerHeight) || !own(r.top + 2) || !own(r.bottom - 2) || e.scrollWidth > e.clientWidth;
  }).map((e) => e.dataset.testid);
};

for (const vp of [[320, 568], [360, 800], [390, 844]])
  for (const inSet of [false, true])
    test(`${vp.join('x')}, text at 200 %, ${inSet ? 'in a set' : 'the song alone'}: every part of "What do you play?" is in view, and the X stays`, async () => {
      const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ready', positionSec: 0 }, {}, inSet);
      try {
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-parts-${inSet ? 'set' : 'alone'}.png` });
        assert.deepEqual(await page.evaluate(partsOutOfView), []);
        const more = () => page.$eval('[data-testid="start-card"]', (e) => e.hasAttribute('data-more') && getComputedStyle(e, '::after').height === '28px');
        assert.equal(await more(), true, 'nothing says that the card goes on');
        await page.locator('[data-testid="start-whole"]').evaluate((e) => e.scrollIntoView({ block: 'end' }));
        await settle(page);
        assert.equal(await more(), false, 'the end of the card is in view');
        const x = await page.$eval('[data-testid="start-close"]', (e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
        assert.ok(x, 'the X scrolled away');
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    });

for (const vp of [[320, 568], [360, 800], [390, 844]])
  test(`${vp.join('x')}, text at 200 %, a remembered part: the start and "Play the whole song" are in view, and a third choice shows below`, async () => {
    const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ready', positionSec: 0 }, { 'sl.play.part.v1': 'guitar' });
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-again.png` });
      assert.deepEqual(await page.evaluate(partsOutOfView), []);
      const show = await page.evaluate(() => {
        const box = (id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect();
        return [box('start-card').bottom - box('start-whole').bottom, box('start-card').bottom - box('start-change').top];
      });
      assert.ok(show[0] > 0 && show[1] >= 16, `whole song ${show[0]}px, "Change instrument" ${show[1]}px above the card's end`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

/** The choices of the start card (the parts, the X, "Play the whole song", "Change instrument") not whole in view. */
const choicesOutOfView = () => {
  const card = document.querySelector('[data-testid="start-card"]').getBoundingClientRect();
  return [...document.querySelectorAll('[data-testid^="start-part-"], [data-testid="start-close"], [data-testid="start-whole"], [data-testid="start-change"]')].filter((e) => {
    const r = e.getBoundingClientRect();
    const own = (y) => e.contains(document.elementFromPoint(r.left + r.width / 2, y));
    return r.bottom > Math.min(card.bottom, innerHeight) || !own(r.top + 2) || !own(r.bottom - 2) || e.scrollWidth > e.clientWidth;
  }).map((e) => e.dataset.testid);
};

// A computer with the start card up (29C, review R1 of #1131): the card lies over the big chord and
// keeps the current bar line clear only when all of it fits; it never hides a choice that it showed
// before (f88253b). 200 %: all five parts and the X (asking), all three choices (a remembered part).
// 100 %: two parts missing at 1024x600, and a set list at 1024x625 (with and without): every choice.
// 130 % and 200 % with two parts missing (1280x800 and 1366x625 asking, 1024x768 a remembered part):
// the missing-parts notice is drawn above the chords then, as on f88253b, so the card has its room.
const ASK = [...STEMS.slice(0, 5).map((p) => `start-part-${p}`), 'start-close'];
for (const [vp, percent, stored, inSet, missing, want] of [
  [[1024, 768], 200, {}, false, [], ASK],
  [[1024, 768], 200, {}, true, [], ASK],
  [[1024, 768], 200, { 'sl.play.part.v1': 'guitar' }, false, [], ['start-part-guitar', 'start-close', 'start-whole', 'start-change']],
  [[1024, 768], 200, { 'sl.play.part.v1': 'guitar' }, true, [], ['start-part-guitar', 'start-close', 'start-whole', 'start-change']],
  [[1024, 600], 100, {}, false, ['keys', 'vocals'], [...ASK, 'start-whole']],
  [[1024, 625], 100, {}, true, [], [...ASK, 'start-whole']],
  [[1024, 625], 100, {}, true, ['keys', 'vocals'], [...ASK, 'start-whole']],
  // Review R2 of #1131 (M1): large text and two parts missing. f88253b showed every choice here.
  ...[200, 130].flatMap((pc) => [
    [[1280, 800], pc, {}, false, ['keys', 'vocals'], [...ASK, 'start-whole']],
    [[1280, 800], pc, {}, true, ['keys', 'vocals'], [...ASK, 'start-whole']],
    [[1024, 768], pc, { 'sl.play.part.v1': 'guitar' }, false, ['keys', 'vocals'], ['start-part-guitar', 'start-close', 'start-whole', 'start-change']],
    [[1024, 768], pc, { 'sl.play.part.v1': 'guitar' }, true, ['keys', 'vocals'], ['start-part-guitar', 'start-close', 'start-whole', 'start-change']],
    // At 130 % f88253b too showed "Play the whole song" only once the card was scrolled.
    [[1366, 625], pc, {}, false, ['keys', 'vocals'], pc === 200 ? [...ASK, 'start-whole'] : ASK],
  ]),
]) {
  const what = `${vp.join('x')}, text at ${percent} %, ${stored['sl.play.part.v1'] ? 'a remembered part' : 'asking'}${inSet ? ', in a set' : ''}${missing.length ? ', two parts missing' : ''}`;
  test(`${what}, the start card up on a computer: every choice it showed before is in view`, async () => {
    const snap = {
      ...SNAP, status: 'ready', positionSec: 0, degraded: missing.length ? { missing } : null,
      stems: SNAP.stems.map((st) => ({ ...st, muted: false, availability: missing.includes(st.name) ? 'unavailable' : 'ready' })),
    };
    const { ctx, page, errors } = await open(vp, percent, snap, stored, inSet);
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-desk-${what.replace(/[^a-z0-9]+/gi, '-')}.png` });
      assert.equal(await page.locator('[data-layout="desktop"]').count(), 1);
      assert.equal(await page.locator('[data-testid="phone-hero"][data-covered]').count(), 1, 'the card does not lie over the big chord');
      const out = await page.evaluate(choicesOutOfView);
      assert.deepEqual(want.filter((id) => out.includes(id)), [], `out of view: ${out.join(', ')}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

// Review R1 of #1131 (m4 / m2): each half of the large-text speed rule is pinned. At 360x800 the
// smaller padding keeps the three speeds on one row; at 320 and 280 (a folded phone) only the wrap
// keeps them inside the menu.
for (const [vp, oneRow] of [[[360, 800], true], [[320, 800], false], [[280, 653], false]])
  test(`${vp.join('x')}, text at 200 %: the speeds in the menu ${oneRow ? 'share one row' : 'stay inside it'}`, async () => {
    const { ctx, page, errors } = await open(vp, 200);
    try {
      await settle(page);
      await page.tap('[data-testid="player-more"]');
      await settle(page);
      const pills = await page.$$eval('[data-testid="speed-group"] button[data-testid^="speed-"]', (els) => els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.top), r.right, e.scrollWidth > e.clientWidth]; }));
      const menu = await page.$eval('#player-menu', (e) => e.getBoundingClientRect().right);
      assert.equal(pills.length, 3);
      assert.deepEqual(pills.filter(([, right, cut]) => cut || right > menu + 0.5 || right > vp[0]), [], 'a speed is cut or runs past the menu');
      if (oneRow) assert.equal(new Set(pills.map(([top]) => top)).size, 1, 'the three speeds wrap at 360');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

/** The transport's words that leave their own box, lie over other words, or are cut. */
const transportFaults = () => {
  const out = [];
  const box = (id) => document.querySelector(`[data-testid="${id}"]`);
  const loop = box('transport-loop-text');
  if (loop.scrollWidth > loop.clientWidth) out.push('the line over the seek bar is cut');
  const words = [];
  const walker = document.createTreeWalker(box('transport'), NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.data.trim() || getComputedStyle(n.parentElement).clip !== 'auto') continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    const own = n.parentElement.closest('button, [data-testid="transport-speed"]')?.getBoundingClientRect();
    if (own && (r.left < own.left || r.right > own.right || r.top < own.top || r.bottom > own.bottom)) out.push(`outside its box: ${n.data}`);
    if (r.left < 0 || r.right > innerWidth) out.push(`off the side: ${n.data}`);
    words.push([n.data, r]);
  }
  const controls = [...box('transport').querySelectorAll('button')].map((b) => [b.dataset.testid, b.getBoundingClientRect()]);
  for (const list of [words, controls])
    for (const [i, [a, p]] of list.entries())
      for (const [b, q] of list.slice(i + 1)) if (p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1) out.push(`${a} lies over ${b}`);
  for (const [a, p] of controls) if (p.left < 0 || p.right > innerWidth) out.push(`off the side: ${a}`);
  return out;
};

for (const vp of [[320, 568], [360, 800], [390, 844]])
  test(`${vp.join('x')}, text at 200 %, slowed, looping, a changed mix: every word of the transport is whole`, async () => {
    const { ctx, page } = await open(vp, 200, { ...SNAP, status: 'ready', playbackRate: 0.75, loop: SECTIONS[1] }, { 'sl.play.part.v1': 'guitar' });
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-transport.png` });
      assert.match(await page.textContent('[data-testid="transport-loop-text"]'), /^Play mutes guitar · Looping /);
      assert.match(await page.textContent('[data-testid="transport-mix"]'), /muted/);
      assert.deepEqual(await page.evaluate(transportFaults), []);
      // The browser also enlarges a line height given in px (18px to 36px), so the speed pill sets its own.
      const lines = await page.$eval('[data-testid="transport-speed"]', (e) => parseFloat(getComputedStyle(e).lineHeight) / parseFloat(getComputedStyle(e).fontSize));
      assert.ok(lines < 1.4, `the speed pill's line is ${lines} times its letters`);
    } finally {
      await ctx.close();
    }
  });

test('360x800, text at 100 %, looping: "Play mutes guitar" is not cut', async () => {
  const { ctx, page } = await open([360, 800], 100, { ...SNAP, status: 'ready', loop: { ...SECTIONS[1], endSec: SECTIONS[2].endSec } }, { 'sl.play.part.v1': 'guitar' });
  try {
    const inside = await page.$eval('[data-testid="transport-loop-text"]', (e) => {
      const range = document.createRange();
      range.setStart(e.firstChild, 0);
      range.setEnd(e.firstChild, 'Play mutes guitar'.length);
      return range.toString() === 'Play mutes guitar' && range.getBoundingClientRect().right <= e.getBoundingClientRect().right;
    });
    assert.ok(inside);
  } finally {
    await ctx.close();
  }
});

for (const percent of [130, 200])
  test(`844x390, text at ${percent} %: the normal layout, and every section chip can be tapped`, async () => {
    const { ctx, page } = await open([844, 390], percent);
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-844x390-${percent}.png` });
      assert.equal(await page.locator('[data-large-text]').count(), 0);
      assert.equal((await page.$$('[data-testid="section-strip"] button[data-index]')).length, 6);
      assert.deepEqual(await page.evaluate(unreachable, 'fieldset button, [data-testid="transport"] button'), []);
    } finally {
      await ctx.close();
    }
  });

test('390x844, text at 100 %: the large-text layout is off', async () => {
  const { ctx, page } = await open([390, 844], 100);
  try {
    assert.equal(await page.locator('[data-large-text]').count(), 0);
  } finally {
    await ctx.close();
  }
});
