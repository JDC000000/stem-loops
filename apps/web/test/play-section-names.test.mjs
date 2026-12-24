// Design D16 phase B: section names when reliable (refs #863).
//
// The worker scores each loop's section_label 0..1 (loops.section_confidence,
// migration 047). The player shows the detected name ("Chorus") only when that
// score is at least SECTION_NAME_MIN_CONFIDENCE (0.6), or, for intro/outro,
// EDGE_SECTION_NAME_MIN_CONFIDENCE (0.8). Below the bar or unscored (NULL), it
// keeps today's neutral "Section N" (D2). sections.ts is pure and imported directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveSections, nameRegions, sanitizeRegions, sectionName, sectionNames, reliableSectionName, partName,
  runName, sectionTone, stripLegend,
  SECTION_NAME_MIN_CONFIDENCE, EDGE_SECTION_NAME_MIN_CONFIDENCE,
} from '../src/lib/play/sections.ts';
import { phoneSections } from '../src/components/ChordPhone.helpers.ts';

const at = (label, confidence) => ({ startSec: 0, endSec: 10, label, confidence });

// ─── the thresholds ─────────────────────────────────────────────────────────

test('the thresholds are 0.6 (verse/chorus/bridge) and 0.8 (intro/outro)', () => {
  assert.equal(SECTION_NAME_MIN_CONFIDENCE, 0.6);
  assert.equal(EDGE_SECTION_NAME_MIN_CONFIDENCE, 0.8);
});

for (const [label, name] of [['verse', 'Verse'], ['chorus', 'Chorus'], ['bridge', 'Bridge'],
  ['solo', 'Solo'], ['breakdown', 'Breakdown'], ['instrumental', 'Instrumental']]) {
  test(`${label}: 0.59 -> no name, 0.6 -> "${name}", 1 -> "${name}"`, () => {
    assert.equal(reliableSectionName(at(label, 0.59)), null);
    assert.equal(reliableSectionName(at(label, 0.6)), name);
    assert.equal(reliableSectionName(at(label, 1)), name);
  });
}

for (const [label, name] of [['intro', 'Intro'], ['outro', 'Outro']]) {
  test(`${label}: 0.79 -> no name (0.6 is not enough), 0.8 -> "${name}"`, () => {
    assert.equal(reliableSectionName(at(label, 0.6)), null);
    assert.equal(reliableSectionName(at(label, 0.79)), null);
    assert.equal(reliableSectionName(at(label, 0.8)), name);
    assert.equal(reliableSectionName(at(label, 1)), name);
  });
}

test('no score (absent, null, NaN, Infinity, a string) -> no name, whatever the label', () => {
  for (const c of [undefined, null, NaN, Infinity, '0.9']) {
    assert.equal(reliableSectionName(at('chorus', c)), null, `confidence ${String(c)}`);
  }
  assert.equal(reliableSectionName({ startSec: 0, endSec: 10, label: 'chorus' }), null);
});

test('only known labels are ever shown; the label is normalised first', () => {
  for (const label of ['inst', 'break', '', undefined, 'constructor', 'toString']) {
    assert.equal(reliableSectionName(at(label, 1)), null, `label ${String(label)}`);
  }
  assert.equal(reliableSectionName(at('  CHORUS ', 0.6)), 'Chorus');
  assert.equal(reliableSectionName(at(' Intro', 0.8)), 'Intro');
  assert.equal(reliableSectionName(at(' Intro', 0.79)), null);
});

test('sectionName: the reliable name, else exactly today\'s "Section N"', () => {
  assert.equal(sectionName(at('chorus', 0.6), 2), 'Chorus');
  assert.equal(sectionName(at('chorus', 0.59), 2), 'Section 3');
  assert.equal(sectionName(at('intro', 0.79), 0), 'Section 1');
  assert.equal(sectionName({ startSec: 0, endSec: 10, label: 'verse' }, 4), partName(4));
  assert.equal(sectionName({ startSec: 0, endSec: 10 }, 0), 'Section 1');
});

test('nameRegions: reliable sections named, the rest keep "Section N" by POSITION (not renumbered)', () => {
  const regions = [
    { startSec: 0, endSec: 10, label: 'intro', confidence: 0.79 },
    { startSec: 10, endSec: 30, label: 'verse', confidence: 0.6 },
    { startSec: 30, endSec: 50, label: 'chorus', confidence: 0.59 },
    { startSec: 50, endSec: 70, label: 'chorus' },
    { startSec: 70, endSec: 80, label: 'outro', confidence: 0.8 },
  ];
  assert.deepEqual(nameRegions(regions).map((n) => n.name), ['Section 1', 'Verse', 'Section 3', 'Section 4', 'Outro']);
  assert.deepEqual(nameRegions(regions).map((n) => n.time), ['0:00', '0:10', '0:30', '0:50', '1:10']);
  assert.deepEqual(nameRegions(regions).map((n) => n.tone), [0, 1, 2, 0, 0], 'a verse has the verse colour, an outro the third; "Section N" goes by position');
});

test('unchanged fallback: regions with no confidence are named exactly as before D16', () => {
  const regions = [
    { startSec: 0, endSec: 10, label: 'intro' },
    { startSec: 10, endSec: 30, label: 'chorus' },
    { startSec: 30, endSec: 50 },
  ];
  assert.deepEqual(nameRegions(regions).map((n) => n.name), ['Section 1', 'Section 2', 'Section 3']);
});

test('phoneSections (phone chord view) names sections by the same rule as the strip', () => {
  const s = phoneSections(
    [
      { startSec: 20, endSec: 40, label: 'chorus', confidence: 0.6 },
      { startSec: 0, endSec: 20, label: 'intro', confidence: 0.79 },
      { startSec: 40, endSec: 60, label: 'verse' },
      { startSec: 60, endSec: 99, label: 'outro', confidence: 0.8 },
    ],
    100,
  );
  assert.deepEqual(s, [
    { startSec: 0, endSec: 20, name: 'Section 1' },
    { startSec: 20, endSec: 40, name: 'Chorus' },
    { startSec: 40, endSec: 60, name: 'Section 3' },
    { startSec: 60, endSec: 99, name: 'Outro' },
  ]);
});

// ─── R11: a region's confidence from the loop rows ──────────────────────────

const STEMS = ['drums', 'bass', 'vocals', 'guitar', 'keys', 'other'];
/** Six stems x the given sections; `conf` per section (undefined = column absent). */
function rows(sections) {
  return STEMS.flatMap((stem) =>
    sections.map(([label, s, e, conf]) => ({
      stem, section_label: label, start_sec: String(s), end_sec: String(e),
      ...(conf === undefined ? {} : { section_confidence: conf }),
    })),
  );
}

test('R11: six stems with one score -> the region carries it, and the strip shows the name', () => {
  const out = deriveSections(rows([['intro', 0, 8, 0.85], ['verse', 8, 24, 0.7], ['chorus', 24, 40, 0.59]]), { durationSec: 40 });
  assert.deepEqual(out, [
    { startSec: 0, endSec: 8, label: 'intro', confidence: 0.85 },
    { startSec: 8, endSec: 24, label: 'verse', confidence: 0.7 },
    { startSec: 24, endSec: 40, label: 'chorus', confidence: 0.59 },
  ]);
  assert.deepEqual(nameRegions(sanitizeRegions(out, 40)).map((n) => n.name), ['Intro', 'Verse', 'Section 3']);
});

test('R11: NULL (old rows) -> no confidence field at all, regions identical to before D16', () => {
  const before = [
    { startSec: 0, endSec: 8, label: 'intro' },
    { startSec: 8, endSec: 24, label: 'verse' },
    { startSec: 24, endSec: 40, label: 'chorus' },
  ];
  assert.deepEqual(deriveSections(rows([['intro', 0, 8, null], ['verse', 8, 24, null], ['chorus', 24, 40, null]]), { durationSec: 40 }), before);
  assert.deepEqual(deriveSections(rows([['intro', 0, 8], ['verse', 8, 24], ['chorus', 24, 40]]), { durationSec: 40 }), before);
  assert.deepEqual(nameRegions(before).map((n) => n.name), ['Section 1', 'Section 2', 'Section 3']);
});

test('R11: ONE unscored row among scored ones -> the region is unscored', () => {
  const r = rows([['chorus', 0, 10, 0.95]]);
  r[3] = { ...r[3], section_confidence: null };
  assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus' }]);
});

test('R11: a score outside 0..1 or a blank string is treated as unscored', () => {
  for (const bad of [1.01, -0.01, '', 'x']) {
    const r = [{ section_label: 'chorus', start_sec: 0, end_sec: 10, section_confidence: bad }];
    assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus' }], `confidence ${JSON.stringify(bad)}`);
  }
  // 0 and 1 are in range.
  for (const ok of [0, 1]) {
    const r = [{ section_label: 'chorus', start_sec: 0, end_sec: 10, section_confidence: ok }];
    assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus', confidence: ok }]);
  }
});

test('R11: node-pg numeric strings are read as numbers', () => {
  const r = [{ section_label: 'verse', start_sec: '0', end_sec: '10', section_confidence: '0.75' }];
  assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'verse', confidence: 0.75 }]);
});

test('R11: merged samples (R9) -> the LOWEST score of them', () => {
  const r = [
    { section_label: 'chorus', start_sec: 0, end_sec: 8, section_confidence: 0.9 },
    { section_label: 'chorus', start_sec: 10, end_sec: 18, section_confidence: 0.65 },
    { section_label: 'chorus', start_sec: 20, end_sec: 28, section_confidence: 0.8 },
  ];
  assert.deepEqual(deriveSections(r, { durationSec: 30 }), [{ startSec: 0, endSec: 30, label: 'chorus', confidence: 0.65 }]);
});

test('R11: a row with ANOTHER label that overlaps (it lost the vote) does not lower the score', () => {
  const r = [
    { section_label: 'chorus', start_sec: 0, end_sec: 10, section_confidence: 0.9 },
    { section_label: 'chorus', start_sec: 0, end_sec: 10, section_confidence: 0.9 },
    { section_label: 'verse', start_sec: 0, end_sec: 10, section_confidence: 0.1 },
  ];
  assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus', confidence: 0.9 }]);
});

test('R11 + R10: each split chunk takes the scores of ITS OWN samples, not its neighbours\'', () => {
  // 9 verse samples, 120 bpm: one 90 s verse is split at 30 s and 60 s (R10).
  const r = [];
  for (let k = 0; k < 9; k++) r.push({ section_label: 'verse', start_sec: k * 10, end_sec: k * 10 + 8, bpm: 120, section_confidence: k === 8 ? 0.3 : 0.9 });
  // A sample that runs 0.03 s (< SNAP_SEC) past the 30 s cut belongs to the first chunk only.
  r[2] = { ...r[2], end_sec: 30.03, section_confidence: 0.1 };
  assert.deepEqual(deriveSections(r, { durationSec: 90 }), [
    { startSec: 0, endSec: 30, label: 'verse', confidence: 0.1 },
    { startSec: 30, endSec: 60, label: 'verse', confidence: 0.9 },
    { startSec: 60, endSec: 90, label: 'verse', confidence: 0.3 },
  ]);
});

test('R11: a split chunk with NO loop row under it (the lead-in before the first loop) is unscored -> "Section 1"', () => {
  // R8 runs the first region from 0; R10 then splits 0-60 at 30, and no row lies in 0-30.
  const r = [30, 40, 50].map((s) => ({ section_label: 'chorus', start_sec: s, end_sec: s + 8, bpm: 120, section_confidence: 0.9 }));
  const out = deriveSections(r, { durationSec: 60 });
  assert.deepEqual(out, [
    { startSec: 0, endSec: 30, label: 'chorus' },
    { startSec: 30, endSec: 60, label: 'chorus', confidence: 0.9 },
  ]);
  assert.deepEqual(nameRegions(out).map((n) => n.name), ['Section 1', 'Chorus']);
});

test('R11: review #884 F1 song: the uncovered lead-in is "Section 1", never "Bridge"', () => {
  const r = [
    { section_label: 'bridge', start_sec: 25.264, end_sec: 41.677, bpm: 120, section_confidence: 0.62 },
    { section_label: 'bridge', start_sec: 72.754, end_sec: 74.765, bpm: 120, section_confidence: 0.62 },
    { section_label: 'verse', start_sec: 108.5, end_sec: 118.1, bpm: 120, section_confidence: 0.88 },
    { section_label: 'intro', start_sec: 118.1, end_sec: 140.7, bpm: 120, section_confidence: 0.83 },
  ];
  const out = deriveSections(r, { durationSec: 200 });
  assert.deepEqual(out[0], { startSec: 0, endSec: 25.264, label: 'bridge' });
  // #886: the two reliable Bridges are numbered; the uncovered lead-in stays "Section 1".
  assert.deepEqual(nameRegions(out).map((n) => n.name), ['Section 1', 'Bridge 1', 'Bridge 2', 'Verse', 'Intro']);
});

test('R11: a row overlapping a region by SNAP_SEC (0.05 s) or less does not score it (R4 float noise)', () => {
  // The 0.05 s sliver collapses in the sweep (R4) and its overlap with 0-10 is exactly 0.05.
  const r = [
    { section_label: 'chorus', start_sec: 0, end_sec: 0.05, section_confidence: 0.1 },
    { section_label: 'chorus', start_sec: 0, end_sec: 10, section_confidence: 0.9 },
  ];
  assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus', confidence: 0.9 }]);
  // One step past SNAP_SEC it does count.
  r[0] = { ...r[0], end_sec: 0.06 };
  assert.deepEqual(deriveSections(r, { durationSec: 10 }), [{ startSec: 0, endSec: 10, label: 'chorus', confidence: 0.1 }]);
});

test('sanitizeRegions keeps a region\'s confidence, also when it clamps the end', () => {
  const out = sanitizeRegions([{ startSec: 0, endSec: 50, label: 'chorus', confidence: 0.7 }], 40);
  assert.deepEqual(out, [{ startSec: 0, endSec: 40, label: 'chorus', confidence: 0.7 }]);
  assert.equal(nameRegions(out)[0].name, 'Chorus');
});

// ─── #886: a repeated detected name is numbered (Jon J-4, 2026-12-11) ───────

const sec = (startSec, label, confidence) => ({ startSec, endSec: startSec + 10, label, confidence });

test('#886: adjacent chunks with the same name are numbered: "Chorus 1 → Chorus 2", spoken "to"', () => {
  const regions = [sec(0, 'verse', 0.9), sec(10, 'chorus', 0.7), sec(20, 'chorus', 0.7)];
  const names = nameRegions(regions).map((n) => n.name);
  assert.deepEqual(names, ['Verse', 'Chorus 1', 'Chorus 2']);
  const state = { run: { lo: 1, hi: 2 }, on: true };
  assert.equal(runName(names, state.run), 'Chorus 1 \u2192 Chorus 2');
  assert.match(stripLegend(names, state), /Looping Chorus 1 to Chorus 2\./);
});

test('#886: every occurrence of a repeated name is numbered, adjacent or not, in song order', () => {
  const regions = [
    sec(0, 'intro', 0.9), sec(10, 'verse', 0.9), sec(20, 'chorus', 0.9), sec(30, 'verse', 0.9),
    sec(40, 'chorus', 0.9), sec(50, 'chorus', 0.9), sec(60, 'bridge', 0.9), sec(70, 'outro', 0.9),
  ];
  assert.deepEqual(sectionNames(regions), ['Intro', 'Verse 1', 'Chorus 1', 'Verse 2', 'Chorus 2', 'Chorus 3', 'Bridge', 'Outro']);
  assert.equal(new Set(sectionNames(regions)).size, regions.length, 'no two sections share a name');
});

test('#886: a name that occurs once stays bare; one reliable + one unreliable chorus is NOT numbered', () => {
  // Only reliable names count: the second chorus is below the bar, so it is "Section 3" and the first stays "Chorus".
  assert.deepEqual(sectionNames([sec(0, 'verse', 0.9), sec(10, 'chorus', 0.9), sec(20, 'chorus', 0.59)]), ['Verse', 'Chorus', 'Section 3']);
  assert.deepEqual(sectionNames([sec(0, 'chorus', 0.9)]), ['Chorus']);
  assert.deepEqual(sectionNames([]), []);
});

test('#886: "Section N" is untouched by numbering (by position, never "Section 1 1"), and numbering skips it', () => {
  const regions = [sec(0, 'chorus'), sec(10, 'chorus', 0.9), sec(20, 'chorus', 0.1), sec(30, 'chorus', 0.9), sec(40, 'verse')];
  assert.deepEqual(sectionNames(regions), ['Section 1', 'Chorus 1', 'Section 3', 'Chorus 2', 'Section 5']);
  // All unscored (pre-047 rows): exactly the D2 names.
  const old = [sec(0, 'chorus'), sec(10, 'chorus'), sec(20, 'chorus')];
  assert.deepEqual(sectionNames(old), ['Section 1', 'Section 2', 'Section 3']);
  assert.deepEqual(sectionNames(old), old.map((r, i) => sectionName(r, i)));
});

test('#886: labels that normalise to the same name are one name ("CHORUS" and " chorus ")', () => {
  assert.deepEqual(sectionNames([sec(0, 'CHORUS', 0.9), sec(10, ' chorus ', 0.9)]), ['Chorus 1', 'Chorus 2']);
});

test('#886: different names are counted separately (two choruses and two verses, interleaved)', () => {
  assert.deepEqual(
    sectionNames([sec(0, 'verse', 0.9), sec(10, 'chorus', 0.9), sec(20, 'verse', 0.9), sec(30, 'chorus', 0.9)]),
    ['Verse 1', 'Chorus 1', 'Verse 2', 'Chorus 2'],
  );
});

test('#886: nameRegions keeps time and tone when it numbers', () => {
  const n = nameRegions([sec(0, 'chorus', 0.9), sec(10, 'chorus', 0.9)]);
  assert.deepEqual(n.map((x) => [x.name, x.time, x.tone]), [['Chorus 1', '0:00', 2], ['Chorus 2', '0:10', 2]]);
});

test('#886: phoneSections numbers repeats the same way as the strip', () => {
  const regions = [sec(0, 'verse', 0.9), sec(10, 'chorus', 0.7), sec(20, 'chorus', 0.7), sec(30, 'chorus')];
  assert.deepEqual(phoneSections(regions, 100).map((s) => s.name), ['Verse', 'Chorus 1', 'Chorus 2', 'Section 4']);
  assert.deepEqual(phoneSections(regions, 100).map((s) => s.name), nameRegions(regions).map((n) => n.name));
});

test('#886: R10 split chunks of one chorus read "Chorus 1" and "Chorus 2" end to end', () => {
  // One long chorus sampled across 0-60 s at 120 bpm is split (R10) into two chunks, both scored.
  const rows = [0, 10, 20, 30, 40, 50].map((s) => ({ section_label: 'chorus', start_sec: s, end_sec: s + 8, bpm: 120, section_confidence: 0.9 }));
  const out = deriveSections(rows, { durationSec: 60 });
  assert.ok(out.length >= 2, `split into ${out.length}`);
  const names = nameRegions(sanitizeRegions(out, 60)).map((n) => n.name);
  assert.deepEqual(names, out.map((_, i) => `Chorus ${i + 1}`));
});

test('#886: phoneSections numbers only the sections it keeps (a dropped overlap is not counted and shifts no name)', () => {
  const regions = [
    { startSec: 0, endSec: 20, label: 'verse', confidence: 0.9 },
    { startSec: 20, endSec: 40, label: 'chorus', confidence: 0.9 },
    { startSec: 30, endSec: 35, label: 'chorus', confidence: 0.9 }, // overlaps the chorus: dropped
    { startSec: 40, endSec: 60, label: 'bridge', confidence: 0.9 },
    { startSec: 200, endSec: 220, label: 'verse', confidence: 0.9 }, // starts after the end: dropped
  ];
  assert.deepEqual(phoneSections(regions, 100).map((s) => s.name), ['Verse', 'Chorus', 'Bridge']);
});

test('sectionTone: one colour per kind of section; a name that says no kind goes by position', () => {
  assert.deepEqual(['Verse', 'Verse 2', 'verse 3?', 'Chorus 1', 'CHORUS'].map((n) => sectionTone(n, 0)), [1, 1, 1, 2, 2]);
  for (const n of ['Intro', 'Bridge', 'Outro', 'Solo 2', 'Breakdown', 'Instrumental']) assert.equal(sectionTone(n, 1), 0, n);
  assert.deepEqual(['Section 1', 'Section 2', 'Loud bit', 'Versed', 'My verse'].map((n, i) => sectionTone(n, i)), [0, 1, 2, 0, 1]);
});
