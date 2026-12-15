// REAL-BROWSER GATE for #961 (28C PR-23): on landscape phones WITH A NOTICE the part-pill
// row was drawn over the section strip: at 568x320 the pills (y ~123-167) sat on the chips
// (140-184), the strip's first-run hint and its "+N more" cue (118-140); at 640x360 and
// 740x360 on the hint and the cue (158-180). The notice (two lines, 53px) at the top of
// the right column left the pills and the strip too little height.
// The fix, CSS only, landscape phones only, only while a notice shows:
//   - Player.module.css (max-height: 499px) and (min-width: 560px): the notice keeps to one
//     line: its second sentence ("Every other stem still plays.", PlayerScreen noticeParts)
//     is sr-only clipped (#951's pattern), still in the text and the accessibility tree.
//   - PartPills.module.css (max-height: 351px) and (min-width: 560px): under 352px tall
//     (568x320) the pills row steps aside, as in portrait under 600px tall (review M1);
//     Mix reaches every part.
// The chord area (the left column) does not change, so Now does not either.
//
// Real Chromium, the real PlayerView and the real CSS, bundled the way play-fit-951 does.
//   overlap    568x320, 640x360, 667x375, 740x360, 844x390 and the 351/352px bound (600x351,
//              600x352), each with and without a notice, with the strip's first-run hint and
//              with it seen: no two of the pills, the strip's chips, its first-run hint, its
//              "+N more" cue, the transport's buttons and seek bar, and the notice overlap;
//              each is on screen and >= 44x44 (hint / cue / notice aside); no scroll. The
//              pills row shows except with a notice under 352px tall. With a notice: one
//              line, its first sentence drawn, the second sr-only clipped but read.
//   Now        320x568, 375x667, 390x844, 412x915, 568x320, 640x360, 844x390, with and
//              without a notice, six chord names: Now >= v3/main's (eff1e24) size.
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
const ARTIST = 'The Royal Sundowners';
// Keys missing: its pill stays (disabled, "n/a"), so the row is all six pills (a missing
// Other drops its pill, PILL_STEMS), the widest row there is.
const FIRST = 'Keys is not available for this song.';
const SECOND = 'Every other stem still plays.';
const SEG = 10;
const POS = (CHORDS.segments[SEG].start_sec + CHORDS.segments[SEG].end_sec) / 2;
const NAME_LABEL = { 'C': 'C:maj', 'Am': 'A:min', 'F♯m7': 'F#:min7', 'B♭maj7': 'Bb:maj7', 'C♯m7♭5': 'C#:hdim7', 'C♯m7♭5/G♯': 'C#:hdim7/5' };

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
      sourcefile: 'fit-961-entry.js',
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

async function open(browser, built, [width, height], { name = 'C', notice = false, hintSeen = false } = {}) {
  const touch = width < 1024;
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await ctx.addInitScript((seen) => { if (seen) localStorage.setItem('sl.play.sectionHintSeen.v1', '1'); }, hintSeen);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const segments = CHORDS.segments.map((s, i) => (i === SEG ? { ...s, label: NAME_LABEL[name] } : s));
  const missing = notice ? ['keys'] : [];
  const snap = {
    status: 'ready', positionSec: POS, durationSec: LUCKY.duration_sec,
    stems: STEMS.map((n) => ({ name: n, availability: missing.includes(n) ? 'unavailable' : 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded: missing.length ? { missing } : null, error: null,
  };
  const opts = { snap, rows: LUCKY.rows, artist: ARTIST };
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
  await page.waitForSelector('[data-testid="playhead-now-name"]', { timeout: 30000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  return { ctx, page, errors };
}

const MEASURE = () => {
  const q = (s) => document.querySelector(s);
  const box = (el, name) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { name, l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } : null;
  };
  const pills = q('[data-testid="part-pills"]');
  const pillsShown = !!pills && getComputedStyle(pills).display !== 'none';
  const pillBoxes = pillsShown ? [...pills.querySelectorAll('button')].map((el) => box(el, `pill ${el.dataset.stem}`)) : [];
  // A chip counts where the strip's scroll box shows it (one row, then "+N more").
  const chips = [...document.querySelectorAll('[data-testid="section-strip"] button')].map((el) => {
    const b = box(el, `chip "${el.textContent}"`);
    if (!b) return null;
    const l = el.parentElement.getBoundingClientRect();
    b.t = Math.max(b.t, l.top); b.b = Math.min(b.b, l.bottom); b.l = Math.max(b.l, l.left); b.r = Math.min(b.r, l.right);
    return b.b - b.t > 0.5 && b.r - b.l > 0.5 ? b : null;
  }).filter(Boolean);
  const named = (id) => box(q(`[data-testid="${id}"]`), id);
  const hint = named('section-first-hint');
  const more = named('section-more');
  const transport = ['transport-restart', 'transport-play', 'transport-loop', 'transport-mix', 'transport-seek'].map(named);
  const notice = named('player-notice');
  const text = q('#player-notice-text');
  const moreEl = q('[data-testid="player-notice-more"]');
  const player = q('[data-testid="player"]');
  const now = q('[data-testid="phone-chords"] [data-testid="playhead-now-name"]') ?? q('[data-testid="playhead-now-name"]');
  const cs = (el) => getComputedStyle(el);
  // The first sentence's drawn box: the text node before the span.
  let first = null;
  if (text && text.firstChild && text.firstChild.nodeType === 3) {
    const range = document.createRange();
    range.selectNodeContents(text.firstChild);
    first = box(range, 'first sentence');
  }
  return {
    vw: innerWidth, vh: innerHeight,
    playerScroll: player.scrollHeight - player.clientHeight,
    docScroll: document.documentElement.scrollHeight - innerHeight,
    hscroll: document.documentElement.scrollWidth - innerWidth,
    pillsInDom: !!pills, pillsShown, pills: pillBoxes, chips, hint, more, transport, notice, first,
    nowText: now?.textContent ?? null, nowPx: now ? parseFloat(cs(now).fontSize) : 0,
    noticeText: text?.textContent ?? null,
    noticeLines: text ? Math.round(text.getBoundingClientRect().height / parseFloat(cs(text).lineHeight)) : 0,
    second: moreEl ? { box: box(moreEl, 'second'), position: cs(moreEl).position, clip: cs(moreEl).clip, display: cs(moreEl).display, visibility: cs(moreEl).visibility } : null,
  };
};

/** Every AX node's name and description, through the Chromium DevTools protocol. */
async function axNodes(page) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => !n.ignored).map((n) => ({ role: n.role?.value, name: n.name?.value ?? '', description: n.description?.value ?? '' }));
}

const hit = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
const r1 = (x) => Math.round(x * 10) / 10;
const span = (b) => `${b.name} [y ${r1(b.t)}-${r1(b.b)}, x ${r1(b.l)}-${r1(b.r)}]`;

let browser;
let built;

test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

// [w, h]: the brief's landscape phones and the pills row's 351/352px bound.
const OVERLAP_VPS = [[568, 320], [640, 360], [667, 375], [740, 360], [844, 390], [600, 351], [600, 352]];
for (const [w, h] of OVERLAP_VPS) for (const notice of [false, true]) {
  const pillsExpected = !(notice && h < 352);
  test(`#961 @ ${w}x${h}, notice ${notice ? 'on' : 'off'}: pills ${pillsExpected ? 'shown' : 'stepped aside'}; nothing overlaps (pills x strip chips, first-run hint, "+N more", transport, notice), all on screen, >= 44px, no scroll${notice ? '; the notice one line, its second sentence hidden but read' : ''}`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    for (const hintSeen of [false, true]) {
      const { ctx, page, errors } = await open(browser, built, [w, h], { notice, hintSeen });
      const tag = `${w}x${h} notice ${notice ? 'on' : 'off'}, hint ${hintSeen ? 'seen' : 'first-run'}`;
      try {
        const m = await page.evaluate(MEASURE);
        // The case must contain what it names.
        if (!m.pillsInDom) f.push(`${tag}: no part-pills element at all`);
        if (m.chips.length < 1) f.push(`${tag}: no section chip measured`);
        if (!m.more) f.push(`${tag}: no "+N more" cue, so the case does not test it`);
        if (!hintSeen && !m.hint) f.push(`${tag}: no first-run hint, so the case does not test it`);
        if (hintSeen && m.hint) f.push(`${tag}: the first-run hint shows after it was seen`);
        if (m.transport.some((b) => !b)) f.push(`${tag}: a transport control is missing`);
        if (notice !== !!m.notice) f.push(`${tag}: notice bar ${m.notice ? 'shown' : 'missing'}`);
        if (m.pillsShown !== pillsExpected) f.push(`${tag}: the pills row is ${m.pillsShown ? 'shown' : 'hidden'}, want ${pillsExpected ? 'shown' : 'hidden'}`);
        if (pillsExpected && m.pills.length !== 6) f.push(`${tag}: ${m.pills.length} pills, want six`);
        const all = [...m.pills, ...m.chips, m.hint, m.more, ...m.transport, m.notice].filter(Boolean);
        for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
          if (/^pill /.test(all[i].name) && /^pill /.test(all[j].name) && !hit(all[i], all[j])) continue;
          if (hit(all[i], all[j])) f.push(`${tag}: ${span(all[i])} overlaps ${span(all[j])}`);
        }
        for (const b of all) if (b.l < -0.5 || b.t < -0.5 || b.r > m.vw + 0.5 || b.b > m.vh + 0.5) f.push(`${tag}: ${span(b)} is off the ${m.vw}x${m.vh} screen`);
        for (const b of [...m.pills, ...m.chips, ...m.transport.filter(Boolean)]) if (b.w < 44 - 0.01 || b.h < 44 - 0.01) f.push(`${tag}: ${b.name} is ${r1(b.w)}x${r1(b.h)}, under 44x44`);
        if (m.playerScroll > 0 || m.docScroll > 0 || m.hscroll > 0) f.push(`${tag}: scrolls (player ${m.playerScroll}, page ${m.docScroll}, sideways ${m.hscroll})`);
        if (notice) {
          if (m.noticeText !== `${FIRST} ${SECOND}`) f.push(`${tag}: the notice text is ${JSON.stringify(m.noticeText)}`);
          if (m.noticeLines !== 1) f.push(`${tag}: the notice takes ${m.noticeLines} lines, not 1`);
          if (!m.first || m.first.w < 50) f.push(`${tag}: the first sentence is not drawn (${JSON.stringify(m.first)})`);
          else if (m.notice && (m.first.r > m.notice.r + 0.5 || m.first.b > m.notice.b + 0.5)) f.push(`${tag}: the first sentence runs out of its bar`);
          if (!m.second) f.push(`${tag}: no player-notice-more span`);
          else {
            if (m.second.position !== 'absolute' || (m.second.box && (m.second.box.w > 1 || m.second.box.h > 1))) f.push(`${tag}: the second sentence is drawn (${m.second.position}, ${JSON.stringify(m.second.box)})`);
            if (!/rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(m.second.clip)) f.push(`${tag}: the second sentence is not sr-only clipped (${m.second.clip})`);
            if (m.second.display === 'none' || m.second.visibility === 'hidden') f.push(`${tag}: the second sentence left the accessibility tree`);
          }
          const ax = await axNodes(page);
          if (!ax.some((n) => n.role === 'StaticText' && n.name.includes(SECOND))) f.push(`${tag}: no AX text node reads the second sentence`);
        }
        if (LOG) console.log(`# #961 ${tag}: pills ${m.pillsShown ? `${r1(m.pills[0].t)}-${r1(m.pills[0].b)}` : 'aside'}; hint ${m.hint ? `${r1(m.hint.t)}-${r1(m.hint.b)}` : '-'}; chips ${m.chips[0] ? `${r1(m.chips[0].t)}-${r1(m.chips[0].b)}` : '-'}; notice ${m.notice ? `${r1(m.notice.t)}-${r1(m.notice.b)}, ${m.noticeLines} line(s)` : '-'}; Now ${m.nowPx}`);
        if (errors.length) f.push(`${tag}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
  });
}

// Now on v3/main (eff1e24), this harness, the CI runner's fonts (FONTCONFIG as in CI).
// [w, h] -> { name: [no notice, notice] }
const NOW_FLOOR = {
  '320x568': { 'C': [96, 72], 'Am': [96, 72], 'F♯m7': [56, 64], 'B♭maj7': [44, 44], 'C♯m7♭5': [44, 44], 'C♯m7♭5/G♯': [28, 40] },
  '375x667': { 'C': [120, 72], 'Am': [120, 72], 'F♯m7': [72, 72], 'B♭maj7': [72, 72], 'C♯m7♭5': [56, 56], 'C♯m7♭5/G♯': [40, 36] },
  '390x844': { 'C': [120, 120], 'Am': [120, 120], 'F♯m7': [96, 96], 'B♭maj7': [72, 72], 'C♯m7♭5': [72, 72], 'C♯m7♭5/G♯': [72, 72] },
  '412x915': { 'C': [120, 120], 'Am': [120, 120], 'F♯m7': [120, 120], 'B♭maj7': [72, 72], 'C♯m7♭5': [72, 72], 'C♯m7♭5/G♯': [72, 72] },
  '568x320': { 'C': [72, 72], 'Am': [72, 72], 'F♯m7': [72, 72], 'B♭maj7': [56, 56], 'C♯m7♭5': [44, 44], 'C♯m7♭5/G♯': [40, 40] },
  '640x360': { 'C': [96, 96], 'Am': [96, 96], 'F♯m7': [72, 72], 'B♭maj7': [72, 72], 'C♯m7♭5': [44, 44], 'C♯m7♭5/G♯': [40, 40] },
  '844x390': { 'C': [120, 120], 'Am': [120, 120], 'F♯m7': [120, 120], 'B♭maj7': [72, 72], 'C♯m7♭5': [72, 72], 'C♯m7♭5/G♯': [72, 72] },
};
for (const [vp, names] of Object.entries(NOW_FLOOR)) for (const notice of [false, true]) {
  test(`#961 Now @ ${vp}, notice ${notice ? 'on' : 'off'}: never smaller than v3/main for six chord names`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const [w, h] = vp.split('x').map(Number);
    const f = [];
    const seen = [];
    for (const [name, floors] of Object.entries(names)) {
      const { ctx, page, errors } = await open(browser, built, [w, h], { name, notice, hintSeen: true });
      try {
        const m = await page.evaluate(MEASURE);
        const floor = floors[notice ? 1 : 0];
        seen.push(`${name} ${m.nowPx}`);
        if (m.nowText !== name) f.push(`Now reads ${JSON.stringify(m.nowText)}, not ${name}`);
        else if (!(m.nowPx >= floor)) f.push(`${name}: Now ${m.nowPx}px, v3/main ${floor}px`);
        if (notice !== (m.noticeText !== null)) f.push(`${name}: notice ${m.noticeText === null ? 'missing' : 'shown'}`);
        if (errors.length) f.push(`${name}: page errors ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    if (LOG) console.log(`# #961 Now ${vp} notice ${notice ? 'on' : 'off'}: ${seen.join(', ')}`);
    if (f.length) assert.fail(`GATE-FAIL ${f.length} (${vp}):\n  ${f.join('\n  ')}`);
  });
}

test('teardown', async () => {
  await browser?.close();
});
