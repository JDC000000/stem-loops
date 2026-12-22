// Proof for lib/play/chord-shapes.ts: the notes of every shape are worked out here from
// the tuning and compared with the chord's own intervals (written again below, not imported).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHORD_KINDS, TUNING, fingerCount, firstFret, parseChord, pianoKeys, shapeFor, shapeWords } from '../src/lib/play/chord-shapes.ts';
import { HARTE_QUALITIES } from '../src/chord/harte.ts';
import { spellChord } from '../src/lib/play/notation.ts';

const NAMES = { sharp: ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], flat: ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] };
// kind: [must sound, may be left out]
const TRUTH = {
  maj: [[0, 4], [7]], min: [[0, 3], [7]], dim: [[0, 3, 6], []], aug: [[0, 4, 8], []], sus2: [[0, 2], [7]], sus4: [[0, 5], [7]],
  5: [[0, 7], []], maj6: [[0, 4, 9], [7]], min6: [[0, 3, 9], [7]], maj7: [[0, 4, 11], [7]], min7: [[0, 3, 10], [7]], 7: [[0, 4, 10], [7]],
  dim7: [[0, 3, 6, 9], []], hdim7: [[0, 3, 6, 10], []], minmaj7: [[0, 3, 11], [7]], aug7: [[0, 4, 8, 10], []], 'sus4(b7)': [[0, 5, 10], [7]],
  maj9: [[0, 4, 11, 2], [7]], min9: [[0, 3, 10, 2], [7]], 9: [[0, 4, 10, 2], [7]], 11: [[0, 4, 10, 5], [7, 2]], 13: [[0, 4, 10, 9], [7, 2]],
  add9: [[0, 4, 2], [7]], add11: [[0, 4, 5], [7]], add6: [[0, 4, 9], [7]],
};
const NO_SHAPE = ['1', 'min11', 'min13', 'maj13'];
// Two ukulele chords have no holdable shape below the 12th fret here: the sheet says so.
const NONE_YET = ['ukulele G#:min9', 'ukulele F#:maj9'];
const pcs = (frets, tuning) => frets.flatMap((f, i) => (f === null ? [] : [(tuning[i] + f) % 12]));
const str = (s) => s.frets.map((f) => f ?? 'x').join('');

test('the kinds here are the kinds the app can show', () => {
  for (const q of HARTE_QUALITIES) assert.ok(parseChord(`C:${q}`), q);
  for (const k of [...CHORD_KINDS, ...HARTE_QUALITIES]) {
    assert.notEqual(spellChord(`C:${k}`).text, `C:${k}`, `${k} has no name on screen`);
    assert.ok(TRUTH[k] || NO_SHAPE.includes(k), `${k} has no proof row`);
  }
});

for (const instrument of ['guitar', 'ukulele'])
  test(`${instrument}: every shape, for every root and kind, is the chord and can be held`, () => {
    let n = 0;
    for (const [kind, [must, may]] of Object.entries(TRUTH))
      for (let pc = 0; pc < 12; pc++) {
        const chord = parseChord(`${NAMES.sharp[pc]}:${kind}`);
        const shape = shapeFor(chord, instrument);
        const tag = `${NAMES.sharp[pc]}:${kind} ${shape && str(shape)}`;
        if (NONE_YET.includes(`${instrument} ${NAMES.sharp[pc]}:${kind}`)) {
          assert.equal(shape, null, tag);
          continue;
        }
        assert.ok(shape, `${tag}: no shape`);
        const got = pcs(shape.frets, TUNING[instrument]).map((x) => (x - pc + 12) % 12);
        for (const x of got) assert.ok([...must, ...may].includes(x), `${tag}: +${x} is not in the chord`);
        for (const x of must) assert.ok(got.includes(x), `${tag}: +${x} is missing`);
        if (instrument === 'guitar') assert.equal(got[0], 0, `${tag}: lowest string is not the root`);
        assert.ok(fingerCount(shape) <= 4, `${tag}: ${fingerCount(shape)} fingers`);
        const pressed = shape.frets.filter((f) => f > 0);
        if (pressed.length) assert.ok(Math.max(...pressed) - Math.min(...pressed) <= 3, `${tag}: more than 4 frets`);
        assert.ok(Math.max(0, ...pressed) <= 12, `${tag}: too high up the neck`);
        for (const b of shape.barres) {
          assert.ok(b.to > b.from && shape.frets[b.from] === b.fret && shape.frets[b.to] === b.fret, `${tag}: barre ends`);
          for (let i = b.from; i <= b.to; i++) assert.ok(shape.frets[i] !== null && shape.frets[i] >= b.fret, `${tag}: a barre over an open or unplayed string`);
        }
        const low = firstFret(shape.frets, 5);
        for (const f of pressed) assert.ok(f >= low && f < low + 5, `${tag}: outside the diagram`);
        n += 1;
      }
    assert.equal(n, 25 * 12 - (instrument === 'ukulele' ? NONE_YET.length : 0));
  });

test('the shapes players expect', () => {
  const is = (label, instrument, want) => assert.equal(str(shapeFor(parseChord(label), instrument)), want, `${label} ${instrument}`);
  for (const [l, w] of [['E:min7', '022030'], ['A:maj', 'x02220'], ['B:7', 'x21202'], ['G', '320003'], ['C', 'x32010'], ['D', 'xx0232'], ['A:min', 'x02210'], ['F', '133211'], ['B:min', 'x24432'], ['Bb', 'x13331'], ['F#:min', '244222'], ['E', '022100']]) is(l, 'guitar', w);
  for (const [l, w] of [['E:min7', '0202'], ['A', '2100'], ['B:7', '2322'], ['G', '0232'], ['C', '0003'], ['F', '2010'], ['A:min', '2000'], ['D', '2220']]) is(l, 'ukulele', w);
  assert.deepEqual(shapeFor(parseChord('F'), 'guitar').barres, [{ fret: 1, from: 0, to: 5 }]);
  assert.deepEqual(shapeFor(parseChord('A'), 'guitar').barres, []);
  assert.equal(shapeWords(shapeFor(parseChord('E:min7'), 'guitar'), 'guitar'), 'strings from low to high: open, 2, 2, open, 3, open');
});

test('no shape, no chord, unreadable: never a guess', () => {
  for (const k of NO_SHAPE) for (const i of ['guitar', 'ukulele']) assert.equal(shapeFor(parseChord(`C:${k}`), i), null, k);
  for (const l of ['N', 'X', '', 'Bogus', 'C:wat', 'C:min(9)', 'C/99', 'C:toString', undefined]) assert.equal(parseChord(l), null, String(l));
});

test('notes are spelled like the name shown', () => {
  const names = (l) => parseChord(l).notes.map((x) => x.name).join(' ');
  assert.equal(names('B:7'), 'B D♯ F♯ A');
  assert.equal(names('Bb'), 'B♭ D F');
  assert.equal(names('Eb:min7'), 'E♭ G♭ B♭ D♭');
  assert.equal(names('F#:maj7'), 'F♯ A♯ C♯ E♯');
  assert.equal(names('C:dim7'), 'C E♭ G♭ A'); // B double flat gets its plain name
  assert.equal(parseChord('C/3').bass.name, 'E');
  assert.equal(parseChord('C:min/b3').bass.name, 'E♭');
  assert.equal(parseChord('C/1').bass, null);
});

test('piano: the chord\'s notes and no others, on two octaves, with the root or slash bass lowest', () => {
  for (const [kind, [must, may]] of Object.entries(TRUTH))
    for (const side of ['sharp', 'flat'])
      for (let pc = 0; pc < 12; pc++)
        for (const bass of ['', '/3', '/5', '/b7', '/2']) {
          const chord = parseChord(`${NAMES[side][pc]}:${kind}${bass}`);
          const keys = pianoKeys(chord);
          const tag = `${NAMES[side][pc]}:${kind}${bass}`;
          const want = new Set([...must, ...may].map((x) => (x + pc) % 12));
          if (chord.bass) want.add(chord.bass.pc);
          assert.deepEqual([...new Set(keys.map((k) => k.key % 12))].sort(), [...want].sort(), tag);
          assert.ok(keys.every((k) => k.key >= 0 && k.key < 24 && k.key % 12 === k.pc), tag);
          assert.equal(keys[0].pc, (chord.bass ?? chord.root).pc, tag);
        }
});
