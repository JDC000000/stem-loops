// #991: a Simple run that simplify renames to 'X' (no chord holds half of it)
// must be drawn as unknown ("?"), not as a chord named "X".
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { displayRuns, displayText, observationsToRuns, classifyLabel, classIndexOrNull } from '../src/components/ChordOverlay.helpers.ts';

const mk = (l) => observationsToRuns(l.map(([a, b, label]) => ({ startSec: a, endSec: b, label })));
const grid = { beatSec: 0.5, anchorSec: 0, measured: true };

test('#991: a merged span shown as X is kind unknown, prints "?", has no chord class', () => {
  // G 1 s + A7 0.29 s + C 0.93 s: G would sound 45% of the span, so Simple says "?".
  const raw = mk([[0, 1, 'G'], [1, 1.29, 'A:7'], [1.29, 2.22, 'C']]);
  const out = displayRuns(raw, { simplify: true, grid });
  assert.equal(out.length, 1);
  assert.equal(out[0].label, 'X');
  assert.equal(out[0].kind, 'unknown');
  assert.equal(out[0].chordClass, null);
  assert.equal(displayText(out[0]), '?');
  // and transpose leaves it alone
  assert.equal(displayRuns(raw, { simplify: true, grid, transpose: 2 })[0].label, 'X');
});

test('#991: every Simple run carries the kind and class of its own (final) name', () => {
  const raw = mk([
    [0, 1, 'G'], [1, 1.29, 'A:7'], [1.29, 2.22, 'C'],
    [2.22, 6, 'C:maj7'], [6, 6.3, 'N'], [6.3, 10, 'E:min7'], [10, 14, 'N'],
  ]);
  for (const r of displayRuns(raw, { simplify: true, grid })) {
    assert.equal(r.kind, classifyLabel(r.label), r.label);
    assert.equal(r.chordClass, r.kind === 'chord' ? classIndexOrNull(r.label) : null, r.label);
  }
});

test('#991: a run Simple renames to another chord takes the class of its new name (C:maj7 0.6 s + C 3.4 s -> C)', () => {
  const raw = mk([[0, 0.6, 'C:maj7'], [0.6, 4, 'C:maj'], [4, 8, 'G:maj']]);
  assert.equal(raw[0].chordClass, classIndexOrNull('C:maj7'));
  const out = displayRuns(raw, { simplify: true, grid: null });
  assert.equal(out[0].label, 'C:maj');
  assert.equal(out[0].chordClass, classIndexOrNull('C:maj'));
  assert.notEqual(out[0].chordClass, raw[0].chordClass);
});
