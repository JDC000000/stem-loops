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
 * True only when `email` is on the allowlist. Comparison is exact after trim + lower-case
 * (no prefix, suffix or domain matching). `raw` defaults to the live env value, read at call
 * time (never at module load: `next build` has no runtime env).
 */
export function isAdminEmail(
  email: string | null | undefined,
  raw: string | undefined = process.env[ADMIN_EMAILS_ENV],
): boolean {
  if (typeof email !== 'string') return false;
  const want = email.trim().toLowerCase();
  if (!want) return false;
  return parseAdminEmails(raw).includes(want);
}
