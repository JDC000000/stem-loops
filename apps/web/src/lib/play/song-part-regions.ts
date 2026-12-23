/**
 * The player's sections from the song's detected parts (lib/song-parts.ts).
 *
 * Relative imports WITH the .ts extension: node:test loads this file directly.
 */
import { parseSongParts } from '../song-parts.ts';
import { maxPartSec, splitAtCuts } from './sections.ts';
import type { LoopRegion } from './types.ts';

/**
 * Neighbouring parts with one name become one part (the detector cuts a long chorus every few
 * bars), scored by the time-weighted mean of their confidences.
 */
function joinSameName(regions: readonly Required<Omit<LoopRegion, 'name'>>[]): Required<Omit<LoopRegion, 'name'>>[] {
  const out: Required<Omit<LoopRegion, 'name'>>[] = [];
  for (const r of regions) {
    const last = out[out.length - 1];
    if (last?.label !== r.label) {
      out.push(r);
      continue;
    }
    const a = last.endSec - last.startSec;
    const b = r.endSec - r.startSec;
    const confidence = (last.confidence * a + r.confidence * b) / (a + b);
    out[out.length - 1] = { ...last, endSec: r.endSec, confidence };
  }
  return out;
}

/**
 * The player's sections from the detected parts, clamped to the track; null when there are none.
 * A joined part longer than the player's limit (sections.ts R10) is split again, only where the
 * detector had cut it.
 */
export function songPartRegions(
  raw: unknown,
  durationSec?: number,
  bpm?: number | string | null,
): LoopRegion[] | null {
  const parts = parseSongParts(raw);
  if (!parts) return null;
  const cap = durationSec && durationSec > 0 ? durationSec : Infinity;
  const regions = parts
    .filter((p) => p.start_sec < cap)
    .map((p) => ({ startSec: p.start_sec, endSec: Math.min(p.end_sec, cap), label: p.label, confidence: p.confidence, detected: true }));
  if (regions.length === 0) return null;
  const maxSec = maxPartSec(bpm == null ? null : Number(bpm));
  const cuts = regions.map((r) => r.startSec);
  return joinSameName(regions).flatMap((r) => {
    const edges = splitAtCuts(r.startSec, r.endSec, cuts, maxSec);
    return edges.slice(1).map((endSec, i) => ({ ...r, startSec: edges[i], endSec }));
  });
}
