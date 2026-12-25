// REAL-BROWSER GATE (#993, 29C PR-1 #1003): the landscape player header is ONE row, 44px tall,
// and nothing in it spills out of that row.
//
// Why: on a landscape phone (@media (max-height: 499px) and (min-width: 560px)) the header
// was 56px because the base `.head { min-height: 56px }` beat the rule's `height: 44px`. At
// 44px the 12px go to the chord stage, and Now reaches 72px in every 568x320 sample of
// chord-transition-sampling. Review R1 of #1003 found that a capo badge or a long artist
// wrapped the meta line past the 44px header; this gate pins the fix.
//
// WHAT IT CHECKS, in real Chromium with the real PlayerView and CSS, at 568x320, 640x360,
// 667x375, 740x360, 844x390 and 932x430, with and without a capo badge (transpose -2), with
// the demo artist and a long one, and a long title:
//   * the header is 44px tall (+-0.5) and the meta line, BPM . key and the capo badge sit
//     inside it; BPM . key is never cut (no ellipsis), the badge is shown when set;
//   * back and "more" are >= 44x44;
//   * the artist is not shown on a phone on its side (it is in Song info), so the song's name and
//     BPM . key keep their room;
//   * with the demo title and artist and no badge, the title is not cut from 640px up;
// and at 390x844 (portrait) the header keeps its 56px (this block does not apply).
// It FAILS (does not skip) when Chromium or the page is missing.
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
const LONG_ARTIST = 'The Extraordinarily Long-Named Royal Sundowners Orchestra';
const TITLE = 'Lucky Ticket';
const LONG_TITLE = 'Lucky Ticket (Extended Live Session Version)';
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const LANDSCAPE = ['568x320', '640x360', '667x375', '740x360', '844x390', '932x430'];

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
            key: JSON.stringify(o.meta), jobId: 'gate-' + o.slug, phase: { kind: 'ready' }, snapshot: o.snap,
            sections, beatGrid: beatGridFromLoops(o.rows),
            lightAudio: true, onSpeed: noop, bpm: o.meta.bpm, musicalKey: o.meta.key, title: o.meta.title, artist: o.meta.artist,
            onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
          }));
        };
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'landscape-header-entry.js',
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
const snap = { status: 'paused', positionSec: 1, durationSec: FIX.duration_sec, stems: STEMS.map((n) => ({ name: n, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })), loop: null, degraded: null, error: null };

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
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/jobs/gate-${SLUG}/play-chords`) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
    return route.fulfill({ status: 404, body: '' });
  });
  try {
    await page.goto('http://gate.test/');
    await page.waitForFunction(() => typeof window.__mount === 'function', null, { timeout: 30000 });
    await page.evaluate((o) => window.__mount(o), { slug: SLUG, rows, snap, meta: { title: c.title, artist: c.artist, bpm: 102, key: 'A major' } });
    await page.waitForSelector('[data-testid="player-title"]', { timeout: 30000 });
    if (c.semis) await page.waitForSelector('[data-testid="capo-indicator"]', { timeout: 30000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const m = await page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const box = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
      };
      const title = q('[data-testid="player-title"]');
      const head = title.closest('header');
      const artist = head.querySelector('[data-testid="player-meta"] > span:not([data-testid])');
      const facts = q('[data-testid="player-facts"]');
      const shown = (e) => !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0;
      return {
        head: box(head),
        meta: box(q('[data-testid="player-meta"]')),
        facts: box(facts),
        factsCut: facts.scrollWidth > facts.clientWidth + 0.5,
        badge: box(q('[data-testid="capo-indicator"]')),
        artistShown: shown(artist),
        artistInPage: !!artist,
        titleCut: ((t) => t.scrollWidth > t.clientWidth + 0.5)(title.querySelector('[data-testid="player-title-open"]') ?? title),
        title: box(title),
        tapBox: box(title.querySelector('[data-testid="player-title-open"]')),
        back: box(head.querySelector('a')),
        more: box(q('[data-testid="player-more"]')),
      };
    });
    assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
    return m;
  } finally {
    await ctx.close();
  }
}

const inside = (a, b) => a.l >= b.l - 0.5 && a.r <= b.r + 0.5 && a.t >= b.t - 0.5 && a.b <= b.b + 0.5;
const CASES = [0, -2].flatMap((semis) =>
  [[TITLE, ARTIST], [TITLE, LONG_ARTIST], [LONG_TITLE, ARTIST]].map(([title, artist]) => ({ semis, title, artist, name: `${semis ? 'capo 2' : 'no capo'}, ${title === TITLE ? 'demo title' : 'long title'}, ${artist === ARTIST ? 'demo artist' : 'long artist'}` })),
);

let browser;
let built;
test.before(async () => {
  built = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
});
test.after(async () => {
  await browser?.close();
});

for (const vp of LANDSCAPE) {
  test(`landscape ${vp}: one 44px header row, nothing spills out of it`, async () => {
    const w = Number(vp.split('x')[0]);
    for (const c of CASES) {
      const m = await measure(browser, built, vp, c);
      if (LOG) console.log(JSON.stringify({ vp, case: c.name, m }));
      const tag = `${vp} ${c.name}`;
      assert.ok(Math.abs(m.head.h - 44) <= 0.5, `${tag}: header is ${m.head.h}px, not 44`);
      assert.ok(inside(m.meta, m.head), `${tag}: meta line ${JSON.stringify(m.meta)} is outside the header ${JSON.stringify(m.head)}`);
      assert.ok(inside(m.facts, m.head) && !m.factsCut, `${tag}: BPM . key is cut or outside the header`);
      assert.ok(inside(m.title, m.head), `${tag}: title outside the header`);
      // QA F1: the title's 44px Song info box is the header row, never over the chords below it.
      assert.ok(m.tapBox && inside(m.tapBox, m.head) && m.tapBox.h >= 44 - 0.01, `${tag}: title tap box ${JSON.stringify(m.tapBox)} is not the 44px header row ${JSON.stringify(m.head)}`);
      if (c.semis) assert.ok(m.badge && m.badge.w > 0 && inside(m.badge, m.head) && m.badge.r <= m.meta.r + 0.5, `${tag}: capo badge missing or outside the header ${JSON.stringify(m.badge)}`);
      for (const [k, b] of [['back', m.back], ['more', m.more]]) assert.ok(b && b.w >= 43.99 && b.h >= 43.99, `${tag}: ${k} is ${b?.w}x${b?.h}, under 44x44`);
      assert.equal(m.artistInPage, true, `${tag}: no artist element to check, the next line is vacuous`);
      assert.equal(m.artistShown, false, `${tag}: the artist takes room from the song's name`);
      if (w >= 640 && !c.semis && c.title === TITLE && c.artist === ARTIST) assert.equal(m.titleCut, false, `${tag}: the demo title is cut`);
    }
  });
}

test('portrait 390x844: the header is not the landscape row (56px, title above the meta line)', async () => {
  const m = await measure(browser, built, '390x844', CASES[0]);
  assert.ok(m.head.h >= 56 - 0.5, `header ${m.head.h}px`);
  assert.ok(m.meta.t >= m.title.b - 0.5, 'meta line is not under the title');
});
