// REAL-BROWSER GATE (29C PR-2, #1007): the signed-out sign-up card never covers a control.
//
// The card (PlayerScreen, data-testid player-signup) shows when a signed-out visitor pauses
// after 15 s of play or the demo ends. On a computer and on a phone at least 640px tall it is a
// slim bar in the flow under the header (UI audit 12-23, 29C); on a shorter phone and a phone on
// its side it is an overlay, so the chord stage keeps its height, and it may cover chords. Review
// R2 of #1007 found the overlay covering the landscape part pills (568x320) and the desktop voice
// presets (1024-1300 wide); review R1 of #1109 found the in-flow bar pushing Play off a small
// phone's first screen. This gate mounts the real PlayerView with the card showing (status
// 'ended') at phone portrait, landscape phone and desktop sizes and asserts, at every size:
//   * the card is inside the viewport and below the header (no overlap with it);
//   * it intersects no visible control outside itself and outside the chord stage (part line,
//     section strip, seek line, transport, mixer, header buttons), by the part of it that shows;
//   * its "Start free" and close buttons are >= 44x44;
// and on the small phones (320x568, 360x560, 390x844, 568x320): neither the page nor the player
// scrolls, and Play is whole on the first screen. Review R2 of #1109: the same on phones 640 to
// 759px tall opened from a set list ("Next song" row) and/or with a missing-part notice, which
// keep the overlay (the in-flow bar starts at 760px: 360x759 overlay, 390x760 in the flow); and on
// laptop windows the bar costs the mixer column no height (every Mute and Solo hit-tests to itself).
// It FAILS (does not skip) when Chromium, the page or the card is missing.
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
const LOG = process.env.CHORD_GATE_LOG === '1';
const SLUG = 'lucky-ticket';
const FIX = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${SLUG}.json`), 'utf8'));
const ARTIST = 'The Royal Sundowners';
const TITLE = 'Lucky Ticket';
/** A job id the demo catalog knows (lib/demo-catalog.ts): the end of one of our demos. */
const DEMO_ID = '9c5ba587-2222-4222-8222-222222222222';
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SIZES = ['320x568', '360x560', '390x844', '568x320', '640x360', '667x375', '740x360', '844x390', '932x430', '1024x768', '1100x450', '1100x800', '1280x480', '1280x800', '1440x900'];
const SMALL = ['320x568', '360x560', '390x844', '568x320'];
// [viewport, from a set list, a missing part] (review R2 of #1109).
const TALLER = [['360x640', true, false], ['360x640', false, true], ['375x667', true, false], ['375x667', true, true], ['390x664', true, true], ['393x659', true, false], ['320x640', true, false], ['320x750', true, true], ['360x759', true, true]];
// Laptop windows with the bar: [viewport, from a set list]. (1024x625 and 1366x625 in a set already cover Solo on main, without the bar.)
const LAPTOP = [['1024x625', false], ['1366x625', false], ['1366x657', false], ['1280x720', true], ['1366x768', true], ['1199x719', true], ['1280x800', false]];

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import { deriveSections, beatGridFromLoops } from './src/lib/play/sections.ts';
        import './src/app/globals.css';
        const noop = () => {};
        const root = createRoot(document.getElementById('root'));
        window.__mount = (o) => {
          const sections = deriveSections(o.rows, { durationSec: o.snap.durationSec });
          root.render(React.createElement(PlayerView, {
            key: JSON.stringify(o.meta) + o.vp, jobId: o.jobId ?? 'gate-' + o.slug, phase: { kind: 'ready' }, snapshot: o.snap,
            sections, beatGrid: beatGridFromLoops(o.rows),
            lightAudio: true, onSpeed: noop, bpm: o.meta.bpm, musicalKey: o.meta.key, title: o.meta.title, artist: o.meta.artist,
            onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, signUpHref: o.signUpHref,
          }));
        };
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'signup-card-entry.js',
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

const payload = { key: null, provider: 'klangio', provider_version: 'demo', duration_sec: FIX.duration_sec, model_ms: 1, segments: FIX.segments.map((s) => ({ ...s, confidence: 1 })) };
const rows = FIX.sections.map((s) => ({ section_label: s.label, start_sec: s.start_sec, end_sec: s.end_sec, bpm: FIX.bpm }));
const snap = { status: 'ended', positionSec: 200, durationSec: FIX.duration_sec, stems: STEMS.map((n) => ({ name: n, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })), loop: null, degraded: null, error: null };

async function measure(browser, built, vp, c) {
  const [width, height] = vp.split('x').map(Number);
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  await ctx.addInitScript((semis) => {
    localStorage.setItem('sl.play.sectionHintSeen.v1', '1');
    if (semis) localStorage.setItem('sl.play.transpose.v1.gate-lucky-ticket', String(semis));
  }, c.semis);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html{-webkit-text-size-adjust:${c.percent ?? 100}% !important;text-size-adjust:${c.percent ?? 100}% !important}</style><link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div><script src="/out.js"></script></body></html>` });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/jobs/gate-${SLUG}/play-chords` || u.pathname === `/api/jobs/${DEMO_ID}/play-chords`) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/api/set-lists/demo') {
      const item = (job_id, i) => ({ item_id: `i${i}`, position: i, source: 'demo', title: `Song ${i}`, state: 'ready', job_id });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: 'demo', name: 'Friday gig', is_demo: true, items: [item(`gate-${SLUG}`, 0), item('next-job', 1)] } }) });
    }
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
    return route.fulfill({ status: 404, body: '' });
  });
  try {
    await page.goto(`http://gate.test/${c.set ? '?set=demo' : ''}`);
    await page.waitForFunction(() => typeof window.__mount === 'function', null, { timeout: 30000 });
    const sn = c.missing ? { ...snap, degraded: { missing: ['keys'] }, stems: snap.stems.map((s) => (s.name === 'keys' ? { ...s, availability: 'unavailable' } : s)) } : snap;
    await page.evaluate((o) => window.__mount(o), { slug: SLUG, jobId: c.demo ? DEMO_ID : undefined, vp, rows, snap: sn, signUpHref: '/login', meta: { title: c.title, artist: c.artist, bpm: 102, key: 'A major' } });
    if (c.set) await page.click('[data-testid="set-next-stop"]', { timeout: 30000 }); // the card waits while the next song is about to start
    await page.waitForSelector(`[data-testid="${c.demo ? 'player-demo-end' : 'player-signup'}"]`, { timeout: 30000 });
    if (c.set) await page.waitForSelector('[data-testid="set-next-row"]', { timeout: 30000 });
    if (c.missing) await page.waitForSelector('[data-testid="player-notice"]', { timeout: 30000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    if (process.env.SIGNUP_SHOTS) await page.screenshot({ path: `${process.env.SIGNUP_SHOTS}/signup-${vp}${c.set ? '-set' : ''}${c.missing ? '-missing' : ''}${c.demo ? '-demo-end' : ''}${c.percent ?? ''}.png` });
    const m = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="player-signup"], [data-testid="player-demo-end"]');
      const c = card.getBoundingClientRect();
      const head = document.querySelector('[data-testid="player-title"]').closest('header').getBoundingClientRect();
      const hits = [];
      // Every control outside the card and outside the chord stage (the card may cover chords
      // while paused or ended, never a control the visitor needs: part line, sections, transport, mixer).
      for (const e of document.querySelectorAll('button, a, input, select, [role="slider"], [role="button"], [role="radio"], [role="checkbox"], [role="switch"]')) {
        if (card.contains(e) || e.closest('[data-testid="player-harmony-track"]')) continue;
        const s = getComputedStyle(e);
        if (s.visibility === 'hidden' || s.display === 'none') continue;
        const full = e.getBoundingClientRect();
        const r = { left: full.left, top: full.top, right: full.right, bottom: full.bottom };
        // Only what shows: a section slid out of its row is cut off by the row, not under the card.
        for (let p = e.parentElement; p; p = p.parentElement) {
          const ps = getComputedStyle(p);
          if (ps.overflowX === 'visible' && ps.overflowY === 'visible') continue;
          const b = p.getBoundingClientRect();
          Object.assign(r, { left: Math.max(r.left, b.left), top: Math.max(r.top, b.top), right: Math.min(r.right, b.right), bottom: Math.min(r.bottom, b.bottom) });
        }
        if (r.right - r.left < 1 || r.bottom - r.top < 1) continue;
        if (r.left < c.right - 0.5 && c.left < r.right - 0.5 && r.top < c.bottom - 0.5 && c.top < r.bottom - 0.5)
          hits.push(`${e.getAttribute('data-testid') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 20)} [${[r.left, r.top, r.right, r.bottom].map(Math.round)}]`);
      }
      const own = [card.querySelector('[data-testid="player-signup-action"]'), card.querySelector('[data-testid="player-signup-close"]')].filter(Boolean).map((e) => e.getBoundingClientRect());
      const player = document.querySelector('[data-testid="player"]');
      const p = document.querySelector('[data-testid="transport-play"]').getBoundingClientRect();
      // Every mixer Mute and Solo (computer): on screen and not under another box.
      const mix = [];
      for (const e of document.querySelectorAll('aside [aria-label^="Mute "], aside [aria-label^="Solo "]')) {
        const r = e.getBoundingClientRect();
        const x = (r.left + r.right) / 2;
        const top = document.elementFromPoint(x, r.top + 3);
        const bottom = document.elementFromPoint(x, r.bottom - 3);
        if (!(r.top >= 0 && r.bottom <= innerHeight && top && e.contains(top) && bottom && e.contains(bottom))) mix.push(`${e.getAttribute('aria-label')} [${[r.left, r.top, r.right, r.bottom].map(Math.round)}]`);
      }
      const mixCount = document.querySelectorAll('aside [aria-label^="Mute "], aside [aria-label^="Solo "]').length;
      const next = card.querySelector('[data-testid="player-next-demo"]');
      // Can the person see it whole, without scrolling the card?
      // The green button stands in the card on a computer; on a phone it stays in the transport, so
      // there it is held to the screen instead of the card.
      const whole = (e, free = false) => {
        const r = e.getBoundingClientRect();
        if (free && !card.contains(e)) return r.top >= -0.5 && r.bottom <= innerHeight + 0.5 && e.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
        return r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5 && e.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
      };
      const parts = next ? Object.fromEntries([['title', '#demo-end-title'], ['action', '[data-testid="player-signup-action"]'], ['next', '[data-testid="player-next-demo"]'], ['play', '[data-testid="transport-play"]']].map(([k, q]) => [k, whole(document.querySelector(q), k === 'play')])) : null;
      if (next) own.push(next.getBoundingClientRect());
      const area = document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect();
      return {
        asideTop: document.querySelector('aside[aria-labelledby="mix-h"]')?.getBoundingClientRect().top ?? null,
        titlePx: next ? parseFloat(getComputedStyle(card.querySelector('h2')).fontSize) : null,
        large: !!document.querySelector('[data-large-text]'),
        parts, area: { l: area.left, t: area.top, r: area.right, b: area.bottom },
        fills: ['transport-play', 'player-signup-action'].map((id) => getComputedStyle(document.querySelector(`[data-testid="${id}"]`)).backgroundColor),
        mix, mixCount,
        // The demo end has no × (its own buttons are the way on), and on a computer the replay button is in the card.
        close: !!card.querySelector('[data-testid="player-signup-close"]'), playInCard: card.contains(document.querySelector('[data-testid="transport-play"]')),
        mixShown: [...document.querySelectorAll('aside [aria-label^="Mute "], aside [aria-label^="Solo "]')].filter((e) => getComputedStyle(e).visibility !== 'hidden').length,
        card: { l: c.left, t: c.top, r: c.right, b: c.bottom }, headBottom: head.bottom, vw: innerWidth, vh: innerHeight, hits, own: own.map((r) => [r.width, r.height]),
        scroll: [document.scrollingElement.scrollHeight - innerHeight, player.scrollHeight - player.clientHeight],
        play: [p.left, p.top, p.right, p.bottom],
        // Last, because it scrolls the card to its end: are "Next demo" whole then?
        scrolled: next ? ([card, ...card.querySelectorAll('*')].forEach((e) => { if (/auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = 1e6; }), [whole(next)]) : null,
      };
    });
    assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
    return m;
  } finally {
    await ctx.close();
  }
}


for (const vp of SIZES) {
  test(`${vp}: the sign-up card covers no control and stays under the header`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST });
    if (LOG) console.log(JSON.stringify({ vp, m }));
    assert.ok(m.card.l >= -0.5 && m.card.r <= m.vw + 0.5 && m.card.t >= -0.5 && m.card.b <= m.vh + 0.5, `${vp}: card off-screen ${JSON.stringify(m.card)}`);
    assert.ok(m.card.t >= m.headBottom - 0.5, `${vp}: card top ${m.card.t} overlaps the header (bottom ${m.headBottom})`);
    assert.deepEqual(m.hits, [], `${vp}: the card covers ${m.hits.join(', ')}`);
    for (const [w, h] of m.own) assert.ok(w >= 43.99 && h >= 43.99, `${vp}: a card button is ${w}x${h}`);
  });
}

// 30M: the end of one of our demos (DemoEnd.tsx). The next step stands inside the chord area (on a computer:
// the whole window under the header, where every control is put away), so it covers no control, and its title and buttons are whole on every size.
const DEMO_SIZES = [...SIZES.map((vp) => [vp, false]), ['360x640', true], ['375x667', false]];
for (const [vp, missing] of DEMO_SIZES) {
  test(`${vp}${missing ? ', a part missing' : ''}: the end of a demo shows its title and both buttons whole, inside the chord area`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, demo: true, missing });
    if (LOG) console.log(JSON.stringify({ vp, missing, parts: m.parts, area: m.area, card: m.card, own: m.own }));
    assert.deepEqual(m.parts, { title: true, action: true, next: true, play: true }, `${vp}: cut off or covered`);
    assert.equal(m.close, false, `${vp}: a lone × on the end of a demo`);
    const [w0, h0] = vp.split('x').map(Number);
    assert.equal(m.playInCard, w0 >= 1024 && h0 >= 500, `${vp}: the replay button is in the card on a computer only`);
    // On a computer nothing else is left on screen, so the card's place is the whole window under the header, and it is centred there.
    const area = m.playInCard ? { l: 0, t: m.headBottom, r: m.vw, b: m.vh } : m.area;
    for (const k of ['l', 't']) assert.ok(m.card[k] >= area[k] - 0.5, `${vp}: card ${k} ${m.card[k]} outside its area ${area[k]}`);
    for (const k of ['r', 'b']) assert.ok(m.card[k] <= area[k] + 0.5, `${vp}: card ${k} ${m.card[k]} outside its area ${area[k]}`);
    if (m.playInCard) {
      const [l, , r] = m.play;
      assert.ok(Math.abs((l + r) / 2 - m.vw / 2) <= 1, `${vp}: the replay button is centred at ${(l + r) / 2}, the window at ${m.vw / 2}`);
      assert.equal(Math.round(r - l), 320, `${vp}: the replay button is ${r - l}px wide`);
    }
    for (const [w, h] of m.own) assert.ok(w >= 43.99 && h >= 43.99, `${vp}: a card button is ${w}x${h}`);
    assert.ok(m.scroll[0] <= 0, `${vp}: the page scrolls ${m.scroll[0]}px`);
    assert.equal(m.fills[0], 'rgba(0, 0, 0, 0)', `${vp}: replay is still filled beside the lime Start free`);
    assert.notEqual(m.fills[1], 'rgba(0, 0, 0, 0)', `${vp}: Start free has no fill`);
  });
}

// Reviews R1 of PR 1135: no bar shows at the end of a demo, so on a laptop window the mixer column
// must not rise to stand beside one (Player.module.css: the -102px margin is for the bar only).
for (const [vp] of LAPTOP) {
  test(`${vp}: at the end of a demo the mixer column keeps its place under the header, with every Mute and Solo put away`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, demo: true });
    assert.ok(m.asideTop !== null && m.asideTop >= m.headBottom - 0.5, `${vp}: the mixer column starts at ${m.asideTop}, above the header's bottom edge ${m.headBottom}`);
    assert.equal(m.mixCount, STEMS.length * 2, `${vp}: ${m.mixCount} Mute/Solo buttons`);
    assert.equal(m.mixShown, 0, `${vp}: ${m.mixShown} Mute/Solo buttons still show with nothing to mix`);
  });
}

for (const [vp, percent] of [['320x568', 200], ['390x844', 200], ['360x640', 150], ['1280x800', 200]]) {
  test(`${vp}, text at ${percent} %: the end of a demo still shows its title, Start free and the replay button whole`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, demo: true, percent });
    assert.equal(m.large, true, 'the enlarged-text layout is off');
    assert.deepEqual([m.parts.title, m.parts.action, m.parts.play], [true, true, true], `${vp}: ${JSON.stringify(m.parts)}`);
    assert.ok(m.titlePx >= 26, `${vp}: the title is ${m.titlePx}px, smaller than at normal text size`);
  });
}

// A phone on its side keeps its normal layout with enlarged text; the card must not slide under the header.
for (const [vp, percent] of [['568x320', 150], ['568x320', 200], ['667x375', 200]]) {
  test(`${vp}, text at ${percent} %: the end of a demo stays under the header, and everything in it can be reached`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, demo: true, percent });
    assert.ok(m.card.t >= m.headBottom - 0.5, `${vp}: the card starts at ${m.card.t}, above the header's bottom edge ${m.headBottom}`);
    assert.equal(m.parts.play, true, `${vp}: the replay button is cut off or covered`);
    assert.equal(m.scrolled[0], true, `${vp}: after scrolling the card to its end, Next demo is whole`);
  });
}

for (const [vp, set, missing] of TALLER) {
  test(`${vp}${set ? ', from a set list' : ''}${missing ? ', a part missing' : ''}: with the sign-up card showing, nothing scrolls and Play is whole on the first screen`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, set, missing });
    if (LOG) console.log(JSON.stringify({ vp, set, missing, scroll: m.scroll, play: m.play, card: m.card }));
    assert.ok(m.scroll[0] <= 0 && m.scroll[1] <= 0, `${vp}: scrolls (page ${m.scroll[0]}px, player ${m.scroll[1]}px)`);
    const [l, t, r, b] = m.play;
    assert.ok(l >= -0.5 && t >= -0.5 && r <= m.vw + 0.5 && b <= m.vh + 0.5, `${vp}: Play is not whole on screen [${m.play.map(Math.round)}]`);
    assert.deepEqual(m.hits, [], `${vp}: the card covers ${m.hits.join(', ')}`);
  });
}

for (const [vp, set] of LAPTOP) {
  test(`${vp}${set ? ', from a set list' : ''}: with the sign-up bar showing, every Mute and Solo is on screen, uncovered`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST, set });
    if (LOG) console.log(JSON.stringify({ vp, set, mix: m.mix, card: m.card, scroll: m.scroll }));
    assert.equal(m.mixCount, STEMS.length * 2, `${vp}: ${m.mixCount} Mute/Solo buttons`);
    assert.deepEqual(m.mix, [], `${vp}: not reachable without a scroll: ${m.mix.join(', ')}`);
    assert.ok(m.scroll[0] <= 0, `${vp}: the page scrolls ${m.scroll[0]}px`);
    assert.deepEqual(m.hits, [], `${vp}: the card covers ${m.hits.join(', ')}`);
  });
}

for (const vp of SMALL) {
  test(`${vp}: with the sign-up card showing, nothing scrolls and Play is whole on the first screen`, async () => {
    const m = await measure(browser, built, vp, { semis: 0, title: TITLE, artist: ARTIST });
    if (LOG) console.log(JSON.stringify({ vp, scroll: m.scroll, play: m.play }));
    assert.ok(m.scroll[0] <= 0 && m.scroll[1] <= 0, `${vp}: scrolls (page ${m.scroll[0]}px, player ${m.scroll[1]}px)`);
    const [l, t, r, b] = m.play;
    assert.ok(l >= -0.5 && t >= -0.5 && r <= m.vw + 0.5 && b <= m.vh + 0.5, `${vp}: Play is not whole on screen [${m.play.map(Math.round)}]`);
  });
}

let browser;
let built;
test.before(async () => {
  built = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
});
test.after(async () => {
  await browser?.close();
});
