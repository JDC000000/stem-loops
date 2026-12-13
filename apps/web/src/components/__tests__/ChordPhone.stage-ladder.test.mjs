// 27C PR-14: the phone stage ladder (ChordPhone.helpers pickStageLayout).
// Brand addendum v2.4 B3 (approved): "Now >= 72 px on every phone. This is a
// floor and must never be broken on a phone viewport." Degrade order:
//   1) keep Now >= 72;
//   2) with the NEXT bar line: Next 44 growing, 44 fixed, 32, each at full
//      height then squeezed x0.8;
//   3) only if none fits, drop the NEXT line and retry;
//   (4) only if none fits, a two-row current line keeps only the row holding
//      the current bar, and retry);
//   (5) only if none fits, the Next NAME is left out, current line then row);
//   6) nothing fits: the least-height layout, Now still >= 72.
// Never shrink Now to keep the next line. Wider stages keep the shipped ladder.
// The heights below are synthetic: each case is built so exactly one step fits.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NOW_FLOOR_PX, PHONE_STAGE_MAX_PX, nowFloorFor, pickStageLayout, rowOfLine } from '../ChordPhone.helpers.ts';

const SIZES = [120, 96, 72, 64, 56, 44, 36, 32, 28];
// Three Next configs (44 growing, 44 fixed, 32), each with its own Next cost
// on top of a Now of `px`: 40, 20, 0. need = px + config cost + lines.
const COST = [40, 20, 0];
const configs = (sizes = SIZES) =>
  COST.map((c, i) => ({
    basePx: [44, 44, 32][i],
    belowPx: [64, 44, 32][i],
    cands: sizes.map((px) => ({ px })),
    need: (f, lines) => f.px + c + lines,
  }));
const CUR = { h: 100, k: 0.8 };
const NEXT = { h: 100, k: 0.8 };
const ROW = { h: 30, k: 0.8 };
const pick = (heightPx, o = {}) =>
  pickStageLayout({ configs: configs(o.sizes), heightPx, plainMaxPx: 72, phone: true, cur: CUR, next: NEXT, row: null, gapPx: 6, ...o });
const brief = (p) => `${p.fit.px}px ${p.lines} cfg${p.config} ${p.squeeze ? 'sq' : 'full'}`;

test('the floor is 72px and a phone stage is < 560px wide', () => {
  assert.equal(NOW_FLOOR_PX, 72);
  assert.equal(PHONE_STAGE_MAX_PX, 560);
});

test('room for everything: the largest Now with the NEXT line and Next 44 growing', () => {
  assert.equal(brief(pick(120 + 40 + 206)), '120px both cfg0 full');
});

test('step 2 order: Now 72 first, then Next 44 growing, 44 fixed, 32, each full then squeezed', () => {
  // 72 + 40 + 206 = 318 fits 72px with cfg0 full: Now 72 is chosen over a smaller Next.
  assert.equal(brief(pick(318)), '72px both cfg0 full');
  // 72 + 40 + ceil(80+80+6)=166 -> 278: cfg0 squeezed beats cfg1 full (72+20+206=298 > 290).
  assert.equal(brief(pick(290)), '72px both cfg0 sq');
  // 278 does not fit (277): cfg1 full needs 298, cfg1 squeezed 72+20+166 = 258.
  assert.equal(brief(pick(270)), '72px both cfg1 sq');
  // cfg2 full: 72+0+206 = 278 > 250; cfg2 squeezed 238.
  assert.equal(brief(pick(250)), '72px both cfg2 sq');
});

test('step 3: the NEXT line is dropped before Now goes under 72 (mutant b)', () => {
  // With the next line, 72px needs >= 238. The current line alone at 72: 72+40+100 = 212.
  const p = pick(230);
  assert.equal(p.lines, 'current');
  assert.ok(p.fit.px >= 72, brief(p));
  assert.equal(brief(p), '72px current cfg0 full');
  // A smaller Now WITH the next line (56+0+166 = 222 fits) is never taken on a phone.
  for (let h = 150; h <= 240; h++) {
    const q = pick(h);
    assert.ok(q.fit.px >= 72, `Now ${q.fit.px}px at height ${h}: ${brief(q)}`);
    if (q.lines === 'both') assert.ok(h >= 238, `the NEXT line at height ${h} needs Now under 72: ${brief(q)}`);
  }
});

test('step 4: a two-row current line keeps only its current row before anything else gives', () => {
  // The current line alone at 72 needs >= 72+0+80 = 152; the row 72+40+30 = 142 (cfg0 full).
  assert.equal(brief(pick(160, { row: ROW })), '72px current cfg2 sq');
  assert.equal(brief(pick(145, { row: ROW })), '72px row cfg0 full');
  assert.equal(brief(pick(100, { row: ROW })), '72px row cfg2 sq');
  // Without a row (a one-row line) nothing is dropped beyond the NEXT line.
  assert.equal(pick(145).lines, 'current');
});

const BARE = { basePx: 0, belowPx: 0, cands: SIZES.map((px) => ({ px })), need: (f, lines) => f.px - 10 + lines };
test('step 5: the Next name is left out only after the NEXT line and the other row are gone', () => {
  const bare = (h, o = {}) => pick(h, { row: ROW, bare: BARE, ...o });
  // Everything that keeps the Next name is tried first (same as without `bare`).
  for (const h of [400, 318, 250, 230, 160, 145, 100]) assert.equal(brief(bare(h)), brief(pick(h, { row: ROW })), `height ${h}`);
  // Below the row's least need with a Next name (72+0+24 = 96): bare with the current line
  // needs >= 72-10+80 = 142, so bare with the row: 62+30 = 92 at full height, 62+24 = 86 squeezed.
  assert.equal(brief(bare(95)), '72px row cfg3 full');
  assert.equal(brief(bare(90)), '72px row cfg3 sq');
  assert.equal(bare(95).config, 3);
  // Bare with the whole current line where it fits and the row step cannot hold the Next name.
  assert.equal(brief(bare(142, { row: null })), '72px current cfg3 sq');
  // Never used on a wider stage, never with the NEXT line.
  assert.notEqual(pick(95, { row: ROW, bare: BARE, phone: false }).config, 3);
  for (let h = 40; h <= 400; h += 3) {
    const p = bare(h);
    if (p.config === 3) assert.notEqual(p.lines, 'both', `height ${h}`);
    assert.ok(p.fit.px >= 72, `height ${h}: ${brief(p)}`);
  }
});

test('step 6: nothing fits on a phone -> the least height with Now still >= 72, never a smaller Now', () => {
  const p = pick(60, { row: ROW });
  assert.equal(brief(p), '72px row cfg2 sq');
  const q = pick(60);
  assert.equal(brief(q), '72px current cfg2 sq');
  assert.deepEqual(q.squeeze, [0.8, 1]);
});

test('a name too long for 72px in the stage width keeps the largest size that fits the width', () => {
  assert.equal(nowFloorFor(configs([64, 56, 44])), 64);
  assert.equal(nowFloorFor(configs()), 72);
  assert.equal(pick(1000, { sizes: [64, 56, 44] }).fit.px, 64);
  assert.equal(pick(60, { sizes: [64, 56, 44] }).fit.px, 64);
});

test('wider stages (tablet, desktop) keep the shipped ladder: Now < 72 only after both line sets fail at 72', () => {
  const wide = (h) => pick(h, { phone: false, row: ROW });
  assert.equal(brief(wide(230)), '72px current cfg0 full');
  // Under 152 nothing fits at 72 with a whole line: the shipped ladder then steps Now down
  // (a phone keeps 72 and drops a row instead).
  assert.equal(brief(wide(150)), '28px current cfg0 sq');
  assert.equal(brief(pick(150, { row: ROW })), '72px row cfg0 full');
  // and never uses the row-only step.
  for (let h = 60; h <= 400; h += 7) assert.notEqual(wide(h).lines, 'row');
});

test('unknown height: the plain ladder, both lines', () => {
  assert.equal(brief(pick(0)), '72px both cfg0 full');
  assert.equal(brief(pick(0, { next: null })), '72px current cfg0 full');
});

test('rowOfLine: the row of a two-row line holding the cell; null for one row', () => {
  const line = { cells: [4, 5, 6, 7], section: 1 };
  const box = { h: 136, rows: 2, cells: [4, 5, 6, 7].map((c, i) => ({ cell: c, x: (i % 2) * 140, y: i < 2 ? 0 : 70, w: 138, h: 66, stacked: false, slots: [] })) };
  assert.deepEqual(rowOfLine(line, box, 6), { cells: [6, 7], section: 1 });
  assert.deepEqual(rowOfLine(line, box, 5), { cells: [4, 5], section: 1 });
  assert.equal(rowOfLine(line, box, 9), null);
  assert.equal(rowOfLine(line, { ...box, rows: 1 }, 6), null);
});
