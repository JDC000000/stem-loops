// Chord shapes: how to hold the chord a cell shows, on guitar (EADGBE), ukulele
// (GCEA) and piano. Pure and dependency-free (node:test loads it directly).
//
// The input is the Harte label ON SCREEN (after capo / transpose), so with a
// capo on, the shape is the one the hand plays, and the notes are spelled like
// the name shown.
//
// Shapes are written here as standard open shapes (one root only) and movable
// shapes (slid up the neck by root). test/play-chord-shapes.test.mjs works out
// the notes of EVERY shape for every root and kind: nothing outside the chord,
// the root and every note that names the chord present (only a perfect fifth may
// be left out, the 9th of an 11 or 13, and the 3rd of an 11, which clashes), guitar's lowest string on the root,
// at most 4 fingers, at most 4 frets. A kind with no shape says so; no guesses.

export type Fretted = 'guitar' | 'ukulele';
export type Instrument = Fretted | 'piano';
/** Low string to high. A number is a fret (0 = open), null is not played. */
export type Frets = readonly (number | null)[];

export interface Barre {
  readonly fret: number;
  /** String indexes, low to high, both included. */
  readonly from: number;
  readonly to: number;
}
export interface Shape {
  readonly frets: Frets;
  readonly barres: readonly Barre[];
}
export interface ChordNote {
  readonly pc: number;
  /** As painted: "F♯". */
  readonly name: string;
}
export interface ParsedChord {
  readonly kind: string;
  readonly root: ChordNote;
  /** Root first, then up. Without the slash bass. */
  readonly notes: readonly ChordNote[];
  /** The slash bass when it is not the root. */
  readonly bass: ChordNote | null;
}

/** A chord as the screen shows it (after capo / transpose). */
export interface ShapeChord {
  /** Harte: "E:min7". */
  readonly label: string;
  /** Painted: "Em7". */
  readonly name: string;
  /** In words: "E minor 7". */
  readonly spoken: string;
}

/** Marks what a tap on a chord lands on, so the page can tell it from a tap elsewhere. */
export const SHAPE_TAP_ATTR = 'data-shape-tap';

/** Open string pitch classes, low to high (the ukulele's G is its first string, not its lowest). */
export const TUNING: Readonly<Record<Fretted, readonly number[]>> = { guitar: [4, 9, 2, 7, 11, 4], ukulele: [7, 0, 4, 9] };

/** [semitones, scale degree] above the root; the degree picks the letter the note is spelled with. */
const KINDS: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  maj: [[0, 1], [4, 3], [7, 5]],
  min: [[0, 1], [3, 3], [7, 5]],
  dim: [[0, 1], [3, 3], [6, 5]],
  aug: [[0, 1], [4, 3], [8, 5]],
  sus2: [[0, 1], [2, 2], [7, 5]],
  sus4: [[0, 1], [5, 4], [7, 5]],
  '5': [[0, 1], [7, 5]],
  '1': [[0, 1]],
  maj6: [[0, 1], [4, 3], [7, 5], [9, 6]],
  min6: [[0, 1], [3, 3], [7, 5], [9, 6]],
  maj7: [[0, 1], [4, 3], [7, 5], [11, 7]],
  min7: [[0, 1], [3, 3], [7, 5], [10, 7]],
  '7': [[0, 1], [4, 3], [7, 5], [10, 7]],
  dim7: [[0, 1], [3, 3], [6, 5], [9, 7]],
  hdim7: [[0, 1], [3, 3], [6, 5], [10, 7]],
  minmaj7: [[0, 1], [3, 3], [7, 5], [11, 7]],
  aug7: [[0, 1], [4, 3], [8, 5], [10, 7]],
  'sus4(b7)': [[0, 1], [5, 4], [7, 5], [10, 7]],
  maj9: [[0, 1], [4, 3], [7, 5], [11, 7], [14, 9]],
  min9: [[0, 1], [3, 3], [7, 5], [10, 7], [14, 9]],
  '9': [[0, 1], [4, 3], [7, 5], [10, 7], [14, 9]],
  '11': [[0, 1], [4, 3], [7, 5], [10, 7], [14, 9], [17, 11]],
  '13': [[0, 1], [4, 3], [7, 5], [10, 7], [14, 9], [21, 13]],
  add9: [[0, 1], [4, 3], [7, 5], [14, 9]],
  add11: [[0, 1], [4, 3], [7, 5], [17, 11]],
  min11: [[0, 1], [3, 3], [7, 5], [10, 7], [14, 9], [17, 11]],
  min13: [[0, 1], [3, 3], [7, 5], [10, 7], [14, 9], [21, 13]],
  maj13: [[0, 1], [4, 3], [7, 5], [11, 7], [14, 9], [21, 13]],
};
// The screen prints add6 as "C6" (notation.ts), so it is the 6 chord here too.
const ALIAS: Readonly<Record<string, string>> = { '': 'maj', add6: 'maj6' };
export const CHORD_KINDS: readonly string[] = Object.keys(KINDS);

const LETTERS = 'CDEFGAB';
const LETTER_PC = [0, 2, 4, 5, 7, 9, 11];
const SHARPS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
const DEGREE_SEMIS = [0, 0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21];
const mod12 = (n: number): number => ((n % 12) + 12) % 12;

/** The note `semis` above the root, on the letter its degree asks for; a double accidental gets its plain name. */
function noteAbove(rootName: string, rootPc: number, semis: number, degree: number): ChordNote {
  const pc = mod12(rootPc + semis);
  const li = (LETTERS.indexOf(rootName[0]) + degree - 1) % 7;
  const acc = mod12(pc - LETTER_PC[li] + 6) - 6;
  if (Math.abs(acc) <= 1) return { pc, name: LETTERS[li] + (acc < 0 ? '♭' : acc > 0 ? '♯' : '') };
  return { pc, name: (acc < 0 ? FLATS : SHARPS)[pc] };
}

/**
 * The chord's notes. Where one needs a double accidental (A♯ major's C double sharp), the
 * others drop E♯, B♯, C♭ and F♭ too, so the whole chord reads in plain names.
 */
function spell(rootName: string, rootPc: number, kind: string): ChordNote[] {
  const notes = KINDS[kind].map(([s, d]) => noteAbove(rootName, rootPc, s, d));
  const plain = KINDS[kind].some(([, d], i) => LETTERS[(LETTERS.indexOf(rootName[0]) + d - 1) % 7] !== notes[i].name[0]);
  return plain ? notes.map((n, i) => (i > 0 && /^([EB]♯|[CF]♭)$/.test(n.name) ? { pc: n.pc, name: SHARPS[n.pc] } : n)) : notes;
}

/** A Harte label as notes, or null for N, X and anything this cannot read exactly. */
export function parseChord(label: string): ParsedChord | null {
  const m = /^\s*([A-G])(#|b)?(?::([^/]*))?(?:\/(.+?))?\s*$/.exec(typeof label === 'string' ? label : '');
  if (!m) return null;
  const q = m[3] ?? '';
  const kind = Object.hasOwn(ALIAS, q) ? ALIAS[q] : q;
  if (!Object.hasOwn(KINDS, kind)) return null;
  const pc = mod12(LETTER_PC[LETTERS.indexOf(m[1])] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0));
  const root = { pc, name: m[1] + (m[2] === '#' ? '♯' : m[2] === 'b' ? '♭' : '') };
  let bass: ChordNote | null = null;
  if (m[4]) {
    const b = /^(b*|#*)(\d+)$/.exec(m[4]);
    const semis = b ? DEGREE_SEMIS[Number(b[2])] : undefined;
    if (!b || semis === undefined || Number(b[2]) < 1) return null;
    bass = noteAbove(m[1], pc, semis + (b[1].startsWith('#') ? 1 : -1) * b[1].length, Number(b[2]));
    if (bass.pc === pc) bass = null;
  }
  return { kind, root, notes: spell(m[1], pc, kind), bass };
}

// "x32010": one character per string, low to high.
type Table = Readonly<Record<string, readonly (readonly [root: number, frets: string])[]>>;
const C = 0, D = 2, E = 4, F = 5, G = 7, A = 9, B = 11;

/** The shape players know for ONE root, preferred over the movable ones. */
const FIXED: Readonly<Record<Fretted, Table>> = {
  guitar: {
    maj: [[C, 'x32010'], [G, '320003']],
    '7': [[C, 'x32310'], [G, '320001'], [B, 'x21202']],
    maj7: [[C, 'x32000'], [E, '021100'], [F, 'xx3210'], [G, '320002']],
    maj6: [[C, 'x32210'], [E, '022120'], [G, '320000']],
    min6: [[C, 'x31213'], [E, '022020'], [G, '3x233x'], [A, 'x02212'], [B, 'x20102']],
    min7: [[E, '022030']],
    dim7: [[8, '4x343x'], [A, 'x01212'], [10, 'x1202x']],
    aug: [[C, 'x32110'], [E, '032110'], [F, 'xx3221'], [G, '321003'], [A, 'x03221']],
    sus2: [[C, 'x30013'], [E, '024400'], [F, 'xx3011'], [G, '3x0233']],
    sus4: [[C, 'x33011'], [G, '3x0013']],
    'sus4(b7)': [[G, '3x0011']],
    maj9: [[E, '021102'], [G, '3x0202'], [A, 'x02424']],
    '9': [[G, '3x0201'], [A, 'x02423']],
    add9: [[C, 'x32030'], [D, 'x54230'], [E, '024100'], [F, 'xx3213'], [G, '320203'], [A, 'x02420']],
    add11: [[C, 'x33010']],
    minmaj7: [[A, 'x02110']],
  },
  ukulele: {
    maj: [[E, '1402'], [3, '0331']],
    min: [[1, '1104'], [E, '0432'], [6, '2120']],
    dim: [[1, '0104'], [3, '2320'], [E, '0401'], [F, '4542'], [6, '2020'], [G, '0131'], [10, '3101']],
    aug: [[3, '0332'], [G, '0332'], [B, '0332']],
    sus2: [[10, '3011'], [B, '4122']],
    sus4: [[F, '3011'], [6, '4122']],
    '5': [[E, '4402'], [F, 'x013'], [6, 'x124'], [G, '0235'], [8, 'x346'], [A, '2400']],
    maj6: [[E, '1102'], [F, '2213'], [6, '3324'], [10, '0211'], [B, '1322']],
    min6: [[1, '1101'], [D, '2212'], [3, '3323'], [E, '0102'], [10, '0111'], [B, '1222']],
    min7: [[1, '1102']],
    '7': [[F, '2310']],
    hdim7: [[C, '3323'], [1, '0102'], [G, '0111'], [8, '1222'], [10, '1101'], [B, '2212']],
    minmaj7: [[1, '1103'], [D, '2214'], [3, '3325'], [E, '0302'], [F, '1413'], [6, '2524']],
    aug7: [[G, '0312'], [8, '1423']],
    'sus4(b7)': [[E, '2202'], [F, '3313'], [6, '4424'], [G, '0213'], [8, '1324']],
    maj9: [[C, '4203'], [D, '6605'], [F, '0500'], [G, '4630'], [8, '1031']],
    min9: [[1, '4304'], [D, '5505'], [E, '0605'], [F, '0546'], [6, '1420'], [G, '3530']],
    '9': [[C, '3203'], [1, '4314'], [D, '5425'], [3, '0314'], [E, '7647'], [F, '0310'], [6, '1421'], [G, '0552'], [8, '1021']],
    '11': [[1, '4524'], [D, '0223'], [3, '1334'], [E, '1200'], [F, '2311']],
    '13': [[E, '1204'], [F, '7556'], [G, '0412']],
    add9: [[C, '0203'], [1, '1314'], [D, '2425'], [3, '0311'], [E, '1422'], [F, '0010'], [6, '1121'], [G, '0252'], [8, '1041']],
    add11: [[C, '0413'], [D, '0225'], [3, '1331'], [A, '2204']],
  },
};

/** Shapes that slide up the neck: the same fingers N frets higher are the chord N semitones up. */
const MOVABLE: Readonly<Record<Fretted, Table>> = {
  guitar: {
    maj: [[E, '022100'], [A, 'x02220'], [D, 'xx0232']],
    min: [[E, '022000'], [A, 'x02210'], [D, 'xx0231']],
    dim: [[A, 'x0121x'], [D, 'xx0131']],
    aug: [[A, 'x0322x'], [E, '0x211x'], [D, 'xx0332']],
    sus2: [[A, 'x02200'], [D, 'xx0230']],
    sus4: [[E, '022200'], [A, 'x02230'], [D, 'xx0233']],
    '5': [[E, '022xxx'], [A, 'x022xx'], [D, 'xx023x']],
    maj6: [[E, '0x212x'], [A, 'x02222'], [D, 'xx0202']],
    min6: [[E, '0x202x'], [A, 'x0x212'], [D, 'xx0201']],
    maj7: [[E, '0x110x'], [A, 'x02120'], [D, 'xx0222']],
    min7: [[E, '020000'], [A, 'x02010'], [D, 'xx0211']],
    '7': [[E, '020100'], [A, 'x02020'], [D, 'xx0212']],
    dim7: [[B, 'x2313x'], [D, 'xx0101']],
    hdim7: [[A, 'x0101x'], [D, 'xx0111']],
    minmaj7: [[E, '021000'], [A, 'x02110'], [D, 'xx0221']],
    aug7: [[E, '0x011x'], [A, 'x0x021'], [D, 'xx0312']],
    'sus4(b7)': [[E, '020200'], [A, 'x02030'], [D, 'xx0213']],
    maj9: [[E, '0x11x2'], [B, 'x2132x']],
    min9: [[E, '020002'], [B, 'x20222']],
    '9': [[E, '020102'], [B, 'x21222']],
    '11': [[E, '000100'], [A, 'x00000']],
    '13': [[E, '0x012x'], [B, 'x21224']],
    add9: [[E, '0x21x2'], [C, 'x3203x']],
    add11: [[E, '002100'], [D, 'xx0032']],
  },
  ukulele: {
    maj: [[C, '0003'], [A, '2100'], [G, '0232'], [F, '2010'], [D, '2220']],
    min: [[A, '2000'], [D, '2210'], [E, '0432'], [G, '0231'], [C, '0333'], [F, '1013']],
    dim: [[8, '1242'], [B, '4212']],
    aug: [[C, '1003'], [E, '1003'], [8, '1003'], [F, '2110'], [A, '2110'], [1, '2110']],
    sus2: [[C, '0233'], [D, '2200'], [G, '0230'], [F, '0013'], [A, '2452']],
    sus4: [[A, '2200'], [C, '0013'], [D, '0230'], [G, '0233']],
    '5': [[C, '0033'], [A, '245x']],
    maj6: [[C, '0000'], [A, '2424'], [G, '0202']],
    min6: [[C, '2333'], [G, '0201'], [F, '1213']],
    maj7: [[C, '0002'], [A, '1100'], [G, '0222'], [E, '1302'], [F, '2413']],
    min7: [[A, '0000'], [E, '0202'], [D, '2213'], [G, '0211'], [F, '1313']],
    '7': [[A, '0100'], [C, '0001'], [E, '1202'], [G, '0212'], [F, '2310'], [D, '2223']],
    dim7: [[1, '0101'], [E, '0101'], [G, '0101'], [10, '0101']],
    hdim7: [[A, '2333'], [D, '1213'], [E, '0201']],
    minmaj7: [[A, '1000'], [G, '0221'], [C, '4333']],
    aug7: [[C, '1001'], [A, '0110'], [E, '1203']],
    'sus4(b7)': [[A, '0200'], [C, '0011']],
    maj9: [[A, '2142']],
    min9: [[A, '2032']],
    '9': [[A, '2132']],
    '11': [[G, '0012'], [6, '3422']],
    '13': [[A, '0120'], [C, '3000']],
    add9: [[A, '2102']],
    add11: [[G, '0032'], [F, '3010'], [6, '3122'], [E, '1400']],
  },
};

/** Higher than this a small ukulele has little room to hold a chord: no shape, rather than a bad one. */
const MAX_FRET: Readonly<Record<Fretted, number>> = { guitar: 12, ukulele: 7 };
const read = (s: string, up = 0): Frets => Array.from(s, (c) => (c === 'x' ? null : Number(c) + up));
const top = (f: Frets): number => Math.max(...f.map((x) => x ?? 0));

/** How many fingers: every pressed string, each barre counting once. */
export function fingerCount(s: Shape): number {
  const pressed = s.frets.filter((f) => f !== null && f > 0).length;
  return s.barres.reduce((n, b) => n - s.frets.slice(b.from, b.to + 1).filter((f) => f === b.fret).length + 1, pressed);
}

/** One finger over several strings: the lowest fret when no string is open, then wherever fingers run out. */
function withBarres(frets: Frets): Shape {
  const used = Array.from(new Set(frets.filter((f): f is number => f !== null && f > 0))).sort((a, b) => a - b);
  let shape: Shape = { frets, barres: [] };
  used.forEach((fret, n) => {
    if (!(fingerCount(shape) > 4 || (n === 0 && !frets.includes(0)))) return;
    let best: Barre | null = null;
    for (let from = 0; from < frets.length; from++) {
      if (frets[from] !== fret) continue;
      let to = from;
      for (let i = from + 1; i < frets.length && (frets[i] ?? -1) >= fret; i++) if (frets[i] === fret) to = i;
      if (to > from && (!best || to - from > best.to - best.from)) best = { fret, from, to };
    }
    if (best) shape = { frets, barres: [...shape.barres, best] };
  });
  return shape;
}

/** The shape of a chord (its slash bass is not in it), or null: no shape yet. */
export function shapeFor(chord: ParsedChord, instrument: Fretted): Shape | null {
  const own = FIXED[instrument][chord.kind]?.find(([r]) => r === chord.root.pc);
  if (own) return withBarres(read(own[1]));
  let best: Frets | null = null;
  for (const [root, s] of MOVABLE[instrument][chord.kind] ?? []) {
    const f = read(s, mod12(chord.root.pc - root));
    if (!best || top(f) < top(best)) best = f;
  }
  return best && top(best) <= MAX_FRET[instrument] ? withBarres(best) : null;
}

/** The first fret a diagram draws: 1 (the nut) unless the shape does not fit in `rows` frets from there. */
export function firstFret(frets: Frets, rows: number): number {
  const pressed = frets.filter((f): f is number => f !== null && f > 0);
  return pressed.length === 0 || Math.max(...pressed) <= rows ? 1 : Math.min(...pressed);
}

export interface PianoKey extends ChordNote {
  /** 0..23 from the C at the left edge. */
  readonly key: number;
}
/** The chord on two octaves from C, root lowest; a slash bass goes below it. */
export function pianoKeys(chord: ParsedChord): PianoKey[] {
  const { root, bass, kind, notes } = chord;
  const start = bass && bass.pc > root.pc ? root.pc + 12 : root.pc;
  const out = new Map<number, PianoKey>();
  if (bass) out.set(bass.pc, { ...bass, key: bass.pc });
  KINDS[kind].forEach(([semis], i) => {
    const at = start + semis;
    const key = at > 23 ? 12 + (at % 12) : at; // still above the bass, which is never past 11
    if (!out.has(key)) out.set(key, { ...notes[i], key });
  });
  return Array.from(out.values()).sort((a, b) => a.key - b.key);
}

/** "C sharp" for "C♯", for screen readers. */
export const spokenNote = (name: string): string => name.replace('♯', ' sharp').replace('♭', ' flat');

/** "strings from low to high: open, 2, 2, open, 3, open". The ukulele's first string is not its lowest. */
export function shapeWords(shape: Shape, instrument: Fretted): string {
  const order = instrument === 'guitar' ? 'strings from low to high' : 'strings G, C, E, A';
  return `${order}: ${shape.frets.map((f) => (f === null ? 'not played' : f === 0 ? 'open' : f)).join(', ')}`;
}
