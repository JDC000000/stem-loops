// REAL-BROWSER GATE: the phone chord view (Stories 3 and 4.8 on phones), the three demo songs in both views.
// It FAILS (never skips) when Chromium or the page is missing.
//
// SPLIT (s29a CI speed): this file is one of six chord-phone-view*.test.mjs
// files cut from the single file along its loop groups, so that node --test
// runs them in parallel. Shared code: chord-phone-view.harness.mjs (moved
// verbatim). This file runs: the demo sweeps (3 demos x Simple/Detailed x 390x844/360x800, every 0.37 s).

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

// Phase A (D6 + J5) and the review of #333 (B-1, H-4, M-3), on the three
// demo songs' REAL chord data in the app's DEFAULT "Simple" view, every 0.37 s
// of each song at 390x844 and 360x800:
//   * Now >= 72px at >= 95% of positions, never < 28px, never overlapping Next;
//   * Next >= 44px at every position at 390 (the share is logged at 360);
//     on the last beat it grows (<= 64px) and never shrinks Now;
//   * the countdown under Now at every position with a next chord ("N beats"
//     >= 20px, 4 neutral segments), and the beat dots hidden beside it;
//   * no empty band of 100px or more between the countdown and the bars
//     unless Now is already at its largest step;
//   * no button in the chord track except a chord that opens its shape (A5).
function stageGeometry() {
  const q = (s) => document.querySelector(s);
  const cd = q('[data-testid="phone-countdown"]');
  const above = cd ?? q('[data-testid="phone-beats"]') ?? q('[data-testid="playhead-now"]');
  const line = q('[data-testid="phone-line-current"]');
  const nn = q('[data-testid="phone-next-name"]');
  const name = q('[data-testid="playhead-now-name"]');
  const nx = q('[data-testid="phone-next"]');
  const area = q('[data-testid="phone-chords"]');
  return {
    band: above && line ? line.getBoundingClientRect().top - above.getBoundingClientRect().bottom : 0,
    nowW: name ? Math.max(...[...name.children].map((c) => c.getBoundingClientRect().width)) : 0,
    nextW: nx ? nx.getBoundingClientRect().width : 0,
    areaW: area ? area.getBoundingClientRect().width : 0,
    nextPx: nn ? parseFloat(nn.style.fontSize) : null,
    growPx: nn ? Number(nn.dataset.growPx) : null,
    buttons: document.querySelectorAll('[data-testid="player-harmony-track"] button:not([data-shape-tap]:is([data-testid^="phone-slot-"], [data-testid="now-shape"]))').length,
  };
}
for (const mode of ['simple', 'detailed']) for (const vp of [[390, 844], [360, 800]]) for (const slug of DEMO_SLUGS) {
  test(`phone chords @ ${vp[0]}x${vp[1]}: ${slug}, ${mode}${mode === 'simple' ? ' (default)' : ''}: Now >= 72 first, Next >= 44, countdown always, no empty band`, async () => {
    const D = JSON.parse(readFileSync(join(WEB, 'test/fixtures/demo-chords', `${slug}.json`), 'utf8'));
    const beat = 60 / D.bpm;
    const grid = { beatSec: beat, anchorSec: D.sections[0].start_sec, measured: true };
    const sections = D.sections.map((s) => ({ startSec: s.start_sec, endSec: s.end_sec, label: s.label }));
    const payload = { key: null, provider: 'klangio', provider_version: 'demo', duration_sec: D.duration_sec, model_ms: 1, segments: D.segments.map((s) => ({ ...s, confidence: 1 })) };
    const { ctx, page, errors } = await open(browser, built, vp, { pos: 1, grid, sections, payload, chordMode: mode });
    try {
      const f = [];
      const nowPx = [];
      let nexts = 0;
      let next44 = 0;
      let counted = 0;
      for (let t = 1; t < D.duration_sec - 1; t += 0.37) {
        await moveTo(page, t);
        const m = await page.evaluate(measure);
        const g = await page.evaluate(stageGeometry);
        const ctxs = `${vp.join('x')} ${mode} t=${t.toFixed(2)}`;
        if (!m.now) { f.push(`no Now @ ${ctxs}`); continue; }
        nowPx.push(m.now.fontPx);
        if (m.now.fontPx < 28) f.push(`Now ${m.now.fontPx}px < 28 @ ${ctxs}`);
        if (m.now.overlap) f.push(`Now overlaps Next: ${m.now.overlap} @ ${ctxs}`);
        if (!m.now.inX || m.now.clippedBy.length) f.push(`Now clipped @ ${ctxs}`);
        // No empty band of >= 100px when that height could hold a bigger Now:
        // the next ladder step (beside Next if it fits the width, else with
        // Next on its own ~105px row) would have fitted in the band.
        if (g.band >= 100 && m.now.fontPx < 120) {
          const step = m.now.fontPx < 72 ? 72 : m.now.fontPx < 96 ? 96 : 120;
          // x1.2: the stage sizes names for any phone font, not just this
          // gate's Inter, so a step that would fit with under 20% headroom is
          // not counted as missed.
          const wBig = ((g.nowW * step) / m.now.fontPx) * 1.2;
          const beside = wBig + g.nextW + 12 <= g.areaW;
          const cost = (step - m.now.fontPx) * 1.05 + (beside ? 0 : 105);
          if (wBig <= g.areaW && g.band >= cost + 10)
            f.push(`empty band ${g.band.toFixed(0)}px with Now at ${m.now.fontPx}px; ${step}px (${beside ? 'beside Next' : 'Next below'}) needs ${cost.toFixed(0)}px @ ${ctxs}`);
        }
        if (g.buttons) f.push(`${g.buttons} button(s) that are not a chord shape in the chord track @ ${ctxs}`);
        if (m.next) {
          nexts++;
          if (g.nextPx >= 44) next44++;
          else if (vp[0] === 390) f.push(`Next ${g.nextPx}px < 44 @ ${ctxs}`);
          const c = m.countdown;
          if (!c || c.kind !== 'beats' || !(c.beatsLeft >= 1)) { f.push(`countdown ${JSON.stringify(c)} @ ${ctxs}`); continue; }
          const n = c.beatsLeft;
          if (c.text !== `${n} beat${n === 1 ? '' : 's'}` || c.textPx < 20) f.push(`countdown text "${c.text}" ${c.textPx}px @ ${ctxs}`);
          if (c.segs !== 4 || c.lit !== (n <= 4 ? 5 - n : 0)) f.push(`countdown ${c.lit}/4 lit for ${n} beats @ ${ctxs}`);
          if (m.dots.length) f.push(`beat dots beside the countdown @ ${ctxs}`);
          // Next is 44px, or 32px where only that keeps Now >= 72 and the next
          // line (allowed at 360, reported; never at 390). On the last beat
          // it may grow, up to 64px.
          if (n > 1 && g.nextPx !== 44 && !(g.nextPx === 32 && vp[0] === 360)) f.push(`Next ${g.nextPx}px with ${n} beat(s) left @ ${ctxs}`);
          if (!(g.growPx >= 32 && g.growPx <= 64) || (vp[0] === 390 && g.growPx < 44)) f.push(`Next grow size ${g.growPx} @ ${ctxs}`);
          if (n === 1 && g.nextPx !== g.growPx) f.push(`Next ${g.nextPx}px on the last beat (grow ${g.growPx}) @ ${ctxs}`);
          counted++;
        }
      }
      const under = nowPx.filter((p) => p < 72).length / nowPx.length;
      if (under > 0.05) f.push(`Now < 72px at ${(under * 100).toFixed(1)}% of positions (min ${Math.min(...nowPx)}), want <= 5%`);
      if (counted < 150) f.push(`only ${counted} countdowns checked`);
      if (process.env.CHORD_GATE_LOG) console.log(`DEMO ${slug} ${mode} ${vp.join('x')}: Now<72 ${(under * 100).toFixed(1)}% min ${Math.min(...nowPx)} median ${nowPx.sort((a, b) => a - b)[nowPx.length >> 1]}; Next>=44 ${((next44 / nexts) * 100).toFixed(1)}% of ${nexts}`);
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
