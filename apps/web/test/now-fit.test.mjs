// #993 option A (PR-26): the Now fit candidates. The plain candidates must be
// exactly what the stage had before #993 (so no name, slash chords included,
// can get smaller); the raised form is only ever an extra candidate.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { estimateStageLabelPx } from '../src/components/ChordOverlay.helpers.ts';
import { splitRaised } from '../src/components/ChordPhone.helpers.ts';
import {
  NOW_SIZES, NOW_NEXT_GAP_PX, NOW_WIDTH_FACTOR, RAISED_SCALE,
  nowFitCandidates, nowFitWidthPx, raisedWidthPx, nameWidthPx, chooseNowLayout,
} from '../src/components/now-fit.ts';

// The candidate list as it was on base d53cd0f (ChordOverlay.tsx nowFitCandidates), frozen here.
function baseCandidates(text, innerPx, nextPx, sizes) {
  const room = innerPx - (nextPx > 0 ? nextPx + NOW_NEXT_GAP_PX : 0);
  const w = (t, px) => (t ? estimateStageLabelPx(t, px) * NOW_WIDTH_FACTOR : 0);
  const slash = text.indexOf('/');
  const split = slash > 0 ? [text.slice(0, slash), text.slice(slash)] : null;
  const out = [];
  for (const px of sizes) {
    if (w(text, px) <= room) out.push(`one-line-${px}`);
    else if (split && Math.max(...split.map((l) => w(l, px))) <= room) out.push(`two-line-${px}`);
    if (nextPx > 0 && w(text, px) <= innerPx) out.push(`next-below-${px}`);
    else if (nextPx > 0 && split && Math.max(...split.map((l) => w(l, px))) <= innerPx) out.push(`next-below-two-line-${px}`);
  }
  return out;
}

const NAMES = ['G', 'Am', 'F♯m7', 'Gmaj7', 'Cmaj7', 'C♯m7♭5', 'D/F♯', 'Am7/G', 'G7/B', 'C♯m7♭5/G♯', 'B♭maj7/D', '?', 'N.C.'];
const LADDERS = [[120, 96, ...NOW_SIZES], [128, 96, ...NOW_SIZES], [...NOW_SIZES]];

test('every plain candidate before #993 is still there, in the same order (slash chords too)', () => {
  let n = 0;
  for (const text of NAMES)
    for (const sizes of LADDERS)
      for (let inner = 240; inner <= 760; inner += 12)
        for (const next of [0, 32, 44, 48, 96]) {
          const got = nowFitCandidates(text, inner, next, sizes).filter((c) => !c.raised).map((c) => c.how);
          const want = baseCandidates(text, inner, next, sizes);
          if (want.length === 0) {
            // the fallback path: exactly one plain candidate, fitNowName's
            assert.equal(got.length, 1, `${text} inner ${inner} next ${next}`);
            continue;
          }
          assert.deepEqual(got, want, `${text} inner ${inner} next ${next} ladder ${sizes[0]}`);
          n++;
        }
  assert.ok(n > 2000, `only ${n} cases`);
});

test('a raised candidate appears only where the one-line name does not fit, and fits its room', () => {
  for (const text of NAMES)
    for (let inner = 240; inner <= 760; inner += 20)
      for (const next of [0, 44]) {
        const room = inner - (next > 0 ? next + NOW_NEXT_GAP_PX : 0);
        for (const c of nowFitCandidates(text, inner, next, [120, 96, ...NOW_SIZES]).filter((x) => x.raised)) {
          assert.ok(splitRaised(text), `${text}: raised but nothing to raise`);
          const plain = nameWidthPx(text, c.px, NOW_WIDTH_FACTOR);
          assert.ok(plain > (c.nextBelow ? inner : room), `${text} ${c.how}: the plain name fits, so it must not be raised`);
          assert.ok(nowFitWidthPx(c) <= (c.nextBelow ? inner : room), `${text} ${c.how}: wider than its room`);
        }
      }
});

test('Gmaj7 beside Next 44: on some phone width the plain name drops under 72 and the raised one keeps 72', () => {
  const hits = [];
  for (let inner = 240; inner <= 400; inner += 2) {
    const c = nowFitCandidates('Gmaj7', inner, 44, [120, 96, ...NOW_SIZES]);
    const plainBeside = c.find((x) => !x.raised && !x.nextBelow);
    const raisedBeside = c.find((x) => x.raised && !x.nextBelow);
    if (plainBeside && plainBeside.px < 72 && raisedBeside && raisedBeside.px >= 72) hits.push(inner);
  }
  assert.ok(hits.length > 0, 'option A never lifts Gmaj7 to 72 beside Next');
});

test('the raised form with Next below exists when only the whole stage width can hold it', () => {
  // Find a width where the raised name fits the stage but not beside Next.
  let hit = null;
  for (let inner = 160; inner <= 400 && !hit; inner += 2) {
    const c = nowFitCandidates('C♯m7♭5', inner, 96, [72]);
    if (c.some((x) => x.how === 'next-below-raised-72')) hit = inner;
  }
  assert.ok(hit, 'next-below-raised-72 never offered');
  const room = hit - (96 + NOW_NEXT_GAP_PX);
  assert.ok(raisedWidthPx('C♯m7♭5', 72, NOW_WIDTH_FACTOR) > room);
  assert.ok(raisedWidthPx('C♯m7♭5', 72, NOW_WIDTH_FACTOR) <= hit);
});

test('a raised fit is measured at its drawn width (root at px + type at 0.6 px), not the plain width', () => {
  const fit = { px: 72, lines: ['Gmaj7'], raised: true };
  const want = (estimateStageLabelPx('G', 72) + estimateStageLabelPx('maj7', 72 * RAISED_SCALE)) * NOW_WIDTH_FACTOR;
  assert.ok(Math.abs(nowFitWidthPx(fit) - want) < 1e-9, `${nowFitWidthPx(fit)} vs ${want}`);
  assert.ok(nowFitWidthPx(fit) < nowFitWidthPx({ ...fit, raised: false }));
  assert.equal(RAISED_SCALE, 0.6);
});

// chooseNowLayout: the stage's plain-vs-raised order (R2b: under 72 a raised pick
// from an earlier height config must not beat a larger plain one).
const L = (px, raised = false) => ({ fit: { px, raised } });
const S = (t) => (big, raisedOk) => t[`${big ? 'big' : 'small'}${raisedOk ? 'R' : 'P'}`] ?? null;

test('chooseNowLayout: a plain >= 72 always wins; raised >= 72 only when no plain >= 72 fits', () => {
  assert.equal(chooseNowLayout(S({ bigP: L(96), bigR: L(120, true) }), () => L(28)).fit.px, 96);
  assert.equal(chooseNowLayout(S({ bigR: L(72, true), smallP: L(56) }), () => L(28)).fit.px, 72);
});

test('chooseNowLayout: under 72 the plain pick stands unless a raised one is strictly larger', () => {
  assert.equal(chooseNowLayout(S({ smallP: L(44), smallR: L(28, true) }), () => L(28)).fit.px, 44);
  assert.equal(chooseNowLayout(S({ smallP: L(44), smallR: L(44, true) }), () => L(28)).fit.raised, false);
  assert.equal(chooseNowLayout(S({ smallP: L(44), smallR: L(56, true) }), () => L(28)).fit.px, 56);
});

test('chooseNowLayout: nothing plain fits -> a fitting raised layout only if its Now is at least the fallback\'s', () => {
  assert.equal(chooseNowLayout(S({ smallR: L(32, true) }), () => L(28)).fit.px, 32);
  assert.equal(chooseNowLayout(S({ smallR: L(28, true) }), () => L(32)).fit.px, 32);
  assert.equal(chooseNowLayout(S({}), () => L(28)).fit.px, 28);
});
