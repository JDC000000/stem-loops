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
  maj9: [[0, 4, 11, 2], [7]], min9: [[0, 3, 10, 2], [7]], 9: [[0, 4, 10, 2], [7]], 11: [[0, 10, 5], [4, 7, 2]], 13: [[0, 4, 10, 9], [7, 2]],
  add9: [[0, 4, 2], [7]], add11: [[0, 4, 5], [7]], add6: [[0, 4, 9], [7]],
};
const NO_SHAPE = ['1', 'min11', 'min13', 'maj13'];
// Ukulele chords with no good shape in the first 7 frets: the sheet says so.
const NONE_YET = ['ukulele F#:13', 'ukulele G#:13', 'ukulele C#:maj9', 'ukulele D#:maj9', 'ukulele E:maj9', 'ukulele F#:maj9', 'ukulele D#:min9', 'ukulele G#:min9', 'ukulele C#:add11'];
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
        assert.ok(Math.max(0, ...pressed) <= (instrument === 'guitar' ? 12 : 7), `${tag}: too high up the neck`);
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
  const all = (instrument, rows) => {
    for (const row of rows.trim().split('\n')) {
      const [kind, ...cells] = row.trim().split(/\s+/);
      for (const cell of cells) {
        const [root, want] = cell.split('=');
        is(kind === 'maj' ? root : `${root}:${kind}`, instrument, want);
      }
    }
  };
  all('guitar', `
    maj C=x32010 D=xx0232 E=022100 F=133211 G=320003 A=x02220 Bb=x13331 B=x24442
    min C=x35543 D=xx0231 E=022000 F=133111 F#=244222 G=355333 A=x02210 B=x24432
    7 C=x32310 D=xx0212 E=020100 F=131211 G=320001 A=x02020 B=x21202
    maj7 C=x32000 D=xx0222 E=021100 F=xx3210 G=320002 A=x02120
    min7 D=xx0211 E=022030 A=x02010 B=x24232
    maj6 C=x32210 E=022120 G=320000 A=x02222
    min6 D=xx0201 E=022020 G=3x233x A=x02212 B=x20102
    dim7 C=x3424x D=xx0101 Ab=4x343x A=x01212 Bb=x1202x B=x2313x
    aug C=x32110 D=xx0332 E=032110 F=xx3221 G=321003 A=x03221
    sus2 C=x30013 D=xx0230 E=024400 F=xx3011 A=x02200
    sus4 C=x33011 D=xx0233 E=022200 G=3x0013 A=x02230
    add9 C=x32030 D=x54230 E=024100 F=xx3213 G=320203 A=x02420
    9 C=x32333 E=020102 G=3x0201 A=x02423
    maj9 C=x3243x E=021102 G=3x0202 A=x02424
    11 C=x33333 G=333433 A=x00000`);
  all('ukulele', `
    maj C=0003 D=2220 Eb=0331 E=1402 F=2010 G=0232 A=2100 Bb=3211 B=4322
    min C=0333 C#=1104 D=2210 E=0432 F=1013 F#=2120 G=0231 A=2000 Bb=3111 B=4222
    7 C=0001 D=2223 E=1202 F=2310 G=0212 A=0100 B=2322
    maj7 C=0002 D=2224 E=1302 F=2413 G=0222 A=1100
    min7 C=3333 C#=1102 D=2213 E=0202 G=0211 A=0000 B=2222
    dim C#=0104 D#=2320 E=0401 F=4542 F#=2020 G=0131 Bb=3101 B=4212
    aug C=1003 Eb=0332 F=2110 G=0332 B=0332
    sus4 C=0013 D=0230 F=3011 F#=4122 G=0233 A=2200
    sus2 C=0233 D=2200 F=0013 G=0230 Bb=3011 B=4122
    5 E=4402 F=x013 F#=x124 G=0235 Ab=x346 A=2400
    maj6 C=0000 E=1102 F=2213 F#=3324 G=0202 Bb=0211 B=1322
    min6 C#=1101 D=2212 Eb=3323 E=0102 G=0201 Bb=0111 B=1222
    hdim7 C=3323 C#=0102 G=0111 G#=1222 A#=1101 B=2212
    minmaj7 C#=1103 D=2214 Eb=3325 E=0302 F=1413 F#=2524
    aug7 C=1001 G=0312 Ab=1423
    sus4(b7) E=2202 F=3313 F#=4424 G=0213 Ab=1324
    maj9 C=4203 D=6605 F=0500 G=4630
    min9 C#=4304 D=5505 E=0605 F=0546 F#=1420 G=3530 A=2032
    9 C=3203 C#=4314 D=5425 Eb=0314 E=7647 F=0310 F#=1421 A=2132
    11 C#=4524 D=0223 Eb=1334 E=1200 F=2311
    13 E=1204 F=7556 G=0412 A=0120
    add9 C=0203 C#=1314 D=2425 Eb=0311 E=1422 F=0010 F#=1121 G=0252
    add11 C=0413 D=0225 Eb=1331 A=2204`);
  assert.deepEqual(shapeFor(parseChord('F'), 'guitar').barres, [{ fret: 1, from: 0, to: 5 }]);
  assert.deepEqual(shapeFor(parseChord('A'), 'guitar').barres, []);
  assert.equal(shapeWords(shapeFor(parseChord('E:min7'), 'guitar'), 'guitar'), 'strings from low to high: open, 2, 2, open, 3, open');
  assert.equal(shapeWords(shapeFor(parseChord('E:min7'), 'ukulele'), 'ukulele'), 'strings G, C, E, A: open, 2, open, 2');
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
  assert.equal(names('A#'), 'A♯ D F'); // a double sharp would mix with E♯: the whole chord goes plain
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
