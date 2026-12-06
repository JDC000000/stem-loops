// Per-IP-hash and per-user limiter for POST /api/events (practice events, KPI board).
//
// The same design as lib/read-rate-limit.ts (QA track B, B-11): an in-process fixed window
// that runs BEFORE the database is touched, and adds no write of its own (the DB-backed
// rollingWindowAdmission INSERTs a row per request, which would double the writes of a
// route that exists to write one row per event). It is a per-INSTANCE cap: on Vercel several
// instances can each admit the limit, so it bounds one client's rate per instance.
//
// Two windows, both must admit:
//   • ip:<hash>   every caller, signed in or not (the session cookie is attacker-controlled,
//                 so a signed-in caller is never exempt from the IP cap);
//   • user:<id>   signed-in callers, from the server session only.
// The page sends a beacon every 30 s at most plus one when it is hidden or goes away (only
// when events are waiting), so a tab is ~2-3 per minute. 30 per IP per minute leaves room for
// several tabs and a shared NAT; 12 per user per minute for several tabs of one account. The
// IP window is checked first, before the route reads the session (so a refused POST adds no
// getUser call of its own; the site middleware still refreshes a session cookie on every
// request, as for every route); then the user window.
//
// Pure and import-free so route tests can load it through a data-URL transpile.

export const EVENTS_WINDOW_MS = 60_000;
export const EVENTS_IP_LIMIT = 30;
export const EVENTS_USER_LIMIT = 12;
// Bound memory under a flood of distinct keys (the read limiter's rule).
const MAX_KEYS = 10_000;

type Window = { start: number; count: number };
const windows = new Map<string, Window>();

function prune(now: number): void {
  windows.forEach((w, k) => {
    if (now - w.start >= EVENTS_WINDOW_MS) windows.delete(k);
  });
  while (windows.size >= MAX_KEYS) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) break;
    windows.delete(oldest);
  }
}

function admit(key: string, limit: number, now: number): boolean {
  let w = windows.get(key);
  if (!w || now - w.start >= EVENTS_WINDOW_MS) {
    if (!w && windows.size >= MAX_KEYS) prune(now);
    w = { start: now, count: 0 };
    windows.delete(key);
    windows.set(key, w);
  }
  if (w.count >= limit) return false;
  w.count += 1;
  return true;
}

/** True when this POST is admitted (and counted) for its IP hash. Checked before the session read. */
export function admitEventsIp(ipHash: string, now: number = Date.now()): boolean {
  return admit(`ip:${ipHash}`, EVENTS_IP_LIMIT, now);
}

/** True when this POST is admitted (and counted) for its signed-in user (id from the session). */
export function admitEventsUser(userId: string, now: number = Date.now()): boolean {
  return admit(`user:${userId}`, EVENTS_USER_LIMIT, now);
}

/** Test hook: forget every window. */
export function _resetEventsWindows(): void {
  windows.clear();
}
