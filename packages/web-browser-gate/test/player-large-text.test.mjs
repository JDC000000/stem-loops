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
// button and no transport control, and every one of its own buttons can be reached.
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
    if (pathname.endsWith('/play-chords') && !chords) return route.fulfill({ status: 500, body: 'no' });
    if (pathname.endsWith('/play-chords')) return route.fulfill(json({ signed_url: '/signed.json', expires_in_sec: 60 }));
    if (pathname === '/signed.json') return route.fulfill(json(chords));
    if (pathname === '/api/set-lists/demo') return route.fulfill(json({ list: LIST }));
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto(`http://gate.test/${inSet ? '?set=demo' : ''}`);
  // At the end of a set song the countdown card stands over the chords; a part already known has no start card.
  await page.waitForSelector(snap.status === 'ended' ? '[data-testid="set-next-stop"]' : snap.positionSec > 0 ? '[data-testid="now-shape"]' : stored['sl.play.part.v1'] ? '[data-testid="part-line-text"]' : '[data-testid="start-card"]');
  if (inSet && snap.status !== 'ended') await page.waitForSelector('[data-testid="set-next"]');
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
    if (!word || el.closest('h1') || /* the title's one-line cut is R6 (its text sits in the Song info button, QA F1) */ !el.checkVisibility({ visibilityProperty: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (r.width < 2) continue;
    // The letters, not the line box: about a fifth of the box above and below is empty.
    const slack = r.height * 0.2;
    let hidden = false;
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.clip !== 'auto' || cs.clipPath === 'inset(50%)') { hidden = true; break; } // for screen readers only
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const b = a.getBoundingClientRect();
      // The section strip is one row that slides sideways: what is past its edge is out of view, not cut.
      if (a.closest('[data-testid="section-strip"]') && cs.overflowX === 'auto') {
        if (r.left >= b.left && r.right <= b.right) continue;
        hidden = true;
        break;
      }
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
      assert.deepEqual(await page.evaluate(faults, '[data-testid="next-card"]'), []);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

for (const vp of [[390, 844], [360, 800], [1024, 768]]) {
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
        return [...document.querySelectorAll('[data-testid="section-strip"] button, [data-testid="transport"], [data-testid="transport"] button')]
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

// The reason there are no chords stands after the choices here: under the card's end it left them no room.
for (const vp of [[320, 568], [375, 667]])
  test(`${vp.join('x')}, text at 200 %, no chords: every part is whole, and the reason can be reached`, async () => {
    const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ready', positionSec: 0 }, {}, false, null);
    try {
      const why = page.locator('[data-testid="start-card"] [data-testid="completed-job-message"]');
      await why.waitFor({ state: 'attached' });
      await settle(page);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-nochords.png` });
      assert.deepEqual(await page.evaluate(partsOutOfView), []);
      assert.deepEqual(await page.evaluate(unreachable, '[data-testid="start-card"] button'), []);
      await why.evaluate((e) => e.scrollIntoView({ block: 'end' }));
      const seen = await why.evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + 4, r.bottom - 4)); });
      assert.ok(seen, 'the reason cannot be reached');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

// A part already known gets no card: one line by Play says who is playing and opens the part sheet.
for (const vp of [[320, 568], [360, 800], [390, 844]])
  test(`${vp.join('x')}, text at 200 %, a remembered part: no card, the line that names it is whole, and every choice of its sheet can be reached`, async () => {
    const { ctx, page, errors } = await open(vp, 200, { ...SNAP, status: 'ready', positionSec: 0 }, { 'sl.play.part.v1': 'guitar' });
    try {
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/large-${vp.join('x')}-again.png` });
      assert.equal(await page.locator('[data-testid="start-card"]').count(), 0);
      assert.deepEqual(await page.evaluate(unreachable, '[data-testid="part-change"], [data-testid="transport"] button'), []);
      const line = await page.$eval('[data-testid="part-line-text"]', (e) => [e.textContent, e.scrollWidth - e.clientWidth]);
      assert.match(line[0], /guitar/i);
      assert.ok(line[1] <= 0, `"${line[0]}" is cut by ${line[1]}px`);
      await page.tap('[data-testid="part-change"]');
      await page.waitForSelector('[data-testid="part-sheet"]');
      await settle(page);
      assert.deepEqual(await page.evaluate(faults, '[data-testid="part-sheet"]'), []);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });

/** The transport's words that leave their own box, lie over other words, or are cut. */
const transportFaults = () => {
  const out = [];
  const box = (id) => document.querySelector(`[data-testid="${id}"]`);
  const line = box('part-line-text');
  if (line.scrollWidth > line.clientWidth) out.push('the line that names the part is cut');
  const words = [];
  const walker = document.createTreeWalker(box('transport'), NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.data.trim() || getComputedStyle(n.parentElement).clip !== 'auto') continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    const own = n.parentElement.closest('button')?.getBoundingClientRect();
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
      assert.match(await page.textContent('[data-testid="part-line-text"]'), /guitar/i);
      assert.equal(await page.getAttribute('[data-testid="transport-loop"]', 'aria-pressed'), 'true');
      assert.match(await page.textContent('[data-testid="transport-speed"]'), /75%/);
      assert.deepEqual(await page.evaluate(transportFaults), []);
      // The browser also enlarges a line height given in px (18px to 36px), so the speed pill sets its own.
      const lines = await page.$eval('[data-testid="transport-speed"] span + span', (e) => parseFloat(getComputedStyle(e).lineHeight) / parseFloat(getComputedStyle(e).fontSize));
      assert.ok(lines < 1.4, `the speed pill's line is ${lines} times its letters`);
    } finally {
      await ctx.close();
    }
  });

test('360x800, text at 100 %, looping: the line that names the part is not cut', async () => {
  const { ctx, page } = await open([360, 800], 100, { ...SNAP, status: 'ready', loop: { ...SECTIONS[1], endSec: SECTIONS[2].endSec } }, { 'sl.play.part.v1': 'guitar' });
  try {
    const [text, cut] = await page.$eval('[data-testid="part-line-text"]', (e) => [e.textContent, e.scrollWidth - e.clientWidth]);
    assert.match(text, /guitar/i);
    assert.ok(cut <= 0, `"${text}" is cut by ${cut}px`);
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
