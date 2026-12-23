// Lifecycle emails for Free accounts (s29b): "your song is ready" and the Free welcome.
// BEFORE LIVE FLIPS (R1 reviews of #1062; none of these block while LIFECYCLE_EMAILS_LIVE is false):
//   G1 users.welcomed_at is shared with the subscriber welcome (dispatch.ts shouldSendWelcome):
//      a user sent the Free welcome who later subscribes gets no subscriber welcome. Decide, or
//      use a separate marker.
//   G2 CASL postal sender line in both emails; one-click List-Unsubscribe header (its own
//      signing secret).
//   G3 Load while live: every owner poll of GET /api/jobs/[id] runs the welcome claim UPDATE and,
//      on done jobs, the due SELECT; gate on a cheap read or once per job. No backoff on a
//      permanent Resend error (the welcome claim is released and retried on every poll).
//   G4 The trigger fires only while the owner polls: a scheduled sweep (cron + CRON_SECRET) is
//      needed to reach the user who left. Signed-out stop link drops #emails after sign-in.
//   G5 A done job re-run that writes a second uploading/completed event more than 24 h after the
//      first would outlive the Resend key and send again (no such path today). The cap counts
//      existing job rows; hard-deleted rows can let it be exceeded.
//
//
// DORMANT: LIFECYCLE_EMAILS_LIVE is false, and stays false until Jon turns it on (3 paying
// users). The way to stop them now exists (29B, migration 052): every lifecycle email links to
// the Account setting "Emails about your songs" (lib/emails/lifecycle-optout.ts), and both
// recipient statements below skip users.lifecycle_emails_off_at IS NOT NULL. Still missing
// before go-live: the postal sender line (CASL) and, optionally, a one-click
// List-Unsubscribe header (needs its own signing secret; a follow-up).
//
// OPT-OUT, FAILS CLOSED: the opt-out is checked INSIDE the statement that picks the recipient,
// so a user who turns emails off is never picked by a later statement, whatever the timing.
// Before migration 052 is applied that column is missing: Postgres answers 42703, the send
// function catches it and sends NOTHING (never "send anyway").
//
// TRIGGER (no new route, secret, table or migration): GET /api/jobs/[id] calls
// scheduleJobReadEmails() for a read by the job's signed-in OWNER (that route serves an owned
// job to its owner only). The work runs in next/server after(), once the response is sent, and
// never throws into the request.
//   * Free welcome: on any owner read, once per account (users.welcomed_at, migration 019).
//   * Song ready:   on an owner read of a `done` job.
// Limit of this trigger: it fires only while some page of the owner polls or opens the job. A
// user who closed the tab before the song finished is reached only when they come back. A
// scheduled sweep (sendSongReadyIfDue / sendFreeWelcomeIfDue are written to be called from one)
// needs a cron entry and a CRON_SECRET: out of scope here, see the s29b report.
//
// RULES (each enforced in ONE SQL statement below, so a sweep and the hook share them):
//   Song ready, per job:
//     - status 'done', not a demo song (jobs.is_demo), owned (user_id NOT NULL);
//     - owner not deleted (users.deleted_at IS NULL), real address (not @noemail.local);
//     - owner has not turned these emails off (users.lifecycle_emails_off_at IS NULL, 052);
//     - a FREE song: owner has no live paid plan (NO_LIVE_PAID_PLAN_SQL, the same clause the
//       welcome uses); at least an hour of life left. The email states the song's REAL deadline,
//       JOB_RETAINED_UNTIL_SQL (24 h, or 7 days for a signed-in Free song started on or after
//       FREE_7D_CUTOVER, lib/retention.ts), never a typed window;
//     - finished within READY_SEND_WINDOW_MIN (the uploading/completed event, else updated_at);
//     - at most READY_EMAILS_PER_USER_PER_DAY in any rolling 24 h (see the constant).
//   At most one per song, with no table: the Resend Idempotency-Key `song-ready:<job_id>`.
//   Resend keeps a key 24 h; a send is attempted only inside READY_SEND_WINDOW_MIN after the
//   song finished, so every attempt for one song falls inside the first attempt's 24 h and is
//   deduplicated by Resend (same key + same body: the first result; a different body: 409,
//   nothing sent). The body is a pure function of the job row, so repeats are identical.
//   Free welcome, per user: atomic claim of users.welcomed_at (NULL -> now()) for an account
//   created within WELCOME_FREE_MAX_AGE_DAYS, not opted out, with no live paid subscription;
//   released if the send fails, so a later read retries. Resend key `welcome-free:<user_id>` on top.

import { after } from 'next/server';
import { db } from '@/lib/db';
import { JOB_RETAINED_UNTIL_SQL } from '@/lib/retention';
import { sendEmail } from './resend';
import { renderSongReady } from './templates/song-ready';
import { renderWelcomeFree } from './templates/welcome-free';

/** Master switch. False until Jon turns the lifecycle emails on (see the header). */
export const LIFECYCLE_EMAILS_LIVE = false;

/**
 * N = 3 ready emails per user per rolling 24 h. Free allows plans.monthly_job_quota songs a
 * month (5 at migration 034), so a normal Free user never reaches 3 in a day and gets an email
 * for every song. Someone adding 4+ songs in a day is on the site already and needs no
 * reminder; 3 bounds inbox noise for that user and Resend volume per account (sender
 * reputation) if a quota is raised or a bug creates many jobs. Counted over ALL of the user's
 * non-demo jobs created earlier in the 24 h before this job (any status), so the bound holds
 * whatever order the songs finish in.
 */
export const READY_EMAILS_PER_USER_PER_DAY = 3;

/** A ready email is attempted only this long after the song finished (must stay < 24 h). */
export const READY_SEND_WINDOW_MIN = 30;

/** No ready email for a song with less than this much life left. */
export const READY_MIN_LIFE_LEFT_MIN = 60;

/** Only accounts created this recently get the Free welcome (not the existing user base). */
export const WELCOME_FREE_MAX_AGE_DAYS = 7;

/**
 * True when the owner has NO live paid plan (pro/studio, active/trialing/past_due). `userCol` is
 * the SQL column holding the user id. One clause for both emails, so "Free" cannot drift.
 */
const noLivePaidPlanSql = (userCol: string): string =>
  `NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = ${userCol} AND s.plan_code IN ('pro','studio') AND s.status IN ('active','trialing','past_due'))`;

/**
 * $1 job id, $2 window minutes, $3 per-day cap, $4 minimum minutes of life left.
 * One row when a ready email is due for the job, none otherwise. `jobs` stays unaliased:
 * JOB_RETAINED_UNTIL_SQL reads `jobs.*`.
 */
export const SONG_READY_DUE_SQL = `
SELECT jobs.id, jobs.title, u.email, ${JOB_RETAINED_UNTIL_SQL} AS retained_until
  FROM jobs
  JOIN users u ON u.id = jobs.user_id
 WHERE jobs.id = $1
   AND jobs.status = 'done'
   AND jobs.is_demo IS NOT TRUE
   AND u.deleted_at IS NULL
   AND u.lifecycle_emails_off_at IS NULL
   AND u.email IS NOT NULL
   AND u.email::text NOT ILIKE '%@noemail.local'
   AND ${noLivePaidPlanSql('jobs.user_id')}
   AND ${JOB_RETAINED_UNTIL_SQL} > now() + make_interval(mins => $4::int)
   AND COALESCE(
         (SELECT max(e.created_at) FROM job_events e
           WHERE e.job_id = jobs.id AND e.stage = 'uploading' AND e.phase = 'completed'),
         jobs.updated_at
       ) > now() - make_interval(mins => $2::int)
   AND (SELECT count(*) FROM jobs j2
         WHERE j2.user_id = jobs.user_id
           AND j2.is_demo IS NOT TRUE
           AND j2.created_at > jobs.created_at - interval '24 hours'
           AND (j2.created_at, j2.id) < (jobs.created_at, jobs.id)) < $3::int`;

/**
 * $1 user id, $2 max account age in days. Claims the welcome: one row (the address) when this
 * call stamped welcomed_at, none when already welcomed, deleted, too old, paid or a placeholder.
 */
export const WELCOME_FREE_CLAIM_SQL = `
UPDATE users SET welcomed_at = now()
 WHERE id = $1
   AND welcomed_at IS NULL
   AND deleted_at IS NULL
   AND lifecycle_emails_off_at IS NULL
   AND email IS NOT NULL
   AND email::text NOT ILIKE '%@noemail.local'
   AND created_at > now() - make_interval(days => $2::int)
   AND ${noLivePaidPlanSql('users.id')}
RETURNING email, welcomed_at::text AS claimed_at`;

/** Postgres undefined_column (same value as lifecycle-optout.ts; kept local so this module's
 *  only imports stay the ones the tests stub). */
const UNDEFINED_COLUMN = '42703';

function warn(what: string, err: unknown): void {
  if ((err as { code?: unknown } | null)?.code === UNDEFINED_COLUMN) {
    console.warn(`[emails] ${what} not sent: migration 052 (lifecycle_emails_off_at) is not applied`);
    return;
  }
  console.warn(`[emails] ${what} failed:`, err instanceof Error ? err.message : err);
}

/** Sends the ready email for one job if it is due. True only when Resend accepted it. */
export async function sendSongReadyIfDue(jobId: string): Promise<boolean> {
  try {
    const res = await db.query<{ id: string; title: string | null; email: string; retained_until: Date | string }>(
      SONG_READY_DUE_SQL,
      [jobId, READY_SEND_WINDOW_MIN, READY_EMAILS_PER_USER_PER_DAY, READY_MIN_LIFE_LEFT_MIN],
    );
    const row = res.rows[0];
    if (!row) return false;
    const { subject, html, text } = renderSongReady({
      job_id: row.id,
      title: row.title,
      retained_until: row.retained_until,
    });
    const sent = await sendEmail({
      to: row.email,
      subject,
      html,
      text,
      tag: 'song-ready',
      idempotencyKey: `song-ready:${row.id}`,
    });
    return sent.ok;
  } catch (err) {
    warn('song-ready', err);
    return false;
  }
}

/** plans.monthly_job_quota for 'free', or null (the copy then omits it). */
async function freeQuota(): Promise<number | null> {
  try {
    const res = await db.query<{ monthly_job_quota: number | string | null }>(
      "SELECT monthly_job_quota FROM plans WHERE code = 'free'",
    );
    const n = Number(res.rows[0]?.monthly_job_quota);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Sends the Free welcome once per new account. True only when this call sent it. */
export async function sendFreeWelcomeIfDue(userId: string): Promise<boolean> {
  // The stamp as TEXT (full microseconds): a JS Date would round it to milliseconds and the
  // release's equality test would never match.
  let claimedAt: string | null = null;
  try {
    const claim = await db.query<{ email: string; claimed_at: string }>(WELCOME_FREE_CLAIM_SQL, [
      userId,
      WELCOME_FREE_MAX_AGE_DAYS,
    ]);
    const row = claim.rows[0];
    if (!row) return false;
    claimedAt = row.claimed_at;
    const { subject, html, text } = renderWelcomeFree({ free_quota: await freeQuota() });
    const sent = await sendEmail({
      to: row.email,
      subject,
      html,
      text,
      tag: 'welcome-free',
      idempotencyKey: `welcome-free:${userId}`,
    });
    if (sent.ok) return true;
  } catch (err) {
    warn('welcome-free', err);
  }
  // Not sent: release OUR claim (only the stamp this call wrote) so a later read retries.
  if (claimedAt !== null) {
    try {
      await db.query('UPDATE users SET welcomed_at = NULL WHERE id = $1 AND welcomed_at = $2::timestamptz', [userId, claimedAt]);
    } catch (err) {
      warn('welcome-free release', err);
    }
  }
  return false;
}

export interface JobReadForEmails {
  id: string;
  status: string;
  is_demo?: boolean | null;
}

/**
 * Called by GET /api/jobs/[id] after its access check. `ownerId` is the job's user_id; pass it
 * only when the reader IS the owner. Never throws, never delays the response.
 */
export function scheduleJobReadEmails(
  job: JobReadForEmails,
  ownerId: string | null | undefined,
  live: boolean = LIFECYCLE_EMAILS_LIVE,
): void {
  if (!live || !ownerId || job.is_demo === true) return;
  try {
    after(async () => {
      await sendFreeWelcomeIfDue(ownerId);
      if (job.status === 'done') await sendSongReadyIfDue(job.id);
    });
  } catch (err) {
    // after() outside a request scope (tests, scripts): skip, never fail the read.
    warn('schedule lifecycle emails', err);
  }
}
