// When a cancelled plan ends, for /account. Until then the plan works as before, so the page must say
// that it ends instead of promising a reset.
import { db } from '@/lib/db';
import { PAST_DUE_GRACE_MS } from '@/lib/billing/entitlements';
import { billingProviderName } from '@/lib/billing/portal-eligibility';

/** The end of the user's plan (ISO), or null: it renews, there is none, or the read failed. A second
 *  running plan that renews means nothing ends. After a failed payment the plan stops with its grace
 *  (effectivePlanCode), not with the unpaid period Stripe has already begun. */
export async function planEndsAt(
  userId: string,
  provider: string = billingProviderName(),
): Promise<string | null> {
  try {
    const res = await db.query<{ ends_at: Date | string | null }>(
      `SELECT CASE WHEN bool_and(cancel_at_period_end) THEN max(ends_at) END AS ends_at
         FROM (SELECT cancel_at_period_end,
                      CASE WHEN status = 'past_due'
                           THEN current_period_start + $3::double precision * interval '1 millisecond'
                           ELSE current_period_end END AS ends_at
                 FROM subscriptions
                WHERE user_id = $1 AND provider = $2
                  AND status IN ('active', 'trialing', 'past_due')) s
        WHERE ends_at > now()`,
      [userId, provider, PAST_DUE_GRACE_MS],
    );
    const at = res.rows[0]?.ends_at;
    return at ? new Date(at).toISOString() : null;
  } catch {
    return null;
  }
}
