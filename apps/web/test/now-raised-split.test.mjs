// #993 option A: which part of a Now name is set smaller and raised.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { splitRaised, leadSheetSymbol } from '../src/components/ChordPhone.helpers.ts';

test('the root keeps its accidental; the chord type (and any slash bass) is the raised part', () => {
  assert.deepEqual(splitRaised('Gmaj7'), ['G', 'maj7']);
  assert.deepEqual(splitRaised('F♯m7'), ['F♯', 'm7']);
  assert.deepEqual(splitRaised('B♭7'), ['B♭', '7']);
  assert.deepEqual(splitRaised('C♯m7♭5/G♯'), ['C♯', 'm7♭5/G♯']);
  assert.deepEqual(splitRaised('Am'), ['A', 'm']);
});

test('nothing to raise: a bare root, "?" and "N.C." are drawn whole', () => {
  for (const t of ['G', 'F♯', 'B♭', '?', 'N.C.', '', '—']) assert.equal(splitRaised(t), null, t);
});

test('the two parts always rebuild the name the stage reports (Now names the chord)', () => {
  for (const label of ['C:maj7', 'F#:min7', 'Bb:7', 'C#:hdim7/5', 'E:min', 'A:sus4', 'D:maj/3']) {
    const name = leadSheetSymbol({ kind: 'chord', label });
    const sp = splitRaised(name);
    assert.ok(sp, name);
    assert.equal(sp[0] + sp[1], name);
    assert.match(sp[0], /^[A-G][♯♭]?$/, name);
  }
});
