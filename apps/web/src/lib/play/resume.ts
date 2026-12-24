/**
 * "Continue where you stopped": the start of the section you were last in, per song, in this browser.
 *
 * Written by the player on a pause, on leaving and at each section change; read by the player when the
 * song opens and by the home page's card. A section start, not the exact second: you come in on a bar
 * line. Nothing is kept for the first section (that is the beginning), and it is cleared when the song
 * ends. It never leaves the browser, and signing out clears it (lib/forget-local-state.ts).
 */
export const RESUME_KEY = 'sl.play.resume.v1';
/** Songs remembered; the oldest go first. */
export const RESUME_MAX = 200;

export interface ResumePoint {
  readonly atSec: number;
  /** The section's name as it was on screen, for the home page. */
  readonly name: string;
}

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };
type Stored = Record<string, { at: number; name: string; saved: number }>;

const browserStore = (): KV | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // blocked storage
  }
};

function readAll(store: KV | null): Stored {
  try {
    const v = JSON.parse(store?.getItem(RESUME_KEY) ?? 'null') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const ok = Object.entries(v as Record<string, Partial<Stored[string]> | null>).filter(
      ([, p]) => !!p && Number.isFinite(p.at) && (p.at as number) > 0 && typeof p.name === 'string' && Number.isFinite(p.saved),
    );
    return Object.fromEntries(ok) as Stored;
  } catch {
    return {};
  }
}

export function readResume(jobId: string, store: KV | null = browserStore()): ResumePoint | null {
  const p = readAll(store)[jobId];
  return p ? { atSec: p.at, name: p.name } : null;
}

/** Remember the place; `null`, or the very start, forgets it. */
export function writeResume(jobId: string, point: ResumePoint | null, store: KV | null = browserStore(), nowMs: number = Date.now()): void {
  if (!store) return;
  try {
    const all = readAll(store);
    const was = all[jobId];
    if (point && point.atSec > 0) {
      if (was?.at === point.atSec && was.name === point.name) return;
      all[jobId] = { at: point.atSec, name: point.name, saved: nowMs };
    } else {
      if (!was) return;
      delete all[jobId];
    }
    const kept = Object.entries(all).sort((a, b) => b[1].saved - a[1].saved).slice(0, RESUME_MAX);
    store.setItem(RESUME_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* full or blocked storage: the song opens at its start, as before */
  }
}
