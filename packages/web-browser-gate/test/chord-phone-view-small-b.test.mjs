// REAL-BROWSER GATE: the phone chord view (Stories 3 and 4.8 on phones), with the part line and the 1-row strip.
// It FAILS (never skips) when Chromium or the page is missing.
//
// SPLIT (s29a CI speed): this file is one of six chord-phone-view*.test.mjs
// files cut from the single file along its loop groups, so that node --test
// runs them in parallel. Shared code: chord-phone-view.harness.mjs (moved
// verbatim). This file runs: the part line/strip cases at [[375, 667], [390, 664]] (the loop over [[390, 844], [360, 800], [375, 667], [390, 664]] is cut in two).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  WEB, NOW_MIN_PX, NAME_MIN_PX, TEXT_CONTRAST, NONTEXT_CONTRAST, FONT_DIR, FONT_CSS, FIX,
  F, BEAT, BAR, DOWN, GRID, NAMES, CHORUS_2, BRIDGE,
  SEC_FIRST_BAR, SEC_BARS, SPELL, SPOKEN, speak, spell, truthAt, barTag,
  snapAt, bundle, open, settle, moveTo, measure, checkSlots, checkNow,
  checkCountdown, fail, synth, DEMO_SLUGS, SMALL_NEXT44_FLOOR, chromium, esbuild,
} from './chord-phone-view.harness.mjs';

// ---------------------------------------------------------------------------
let browser;
let built;
test('Chromium launches and the real PlayerView bundles', async () => {
  built = await bundle();
  browser = await chromium.launch({ args: ['--font-render-hinting=none'] });
  assert.ok(browser.isConnected());
});

// Review of #333 round 2 (B-1r) and Jon (18:35 PT: "hold until it's
// perfect"): the four target phones, 390x844, 360x800 and the small 375x667 /
// 390x664, with #331 on screen
// (the part line with Mix, the 1-row section strip that slides), no CSS override. Every 0.37 s
// of each demo, both views: Now >= 72px at EVERY position, nothing clipped,
// no overlap, no bar line outside the chord area. If the NEXT line cannot fit
// with Now at 72 it is hidden, never the other way round.
for (const vp of [[375, 667], [390, 664]]) for (const mode of ['simple', 'detailed']) for (const slug of DEMO_SLUGS) {
  test(`phone chords @ ${vp[0]}x${vp[1]} (part line, 1-row strip): ${slug}, ${mode}: Now >= 72 everywhere`, async () => {
    const D = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${slug}.json`), 'utf8'));
    const grid = { beatSec: 60 / D.bpm, anchorSec: D.sections[0].start_sec, measured: true };
    const sections = D.sections.map((s) => ({ startSec: s.start_sec, endSec: s.end_sec, label: s.label }));
    const payload = { key: null, provider: 'klangio', provider_version: 'demo', duration_sec: D.duration_sec, model_ms: 1, segments: D.segments.map((s) => ({ ...s, confidence: 1 })) };
    const { ctx, page, errors } = await open(browser, built, vp, { pos: 1, grid, sections, payload, chordMode: mode });
    try {
      const f = [];
      const setup = await page.evaluate(() => ({
        line: !!document.querySelector('[data-testid="part-change"]') && !!document.querySelector('[data-testid="transport-mix"]'),
        strip: new Set([...document.querySelectorAll('[data-testid="section-strip"] button')].map((b) => Math.round(b.getBoundingClientRect().top))).size,
        area: Math.round(document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect().height),
        scroll: document.documentElement.scrollHeight - innerHeight,
      }));
      if (!setup.line) f.push('the part line is not on screen: this case does not test the small-phone layout');
      if (setup.strip !== 1) f.push(`the section strip has ${setup.strip} rows, want 1`);
      const now = [];
      const small = [];
      let nextHidden = 0;
      let nexts = 0;
      let next44 = 0;
      for (let t = 1; t < D.duration_sec - 1; t += 0.37) {
        await moveTo(page, t);
        const m = await page.evaluate(measure);
        const g = await page.evaluate(() => {
          const area = document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect();
          const lines = [...document.querySelectorAll('[data-testid="phone-line-current"], [data-testid="phone-line-next"]')].map((l) => l.getBoundingClientRect());
          return { top: area.top, bottom: area.bottom, lines: lines.map((r) => [r.top, r.bottom]), next: !!document.querySelector('[data-testid="phone-line-next"]') };
        });
        const ctxs = `${vp.join('x')} ${mode} t=${t.toFixed(2)}`;
        if (!m.now) { f.push(`no Now @ ${ctxs}`); continue; }
        now.push(m.now.fontPx);
        if (m.now.fontPx < 72) small.push(`${t.toFixed(2)}s "${m.now.text}" ${m.now.fontPx}px${g.next ? ' WITH the next line' : ''}`);
        if (m.now.fontPx < 72 && g.next) f.push(`Now ${m.now.fontPx}px while the NEXT line is shown @ ${ctxs}`);
        if (!m.now.inX || m.now.clippedBy.length) f.push(`Now clipped @ ${ctxs}`);
        if (m.now.overlap) f.push(`Now overlaps Next: ${m.now.overlap} @ ${ctxs}`);
        for (const [top, bottom] of g.lines) if (top < g.top - 0.5 || bottom > g.bottom + 0.5) f.push(`a bar line is outside the chord area @ ${ctxs}`);
        if (!g.next) nextHidden++;
        const npx = await page.evaluate(() => parseFloat(document.querySelector('[data-testid="phone-next-name"]')?.style.fontSize || 'NaN'));
        if (Number.isFinite(npx)) { nexts++; if (npx >= 44) next44++; }
      }
      // Next keeps 44px (not growing) before it drops to 32px: the share is
      // floored at what the ladder reaches today (SMALL_NEXT44_FLOOR).
      const share = next44 / Math.max(1, nexts);
      const floor = SMALL_NEXT44_FLOOR[`${slug} ${mode} ${vp.join('x')}`];
      if (floor !== undefined && share < floor) f.push(`Next >= 44px at ${(share * 100).toFixed(1)}% of positions, floor ${(floor * 100).toFixed(0)}%`);
      if (small.length) f.push(`Now < 72px at ${small.length}/${now.length} positions (min ${Math.min(...now)}): ${small.slice(0, 6).join('; ')}`);
      if (process.env.CHORD_GATE_LOG) console.log(`SMALL ${slug} ${mode} ${vp.join('x')}: chord area ${setup.area}px, page scroll ${setup.scroll}px; Now>=72 ${(((now.length - small.length) / now.length) * 100).toFixed(1)}% min ${Math.min(...now)}; next line hidden at ${nextHidden}/${now.length}; Next>=44 ${(share * 100).toFixed(1)}%`);
      assert.deepEqual(errors, []);
      fail(f);
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  if (browser) await browser.close();
});
