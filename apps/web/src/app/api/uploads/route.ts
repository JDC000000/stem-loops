import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { presignPut } from '@/lib/r2';
import { validateUpload, MAX_UPLOAD_BYTES } from '@/lib/upload';
import { checkAccountInFlight, checkAccountUploadDailyRate, checkGlobalCapacity, checkUploadRate, type AdmissionResult } from '@/lib/admission';
import { clientIpHashOf } from '@/lib/client-ip';
import { RATE_LIMITED_PER_CLIENT_MSG, entitlementMessage } from '@/lib/error-copy';
import { getUser } from '@/lib/auth/supabase';
import { enforceEntitlement, EntitlementError } from '@/lib/billing/entitlements';
import { checkMonthlyQuota } from '@/lib/billing/rate-limit';
import { quotaRefusalBody } from '@/lib/jobs/create-link-job';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { mintUploadJobId } from '@/lib/upload-job-id';

// F72: checkUploadRate is a per-client limit only.
const RATE_LIMIT_MSG = RATE_LIMITED_PER_CLIENT_MSG;

const refuse = (r: Exclude<AdmissionResult, { allowed: true }>) =>
  NextResponse.json(
    { error_code: r.error_code, message: r.message },
    {
      status: r.error_code === 'AT_CAPACITY' ? 503 : 429,
      headers: r.retry_after_s === undefined ? {} : { 'Retry-After': String(r.retry_after_s) },
    },
  );

// POST /api/uploads — validate an intended upload and return a presigned PUT URL.
// The browser then uploads DIRECT to R2 (no bytes through this function), then
// calls POST /api/jobs with { jobId, uploadKey } to create the job.
export async function POST(request: NextRequest) {
  // CSRF (QA track B, B-06): same-origin browser requests only, before the body or any
  // counter is touched. Minting a presigned PUT is a state change (an R2 write credential).
  const originRefusal = crossOriginRefusal(request);
  if (originRefusal) {
    return NextResponse.json({ error_code: BAD_ORIGIN, message: originRefusal }, { status: 403 });
  }
  try {
    let payload: any;
    try {
      payload = await request.json();
    } catch {
      // Malformed JSON is a client error, not ours (QA P2 — was surfacing as a 500).
      return NextResponse.json(
        { error_code: 'UPLOAD_INVALID', message: 'Request body must be valid JSON.' },
        { status: 400 }
      );
    }
    const { filename, size } = payload ?? {};
    if (typeof filename !== 'string' || typeof size !== 'number') {
      return NextResponse.json(
        { error_code: 'UPLOAD_INVALID', message: 'filename and size are required.' },
        { status: 400 }
      );
    }

    // #836 (Jon, 2026-12-07): uploads require sign-in. A signed-in Free
    // upload spends a monthly song, so a signed-out upload was a free bypass bounded only per IP.
    // Refused here, BEFORE any per-IP counter is spent and before an R2 credential exists;
    // POST /api/jobs refuses a signed-out upload job too (no row is ever created).
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error_code: 'AUTH_REQUIRED', message: 'Sign in to upload a file.' }, { status: 401 });
    }

    // Per-IP throttle BEFORE minting a real 200MB R2 PUT credential (review BLOCKER #2).
    const adm = await checkUploadRate(clientIpHashOf(request));
    if (!adm.allowed) {
      return NextResponse.json({ error_code: adm.error_code, message: RATE_LIMIT_MSG }, { status: 429 });
    }

    const v = validateUpload(filename, size);
    if (!v.ok) {
      return NextResponse.json({ error_code: v.error_code, message: v.message }, { status: 400 });
    }

    // Beta QA S12 / QW-5 (#489): a signed-in caller out of songs (or credits) is told NOW,
    // before the browser PUTs up to 200 MB to R2, not after, when POST /api/jobs refuses it.
    // The same two read-only gates and the same 402 bodies as the upload path of POST
    // /api/jobs. Advisory: POST /api/jobs re-checks both authoritatively and owns the counted
    // boundary. checkBurstLimit is NOT called here: it records a start attempt, and a
    // presign is not a start.
    let paid = false;
    try {
      const { snapshot } = await enforceEntitlement('start_job_upload', user.user_id);
      paid = snapshot.plan_code === 'pro' || snapshot.plan_code === 'studio';
      const quota = await checkMonthlyQuota(user.user_id);
      if (quota) {
        return NextResponse.json(quotaRefusalBody(quota.resets_at, paid, entitlementMessage), { status: 402 });
      }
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

    // B8 / product-plan 4.5: if the site is already at its global in-flight cap (for this plan),
    // or this account has its most songs in progress, say so NOW, before the browser spends
    // minutes PUTting up to 200 MB to R2 only for POST /api/jobs to refuse it. Advisory: both can
    // change between presign and job creation, and POST /api/jobs re-checks them
    // authoritatively. Runs AFTER the per-IP presign throttle so a flood can't turn these COUNTs
    // into unthrottled queries. The account's 24 h count is last: only a URL that is given counts.
    const cap = await checkGlobalCapacity(paid);
    if (!cap.allowed) return refuse(cap);
    const slot = await checkAccountInFlight(user.user_id, paid);
    if (!slot.allowed) return refuse(slot);
    const day = await checkAccountUploadDailyRate(user.user_id, paid);
    if (!day.allowed) return refuse(day);

    // Key is under the {jobId}/ prefix — same as this job's loops — so the 24-hour
    // retention sweep (T33) + R2 lifecycle backstop delete the uploaded source
    // alongside the outputs (PRD §6.1: no user content beyond TTL).
    // #895: the jobId is bound to THIS account (lib/upload-job-id.ts); POST /api/jobs refuses it
    // from any other account with the same 400 as a malformed reference, before any DB read.
    const jobId = mintUploadJobId(user.user_id);
    const key = `${jobId}/_input.${v.ext}`;
    const uploadUrl = await presignPut(key, v.contentType, size);

    return NextResponse.json({ jobId, key, uploadUrl, maxBytes: MAX_UPLOAD_BYTES, contentType: v.contentType });
  } catch (err) {
    Sentry.captureException(err);
    console.error('POST /api/uploads error:', err);
    return NextResponse.json({ error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end. Please try again.' }, { status: 500 });
  }
}
