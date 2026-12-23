// "Easiest capo": which capo turns the most of a song's barre chords into open shapes on
// guitar. Display only, like Capo / transpose (transpose.ts), which it sets. Pure and
// node-loadable: test/play-easiest-capo.test.mjs.
//
// How: for no capo and capos 1 to 5, the share of the chord time spent on hard shapes. A
// shape is easy when the one from chord-shapes.ts has an open string (so it needs no barre)
// and stays within the first four frets. The lowest share wins; a lower capo wins a
// near tie. Above fret 5 a capo leaves little neck to play on, so those are not offered.
import { parseChord, shapeFor, type ShapeChord } from './chord-shapes.ts';
import { spellChord } from './notation.ts';
import { transposeHarte, transposeLabel } from './transpose.ts';

export const MAX_EASY_CAPO = 5;
/** A capo is suggested only when it frees at least this share of the chord time from hard shapes. */
export const MIN_CAPO_GAIN = 0.1;
/** How much easier one more fret must make the song: between near-equals the lower capo wins. */
const PER_FRET = 0.01;
const EASY_TOP_FRET = 4;
const MAX_NAMES = 4;

export interface CapoAdvice {
  /** 0 = no capo makes the song enough easier. */
  readonly capo: number;
  /** The chords played most at that capo, most played first (at most four). Empty at capo 0. */
  readonly chords: readonly { readonly text: string; readonly spoken: string }[];
}

export interface TimedChord {
  readonly startSec: number;
  readonly endSec: number;
  /** Harte, as stored (no capo applied). */
  readonly label: string;
}

/** Whether someone who plays this part may want a capo. No part picked: may be a guitarist. */
export const capoSuits = (part: string | null): boolean => part === null || part === 'guitar' || part === 'vocals';

/** True when a hand needs a barre, a long stretch or a move up the neck for it; null when the label is not a chord this can read. */
export function isHardShape(label: string): boolean | null {
  const chord = parseChord(label);
  if (!chord) return null;
  // One or two notes: the same small shape everywhere, and nothing a capo helps with.
  if (chord.kind === '1' || chord.kind === '5') return false;
  const shape = shapeFor(chord, 'guitar');
  if (!shape) return true;
  return !shape.frets.includes(0) || shape.frets.some((f) => (f ?? 0) > EASY_TOP_FRET);
}

/** The advice for a song, or null when it has no chord this can read. */
export function easiestCapo(runs: readonly TimedChord[], musicalKey: string | null = null): CapoAdvice | null {
  // Seconds per chord, without the slash bass: the shape leaves it out too.
  const time = new Map<string, number>();
  let total = 0;
  for (const r of runs) {
    const sec = r.endSec - r.startSec;
    const label = typeof r.label === 'string' ? r.label.split('/')[0].trim() : '';
    if (!(sec > 0) || !parseChord(label)) continue;
    time.set(label, (time.get(label) ?? 0) + sec);
    total += sec;
  }
  if (total === 0) return null;
  const hardShare = (capo: number): number => {
    let hard = 0;
    for (const [label, sec] of time) if (isHardShape(transposeHarte(label, -capo, 'sharp'))) hard += sec;
    return hard / total;
  };
  const open = hardShare(0);
  let best = 0;
  let bestCost = Infinity;
  for (let capo = 1; capo <= MAX_EASY_CAPO; capo++) {
    const share = hardShare(capo);
    const cost = share + capo * PER_FRET;
    if (open - share >= MIN_CAPO_GAIN - 1e-9 && cost < bestCost - 1e-9) {
      best = capo;
      bestCost = cost;
    }
  }
  if (best === 0) return { capo: 0, chords: [] };
  const chords = Array.from(time)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NAMES)
    .map(([label]) => spellChord(transposeLabel(label, -best, musicalKey)));
  return { capo: best, chords };
}

/** A chord on screen at shift `from`, as it reads at shift `to`. */
export function moveShapeChord(chord: ShapeChord, from: number, to: number, musicalKey: string | null): ShapeChord {
  const label = transposeLabel(transposeHarte(chord.label, -from, 'sharp'), to, musicalKey);
  const { text, spoken } = spellChord(label);
  return { label, name: text, spoken };
}
