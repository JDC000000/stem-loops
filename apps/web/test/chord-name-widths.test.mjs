// The chord-name widths the player's stage is fitted with (ADVANCE_16PX, ESTIMATE_PAD_PX in
// ChordOverlay.helpers.ts) are real Chromium measurements, not guesses.
//
// Node has no layout engine and no canvas, so the numbers are PINNED in
// fixtures/chord-label-widths.json. THE REFERENCE IS THE CI CHROMIUM (Jon, 2026-11-17): they are
// measured by packages/web-browser-gate/scripts/measure-chord-label-widths.mjs in the "Chord chip fit
// (real Chromium)" job and re-measured on EVERY PR by that package's test/chord-label-widths.test.mjs,
// which fails on any difference and prints the replacement. Never paste numbers from another machine:
// the glyphs ♭ and ♯ come from the machine's fallback font.
//
// These tests moved here from chord-default-zoom.test.mjs. The rest of that file was about the zoom
// chart, which the chord sheet replaced (chord-sheet.test.mjs; in a real browser:
// packages/web-browser-gate/test/chord-chip-fit.test.mjs).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ADVANCE_16PX, ESTIMATE_PAD_PX, STAGE_WIDEST_GLYPHS, classifyLabel, displayText, estimateStageLabelPx } from '../src/components/ChordOverlay.helpers.ts';
import { HARTE_QUALITIES, HARTE_RE } from '../src/chord/harte.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WIDTHS = JSON.parse(readFileSync(join(HERE, 'fixtures/chord-label-widths.json'), 'utf8'));
/** Canvas measureText of each pinned label, and a DOM span of the same label: two instruments. */
const CHROMIUM_CANVAS_16PX = WIDTHS.canvas16;
const CHROMIUM_DOM_16PX = WIDTHS.dom16;
/** Every label of a real 3:33 song. */
const FIX_LABELS = [...new Set(JSON.parse(readFileSync(join(HERE, 'fixtures/play-chords-3m33s.json'), 'utf8')).segments.map((s) => s.label))];

/** A name's width at 16px from the table alone, with no glyph charged extra. */
const tableWidth = (label) => [...label].reduce((w, g) => w + ADVANCE_16PX[g], ESTIMATE_PAD_PX);

test('the advance table agrees with Chromium: canvas and DOM pins match, and it is never under the DOM width', () => {
  assert.ok(Object.keys(CHROMIUM_CANVAS_16PX).length >= 30);
  for (const [label, real] of Object.entries(CHROMIUM_CANVAS_16PX)) {
    const dom = CHROMIUM_DOM_16PX[label];
    assert.ok(dom !== undefined, `${label}: has a canvas pin but no DOM pin`);
    assert.ok(Math.abs(real - dom) <= 1 / 64 + 1e-9, `${label}: canvas pin ${real}px vs DOM pin ${dom}px -- one of the two is mistyped`);
    // Under the DOM width would declare a name to fit when it does not; over it costs a little size, and
    // by no more than a pixel for any label pinned here.
    const table = tableWidth(label);
    assert.ok(table - dom >= 0 && table - dom <= 1, `${label}: table ${table.toFixed(3)}px vs Chromium DOM ${dom}px`);
  }
  assert.deepEqual(Object.keys(CHROMIUM_DOM_16PX).sort(), Object.keys(CHROMIUM_CANVAS_16PX).sort(), 'a DOM pin without a canvas pin (or the reverse)');
});

test('the stage estimate: the table\u2019s width in proportion to the size, \u266d \u266f ( ) at the widest glyph, never under Chromium', () => {
  assert.equal(estimateStageLabelPx('', 40), 0);
  for (const [label, dom] of Object.entries(CHROMIUM_DOM_16PX)) {
    const at16 = estimateStageLabelPx(label, 16);
    assert.ok(at16 >= dom, `${label}: ${at16}px, drawn ${dom}px`);
    if (![...label].some((g) => STAGE_WIDEST_GLYPHS.has(g))) assert.ok(Math.abs(at16 - tableWidth(label)) < 1e-9, label);
    assert.ok(Math.abs(estimateStageLabelPx(label, 40) - at16 * 2.5) < 1e-9, `${label} at 40px`);
  }
  // A glyph the table does not know costs the widest one, never nothing.
  assert.ok(estimateStageLabelPx('\u00e9', 16) >= Math.max(...Object.values(ADVANCE_16PX)));
});

test('the advance table holds exactly the glyphs the player paints', () => {
  // The grammar, from the real source (harte.ts is the TS mirror of the worker's
  // HARTE_RE): 21 roots x (no quality + 24 qualities) x (no bass + b/#/natural
  // x degrees 1..13), plus N and X -- then PAINTED, through the same
  // displayText the stage and the sheet use (guitarist notation; Harte as-is for what the
  // formatter cannot spell). Built here, not typed, so a new quality or a
  // formatter change adds its glyphs to the requirement.
  const roots = [];
  for (const l of 'ABCDEFG') for (const a of ['', '#', 'b']) roots.push(l + a);
  const bass = [''];
  for (let d = 1; d <= 13; d++) for (const a of ['', 'b', '#']) bass.push(`/${a}${d}`);
  const labels = [];
  for (const r of roots) for (const q of ['', ...HARTE_QUALITIES.map((x) => `:${x}`)]) for (const b of bass) labels.push(r + q + b);
  assert.equal(labels.length, 21 * 25 * 40);
  assert.ok(labels.every((l) => HARTE_RE.test(l)), 'the generated alphabet is wider than the grammar');
  const painted = [...labels, 'N', 'X'].map((l) => displayText({ kind: classifyLabel(l), label: l }));
  // The switch is real: the painted alphabet carries the glyphs, and the common
  // chords are no longer painted as Harte.
  assert.equal(displayText({ kind: 'chord', label: 'C#:min7' }), 'C♯m7');
  assert.equal(displayText({ kind: 'chord', label: 'Bb:maj' }), 'B♭');
  const used = new Set(painted.join(''));
  // The whole-alphabet figures in the fixture were measured over exactly this set.
  assert.equal(new Set(painted).size, WIDTHS.alphabet.paintedStrings, 'the painted alphabet changed size since the reference measured it');
  assert.equal([...used].sort().join(''), [...WIDTHS.alphabet.glyphs].sort().join(''), 'the painted glyph set changed since the reference measured it');
  const have = new Set(Object.keys(ADVANCE_16PX));
  // A glyph the table lacks is charged the WIDEST advance: safe, but it made
  // every hdim7 label up to 5.33px too wide for months ('h' was the one).
  assert.deepEqual([...used].filter((g) => !have.has(g)).sort(), [], 'a glyph the player paints has no advance in the table');
  // An entry nothing renders is defended by no label: mutating the space, '-',
  // '(' and ')' entries to 1.5 left the whole suite green.
  assert.deepEqual([...have].filter((g) => !used.has(g)).sort(), [], 'the table has an advance for a glyph nothing renders');
  for (const l of FIX_LABELS) {
    const p = displayText({ kind: classifyLabel(l), label: l });
    assert.ok([...p].every((g) => have.has(g)), `fixture label ${l} (painted ${p}) uses a glyph outside the table`);
  }
});

test('the headless table IS the reference measurement, not a copy of it', () => {
  // ADVANCE_16PX and ESTIMATE_PAD_PX are product constants, so they cannot read
  // the fixture at runtime. They must equal it EXACTLY: a value typed in by hand
  // (or left over from the old box) fails here, and the CI test in
  // packages/web-browser-gate proves the fixture is what the CI Chromium measures.
  assert.deepEqual({ ...ADVANCE_16PX }, WIDTHS.advance16, 'ADVANCE_16PX is not the measured advance16');
  assert.equal(ESTIMATE_PAD_PX, WIDTHS.alphabet.estimatePadPx, 'ESTIMATE_PAD_PX is not the measured alphabet pad');
  // And the whole-alphabet claims the helpers make are the measured ones: never
  // under (the pad exceeds the worst shortfall), and canvas agrees with the DOM
  // to within one LayoutUnit.
  assert.ok(WIDTHS.alphabet.estimatePadPx > WIDTHS.alphabet.tableMaxUnderPxBeforePad);
  assert.ok(WIDTHS.alphabet.canvasDomMaxDiffPx <= 1 / 64 + 1e-9);
  // Every pinned label is a painted label (keyed by what the player shows).
  assert.ok(Object.keys(CHROMIUM_CANVAS_16PX).every((k) => !/^[A-G](#|b)?:(maj|min)$/.test(k)), 'a pin is keyed by a Harte label the player no longer paints');
});

test('every advance-table entry is guarded by at least one pinned Chromium label', () => {
  // The helpers' comment calls every table entry load-bearing. It is only true if some pinned label
  // uses the glyph: only then does the width comparison above notice a wrong advance.
  const pinned = new Set(Object.keys(CHROMIUM_CANVAS_16PX).join(''));
  assert.deepEqual(
    Object.keys(ADVANCE_16PX).filter((g) => !pinned.has(g)).sort(),
    [],
    'an advance-table glyph appears in no pinned label, so its value is defended by nothing',
  );
});
