// "Easiest capo" (lib/play/easiest-capo.ts): which capo frees a song from barre chords on guitar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHORD_KINDS, parseChord, shapeFor } from '../src/lib/play/chord-shapes.ts';
import { MAX_EASY_CAPO, easiestCapo, isHardShape, moveShapeChord } from '../src/lib/play/easiest-capo.ts';

/** Two seconds each, or [label, seconds]. */
const song = (...chords) => {
  let t = 0;
  return chords.map((c) => {
    const [label, sec] = Array.isArray(c) ? c : [c, 2];
    const run = { startSec: t, endSec: t + sec, label };
    t += sec;
    return run;
  });
};
const names = (a) => a.chords.map((c) => c.text).join(' ');

test('a shape is hard with a barre, up the neck, or with no shape; open shapes and power chords are not', () => {
  for (const l of ['C:maj', 'G:maj', 'D:maj', 'A:maj', 'E:maj', 'E:min', 'A:min', 'D:min', 'B:7', 'G:7', 'C:maj7', 'F:maj7', 'A:min7', 'C:maj/3']) assert.equal(isHardShape(l), false, l);
  for (const l of ['F:maj', 'B:min', 'A#:maj', 'F#:min', 'C:min', 'G#:maj', 'D#:maj', 'C#:min7', 'C:min11']) assert.equal(isHardShape(l), true, l);
  assert.equal(isHardShape('D:add9'), true, 'a stretch to the fifth fret');
  assert.equal(isHardShape('F:5'), false);
  assert.equal(isHardShape('F:1'), false);
  for (const l of ['N', 'X', '', 'Bogus']) assert.equal(isHardShape(l), null, l);
});

test('an open string means no barre, in every shape', () => {
  for (const root of ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'])
    for (const kind of CHORD_KINDS) {
      const shape = shapeFor(parseChord(`${root}:${kind}`), 'guitar');
      if (shape?.barres.length) assert.equal(shape.frets.includes(0), false, `${root}:${kind}`);
    }
});

test('common keys get the capo a guitarist would pick', () => {
  const pick = (...c) => easiestCapo(song(...c));
  assert.equal(pick('A#:maj', 'F:maj', 'G:min', 'D#:maj').capo, 3);
  assert.equal(names(easiestCapo(song('A#:maj', 'F:maj', 'G:min', 'D#:maj'), 'Bb major')), 'G D Em C');
  assert.equal(pick('G#:maj', 'D#:maj', 'F:min', 'C#:maj').capo, 1);
  assert.equal(pick('B:maj', 'F#:maj', 'G#:min', 'E:maj').capo, 4);
  assert.equal(pick('F:min', 'C#:maj', 'G#:maj', 'D#:maj').capo, 1);
});

test('no capo when the song is already open, or when none is worth it', () => {
  assert.deepEqual(easiestCapo(song('G:maj', 'D:maj', 'E:min', 'C:maj')), { capo: 0, chords: [] });
  // One short F in a C song (under a tenth of the time): the capo would cost more than it saves.
  assert.equal(easiestCapo(song(['C:maj', 10], ['G:maj', 10], ['A:min', 10], ['F:maj', 2])).capo, 0);
  // Exactly a tenth is worth it: only F is hard, and capo 5 (G D Em C) frees all of it.
  assert.equal(easiestCapo(song(['C:maj', 6], ['G:maj', 6], ['A:min', 6], ['F:maj', 2])).capo, 5);
  // 1 - 0.9 is a hair under 0.1 in floating point: still a tenth. C minor 11 has no shape anywhere.
  assert.equal(easiestCapo(song(['C:min11', 9], ['F:maj', 1])).capo, 1);
});

test('the time a chord sounds counts, not how often it comes', () => {
  // F#m long and D short: capo 2 (Em, C). With the times swapped the song is mostly open.
  assert.equal(easiestCapo(song(['F#:min', 20], ['D:maj', 1])).capo, 2);
  assert.equal(easiestCapo(song(['F#:min', 1], ['D:maj', 20])).capo, 0);
});

test('of two equally easy capos the lower one; never past fret 5', () => {
  // Bb alone: A at capo 1, G at capo 3.
  assert.equal(easiestCapo(song('A#:maj')).capo, 1);
  // Bb and a moment of Gm: capo 3 frees the Gm too, but two frets for a hundredth of the song is not worth it.
  assert.equal(easiestCapo(song(['A#:maj', 99], ['G:min', 1])).capo, 1);
  assert.equal(easiestCapo(song(['A#:maj', 98], ['G:min', 2])).capo, 1, 'an exact tie in cost: the lower capo');
  assert.equal(easiestCapo(song(['A#:maj', 90], ['G:min', 10])).capo, 3);
  for (let pc = 0; pc < 12; pc++) {
    const root = (n) => ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][(pc + n) % 12];
    const a = easiestCapo(song(`${root(0)}:maj`, `${root(7)}:maj`, `${root(9)}:min`, `${root(5)}:maj`));
    assert.ok(a.capo <= MAX_EASY_CAPO, `${root(0)}: ${a.capo}`);
  }
});

test('the names: at most four, the most played first, no slash bass, spelled for the new key', () => {
  const a = easiestCapo(song(['G#:maj', 5], ['D#:maj/3', 9], ['D#:maj', 1], ['F:min', 7], ['C#:maj', 3], ['A#:min', 2]), 'Ab major');
  assert.equal(a.capo, 1);
  assert.equal(names(a), 'D Em G C');
  assert.equal(a.chords[1].spoken, 'E minor');
  // Eb minor at capo 2 is C sharp minor: sharps, where the song's own key has flats.
  assert.equal(names(easiestCapo(song(['D#:min', 9], ['B:maj', 8], ['F#:maj', 7]), 'Eb minor')), 'C♯m A E');
});

test('nothing to say without a chord it can read; N, X, odd labels and empty spans are left out', () => {
  assert.equal(easiestCapo([]), null);
  assert.equal(easiestCapo(song('N', 'X', 'Bogus')), null);
  assert.equal(easiestCapo([{ startSec: 4, endSec: 4, label: 'F:maj' }, { startSec: NaN, endSec: 9, label: 'F:maj' }]), null);
  assert.equal(easiestCapo(song(['N', 500], 'A#:maj', 'D#:maj')).capo, 1);
});

test('a chord on screen moves with the capo and back', () => {
  const bb = { label: 'Bb:maj', name: 'B♭', spoken: 'B flat' };
  const g = moveShapeChord(bb, 0, -3, 'Bb major');
  assert.deepEqual(g, { label: 'G:maj', name: 'G', spoken: 'G' });
  assert.deepEqual(moveShapeChord(g, -3, 0, 'Bb major'), bb);
  assert.equal(moveShapeChord({ label: 'F:maj/3', name: 'F/A', spoken: 'F over A' }, 0, -5, 'F major').name, 'C/E');
  assert.equal(moveShapeChord({ label: 'F#:min', name: 'F♯m', spoken: '' }, 0, -2, null).name, 'Em');
});
