// SERVER ONLY. The dependencies createAuthedLinkJob needs: the same ones POST /api/jobs and
// POST /api/library/remake build for themselves, so every gate of a pasted link applies.
import { randomUUID } from 'crypto';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { checkAdmission, claimAccountSlot, RATE_LIMIT, RATE_WINDOW_MS } from '@/lib/admission';
import { canonicalizeYoutubeUrl } from '@/lib/youtube-url';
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
import type { LinkJobDeps } from '@/lib/jobs/create-link-job';

// QA-64 (same as POST /api/jobs): say once per process when 042 is missing.
let allowanceDebitUnmigratedReported = false;
function noteAllowanceDebitRecorded(recorded: boolean): void {
  if (recorded || allowanceDebitUnmigratedReported) return;
  allowanceDebitUnmigratedReported = true;
  Sentry.captureException(
    new Error('job_allowance_debits is missing (migration 042 not applied): link-job allowance is not restorable'),
  );
}

/** Built per request, as the routes do. */
export function linkJobDeps(): LinkJobDeps {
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
    RATE_LIMIT_MSG: RATE_LIMITED_PER_CLIENT_MSG,
    entitlementMessage,
    consumeTrialInTx,
    captureException: (err: unknown) => Sentry.captureException(err),
    noteAllowanceDebitRecorded,
    invalidateEntitlement,
  };
}
