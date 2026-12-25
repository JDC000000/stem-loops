import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { checkAdmission, claimAccountSlot, RATE_LIMIT, RATE_WINDOW_MS, type AdmissionResult } from '@/lib/admission';
import { clientIpHashOf } from '@/lib/client-ip';
import { canonicalizeYoutubeUrl } from '@/lib/youtube-url';
import { isValidUploadKey } from '@/lib/upload';
import { isUploadJobIdFor } from '@/lib/upload-job-id';
import { getUser } from '@/lib/auth/supabase';
import { entitlementMessage, RATE_LIMITED_PER_CLIENT_MSG, LINK_CAP_CREDITS_DETAIL } from '@/lib/error-copy';
import {
  checkBurstLimit,
  checkMonthlyQuota,
  bumpJobsUsed,
  bumpJobsUsedWithinQuota,
  recordAllowanceDebit,
  rollPeriodIfStale,
} from '@/lib/billing/rate-limit';
import {
  getEntitlementSnapshot,
  enforceEntitlement,
  EntitlementError,
  FREE_QUOTA_EXHAUSTED_MESSAGE,
  invalidateEntitlement,
} from '@/lib/billing/entitlements';
import { consumeTrialInTx } from '@/lib/trial';
import { consumeCreditInTx } from '@/lib/billing/credits';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { createAuthedLinkJob, burstRefusalBody, quotaRefusalBody, type LinkJobDeps } from '@/lib/jobs/create-link-job';
import { pasteHooks } from '@/lib/library-server';

// QA-64: recordAllowanceDebit() returns false only when migration 042 is not applied yet (the
// job is created as before, with nothing recorded to give back). Say so once per process
// instead of failing silently, and never fail the request for it.
let allowanceDebitUnmigratedReported = false;
function noteAllowanceDebitRecorded(recorded: boolean): void {
  if (recorded || allowanceDebitUnmigratedReported) return;
  allowanceDebitUnmigratedReported = true;
  Sentry.captureException(
    new Error('job_allowance_debits is missing (migration 042 not applied): job allowance is not restorable'),
  );
}

// #639: Postgres unique_violation on the jobs primary key (default constraint name jobs_pkey).
function isJobsPkeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  return !!e && e.code === '23505' && e.constraint === 'jobs_pkey';
}

// The authed link path's dependencies: this route's own imports, handed to
// lib/jobs/create-link-job.ts (which has no runtime imports of its own). Built per request so
// every call reads the current bindings.
function linkJobDeps(): LinkJobDeps {
  return {
    db,
    randomUUID,
    canonicalizeYoutubeUrl,
    checkAdmission,
    claimAccountSlot,
    RATE_LIMIT,
    RATE_WINDOW_MS,
    checkBurstLimit,
    checkMonthlyQuota,
    bumpJobsUsed,
    bumpJobsUsedWithinQuota,
    recordAllowanceDebit,
    rollPeriodIfStale,
    getEntitlementSnapshot,
    enforceEntitlement,
    EntitlementError,
    FREE_QUOTA_EXHAUSTED_MESSAGE,
    LINK_CAP_CREDITS_DETAIL,
    RATE_LIMIT_MSG,
    entitlementMessage,
    consumeTrialInTx,
    captureException: (err: unknown) => Sentry.captureException(err),
    noteAllowanceDebitRecorded,
    invalidateEntitlement,
  };
}

// Thrown inside the insert tx to roll it back and answer the refusal.
class StartRefused {
  constructor(readonly refusal: Exclude<AdmissionResult, { allowed: true }>) {}
}

const VALID_BARS = new Set([1, 2, 4, 8]);
const DEFAULT_STEMS = ['drums', 'bass', 'vocals', 'guitar', 'keys', 'other'];
const VALID_STEMS = new Set(DEFAULT_STEMS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// F72: the atomic INSERT's per-IP WHERE is the per-client limit, so a 0-row insert gets
// that sentence. checkAdmission's refusals carry their own cause-specific `message`.
const RATE_LIMIT_MSG = RATE_LIMITED_PER_CLIENT_MSG;

// POST /api/jobs — create a job. Two input kinds:
//   • upload  (V2 PRIMARY): body { jobId, uploadKey, filename?, stems?, loop_length_bars? }
//     — file already PUT to R2 by the browser (see POST /api/uploads).
//   • youtube (DEFERRED/parked): body { url, ... }.
// The Python worker claims via FOR UPDATE SKIP LOCKED (Gate 0 S2 / option a).
//
// Round-2 §1.2a: trial consumption is LINK-INGEST ONLY (YouTube / Spotify /
// SoundCloud). Uploads are the credits/paid path and must NOT burn a trial
// song. Also: per-IP admission runs BEFORE consumeTrial() so a rate-limited
// request cannot leak a trial song (the trial UPDATE commits in its own tx;
// if we then rejected for admission we would have already spent a song).
export async function POST(request: NextRequest) {
  // CSRF: same-origin browser requests only (src/lib/same-origin.ts). First,
  // before the body is read or any quota, trial or credit is touched.
  const originRefusal = crossOriginRefusal(request);
  if (originRefusal) {
    return NextResponse.json({ error_code: BAD_ORIGIN, message: originRefusal }, { status: 403 });
  }
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      // Malformed JSON is a client error, not ours (QA P2 — was surfacing as a 500).
      return NextResponse.json(
        { error_code: 'INVALID_REQUEST', message: 'Request body must be valid JSON.' },
        { status: 400 }
      );
    }
    // Valid JSON that is not an object (`null`, an array, a string, a number)
    // used to fall through as `{}` to the link branch and come back as a 403
    // "YouTube" refusal (W1 overnight QA, 2026-11-12, P2). It is a client
    // error: same 400 as malformed JSON, before auth, quota, trial or credit.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { error_code: 'INVALID_REQUEST', message: 'Request body must be a JSON object.' },
        { status: 400 }
      );
    }
    const bodyObj = body as Record<string, unknown>;

    const user = await getUser();

    // ── Upload job ──────────────────────────────────────────────────────────
    if (bodyObj.uploadKey) {
      // #836 (Jon, 2026-12-07): uploads require sign-in. A signed-out upload job is refused
      // FIRST, before validation, admission or any counter, so no jobs row can exist for it
      // (POST /api/uploads already refuses the presign; this closes a direct API call and any
      // key minted before the change).
      if (!user) {
        return NextResponse.json({ error_code: 'AUTH_REQUIRED', message: 'Sign in to upload a file.' }, { status: 401 });
      }
      const jobId = bodyObj.jobId;
      const uploadKey = bodyObj.uploadKey;
      const filename = bodyObj.filename;
      const stems = bodyObj.stems;
      const loop_length_bars = bodyObj.loop_length_bars;
      // The key must be EXACTLY what POST /api/uploads issues (`{jobId}/_input.{ext}`): the
      // retention sweep deletes a job's objects by the `{jobId}/` prefix, so any other key
      // would never be reaped with the job (and could point the worker at someone's object).
      // #895 item 4: and the jobId must have been minted by POST /api/uploads for THIS account
      // (a keyed tag inside the id, lib/upload-job-id.ts). Checked here, before any DB read,
      // with the same 400 as a malformed id: an id minted for someone else (or never minted)
      // cannot be started, squatted or probed from this account.
      if (
        typeof jobId !== 'string' ||
        !UUID_RE.test(jobId) ||
        typeof uploadKey !== 'string' ||
        !isValidUploadKey(jobId, uploadKey) ||
        !isUploadJobIdFor(jobId, user.user_id)
      ) {
        return NextResponse.json(
          { error_code: 'UPLOAD_INVALID', message: 'Missing or invalid upload reference.' },
          { status: 400 }
        );
      }
      const ubars = (loop_length_bars as number | undefined) ?? 4;
      if (!VALID_BARS.has(ubars)) {
        return NextResponse.json(
          { error_code: 'UPLOAD_INVALID', message: 'loop_length_bars must be 1, 2, 4, or 8' },
          { status: 400 }
        );
      }
      // Reject an explicitly-provided but empty/invalid stems list instead of silently
      // defaulting (QA P2 — a direct-API caller should get a clear 400, not a surprise set).
      if (
        stems !== undefined &&
        (!Array.isArray(stems) ||
          stems.length === 0 ||
          !stems.every((s: unknown) => VALID_STEMS.has(s as string)) ||
          new Set(stems).size !== stems.length)
      ) {
        return NextResponse.json(
          { error_code: 'UPLOAD_INVALID', message: 'stems must be a non-empty list of supported stems.' },
          { status: 400 }
        );
      }
      const uStems = Array.isArray(stems) && stems.length ? stems : DEFAULT_STEMS;
      // A file called only ".mp3" has no name to show, and the song would be titled ".mp3".
      const filenameTrim = typeof filename === 'string'
        ? (/^\s*\.[^.]*$/.test(filename) ? `Your song${filename.trim()}` : filename).slice(0, 255)
        : null;

      // Burst limit (3 starts / 60 s per account; records the attempt). #895 item 2: it runs
      // BEFORE the jobId lookup below, so that lookup is never an unthrottled read, and so also
      // before the entitlement gate (it used to run after it: a start refused there
      // now counts as an attempt too).
      // A retry of a committed job is therefore throttled like any start: it gets this 429 with
      // Retry-After, the client keeps its jobId (only UPLOAD_INVALID drops it), and the next try
      // gets the job back with nothing charged. Monthly quota is also checked inside
      // enforceEntitlement('start_job_upload') for paid plans; the explicit checkMonthlyQuota
      // call below keeps the counter + response shape identical for the Pro/Studio flow.
      const burst = await checkBurstLimit(user.user_id);
      if (burst) {
        return new NextResponse(
          JSON.stringify(burstRefusalBody(burst.retry_after_s, RATE_LIMIT_MSG)),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': String(burst.retry_after_s),
            },
          },
        );
      }

      // #645 / #640: a retry of a job that already committed (the client lost the first
      // response and sent the same jobId again) is answered from the row BEFORE the entitlement,
      // quota and admission checks, none of which this request should be counted against: the
      // job was admitted and charged once, and a caller now at a cap (or out of songs because
      // of that very job) must still get it back.
      // #895 item 2: only the caller's OWN row is answered here. Any other row (someone else's,
      // or one with no user_id) falls through to the gates exactly like an unknown id, so a
      // caller with no entitlement gets the same refusal (status and body) for both, and an
      // entitled caller reaches the INSERT, whose 23505 handler below answers the generic 400
      // with nothing charged. (Since item 4 such an id cannot pass the binding check above
      // anyway; this keeps the lookup from being an existence oracle on its own.)
      const prior = await db.query(
        'SELECT user_id, status FROM jobs WHERE id = $1',
        [jobId],
      );
      const priorRow = prior.rows[0];
      if (priorRow && priorRow.user_id === user.user_id) {
        return NextResponse.json({ id: jobId, status: priorRow.status }, { status: 200 });
      }

      // §1.2a: upload is NOT the trial path. Enforce the upload entitlement (the plan's monthly
      // songs, or on Free a held credit) BEFORE spending Replicate budget.
      let allowanceQuota = 0;
      let freeAllowance = false;
      try {
        const { snapshot: entSnap } = await enforceEntitlement('start_job_upload', user.user_id);
        allowanceQuota = entSnap.jobs_quota;
        // Free: what this job spends is decided in the tx below, not from this 30 s-cached snapshot.
        freeAllowance = entSnap.plan_code !== 'pro' && entSnap.plan_code !== 'studio';
      } catch (err) {
        if (err instanceof EntitlementError) {
          // The same refusal a link gets, reset date included.
          if (err.code === 'FREE_MONTHLY_QUOTA_EXHAUSTED') {
            return NextResponse.json(quotaRefusalBody(err.resetsAt ?? '', false, entitlementMessage), { status: 402 });
          }
          return NextResponse.json(
            { error_code: err.code, message: entitlementMessage(err.code, err.message) },
            { status: err.status },
          );
        }
        throw err;
      }
      const quota = await checkMonthlyQuota(user.user_id);
      if (quota) {
        // Beta QA S1: the sentence, not a bare code (a paid plan is the one that is not on
        // the free allowance; freeAllowance was set from the same snapshot above).
        return NextResponse.json(quotaRefusalBody(quota.resets_at, !freeAllowance, entitlementMessage), { status: 402 });
      }

      // R9 / PRD §6.1: admission BEFORE the (Replicate-spending) job exists. Uploads
      // bypass YouTube's gate, so this is the primary abuse/spend surface.
      const clientIpHash = clientIpHashOf(request);
      const adm = await checkAdmission(clientIpHash, !freeAllowance);
      if (!adm.allowed) {
        // B8: global capacity is NOT the client's fault — 503 + Retry-After and its own copy.
        if (adm.error_code === 'AT_CAPACITY') {
          return NextResponse.json(
            { error_code: adm.error_code, message: adm.message },
            { status: 503, headers: { 'Retry-After': String(adm.retry_after_s) } },
          );
        }
        return NextResponse.json({ error_code: adm.error_code, message: adm.message }, { status: 429 });
      }
      // Per-IP rate enforcement in the INSERT itself (QA P0/P1): the count and the insert are
      // ONE statement, so a request can't pass checkAdmission's pre-check and then insert
      // unconditionally (the old TOCTOU). If already at the cap → 0 rows → 429. One statement
      // is NOT enough against a perfectly simultaneous burst under READ COMMITTED (each
      // statement counts from its own snapshot; PR #300 review MF-1), so:
      // signed in only (#836), so (V3-C4, TSD §1.4) a tx that also bumps entitlements.jobs_used
      // under a per-(user,period) advisory lock. The per-IP minute window there is not IP-locked;
      // a signed-in burst is bounded by that account's quota and burst limits instead.
      let inserted;
      try {
      inserted = await db.tx(async (client) => {
            const slot = await claimAccountSlot(client, user.user_id, !freeAllowance, jobId);
            if (!slot.allowed) throw new StartRefused(slot);
            const r = await client.query(
              `INSERT INTO jobs (id, input_kind, upload_r2_key, original_filename, requested_stems,
                                 loop_length_bars, status, client_ip_hash, client_fingerprint, user_id)
               SELECT $1, 'upload', $2, $3, $4, $5, 'queued', $6, '', $9::uuid
               WHERE (SELECT COUNT(*) FROM jobs WHERE client_ip_hash = $6
                      AND created_at >= NOW() - ($7::int * INTERVAL '1 millisecond')) < $8
               RETURNING id`,
              [jobId, uploadKey, filenameTrim, uStems, ubars, clientIpHash,
               RATE_WINDOW_MS, RATE_LIMIT, user.user_id],
            );
            if (r.rowCount) {
              // ── Period bookkeeping, then metering. Two concerns, two calls.
              //
              // rollPeriodIfStale() runs on EVERY authed upload, whatever
              // funded it. rate-limit.ts is the only period roller an account
              // without an active subscription ever gets, and every quota gate
              // reads a jobs_used that is only meaningful inside that period
              // while sitting UPSTREAM of this tx. So a job that skips the
              // roll leaves the period stale, and a stale period plus a
              // spent allowance is a refusal no later request can clear.
              await rollPeriodIfStale(client, user.user_id);
              //
              // One job, one debit: a Free upload spends a monthly song, or a credit once the
              // month is used up (JON 30B-UPLOADS), never both.
              // Scope note: "one job, one debit" is enforced here, on the
              // authed UPLOAD branch. On the link branch below, a non-trial
              // job is one allowance unit (free) or one bumpJobsUsed (paid);
              // the free TRIAL link path still debits a trial song AND a unit.
              // Every job that spends a unit of a monthly allowance records it
              // (recordAllowanceDebit, QA-64; Free uploads since #643, Jon 2026-12-08; Pro /
              // Studio uploads since F-7, Jon 2026-12-11), so an our-fault failure gives it back
              // exactly once (restore_job_allowance, migration 042, which keys on the job id and
              // not on input_kind or plan; the reaper's #699 sweep retries it). A credit-funded
              // upload records nothing here: the worker's REFUND_SQL returns its credit.
              // A #645 retry of a committed jobId is answered before this tx, and job_id is the
              // debit's primary key (ON CONFLICT DO NOTHING), so one job never has two debits.
              if (freeAllowance) {
                // Capped HERE, under the quota lock: the gates above read a snapshot cached for
                // up to 30 s, so every request inside that window passes them (F2).
                if (await bumpJobsUsedWithinQuota(client, user.user_id, allowanceQuota)) {
                  // #643: record the unit so an our-fault failure gives the monthly song back.
                  noteAllowanceDebitRecorded(
                    await recordAllowanceDebit(client, user.user_id, jobId, { trialSong: false }),
                  );
                } else {
                  // The month is used up. A held credit pays: a conditional INSERT under its own
                  // lock, after the jobs row exists (check_credit_decrement looks it up).
                  try {
                    await consumeCreditInTx(client, user.user_id, jobId);
                  } catch (err) {
                    // No credit either: the refusal is about the month. Throwing rolls the job back.
                    if (err instanceof EntitlementError && err.code === 'CREDIT_BALANCE_INSUFFICIENT') {
                      throw new EntitlementError('FREE_MONTHLY_QUOTA_EXHAUSTED', FREE_QUOTA_EXHAUSTED_MESSAGE);
                    }
                    throw err;
                  }
                }
              } else {
                // Pro / Studio: metered as before (out of scope for F2), uncapped in the tx.
                await bumpJobsUsed(client, user.user_id);
                // F-7 (Jon, 2026-12-11; #882 residue): record the unit exactly as a paid LINK job
                // does (create-link-job.ts), so an our-fault failure gives the plan's monthly
                // song back once (restore_job_allowance, migration 042; the #699 sweep retries).
                noteAllowanceDebitRecorded(
                  await recordAllowanceDebit(client, user.user_id, jobId, { trialSong: false }),
                );
              }
            }
            return r;
          });
      } catch (err) {
        // The account has its most songs in progress, or the site has no place left for a Free
        // song, or the account is marked as deleted: nothing was written.
        if (err instanceof StartRefused) {
          if (err.refusal.error_code === 'ACCOUNT_CLOSED') {
            return NextResponse.json(
              { error_code: err.refusal.error_code, message: err.refusal.message },
              { status: 403 },
            );
          }
          return NextResponse.json(
            { error_code: err.refusal.error_code, message: err.refusal.message },
            {
              status: err.refusal.error_code === 'AT_CAPACITY' ? 503 : 429,
              headers: { 'Retry-After': String(err.refusal.retry_after_s) },
            },
          );
        }
        // Lost the race for the last monthly song or credit: tx already rolled back.
        if (err instanceof EntitlementError) {
          return NextResponse.json(
            { error_code: err.code, message: entitlementMessage(err.code, err.message) },
            { status: err.status },
          );
        }
        // #639: a repeated jobId (client retry after a proxy timeout) raises 23505 on the
        // jobs primary key. The tx has already rolled back, so nothing was charged for THIS
        // request. Same owner -> 200 with the row's real status; anyone else gets the same
        // generic 400 as a malformed or unbound upload reference. The id's existence is not
        // leaked (#895): an id minted for another account is refused by the binding check
        // before any read, and the pre-gate lookup answers only the caller's own row, so a
        // caller with no entitlement gets the same refusal for an existing and an unknown id.
        if (isJobsPkeyViolation(err)) {
          const existing = await db.query(
            'SELECT user_id, client_ip_hash, status FROM jobs WHERE id = $1',
            [jobId],
          );
          const row = existing.rows[0];
          const sameOwner = !!row && row.user_id === user.user_id;
          if (sameOwner) {
            return NextResponse.json({ id: jobId, status: row.status }, { status: 200 });
          }
          return NextResponse.json(
            { error_code: 'UPLOAD_INVALID', message: 'Missing or invalid upload reference.' },
            { status: 400 },
          );
        }
        throw err;
      }
      if (!inserted.rowCount) {
        return NextResponse.json({ error_code: 'RATE_LIMITED', message: RATE_LIMIT_MSG }, { status: 429 });
      }
      // The tx committed: this upload spent a monthly song or a credit. Drop the 30 s snapshot
      // so Account shows it right away (link jobs: createAuthedLinkJob does the same).
      invalidateEntitlement(user.user_id);
      // No external queue: the Python worker claims the job straight off the jobs table
      // (status='queued', FOR UPDATE SKIP LOCKED). pg-boss was vestigial and removed.
      return NextResponse.json({ id: jobId, status: 'queued' }, { status: 201 });
    }

    // ── YouTube / link-ingest job (DEFERRED — kept, unwired at the worker until S1 clears) ──
    // Signed in: the whole authed link path (ALLOW_YOUTUBE_INPUT, canonicalisation, the paid
    // entitlement, admission, then the trial or the non-trial funding branch) lives in
    // lib/jobs/create-link-job.ts (Phase B, B0), which takes this route's own imports as its
    // dependencies. Credits are never spent on a link (the credit_consumption trigger accepts
    // upload jobs only, migration 013); that file meters a link with bumpJobsUsed /
    // bumpJobsUsedWithinQuota instead.
    // NO DOUBLE CHARGE (#372): pasteHooks() reuses this user's live job for the same canonical
    // URL AND the same loops (stem set + loop length; in flight, or done and retained and still
    // playable (QW-2); never a failed one) — 200 { id, existing: true } with nothing spent — and repeats that lookup
    // under a per-(user, URL) advisory lock in the insert tx, so two concurrent pastes (or a
    // paste and a Re-make) make one job and one debit (lib/library-server.ts). The lib answers
    // 200 ONLY for such a hit; a new job stays 201 { id, status: 'queued' }. ToolForm opens the
    // job either way and counts `song_added` only for a new one.
    if (user) {
      const r = await createAuthedLinkJob(
        {
          user,
          url: bodyObj.url,
          stems: bodyObj.stems,
          loopLengthBars: bodyObj.loop_length_bars,
          clientIpHash: () => clientIpHashOf(request),
          // QW-2: a done hit is reused only if it can still play (lib/jobs/stem-artifacts.ts);
          // the probe spends this caller's own per-IP paste-probe budget (#494 item 4).
          ...pasteHooks({ clientIpHash: () => clientIpHashOf(request) }),
        },
        linkJobDeps(),
      );
      if (r.status === 200) return NextResponse.json({ ...r.body, existing: true }, { status: 200 });
      if (r.raw) {
        return new NextResponse(JSON.stringify(r.body), { status: r.status, headers: r.headers });
      }
      return r.headers
        ? NextResponse.json(r.body, { status: r.status, headers: r.headers })
        : NextResponse.json(r.body, { status: r.status });
    }

    // Signed out from here on.
    // SECURITY / A1 scope (review #7): the worker would actually run Cobalt/yt-dlp for a
    // youtube job (STUB_MODE isn't set in prod env), so gate the parked path at the door
    // — it can't be reached from the UI, but this blocks a direct API call too.
    if (process.env.ALLOW_YOUTUBE_INPUT !== 'true') {
      return NextResponse.json(
        { error_code: 'DOWNLOAD_INVALID_URL', message: 'YouTube links are paused right now. Upload the audio file instead.' },
        { status: 403 }
      );
    }

    // #841 round 2 (Jon, 2026-12-07): song links require sign-in too. With links on, a
    // signed-out link job is refused HERE, before validation, admission, the per-IP caps or any
    // INSERT, so no jobs row can exist for it (the home form already signs a visitor in first;
    // this closes a direct API call). Same 401 code as a signed-out upload (lib/upload-auth.ts).
    return NextResponse.json({ error_code: 'AUTH_REQUIRED', message: 'Sign in to add a song link.' }, { status: 401 });
  } catch (err) {
    // This try/catch swallows the error into a clean 500 JSON response (PRD §6.1 — no
    // stack trace in the response body), which means it never reaches Next.js's own
    // onRequestError hook. Report it to Sentry explicitly, or it just vanishes.
    Sentry.captureException(err);
    console.error('POST /api/jobs error:', err);
    return NextResponse.json({ error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end. Please try again.' }, { status: 500 });
  }
}
