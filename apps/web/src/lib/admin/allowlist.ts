// Admin allowlist for the Jon-only pages (/admin/kpi).
//
// The allowlist is the server env var ADMIN_EMAILS: a comma- or whitespace-separated list of
// email addresses. It is NEVER given a value in this repo and NEVER hard-coded; Jon sets it
// in Vercel. Unset, blank or unparseable means NOBODY is an admin (fail closed): the admin
// pages answer 404 to everyone, Jon included, until the variable is set.
//
// Not NEXT_PUBLIC_: the list must never reach a browser bundle (test/admin-kpi-bundle.test.mjs).
// Pure and import-free so tests can load it directly.

/** The env var that holds the admin allowlist. */
export const ADMIN_EMAILS_ENV = 'ADMIN_EMAILS';

/** Lower-cased, trimmed, de-duplicated addresses from the raw env value. Empty when unset. */
export function parseAdminEmails(raw: string | undefined | null): string[] {
  if (typeof raw !== 'string') return [];
  const out = new Set<string>();
  for (const part of raw.split(/[\s,]+/)) {
    const e = part.trim().toLowerCase();
    // A bare token without "@" is a typo, never an address: it cannot match a verified email.
    if (e.includes('@')) out.add(e);
  }
  return Array.from(out);
}

/**
 * True only when `email` is on the allowlist `raw` (the ADMIN_EMAILS value; the caller passes
 * it, see isAdminAuthUser). Comparison is exact after trim + lower-case (no prefix, suffix or
 * domain matching).
 */
export function isAdminEmail(email: string | null | undefined, raw: string | undefined): boolean {
  if (typeof email !== 'string') return false;
  const want = email.trim().toLowerCase();
  if (!want) return false;
  return parseAdminEmails(raw).includes(want);
}

/**
 * The only fields of a VERIFIED Supabase auth user (from `auth.getUser()`) the gate reads.
 * `email` is the account's auth email, which the user cannot set without Supabase confirming
 * it; `user_metadata` (name, full_name, any "email" in it) is user-writable from the browser
 * and is NEVER consulted.
 */
export type AdminGateUser = { email?: unknown; email_confirmed_at?: unknown } | null | undefined;

/**
 * True only for a verified auth user whose email is CONFIRMED (`email_confirmed_at` set) and on
 * the allowlist. An unconfirmed address (no `email_confirmed_at`) never passes. That only means
 * "owns the address" while the project's Supabase "Confirm email" setting is ON (Jon confirmed
 * it ON in prod 2026-12-06; #651): with it OFF, GoTrue sets `email_confirmed_at` at sign-up, so
 * anyone could register a listed address that has no account yet and pass.
 *
 * DRIFT: src/middleware.ts keeps an import-free copy (`adminSessionAllowed`); the two are
 * compared over a matrix in test/admin-kpi-gate.test.mjs.
 */
export function isAdminAuthUser(
  user: AdminGateUser,
  // The live env value, read at call time (never at module load: `next build` has no runtime env).
  raw: string | undefined = process.env[ADMIN_EMAILS_ENV],
): boolean {
  if (!user) return false;
  const confirmed = user.email_confirmed_at;
  if (typeof confirmed !== 'string' || confirmed.trim() === '') return false;
  // isAdminEmail refuses anything that is not a string.
  return isAdminEmail(user.email as string | null | undefined, raw);
}
