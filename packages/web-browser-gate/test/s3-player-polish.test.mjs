// REAL-BROWSER GATE for the 11-29 prod QA S3 bundle (#555): QA-03, QA-05, QA-06, QA-08.
//
// Real Chromium, the real PlayerView and the real CSS (bundled the way section-strip-fit does),
// a demo song's real section rows (test/fixtures/demo-section-rows.json, Lucky Ticket) and the
// 3m33s chord fixture. Layout cannot be checked in happy-dom (no layout engine), so these live here.
//
//   QA-03  320x568: the ⋯ menu fits the screen (every item inside the viewport, the menu does not
//          scroll), with every item a song can have (chords, speed, capo, count-in, rename, the
//          last-used set list, set lists, feedback); and Play is fully on screen with no scroll in
//          the states a first visit has (pills, the one-time light-audio notice, the first-run hint).
//   QA-05  320 / 360 / 390 wide: the header shows the artist in full (not "T…" / "The R…").
//   QA-06  the "Tap to jump · hold to loop" pill and the "+N more" cue never cover the chord
//          area (phones and desktop, tall and short).
//   QA-08  desktop chips read "Part 1 · 0:00": the space before the "·" is drawn.
//
// It FAILS (does not skip) when Chromium or the page is missing, and asserts that what it
// measured exists (an empty selector cannot pass a "nothing overlaps" check).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LOG = process.env.CHORD_GATE_LOG === '1';

const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));
const LUCKY = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-section-rows.json'), 'utf8')).songs['lucky-ticket'];
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
// The demo header, as JobView passes it for Lucky Ticket (lib/demo-catalog.ts DEMO_ARTIST).
const TITLE = 'Lucky Ticket';
const ARTIST = 'The Royal Sundowners';

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import { deriveSections } from './src/lib/play/sections.ts';
        import './src/app/globals.css';
        const noop = () => {};
        const o = window.__opts;
        const sections = deriveSections(o.rows, { durationSec: o.snap.durationSec });
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'polish-gate', phase: { kind: 'ready' }, snapshot: o.snap, sections,
          lightAudio: o.light, onSpeed: noop,
          bpm: 102, musicalKey: 'A major', title: o.title, artist: o.artist,
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'polish-gate-entry.js',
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
  const css = res.outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: css?.text ?? '' };
}

/**
 * Open the player. `light`: the one-time light-audio notice (a phone's first visit);
 * `hintSeen`: the first-run strip hint already dismissed; `signedIn`: a session cookie and a
 * set list, so the ⋯ menu also has "Add to <last list>".
 */
async function open(browser, built, [width, height], { light = false, hintSeen = false, signedIn = false, touch = width < 1024, artist = ARTIST } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await ctx.addInitScript(([seenLight, seenHint]) => {
    try {
      if (seenLight) localStorage.setItem('sl.play.lightNoteSeen.v1', '1');
      if (seenHint) localStorage.setItem('sl.play.sectionHintSeen.v1', '1');
    } catch { /* none */ }
  }, [!light, hintSeen]);
  if (signedIn) await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', url: 'http://gate.test/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const snap = {
    status: 'ready', positionSec: 10, durationSec: LUCKY.duration_sec,
    stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded: null, error: null,
  };
  const opts = { snap, rows: LUCKY.rows, light, title: TITLE, artist };
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div>' +
          `<script>window.__opts=${JSON.stringify(opts)};</script><script src="/out.js"></script></body></html>`,
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CHORDS) });
    if (u.pathname === '/api/set-lists')
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ lists: [{ id: 'l1', name: 'Friday gig', song_count: 3, updated_at: 'x', has_job: false }] }) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="section-strip"] button', { timeout: 30000 });
  await page.waitForSelector('[data-testid="phone-chords"] [data-testid^="phone-slot-"]', { timeout: 30000 });
  await settle(page);
  return { ctx, page, errors };
}

const settle = async (page) => {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(() => document.fonts.ready);
};

/** Boxes of the screen's parts, in viewport px. */
const SCREEN = () => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right } : null;
  };
  const q = (s) => document.querySelector(s);
  const player = q('[data-testid="player"]');
  const artist = [...q('header').querySelectorAll('span')].find((s) => s.children.length === 0 && s.textContent === window.__opts.artist);
  return {
    innerH: innerHeight,
    innerW: innerWidth,
    playerScroll: player.scrollHeight - player.clientHeight,
    play: box(q('[data-testid="transport-play"]')),
    chords: box(q('[data-testid="player-harmony-track"]')),
    slots: [...document.querySelectorAll('[data-testid="player-harmony-track"] [data-testid^="phone-slot-"]')].map(box).filter(Boolean),
    hint: box(q('[data-testid="section-first-hint"]')),
    more: box(q('[data-testid="section-more"]')),
    notice: box(q('[data-testid="player-notice"]')),
    pills: box(q('[data-testid="part-pills"]')),
    artist: artist
      ? { box: box(artist), clientW: artist.clientWidth, scrollW: artist.scrollWidth, text: artist.textContent }
      : null,
  };
};

const overlaps = (a, b) => !!a && !!b && a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
const inside = (b, w, h) => !!b && b.top >= -0.5 && b.left >= -0.5 && b.bottom <= h + 0.5 && b.right <= w + 0.5;
const fmt = (b) => (b ? `${Math.round(b.top)}-${Math.round(b.bottom)}` : 'none');

let browser;
let built;
test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

// ── QA-03: the ⋯ menu at 320x568 ─────────────────────────────────────────────────────────
for (const vp of [[320, 568], [375, 667]]) {
  test(`QA-03 ⋯ menu @ ${vp[0]}x${vp[1]}, every item a song can have: all on screen, no scroll inside the menu, each item >= 44px tall`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, { signedIn: true });
    try {
      await page.click('[data-testid="player-more"]');
      await page.waitForSelector('[data-testid="player-add-last"]', { timeout: 10000 });
      await settle(page);
      const m = await page.evaluate(() => {
        const menu = document.getElementById('player-menu');
        const r = menu.getBoundingClientRect();
        const items = [...menu.querySelectorAll('button, a[href]')].map((el) => {
          const b = el.getBoundingClientRect();
          return { name: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 24), top: b.top, bottom: b.bottom, left: b.left, right: b.right, h: b.height };
        });
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, scroll: menu.scrollHeight - menu.clientHeight, items, w: innerWidth, h: innerHeight };
      });
      const f = [];
      const names = m.items.map((i) => i.name);
      for (const want of ['See all chords', 'Simple', '100%', 'Lower by one semitone', 'Song info', 'Count-in', 'Rename parts', 'Add to Friday gig', 'Add to set list…', 'Send feedback'])
        if (!names.some((n) => n.startsWith(want))) f.push(`the menu has no "${want}" item, so this case does not test what it names`);
      if (m.scroll > 0) f.push(`the menu scrolls by ${m.scroll}px`);
      for (const i of m.items) {
        if (!inside(i, m.w, m.h)) f.push(`"${i.name}" is outside the ${m.w}x${m.h} screen (${Math.round(i.top)}-${Math.round(i.bottom)}, x ${Math.round(i.left)}-${Math.round(i.right)})`);
        if (i.h + 0.02 < 44) f.push(`"${i.name}" is ${i.h.toFixed(1)}px tall`);
      }
      if (errors.length) f.push(`page errors: ${errors.join(' | ')}`);
      const log = `menu ${Math.round(m.top)}-${Math.round(m.bottom)} (${Math.round(m.height)}px, x ${Math.round(m.left)}-${Math.round(m.right)}), ${m.items.length} items`;
      if (LOG) console.log(`# ${vp.join('x')}: ${log}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length} @ ${vp.join('x')}:\n  ${f.join('\n  ')}\n  # ${log}`);
    } finally {
      await ctx.close();
    }
  });
}

// ── QA-03 / QA-05 / QA-06 on the play screen ─────────────────────────────────────────────
const STATES = [
  { name: 'first visit on a phone (light-audio notice + first-run hint)', light: true },
  { name: 'notice dismissed (pills + first-run hint)' },
  { name: 'returning (pills, no hint)', hintSeen: true },
];
const PHONES = [[320, 568], [360, 800], [390, 844]];
const DESKTOPS = [[1280, 800], [1280, 720], [1280, 600]];

for (const vp of PHONES) {
  test(`QA-03 + QA-05 @ ${vp[0]}x${vp[1]}: Play fully on screen with no scroll, and the artist shown in full, in every first-visit state`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    const log = [];
    for (const s of STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, s);
      try {
        const m = await page.evaluate(SCREEN);
        const tag = `${s.name} @ ${vp.join('x')}`;
        log.push(`${tag}: play ${fmt(m.play)}, notice ${fmt(m.notice)}, pills ${fmt(m.pills)}, artist ${m.artist ? `${m.artist.clientW}/${m.artist.scrollW}px` : 'none'}`);
        if (s.light && !m.notice) f.push(`${tag}: no notice, so this state does not test what it names`);
        if (m.playerScroll > 0) f.push(`${tag}: the player screen scrolls by ${m.playerScroll}px`);
        if (!inside(m.play, m.innerW, m.innerH)) f.push(`${tag}: Play is cut off (${fmt(m.play)} of ${m.innerH})`);
        if (!m.artist) f.push(`${tag}: the artist is not in the header`);
        else {
          if (m.artist.scrollW > m.artist.clientW + 0.5 || m.artist.clientW < 1) f.push(`${tag}: the artist is truncated (${m.artist.clientW}px shown of ${m.artist.scrollW}px)`);
          if (!inside(m.artist.box, m.innerW, m.innerH)) f.push(`${tag}: the artist is off screen`);
        }
        if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (LOG) for (const l of log) console.log(`# ${l}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}\n${log.map((l) => '  # ' + l).join('\n')}`);
  });
}

for (const vp of [...PHONES, ...DESKTOPS]) {
  test(`QA-06 @ ${vp[0]}x${vp[1]}: the first-run hint and the "+N more" cue never cover the chord area`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    const log = [];
    for (const s of STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, s);
      try {
        const m = await page.evaluate(SCREEN);
        const tag = `${s.name} @ ${vp.join('x')}`;
        log.push(`${tag}: chords ${fmt(m.chords)}, hint ${fmt(m.hint)}, cue ${fmt(m.more)}, ${m.slots.length} slots, last slot ${fmt(m.slots[m.slots.length - 1])}`);
        if (!s.hintSeen && !m.hint) f.push(`${tag}: no first-run hint, so this case does not test what it names`);
        if (s.hintSeen && m.hint) f.push(`${tag}: the first-run hint shows although it was seen`);
        if (!m.chords || m.slots.length === 0) f.push(`${tag}: no chord cells measured`);
        for (const [what, b] of [['first-run hint', m.hint], ['"+N more" cue', m.more]]) {
          if (!b) continue;
          if (overlaps(b, m.chords)) f.push(`${tag}: the ${what} (${fmt(b)}) covers the chord area (${fmt(m.chords)})`);
          const hit = m.slots.filter((x) => overlaps(b, x)).length;
          if (hit) f.push(`${tag}: the ${what} covers ${hit} chord cell(s)`);
        }
        if (m.playerScroll > 0) f.push(`${tag}: the player screen scrolls by ${m.playerScroll}px`);
        if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (LOG) for (const l of log) console.log(`# ${l}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}\n${log.map((l) => '  # ' + l).join('\n')}`);
  });
}

// QA-05, the other side: a name longer than the whole line is cut with an ellipsis INSIDE the
// screen (it never pushes the header wider than the phone), and the screen still fits.
test('QA-05 @ 320x568: an artist longer than the line is ellipsised on its own line, inside the screen', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const long = 'The Extraordinarily Long Named Orchestra of Somewhere';
  const { ctx, page, errors } = await open(browser, built, [320, 568], { artist: long, hintSeen: true });
  try {
    const m = await page.evaluate(SCREEN);
    const hscroll = await page.evaluate(() => document.querySelector('[data-testid="player"]').scrollWidth - innerWidth);
    const f = [];
    if (!m.artist) f.push('the artist is not in the header');
    else {
      if (!(m.artist.scrollW > m.artist.clientW)) f.push(`the long name is not cut (${m.artist.clientW}/${m.artist.scrollW}px), so this case does not test what it names`);
      if (!inside(m.artist.box, m.innerW, m.innerH)) f.push(`the artist box runs off the screen (right ${Math.round(m.artist.box?.right)} of ${m.innerW})`);
    }
    if (hscroll > 0) f.push(`the player scrolls sideways by ${hscroll}px`);
    if (m.playerScroll > 0) f.push(`the player screen scrolls by ${m.playerScroll}px`);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

// QA-03 backstop: on a screen too short even for the compact menu (320x480: a phone with the
// keyboard up), the menu stops at the screen's bottom and scrolls inside itself, so
// "Send feedback" is still reachable without scrolling the player.
test('QA-03 ⋯ menu @ 320x480: it ends inside the screen and scrolls inside itself to "Send feedback"', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [320, 480], { signedIn: true });
  try {
    await page.click('[data-testid="player-more"]');
    await page.waitForSelector('[data-testid="player-add-last"]', { timeout: 10000 });
    await settle(page);
    const m = await page.evaluate(async () => {
      const menu = document.getElementById('player-menu');
      const before = menu.getBoundingClientRect();
      const scrolls = menu.scrollHeight - menu.clientHeight;
      menu.scrollTop = menu.scrollHeight;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const fb = document.querySelector('[data-testid="menu-send-feedback"]').getBoundingClientRect();
      const player = document.querySelector('[data-testid="player"]');
      return { bottom: before.bottom, scrolls, fb: { top: fb.top, bottom: fb.bottom, left: fb.left, right: fb.right }, h: innerHeight, w: innerWidth, playerTop: player.scrollTop };
    });
    const f = [];
    if (m.bottom > m.h + 0.5) f.push(`the menu ends at ${Math.round(m.bottom)}, below the ${m.h}px screen`);
    if (!(m.scrolls > 0)) f.push('the menu does not scroll inside itself, so this case does not test what it names');
    if (!inside(m.fb, m.w, m.h)) f.push(`"Send feedback" is not reachable (${Math.round(m.fb.top)}-${Math.round(m.fb.bottom)} of ${m.h})`);
    if (m.playerTop !== 0) f.push(`the player screen scrolled (${m.playerTop}px)`);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

// ── QA-08: "Part 1 · 0:00" on desktop ────────────────────────────────────────────────────
for (const vp of DESKTOPS.slice(0, 1)) {
  test(`QA-08 @ ${vp[0]}x${vp[1]}: every section chip draws a space on BOTH sides of the "·" (not "Part 1· 0:00")`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp);
    try {
      const chips = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="section-strip"] button[data-index]')].map((b) => {
          const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
          const texts = [];
          for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n);
          const sep = texts.find((t) => t.data.includes('·'));
          const name = texts[0];
          const time = texts[texts.length - 1];
          if (!sep || !name || name === sep || time === sep) return { text: b.textContent, broken: true };
          const rectOf = (node, a, z) => {
            const r = document.createRange();
            r.setStart(node, a);
            r.setEnd(node, z);
            return r.getBoundingClientRect();
          };
          const i = sep.data.indexOf('·');
          const nameR = rectOf(name, 0, name.data.length);
          const dot = rectOf(sep, i, i + 1);
          const timeR = rectOf(time, 0, time.data.length);
          return { text: b.textContent, before: dot.left - nameR.right, after: timeR.left - dot.right, dotW: dot.width };
        }),
      );
      const f = [];
      if (chips.length < 5) f.push(`only ${chips.length} chips measured`);
      for (const c of chips) {
        if (c.broken) f.push(`"${c.text}": no name / separator / time text to measure`);
        else {
          if (!(c.dotW > 0)) f.push(`"${c.text}": the "·" is not drawn`);
          if (!(c.before >= 2)) f.push(`"${c.text}": ${c.before.toFixed(1)}px between the name and the "·" (the space is collapsed)`);
          if (!(c.after >= 2)) f.push(`"${c.text}": ${c.after.toFixed(1)}px between the "·" and the time`);
        }
      }
      if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
      if (LOG) for (const c of chips) console.log(`# ${JSON.stringify(c)}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  if (browser) await browser.close();
});
