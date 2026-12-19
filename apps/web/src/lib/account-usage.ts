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
// next UTC month. That holds ONLY where the gate treats a stale row as fresh, which is the Free
// plan (checkMonthlyQuota / the free branch of enforceEntitlement). A Pro or Studio subscriber
// inside the 7-day past_due grace still has a stale row (the webhook leaves it alone) and the PAID
// gate tests the STORED count (`jobs_used < jobs_quota`, no isPeriodStale), so someone who used the
// whole allowance is refused: that row must read "50 of 50", with no reset date (the stored date
// is in the past and the roll is not coming). So `planCode` decides, and only 'free' rolls; any
// other value (paid, or unknown) shows the stored count and drops the date: true, or left off.
// The one exception to "shown the way the next song will find it": a stale PAID row UNDER quota
// ("37 of 50"). The paid gate lets that song in and bumpJobsUsed rolls the row to 1, so the
// line understates what is left; it is kept because it is what the paid gate reads and errs
// towards less, never more (R3 advisory, decided in the PR body).
// A period that has not ended is shown as stored (Pro / Studio / trial: the webhook writes a new
// period and zeroes jobs_used together).
//
// THE DATE IS THE USER'S OWN. The reset instant is stored in UTC ("2026-12-01T00:00Z" is the evening of 30 Nov
// in Vancouver), so the page shows the sentence without a date and the browser adds
// "· resets <date>" in its own time zone (components/UsageLine.tsx).
//
// No "(unlimited)" branch (#210): migration 034 gives every plan a real monthly number (5 / 50 /
// 150), so no plan reaches the 100000 sentinel and that branch could only ever lie.
//
// A PERIOD LONGER THAN A MONTH (yearly Pro, 29B) is metered in monthly windows from
// period_start (lib/billing/entitlements.ts longPeriodWindow): it resets at the end of the current
// window, not at period_end, and a window that has ended is shown as the next song will find it
// (0 used; rollPeriodIfStale resets it in the jobs tx). Monthly and Free rows never match.
//
// Pure and dependency-free so test/account-usage.test.mjs can load it directly. That is why
// addMonthsUTC / longPeriodWindow below are a COPY of entitlements.ts's (which imports the db);
// test/annual-allowance-window.test.mjs asserts the two copies are the same text.

export type UsageParts = { used: number; quota: number | null; resetsAt: string | null };

/** First instant of the next calendar month in UTC, after `now`: where the next roll lands. */
export function nextPeriodStart(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

export const LONG_PERIOD_SLACK_MS = 7 * 24 * 3600 * 1000;

/** `t` plus `n` calendar months in UTC, the day clamped to the target month's last day. */
export function addMonthsUTC(t: number, n: number): number {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** The monthly allowance window that holds `now`, for a CURRENT period longer than a month;
 *  null for every other row (monthly, Free, ended, missing or unparseable), whose allowance
 *  window is the stored period itself. `rolled` is true when `now` is past the stored window
 *  (period_start + 1 month <= now): the stored jobs_used belongs to an earlier window and
 *  rollPeriodIfStale() resets it, in the jobs-insert tx, downstream of every gate. `start` is
 *  the window start the roll writes; `end` is when that window's allowance resets. */
export function longPeriodWindow(
  periodStart: string | Date | null | undefined,
  periodEnd: string | Date | null | undefined,
  now: number = Date.now(),
): { start: number; end: number; rolled: boolean } | null {
  const start = periodStart == null ? NaN : new Date(periodStart).getTime();
  const end = periodEnd == null ? NaN : new Date(periodEnd).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > now)) return null;
  if (!(end > addMonthsUTC(start, 1) + LONG_PERIOD_SLACK_MS)) return null;
  let k = 0;
  while (k < 1200 && addMonthsUTC(start, k + 1) <= now) k++;
  const s = addMonthsUTC(start, k);
  const windowEnd = end > addMonthsUTC(s, 1) + LONG_PERIOD_SLACK_MS ? addMonthsUTC(s, 1) : end;
  return { start: s, end: windowEnd, rolled: k > 0 };
}

/** What the plan section should say, given the stored row, the clock and the EFFECTIVE plan
 *  (`plan_code` of GET /api/entitlements, which is the plan the gates enforce). `periodStart`
 *  matters only for a period longer than a month (see longPeriodWindow). */
export function usageParts(
  used: number | null | undefined,
  quota: number | null | undefined,
  periodEnd: string | null | undefined,
  planCode: string | null | undefined,
  now: number = Date.now(),
  periodStart: string | null | undefined = null,
): UsageParts {
  const q = typeof quota === 'number' ? quota : null;
  const end = periodEnd ? Date.parse(periodEnd) : NaN;
  if (!Number.isFinite(end)) return { used: used ?? 0, quota: q, resetsAt: null };
  // Same test as isPeriodStale(): the boundary instant itself is already a new period. Only Free's
  // gate treats it so; a stale paid row is enforced as stored, so it is shown as stored, undated.
  if (end <= now) {
    if (planCode !== 'free') return { used: used ?? 0, quota: q, resetsAt: null };
    return { used: 0, quota: q, resetsAt: nextPeriodStart(now) };
  }
  const w = longPeriodWindow(periodStart, periodEnd, now);
  if (w) return { used: w.rolled ? 0 : used ?? 0, quota: q, resetsAt: new Date(w.end).toISOString() };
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
  opts: { now?: number; timeZone?: string; planCode?: string | null; periodStart?: string | null } = {},
): string {
  const p = usageParts(used, quota, periodEnd, opts.planCode, opts.now, opts.periodStart);
  return usageHead(p) + resetsClause(p.resetsAt, opts.timeZone);
}
