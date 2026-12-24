// REAL-BROWSER GATE: the section strip on a phone is ONE row that slides, and it always shows
// where the song is (v4.0 Story 1.6 / 4.5). It took the place of the "+N more" cue.
//
// WHAT IT CHECKS, in real Chromium with the real PlayerView and the real CSS, at 390x844, 360x800,
// 375x667 and 320x568, for 5, 7, 8 and 12 sections, for the three public demo songs (their real
// loop rows through deriveSections: 6, 8 and 8 sections) and for long custom names:
//   * one row, every chip >= 44px tall, and the page itself does not scroll (the S1 rule);
//   * where chips follow to the right, the row fades out at that edge, and only there;
//   * EVERY chip can be brought whole into view by sliding, and not one is wider than the row;
//   * as the song goes from section to section, the one being played is whole in view and in the
//     middle of the row, except at the two ends, and the page stays where it is.
//
// HOW IT IS KEPT HONEST. It FAILS (does not skip) when Chromium or the page is
// missing, asserts it measured the number of chips it rendered, and prints the
// measurements with CHORD_GATE_LOG=1.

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
const DEMOS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-section-rows.json'), 'utf8')).songs;
const DURATION = 213;
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const PHONES = [[390, 844], [360, 800], [375, 667], [320, 568]];
const MIN_CHIP_PX = 44;
/** n contiguous sections over the track (the shape deriveSections returns). */
const even = (n, dur = DURATION) =>
  Array.from({ length: n }, (_, i) => ({ startSec: Math.round((i * dur * 1000) / n) / 1000, endSec: Math.round(((i + 1) * dur * 1000) / n) / 1000, label: 'x' }));

const CASES = [
  ...[5, 7, 8, 12].map((n) => ({ name: `${n} sections`, sections: even(n), duration: DURATION })),
  ...Object.entries(DEMOS).map(([slug, s]) => ({ name: `demo ${slug}`, rows: s.rows, duration: s.duration_sec })),
];

// Phase C C3 (rename parts): custom names are stored per job (key and shape as in
// apps/web/src/lib/play/part-names.ts: `sl.play.partNames.v1:<jobId>` = { "<start ms>": name }).
// A 24-character name is ~180px wide; the same rules hold.
const RENAME_KEY = 'sl.play.partNames.v1:strip-gate';
const namesFor = (sections, make) => Object.fromEntries(sections.map((r, i) => [String(Math.round(r.startSec * 1000)), make(i)]));
const RENAMED = [
  { name: '7 sections, all 24 W', sections: even(7), duration: DURATION, make: () => 'W'.repeat(24) },
  { name: '12 sections, 24 chars', sections: even(12), duration: DURATION, make: (i) => `Verse number ${String(i + 1).padStart(2, '0')} of twelve`.slice(0, 24) },
  { name: '5 sections, one long among defaults', sections: even(5), duration: DURATION, make: (i) => (i === 2 ? 'Big descending bridge ggg' : '') },
].map((c) => ({ ...c, stored: namesFor(c.sections, c.make) }));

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
        const root = createRoot(document.getElementById('root'));
        window.__draw = (positionSec) => {
        const snap = { ...window.__snap, positionSec };
        const sections = window.__rows ? deriveSections(window.__rows, { durationSec: snap.durationSec }) : window.__sections;
        window.__count = sections.length;
        window.__starts = sections.map((x) => x.startSec);
        root.render(React.createElement(PlayerView, {
          jobId: 'strip-gate', phase: { kind: 'ready' }, snapshot: snap, sections,
          bpm: 102, musicalKey: 'A major', title: 'Lucky Ticket', artist: 'The Royal Sundowners',
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
        };
        window.__draw(1);
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'strip-gate-entry.js',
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

async function measure(browser, built, [width, height], c) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  if (c.stored) {
    await ctx.addInitScript(([k, v]) => {
      try { localStorage.setItem(k, v); } catch { /* none */ }
    }, [RENAME_KEY, JSON.stringify(c.stored)]);
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const snap = {
    status: 'ready', positionSec: 10, durationSec: c.duration,
    stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded: null, error: null,
  };
  await page.route('http://gate.test/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body style="margin:0"><div id="root"></div>' +
          `<script>window.__snap=${JSON.stringify(snap)};window.__rows=${JSON.stringify(c.rows ?? null)};window.__sections=${JSON.stringify(c.sections ?? null)};</script>` +
          '<script src="/out.js"></script></body></html>',
      });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CHORDS) });
    return route.fulfill({ status: 404, body: 'not found' });
  });
  try {
    await page.goto('http://gate.test/');
    await page.waitForSelector('[data-testid="section-strip"] button', { timeout: 30000 });
    await page.waitForSelector('[data-testid="phone-chords"]', { timeout: 30000 });
    const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await settle();
    const m = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="section-strip"] button[data-index]').parentElement;
      const p = document.querySelector('[data-testid="player"]');
      const whole = (b) => { const r = b.getBoundingClientRect(); const l = list.getBoundingClientRect(); return r.left >= Math.max(l.left, 0) - 0.5 && r.right <= Math.min(l.right, innerWidth) + 0.5 && r.top >= l.top - 0.5 && r.bottom <= Math.min(l.bottom, innerHeight) + 0.5; };
      const chips = [...list.querySelectorAll('button[data-index]')];
      const at0 = chips.map((b) => ({ text: b.textContent, h: b.getBoundingClientRect().height, top: b.getBoundingClientRect().top, whole: whole(b) }));
      const l = list.getBoundingClientRect();
      const fades = getComputedStyle(list).maskImage !== 'none';
      const from = list.scrollLeft;
      const reach = chips.map((b) => { list.scrollLeft += b.getBoundingClientRect().left - l.left - 20; return whole(b); });
      list.scrollLeft = from;
      return {
        count: window.__count, chips: at0, reach, fades, overflow: list.scrollWidth > list.clientWidth + 1,
        rows: new Set(at0.map((x) => Math.round(x.top))).size, listH: l.height,
        stage: Math.round(document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect().height),
        scrolls: [document.scrollingElement.scrollHeight - innerHeight, document.scrollingElement.scrollWidth - innerWidth, p.scrollHeight - p.clientHeight, p.scrollWidth - p.clientWidth],
      };
    });
    // The song goes on, one section after another.
    m.follow = [];
    const starts = await page.evaluate(() => window.__starts);
    for (const t of starts) {
      await page.evaluate((s) => window.__draw(s + 0.5), t);
      await settle();
      m.follow.push(await page.evaluate(() => {
        const b = document.querySelector('[data-testid="section-strip"] button[aria-current="true"]');
        if (!b) return null;
        const list = b.parentElement;
        const r = b.getBoundingClientRect();
        const l = list.getBoundingClientRect();
        return {
          i: Number(b.dataset.index), whole: r.left >= l.left - 0.5 && r.right <= l.right + 0.5,
          off: Math.abs((r.left + r.right) / 2 - (l.left + l.right) / 2),
          atEnd: list.scrollLeft <= 1 || list.scrollLeft >= list.scrollWidth - list.clientWidth - 1,
          page: [scrollX, scrollY], fades: getComputedStyle(list).maskImage !== 'none',
        };
      }));
    }
    m.errors = errors;
    return m;
  } finally {
    await ctx.close();
  }
}

let browser;
let built;
test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

for (const vp of PHONES)
  for (const [what, cases] of [['the sections', CASES], ['LONG custom names', RENAMED]])
    test(`section strip @ ${vp[0]}x${vp[1]}, ${what}: one row that slides, every chip reachable, the section being played in view; no page scroll`, async () => {
      assert.ok(browser && built, 'setup test did not run or failed');
      const f = [];
      const log = [];
      let slid = 0;
      for (const c of cases) {
        const m = await measure(browser, built, vp, c);
        const ctx = `${c.name} @ ${vp[0]}x${vp[1]}`;
        const hidden = m.chips.filter((x) => !x.whole).length;
        log.push(`${ctx}: ${m.chips.length} chips, ${hidden} not whole, stage ${m.stage}px, fades ${m.fades}`);
        if (m.errors.length) f.push(`${ctx}: page errors ${m.errors.join(' | ')}`);
        if (m.chips.length !== m.count || m.count < 5) f.push(`${ctx}: measured ${m.chips.length} chips for ${m.count} sections`);
        if (c.make && !m.chips.some((x) => /W{10}|Verse number|Big descending/.test(x.text))) f.push(`${ctx}: the stored names were not applied`);
        if (m.scrolls.some((n) => n > 0)) f.push(`${ctx}: the screen scrolls (${m.scrolls.join('/')})`);
        if (m.rows !== 1 || m.listH > 60) f.push(`${ctx}: ${m.rows} rows, ${m.listH}px tall`);
        for (const x of m.chips) if (x.h + 0.02 < MIN_CHIP_PX) f.push(`${ctx}: chip "${x.text}" is ${x.h.toFixed(1)}px tall`);
        if (m.overflow !== hidden > 0) f.push(`${ctx}: ${hidden} chips hidden, but the row slides: ${m.overflow}`);
        if (m.fades !== m.overflow) f.push(`${ctx}: at the start of the song the row fades: ${m.fades}, more to the right: ${m.overflow}`);
        if (m.follow.at(-1)?.fades) f.push(`${ctx}: the row still fades at its end`);
        m.reach.forEach((ok, i) => { if (!ok) f.push(`${ctx}: "${m.chips[i].text}" cannot be brought whole into view`); });
        if (m.follow.length !== m.count) f.push(`${ctx}: followed ${m.follow.length} of ${m.count} sections`);
        m.follow.forEach((x, i) => {
          if (!x || x.i !== i) f.push(`${ctx}: section ${i + 1} is playing, the strip marks ${x?.i}`);
          else if (!x.whole) f.push(`${ctx}: section ${i + 1} is playing and not whole in view`);
          else if (!x.atEnd && x.off > 1.5) f.push(`${ctx}: section ${i + 1} sits ${x.off.toFixed(1)}px off the middle`);
          else if (x.page.some((n) => n !== 0)) f.push(`${ctx}: the page moved`);
          if (x && !x.atEnd) slid += 1;
        });
      }
      if (slid === 0) f.push(`${vp.join('x')}: no section was ever in the middle, the follow check is vacuous`);
      if (LOG) for (const l of log) console.log(`# ${l}`);
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}\n${log.map((l) => '  # ' + l).join('\n')}`);
    });

test('teardown', async () => {
  if (browser) await browser.close();
});
