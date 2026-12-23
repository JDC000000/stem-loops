// REAL-BROWSER GATE: the phone chord view (Stories 3 and 4.8 on phones), a 420px chord stage.
// It FAILS (never skips) when Chromium or the page is missing.
//
// SPLIT (s29a CI speed): this file is one of six chord-phone-view*.test.mjs
// files cut from the single file along its loop groups, so that node --test
// runs them in parallel. Shared code: chord-phone-view.harness.mjs (moved
// verbatim). This file runs: the 420px half of the stage-height cases (the loop over [[460, true], [420, false]] is cut by its first value).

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

// Coordination (A1+A2+A3, 2026-11-21): with the section strip and the stem
// pills on screen the chord STAGE (padding included) is ~460-516px tall. At a
// 460px stage Now is >= 72px, the NEXT bar line shows (unless the song has no
// more bars), and nothing is clipped. Below that (420px) it degrades: the next
// line may go, Now is never clipped and never under 28px.
for (const [stageH, full] of [[420, false]]) for (const vp of [[390, 844], [360, 800]]) for (const mode of ['simple', 'detailed']) for (const slug of DEMO_SLUGS) {
  test(`phone chords @ ${vp[0]}x${vp[1]}, stage ${stageH}px: ${slug}, ${mode}: ${full ? 'Now >= 72 AND the next line, nothing clipped' : 'next line may go, Now never clipped'}`, async () => {
    const D = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${slug}.json`), 'utf8'));
    const grid = { beatSec: 60 / D.bpm, anchorSec: D.sections[0].start_sec, measured: true };
    const sections = D.sections.map((s) => ({ startSec: s.start_sec, endSec: s.end_sec, label: s.label }));
    const payload = { key: null, provider: 'klangio', provider_version: 'demo', duration_sec: D.duration_sec, model_ms: 1, segments: D.segments.map((s) => ({ ...s, confidence: 1 })) };
    const { ctx, page, errors } = await open(browser, built, vp, { pos: 1, grid, sections, payload, chordMode: mode, stageH });
    try {
      const f = [];
      const got = await page.evaluate(() => Math.round(document.querySelector('[data-testid="player"] [class*="stage"]').getBoundingClientRect().height));
      if (Math.abs(got - stageH) > 1) f.push(`stage is ${got}px, the case wants ${stageH}px`);
      let noNext = 0;
      let n = 0;
      for (let t = 1; t < D.duration_sec - 1; t += full ? 0.37 : 0.74) {
        await moveTo(page, t);
        const m = await page.evaluate(measure);
        const g = await page.evaluate(() => {
          const area = document.querySelector('[data-testid="player-harmony-track"]').getBoundingClientRect();
          const lines = [...document.querySelectorAll('[data-testid="phone-line-current"], [data-testid="phone-line-next"]')].map((l) => l.getBoundingClientRect());
          const ends = [...document.querySelectorAll('[data-testid="phone-line-current"] [data-end-sec][data-cell]:not([data-run-index])')].map((c) => Number(c.dataset.endSec));
          return { areaTop: area.top, areaBottom: area.bottom, lines: lines.map((r) => [r.top, r.bottom]), curEnd: ends.length ? Math.max(...ends) : 0, next: !!document.querySelector('[data-testid="phone-line-next"]') };
        });
        const ctxs = `${vp.join('x')} stage ${stageH} ${mode} t=${t.toFixed(2)}`;
        n++;
        if (!m.now) { f.push(`no Now @ ${ctxs}`); continue; }
        if (!m.now.inX || m.now.clippedBy.length) f.push(`Now clipped (${m.now.clippedBy.join(',')}) @ ${ctxs}`);
        if (m.now.overlap) f.push(`Now overlaps Next: ${m.now.overlap} @ ${ctxs}`);
        if (m.now.fontPx < (full ? 72 : 28)) f.push(`Now ${m.now.fontPx}px @ ${ctxs}`);
        for (const [top, bottom] of g.lines) if (top < g.areaTop - 0.5 || bottom > g.areaBottom + 0.5) f.push(`a bar line (${top.toFixed(0)}-${bottom.toFixed(0)}) is outside the chord area (${g.areaTop.toFixed(0)}-${g.areaBottom.toFixed(0)}) @ ${ctxs}`);
        if (!g.next) {
          noNext++;
          // Allowed only on the song's last line: no chord starts after it.
          if (full && D.segments.some((x) => x.label !== 'N' && x.start_sec >= g.curEnd + 0.05)) f.push(`no next line, but the song goes on after ${g.curEnd.toFixed(2)}s @ ${ctxs}`);
        }
      }
      if (process.env.CHORD_GATE_LOG) console.log(`STAGE ${stageH} ${slug} ${mode} ${vp.join('x')}: ${n} positions, next line hidden at ${noNext}`);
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
