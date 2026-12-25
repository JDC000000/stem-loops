// REAL-BROWSER GATE for the 11-29 prod QA S3 bundle (#555): QA-03, QA-05, QA-06, QA-08.
//
// Real Chromium, the real PlayerView and the real CSS (bundled the way section-strip-fit does),
// a demo song's real section rows (test/fixtures/demo-section-rows.json, Lucky Ticket) and the
// 3m33s chord fixture. Layout cannot be checked in happy-dom (no layout engine), so these live here.
//
//   QA-03  320x568: the ⋯ menu fits the screen (every item inside the viewport, the menu does not
//          scroll), with every item a song can have (design D6, audit #2: all chords,
//          capo, count-in, add to set list, song info, feedback); and Play is fully on screen with no scroll in
//          the states a first visit has (the line that names the part; no light-audio notice since
//          #616, design audit #4) and with a real notice bar (a missing stem).
//   QA-05  phones: the header leaves the artist out (never "T…" / "The R…"), and Song info names
//          it whole; a computer shows it, cut only when the line is full.
//   QA-06  nothing lies over the chord area: the section strip, the line that names the part and
//          the transport stay clear of it (phones and desktop, tall and short).
//   QA-08  desktop chips read "Section 1 · 0:00": the space before the "·" is drawn.
//
// It FAILS (does not skip) when Chromium or the page is missing, and asserts that what it
// measured exists (an empty selector cannot pass a "nothing overlaps" check).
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
        const sections = deriveSections(o.rows, { durationSec: o.snap.durationSec || o.dur });
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'polish-gate', phase: o.phase, snapshot: o.snap, sections,
          lightAudio: o.light, onSpeed: noop,
          bpm: o.bpm, musicalKey: o.key, title: o.title, artist: o.artist,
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
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: nextCss(res) };
}

/**
 * Open the player. `light`: the phone's light-audio path (since #616 it shows no notice bar);
 * `missing`: stems that failed to load, so the notice bar shows a real problem; `signedIn`: a session cookie and a
 * set list, so the ⋯ menu also has "Add to <last list>".
 */
async function open(browser, built, [width, height], { light = false, missing = [], signedIn = false, touch = width < 1024, artist = ARTIST, bpm = 102, chords = true, loop = null, title = TITLE, transpose = 0, loading = false, counts = null, pos = 10, key = 'A major', chordSegments = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await ctx.addInitScript((semis) => {
    try {
      // lib/play/transpose.ts TRANSPOSE_KEY_PREFIX + the gate's job id: -2 shows "Capo 2".
      if (semis) localStorage.setItem('sl.play.transpose.v1.polish-gate', String(semis));
    } catch { /* none */ }
  }, transpose);
  if (signedIn) await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', url: 'http://gate.test/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // `loading`: the stems still downloading (Player's phase 'loading' with its IDLE_SNAPSHOT:
  // no stems, position 0, so nothing is playable and Now shows its "—" placeholder).
  const snap = loading
    ? { status: 'idle', positionSec: 0, durationSec: 0, stems: [], loop: null, degraded: null, error: null }
    : {
      status: 'ready', positionSec: pos, durationSec: LUCKY.duration_sec,
      stems: STEMS.map((name) => ({ name, availability: missing.includes(name) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
      loop, degraded: missing.length ? { missing } : null, error: null,
    };
  const opts = { snap, rows: LUCKY.rows, light, title, artist, bpm, key: bpm === null ? null : key, phase: { kind: loading ? 'loading' : 'ready', ...(loading && counts ? counts : {}) }, dur: LUCKY.duration_sec };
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
    if (u.pathname.endsWith('/play-chords') && !chords) return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(chordSegments ? { ...CHORDS, segments: chordSegments } : CHORDS) });
    if (u.pathname === '/api/set-lists')
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ lists: [{ id: 'l1', name: 'Friday gig', song_count: 3, updated_at: 'x', has_job: false }] }) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  await page.goto('http://gate.test/');
  // While loading the strip has no buttons yet (nothing is playable): wait for the player.
  await page.waitForSelector(loading ? '[data-testid="player"]' : '[data-testid="section-strip"] button', { timeout: 30000 });
  if (chords && !(chordSegments && !chordSegments.some((x) => x.label !== 'N'))) await page.waitForSelector('[data-testid="phone-chords"] [data-testid^="phone-slot-"]', { timeout: 30000 });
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
    strip: box(q('[data-testid="section-strip"]')),
    transport: box(q('[data-testid="transport"]')),
    notice: box(q('[data-testid="player-notice"]')),
    part: box(q('[data-testid="part-line-text"]')),
    artist: artist
      ? { box: box(artist), clientW: artist.clientWidth, scrollW: artist.scrollWidth, text: artist.textContent }
      : null,
  };
};

const overlaps = (a, b) => !!a && !!b && a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
const inside = (b, w, h) => !!b && b.top >= -0.5 && b.left >= -0.5 && b.bottom <= h + 0.5 && b.right <= w + 0.5;
const fmt = (b) => (b ? `${Math.round(b.top)}-${Math.round(b.bottom)}` : 'none');
/**
 * Sibling targets that cover each other (#596): every pair of named boxes whose intersection is
 * more than `tol` px on BOTH axes. Missing boxes (null) are skipped; an empty box (display:none,
 * 0x0) can never be reported, as its intersection is <= 0 px on one axis; touching edges (0 px)
 * are not an overlap. Returns one line per
 * pair: "+" and "Reset" overlap by 2.8x44.0px.
 */
const overlapPairs = (boxes, tol = 0.5) => {
  const live = boxes.filter(Boolean);
  const out = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i];
      const b = live[j];
      const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (dx > tol && dy > tol) out.push(`"${a.name}" and "${b.name}" overlap by ${dx.toFixed(1)}x${dy.toFixed(1)}px`);
    }
  }
  return out;
};

// The helper itself, on made-up boxes (no browser): it must find a 2.8px overlap and must not
// report touching, tolerance-sized, stacked, side-by-side-in-other-rows or empty boxes.
test('#596 overlapPairs: finds sibling targets that cover each other, and nothing else', () => {
  const b = (name, left, right, top = 0, bottom = 44) => ({ name, left, right, top, bottom });
  // The measured "Capo 6" row at 318x568 with an ~8% wider font: + 198.1-242.1, Reset 239.3-299.0.
  assert.deepEqual(overlapPairs([b('−', 86.2, 130.2), b('Capo 6', 136.2, 192.1), b('+', 198.1, 242.1), b('Reset', 239.3, 299)]), ['"+" and "Reset" overlap by 2.8x44.0px']);
  // The same row at this box's font: 6px between + and Reset.
  assert.deepEqual(overlapPairs([b('−', 86.2, 130.2), b('Capo 6', 136.2, 187.3), b('+', 193.3, 237.3), b('Reset', 243.3, 299)]), []);
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 10, 20)]), [], 'touching edges are not an overlap');
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 9.5, 20)]), [], '0.5px (the tolerance) is not an overlap');
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 9.4, 20)]), ['"a" and "b" overlap by 0.6x44.0px']);
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 8, 20)], 3), [], 'a wider tolerance is honoured');
  // #593 R5: the same on y (a y term that ignored `tol` passed every other case).
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 42, 88)], 3), [], 'a wider tolerance is honoured on y');
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 40, 88)], 3), ['"a" and "b" overlap by 100.0x4.0px'], 'and a y overlap past it is reported');
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 44, 88)]), [], 'stacked rows do not overlap');
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 43, 88)]), ['"a" and "b" overlap by 100.0x1.0px']);
  assert.deepEqual(overlapPairs([b('a', 0, 40, 0, 44), b('b', 60, 100, 0, 44)]), [], 'side by side with a gap');
  assert.deepEqual(overlapPairs([b('a', 0, 40, 0, 44), b('b', 30, 100, 50, 94)]), [], 'overlapping columns in different rows');
  assert.deepEqual(overlapPairs([b('outer', 0, 100), b('inner', 20, 30, 10, 20)]), ['"outer" and "inner" overlap by 10.0x10.0px'], 'one inside the other');
  assert.deepEqual(overlapPairs([b('hidden', 50, 50, 0, 0), b('a', 0, 100)]), [], 'an empty box is skipped');
  assert.deepEqual(overlapPairs([b('flat', 0, 100, 20, 20), b('a', 0, 100)]), [], 'a zero-height box is skipped');
  assert.deepEqual(overlapPairs([null, b('a', 0, 10), undefined]), []);
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 5, 15), b('c', 12, 20)]), ['"a" and "b" overlap by 5.0x44.0px', '"b" and "c" overlap by 3.0x44.0px']);
  assert.deepEqual(overlapPairs([b('a', 0, 10)]), [], 'a box does not overlap itself');
  // #593 R4: the y axis has the same 0.5px tolerance as x (0.5 is clean, 0.25 too, 0.625 is reported) ...
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 43.5, 88)]), [], 'a 0.5px vertical overlap (the tolerance) is not an overlap');
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 43.75, 88)]), [], 'a 0.25px vertical overlap is within the tolerance');
  assert.deepEqual(overlapPairs([b('a', 0, 100, 0, 44), b('b', 0, 100, 43.375, 88)]), ['"a" and "b" overlap by 100.0x0.6px']);
  // ... and every pair is compared, not only neighbours in the list.
  assert.deepEqual(overlapPairs([b('a', 0, 10), b('b', 20, 30), b('c', 5, 15)]), ['"a" and "c" overlap by 5.0x44.0px'], 'non-adjacent boxes are compared');
});


/**
 * The every-state menu's findings from one measurement (pure, so the unit test below can feed
 * it a made-up layout: #593 R5). `st` is the MENU_STATES entry, `tag` prefixes each line.
 */
export function menuFindings(tag, st, m) {
  const f = [];
  const names = m.items.map((i) => i.name);
  const want = ['Count in every time', 'Add to set list…', 'Song info', 'Send feedback'];
  if (st.chords !== false) want.push('See all chords', 'Lower by one semitone');
  for (const x of want) if (!names.some((n) => n.startsWith(x))) f.push(`${tag}: no "${x}" item, so this case does not test what it names`);
  // Design D6 (audit #2): the chord view is in the All chords sheet, Rename parts in Song info,
  // and the set lists are ONE item ("Add to set list…", the quick add is in its sheet).
  for (const x of ['Simple', 'Detailed', 'Rename parts']) if (names.some((n) => n.startsWith(x))) f.push(`${tag}: "${x}" is in the ⋯ menu (D6 moved it out)`);
  if (names.some((n) => n.startsWith('Add to ') && n !== 'Add to set list…')) f.push(`${tag}: a quick "Add to <list>" is in the ⋯ menu (D6: one set-list item)`);
  // Speed has its own button by Play.
  for (const n of names) if (/^\d+%/.test(n)) f.push(`${tag}: the speed "${n}" is in the ⋯ menu`);
  if (st.chords === false && names.some((n) => n.startsWith('See all chords'))) f.push(`${tag}: chord items shown with no chords`);
  if (Boolean(st.easiest) !== names.some((n) => n.startsWith('Easiest: Capo '))) f.push(`${tag}: the easiest capo pill ${st.easiest ? 'is missing' : 'shows'}`);
  if (m.scroll > 0) f.push(`${tag}: the menu scrolls by ${m.scroll}px`);
  // overlapPairs skips null: with chords the value text must have been measured (#593 R5).
  if (st.chords !== false && !m.valText) f.push(`${tag}: no transpose value text measured`);
  for (const o of overlapPairs([...m.items, m.valText])) f.push(`${tag}: ${o}`);
  for (const i of m.items) {
    if (!inside(i, m.w, m.h)) f.push(`${tag}: "${i.name}" is outside the screen (${Math.round(i.top)}-${Math.round(i.bottom)}, x ${Math.round(i.left)}-${Math.round(i.right)})`);
    if (i.h + 0.02 < 44) f.push(`${tag}: "${i.name}" is ${i.h.toFixed(1)}px tall`);
  }
  const transposed = (st.act ?? []).some((a) => a.startsWith('transpose'));
  if (transposed) {
    if (!m.reset) f.push(`${tag}: no "Reset to original chords" while transposed`);
    else {
      if (m.reset.name !== 'Reset to original chords') f.push(`${tag}: the reset is named "${m.reset.name}"`);
      if (m.reset.text !== 'Reset') f.push(`${tag}: the compact reset reads "${m.reset.text}", want "Reset"`);
      if (Math.abs(m.reset.top - m.downTop) > 1) f.push(`${tag}: the reset is not in the stepper's row (${Math.round(m.reset.top)} vs ${Math.round(m.downTop)})`);
      if (m.reset.w < 44) f.push(`${tag}: the reset is ${m.reset.w.toFixed(1)}px wide`);
      // The value cell grows with its text, so the value's own box never clips: what spills
      // is the stepper (− value +), past its box and into Reset (#596).
      if (!m.value || m.value.stepperOver > 0.5) f.push(`${tag}: the transpose value "${m.value?.text}" does not fit: the stepper overflows its box by ${m.value?.stepperOver}px`);
    }
  }
  // One line under the toggle says what it does, or why it cannot be turned on; it is read out too.
  if (!m.note) f.push(`${tag}: no line under the count-in toggle`);
  else {
    if (!(m.note.h > 10)) f.push(`${tag}: the count-in line is not visible (${m.note.h.toFixed(1)}px)`);
    if (!inside(m.note, m.w, m.h)) f.push(`${tag}: the count-in line is outside the screen (${Math.round(m.note.top)}-${Math.round(m.note.bottom)})`);
    if (/tempo|BPM/i.test(m.note.text) !== (st.bpm === null)) f.push(`${tag}: the count-in line reads "${m.note.text}"`);
  }
  if (st.name === 'count-in on' && m.countIn !== 'true') f.push(`${tag}: count-in did not turn on`);
  return f;
}

/** The wider-font "Capo 6" row's findings from one measurement (pure: #593 R5). */
export function capoFindings(m) {
  const f = [];
  if (m.valText !== 'Capo 6') f.push(`the value reads "${m.valText}"`);
  if (Math.abs(m.reset.top - m.up.top) > 1) f.push(`Reset wrapped under the stepper (${Math.round(m.reset.top)} vs ${Math.round(m.up.top)})`);
  if (m.reset.right > m.group.right + 0.5) f.push(`Reset runs out of its row (${m.reset.right.toFixed(1)} > ${m.group.right.toFixed(1)})`);
  if (m.stepperOver > 0.5) f.push(`"Capo 6" does not fit: the stepper (− value +) overflows its box by ${m.stepperOver}px`);
  for (const o of overlapPairs(m.row)) f.push(o);
  if (m.scroll > 0 || m.fbBottom > m.h + 0.5) f.push(`the menu scrolls (${m.scroll}px) / "Send feedback" ends at ${Math.round(m.fbBottom)}`);
  return f;
}

/** The full-layout transposed menu's findings from one measurement (pure: #593 R5). */
export function fullFindings(m) {
  const f = [];
  if (m.text !== 'Reset to original chords') f.push(`the reset reads "${m.text}"`);
  if (m.name !== 'Reset to original chords') f.push(`the reset is named "${m.name}"`);
  if (m.resetTop < m.downBottom - 0.5) f.push('the reset is not on its own row under the stepper (the compact layout is applied)');
  if (m.scroll > 0) f.push(`the menu scrolls by ${m.scroll}px`);
  for (const o of overlapPairs(m.items)) f.push(o);
  for (const i of m.items) if (!inside(i, m.w, m.h)) f.push(`"${i.name}" is outside the screen`);
  return f;
}

// The three finding-builders on made-up layouts (no browser): each one's overlapPairs call
// and stepper-overflow check must fire, so removing any of them fails here (#593 R5).
test('#596 finding-builders: overlaps (incl. the value text) and stepper overflow are reported', () => {
  const box = (name, top, left = 10, right = 290, h = 44) => ({ name, top, bottom: top + h, left, right, h, w: right - left });
  const names = ['Song info', 'See all chords', 'Easiest: none', 'Lower by one semitone', 'Raise by one semitone', 'Reset to original chords', 'Count in every time', 'Add to set list…', 'Send feedback'];
  const items = () => names.map((n, i) => box(n, 10 + i * 46));
  const st = { name: 'Capo 6', act: ['transpose-down'] };
  const menu = (over = {}) => ({
    top: 0, bottom: 560, items: items(), w: 318, h: 568, scroll: 0, note: { ...box('note', 480, 10, 290, 20), text: 'One bar of clicks first.' }, countIn: 'false',
    reset: { ...box('Reset', 286, 240, 299), name: 'Reset to original chords', text: 'Reset' }, downTop: 286,
    value: { text: 'Capo 6', stepperOver: 0 },
    valText: { name: 'transpose value', top: 600, bottom: 620, left: 130, right: 190 },
    ...over,
  });
  assert.deepEqual(menuFindings('t', st, menu()), [], 'a clean made-up menu has no findings');
  // The value text over the LAST item (so the valText argument and every pair are needed).
  assert.deepEqual(menuFindings('t', st, menu({ valText: { name: 'transpose value', top: 390, bottom: 410, left: 130, right: 190 } })), ['t: "Send feedback" and "transpose value" overlap by 60.0x20.0px']);
  const two = items();
  two[2] = box('Easiest: none', two[1].top + 20);
  assert.deepEqual(menuFindings('t', st, menu({ items: two })), ['t: "See all chords" and "Easiest: none" overlap by 280.0x24.0px']);
  assert.deepEqual(menuFindings('t', st, menu({ value: { text: 'Capo 6', stepperOver: 9 } })), ['t: the transpose value "Capo 6" does not fit: the stepper overflows its box by 9px']);
  assert.deepEqual(menuFindings('t', st, menu({ valText: null })), ['t: no transpose value text measured']);
  assert.deepEqual(menuFindings('t', { name: 'no chords', chords: false }, menu({ valText: null, items: items().filter((i) => !['See all chords', 'Lower by one semitone'].includes(i.name)) })), [], 'no chords: no value text is expected');
  // #593 R6: every other check, one broken field at a time -> exactly its line.
  const noChords = { name: 'no chords', chords: false };
  const chordless = () => items().filter((i) => !['See all chords', 'Lower by one semitone'].includes(i.name));
  assert.deepEqual(menuFindings('t', st, menu({ items: items().filter((i) => i.name !== 'Add to set list…') })), ['t: no "Add to set list…" item, so this case does not test what it names']);
  // 26B (fable R7 survivor): a chord state must list the chord items too.
  assert.deepEqual(menuFindings('t', st, menu({ items: items().filter((i) => i.name !== 'Lower by one semitone') })), ['t: no "Lower by one semitone" item, so this case does not test what it names']);
  // D6 (audit #2): what moved out of the menu must not come back.
  for (const x of ['Simple', 'Detailed', 'Rename parts']) {
    assert.deepEqual(menuFindings('t', st, menu({ items: [...items(), box(x, 700)] })).filter((l) => !l.includes('outside')), [`t: "${x}" is in the ⋯ menu (D6 moved it out)`]);
  }
  assert.deepEqual(menuFindings('t', st, menu({ items: [...items(), box('Add to Friday gig', 700)] })).filter((l) => !l.includes('outside')), ['t: a quick "Add to <list>" is in the ⋯ menu (D6: one set-list item)']);
  assert.deepEqual(menuFindings('t', st, menu({ items: [...items(), box('75%', 424 + 46)] })), ['t: the speed "75%" is in the ⋯ menu']);
  assert.deepEqual(menuFindings('t', noChords, menu({ valText: null })), ['t: chord items shown with no chords']);
  assert.deepEqual(menuFindings('t', noChords, menu({ valText: null, items: chordless() })), []);
  assert.deepEqual(menuFindings('t', st, menu({ scroll: 5 })), ['t: the menu scrolls by 5px']);
  const out = items();
  out[0] = box('Song info', 10, -5, 100);
  assert.deepEqual(menuFindings('t', st, menu({ items: out })), ['t: "Song info" is outside the screen (10-54, x -5-100)']);
  const low = items();
  low[0] = box('Song info', 10, 10, 290, 40);
  assert.deepEqual(menuFindings('t', st, menu({ items: low })), ['t: "Song info" is 40.0px tall']);
  assert.deepEqual(menuFindings('t', st, menu({ reset: null })), ['t: no "Reset to original chords" while transposed']);
  assert.deepEqual(menuFindings('t', { name: 'all items' }, menu({ reset: null })), [], 'not transposed: no reset expected');
  assert.deepEqual(menuFindings('t', st, menu({ reset: { ...menu().reset, name: 'Reset' } })), ['t: the reset is named "Reset"']);
  assert.deepEqual(menuFindings('t', st, menu({ reset: { ...menu().reset, text: 'Reset to original chords' } })), ['t: the compact reset reads "Reset to original chords", want "Reset"']);
  assert.deepEqual(menuFindings('t', st, menu({ downTop: 240 })), ["t: the reset is not in the stepper's row (286 vs 240)"]);
  assert.deepEqual(menuFindings('t', st, menu({ reset: { ...menu().reset, w: 40 } })), ['t: the reset is 40.0px wide']);
  assert.deepEqual(menuFindings('t', st, menu({ value: null })), ['t: the transpose value "undefined" does not fit: the stepper overflows its box by undefinedpx']);
  const noTempo = { name: 'no tempo', bpm: null };
  const why = { ...box('note', 480, 10, 290, 20), text: 'Needs the song\'s tempo.' };
  assert.deepEqual(menuFindings('t', noTempo, menu({ note: why })), [], 'no tempo: the line says why');
  assert.deepEqual(menuFindings('t', noTempo, menu()), ['t: the count-in line reads "One bar of clicks first."']);
  assert.deepEqual(menuFindings('t', { name: 'all items' }, menu({ note: why })), ['t: the count-in line reads "Needs the song\'s tempo."']);
  assert.deepEqual(menuFindings('t', noTempo, menu({ note: null })), ['t: no line under the count-in toggle']);
  assert.deepEqual(menuFindings('t', noTempo, menu({ note: { ...why, h: 1 } })), ['t: the count-in line is not visible (1.0px)']);
  assert.deepEqual(menuFindings('t', noTempo, menu({ note: { ...why, bottom: 590 } })), ['t: the count-in line is outside the screen (480-590)']);
  assert.deepEqual(menuFindings('t', { name: 'count-in on' }, menu()), ['t: count-in did not turn on']);
  assert.deepEqual(menuFindings('t', { name: 'count-in on' }, menu({ countIn: 'true' })), []);

  const named = (name, left, right) => ({ name, left, right, top: 286, bottom: 330 });
  const capo = (over = {}) => ({
    valText: 'Capo 6', reset: { top: 286, right: 299, left: 243.3 }, up: { top: 286 }, group: { right: 305 }, stepperOver: 0,
    row: [named('−', 86.2, 130.2), named('Capo 6 (text)', 133.8, 189.7), named('+', 193.3, 237.3), named('Reset', 243.3, 299)],
    scroll: 0, fbBottom: 560, h: 568, ...over,
  });
  assert.deepEqual(capoFindings(capo()), []);
  assert.deepEqual(capoFindings(capo({ stepperOver: 9 })), ['"Capo 6" does not fit: the stepper (− value +) overflows its box by 9px']);
  assert.deepEqual(capoFindings(capo({ row: [named('−', 86.2, 130.2), named('Capo 6 (text)', 136.2, 192.1), named('+', 198.1, 242.1), named('Reset', 239.3, 299)] })), ['"+" and "Reset" overlap by 2.8x44.0px']);
  assert.deepEqual(capoFindings(capo({ valText: 'Capo 5' })), ['the value reads "Capo 5"']);
  assert.deepEqual(capoFindings(capo({ reset: { top: 334, right: 299 } })), ['Reset wrapped under the stepper (334 vs 286)']);
  assert.deepEqual(capoFindings(capo({ reset: { top: 286, right: 306 } })), ['Reset runs out of its row (306.0 > 305.0)']);
  assert.deepEqual(capoFindings(capo({ scroll: 4 })), ['the menu scrolls (4px) / "Send feedback" ends at 560']);
  assert.deepEqual(capoFindings(capo({ fbBottom: 570 })), ['the menu scrolls (0px) / "Send feedback" ends at 570']);

  const full = (over = {}) => ({ text: 'Reset to original chords', name: 'Reset to original chords', resetTop: 400, downBottom: 380, scroll: 0, items: items(), w: 390, h: 844, ...over });
  assert.deepEqual(fullFindings(full()), []);
  const ov = items();
  ov[4] = { ...ov[3], name: 'Raise by one semitone', left: 250, right: 300 };
  assert.deepEqual(fullFindings(full({ items: ov })), ['"Lower by one semitone" and "Raise by one semitone" overlap by 40.0x44.0px']);
  assert.deepEqual(fullFindings(full({ text: 'Reset' })), ['the reset reads "Reset"']);
  assert.deepEqual(fullFindings(full({ name: 'Reset' })), ['the reset is named "Reset"']);
  assert.deepEqual(fullFindings(full({ resetTop: 370 })), ['the reset is not on its own row under the stepper (the compact layout is applied)']);
  assert.deepEqual(fullFindings(full({ scroll: 3 })), ['the menu scrolls by 3px']);
  const wide = items();
  wide[0] = box('Song info', 10, 10, 400);
  assert.deepEqual(fullFindings(full({ items: wide })), ['"Song info" is outside the screen']);
});

let browser;
let built;
test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

// ── QA-03: the ⋯ menu at 320x568 ─────────────────────────────────────────────────────────
// Every state that changes what the menu holds: all items (signed in, a last-used list, chords,
// capo, count-in; D6: one "Add to set list…"); transposed (+ "Reset to original chords"), at the widest value
// ("Capo 6"); count-in on; no tempo (count-in disabled, its line says why) while
// transposed; no chords (no chord items); a loop on. Every item inside the screen, no scroll
// inside the menu, every target >= 44px tall.
const UP = { A: 'A#', B: 'C', C: 'C#', D: 'D#', E: 'F', F: 'F#', G: 'G#', 'A#': 'B', 'C#': 'D', 'D#': 'E', 'F#': 'G', 'G#': 'A' };
const SEMITONE_UP = CHORDS.segments.map((s) => ({ ...s, label: s.label.replace(/^[A-G]#?/, (r) => UP[r]) }));
const MENU_STATES = [
  { name: 'all items' },
  { name: 'transposed +1', act: ['transpose-up'] },
  { name: 'Capo 6', act: Array(6).fill('transpose-down') },
  { name: 'count-in on', act: ['count-in-toggle'] },
  { name: 'no tempo (count-in disabled) + transposed', bpm: null, act: ['transpose-up'] },
  { name: 'no chords', chords: false },
  // The same song a semitone up: a capo helps, so the "Easiest" pill takes a full row (the longest: transposed too).
  { name: 'easiest capo', easiest: true },
  { name: 'easiest capo picked', easiest: true, act: ['easiest-capo'] },
  { name: 'a loop on', loop: { startSec: LUCKY.rows[1] ? Number(LUCKY.rows[1].start_sec) : 20, endSec: LUCKY.rows[2] ? Number(LUCKY.rows[2].start_sec) : 40 } },
];
// 318 wide: 2px under the narrowest phone, so the "Capo 6" row is checked with room to spare
// for a phone font a little wider than this box's (#593 R2).
for (const vp of [[318, 568], [320, 568], [375, 667], [360, 740]]) {
  test(`QA-03 ⋯ menu @ ${vp[0]}x${vp[1]}, in every state a song can have: all on screen, no scroll inside the menu, each item >= 44px tall`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    const log = [];
    for (const st of MENU_STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, { signedIn: true, bpm: st.bpm === undefined ? 102 : st.bpm, chords: st.chords !== false, loop: st.loop ?? null, ...(st.easiest ? { chordSegments: SEMITONE_UP, key: 'Bb major' } : {}) });
      const tag = `${st.name} @ ${vp.join('x')}`;
      try {
        await page.click('[data-testid="player-more"]');
        await page.waitForSelector('[data-testid="player-add-to-set"]', { timeout: 10000 });
        if (st.chords !== false) await page.waitForSelector('[data-testid="transpose-group"]', { timeout: 10000 });
        for (const t of st.act ?? []) await page.click(`[data-testid="${t}"]`);
        await settle(page);
        const m = await page.evaluate(() => {
          const menu = document.getElementById('player-menu');
          const box = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, h: b.height, w: b.width }; };
          const items = [...menu.querySelectorAll('button, a[href]')].map((el) => ({ name: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 24), ...box(el) }));
          const note = document.getElementById('player-count-in-note');
          const reset = document.querySelector('[data-testid="transpose-reset"]');
          const down = document.querySelector('[data-testid="transpose-down"]');
          const val = document.querySelector('[data-testid="transpose-value"]');
          // The value's drawn text: its own text nodes only (not the screen-reader " semitones",
          // which is clipped to 1px but still lays out its text).
          let valText = null;
          if (val) {
            const rs = [...val.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).flatMap((n) => { const rg = document.createRange(); rg.selectNodeContents(n); return [...rg.getClientRects()]; });
            if (rs.length) valText = { name: 'transpose value', left: Math.min(...rs.map((r) => r.left)), right: Math.max(...rs.map((r) => r.right)), top: Math.min(...rs.map((r) => r.top)), bottom: Math.max(...rs.map((r) => r.bottom)) };
          }
          return {
            ...box(menu), scroll: menu.scrollHeight - menu.clientHeight, items, w: innerWidth, h: innerHeight,
            note: note ? { ...box(note), text: note.textContent } : null,
            reset: reset ? { ...box(reset), name: reset.getAttribute('aria-label'), text: reset.innerText.trim() } : null,
            downTop: down ? down.getBoundingClientRect().top : null,
            value: val ? { text: val.innerText.trim(), stepperOver: val.parentElement.scrollWidth - val.parentElement.clientWidth } : null,
            valText,
            countIn: document.querySelector('[data-testid="count-in-toggle"]')?.getAttribute('aria-checked') ?? null,
          };
        });
        log.push(`${tag}: menu ${Math.round(m.top)}-${Math.round(m.bottom)} (${Math.round(m.bottom - m.top)}px), ${m.items.length} items`);
        f.push(...menuFindings(tag, st, m));
        if (errors.length) f.push(`${tag}: page errors: ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (LOG) for (const l of log) console.log(`# ${l}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}\n${log.map((l) => '  # ' + l).join('\n')}`);
  });
}

// A phone font a little wider than this box's (#593 R2: the "Capo 6" row had ~1px of room):
// letter-spacing stands in for it (0.8px on 11 characters: about 9px, ~8% wider than this box's font). The row must stay one line (Reset beside +), inside the
// menu, the value unclipped (the stepper inside its box), no target covering another (−, the
// value, +, Reset: #596), and the menu must still fit 318x568 with no scroll.
// 1.1px (#593 R8, fable B1): since the #596 fold the row fits at 0.8px even when it may wrap,
// so 0.8px no longer pins the row's no-wrap rule. At 1.1px (~10% wider) a wrapping row drops
// Reset to a second line (measured: Reset at x 19-76 under the stepper); with no-wrap it stays
// beside + with ~6px to spare. 1.2px overflows the stepper by 1px, so 1.1 is the widest case.
const CAPO_SPACINGS = process.env.POLISH_GATE_SPACING ? [Number(process.env.POLISH_GATE_SPACING)] : [0.8, 1.1];
for (const SPACING of CAPO_SPACINGS) {
test(`QA-03 ⋯ menu @ 318x568, "Capo 6" with a wider font (${SPACING}px letter-spacing): one row, nothing clipped, menu fits`, async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [318, 568], { signedIn: true });
  try {
    await page.click('[data-testid="player-more"]');
    await page.waitForSelector('[data-testid="transpose-group"]', { timeout: 10000 });
    for (let i = 0; i < 6; i++) await page.click('[data-testid="transpose-down"]');
    await page.addStyleTag({ content: `#player-menu [data-testid="transpose-group"] button, #player-menu [data-testid="transpose-value"] { letter-spacing: ${SPACING}px; }` });
    await settle(page);
    const m = await page.evaluate(() => {
      const q = (t) => document.querySelector(`[data-testid="${t}"]`).getBoundingClientRect();
      const menu = document.getElementById('player-menu');
      const group = q('transpose-group');
      const val = document.querySelector('[data-testid="transpose-value"]');
      const fb = q('menu-send-feedback');
      const rg = document.createRange();
      rg.selectNodeContents(val);
      const named = (name, r) => ({ name, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      const stepper = val.parentElement;
      return {
        reset: q('transpose-reset'), up: q('transpose-up'), group, valText: val.innerText.trim(),
        // The value cell grows with its text (its scrollWidth always equals its clientWidth), so
        // "clipped" is measured where the overflow goes: the stepper past its own box (#596).
        stepperOver: stepper.scrollWidth - stepper.clientWidth,
        row: [named('−', q('transpose-down')), named('Capo 6 (text)', rg.getBoundingClientRect()), named('+', q('transpose-up')), named('Reset', q('transpose-reset'))],
        scroll: menu.scrollHeight - menu.clientHeight, fbBottom: fb.bottom, h: innerHeight,
      };
    });
    const f = capoFindings(m);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (LOG) console.log(`# spacing ${SPACING}: reset ${m.reset.left.toFixed(1)}-${m.reset.right.toFixed(1)}, group right ${m.group.right.toFixed(1)}, stepper overflow ${m.stepperOver}, row ${m.row.map((b) => `${b.name} ${b.left.toFixed(1)}-${b.right.toFixed(1)}`).join(', ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});
}

// The full menu (760px tall and up: most phones in portrait, desktop) keeps the long label on
// its own row under the stepper: never "Reset", never both labels ("…chordsReset").
for (const vp of [[360, 760], [390, 844], [1280, 800]]) {
  test(`QA-03 ⋯ menu @ ${vp[0]}x${vp[1]} (full layout), transposed: the reset reads "Reset to original chords" on its own row, all on screen, no scroll`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, { signedIn: true });
    try {
      await page.click('[data-testid="player-more"]');
      await page.waitForSelector('[data-testid="player-add-to-set"]', { timeout: 10000 });
      await page.waitForSelector('[data-testid="transpose-group"]', { timeout: 10000 });
      for (let i = 0; i < 6; i++) await page.click('[data-testid="transpose-down"]');
      await settle(page);
      const m = await page.evaluate(() => {
        const menu = document.getElementById('player-menu');
        const reset = document.querySelector('[data-testid="transpose-reset"]').getBoundingClientRect();
        const down = document.querySelector('[data-testid="transpose-down"]').getBoundingClientRect();
        const r = document.querySelector('[data-testid="transpose-reset"]');
        const items = [...menu.querySelectorAll('button, a[href]')].map((el) => { const b = el.getBoundingClientRect(); return { name: el.textContent.trim().slice(0, 24), top: b.top, bottom: b.bottom, left: b.left, right: b.right }; });
        return { text: r.innerText.trim(), name: r.getAttribute('aria-label'), resetTop: reset.top, downBottom: down.bottom, scroll: menu.scrollHeight - menu.clientHeight, items, w: innerWidth, h: innerHeight };
      });
      const f = fullFindings(m);
      if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length} @ ${vp.join('x')}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// ── QA-03 / QA-05 / QA-06 on the play screen ─────────────────────────────────────────────
const STATES = [
  // #616 (design audit #4): a phone's first visit has no light-audio notice bar; the notice
  // slot is for real problems only, so a missing stem stands in for "a notice is showing".
  { name: 'light audio (no notice bar)', light: true, notice: false },
  { name: 'a missing stem (notice bar)', light: true, missing: ['other'], notice: true },
  { name: 'transposed (Capo 2 in the header)', light: true, transpose: -2, notice: false },
];
const PHONES = [[320, 568], [360, 800], [390, 844]];
const DESKTOPS = [[1280, 800], [1280, 720], [1280, 600]];
// Tablets and small windows (768-1023 wide) use the phone layout, centred: QA-06 must hold there too.
const TABLETS = [[768, 1024], [820, 1180], [1023, 768], [1000, 600]];

for (const vp of PHONES) {
  test(`QA-03 + QA-05 @ ${vp[0]}x${vp[1]}: Play fully on screen with no scroll, and the artist left to Song info, in every first-visit state`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    const log = [];
    for (const s of STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, s);
      try {
        const m = await page.evaluate(SCREEN);
        const tag = `${s.name} @ ${vp.join('x')}`;
        log.push(`${tag}: play ${fmt(m.play)}, notice ${fmt(m.notice)}, part ${fmt(m.part)}`);
        if (s.notice && !m.notice) f.push(`${tag}: no notice, so this state does not test what it names`);
        if (!s.notice && m.notice) f.push(`${tag}: a notice bar shows (${fmt(m.notice)}) with no problem to report`);
        if (m.playerScroll > 0) f.push(`${tag}: the player screen scrolls by ${m.playerScroll}px`);
        if (!inside(m.play, m.innerW, m.innerH)) f.push(`${tag}: Play is cut off (${fmt(m.play)} of ${m.innerH})`);
        if (!inside(m.part, m.innerW, m.innerH)) f.push(`${tag}: the line that names the part is cut off (${fmt(m.part)})`);
        if (m.artist?.box) f.push(`${tag}: the artist shows in the header (${fmt(m.artist.box)})`);
        await page.click('[data-testid="player-more"]');
        await page.getByRole('button', { name: 'Song info', exact: true }).click();
        const named = await page.textContent('[data-testid="info-sheet"] [data-testid="song-info-title"]');
        if (named !== `${TITLE} · ${ARTIST}`) f.push(`${tag}: Song info reads "${named}"`);
        if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (LOG) for (const l of log) console.log(`# ${l}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}\n${log.map((l) => '  # ' + l).join('\n')}`);
  });
}

for (const vp of [...PHONES, ...TABLETS, ...DESKTOPS]) {
  test(`QA-06 @ ${vp[0]}x${vp[1]}: nothing round the chord area lies over it`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    const log = [];
    for (const s of STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, s);
      try {
        const m = await page.evaluate(SCREEN);
        const tag = `${s.name} @ ${vp.join('x')}`;
        log.push(`${tag}: chords ${fmt(m.chords)}, strip ${fmt(m.strip)}, part ${fmt(m.part)}, transport ${fmt(m.transport)}, ${m.slots.length} slots, last slot ${fmt(m.slots[m.slots.length - 1])}`);
        if (!m.chords || m.slots.length === 0) f.push(`${tag}: no chord cells measured`);
        for (const [what, b] of [['section strip', m.strip], ['part line', m.part], ['transport', m.transport], ...(s.notice ? [['notice', m.notice]] : [])]) {
          if (!b) { f.push(`${tag}: no ${what} measured`); continue; }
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

// ── 27C PR-2: the header's one meta line ────────────────────────────────────────────────
// A phone: the title, and under it BPM · key alone (the artist is in Song info). A computer: the
// artist, a "·" that is drawn and not read aloud, BPM · key, all on the title's one row.
const META = () => {
  const q = (s) => document.querySelector(s);
  const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
  const head = q('header');
  const h1 = q('[data-testid="player-title"]');
  const sub = q('[data-testid="player-meta"]');
  const facts = q('[data-testid="player-facts"]');
  const artist = sub ? [...sub.children].find((el) => el.textContent === window.__opts.artist) : null;
  const badge = q('[data-testid="capo-indicator"]');
  const clip = sub ? getComputedStyle(sub).clipPath : 'none';
  const inset = /^inset\(/.test(clip) ? Number.parseFloat(clip.replace(/^inset\(|\)$/g, '').trim().split(/\s+/)[3] ?? '0') : 0;
  // The facts' drawn text (its own text nodes, not the sr-only "Detected: ").
  let factsText = null;
  if (facts) {
    const rs = [...facts.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).flatMap((n) => { const rg = document.createRange(); rg.selectNodeContents(n); return [...rg.getClientRects()]; });
    if (rs.length) factsText = { left: Math.min(...rs.map((x) => x.left)), right: Math.max(...rs.map((x) => x.right)) };
  }
  const dot = facts ? getComputedStyle(facts, '::before') : null;
  return {
    headH: head.getBoundingClientRect().height,
    h1: r(h1), sub: sub ? r(sub) : null, clipInset: inset,
    facts: facts ? { ...r(facts), scrollW: facts.scrollWidth, clientW: facts.clientWidth } : null,
    factsText,
    artist: artist && artist.getClientRects().length ? r(artist) : null,
    artistCut: artist ? artist.scrollWidth - artist.clientWidth : 0,
    dot: dot ? { content: dot.content, opacity: dot.opacity, visibility: dot.visibility, display: dot.display, color: dot.color, fontSize: Number.parseFloat(dot.fontSize) || 0, transform: dot.transform, translate: dot.translate } : null,
    badge: badge ? r(badge) : null,
    hscroll: q('[data-testid="player"]').scrollWidth - innerWidth,
  };
};
/** Findings for the "·" between the artist and BPM · key (pure: built from one META measurement). */
const dotFindings = (tag, m) => {
  const f = [];
  if (!m.artist || !m.facts || !m.sub || !m.dot) return [`${tag}: no artist / facts / meta line / dot measured`];
  if (!/·/.test(m.dot.content)) f.push(`${tag}: the separator dot is not drawn (content ${m.dot.content})`);
  const { opacity, visibility, display, color, fontSize, transform, translate } = m.dot;
  if (opacity !== '1' || visibility !== 'visible' || display === 'none' || /rgba\([^)]*,\s*0\)|transparent/.test(color)) f.push(`${tag}: the dot is hidden (opacity ${opacity}, visibility ${visibility}, display ${display}, color ${color})`);
  // An inline box: its width is the room before the first letter of BPM · key.
  const room = m.factsText ? m.factsText.left - m.facts.left : 0;
  if (!(fontSize > 0) || !(room > 4)) f.push(`${tag}: the dot has no size (font ${fontSize}px, ${room.toFixed(1)}px wide)`);
  if (transform !== 'none' || (translate && translate !== 'none')) f.push(`${tag}: the dot is moved (transform ${transform}, translate ${translate})`);
  if (Math.abs(m.artist.top - m.facts.top) > 6) f.push(`${tag}: BPM · key are not on the artist's line (${m.facts.top.toFixed(1)} vs ${m.artist.top.toFixed(1)})`);
  if (m.artist.right > m.facts.left + 0.5) f.push(`${tag}: the artist runs into BPM · key (${m.artist.right.toFixed(1)} > ${m.facts.left.toFixed(1)})`);
  if (m.facts.right > m.sub.right + 0.5) f.push(`${tag}: BPM · key run past the line (${m.facts.right.toFixed(1)} > ${m.sub.right.toFixed(1)})`);
  if (m.sub.left < m.h1.right - 0.5) f.push(`${tag}: the line starts under the title (${m.sub.left.toFixed(1)} < ${m.h1.right.toFixed(1)})`);
  return f;
};

for (const vp of PHONES) {
  test(`27C PR-2 meta line @ ${vp[0]}x${vp[1]}: BPM · key line up with the title and are not cut, with no artist and no stray "·"`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, {});
    try {
      const m = await page.evaluate(META);
      const tag = vp.join('x');
      const f = [];
      if (!m.facts || !m.factsText) f.push(`${tag}: no BPM · key measured`);
      else {
        if (Math.abs(m.facts.left - m.h1.left) > 0.5) f.push(`${tag}: BPM · key start at ${m.facts.left.toFixed(1)}, the title at ${m.h1.left.toFixed(1)}`);
        if (m.facts.scrollW > m.facts.clientW) f.push(`${tag}: BPM · key are cut (${m.facts.clientW}/${m.facts.scrollW}px)`);
        if (m.factsText.left < m.sub.left + m.clipInset - 0.5) f.push(`${tag}: BPM · key text starts at ${m.factsText.left.toFixed(1)}, left of the painted line (${(m.sub.left + m.clipInset).toFixed(1)}): ".02 BPM"`);
      }
      if (m.artist) f.push(`${tag}: the artist shows in a phone's header`);
      if (m.dot && /·/.test(m.dot.content)) f.push(`${tag}: a "·" is drawn before BPM · key with nothing before it`);
      if (m.hscroll > 0) f.push(`${tag}: the player scrolls sideways by ${m.hscroll}px`);
      if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      if (LOG) console.log(`# meta @ ${tag}: header ${m.headH}px, clip ${m.clipInset}px`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// "Capo 2" at 320: the badge shares BPM · key's line and the header stays <= 75px.
test('27C PR-2 capo badge @ 320x568: "Capo 2" shares the line of BPM · key, header <= 75px', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [320, 568], { transpose: -2 });
  try {
    await page.waitForSelector('[data-testid="capo-indicator"]', { timeout: 10000 });
    await settle(page);
    const m = await page.evaluate(META);
    const f = [];
    if (!m.badge || !m.facts) f.push(`no badge / BPM · key measured (${JSON.stringify({ badge: m.badge, facts: m.facts })})`);
    else {
      const mid = (b) => (b.top + b.bottom) / 2;
      if (Math.abs(mid(m.badge) - mid(m.facts)) > 6) f.push(`"Capo 2" (${m.badge.top.toFixed(1)}-${m.badge.bottom.toFixed(1)}) is not on the line of BPM · key (${m.facts.top.toFixed(1)}-${m.facts.bottom.toFixed(1)})`);
      if (m.badge.left < m.facts.right - 0.5) f.push('the badge overlaps BPM · key');
      if (m.facts.scrollW > m.facts.clientW) f.push(`BPM · key are cut (${m.facts.clientW}/${m.facts.scrollW}px)`);
      if (m.badge.right > 320.5) f.push(`the badge runs off the screen (right ${m.badge.right})`);
    }
    if (m.headH > 75) f.push(`the header is ${m.headH}px tall (> 75)`);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (LOG) console.log(`# capo @ 320x568: header ${m.headH}px`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

// A long title and the line beside it share one row: the title is cut first, BPM · key never.
const LONG_TITLE = 'An Extremely Long YouTube Title (Official Live Video) Remastered 2026'; // 69 chars
for (const vp of [[1280, 800], [1024, 768]]) {
  test(`27C PR-2 meta line @ ${vp[0]}x${vp[1]}, a 69-char title: one row, the artist, a drawn "·" and BPM · key whole beside it`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, { title: LONG_TITLE });
    try {
      const m = await page.evaluate(META);
      const tag = `${vp.join('x')} long title`;
      const f = dotFindings(tag, m);
      if (m.facts && m.facts.scrollW > m.facts.clientW) f.push(`${tag}: BPM · key are cut (${m.facts.clientW}/${m.facts.scrollW}px)`);
      if (m.hscroll > 0) f.push(`${tag}: the player scrolls sideways by ${m.hscroll}px`);
      if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// The usual title: nothing is cut, and the "·" really paints (its pixels change when it is taken away).
test('27C PR-2 meta line @ 1280x800, the default title: the artist whole, then a "·" that is painted, then BPM · key', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [1280, 800], {});
  try {
    const m = await page.evaluate(META);
    const tag = '1280x800 default title';
    const f = dotFindings(tag, m);
    if (m.artistCut > 0) f.push(`${tag}: the artist is cut by ${m.artistCut}px with room to spare`);
    if (f.length === 0) {
      const ink = await dotInk(page, m);
      if (ink.error) f.push(`${tag}: dot ink: ${ink.error}`);
      else if (ink.n < 1) f.push(`${tag}: the "·" paints no ink (${ink.n} px differ)`);
      if (LOG) console.log(`# ${tag}: dot ink ${ink.n ?? ink.error} px`);
    }
    if (m.hscroll > 0) f.push(`${tag}: the player scrolls sideways by ${m.hscroll}px`);
    if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

/**
 * R7 (Fable R6 G8): pixels that change in an item's painted text box (inside .sub's painted box
 * and the viewport) when only that item's text is made transparent. 0 when the text paints
 * nothing (transparent, opacity 0, visibility hidden, a filter, a clip): the ink check.
 */
async function textInk(page, m, b, sel, isArtist) {
  const x0 = Math.max(b.ink.left, b.left, m.sub.left + m.inset, 0);
  const x1 = Math.min(b.ink.right, b.right, m.sub.right, m.w);
  const y0 = Math.max(b.ink.top, b.top, m.sub.top, 0);
  const y1 = Math.min(b.ink.bottom, b.bottom, m.sub.bottom);
  if (!(x1 - x0 >= 1 && y1 - y0 >= 1)) return { error: `no text box inside the meta line (${x0.toFixed(1)}-${x1.toFixed(1)} x ${y0.toFixed(1)}-${y1.toFixed(1)})` };
  const clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  const a = (await page.screenshot({ clip, animations: 'disabled', caret: 'hide' })).toString('base64');
  await page.evaluate(({ sel, isArtist }) => {
    const el = isArtist ? [...document.querySelector('[data-testid="player-meta"]').children].find((c) => c.textContent === window.__opts.artist) : document.querySelector(sel);
    el?.setAttribute('data-gate-ink', '');
    const s = document.createElement('style');
    s.id = '__gate_hide_ink';
    s.textContent = '[data-gate-ink],[data-gate-ink] *{color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important;transition:none !important}';
    document.head.appendChild(s);
    return document.body.offsetHeight;
  }, { sel, isArtist });
  const c = (await page.screenshot({ clip, animations: 'disabled', caret: 'hide' })).toString('base64');
  await page.evaluate(() => {
    document.getElementById('__gate_hide_ink')?.remove();
    document.querySelector('[data-gate-ink]')?.removeAttribute('data-gate-ink');
    return document.body.offsetHeight;
  });
  return page.evaluate(async ({ a, c }) => {
    const load = async (b64) => {
      const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const cv = new OffscreenCanvas(bm.width, bm.height);
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bm, 0, 0);
      return cx.getImageData(0, 0, bm.width, bm.height);
    };
    const A = await load(a);
    const C = await load(c);
    if (A.width !== C.width || A.height !== C.height) return { error: `screenshots differ in size ${A.width}x${A.height} vs ${C.width}x${C.height}` };
    let n = 0;
    for (let i = 0; i < A.data.length; i += 4) {
      const dd = Math.max(Math.abs(A.data[i] - C.data[i]), Math.abs(A.data[i + 1] - C.data[i + 1]), Math.abs(A.data[i + 2] - C.data[i + 2]));
      if (dd >= 24) n++;
    }
    return { n };
  }, { a, c });
}

/** Pixels that change in the strip before BPM · key when the "·" goes transparent (it keeps its room). */
async function dotInk(page, m) {
  const x0 = m.facts.left;
  const x1 = Math.min(m.factsText.left, m.sub.right);
  const y0 = Math.max(m.facts.top, m.sub.top);
  const y1 = Math.min(m.facts.bottom, m.sub.bottom);
  if (!(x1 - x0 >= 1 && y1 - y0 >= 1)) return { error: `no strip inside the meta line (${x0.toFixed(1)}-${x1.toFixed(1)} x ${y0.toFixed(1)}-${y1.toFixed(1)})` };
  const clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  const a = (await page.screenshot({ clip, animations: 'disabled', caret: 'hide' })).toString('base64');
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.id = '__gate_hide_dot';
    s.textContent = '[data-testid="player-facts"]::before{color:transparent !important}';
    document.head.appendChild(s);
    return document.body.offsetHeight;
  });
  const b = (await page.screenshot({ clip, animations: 'disabled', caret: 'hide' })).toString('base64');
  await page.evaluate(() => document.getElementById('__gate_hide_dot')?.remove());
  return page.evaluate(async ({ a, b }) => {
    const load = async (b64) => {
      const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const cv = new OffscreenCanvas(bm.width, bm.height);
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bm, 0, 0);
      return cx.getImageData(0, 0, bm.width, bm.height);
    };
    const A = await load(a);
    const B = await load(b);
    if (A.width !== B.width || A.height !== B.height) return { error: `screenshots differ in size ${A.width}x${A.height} vs ${B.width}x${B.height}` };
    let n = 0;
    for (let i = 0; i < A.data.length; i += 4) {
      const dd = Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2]));
      if (dd >= 24) n++;
    }
    return { n };
  }, { a, b });
}

// ── 27C PR-2 (Jon 12-12): "Chords ready · loading audio…" while the stems load ──────────────
// Same notice slot, neutral. It must be ONE line at 320 and must not move the chord stage: Now's
// size with the new words equals its size with today's "Loading the parts…" (swapped in place,
// same page), at 320x568, 390x844 and 1280x800.
const AMBER = 'rgb(245, 158, 11)';
const LIME = 'rgb(163, 230, 53)';
// Now's "—" while loading on base 28043c1 and at 9f717fa (R1, fable measured 120 / 128): no PR
// may make Now smaller than it is today (brand addendum v2.4 B3), whatever the notice slot does.
// 320x568 is 72px: the row of named buttons stands there while the song loads (so Play does not move
// when it is ready), and one more line of chords shows.
const NOW_TODAY = { '320x568': 72, '390x844': 120, '1280x800': 128 };
for (const vp of [[320, 568], [390, 844], [1280, 800]]) {
  test(`27C PR-2 loading notice @ ${vp[0]}x${vp[1]}: "Chords ready · loading audio…", one line, neutral, Now not smaller than with "Loading the parts…"`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, { loading: true });
    const tag = vp.join('x');
    try {
      await page.waitForFunction(() => document.querySelector('[data-testid="player-loading"]')?.textContent?.startsWith('Chords ready'), null, { timeout: 15000 });
      // Under the start card the line is only heard: close the card, so the line itself is on screen.
      if (await page.locator('[data-testid="start-close"]').count()) await page.click('[data-testid="start-close"]');
      assert.equal(await page.locator('[data-testid="player-notice"][data-heard]').count(), 0, 'the loading line is not drawn');
      await page.waitForSelector('[data-testid="playhead-now-name"]', { timeout: 15000 });
      await settle(page);
      const measure = () => {
        const p = document.querySelector('[data-testid="player-loading"]');
        const bar = document.querySelector('[data-testid="player-notice"]');
        const now = document.querySelector('[data-testid="playhead-now-name"]');
        const rg = document.createRange();
        rg.selectNodeContents(p);
        const tops = new Set([...rg.getClientRects()].map((x) => Math.round(x.top)));
        const cs = (el) => { const c = getComputedStyle(el); return [c.color, c.backgroundColor, c.borderTopColor, c.borderLeftColor]; };
        const b = bar.getBoundingClientRect();
        return {
          text: p.textContent, role: p.getAttribute('role'), lines: tops.size,
          over: p.scrollWidth - p.clientWidth,
          bar: { top: b.top, bottom: b.bottom, left: b.left, right: b.right },
          colours: [...cs(bar), ...cs(p)],
          nowPx: Number.parseFloat(getComputedStyle(now).fontSize),
          nowText: now.textContent,
          hscroll: document.querySelector('[data-testid="player"]').scrollWidth - innerWidth,
        };
      };
      const after = await page.evaluate(measure);
      // Today's words, swapped into the same node; let the stage's ResizeObserver re-fit.
      await page.evaluate(() => { document.querySelector('[data-testid="player-loading"]').firstChild.textContent = 'Loading the parts…'; });
      await settle(page);
      await page.waitForTimeout(150);
      await settle(page);
      const before = await page.evaluate(measure);
      const f = [];
      if (after.text !== 'Chords ready · loading audio…') f.push(`${tag}: the notice reads "${after.text}"`);
      if (after.role !== 'status') f.push(`${tag}: role ${after.role}, not status`);
      if (after.lines !== 1 || after.over > 0) f.push(`${tag}: the notice is ${after.lines} lines (overflow ${after.over}px)`);
      if (!inside(after.bar, vp[0], vp[1])) f.push(`${tag}: the notice bar is off screen`);
      if (after.colours.some((c) => c === AMBER || c === LIME)) f.push(`${tag}: the notice uses amber or lime (${after.colours.join(' / ')})`);
      if (before.text !== 'Loading the parts…') f.push(`${tag}: the swap did not take ("${before.text}")`);
      if (after.nowText !== '—') f.push(`${tag}: Now shows "${after.nowText}", not the loading placeholder`);
      if (after.nowPx < NOW_TODAY[tag]) f.push(`${tag}: Now is ${after.nowPx}px while loading, smaller than today's ${NOW_TODAY[tag]}px`);
      if (!(after.nowPx > 0) || after.nowPx < before.nowPx) f.push(`${tag}: Now is ${after.nowPx}px with the new words, ${before.nowPx}px with "Loading the parts…"`);
      if (after.hscroll > 0) f.push(`${tag}: the player scrolls sideways by ${after.hscroll}px`);
      if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      console.log(`# loading notice @ ${tag}: Now ${before.nowPx}px ("Loading the parts…") -> ${after.nowPx}px ("Chords ready · loading audio…"), ${after.lines} line, bar ${Math.round(after.bar.bottom - after.bar.top)}px`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// R3 (Fable R2 note for 27A): when the loading phase carries stem counts, they are a value for
// assistive tech OUTSIDE the role=status node, so the live text never changes per stem, and nothing
// is drawn: the line on screen is the words alone (design jury, round 3).
test('27C PR-2 R3/R5 loading notice @ 320x568 at 6 of 6: no counter on screen; the count is a non-live progressbar outside the live node', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [320, 568], { loading: true, counts: { loaded: 6, total: 6 } });
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid="player-loading"]')?.textContent?.startsWith('Chords ready'), null, { timeout: 15000 });
    // Under the start card the line is only heard: close the card, so the line itself is on screen.
    if (await page.locator('[data-testid="start-close"]').count()) await page.click('[data-testid="start-close"]');
    assert.equal(await page.locator('[data-testid="player-notice"][data-heard]').count(), 0, 'the loading line is not drawn');
    await settle(page);
    const m = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="player-loading"]');
      const c = document.querySelector('[data-testid="player-loading-count"]');
      const bar = document.querySelector('[data-testid="player-notice"]');
      const lines = (el) => { const rg = document.createRange(); rg.selectNodeContents(el); return [...rg.getClientRects()].map((x) => ({ top: Math.round(x.top), bottom: Math.round(x.bottom) })); };
      const box = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      return {
        live: p.textContent, role: p.getAttribute('role'),
        count: c ? {
          text: c.textContent, hidden: c.getAttribute('aria-hidden'), inLive: p.contains(c), lines: lines(c), box: box(c), colour: getComputedStyle(c).color, over: c.scrollWidth - c.clientWidth,
          role: c.getAttribute('role'), label: c.getAttribute('aria-label'), min: c.getAttribute('aria-valuemin'), max: c.getAttribute('aria-valuemax'), now: c.getAttribute('aria-valuenow'), live: c.getAttribute('aria-live'),
          // R5: no live ancestor (role status/alert/log or aria-live other than off) up to the document.
          liveAncestor: (() => { for (let e = c; e; e = e.parentElement) { const r = e.getAttribute('role'); const l = e.getAttribute('aria-live'); if (/^(status|alert|log|marquee|timer)$/.test(r ?? '') || (l && l !== 'off')) return e.tagName + (r ? `[role=${r}]` : `[aria-live=${l}]`); } return null; })(),
        } : null,
        pLines: lines(p), pOver: p.scrollWidth - p.clientWidth, bar: box(bar),
        hscroll: document.querySelector('[data-testid="player"]').scrollWidth - innerWidth,
      };
    });
    const f = [];
    if (m.live !== 'Chords ready · loading audio…') f.push(`the live node reads "${m.live}"`);
    if (m.role !== 'status') f.push(`role ${m.role}`);
    if (!m.count) f.push('no progressbar');
    else {
      if (m.count.text !== '') f.push(`the count is drawn: "${m.count.text}"`);
      if (m.count.box.right - m.count.box.left > 1 || m.count.box.bottom - m.count.box.top > 1) f.push(`the count takes ${JSON.stringify(m.count.box)}`);
      // R5 (R03.2 P2-07): the count is exposed to AT as a NON-live progressbar.
      if (m.count.hidden !== null) f.push(`the count is aria-hidden="${m.count.hidden}"`);
      if (m.count.role !== 'progressbar' || m.count.label !== 'Loading audio') f.push(`the count is role "${m.count.role}", label "${m.count.label}"`);
      if (m.count.min !== '0' || m.count.max !== '6' || m.count.now !== '6') f.push(`progressbar values ${m.count.min}/${m.count.now}/${m.count.max}`);
      if (m.count.live || m.count.liveAncestor) f.push(`the progressbar is live (aria-live ${m.count.live}, ancestor ${m.count.liveAncestor})`);
      if (m.count.inLive) f.push('the count is inside the role=status node');
      const tops = new Set(m.pLines.map((x) => x.top));
      if (tops.size !== 1 || m.pOver > 0) f.push(`the notice is not one line (tops ${[...tops].join(', ')}, overflow ${m.pOver}px)`);
    }
    // The browser's own accessibility tree: one progressbar named "Loading audio" at 6 of 6.
    const pb = page.getByRole('progressbar', { name: 'Loading audio', exact: true });
    if ((await pb.count()) !== 1) f.push(`${await pb.count()} progressbars named "Loading audio" in the a11y tree`);
    else if ((await pb.getAttribute('aria-valuenow')) !== '6') f.push('the a11y progressbar is not at 6');
    if (m.hscroll > 0) f.push(`the player scrolls sideways by ${m.hscroll}px`);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

// R03.2 P2-07: "Chords ready" only when the stage can actually show chords. With chords on the
// stage the notice says so, and at that moment chord names are drawn; with no chords file (404),
// an empty chords file, or one with only "N" (no chord), it stays "Loading the parts…".
test('R03.2 P2-07 @ 390x664: "Chords ready" only while chord names are drawn on the stage; no chords / empty / only N -> "Loading the parts…"', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  const cases = [
    { name: 'chords', opts: {}, ready: true },
    { name: 'no chords file (404)', opts: { chords: false }, ready: false },
    { name: 'empty chords file', opts: { chordSegments: [] }, ready: false },
    { name: 'only N', opts: { chordSegments: [{ start_sec: 0, end_sec: 30, label: 'N', confidence: 1 }] }, ready: false },
  ];
  for (const c of cases) {
    const { ctx, page, errors } = await open(browser, built, [390, 664], { loading: true, counts: { loaded: 1, total: 6 }, ...c.opts });
    try {
      await page.waitForSelector('[data-testid="player-loading"]', { timeout: 15000 });
      if (c.ready) await page.waitForFunction(() => document.querySelector('[data-testid="player-loading"]')?.textContent?.startsWith('Chords ready'), null, { timeout: 15000 });
      else await page.waitForTimeout(1500); // the chords request has settled (routes answer at once)
      // Under the start card the line is only heard: close the card, so the line itself is on screen.
      if (await page.locator('[data-testid="start-close"]').count()) await page.click('[data-testid="start-close"]');
      assert.equal(await page.locator('[data-testid="player-notice"][data-heard]').count(), 0, 'the loading line is not drawn');
      await settle(page);
      const m = await page.evaluate(() => ({
        text: document.querySelector('[data-testid="player-loading"]')?.textContent ?? null,
        names: [...document.querySelectorAll('[data-testid="phone-chords"] [data-testid^="phone-slot-"]')].map((e) => e.textContent.trim()).filter((x) => /^[A-G]/.test(x)),
      }));
      const t = c.name;
      if (c.ready) {
        if (m.text !== 'Chords ready · loading audio…') f.push(`${t}: the notice reads "${m.text}"`);
        if (m.names.length === 0) f.push(`${t}: "Chords ready" shows but no chord name is drawn on the stage`);
      } else {
        if (m.text !== 'Loading the parts…') f.push(`${t}: the notice reads "${m.text}"`);
        if (m.names.length > 0) f.push(`${t}: chord names drawn (${m.names.slice(0, 3).join(', ')})`);
      }
      if (errors.length) f.push(`${t}: page errors ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// ── 27C PR-2 R6 (Jon 12-13, FINAL): the title is ONE line at every width, no clamp ───────────
// The h1 is one line cut with an ellipsis on every phone, in landscape and on desktop (as at
// e387e32); the full title is reachable on touch in Song info (below). HARD constraint: Now (the
// current chord) is EQUAL to its size at e387e32 at every phone here, with a short, a long and a
// very long title, in three Now states, and the transport stays fully on screen (brand addendum
// v2.4 B3: Now >= 72px; no PR makes Now smaller; the R5 2-line clamp cost Now a size step).
const DREAMS = 'Fleetwood Mac - Dreams';
const STAIRWAY = 'Led Zeppelin - Stairway to Heaven (Remastered)';
// Now's font-size at e387e32, measured in this gate's Chromium by running these R6 cases against
// a `git archive e387e32` copy of apps/web (CHORD_GATE_SRC=<copy>, R6 Jon 12-13; they pass there
// unchanged). The title is one line for every title there and here, so one number per viewport
// and state. F♯m7 at 320x568 was 56px at e387e32 (below the 72px floor, #924); #993 PR-26 (Jon
// 12-16, option A: the chord type is set smaller and raised when the whole name does not fit)
// raises it to 72px. The steady row (Jon's card 2026-12-24) sets F♯m7 smaller beside Next at 390x844,
// 390x720 and 412x915, where it moved the bars before. Every other cell is still e387e32's.
const NOW_E387 = {
  // The one phone under its old size (C 96, loading 120): the named buttons take their row from it.
  '320x568': { 'F♯m7': 72, C: 72, loading: 72 },
  '375x667': { 'F♯m7': 72, C: 120, loading: 120 },
  '390x844': { 'F♯m7': 80, C: 120, loading: 120 },
  '390x664': { 'F♯m7': 72, C: 120, loading: 120 },
  '390x720': { 'F♯m7': 80, C: 120, loading: 120 },
  '412x664': { 'F♯m7': 72, C: 120, loading: 120 },
  '412x915': { 'F♯m7': 88, C: 120, loading: 120 },
};
const TITLE_M = () => {
  const h1 = document.querySelector('[data-testid="player-title"]');
  // QA F1 (12-24): the text sits in a button (tap = Song info); that button draws the cut.
  const cut = h1.querySelector('[data-testid="player-title-open"]') ?? h1;
  const c = getComputedStyle(cut);
  const lineH = Number.parseFloat(c.lineHeight);
  const now = document.querySelector('[data-testid="playhead-now-name"]');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height };
  };
  return {
    text: h1.textContent, attr: h1.getAttribute('title'),
    // Height from the h1 (the one 26px line the header holds); a second line inside the button,
    // whose 44px tap box is drawn past the h1 by its padding, counts too.
    clientH: h1.clientHeight,
    scrollH: cut === h1 ? h1.scrollHeight : Math.max(h1.clientHeight, cut.scrollHeight - Number.parseFloat(c.paddingTop) - Number.parseFloat(c.paddingBottom)),
    clientW: cut.clientWidth, scrollW: cut.scrollWidth,
    // QA F1 R3: how many 1px rows of the title button take a tap (on screen, not covered).
    tap: cut === h1 ? null : (() => {
      const r = cut.getBoundingClientRect();
      const x = r.left + Math.min(r.width, 40) / 2;
      let rows = 0;
      for (let y = Math.ceil(r.top); y < r.bottom; y++) if (document.elementFromPoint(x, y)?.closest('[data-testid="player-title-open"]') === cut) rows++;
      return { rows, h: r.height, w: r.width };
    })(),
    lineH, fontPx: Number.parseFloat(c.fontSize), whiteSpace: c.whiteSpace, clamp: c.webkitLineClamp, overflowX: c.overflowX, textOverflow: c.textOverflow,
    nowPx: now ? Number.parseFloat(getComputedStyle(now).fontSize) : 0, nowText: now ? now.textContent : null,
    headH: document.querySelector('header').getBoundingClientRect().height,
    transport: box(document.querySelector('[data-testid="transport"]')),
    play: box(document.querySelector('[data-testid="transport-play"]')),
    playOff: document.querySelector('[data-testid="transport-play"]')?.disabled,
    innerW: innerWidth, innerH: innerHeight,
    vscroll: document.querySelector('[data-testid="player"]').scrollHeight - document.querySelector('[data-testid="player"]').clientHeight,
    hscroll: document.querySelector('[data-testid="player"]').scrollWidth - innerWidth,
  };
};
// The one-line cut, drawn: nowrap, no clamp, ellipsis, one line tall, nothing below line 1.
const oneLine = (m, t, f) => {
  if (m.whiteSpace !== 'nowrap' || m.clamp !== 'none' || m.textOverflow !== 'ellipsis' || m.overflowX !== 'hidden') f.push(`${t}: not the one-line cut (white-space ${m.whiteSpace}, line-clamp ${m.clamp}, text-overflow ${m.textOverflow}, overflow ${m.overflowX})`);
  if (m.clientH > m.lineH + 0.5 || m.scrollH > m.clientH + 0.5) f.push(`${t}: the title is ${m.clientH}/${m.scrollH}px tall, more than one ${m.lineH}px line`);
};
const R6_PHONES = [[320, 568], [375, 667], [390, 844], [390, 664], [390, 720], [412, 664], [412, 915]];
// Now in three states: a wide chord ("F♯m7" at 0:10), a one-letter chord ("C" at 0:00.5, the
// largest Now a song shows) and the loading placeholder "—" (with the real 27A counts, 2 of 6).
const R6_STATES = [
  { name: 'F♯m7', now: 'F♯m7', opts: { pos: 10 } },
  { name: 'C', now: 'C', opts: { pos: 0.5 } },
  { name: 'loading', now: '—', opts: { loading: true, counts: { loaded: 2, total: 6 } } },
];
for (const vp of R6_PHONES) {
  test(`27C PR-2 R6 title @ ${vp[0]}x${vp[1]}: one line, cut with an ellipsis, for every title; Now EQUAL to the recorded size; transport on screen`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const tag = vp.join('x');
    const f = [];
    const plays = new Set();
    for (const title of [DREAMS, STAIRWAY, LONG_TITLE]) for (const st of R6_STATES) {
      const { ctx, page, errors } = await open(browser, built, vp, { title, ...st.opts });
      try {
        // "What do you play?" stands where the big chord is and hides it whole (start-card gate): close it, as a person does.
        if (await page.locator('[data-testid="start-close"]').count()) await page.click('[data-testid="start-close"]');
        await page.waitForSelector('[data-testid="playhead-now-name"]', { timeout: 15000 });
        if (st.opts.loading) await page.waitForFunction(() => document.querySelector('[data-testid="player-loading"]'), null, { timeout: 15000 });
        await settle(page);
        await page.waitForTimeout(100); // the stage's ResizeObserver re-fit after the header settles
        await settle(page);
        const m = await page.evaluate(TITLE_M);
        const t = `${tag} "${title}" ${st.name}`;
        if (m.nowText !== st.now) f.push(`${t}: Now shows "${m.nowText}", not "${st.now}"`);
        if (m.text !== title || m.attr !== title) f.push(`${t}: the h1 does not carry the full title (text "${m.text}", title "${m.attr}")`);
        if (m.fontPx !== 22) f.push(`${t}: the title is ${m.fontPx}px, not 22`);
        oneLine(m, t, f);
        if (!m.tap) f.push(`${t}: no Song info button in the title`);
        else if (m.tap.h < 44 - 0.01 || m.tap.w < 44 - 0.01 || m.tap.rows < 43) f.push(`${t}: the title button is ${m.tap.w.toFixed(1)}x${m.tap.h.toFixed(1)} and only ${m.tap.rows} of its rows take a tap`);
        if (title === LONG_TITLE && !(m.scrollW > m.clientW)) f.push(`${t}: the 69-char title is not cut (${m.clientW}/${m.scrollW}px), so this case does not test the cut`);
        const was = NOW_E387[tag]?.[st.name];
        if (!(was > 0)) f.push(`${t}: no e387e32 Now size recorded (measured ${m.nowPx}px)`);
        else if (m.nowPx !== was) f.push(`${t}: Now is ${m.nowPx}px, not ${was}px as recorded`);
        // The transport (seek, times, restart, Play, Loop) is wholly on screen, with no scroll.
        // While the stems load it stands there already, Play not yet to be pressed: nothing moves
        // when the song is ready.
        if (!m.transport || !m.play) f.push(`${t}: no transport / Play measured`);
        else {
          if (m.playOff !== Boolean(st.opts.loading)) f.push(`${t}: Play is ${m.playOff ? 'off' : 'on'}`);
          for (const [n, b] of [['transport', m.transport], ['Play', m.play]]) {
            if (!(b.w > 0 && b.h > 0) || b.top < -0.5 || b.left < -0.5 || b.bottom > m.innerH + 0.5 || b.right > m.innerW + 0.5) f.push(`${t}: ${n} is not fully on screen (${b.top.toFixed(1)}-${b.bottom.toFixed(1)} of ${m.innerH})`);
          }
          plays.add(m.play.top);
        }
        if (m.vscroll > 0) f.push(`${t}: the player scrolls by ${m.vscroll}px`);
        if (m.hscroll > 0) f.push(`${t}: the player scrolls sideways by ${m.hscroll}px`);
        if (errors.length) f.push(`${t}: page errors ${errors.join(' | ')}`);
        console.log(`# R6 ${t}: ${m.clientH}/${m.scrollH}px tall, ${m.clientW}/${m.scrollW}px wide, header ${m.headH}px, Now ${m.nowPx}px "${m.nowText}" (e387e32 ${was ?? '?'}px), transport bottom ${Math.round(m.transport?.bottom ?? -1)}/${m.innerH}`);
      } finally {
        await ctx.close();
      }
    }
    if (plays.size !== 1) f.push(`${tag}: Play moves between loading and ready (${[...plays].join(', ')})`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  });
}

// Desktop keeps the one-line cut too: the 69-char title is one line with an ellipsis.
for (const vp of [[1280, 800], [1024, 768]]) {
  test(`27C PR-2 R6 title @ ${vp[0]}x${vp[1]}: desktop is one line, cut with an ellipsis`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, vp, { title: LONG_TITLE });
    try {
      const m = await page.evaluate(TITLE_M);
      const tag = `${vp.join('x')} long title`;
      const f = [];
      oneLine(m, tag, f);
      if (!(m.scrollW > m.clientW)) f.push(`${tag}: the title is not cut on one line (${m.clientW}/${m.scrollW}px), so this case does not test the cut`);
      if (m.attr !== LONG_TITLE) f.push(`${tag}: title attribute "${m.attr}"`);
      if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// Jon 12-13 (2): a cut title is reachable on touch. ⋯ -> Song info shows the WHOLE title and the artist, wrapped,
// never cut, inside the screen, at 320 and 390 (the header cuts it on one line at both).
for (const vp of [[320, 568], [390, 664]]) {
  test(`27C PR-2 R6 Song info @ ${vp[0]}x${vp[1]}: a cut header title is shown whole in Song info`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    for (const title of [STAIRWAY, LONG_TITLE]) {
      const { ctx, page, errors } = await open(browser, built, vp, { title });
      try {
        const t = `${vp.join('x')} "${title}"`;
        const cut = await page.evaluate(() => { const t = document.querySelector('[data-testid="player-title"]'); const h = t.querySelector('[data-testid="player-title-open"]') ?? t; return h.scrollWidth > h.clientWidth || h.scrollHeight > h.clientHeight; });
        if (!cut) f.push(`${t}: the header title is not cut, so this case does not test what it names`);
        // QA F1: the long title opens Song info by a tap on it; the other by the ⋯ menu.
        if (title === LONG_TITLE) await page.click('[data-testid="player-title-open"]');
        else {
          await page.click('[data-testid="player-more"]');
          await page.getByRole('button', { name: 'Song info', exact: true }).click();
        }
        await page.waitForSelector('[data-testid="info-sheet"] [data-testid="song-info-title"]', { timeout: 5000 });
        await settle(page);
        const m = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="info-sheet"] [data-testid="song-info-title"]');
          const r = el.getBoundingClientRect();
          const c = getComputedStyle(el);
          return { text: el.textContent, innerText: el.innerText, sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight, left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight, vis: c.visibility, disp: c.display, op: c.opacity, ov: c.textOverflow, clamp: c.webkitLineClamp };
        });
        const want = `${title} · ${ARTIST}`;
        if (m.text !== want || m.innerText.replace(/\s+/g, ' ').trim() !== want) f.push(`${t}: Song info reads "${m.innerText}"`);
        if (m.sw > m.cw || m.sh > m.ch) f.push(`${t}: Song info cuts the title (${m.cw}/${m.sw} x ${m.ch}/${m.sh})`);
        if (m.ov === 'ellipsis' || m.clamp !== 'none') f.push(`${t}: Song info title is clamped (${m.ov}, ${m.clamp})`);
        if (m.left < -0.5 || m.right > m.w + 0.5 || m.top < -0.5 || m.bottom > m.h + 0.5) f.push(`${t}: Song info title is off screen`);
        if (m.vis !== 'visible' || m.disp === 'none' || m.op !== '1') f.push(`${t}: Song info title hidden`);
        if (errors.length) f.push(`${t}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  });
}

// External review R03.2 P1-04: the meta line under stress. A long artist (fits a line on its own)
// with a long title, the capo badge, and a song with BPM but no key: nothing in .sub / .facts /
// .artist / the badge is cut (beyond the artist's designed ellipsis when longer than the line),
// clipped by .sub's 10px clip strip, overlapping another item or the title, or off screen.
const LONG_ARTIST = 'The Extraordinarily Long Named Band';
const P104 = [
  { name: 'long artist + long title', opts: { artist: LONG_ARTIST, title: STAIRWAY } },
  { name: 'long artist + long title + Capo 2', opts: { artist: LONG_ARTIST, title: STAIRWAY, transpose: -2 }, badge: true },
  { name: 'Capo 2 + 69-char title', opts: { title: LONG_TITLE, transpose: -2 }, badge: true },
  { name: 'key missing', opts: { key: null }, noKey: true },
  { name: 'key missing + long artist + Capo 2', opts: { key: null, artist: LONG_ARTIST, title: STAIRWAY, transpose: -2 }, noKey: true, badge: true },
];
const SUB_M = () => {
  const q = (s) => document.querySelector(s);
  const sub = q('[data-testid="player-meta"]');
  const r = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height, sw: el.scrollWidth, cw: el.clientWidth }; };
  const inset = sub ? Number.parseFloat((getComputedStyle(sub).clipPath.match(/inset\(([^)]*)\)/)?.[1] ?? '0').split(/\s+/)[3] ?? '0') || 0 : 0;
  const artist = sub ? [...sub.children].find((c) => c.textContent === window.__opts.artist) : null;
  // The painted text of an item: its text nodes, minus visually hidden ones (the ".sr"
  // "Detected: " prefix is a 1x1, clip rect(0 0 0 0) box at margin -1px: read aloud, never painted).
  const hidden = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e); if (c.clip === 'rect(0px, 0px, 0px, 0px)' || c.display === 'none' || c.visibility === 'hidden') return true; } return false; };
  const textBox = (el) => {
    const rs = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.data.trim() || hidden(n.parentElement)) continue;
      const rg = document.createRange();
      rg.selectNodeContents(n);
      rs.push(...[...rg.getClientRects()].filter((x) => x.width > 0));
    }
    return rs.length ? { left: Math.min(...rs.map((x) => x.left)), right: Math.max(...rs.map((x) => x.right)), top: Math.min(...rs.map((x) => x.top)), bottom: Math.max(...rs.map((x) => x.bottom)) } : null;
  };
  const facts = q('[data-testid="player-facts"]');
  const badge = q('[data-testid="capo-indicator"]');
  // R7 (Fable R6 G8): how the item's text is painted. Rects say where text is, not that it shows:
  // a transparent colour or text fill, opacity 0 on it or an ancestor, or visibility hidden
  // leaves the rects in place and paints nothing.
  const paint = (el) => {
    const c = getComputedStyle(el);
    let op = 1;
    for (let e = el; e; e = e.parentElement) op *= Number.parseFloat(getComputedStyle(e).opacity);
    return { color: c.color, fill: c.webkitTextFillColor, opacity: op, visibility: c.visibility };
  };
  return {
    h1: r(q('[data-testid="player-title"]')),
    sub: sub ? r(sub) : null, inset,
    facts: facts ? { ...r(facts), text: facts.textContent, ink: textBox(facts), paint: paint(facts) } : null,
    artist: artist && artist.getClientRects().length ? { ...r(artist), ink: textBox(artist), paint: paint(artist), ov: getComputedStyle(artist).textOverflow, lineW: sub.getBoundingClientRect().width } : null,
    badge: badge ? { ...r(badge), ink: textBox(badge), paint: paint(badge) } : null,
    w: innerWidth,
    hscroll: q('[data-testid="player"]').scrollWidth - innerWidth,
  };
};
for (const vp of [[320, 568], [375, 667], [390, 664], [412, 915], [1280, 800]]) {
  test(`R03.2 P1-04 meta line @ ${vp[0]}x${vp[1]}: long artist + long title, capo, key missing: nothing clipped or overlapping`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    for (const c of P104) {
      const { ctx, page, errors } = await open(browser, built, vp, { ...c.opts });
      try {
        if (c.badge) await page.waitForSelector('[data-testid="capo-indicator"]', { timeout: 10000 });
        await settle(page);
        const m = await page.evaluate(SUB_M);
        const t = `${vp.join('x')} ${c.name}`;
        const phone = vp[0] < 1024;
        if (!m.sub || !m.facts || (!phone && !m.artist)) { f.push(`${t}: no meta line / facts / artist measured`); continue; }
        if (phone && m.artist) f.push(`${t}: the artist shows in a phone's header`);
        if (c.badge && !m.badge) f.push(`${t}: no capo badge`);
        if (c.noKey && /major|minor/.test(m.facts.text)) f.push(`${t}: a key is shown ("${m.facts.text}")`);
        if (c.noKey && !/BPM/.test(m.facts.text)) f.push(`${t}: BPM is missing ("${m.facts.text}")`);
        const visL = m.sub.left + m.inset;
        const items = [['BPM · key', m.facts], ...(m.artist ? [['artist', m.artist]] : []), ...(m.badge ? [['badge', m.badge]] : [])];
        const sels = { 'BPM · key': '[data-testid="player-facts"]', badge: '[data-testid="capo-indicator"]', artist: null };
        for (const [n, b] of items) {
          if (!b.ink) { f.push(`${t}: ${n} paints no text`); continue; }
          // R7 (Fable R6 G8): the text is painted. BPM · key is #fff (B3); nothing is transparent,
          // faded out or hidden; and its ink is really drawn: the pixels of its text box change
          // when only that item's text is made transparent.
          const { color, fill, opacity, visibility } = b.paint;
          const clear = (v) => /transparent|rgba\([^)]*,\s*0(\.0+)?\)/.test(v ?? '');
          if (n === 'BPM · key' && color !== 'rgb(255, 255, 255)') f.push(`${t}: BPM · key is ${color}, not #fff (B3)`);
          if (clear(color) || clear(fill)) f.push(`${t}: ${n} text is transparent (color ${color}, text fill ${fill})`);
          if (!(opacity > 0.99)) f.push(`${t}: ${n} is faded (opacity ${opacity})`);
          if (visibility !== 'visible') f.push(`${t}: ${n} is not visible (visibility ${visibility})`);
          const ink = await textInk(page, m, b, sels[n], n === 'artist');
          if (ink.error) f.push(`${t}: ${n} ink: ${ink.error}`);
          else if (ink.n < 20) f.push(`${t}: ${n} paints no ink (${ink.n} px change when its text is hidden)`);
          if (LOG) console.log(`# ${t}: ${n} ink ${ink.n ?? ink.error} px`);
          if (b.ink.left < visL - 0.5) f.push(`${t}: ${n} text starts at ${b.ink.left.toFixed(1)}, inside the clipped strip (painted from ${visL.toFixed(1)})`);
          if (b.right > m.sub.right + 0.5 || b.right > m.w + 0.5) f.push(`${t}: ${n} runs past the line (${b.right.toFixed(1)} > ${Math.min(m.sub.right, m.w).toFixed(1)})`);
          if (b.top < m.sub.top - 0.5 || b.bottom > m.sub.bottom + 0.5) f.push(`${t}: ${n} is cut top/bottom by the meta line (${b.top.toFixed(1)}-${b.bottom.toFixed(1)} vs ${m.sub.top.toFixed(1)}-${m.sub.bottom.toFixed(1)})`);
          if (n !== 'artist' && b.sw > b.cw + 0.5) f.push(`${t}: ${n} is cut (${b.cw}/${b.sw}px)`);
          if (b.top < m.h1.bottom - 0.5 && b.left < m.h1.right - 0.5 && b.right > m.h1.left + 0.5) f.push(`${t}: ${n} overlaps the title`);
        }
        // QA-05: the artist is never squeezed to "T…", and cut (with an ellipsis) only when the row is full.
        if (m.artist && m.artist.sw > m.artist.cw + 0.5) {
          const end = (m.badge ?? m.facts).right;
          if (m.artist.ov !== 'ellipsis') f.push(`${t}: the artist is cut without an ellipsis`);
          if (end < m.sub.right - 1) f.push(`${t}: the artist is cut with ${(m.sub.right - end).toFixed(1)}px to spare`);
          if (m.artist.w < 60) f.push(`${t}: the artist is squeezed to ${m.artist.w.toFixed(1)}px`);
        }
        for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
          const [na, a] = items[i];
          const [nb, b] = items[j];
          const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (dx > 0.5 && dy > 0.5) f.push(`${t}: ${na} and ${nb} overlap by ${dx.toFixed(1)}x${dy.toFixed(1)}px`);
        }
        if (m.hscroll > 0) f.push(`${t}: the player scrolls sideways by ${m.hscroll}px`);
        if (errors.length) f.push(`${t}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  });
}

// QA-05, the other side: a very long name never pushes a phone's header wider than the phone, and
// Song info names it whole; a computer cuts it with an ellipsis, inside the screen, BPM · key whole.
test('QA-05 @ 320x568 and 1024x768: a very long artist stays inside the screen, and Song info has it whole', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const long = 'The Extraordinarily Long Named Orchestra of Somewhere';
  const f = [];
  for (const vp of [[320, 568], [1024, 768]]) {
    const tag = vp.join('x');
    const { ctx, page, errors } = await open(browser, built, vp, { artist: long, title: STAIRWAY });
    try {
      const m = await page.evaluate(SCREEN);
      const meta = await page.evaluate(META);
      if (vp[0] < 1024) { if (m.artist?.box) f.push(`${tag}: the artist shows in the header`); }
      else {
        if (!(m.artist.scrollW > m.artist.clientW)) f.push(`${tag}: the long name is not cut (${m.artist.clientW}/${m.artist.scrollW}px), so this case does not test what it names`);
        if (!inside(m.artist.box, m.innerW, m.innerH)) f.push(`${tag}: the artist runs off the screen (right ${Math.round(m.artist.box?.right)} of ${m.innerW})`);
      }
      if (meta.facts.scrollW > meta.facts.clientW || meta.facts.right > m.innerW) f.push(`${tag}: BPM · key are cut`);
      if (meta.hscroll > 0) f.push(`${tag}: the player scrolls sideways by ${meta.hscroll}px`);
      if (m.playerScroll > 0) f.push(`${tag}: the player screen scrolls by ${m.playerScroll}px`);
      await page.click('[data-testid="player-more"]');
      await page.getByRole('button', { name: 'Song info', exact: true }).click();
      const info = await page.$eval('[data-testid="info-sheet"] [data-testid="song-info-title"]', (e) => [e.textContent, e.scrollWidth - e.clientWidth]);
      if (info[0] !== `${STAIRWAY} · ${long}` || info[1] > 0) f.push(`${tag}: Song info reads "${info[0]}" (cut by ${info[1]}px)`);
      if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
  }
  if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
});

// QA-03 backstop: on a screen too short even for the compact menu (a phone with the keyboard
// up), the menu stops at the screen's bottom and scrolls inside itself, so
// "Send feedback" is still reachable without scrolling the player. Design D6 (audit #2) cut the
// menu to 7 entries, so it now fits 320x480 whole (the 568-tall checks above pin that); 320x400
// is short enough that it must still scroll, so this case keeps testing what it names.
const SHORT = [320, 400];
test(`QA-03 ⋯ menu @ ${SHORT.join('x')}: it ends inside the screen and scrolls inside itself to "Send feedback"`, async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, SHORT, { signedIn: true });
  try {
    await page.click('[data-testid="player-more"]');
    await page.waitForSelector('[data-testid="player-add-to-set"]', { timeout: 10000 });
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

// ── QA-08: "Section 1 · 0:00" on desktop ────────────────────────────────────────────────────
for (const vp of DESKTOPS.slice(0, 1)) {
  test(`QA-08 @ ${vp[0]}x${vp[1]}: every section chip draws a space on BOTH sides of the "·" (not "Section 1· 0:00")`, async () => {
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
