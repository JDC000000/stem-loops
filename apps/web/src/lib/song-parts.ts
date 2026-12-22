/**
 * The song's detected parts (verse, chorus, solo, breakdown...), as the worker records them.
 *
 * The worker writes them on the `extracting` / `completed` job event (worker/structure/parts.py):
 *
 *     job_events.detail.song_parts = [{"start_sec": 0, "end_sec": 14.1, "label": "intro", "confidence": 0.91}, ...]
 *
 * GET /api/jobs/:id exposes that list as `song_parts` and nothing else from the event: `detail`
 * can carry `cost_usd`, which is never sent to the browser. Songs made before the worker
 * detected parts have none, and the player then derives its sections from the loop rows.
 *
 * Relative imports WITH the .ts extension: node:test loads this file directly.
 */
import type { LoopRegion } from './play/types.ts';

export interface SongPart {
  readonly start_sec: number;
  readonly end_sec: number;
  readonly label: string;
  /** How sure the worker is of `label`, 0..1. */
  readonly confidence: number;
}

/** More parts than any real song has; a longer list is not trusted. */
export const MAX_SONG_PARTS = 60;

/** Neighbouring parts must meet within this many seconds. */
const JOIN_SEC = 0.05;

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePart(raw: unknown): SongPart | null {
  if (!raw || typeof raw !== 'object') return null;
  const { start_sec, end_sec, label, confidence } = raw as Record<string, unknown>;
  if (!isNumber(start_sec) || !isNumber(end_sec) || !isNumber(confidence) || typeof label !== 'string') return null;
  if (start_sec < 0 || end_sec <= start_sec || confidence < 0 || confidence > 1) return null;
  return { start_sec, end_sec, label, confidence };
}

/**
 * A stored or received list, or null unless every entry is valid and each part starts where the
 * one before it ends. One bad entry rejects the list: the loop-row sections are the better guess.
 */
export function parseSongParts(raw: unknown): SongPart[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SONG_PARTS) return null;
  const parts: SongPart[] = [];
  for (const item of raw) {
    const part = parsePart(item);
    const prev = parts[parts.length - 1];
    if (!part || (prev && Math.abs(part.start_sec - prev.end_sec) > JOIN_SEC)) return null;
    parts.push(part);
  }
  return parts;
}

interface EventLike {
  stage?: unknown;
  phase?: unknown;
  detail?: unknown;
}

/** The parts on a job's LAST `extracting`/`completed` event (a re-run writes a fresh one). */
export function songPartsFromEvents(events: readonly EventLike[]): SongPart[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.stage !== 'extracting' || e.phase !== 'completed') continue;
    if (!e.detail || typeof e.detail !== 'object') return null;
    return parseSongParts((e.detail as Record<string, unknown>).song_parts);
  }
  return null;
}

/** The player's sections from the detected parts, clamped to the track; null when there are none. */
export function songPartRegions(raw: unknown, durationSec?: number): LoopRegion[] | null {
  const parts = parseSongParts(raw);
  if (!parts) return null;
  const cap = isNumber(durationSec) && durationSec > 0 ? durationSec : Infinity;
  const regions = parts
    .filter((p) => p.start_sec < cap)
    .map((p) => ({ startSec: p.start_sec, endSec: Math.min(p.end_sec, cap), label: p.label, confidence: p.confidence }));
  return regions.length > 0 ? regions : null;
}
