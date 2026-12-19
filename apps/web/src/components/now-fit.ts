/**
 * How the phone stage fits the Now name beside Next (pure; no React), moved
 * out of ChordOverlay.tsx in #993 PR-26 so the candidate list can be unit-tested.
 */
import { estimateStageLabelPx } from './ChordOverlay.helpers.ts';
import { splitRaised } from './ChordPhone.helpers.ts';

export const NOW_PX = 72;
export const NOW_NEXT_GAP_PX = 12;
/**
 * The Now name's fit ladder, largest first (design v1.4, P1.2: the shipped
 * ladder extended upward, 72 -> ... -> 28). The card never goes below 28px
 * (A11 asks >= 20). Then the slash bass moves to a second line, then Next
 * moves to its own row.
 */
export const NOW_SIZES = [NOW_PX, 64, 56, 44, 40, 36, 32, 28] as const;

/**
 * Safety on the Now name's estimated width. The stage table already takes the
 * widest advance for ♯/♭ and runs ~1.17x the real bold Inter width (F♯m7 at
 * 72px: 210 estimated, 180 drawn), so 1.05 on top is enough; 1.15 kept Now a
 * whole step smaller than the screen allowed (review of #333, M-3). The
 * real-Chromium gates check Now is never clipped and never overlaps Next.
 */
export const NOW_WIDTH_FACTOR = 1.05;
/** Bold text width from the headless advance table, widened by `factor` (conservative; see STAGE_WIDEST_GLYPHS). */
export function nameWidthPx(text: string, px: number, factor: number): number {
  return text ? estimateStageLabelPx(text, px) * factor : 0;
}


/**
 * #993 (Jon, 2026-12-16, option A): when the whole name does not fit at a size,
 * the root (letter + accidental) keeps that size and the chord type after it is
 * set smaller and raised, as chord charts print it ("G" + "maj7"). The size the
 * stage reports (and the gates measure) is the root's. Only names that would
 * otherwise drop a size are drawn this way; every other name is unchanged.
 */
export const RAISED_SCALE = 0.6;
export function raisedWidthPx(text: string, px: number, factor: number): number {
  const sp = splitRaised(text);
  if (!sp) return nameWidthPx(text, px, factor);
  return nameWidthPx(sp[0], px, factor) + nameWidthPx(sp[1], px * RAISED_SCALE, factor);
}
/** The drawn width of a fitted Now name. */
export function nowFitWidthPx(fit: Pick<NowFit, 'px' | 'lines' | 'raised'>): number {
  return Math.max(...fit.lines.map((l) => (fit.raised ? raisedWidthPx(l, fit.px, NOW_WIDTH_FACTOR) : nameWidthPx(l, fit.px, NOW_WIDTH_FACTOR))));
}

/**
 * Fit the Now name beside Next so the two NEVER overlap: the largest size that
 * fits on one line; then, at 28px, the slash bass on a second line ("C♯m7♭5" /
 * "/G♯"); then Next moves to its own row below. The real-Chromium gate checks
 * the two boxes never intersect.
 */
export function fitNowName(
  text: string,
  innerPx: number,
  nextPx: number,
  sizes: readonly number[] = NOW_SIZES,
): { px: number; lines: string[]; nextBelow: boolean; how: string; raised?: boolean } {
  const room = innerPx - (nextPx > 0 ? nextPx + NOW_NEXT_GAP_PX : 0);
  const w = (t: string, px: number) => nameWidthPx(t, px, NOW_WIDTH_FACTOR);
  for (const px of sizes) if (w(text, px) <= room) return { px, lines: [text], nextBelow: false, how: `one-line-${px}` };
  const min = sizes[sizes.length - 1];
  const slash = text.indexOf('/');
  if (slash > 0) {
    const lines = [text.slice(0, slash), text.slice(slash)];
    if (Math.max(...lines.map((l) => w(l, min))) <= room) return { px: min, lines, nextBelow: false, how: 'two-line' };
  }
  for (const px of sizes) if (w(text, px) <= innerPx) return { px, lines: [text], nextBelow: true, how: `next-below-${px}` };
  return { px: min, lines: slash > 0 ? [text.slice(0, slash), text.slice(slash)] : [text], nextBelow: true, how: 'next-below-min' };
}

export type NowFit = ReturnType<typeof fitNowName>;
/**
 * Every way Now can be laid out with Next, largest Now first: one line beside
 * Next, the slash bass on a second line beside Next, or Next on its own row
 * below. The stage picks the first that fits its height (see PhoneChords).
 */
export function nowFitCandidates(text: string, innerPx: number, nextPx: number, sizes: readonly number[] = NOW_SIZES): NowFit[] {
  const room = innerPx - (nextPx > 0 ? nextPx + NOW_NEXT_GAP_PX : 0);
  const w = (t: string, px: number) => nameWidthPx(t, px, NOW_WIDTH_FACTOR);
  const slash = text.indexOf('/');
  const split = slash > 0 ? [text.slice(0, slash), text.slice(slash)] : null;
  const out: NowFit[] = [];
  const rw = (t: string, px: number) => raisedWidthPx(t, px, NOW_WIDTH_FACTOR);
  const raisable = splitRaised(text) !== null;
  for (const px of sizes) {
    // The plain candidates, exactly as before #993 (so the stage's plain pass
    // sees every layout it saw then, and no name can get smaller) ...
    const one = w(text, px) <= room;
    if (one) out.push({ px, lines: [text], nextBelow: false, how: `one-line-${px}` });
    else if (split && Math.max(...split.map((l) => w(l, px))) <= room) out.push({ px, lines: split, nextBelow: false, how: `two-line-${px}` });
    const below = nextPx > 0 && w(text, px) <= innerPx;
    if (below) out.push({ px, lines: [text], nextBelow: true, how: `next-below-${px}` });
    else if (nextPx > 0 && split && Math.max(...split.map((l) => w(l, px))) <= innerPx) out.push({ px, lines: split, nextBelow: true, how: `next-below-two-line-${px}` });
    // ... then, as extra candidates only, the raised form where the one-line name does not fit.
    if (raisable && !one && rw(text, px) <= room) out.push({ px, lines: [text], nextBelow: false, how: `raised-${px}`, raised: true });
    if (raisable && nextPx > 0 && !below && rw(text, px) <= innerPx) out.push({ px, lines: [text], nextBelow: true, how: `next-below-raised-${px}`, raised: true });
  }
  // No plain candidate at all: the fallback, as before #993 (raised ones stay extras).
  if (!out.some((c) => !c.raised)) out.push(fitNowName(text, innerPx, nextPx, sizes));
  return out;
}


/**
 * The stage's choice between plain and raised layouts (#993 PR-26), given its
 * own height search: `search(big, raised)` returns the first layout with Now
 * >= 72 (big) or < 72 that fits, among the plain candidates, or among the
 * raised ones only when `raised`;
 * `fallback()` is the least-height plain layout when nothing fits. Plain
 * always comes first, so Now is never smaller than before #993:
 * >= 72 plain, then >= 72 raised; under 72 the plain pick stands unless a
 * raised one is strictly larger; with nothing that fits, a raised layout that
 * fits wins only when its Now is at least the fallback's.
 */
export function chooseNowLayout<T extends { fit: { px: number } }>(
  search: (big: boolean, raised: boolean) => T | null,
  fallback: () => T | null,
): T | null {
  const big = search(true, false) ?? search(true, true);
  if (big) return big;
  const plain = search(false, false);
  const raised = search(false, true);
  if (plain) return raised && raised.fit.px > plain.fit.px ? raised : plain;
  const best = fallback();
  if (raised && (!best || raised.fit.px >= best.fit.px)) return raised;
  return best;
}
