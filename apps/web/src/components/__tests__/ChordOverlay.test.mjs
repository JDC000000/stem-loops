// Unit tests for ChordOverlay via its pure helpers.
//
// The component itself is a `.tsx` file and Node's --experimental-strip-types
// loader does not accept `.tsx`. Full render + interaction tests move to the
// Playwright e2e in apps/web/e2e/chord-overlay-safari.spec.ts once that
// harness is wired up. See the PR description for the plan.
//
// What we assert here:
//   - `buildChordEdit` produces the payload the Y1.7 edit-collector expects.
//   - `popoverAlternatives` returns the 10 nearest Harte alternatives.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChordEdit,
  completedJobMessage,
  unavailableMessage,
  classifyLabel,
  displayText,
  spokenText,
  alternativeText,
  alternativeSpoken,
  observationsToRuns,
  popoverAlternatives,
  chordAlternatives,
  buildChordLabelEdit,
} from '../ChordOverlay.helpers.ts';
import { chordLabel } from '../../chord/alphabet.ts';

test('buildChordEdit: carries startFrame, endFrame, original + new class, and timestamp', () => {
  // ChordRun shape (post-PR-Y1.sec-T1): chordClass + label, startSec/endSec
  // are present but not consumed by buildChordEdit.
  const run = {
    chordClass: 3,
    startFrame: 10,
    endFrame: 20,
    startSec: 0.93,
    endSec: 1.86,
    label: 'C:min7',
  };
  const edit = buildChordEdit(run, 7, () => 1700000000000);
  assert.deepEqual(edit, {
    startFrame: 10,
    endFrame: 20,
    originalCls: 3,
    newCls: 7,
    timestampMs: 1700000000000,
  });
});

test('buildChordEdit: uses Date.now() when no clock is injected', () => {
  const before = Date.now();
  const edit = buildChordEdit(
    {
      chordClass: 1,
      startFrame: 0,
      endFrame: 1,
      startSec: 0,
      endSec: 0.093,
      label: 'C:min',
    },
    2,
  );
  const after = Date.now();
  assert.ok(edit.timestampMs >= before && edit.timestampMs <= after);
});

test('popoverAlternatives: returns exactly 10 distinct non-self alternatives', () => {
  const alts = popoverAlternatives(12, 10);
  assert.equal(alts.length, 10);
  assert.equal(new Set(alts).size, 10);
  assert.ok(!alts.includes(12));
});

test('popoverAlternatives: k=3 yields 3 options', () => {
  const alts = popoverAlternatives(0, 3);
  assert.equal(alts.length, 3);
});

// ---------------- full-vocabulary rendering ----------------

const obs = (label, startSec, endSec) => ({ startSec, endSec, label, confidence: 1 });
const MIXED = [
  obs('C:maj', 0, 2),
  obs('G:7/5', 2, 4),
  obs('A:min/b3', 4, 6),
  obs('F:maj9', 6, 8),
  obs('N', 8, 10),
  obs('X', 10, 12),
  obs('C', 12, 14),
];

test('observationsToRuns: every observation yields a run, none dropped', () => {
  const runs = observationsToRuns(MIXED);
  assert.equal(runs.length, MIXED.length);
  assert.deepEqual(runs.map((r) => r.label), MIXED.map((o) => o.label));
});

test('observationsToRuns: out-of-vocabulary labels keep the string, chordClass is null (never -1)', () => {
  const runs = observationsToRuns(MIXED);
  for (const r of runs.filter((r) => ['G:7/5', 'A:min/b3', 'F:maj9', 'N', 'X', 'C'].includes(r.label))) {
    assert.equal(r.chordClass, null, r.label);
  }
  assert.equal(runs[0].chordClass, 0); // C:maj is in the flat vocabulary
});

test('timing: a mid-sequence N or X does not shift later chords', () => {
  const runs = observationsToRuns(MIXED);
  // Bare C follows N (8-10) and X (10-12): it must start at its true 12s, and N and X keep their
  // real durations.
  assert.deepEqual(runs.map((r) => [r.startSec, r.endSec]), [[0, 2], [2, 4], [4, 6], [6, 8], [8, 10], [10, 12], [12, 14]]);
});

test('timing: a gap between observations is preserved, not packed', () => {
  const runs = observationsToRuns([obs('C:maj', 0, 1), obs('G:maj', 5, 6)]);
  assert.deepEqual(runs.map((r) => [r.startSec, r.endSec]), [[0, 1], [5, 6]]);
});

test('N and X are distinguishable from each other and from real chords', () => {
  const runs = observationsToRuns(MIXED);
  assert.equal(runs[4].kind, 'none');
  assert.equal(runs[5].kind, 'unknown');
  assert.equal(runs[0].kind, 'chord');
  const texts = new Set(runs.map(displayText));
  assert.equal(displayText(runs[4]), 'N.C.');
  assert.equal(displayText(runs[5]), '?');
  // Painted in guitarist notation (lib/play/notation.ts), not Harte.
  assert.ok(texts.has('G7/D'));
  assert.ok(!texts.has('G:7/5'));
  assert.equal(spokenText(runs[4]), 'No chord');
  assert.equal(spokenText(runs[5]), 'Unknown chord');
  assert.notEqual(spokenText(runs[0]), spokenText(runs[4]));
  assert.equal(classifyLabel(''), 'unknown');
});

test('the chart paints guitarist notation and speaks it in words; the data stays Harte', () => {
  // One formatter for the chart, the chord editor and the phone (design v1.4
  // P1.5). The painted text uses the glyphs; the accessible name uses words.
  const chord = (label) => ({ kind: classifyLabel(label), label });
  const cases = [
    ['C:maj', 'C', 'C'],
    ['A:min7', 'Am7', 'A minor 7'],
    ['F#:min7', 'F\u266fm7', 'F sharp minor 7'],
    ['Bb:maj', 'B\u266d', 'B flat'],
    ['G:7/5', 'G7/D', 'G 7 over D'],
    ['C#:hdim7/5', 'C\u266fm7\u266d5/G\u266f', 'C sharp minor 7 flat 5 over G sharp'],
    ['C:maj7', 'Cmaj7', 'C major 7'],
    ['C:add9', 'Cadd9', 'C add 9'],
    ['C:maj/b7', 'C/B\u266d', 'C over B flat'],
    // Not spellable exactly: shown as its Harte label, never a guess.
    ['A:min(9)', 'A:min(9)', 'A:min(9)'],
  ];
  for (const [harte, text, spoken] of cases) {
    assert.equal(displayText(chord(harte)), text, `${harte} painted`);
    assert.equal(spokenText(chord(harte)), spoken, `${harte} spoken`);
    // The editor's alternatives use the same formatter.
    assert.equal(alternativeText({ label: harte, reason: 'quality' }), text, `${harte} alternative`);
    assert.equal(alternativeSpoken({ label: harte, reason: 'quality' }), spoken, `${harte} alternative spoken`);
  }
  // No accessible name carries a glyph or a Harte colon for a spellable chord.
  for (const [harte] of cases.slice(0, -1)) assert.doesNotMatch(spokenText(chord(harte)), /[\u266d\u266f#:]/);
  assert.equal(alternativeText({ label: 'N', reason: 'none' }), 'N.C.');
  assert.equal(alternativeText({ label: 'X', reason: 'unknown' }), '?');
  assert.equal(alternativeSpoken({ label: 'N', reason: 'none' }), 'No chord');
  assert.equal(alternativeSpoken({ label: 'X', reason: 'unknown' }), 'Unknown chord');
  // Every alternative the editor offers is painted through the formatter, and
  // its label (what an edit sends) is still Harte.
  for (const alt of chordAlternatives('C#:min7', { prevLabel: 'A:maj', nextLabel: 'E:maj' })) {
    if (alt.reason === 'none' || alt.reason === 'unknown') continue;
    assert.match(alt.label, /^[A-G](#|b)?(:|\/|$)/, `alternative ${alt.label} is not Harte data`);
    assert.equal(alternativeText(alt), displayText(chord(alt.label)));
    assert.doesNotMatch(alternativeText(alt), /^[A-G](#|b)?:(maj|min|7)$/, `alternative ${alt.label} painted as Harte`);
  }
});

test('picker: no RangeError from labelAt for any run, including out-of-vocabulary', () => {
  const runs = observationsToRuns(MIXED);
  for (const r of runs) {
    let alts;
    assert.doesNotThrow(() => {
      alts = popoverAlternatives(r.chordClass, 10);
      for (const c of alts) chordLabel(c);
    }, r.label);
    if (r.chordClass === null) assert.deepEqual(alts, []);
  }
  assert.deepEqual(popoverAlternatives(-1), []);
  assert.deepEqual(popoverAlternatives(null), []);
  assert.deepEqual(popoverAlternatives(undefined), []);
});

test('buildChordEdit: tolerates a run with no class index', () => {
  const edit = buildChordEdit({ startFrame: 1, endFrame: 2, chordClass: null }, 5, () => 1);
  assert.equal(edit.originalCls, null);
});

// ---- completed-job tri-state rendering (what the user sees) -----------------
test('completedJobMessage: loading says so', () => {
  assert.equal(completedJobMessage({ status: 'loading' }), 'Loading chords\u2026');
});

test('completedJobMessage: with chords there is nothing to say, the sheet shows', () => {
  assert.equal(completedJobMessage({ status: 'ready', observations: [{ startSec: 0, endSec: 2, label: 'C:maj', confidence: 1 }] }), null);
});

test('completedJobMessage: ready with zero chords says so instead of an empty box', () => {
  assert.match(completedJobMessage({ status: 'ready', observations: [] }), /No chords were detected/);
});

test('completedJobMessage: too long tells the user the 5 minute limit', () => {
  assert.match(completedJobMessage({ status: 'unavailable', reason: 'too_long' }), /up to 5 minutes/);
});

test('completedJobMessage: provider_failed says detection did not return, never that it is loading', () => {
  const m = completedJobMessage({ status: 'unavailable', reason: 'provider_failed' });
  assert.match(m, /didn\u2019t return a result/);
  assert.doesNotMatch(m, /Loading/);
});

// W4 overnight browser journey j3 (2026-11-12): with KLANGIO_MONTHLY_CAP reached, the
// worker (602d0ce) writes a `provider_failed` tombstone without sending any request, and
// the player said "Chord detection failed for this track." Klangio 5xx / FAILED / junk
// bodies land on the same reason (W3 E01-E05). None of those is about the song, and
// blaming the track invites a re-upload that spends another credit for the same result.
test('provider_failed copy does not pin the failure on the track, and does not invite a re-upload', () => {
  const m = unavailableMessage('provider_failed');
  assert.doesNotMatch(m, /failed for this track/i);
  assert.match(m, /rather than your song/);
  assert.match(m, /uploading it again won\u2019t help/);
  assert.match(m, /stems and loops are unaffected/);
});

test('not_attempted copy (QW-9): says stems and loops are fine, names no cause, promises no date', () => {
  const m = unavailableMessage('not_attempted');
  assert.equal(m, 'Chord detection wasn\u2019t run for this song. Your stems and loops are unaffected, and chords may be added later.');
  assert.doesNotMatch(m, /\b(?:paused|quota|provider|Klangio|error|failed)\b/i);
  assert.doesNotMatch(m, /\b(?:today|tomorrow|soon|hours?|days?|minutes?|by \w+day)\b/i);
});

test('unavailableMessage: every reason has distinct non-empty copy; unknown does not guess a cause', () => {
  const reasons = ['too_long', 'too_short', 'provider_failed', 'not_attempted', 'load_failed', 'unknown'];
  const msgs = reasons.map(unavailableMessage);
  assert.equal(new Set(msgs).size, reasons.length);
  for (const m of msgs) assert.ok(m.length > 10);
  assert.doesNotMatch(unavailableMessage('unknown'), /too long/i);
});

// ---------------- FIX 1: alternatives for the full vocabulary ----------------
const labelsOf = (a) => a.map((x) => x.label);

test('chordAlternatives: non-empty for a slash chord, an extended chord and a bare triad', () => {
  for (const l of ['G:7/5', 'A:min/b3', 'F:maj9', 'E:dim', 'C:sus4', 'C', 'C:maj', 'D:min6']) {
    const alts = chordAlternatives(l);
    assert.ok(alts.length >= 8, `${l}: ${alts.length}`);
    assert.ok(alts.length <= 12, l);
    assert.equal(new Set(labelsOf(alts)).size, alts.length, `${l} has duplicates`);
    assert.ok(!labelsOf(alts).includes(l), `${l} offered itself`);
  }
});

test('chordAlternatives: slash chord offers root position first-class, and vice versa', () => {
  assert.ok(labelsOf(chordAlternatives('G:7/5')).includes('G:7'));
  assert.ok(labelsOf(chordAlternatives('A:min/b3')).includes('A:min'));
  const root = labelsOf(chordAlternatives('C:maj'));
  assert.ok(root.includes('C:maj/3') && root.includes('C:maj/5'));
});

test('chordAlternatives: neighbours lead; "C" and "C:maj" count as the same chord', () => {
  const alts = chordAlternatives('G:7', { prevLabel: 'C:maj', nextLabel: 'C' });
  assert.deepEqual(labelsOf(alts).slice(0, 1), ['C:maj']); // next 'C' deduped against prev
  assert.equal(labelsOf(alts).filter((l) => l === 'C' || l === 'C:maj').length, 1);
  // A neighbour equal to the current chord is not offered.
  assert.ok(!labelsOf(chordAlternatives('G:7', { prevLabel: 'G:7' })).slice(0, 1).includes('G:7'));
});

test('chordAlternatives: N and X are offered, N->X and X->N, never themselves', () => {
  const c = labelsOf(chordAlternatives('C:maj'));
  assert.ok(c.includes('N') && c.includes('X'));
  const n = labelsOf(chordAlternatives('N', { prevLabel: 'C:maj', nextLabel: 'G:7' }));
  assert.ok(!n.includes('N') && n.includes('X') && n.includes('C:maj') && n.includes('G:7'));
  const x = labelsOf(chordAlternatives('X'));
  assert.ok(x.includes('N') && !x.includes('X'));
});

test('chordAlternatives: never throws, never empty, on hostile input', () => {
  for (const l of ['', 'X', 'N', 'Z:foo', 'C:weird/99', 'H', ' ', 'C#:maj/b9', null, undefined, 42]) {
    let a;
    assert.doesNotThrow(() => { a = chordAlternatives(l, { prevLabel: undefined, nextLabel: 'garbage' }, 10); }, String(l));
    assert.ok(a.length >= 1, String(l));
  }
  assert.doesNotThrow(() => chordAlternatives('C:maj', {}, -3));
  assert.doesNotThrow(() => chordAlternatives('C:maj', {}, NaN));
});

test('chordAlternatives: every offered label is Harte-valid for the collector; cls is null or a real index', () => {
  const HARTE = /^(N|X|[A-G](#|b)?(:[a-z0-9]+)?(\/[b#]*(1[0-3]|[1-9]))?)$/;
  for (const r of observationsToRuns(MIXED)) {
    for (const a of chordAlternatives(r.label)) {
      assert.match(a.label, HARTE);
      assert.ok(a.cls === null || (Number.isInteger(a.cls) && a.cls >= 0 && a.cls < 60), a.label);
      assert.doesNotThrow(() => chordLabel(a.cls ?? 0));
    }
  }
});

test('chordAlternatives: cls matches the flat-60 index for legacy labels (D:min = 5)', () => {
  const a = chordAlternatives('C:maj').find((x) => x.label === 'C:min');
  assert.equal(a.cls, 1);
  assert.equal(chordAlternatives('G:7/5').find((x) => x.label === 'G:7').cls, 7 * 5 + 2);
});

test('buildChordEdit persisted shape is unchanged; label edit is a separate additive payload', () => {
  const run = { chordClass: null, startFrame: 3, endFrame: 9, startSec: 0.3, endSec: 0.9, label: 'G:7/5' };
  assert.deepEqual(Object.keys(buildChordEdit(run, 7, () => 1)).sort(),
    ['endFrame', 'newCls', 'originalCls', 'startFrame', 'timestampMs']);
  assert.deepEqual(buildChordLabelEdit(run, 'G:7', () => 5), {
    startFrame: 3, endFrame: 9, startSec: 0.3, endSec: 0.9,
    originalLabel: 'G:7/5', newLabel: 'G:7', timestampMs: 5,
  });
});
