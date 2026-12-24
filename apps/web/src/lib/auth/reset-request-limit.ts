// Limits for POST /api/auth/reset-password-request (issue #662).
//
// Same shape as lib/auth/resend-limit.ts, with its OWN maps so a reset request and a resend
// request never share a budget. Two fixed windows, in process, checked AFTER the same-origin
// guard and BEFORE the body is parsed or Supabase is called:
//
//   • per client IP: RESET_IP_LIMIT requests per RESET_IP_WINDOW_MS. Over it the route answers
//     429. That says nothing about any address, so it is not an enumeration oracle.
//   • per address (trimmed, lower-cased): one send per RESET_EMAIL_WINDOW_MS. Over it the route
//     answers the SAME 200 { ok: true } as a send and calls Supabase not at all.
//
// Per INSTANCE (see #495): several Vercel instances can each admit the limit; a platform rule
// (Vercel WAF) is the global fix.
//
// Pure and import-free so the route test can load it through a data-URL transpile.

export const RESET_IP_WINDOW_MS = 10 * 60_000;
export const RESET_IP_LIMIT = 5;
export const RESET_EMAIL_WINDOW_MS = 60_000;
export const RESET_MAX_KEYS = 10_000;

type Window = { start: number; count: number };
const ipWindows = new Map<string, Window>();
const emailSent = new Map<string, number>();

function bound<V>(m: Map<string, V>): void {
  while (m.size >= RESET_MAX_KEYS) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

/** True when this IP may make another request now (and counts it); false when over the limit. */
export function admitResetIp(ip: string, now: number = Date.now()): boolean {
  let w = ipWindows.get(ip);
  if (!w || now - w.start >= RESET_IP_WINDOW_MS) {
    if (!w) bound(ipWindows);
    w = { start: now, count: 0 };
    ipWindows.delete(ip);
    ipWindows.set(ip, w);
  }
  if (w.count >= RESET_IP_LIMIT) return false;
  w.count += 1;
  return true;
}

/** Seconds until this IP's window resets (for Retry-After). */
export function resetIpRetryAfterSec(ip: string, now: number = Date.now()): number {
  const w = ipWindows.get(ip);
  if (!w) return 1;
  return Math.max(1, Math.ceil((w.start + RESET_IP_WINDOW_MS - now) / 1000));
}

/** True when a mail may go to this address now (and records it); false inside its window. */
export function admitResetEmail(email: string, now: number = Date.now()): boolean {
  const key = email.trim().toLowerCase();
  const last = emailSent.get(key);
  if (last !== undefined && now - last < RESET_EMAIL_WINDOW_MS && now >= last) return false;
  if (last === undefined) bound(emailSent);
  emailSent.delete(key);
  emailSent.set(key, now);
  return true;
}

/** Reopen the window admitResetEmail() just took, when the bot check was refused and nothing was sent. */
export function releaseResetEmail(email: string): void {
  emailSent.delete(email.trim().toLowerCase());
}

/** Test hook: forget every window. */
export function _resetResetRequestLimits(): void {
  ipWindows.clear();
  emailSent.clear();
}
