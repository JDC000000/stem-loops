// The /account plan section's usage line (design audit #10): "3 of 5 monthly songs used · resets
// 2026-12-01". It replaced "Period ends: … · Monthly allowance used: 3 of 5", which was billing
// vocabulary.
//
// It is still TRUE for a credit buyer. `jobs_used` counts units of the MONTHLY ALLOWANCE spent,
// and since #233 a credit-funded upload does not spend one, so for someone who only uses credits
// the numerator stays 0 however many songs they add. "monthly songs used" says exactly that (the
// songs the monthly allowance paid for), where "songs this month" would lie to the users who paid.
// Credits spent are shown in the Credits section. `jobs_used` is NOT renamed on the wire: it is a
// public field of GET /api/entitlements.
//
// No "(unlimited)" branch (#210): migration 034 gives every plan a real monthly number (5 / 50 /
// 150), so no plan reaches the 100000 sentinel and that branch could only ever lie.
//
// Pure and dependency-free so test/account-usage.test.mjs can load it directly.

/** "2026-12-01" from an ISO timestamp, or null when there is no usable date. */
export function usageDate(d?: string | null): string | null {
  if (!d) return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
}

export function usageLine(used: number | null | undefined, quota: number | null | undefined, periodEnd?: string | null): string {
  const n = used ?? 0;
  const head = typeof quota === 'number' ? `${n} of ${quota} monthly songs used` : `${n} monthly songs used`;
  const date = usageDate(periodEnd);
  return date ? `${head} · resets ${date}` : head;
}
