// Pure helpers for the ChordOverlay React component.
//
// Factored into its own `.ts` file so Node's --experimental-strip-types
// can load it without touching the `.tsx` (which Node refuses). Keeping
// behaviour testable without jsdom is the point of this split.

import {
  QUALITY_LABELS,
  decodeFactored,
  encodeFactored,
  labelIndex,
  nearestChords,
} from '../chord/alphabet.ts';
import type {
  ChordObservation,
  ChordUnavailableReason,
  PlayChordsResult,
} from '../chord/play-chords-loader.ts';
import { MAX_TRACK_SEC } from '../lib/play/types.ts';
import { spellChord } from '../lib/play/notation.ts';
import { simplifyChords } from '../lib/play/simplify-chords.ts';
import { parseKey, transposeLabel } from '../lib/play/transpose.ts';

const MAX_TRACK_MIN = Math.floor(MAX_TRACK_SEC / 60);

/** What a span means musically. 'none' = N (no chord), 'unknown' = X. */
export type RunKind = 'chord' | 'none' | 'unknown';

/**
 * One renderable span. The label STRING is what gets displayed; `chordClass`
 * is optional metadata (index in the flat 60-label HMM vocabulary) used only
 * by the chord-picker and the paused variant-Y smoother. It is null for any
 * label outside that vocabulary (slash chords, 9ths, sus, N, X, ...).
 */
export interface OverlayRun {
  startFrame: number;
  endFrame: number;
  startSec: number;
  endSec: number;
  label: string;
  kind: RunKind;
  chordClass: number | null;
}

export interface ChordEdit {
  startFrame: number;
  endFrame: number;
  originalCls: number | null;
  newCls: number;
  timestampMs: number;
}

// Frames/sec used to derive startFrame/endFrame for worker observations.
export const CHORDS_FRAMES_PER_SEC = 10;

/** Classify a Harte label: N -> 'none', X (or empty/blank) -> 'unknown'. */
export function classifyLabel(label: string): RunKind {
  const l = typeof label === 'string' ? label.trim() : '';
  if (l === 'N') return 'none';
  if (l === '' || l === 'X') return 'unknown';
  return 'chord';
}

/** A run's kind and class, both from its label (one place, so a renamed run cannot keep stale ones). */
export function kindAndClass(label: string): { kind: RunKind; chordClass: number | null } {
  const kind = classifyLabel(label);
  return { kind, chordClass: kind === 'chord' ? classIndexOrNull(label) : null };
}

/** Class index in the 60-label vocabulary, or null. Never -1. */
export function classIndexOrNull(label: string): number | null {
  const i = labelIndex(label);
  return i < 0 ? null : i;
}

/**
 * Text shown for a chord: explicit symbols for N and X, and for a chord its
 * guitarist name from THE ONE display formatter, lib/play/notation.ts ("A:min7"
 * -> "Am7", "C#:hdim7/5" -> "C♯m7♭5/G♯"; design v1.4 P1.5). The run's
 * `label` stays Harte: that is the stored data and what an edit sends. A label
 * the formatter cannot spell exactly is shown as its Harte label, never a guess.
 *
 * The pinned widths in test/fixtures/chord-label-widths.json are widths of THESE strings.
 */
export function displayText(run: Pick<OverlayRun, 'kind' | 'label'>): string {
  if (run.kind === 'none') return 'N.C.';
  if (run.kind === 'unknown') return '?';
  return spellChord(run.label).text;
}

/** The chord in WORDS ("C sharp minor 7"): what a screen reader says for a painted glyph. */
export function spokenText(run: Pick<OverlayRun, 'kind' | 'label'>): string {
  if (run.kind === 'none') return 'No chord';
  if (run.kind === 'unknown') return 'Unknown chord';
  return spellChord(run.label).spoken;
}

// ---------------------------------------------------------------------------
// The monotone-runs invariant
// ---------------------------------------------------------------------------
//
// Several things in this file are only correct when the run list is sorted by
// `startSec` and no two runs overlap: `activeRunIndex`'s binary search (a
// binary search over an unsorted array is undefined by construction) and, with
// it, the O(1) hint fast path. The invariant used to be an ASSUMPTION stated in
// a comment. Nothing produced it: `toObservations` in play-chords-loader.ts
// copies the worker's `segments` array through in wire order without sorting or
// de-overlapping it, and the ChordSource contract in
// apps/worker/src/worker/chord_source.py requires neither. (The Klangio
// provider does repair its own rows today — see `_parse_klangio_response` —
// but that is one provider's behaviour, not the contract the web is handed, and
// `replicate` / `internal` are still unimplemented.)
//
// So the invariant is now PRODUCED, here, and carried on the array itself:
//
//   - `observationsToRuns` repairs its output into monotone, non-overlapping
//     order and marks it.
//   - `activeRunIndex` consults the `hint` ONLY on a marked array. On anything
//     else the hint is ignored outright, so it cannot change the answer even
//     for input that is not monotone at all.
//
// A marker on the array (rather than a per-call O(n) check) is what keeps the
// per-frame cost at O(1): one property read, no element reads. Deriving a new
// array (`.slice()`, `.filter()`, `.map()`) drops the mark, which costs the
// fast path and never correctness. Build runs with `observationsToRuns`, or
// call `markMonotoneRuns` when you have established the invariant yourself.

// Symbol.for, not Symbol(): several tests in this repo load modules twice (via
// transpile-to-data-URL), and a mark written by one module instance has to be
// readable by the other, or the fast path silently dies under test only.
const MONOTONE_RUNS = Symbol.for('stem-loops.chord.monotoneRuns');

/**
 * Assert, on the array, that it is sorted by `startSec` with no overlaps.
 * Only call this when that is actually true — it is a promise, not a check.
 */
export function markMonotoneRuns<T extends readonly Pick<OverlayRun, 'startSec' | 'endSec'>[]>(
  runs: T,
): T {
  try {
    Object.defineProperty(runs, MONOTONE_RUNS, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Frozen or otherwise sealed: no mark, so callers lose the fast path and
    // keep the right answer. Never a throw on a render path.
  }
  return runs;
}

/**
 * True if this exact array object carries the monotone-runs promise.
 *
 * An OWN-property check, deliberately. A plain `runs[MONOTONE_RUNS]` read walks
 * the prototype chain, so one `Object.defineProperty(Array.prototype, ...)`
 * anywhere in the page would mark EVERY array and put every run list back on
 * the hint fast path — re-opening the defect this whole mechanism exists to
 * close. Prototype pollution is needed to reach it, which makes it unlikely,
 * but this is the one read the correctness argument rests on, so it does not
 * get to be approximately right.
 */
export function hasMonotoneRunsMark(runs: readonly unknown[]): boolean {
  return (
    Object.prototype.hasOwnProperty.call(runs, MONOTONE_RUNS) &&
    (runs as unknown as Record<symbol, unknown>)[MONOTONE_RUNS] === true
  );
}

/**
 * Verify the invariant by inspection. O(n) — for tests and assertions, NOT for
 * the render path (that is what the mark is for).
 */
export function runsAreMonotone(
  runs: readonly Pick<OverlayRun, 'startSec' | 'endSec'>[],
): boolean {
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (!Number.isFinite(r.startSec) || !Number.isFinite(r.endSec)) return false;
    if (r.endSec < r.startSec) return false;
    if (i > 0 && r.startSec < runs[i - 1].endSec) return false;
  }
  return true;
}

/**
 * The same audit for the FRAME spans, which are a separate claim about the same
 * runs and were separately wrong before this PR. Split out rather than folded
 * into `runsAreMonotone` because most callers hold runs typed as
 * `Pick<OverlayRun, 'startSec' | 'endSec'>` and have no frames to check.
 */
export function runFramesAreMonotone(
  runs: readonly Pick<OverlayRun, 'startFrame' | 'endFrame'>[],
): boolean {
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (!Number.isInteger(r.startFrame) || !Number.isInteger(r.endFrame)) return false;
    if (r.endFrame < r.startFrame) return false;
    if (i > 0 && r.startFrame < runs[i - 1].endFrame) return false;
  }
  return true;
}

/**
 * Convert worker observations (seconds, Harte strings) into renderable runs.
 * EVERY observation yields a run; none is dropped — not for lacking a class
 * index, and not for arriving out of order or overlapping its neighbour.
 *
 * REPAIR, in this order, so the result always satisfies the monotone-runs
 * invariant above (and is marked as such):
 *   1. sort by `startSec`, ties broken by `endSec` — stable, so equal spans
 *      keep their wire order;
 *   2. clamp a negative or non-finite `startSec` to 0, and a `startSec` that is
 *      still behind its predecessor up to it;
 *   3. clamp `endSec` to at least `startSec` (a backwards span becomes
 *      zero-length rather than negative);
 *   4. trim an overlap by pulling the EARLIER run's `endSec` back to the later
 *      run's `startSec` — the same TRIM DIRECTION as `_parse_klangio_response`
 *      worker-side.
 *
 * The row policy deliberately does NOT match the worker's, and the difference
 * is worth knowing before you reason across the two. Python DROPS a row with a
 * bad shape, a non-finite time, `end <= 0`, `end <= start`, or a duplicate
 * start; this function KEEPS and clamps all five, because by the time data
 * reaches the browser the worker's artifact is the only copy and a user is
 * better served by a chord in the wrong shape than by a hole in the chart.
 * Tie-breaking differs too: Python sorts stably on `start` alone, this sorts
 * ties by `endSec`, so on equal starts the SHORTER run is the one that
 * collapses. So `[[0,5,'C:maj'],[0,2,'G:maj']]` is one segment worker-side and
 * two runs here, the second zero-length.
 *
 * A run that was entirely swallowed by its predecessor becomes zero-length,
 * which `covers` already treats as covering no instant: it can never be the
 * sounding chord, and the bars (buildPhoneModel) leave it out.
 *
 * `startFrame`/`endFrame` are a faithful quantisation of the repaired seconds:
 * `round(sec * CHORDS_FRAMES_PER_SEC)`, with `endFrame` floored at `startFrame`
 * rather than at `startFrame + 1`. Because `round` is monotone and the repaired
 * seconds satisfy `prev.endSec <= next.startSec`, that gives the frame spans the
 * same invariant the seconds have — `runs[i].endFrame <= runs[i + 1].startFrame`
 * for every pair — which the old `startFrame + 1` floor broke for any run
 * shorter than half a frame, zero-length ones included: a run repaired to zero
 * seconds still claimed one frame, and that frame sat inside its successor's.
 *
 * This drops the previous "every run occupies at least one frame" floor. Nothing
 * reads these fields: `chord_edits` has no frame columns (migration 025 stores
 * `start_sec`/`end_sec`), neither `/api/chord-edits` nor `edit-collector.ts`
 * looks at them, and `onChordEdit` is unwired (see the header of
 * ChordOverlay.tsx). The seconds are what the collector would carry, and the
 * DB's `end_sec > start_sec` CHECK would reject a zero-length span there
 * anyway. So the floor was buying a shape no consumer wanted, at the cost of a
 * frame span that contradicted its own run.
 */
/**
 * "Simple" chords (Phase A, D6): the loaded runs with every chord under two
 * beats merged into a neighbour and every change on a beat
 * (lib/play/simplify-chords.ts). A DISPLAY layer: the runs passed in are not
 * modified. `grid` is used only when it is the job's measured tempo; without
 * one, chords under 1 s (MIN_CHORD_SEC_NO_GRID) are merged and nothing is snapped.
 */
export function simplifyOverlayRuns(
  runs: readonly OverlayRun[],
  grid: { readonly beatSec: number; readonly anchorSec: number; readonly measured?: boolean } | null | undefined,
  anchors: readonly number[] = [],
): OverlayRun[] {
  const g = grid && grid.measured !== false ? grid : null;
  const out = simplifyChords(runs, { grid: g, anchors }).map((r) => {
    const startFrame = Math.max(0, Math.round(r.startSec * CHORDS_FRAMES_PER_SEC));
    // Simplify can rename a run (a merged span no chord holds for half of
    // becomes 'X'; a held Cmaj7 inside a C family stays Cmaj7). Kind and class
    // follow the NEW name, or the chart would print the letter X as a name (#991).
    return {
      ...r,
      ...kindAndClass(r.label),
      startFrame,
      endFrame: Math.max(startFrame, Math.round(r.endSec * CHORDS_FRAMES_PER_SEC)),
    };
  });
  return markMonotoneRuns(out);
}

/**
 * What the chord views draw: the loaded runs, then (1) "Simple" merging when
 * asked, then (2) names spelled for the song's key and moved by Capo / transpose.
 * Simplify runs on the ORIGINAL labels
 * (merging is by chord identity), then only the names move: times, kinds and
 * classes stay as loaded. Pure; the input runs are not modified.
 */
export function displayRuns(
  runs: readonly OverlayRun[],
  opts: {
    simplify: boolean;
    grid?: { readonly beatSec: number; readonly anchorSec: number; readonly measured?: boolean } | null;
    anchors?: readonly number[];
    transpose?: number;
    musicalKey?: string | null;
  },
): OverlayRun[] {
  const base = opts.simplify && runs.length > 1 ? simplifyOverlayRuns(runs, opts.grid, opts.anchors ?? []) : (runs as OverlayRun[]);
  const t = opts.transpose ?? 0;
  if (t === 0 && !parseKey(opts.musicalKey)) return base;
  return base.map((r) => (r.kind === 'chord' ? { ...r, label: transposeLabel(r.label, t, opts.musicalKey ?? null) } : r));
}

export function observationsToRuns(obs: readonly ChordObservation[]): OverlayRun[] {
  const ordered = obs
    .map((o, i) => ({ o, i }))
    .sort((a, b) => a.o.startSec - b.o.startSec || a.o.endSec - b.o.endSec || a.i - b.i)
    .map((e) => e.o);

  const out: OverlayRun[] = [];
  for (const o of ordered) {
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const floor = prev ? prev.startSec : 0;
    const rawStart = Number.isFinite(o.startSec) ? o.startSec : 0;
    const startSec = Math.max(floor, rawStart, 0);
    const rawEnd = Number.isFinite(o.endSec) ? o.endSec : startSec;
    const endSec = Math.max(startSec, rawEnd);
    // Trim the predecessor rather than shifting this run: a chord's start time
    // is the thing a player reads off the chart, so it is the one we keep.
    // Its frame span is re-derived from the trimmed seconds so the two never
    // disagree in a chord-edit payload.
    if (prev && prev.endSec > startSec) {
      prev.endSec = startSec;
      prev.endFrame = Math.max(
        prev.startFrame,
        Math.round(startSec * CHORDS_FRAMES_PER_SEC),
      );
    }

    const startFrame = Math.max(0, Math.round(startSec * CHORDS_FRAMES_PER_SEC));
    const endFrame = Math.max(startFrame, Math.round(endSec * CHORDS_FRAMES_PER_SEC));
    out.push({
      startFrame,
      endFrame,
      startSec,
      endSec,
      label: o.label,
      ...kindAndClass(o.label),
    });
  }
  return markMonotoneRuns(out);
}

/** Build the ChordEdit payload the overlay forwards to `onChordEdit`. */
export function buildChordEdit(
  run: Pick<OverlayRun, 'startFrame' | 'endFrame' | 'chordClass'>,
  newCls: number,
  now: () => number = Date.now,
): ChordEdit {
  return {
    startFrame: run.startFrame,
    endFrame: run.endFrame,
    originalCls: run.chordClass,
    newCls,
    timestampMs: now(),
  };
}

/** Alternatives shown in the chord-edit popover. Hard-cap at 10 per decision record. */
export function popoverAlternatives(forCls: number | null | undefined, k = 10): number[] {
  // Out-of-vocabulary current chord (null) -> no neighbours; never index with -1.
  if (forCls === null || forCls === undefined || !Number.isInteger(forCls) || forCls < 0) return [];
  return nearestChords(forCls, k);
}

// ---------------------------------------------------------------------------
// Chord-edit alternatives (label based, works for the full factored vocabulary)
// ---------------------------------------------------------------------------

export interface ChordAlternative {
  /** Harte label, canonical sharp spelling, always valid for the collector. */
  label: string;
  /** Index in the legacy flat-60 vocabulary, or null (slash, 9th, sus, N, X ...). */
  cls: number | null;
  /** Why it is offered; surfaced as a tooltip. */
  reason: 'neighbour' | 'inversion' | 'quality' | 'relative' | 'degree' | 'none' | 'unknown';
}

export interface AlternativeContext {
  /** Labels of the chords immediately before / after this one in the track. */
  prevLabel?: string | null;
  nextLabel?: string | null;
}

// Per-quality ordered "what did the detector most likely confuse this with".
// First the simplification (extended -> its core), then the sibling a human ear
// confuses it with. Names are QUALITY_LABELS entries.
const QUALITY_SWAPS: Readonly<Record<string, readonly string[]>> = {
  maj: ['min', '7', 'maj7', 'sus4', 'add9', 'sus2'],
  min: ['maj', 'min7', 'min6', 'dim', 'sus4'],
  '7': ['maj', 'min7', 'maj7', '9', 'sus4'],
  maj7: ['maj', '7', 'maj9', 'maj6', 'min7'],
  min7: ['min', '7', 'hdim7', 'min9', 'maj'],
  dim: ['dim7', 'hdim7', 'min', 'maj'],
  aug: ['maj', 'aug7', '7', 'min'],
  sus2: ['sus4', 'maj', 'add9', 'min'],
  sus4: ['maj', 'sus2', '7', 'min'],
  maj6: ['maj', 'maj7', 'min7', 'add6'],
  min6: ['min', 'min7', 'hdim7', 'maj6'],
  dim7: ['dim', 'hdim7', 'min', '7'],
  hdim7: ['min7', 'dim7', 'dim', 'min'],
  minmaj7: ['min', 'min7', 'maj7', 'min6'],
  maj9: ['maj7', 'maj', 'add9', '9'],
  min9: ['min7', 'min', '9', 'min6'],
  '9': ['7', 'maj', 'maj9', 'min9'],
  '11': ['7', '9', 'sus4', 'min7'],
  '13': ['7', '9', 'maj', 'maj7'],
  add9: ['maj', 'maj9', 'sus2', 'min'],
  add11: ['maj', 'sus4', 'add9', 'min'],
  '5': ['maj', 'min', 'sus4', 'sus2'],
  add6: ['maj6', 'maj', 'add9', 'min7'],
  aug7: ['aug', '7', 'maj', 'min'],
};
const GENERIC_SWAPS = ['maj', 'min', '7', 'maj7', 'min7', 'sus4', 'dim'] as const;

// Chord tones (semitones above the root) a bass note can sit on, per quality.
// Only the commonly-inverted tones: 3rd, 5th, and 7th when the chord has one.
const INVERSION_BASS: Readonly<Record<string, readonly number[]>> = {
  maj: [4, 7], min: [3, 7], '7': [4, 7, 10], maj7: [4, 7, 11], min7: [3, 7, 10],
  dim: [3, 6], aug: [4, 8], sus2: [7], sus4: [7], maj6: [4, 7], min6: [3, 7],
  hdim7: [3, 6, 10], dim7: [3, 6, 9], minmaj7: [3, 7, 11], maj9: [4, 7, 11],
  min9: [3, 7, 10], '9': [4, 7, 10], add9: [4, 7], add6: [4, 7], aug7: [4, 8, 10],
};
const BASS_TOKEN: Readonly<Record<number, string>> = {
  3: 'b3', 4: '3', 6: 'b5', 7: '5', 8: 'b6', 9: '6', 10: 'b7', 11: '7',
};

/** Canonical label from factored indices, or null if it cannot be formed. */
function safeDecode(root: number, quality: number, bass: number): string | null {
  try {
    return decodeFactored(root, quality, bass);
  } catch {
    return null;
  }
}

function qIdx(name: string): number {
  return (QUALITY_LABELS as readonly string[]).indexOf(name);
}

/** Identity key so 'C', 'C:maj' and 'C:maj/1' are the same chord. */
function chordKey(label: string): string {
  const f = encodeFactored(label);
  return f ? `f:${f[0]}:${f[1]}:${f[2]}` : `s:${label}`;
}

/**
 * Musically-ranked shortlist for the chord-edit popover. Works for ANY label
 * the worker can emit; never throws; never returns an empty list for a chord
 * (N and X are always offered, so there is at least one correction path).
 *
 * Order (earlier = higher priority; truncated to `k` chords, then N / X):
 *  1. previous / next chord in the track: a mis-detection is often a smear
 *     of its neighbour.
 *  2. inversion fix: slash chord -> same chord in root position, then other
 *     inversions; root-position chord -> its 1st/2nd inversions
 *     ("right chord, wrong bass").
 *  3. quality swaps on the same root (simplification first, then siblings).
 *  4. relative major/minor, dominant (V) and subdominant (IV): the usual
 *     function-substitution errors.
 * The collector accepts any valid Harte label, so none of these are restricted
 * to the legacy flat-60 set.
 */
export function chordAlternatives(
  label: string,
  ctx: AlternativeContext = {},
  k = 10,
): ChordAlternative[] {
  const limit = Number.isInteger(k) && k > 0 ? k : 10;
  const kind = classifyLabel(label);
  const seen = new Set<string>([chordKey(kind === 'chord' ? label : kind === 'none' ? 'N' : 'X')]);
  const chords: ChordAlternative[] = [];
  const add = (l: string | null, reason: ChordAlternative['reason']) => {
    if (!l || chords.length >= limit) return;
    if (classifyLabel(l) !== 'chord') return;
    const key = chordKey(l);
    if (seen.has(key)) return;
    seen.add(key);
    const i = labelIndex(l);
    chords.push({ label: l, cls: i < 0 ? null : i, reason });
  };

  add(ctx.prevLabel ?? null, 'neighbour');
  add(ctx.nextLabel ?? null, 'neighbour');

  const f = kind === 'chord' ? encodeFactored(label) : null;
  if (f && f[0] < 12) {
    const [root, quality, bass] = f;
    const qName = QUALITY_LABELS[quality];
    const qs = (names: readonly string[], b: number, reason: ChordAlternative['reason']) => {
      for (const n of names) {
        const qi = qIdx(n);
        if (qi >= 0) add(safeDecode(root, qi, b), reason);
      }
    };
    // 2. inversions
    const tones = INVERSION_BASS[qName] ?? [];
    if (bass !== 0) {
      add(safeDecode(root, quality, 0), 'inversion');
      for (const t of tones) if (t !== bass && BASS_TOKEN[t]) add(slash(root, quality, t), 'inversion');
    } else {
      for (const t of tones.slice(0, 2)) if (BASS_TOKEN[t]) add(slash(root, quality, t), 'inversion');
    }
    // 3. quality swaps (root position; the bass rarely survives a quality fix)
    qs(QUALITY_SWAPS[qName] ?? GENERIC_SWAPS, 0, 'quality');
    // 4. function neighbours
    const isMinor = /^(min|dim|hdim7)/.test(qName);
    const rel = isMinor ? (root + 3) % 12 : (root + 9) % 12;
    add(safeDecode(rel, qIdx(isMinor ? 'maj' : 'min'), 0), 'relative');
    add(safeDecode((root + 7) % 12, qIdx(isMinor ? 'min' : 'maj'), 0), 'degree');
    add(safeDecode((root + 5) % 12, qIdx(isMinor ? 'min' : 'maj'), 0), 'degree');
    add(safeDecode((root + 7) % 12, qIdx('7'), 0), 'degree');
  }

  const out = chords.slice(0, limit);
  if (kind !== 'none') out.push({ label: 'N', cls: null, reason: 'none' });
  if (kind !== 'unknown') out.push({ label: 'X', cls: null, reason: 'unknown' });
  return out;
}

function slash(root: number, quality: number, semis: number): string | null {
  const base = safeDecode(root, quality, 0);
  const tok = BASS_TOKEN[semis];
  return base && tok ? `${base}/${tok}` : null;
}

/**
 * Display text for an alternative button: the same formatter as the chords, so
 * the chord you tap is spelled the way the chart spells it. `label` stays Harte
 * (it is what the edit sends).
 */
export function alternativeText(a: Pick<ChordAlternative, 'label' | 'reason'>): string {
  if (a.reason === 'none') return 'N.C.';
  if (a.reason === 'unknown') return '?';
  return spellChord(a.label).text;
}

/** Accessible name of an alternative button: the chord in words. */
export function alternativeSpoken(a: Pick<ChordAlternative, 'label' | 'reason'>): string {
  if (a.reason === 'none') return 'No chord';
  if (a.reason === 'unknown') return 'Unknown chord';
  return spellChord(a.label).spoken;
}

/**
 * Label-level edit for the collector. buildChordEdit's class-index shape cannot
 * express slash chords / 9ths / N / X, and the /api/chord-edits route takes
 * Harte label strings, so this additive payload carries them.
 */
export interface ChordLabelEdit {
  startFrame: number;
  endFrame: number;
  startSec: number;
  endSec: number;
  originalLabel: string;
  newLabel: string;
  timestampMs: number;
}

export function buildChordLabelEdit(
  run: Pick<OverlayRun, 'startFrame' | 'endFrame' | 'startSec' | 'endSec' | 'label'>,
  newLabel: string,
  now: () => number = Date.now,
): ChordLabelEdit {
  return {
    startFrame: run.startFrame,
    endFrame: run.endFrame,
    startSec: run.startSec,
    endSec: run.endSec,
    originalLabel: run.label,
    newLabel,
    timestampMs: now(),
  };
}

/** Duration of the track in seconds (end of the last-ending run). */
export function durationSec(runs: readonly Pick<OverlayRun, 'endSec'>[]): number {
  let max = 0;
  for (const r of runs) if (Number.isFinite(r.endSec) && r.endSec > max) max = r.endSec;
  return max;
}

// ---------------------------------------------------------------------------
// Chord name metrics
// ---------------------------------------------------------------------------
//
// WHY THERE IS A TABLE HERE AND NOT A CONSTANT.
//
// The stage picks each name's font size and each bar's split BEFORE it draws, so
// it has to know how wide a name will be. Its advances are MEASURED, not guessed,
// and since the switch to guitarist notation (Jon, 2026-11-17) the machine that
// measures them is THE REFERENCE, not a one-off box:
//
//   REFERENCE = the CI Chromium. The "Chord chip fit (real Chromium)" job of
//   .github/workflows/ci.yml: ubuntu-latest (the image is in the fixture's
//   `reference.ci`; ubuntu-26.04 when first pinned), Playwright 1.63.0 as pinned
//   in pnpm-lock.yaml -> Chromium build 1243, `playwright install --with-deps
//   chromium`; 16px, weight 400, on a container whose family is
//   `GateInter, sans-serif` with GateInter = @fontsource/inter 5.2.5
//   files/inter-latin-400-normal.woff2. That Inter file is the LATIN subset and has no U+266D / U+266F, so
//   ♭ and ♯ are painted by the runner's `sans-serif` fallback; which font that
//   is, and its sha256-pinned Inter, are recorded in the fixture's `reference`.
//
//   The numbers live in apps/web/test/fixtures/chord-label-widths.json, written
//   by packages/web-browser-gate/scripts/measure-chord-label-widths.mjs.
//   packages/web-browser-gate/test/chord-label-widths.test.mjs re-measures them
//   in that CI job on every PR and fails on ANY difference (and prints the
//   replacement fixture); apps/web/test/chord-name-widths.test.mjs fails if
//   this table or ESTIMATE_PAD_PX is not the fixture's. Numbers measured on any
//   other machine are a different font: do not paste them here.
//
// The fixture's `alphabet` block is the whole-alphabet check, re-derived on
// every CI run: every string the player can paint (displayText over the Harte
// grammar: 21 roots x (no quality + 24) x (no bass + b/#/natural x 1..13), plus
// "N.C." and "?" -- 21,002 labels, fewer distinct painted strings) as a DOM span
// and through canvas. It records the table's worst UNDER-estimate before the pad
// (the "A/" pair is wider than the sum of its advances), the pad that covers it
// (ESTIMATE_PAD_PX, the next 1/64px step above), the worst OVER-estimate with
// the pad, and the canvas-vs-DOM spread. Read the numbers there; they are not
// restated here so that they cannot go stale here.
//
// The table holds exactly the glyphs the player paints -- guitarist notation
// (♭ ♯ ( ) and the suffix letters) plus the Harte labels the formatter cannot
// spell exactly and shows as-is (':' 'h' '#' ...), plus "N.C." / "?". An entry
// nothing renders is defended by no label, and a glyph outside the set costs
// the safe (widest) estimate. The gate file enumerates the painted alphabet
// and fails on a missing or an unused glyph.

export const ADVANCE_16PX: Readonly<Record<string, number>> = Object.freeze({
  A: 11.3594, B: 10.4688, C: 11.6875, D: 11.5469, E: 9.625, F: 9.4531, G: 11.9375, N: 12.0625,
  a: 8.9844, d: 9.7969, g: 9.8125, i: 3.875, j: 3.875, m: 14.0156, s: 8.4531, u: 9.4688,
  '1': 6.5156, '2': 9.7656, '3': 9.8906, '4': 10.3438, '5': 9.5, '6': 9.9219, '7': 9.0625,
  '9': 9.9219,
  '(': 5.8438, ')': 5.8438, '.': 4.6094, '/': 5.7656, '?': 8.1875, '♭': 7.5469, '♯': 8,
});
/**
 * Added to every estimate, in px at 16px. The sum of per-glyph advances falls
 * short of the DOM width for labels whose glyph pairs are wider than their
 * parts (worst: an "A/" pair); this is the next 1/64px step above the worst
 * shortfall over the whole painted alphabet on the reference, as measured into
 * the fixture (`alphabet.estimatePadPx`). It makes "the table never
 * under-estimates" TRUE for the whole alphabet rather than true for the pinned
 * labels, at the price of a fraction of a pixel in the stage's conservative fit.
 */
export const ESTIMATE_PAD_PX = 0.015625;
// Widest advance in the table: an unlisted glyph must never be UNDER-estimated,
// or a label would be declared to fit when it does not.
const WIDEST_ADVANCE_16PX = 14.0156;
/** The size ADVANCE_16PX was measured at. */
const TABLE_FONT_PX = 16;

/**
 * Glyphs the PLAYER STAGE (bar lines and Now card) charges at the widest advance.
 * ADVANCE_16PX holds their real 400-weight advances, but the stage paints them BOLD
 * -- ♭ / ♯ in the machine's fallback font, which no reference measures at that weight
 * -- and with the real advances its real-Chromium gate found a B♭ slot under the 24px
 * hit target and an "A:min(9)" Now name overlapping Next. So the stage's bold fit
 * (ChordPhone.helpers BOLD_FACTOR, now-fit nameWidthPx) keeps the charge it was
 * validated with; re-fitting it with measured bold advances is its own change.
 */
export const STAGE_WIDEST_GLYPHS: ReadonlySet<string> = new Set(['\u266d', '\u266f', '(', ')']);

/** Width of `label` at `fontPx` on the stage, never under what is drawn. Linear in font size, as Chromium's advances are. */
export function estimateStageLabelPx(label: string, fontPx: number): number {
  if (!label) return 0;
  let w = ESTIMATE_PAD_PX;
  for (const ch of label) w += STAGE_WIDEST_GLYPHS.has(ch) ? WIDEST_ADVANCE_16PX : ADVANCE_16PX[ch] ?? WIDEST_ADVANCE_16PX;
  return (w * fontPx) / TABLE_FONT_PX;
}

/** User-facing copy per unavailable reason. Never implies a spinner. */
export function unavailableMessage(reason: ChordUnavailableReason): string {
  switch (reason) {
    case 'too_long':
      return `Chords aren\u2019t available for this song: chord detection supports songs up to ${MAX_TRACK_MIN} minutes. The parts still play.`;
    case 'too_short':
      return 'Chords aren\u2019t available for this song: it\u2019s too short for chord detection. The parts still play.';
    case 'provider_failed':
      // Written for a provider error (5xx, FAILED, an unreadable body) AND, on workers
      // before the at-cap change, for the monthly Klangio cap. Neither is about the song,
      // and "failed for this track" invited a re-upload that spends a credit for the
      // same result, so the copy says where the problem is and that re-uploading won't fix it.
      return 'Chord detection didn\u2019t return a result for this song. This is usually on our end rather than your song, so uploading it again won\u2019t help right now. The parts still play.';
    case 'not_attempted':
      // QW-9: also written while the chord provider is paused or unanswered (K-2 provider_paused,
      // quota; worker pipeline.py). No cause is surfaced to the web, so the copy names none, and
      // it promises no date.
      return 'Chord detection wasn\u2019t run for this song. The parts still play, and chords may be added later.';
    case 'load_failed':
      return CHORDS_LOAD_FAILED;
    default:
      // No artifact and no recorded reason. Don't guess a cause.
      return `No chords are available for this song. Chord detection works on songs up to ${MAX_TRACK_MIN} minutes and can fail on others. The parts still play.`;
  }
}

/** The chords may exist but could not be fetched (network / 5xx). */
export const CHORDS_LOAD_FAILED = 'We couldn\u2019t load the chords. Refresh the page to try again.';

export const NO_CHORDS_FOUND = 'No chords were detected in this song.';

/** The sentence shown in place of a finished song's chords, or null when it has some to show. */
export function completedJobMessage(result: PlayChordsResult): string | null {
  switch (result.status) {
    case 'loading':
      return 'Loading chords\u2026';
    case 'unavailable':
      return unavailableMessage(result.reason);
    case 'ready':
      return result.observations.length === 0 ? NO_CHORDS_FOUND : null;
  }
}

// ---------------------------------------------------------------------------
// Chord playhead (Story 3)
// ---------------------------------------------------------------------------
//
// `positionSec` arrives at animation frequency, so everything here is pure,
// allocation-free and better than O(n) per frame. The position-independent
// parts of the render (the bars of the song, its duration) are memoised in the
// component, so a new position rebuilds nothing over the runs. See the perf note
// on `activeRunIndex`.

/**
 * Interval convention: a run covers `[startSec, endSec)` — start inclusive,
 * end exclusive.
 *
 * This is NOT a free choice. `ChordObservation` in play-chords-loader.ts
 * documents the artifact that way ("Inclusive region start" / "Exclusive
 * region end"), so the playhead inherits it. At the instant
 * `t === runs[i].endSec === runs[i + 1].startSec`, run i + 1 is the one
 * sounding. Exactly one run can therefore cover any instant, which is what
 * lets the hinted fast path below agree with the binary search.
 *
 * A zero-length run (startSec === endSec) covers nothing, by construction.
 */
function covers(run: Pick<OverlayRun, 'startSec' | 'endSec'>, t: number): boolean {
  return t >= run.startSec && t < run.endSec;
}

/**
 * Index of the run sounding at `positionSec`, or -1 for "no chord is sounding".
 *
 * -1 is returned for every case where highlighting a chord would be a lie:
 *   - `positionSec` is null (Story 3 criterion 6: not playing)
 *   - NaN, Infinity or a non-number
 *   - negative, or before the first run starts
 *   - inside a gap between two runs (Klangio can leave them)
 *   - at or past the end of the last run (including exactly `endSec`)
 *
 * PRECONDITION. `runs` must be sorted by `startSec` with no overlaps — the
 * monotone-runs invariant documented above. The binary search below is only
 * defined on a sorted array, so this is a requirement of the function, not of
 * the fast path. `observationsToRuns` and `collapseRuns` both produce it.
 *
 * PERFORMANCE. Called once per animation frame, so never a linear scan:
 *   - `hint` (the previously active index) is probed first, then `hint + 1`.
 *     Forward playback hits one of those two on essentially every frame, so
 *     the steady-state cost is O(1) with no allocation.
 *   - Otherwise a binary search over the time-sorted runs: O(log n).
 *     159 runs => at most 8 comparisons.
 *
 * `hint` is a pure accelerator, and the reason is NOT that runs happen to be
 * well-formed — nothing upstream of the web guaranteed that, and a fuzz over
 * 20,000 hostile datasets found 18,126 on which the hint changed the answer.
 * It is because the hint is consulted ONLY on an array carrying the
 * monotone-runs mark, where "at most one run covers any instant" is a produced
 * fact rather than an assumption. On any other array the hint is ignored, so a
 * stale, absent or hostile hint changes the cost and never the answer, whatever
 * the data looks like. Both halves are asserted by the hint-equivalence tests.
 */
export function activeRunIndex(
  runs: readonly Pick<OverlayRun, 'startSec' | 'endSec'>[],
  positionSec: number | null | undefined,
  hint?: number | null,
): number {
  if (typeof positionSec !== 'number' || !Number.isFinite(positionSec) || positionSec < 0) return -1;
  const n = runs.length;
  if (n === 0) return -1;

  // O(1): same chord as last frame, or the next one (forward playback). One
  // property read gates it; an unmarked array falls through to the search.
  if (
    typeof hint === 'number' &&
    Number.isInteger(hint) &&
    hint >= 0 &&
    hint < n &&
    hasMonotoneRunsMark(runs)
  ) {
    if (covers(runs[hint], positionSec)) return hint;
    const next = hint + 1;
    if (next < n && covers(runs[next], positionSec)) return next;
  }

  // O(log n): last run whose startSec is at or before the position.
  let lo = 0;
  let hi = n - 1;
  let cand = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].startSec <= positionSec) {
      cand = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // cand < 0: before the first run. Otherwise it is the only candidate that
  // can cover the position — if it does not, we are in a gap or past the end.
  return cand >= 0 && covers(runs[cand], positionSec) ? cand : -1;
}
