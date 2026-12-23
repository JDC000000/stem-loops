// Per-user limiter for PUT / DELETE /api/jobs/:id/part-fixes (one-tap part names).
//
// The design of lib/read-rate-limit.ts (QA track B, B-11): an in-process fixed window that runs
// BEFORE the database is touched and adds no write of its own. It is a per-INSTANCE cap. The
// key is the user id from the server session, so it is never client-controlled.
//
// A song has at most 60 parts (MAX_SONG_PARTS), and the player sends one request per part when
// names move from a device to the account, or after "Rename parts". 120 a minute lets a whole
// song through twice; a refused name stays on the device and is sent later.
//
// Pure and import-free so route tests can load it through a data-URL transpile.

export const PART_FIX_WINDOW_MS = 60_000;
export const PART_FIX_WRITE_LIMIT = 120;
// Bound memory under a flood of distinct keys (the read limiter's rule).
export const PART_FIX_MAX_KEYS = 10_000;

type Window = { start: number; count: number };
const windows = new Map<string, Window>();

function prune(now: number): void {
  windows.forEach((w, k) => {
    if (now - w.start >= PART_FIX_WINDOW_MS) windows.delete(k);
  });
  while (windows.size >= PART_FIX_MAX_KEYS) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) break;
    windows.delete(oldest);
  }
}

/** True when this write is admitted (and counted); false when the user is over the limit. */
export function admitPartFixWrite(userId: string, now: number = Date.now()): boolean {
  let w = windows.get(userId);
  if (!w || now - w.start >= PART_FIX_WINDOW_MS) {
    if (!w && windows.size >= PART_FIX_MAX_KEYS) prune(now);
    w = { start: now, count: 0 };
    windows.delete(userId);
    windows.set(userId, w);
  }
  if (w.count >= PART_FIX_WRITE_LIMIT) return false;
  w.count += 1;
  return true;
}

/** Test hook: how many users are held in memory. */
export const _partFixWindowCount = (): number => windows.size;

/** Test hook: forget every window. */
export function _resetPartFixWindows(): void {
  windows.clear();
}
