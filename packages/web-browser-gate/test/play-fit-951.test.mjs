// REAL-BROWSER GATE for #951 (28C PR-18): at 320x568 a missing-stem notice + an artist wider
// than the line + "Capo 2" pushed Play below the fold (Play bottom ~574 of 568, the player
// scrolled 16px). The fix is scoped to short portrait phones, @media (max-width: 559px) and
// (max-height: 600px), WHILE A NOTICE SHOWS: a tighter stage (Player.module.css), a 72px
// buttons row (Transport.module.css), and the notice's second sentence visually hidden
// (PlayerScreen noticeParts + .noticeMore) but still in the text and the pills' accessible
// description. Without a notice nothing changes (more stage height there can make Now
// smaller: the stage prefers the next bar line at 72 to Now 96 alone, s3-player-polish R6).
//
// Real Chromium, the real PlayerView and the real CSS, bundled the way s3-player-polish does.
//   #951       320x568, the repro, for four chord names: Play fully on screen, no scroll, Now
//              never smaller than v3/main's (ddbb9e6) size, Next on screen, the notice one line,
//              "Every other stem still plays." visually hidden but in the AX tree (a text node).
//   360x600    inside the query with the pills shown (a notice hides them at 500-599 tall):
//              the disabled Keys pill's accessible description still ends with that sentence.
//   scope      320x568 with a notice and no cue (the plain values); 320x568 with no notice;
//              375x667 with and without the "+N more" cue; the landscape phones: outside the
//              query or without a notice nothing changes (stage padding / gap, buttons row
//              height, the whole notice drawn), except that #961 (28C PR-23) hides the
//              second sentence on landscape phones too (play-fit-961).
//
// It FAILS (does not skip) when Chromium or the page is missing, and asserts that what it
// measured exists.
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
const LONG_ARTIST = 'The Royal Sundowners and the Midnight Ferry Orchestra';
const SHORT_ARTIST = 'The Royal Sundowners';
const SECOND = 'Every other stem still plays.';
// The playhead sits mid segment 10, relabelled per case. With "Capo 2" (transpose -2) the
// stage shows the label two semitones lower, so the source label is two higher.
const SEG = 10;
const POS = (CHORDS.segments[SEG].start_sec + CHORDS.segments[SEG].end_sec) / 2;
// shown name -> [source label at capo 0, source label at capo 2, Now px at 320x568 #951 on v3/main ddbb9e6,
// measured with the CI runner's fonts (DejaVu Sans; the gate bundle sets no --font-sans)]
const NAMES = {
  'C': ['C:maj', 'D:maj', 72],
  'Am': ['A:min', 'B:min', 72],
  'F♯m7': ['F#:min7', 'G#:min7', 56],
  'B♭maj7': ['Bb:maj7', 'C:maj7', 44],
  'C♯m7♭5': ['C#:hdim7', 'D#:hdim7', 44],
};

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
          lightAudio: true, onSpeed: noop, bpm: 102, musicalKey: 'A major', title: 'Lucky Ticket', artist: o.artist,
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'fit-951-entry.js',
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
  assert.ok(js && css, 'esbuild produced no JS/CSS for PlayerView');
  return { js: js.text, css: css.text };
}

async function open(browser, built, [width, height], { name = 'F♯m7', missing = ['other'], capo2 = false, artist = SHORT_ARTIST, hintSeen = false, rows = LUCKY.rows } = {}) {
  const touch = width < 1024;
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await ctx.addInitScript(([semis, seen]) => {
    if (semis) localStorage.setItem('sl.play.transpose.v1.polish-gate', String(semis));
    if (seen) localStorage.setItem('sl.play.sectionHintSeen.v1', '1');
  }, [capo2 ? -2 : 0, hintSeen]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const label = NAMES[name][capo2 ? 1 : 0];
  const segments = CHORDS.segments.map((s, i) => (i === SEG ? { ...s, label } : s));
  const snap = {
    status: 'ready', positionSec: POS, durationSec: LUCKY.duration_sec,
    stems: STEMS.map((n) => ({ name: n, availability: missing.includes(n) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded: missing.length ? { missing } : null, error: null,
  };
  const opts = { snap, rows, artist };
  await page.route('http://gate.test/**', (route) => {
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
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...CHORDS, segments }) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="phone-chords"] [data-testid="playhead-now-name"]', { timeout: 30000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  return { ctx, page, errors };
}

const MEASURE = () => {
  const q = (s) => document.querySelector(s);
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } : null;
  };
  const now = q('[data-testid="playhead-now-name"]');
  const player = q('[data-testid="player"]');
  const stage = q('[data-testid="player-harmony-track"]')?.parentElement ?? null;
  const text = q('#player-notice-text');
  const more = q('[data-testid="player-notice-more"]');
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const lineH = text ? parseFloat(cs(text).lineHeight) : 0;
  return {
    innerW: innerWidth,
    innerH: innerHeight,
    playerScroll: player.scrollHeight - player.clientHeight,
    docScroll: document.documentElement.scrollHeight - innerHeight,
    nowText: now?.textContent ?? null,
    nowPx: now ? parseFloat(cs(now).fontSize) : 0,
    next: box(q('[data-testid="phone-next-name"]')),
    play: box(q('[data-testid="transport-play"]')),
    seek: box(q('[data-testid="transport-seek"]')),
    buttonsH: q('[data-testid="transport-play"]')?.parentElement ? parseFloat(cs(q('[data-testid="transport-play"]').parentElement).height) : 0,
    stage: stage ? { pt: cs(stage).paddingTop, pb: cs(stage).paddingBottom, gap: cs(stage).rowGap } : null,
    noticeText: text?.textContent ?? null,
    noticeLines: text && lineH ? Math.round(text.getBoundingClientRect().height / lineH) : 0,
    more: more ? { box: box(more), clip: cs(more).clip, position: cs(more).position, display: cs(more).display, visibility: cs(more).visibility, ariaHidden: more.closest('[aria-hidden="true"]') !== null } : null,
  };
};

/** The accessible name and description Chromium computes for one element (DevTools protocol). */
async function axOf(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  const { nodes } = nodeId ? await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false }) : { nodes: [] };
  await cdp.detach();
  const n = nodes[0];
  return n ? { ignored: !!n.ignored, name: n.name?.value ?? '', description: n.description?.value ?? '' } : null;
}

/** Every AX node's name and description, through the Chromium DevTools protocol. */
async function axNodes(page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => !n.ignored).map((n) => ({ role: n.role?.value, name: n.name?.value ?? '', description: n.description?.value ?? '' }));
}

// .stage inside the #951 query: 6/6 gap 6; with the strip's first-run hint or "+N more" cue, 0/20.
const CUE_STAGE = { pt: '0px', pb: '20px', gap: '6px' };
const FEW_ROWS = LUCKY.rows.slice(0, 3); // three parts: no "+N more" cue at these widths
const inside = (b, w, h) => !!b && b.top >= -0.5 && b.left >= -0.5 && b.bottom <= h + 0.5 && b.right <= w + 0.5;
const fmt = (b) => (b ? `${Math.round(b.top)}-${Math.round(b.bottom)}` : 'none');

let browser;
let built;

test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

for (const name of Object.keys(NAMES)) {
  test(`#951 @ 320x568, missing stem + long artist + Capo 2, Now ${name}: Play on screen, no scroll, Now >= ${NAMES[name][2]}px, Next shown, second sentence hidden but read`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, [320, 568], { name, capo2: true, artist: LONG_ARTIST });
    try {
      const m = await page.evaluate(MEASURE);
      const f = [];
      if (LOG) console.log(`# ${name}: now ${m.nowPx}px, play ${fmt(m.play)}, next ${fmt(m.next)}, scroll ${m.playerScroll}/${m.docScroll}, notice ${m.noticeLines} line(s)`);
      if (m.nowText !== name) f.push(`Now reads ${JSON.stringify(m.nowText)}, not ${name}: the case does not test what it names`);
      if (!inside(m.play, m.innerW, m.innerH)) f.push(`Play is cut off (${fmt(m.play)} of ${m.innerH})`);
      if (m.play && (m.play.width < 64 || m.play.height < 64)) f.push(`Play shrank to ${m.play.width}x${m.play.height}`);
      if (!m.seek || m.seek.height < 44) f.push(`seek is ${m.seek?.height ?? 'missing'}px tall (< 44)`);
      if (m.playerScroll > 0) f.push(`the player scrolls by ${m.playerScroll}px`);
      if (m.docScroll > 0) f.push(`the page scrolls by ${m.docScroll}px`);
      if (m.nowPx < NAMES[name][2]) f.push(`Now is ${m.nowPx}px, smaller than v3/main's ${NAMES[name][2]}px`);
      if (!inside(m.next, m.innerW, m.innerH)) f.push(`Next is not on screen (${fmt(m.next)})`);
      if (m.buttonsH !== 72) f.push(`buttons row ${m.buttonsH}px, expected 72`);
      if (JSON.stringify(m.stage) !== JSON.stringify(CUE_STAGE)) f.push(`stage ${JSON.stringify(m.stage)}, expected ${JSON.stringify(CUE_STAGE)} (the "+N more" cue shows)`);
      if (m.noticeLines !== 1) f.push(`the notice takes ${m.noticeLines} lines, not 1`);
      if (!m.noticeText?.endsWith(` ${SECOND}`)) f.push(`the notice text lost its second sentence: ${JSON.stringify(m.noticeText)}`);
      if (!m.more) f.push('no player-notice-more span');
      else {
        if (m.more.box && (m.more.box.width > 1 || m.more.box.height > 1)) f.push(`the second sentence is drawn (${m.more.box.width}x${m.more.box.height})`);
        if (m.more.position !== 'absolute' || !/rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(m.more.clip)) f.push(`the second sentence is not sr-only clipped (${m.more.position}, ${m.more.clip})`);
        if (m.more.display === 'none' || m.more.visibility === 'hidden' || m.more.ariaHidden) f.push('the second sentence is removed from the accessibility tree (display/visibility/aria-hidden)');
      }
      const ax = await axNodes(page);
      if (!ax.some((n) => n.role === 'StaticText' && n.name.includes(SECOND))) f.push('no AX text node reads the second sentence');
      if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length} (${name}):\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

// The pills' description: at 320x568 a notice hides the pills (PartPills.module.css, 500-599
// tall), so the description is checked where both apply: 360x600 is inside the #951 query
// (max-height: 600px) and outside the pills' (max-height: 599px). Keys missing, so the
// Keys pill is aria-disabled and described by the notice text.
test('#951 @ 360x600, Keys missing: the second sentence is hidden, and the Keys pill\'s accessible description still ends with it', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const { ctx, page, errors } = await open(browser, built, [360, 600], { missing: ['keys'] });
  try {
    const m = await page.evaluate(MEASURE);
    const f = [];
    if (!m.more?.box || m.more.box.width > 1 || m.more.position !== 'absolute') f.push(`the second sentence is not visually hidden (${JSON.stringify(m.more)})`);
    if (m.noticeLines !== 1) f.push(`the notice takes ${m.noticeLines} lines, not 1`);
    const pill = await axOf(page, '[data-testid="part-pills"] [data-stem="keys"]');
    if (LOG) console.log(`# 360x600 Keys pill: ${JSON.stringify(pill)}`);
    if (!pill || pill.ignored) f.push(`the Keys pill is not in the accessibility tree (${JSON.stringify(pill)})`);
    else if (pill.description !== `Keys is not available for this song. ${SECOND}`) f.push(`the Keys pill's description is ${JSON.stringify(pill.description)}`);
    if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length} (360x600):\n  ${f.join('\n  ')}`);
  } finally {
    await ctx.close();
  }
});

// Scope: outside (max-width: 559px) and (max-height: 600px) nothing of #951 applies. The
// expected values outside it are v3/main's (ddbb9e6), measured: .stage 14/10 gap 12 (4/20
// while the "+N more" cue shows), buttons 84 portrait / 64 landscape; the notice drawn whole.
const SCOPE = [
  // inside the query with a notice, no cue: the plain #951 values (the control row)
  { vp: [320, 568], rows: FEW_ROWS, notice: true, stage: { pt: '6px', pb: '6px', gap: '6px' }, buttonsH: 72, hidden: true },
  // inside the query with NO notice: v3/main's values (no cue, then the cue)
  { vp: [320, 568], rows: FEW_ROWS, notice: false, stage: { pt: '14px', pb: '10px', gap: '12px' }, buttonsH: 84 },
  { vp: [320, 568], rows: LUCKY.rows, notice: false, stage: { pt: '4px', pb: '20px', gap: '12px' }, buttonsH: 84 },
  // outside the query: v3/main's values, with and without the cue
  { vp: [375, 667], rows: FEW_ROWS, notice: true, stage: { pt: '14px', pb: '10px', gap: '12px' }, buttonsH: 84, hidden: false },
  { vp: [375, 667], rows: LUCKY.rows, notice: true, stage: { pt: '4px', pb: '20px', gap: '12px' }, buttonsH: 84, hidden: false },
  // landscape phones: #961 (28C PR-23) hides the second sentence there too (Player.module.css
  // landscape block); the stage padding / gap and the buttons row stay v3/main's
  { vp: [568, 320], rows: LUCKY.rows, notice: true, stage: { pt: '4px', pb: '20px', gap: '12px' }, buttonsH: 64, hidden: true },
  { vp: [844, 390], rows: LUCKY.rows, notice: true, stage: { pt: '4px', pb: '20px', gap: '12px' }, buttonsH: 64, hidden: true },
];
for (const s of SCOPE) {
  test(`#951 scope @ ${s.vp.join('x')}, ${s.rows.length} parts, notice ${s.notice ? 'on' : 'off'}, hint seen: stage ${s.stage.pt}/${s.stage.pb} gap ${s.stage.gap}, buttons ${s.buttonsH}${s.notice ? `, second sentence ${s.hidden ? 'hidden' : 'drawn'}` : ''}`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, built, s.vp, { name: 'F♯m7', hintSeen: true, rows: s.rows, missing: s.notice ? ['other'] : [] });
    try {
      const m = await page.evaluate(MEASURE);
      const f = [];
      if (LOG) console.log(`# scope ${s.vp.join('x')}/${s.rows.length}: stage ${JSON.stringify(m.stage)}, buttons ${m.buttonsH}, notice ${m.noticeLines} line(s), play ${fmt(m.play)}`);
      if (m.buttonsH !== s.buttonsH) f.push(`buttons row ${m.buttonsH}px, expected ${s.buttonsH}`);
      if (JSON.stringify(m.stage) !== JSON.stringify(s.stage)) f.push(`stage ${JSON.stringify(m.stage)}, expected ${JSON.stringify(s.stage)}`);
      if (!inside(m.play, m.innerW, m.innerH) || m.play.width < 56) f.push(`Play ${JSON.stringify(m.play)} not fully on screen`);
      if (!s.notice) {
        if (m.noticeText !== null) f.push(`a notice shows (${JSON.stringify(m.noticeText)}), so this row does not test what it names`);
      } else if (!m.noticeText?.endsWith(` ${SECOND}`)) f.push(`the notice text lost its second sentence: ${JSON.stringify(m.noticeText)}`);
      else if (!m.more) f.push('no player-notice-more span');
      else if (s.hidden) {
        if (m.more.position !== 'absolute' || (m.more.box && m.more.box.width > 1)) f.push(`the second sentence is drawn (${m.more.position}, ${JSON.stringify(m.more.box)})`);
      } else {
        if (m.more.position === 'absolute' || !m.more.box || m.more.box.width <= 1) f.push(`the second sentence is hidden here (${m.more.position}, ${JSON.stringify(m.more.box)})`);
        else if (!inside(m.more.box, m.innerW, m.innerH)) f.push(`the second sentence is off screen (${fmt(m.more.box)})`);
      }
      if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length} (${s.vp.join('x')}):\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  await browser?.close();
});
