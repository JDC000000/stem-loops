// Who may set a new password (issue #722). Pure and import-free so the route
// tests load it as-is (data-URL transpile) and a test can inject the clock.
//
// The rule: a password change is accepted ONLY when
//   (a) the session came from a password-recovery email link, or
//   (b) the user's most recent sign-in is fresh (15 minutes or less old).
// Everything else is told to ask for a reset email.
//
// Input is the `amr` claim of a VERIFIED access token (Supabase
// `auth.getClaims()`): a list of `{ method, timestamp }` entries, one per
// sign-in the session has been through, `timestamp` in epoch SECONDS. Callers
// must never feed this user_metadata or an unverified cookie. Anything that is
// not a well-formed entry is ignored, so a missing or garbled claim yields
// "not allowed" (fails closed).

/** How recent the latest sign-in must be, in milliseconds (inclusive). */
export const FRESH_SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

/**
 * `amr` methods that mean "this session began from a password-reset email". Not 'otp': that is what
 * /auth/confirm (a sign-up link) gives, and it must not open a password change days later. A fresh
 * 'otp' session still has the 15 minutes.
 */
export const RECOVERY_LINK_METHODS: readonly string[] = ['recovery'];

/** Fixed copy for the 403, shared by the route and the page. */
export const RECENT_SIGN_IN_REQUIRED = 'RECENT_SIGN_IN_REQUIRED';
export const RECENT_SIGN_IN_MESSAGE =
  'To change your password, use a reset link from your email, or sign in again first.';
export const RECENT_SIGN_IN_PAGE_NOTE =
  'You signed in a while ago. For your security, we email a reset link before a password can be changed.';

/** Account deletion's 403 (code RECENT_SIGN_IN_REQUIRED too) and the note on /account/delete. */
export const DELETE_SIGN_IN_MESSAGE = 'You signed in a while ago. For your security, sign in again before you delete your account.';

export type PasswordChangeDecision =
  | { allowed: true; via: 'recovery-link' | 'fresh-sign-in' }
  | { allowed: false };

type Entry = { method: string; timestamp: number };

function wellFormed(raw: unknown): Entry | null {
  if (!raw || typeof raw !== 'object') return null;
  const { method, timestamp } = raw as { method?: unknown; timestamp?: unknown };
  if (typeof method !== 'string') return null;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
  return { method, timestamp };
}

/** "Most recent sign-in" = the entries sharing the largest timestamp; null when there are none. */
function latestSignIn(amr: unknown): { ts: number; entries: Entry[] } | null {
  if (!Array.isArray(amr)) return null;
  const entries = amr.map(wellFormed).filter((e): e is Entry => e !== null);
  if (entries.length === 0) return null;
  const ts = Math.max(...entries.map((e) => e.timestamp));
  return { ts, entries: entries.filter((e) => e.timestamp === ts) };
}

const isFresh = (ts: number, nowMs: number) => nowMs - ts * 1000 <= FRESH_SIGN_IN_WINDOW_MS;

/**
 * True when the most recent sign-in, by any method (Google included), is inside the same 15
 * minutes. Account deletion uses this one: a session that began from a reset link keeps its
 * `recovery` entry for as long as it lives, so rule (a) above has no time limit.
 */
export function isRecentSignIn(amr: unknown, nowMs: number): boolean {
  const latest = latestSignIn(amr);
  return latest !== null && isFresh(latest.ts, nowMs);
}

export function evaluatePasswordChange(amr: unknown, nowMs: number): PasswordChangeDecision {
  const latest = latestSignIn(amr);
  if (!latest) return { allowed: false };

  if (latest.entries.some((e) => RECOVERY_LINK_METHODS.includes(e.method))) {
    return { allowed: true, via: 'recovery-link' };
  }
  if (isFresh(latest.ts, nowMs)) {
    return { allowed: true, via: 'fresh-sign-in' };
  }
  return { allowed: false };
}
