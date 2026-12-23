// "Emails about your songs": the user's on/off switch for the lifecycle emails (29B,
// migration 052, users.lifecycle_emails_off_at). NULL = on; a timestamp = off since then.
//
// WHO WRITES: PATCH /api/users/me/lifecycle-emails (signed in, same-origin), own row only.
// WHO READS:  the recipient SQL in lib/emails/lifecycle.ts (skips every opted-out user inside
//             the statement that picks recipients) and the Account page (this module).
//
// HOW A USER TURNS THEM OFF: every lifecycle email carries a plain link to
// LIFECYCLE_EMAILS_SETTING_PATH (templates/shared.ts, /account#emails). The Account page needs
// a sign-in; the email says so. No token, no new secret: a one-click (RFC 8058 List-Unsubscribe-Post) link would need
// a signing key of its own, which is a follow-up (see the s29b unsubscribe report).
//
// BEFORE MIGRATION 052: the column is missing (Postgres 42703). The recipient SQL then fails and
// nothing is sent (fails closed); the Account page shows the setting as not available yet; the
// route answers 503.

import { db } from '@/lib/db';

/** The DOM id of the Account page section the emails link to (LIFECYCLE_EMAILS_SETTING_PATH in
 *  templates/shared.ts is `/account#` + this; a test pins the two together). */
export const LIFECYCLE_EMAILS_SECTION_ID = 'emails';

/** Postgres undefined_column: migration 052 not applied yet. */
export const UNDEFINED_COLUMN = '42703';

/** $1 user id. One row (`off`) for a live account, none for a missing or deleted one. */
export const LIFECYCLE_EMAILS_READ_SQL =
  'SELECT lifecycle_emails_off_at IS NOT NULL AS off FROM public.users WHERE id = $1 AND deleted_at IS NULL';

/**
 * $1 user id, $2 true = turn emails ON (clear), false = turn them OFF (stamp; an existing stamp
 * is kept, so repeating "off" does not move the date). Own live row only. Returns `off`.
 */
export const LIFECYCLE_EMAILS_SET_SQL =
  'UPDATE public.users SET lifecycle_emails_off_at = ' +
  'CASE WHEN $2::boolean THEN NULL ELSE COALESCE(lifecycle_emails_off_at, now()) END ' +
  'WHERE id = $1 AND deleted_at IS NULL ' +
  'RETURNING lifecycle_emails_off_at IS NOT NULL AS off';

export type LifecycleEmailsSetting = 'on' | 'off' | 'unavailable';

export function isUndefinedColumn(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === UNDEFINED_COLUMN;
}

/** The Account page's view of the switch. Any read failure is 'unavailable' (never a guess). */
export async function readLifecycleEmailsSetting(userId: string): Promise<LifecycleEmailsSetting> {
  try {
    const res = await db.query<{ off: boolean }>(LIFECYCLE_EMAILS_READ_SQL, [userId]);
    const row = res.rows[0];
    if (!row) return 'unavailable';
    return row.off ? 'off' : 'on';
  } catch (err) {
    if (!isUndefinedColumn(err)) {
      console.warn('[emails] read lifecycle setting failed:', err instanceof Error ? err.message : err);
    }
    return 'unavailable';
  }
}
