// The /account plan section's usage line (design audit #10): "3 of 5 monthly songs used · resets
// 2026-12-01". It replaced "Period ends: … · Monthly allowance used: 3 of 5", which was billing
// vocabulary.
//
// TRUE FOR A CREDIT BUYER. `jobs_used` counts units of the MONTHLY ALLOWANCE spent, and since #233
// a credit-funded upload does not spend one, so for someone who only uses credits the numerator
// stays 0 however many songs they add. "monthly songs used" says exactly that (the songs the
// monthly allowance paid for), where "songs this month" would lie to the users who paid. Credits
// spent are shown in the Credits section. `jobs_used` is NOT renamed on the wire: it is a public
// field of GET /api/entitlements.
//
// TRUE WHEN THE STORED PERIOD HAS ENDED. The period only rolls forward inside a job INSERT
// (lib/billing/rate-limit.ts rollPeriodIfStale / bumpJobsUsed), so a user who opens /account after
// their period ended and before their next song reads the OLD row: last month's count and a reset
// date in the past. The gates treat that row as fresh (isPeriodStale: `period_end <= now`), and
// the next song starts a calendar month (date_trunc('month', now()), the DB's UTC) at 1 used. So a
// stale row is shown the way the next song will find it: 0 used, resetting at the start of the
// next UTC month. This holds for Free, for a past_due subscriber inside grace (the webhook leaves
// the row alone) and for anyone whose period lapsed. A period that has not ended is shown as
// stored (Pro / Studio / trial: the webhook writes a new period and zeroes jobs_used together).
//
// THE DATE IS THE USER'S OWN. The reset instant is stored in UTC ("2026-12-01T00:00Z" is 30 Nov
// 16:00 in Vancouver), so the page shows the sentence without a date and the browser adds
// "· resets <date>" in its own time zone (components/UsageLine.tsx).
//
// No "(unlimited)" branch (#210): migration 034 gives every plan a real monthly number (5 / 50 /
// 150), so no plan reaches the 100000 sentinel and that branch could only ever lie.
//
// Pure and dependency-free so test/account-usage.test.mjs can load it directly.

export type UsageParts = { used: number; quota: number | null; resetsAt: string | null };

/** First instant of the next calendar month in UTC, after `now`: where the next roll lands. */
export function nextPeriodStart(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

/** What the plan section should say, given the stored row and the clock. */
export function usageParts(
  used: number | null | undefined,
  quota: number | null | undefined,
  periodEnd: string | null | undefined,
  now: number = Date.now(),
): UsageParts {
  const q = typeof quota === 'number' ? quota : null;
  const end = periodEnd ? Date.parse(periodEnd) : NaN;
  if (!Number.isFinite(end)) return { used: used ?? 0, quota: q, resetsAt: null };
  // Same test as isPeriodStale(): the boundary instant itself is already a new period.
  if (end <= now) return { used: 0, quota: q, resetsAt: nextPeriodStart(now) };
  return { used: used ?? 0, quota: q, resetsAt: new Date(end).toISOString() };
}

/** "3 of 5 monthly songs used" (no "of N" when the quota is unknown). */
export function usageHead(p: Pick<UsageParts, 'used' | 'quota'>): string {
  return p.quota === null ? `${p.used} monthly songs used` : `${p.used} of ${p.quota} monthly songs used`;
}

/** "2026-11-30": the calendar date of an instant in `timeZone` (the runtime's own when omitted). */
export function localDate(iso: string, timeZone?: string): string | null {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(t);
}

/** " · resets 2026-11-30", or "" when there is no date. */
export function resetsClause(resetsAt: string | null, timeZone?: string): string {
  const date = resetsAt ? localDate(resetsAt, timeZone) : null;
  return date ? ` · resets ${date}` : '';
}

/** The whole line, in one string (the page renders head and clause separately). */
export function usageLine(
  used: number | null | undefined,
  quota: number | null | undefined,
  periodEnd: string | null | undefined,
  opts: { now?: number; timeZone?: string } = {},
): string {
  const p = usageParts(used, quota, periodEnd, opts.now);
  return usageHead(p) + resetsClause(p.resetsAt, opts.timeZone);
}
