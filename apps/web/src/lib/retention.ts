// Retention policy (Jon, 2026-11-15; Free 7 days from 2026-12-24, Jon 2026-12-22):
//   * Free, signed in: a song STARTED under its owner's account on or after FREE_7D_CUTOVER
//     is deleted FREE_RETENTION_HOURS (168 h = 7 days) after creation.
//   * Every job started without an account (and any song started before the cutover):
//     deleted 24 hours after creation. jobs.expires_at = created_at + 24h (migration 007).
//   * Pro and Studio: kept while the subscription is effective, plus 30 days' grace after
//     it stops being effective, then deleted the normal way. Users build a library.
// Enforced by the worker's retention sweep (apps/worker/src/worker/cleanup.py) using the
// SAME SQL expression as JOB_RETAINED_UNTIL_SQL below (pinned identical by
// apps/worker/tests/test_paid_retention.py). Keep these in sync with those.
// Erasable-syntax only (no enums/param-properties) so node's type-stripping can run its test.

/** The 24 h window: jobs.expires_at (migration 007), every job started without an account,
 *  and the CAP on every signed file link (presignTtlSec). Not the signed-in Free window. */
export const RETENTION_HOURS = 24;
export const RETENTION_MS = RETENTION_HOURS * 60 * 60 * 1000;
export const RETENTION_SEC = RETENTION_MS / 1000;

/** Signed-in Free songs started on or after FREE_7D_CUTOVER are kept 168 hours (7 days).
 *  Hours, not days: '168 hours' has no daylight-saving drift. A literal in the SQL below
 *  (string literals only, see the worker's test); pinned equal by retention.test.mjs. */
export const FREE_RETENTION_HOURS = 168;

/** Songs created before this instant keep the 24 h they were started under (they were
 *  promised 24 h). A literal in the SQL below; pinned equal by retention.test.mjs and to
 *  cleanup.py FREE_7D_CUTOVER by apps/worker/tests/test_paid_retention.py. */
export const FREE_7D_CUTOVER = '2026-12-24T00:00:00Z';

/** Days a Pro/Studio library is kept after the plan stops being effective. */
export const PAID_RETENTION_GRACE_DAYS = 30;

/**
 * When a job's retention REALLY ends: `jobs.expires_at` (24 h), pushed later by the owner's
 * Pro/Studio subscription or by the signed-in Free 7 days. A SQL scalar over the `jobs` row in scope (the query must read
 * `FROM jobs`, unaliased). Every job route gates on `${JOB_RETAINED_UNTIL_SQL} > now()` and
 * returns it AS expires_at, so the loops window and the signed-URL TTLs
 * all follow the same deadline the worker's sweep deletes on.
 *
 * paid_until per subscription (same semantics as effectivePlanCode in billing/entitlements.ts):
 *   active / trialing -> current_period_end; past_due -> current_period_start + 7 days
 *   (PAST_DUE_GRACE_MS); canceled / paused -> LEAST(current_period_end, updated_at), when it
 *   stopped; incomplete -> nothing. Then + 30 days. It applies only to an owned job created
 *   on or before paid_until (a job made after the plan ended is a Free job: the Free window),
 *   whose expires_at is still the untouched INSERT default (created_at + 24 h, exact: both
 *   defaults read one now()) — i.e. the job was STARTED under its owner's account. Account
 *   deletion (expires_at = created_at) and claim-jobs (expires_at + 1 µs; a job started
 *   without an account keeps its 24 h) both move a row off that default — and that is not
 *   an anonymised shell. NOTE: a later UPDATE of a canceled subscription row bumps
 *   updated_at, which can push LEAST(current_period_end, updated_at) later, up to
 *   current_period_end; bounded, never forever. Computed at read time: no webhook or backfill has to run for it.
 *
 * SIGNED-IN FREE 7 DAYS (Jon, 2026-12-22): a third GREATEST argument keeps a job until
 * created_at + FREE_RETENTION_HOURS when it has an owner, was created on or after
 * FREE_7D_CUTOVER, still carries the untouched INSERT default expires_at (created_at + 24 h:
 * STARTED under the account; claim-jobs' +1 µs and account deletion's expires_at = created_at
 * both fall out, so claimed and deleted-account songs stay at 24 h) and is not an anonymised
 * shell. A lapsed paid song started after the cutover gets the later of the paid rule and
 * 7 days. jobs.expires_at itself stays 24 h, and so does the signed-link cap.
 *
 * DEMO SONGS (V3 Slice 0, migration 040): a row with `jobs.is_demo` is retained until
 * DEMO_RETAINED_UNTIL, whatever its expires_at or owner's plan, so the sweep never selects
 * it. That date is FINITE on purpose, never 'infinity': node-pg returns 'infinity' as the
 * number Infinity, `new Date(Infinity)` is NaN, lib/library.ts drops a row with a
 * non-finite expiry, and the stems/download routes fail closed to 1-second signed URLs.
 * With a finite date every expiry path works unchanged (stems: 900 s cap; presignTtlSec:
 * 24 h cap). The UI shows no per-song deletion countdown for any song (Jon, 2026-11-30).
 *
 * DO NOT EDIT WITHOUT apps/worker/src/worker/cleanup.py RETAINED_UNTIL_SQL.
 */
export const JOB_RETAINED_UNTIL_SQL =
  "(CASE WHEN jobs.is_demo THEN '2099-12-31T00:00:00Z'::timestamptz ELSE " +
  "GREATEST(jobs.expires_at, (" +
  "SELECT MAX(p.paid_until) + interval '30 days' FROM (" +
  "SELECT CASE" +
  " WHEN s.status IN ('active','trialing') THEN s.current_period_end" +
  " WHEN s.status = 'past_due' THEN s.current_period_start + interval '7 days'" +
  " WHEN s.status IN ('canceled','paused') THEN LEAST(s.current_period_end, s.updated_at)" +
  " END AS paid_until" +
  " FROM public.subscriptions s" +
  " WHERE s.user_id = jobs.user_id AND s.plan_code IN ('pro','studio')" +
  ") p" +
  " WHERE p.paid_until >= jobs.created_at" +
  " AND jobs.expires_at = jobs.created_at + interval '24 hours'" +
  " AND jobs.client_ip_hash <> 'purged'" +
  "), CASE WHEN jobs.user_id IS NOT NULL" +
  " AND jobs.created_at >= '2026-12-24T00:00:00Z'::timestamptz" +
  " AND jobs.expires_at = jobs.created_at + interval '24 hours'" +
  " AND jobs.client_ip_hash <> 'purged'" +
  " THEN jobs.created_at + interval '168 hours' END) END)";

/** The retained-until value of a demo song (`jobs.is_demo`), as JOB_RETAINED_UNTIL_SQL
 *  returns it. A literal inside the SQL above (the worker's test reads that constant as
 *  string literals only); retention.test.mjs pins the two equal. */
export const DEMO_RETAINED_UNTIL = '2099-12-31T00:00:00Z';

/** True for a demo song. Accepts the API's `is_demo` (boolean; absent on older bodies). */
export function isDemoRow(row: { is_demo?: boolean | null } | null | undefined): boolean {
  return row?.is_demo === true;
}

// Floor so a presign for a job seconds from expiry is still a valid positive TTL.
const MIN_PRESIGN_SEC = 60;

/**
 * Presigned-download TTL for a job: 24h, but never past the job's own expires_at — a URL
 * minted at hour 23 must not outlive the objects it points at. `expiresAt` is the
 * jobs.expires_at value (Date or ISO string).
 *
 * FAILS CLOSED (QA track B, B-12): a null, unparseable or non-finite expiry returns the
 * MINIMUM (60 s), not the 24 h maximum. An expiry we cannot read is not a reason to hand out
 * the longest-lived bearer URL; the stems and download routes already fail closed the same way.
 */
export function presignTtlSec(expiresAt: Date | string | null | undefined, nowMs: number = Date.now()): number {
  if (expiresAt == null) return MIN_PRESIGN_SEC;
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return MIN_PRESIGN_SEC;
  const remaining = Math.floor((t - nowMs) / 1000);
  return Math.min(RETENTION_SEC, Math.max(MIN_PRESIGN_SEC, remaining));
}
