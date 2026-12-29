// "Try again" on a failed song (#321; Phase B, B3). Which failed jobs get the button, as a
// pure function, so the GET (button shown?) and the POST (retry allowed?) of
// app/api/jobs/[id]/retry cannot disagree, and every cell is testable without I/O.
//
// Decided (brief B3; #321; Jon):
//   * Link songs only (Q-F). A failed UPLOAD gets "Upload again", never a retry: its source
//     file is deleted with the job's 24 h window, and a retry must not reuse its R2 key.
//   * Retryable codes are #321's list: the failure can go away on its own. Never retryable:
//     DOWNLOAD_INVALID_URL / DOWNLOAD_PRIVATE / DOWNLOAD_AGE_RESTRICTED — same result every
//     time. RATE_LIMITED is retryable after a cooldown. Every other code (EXTRACTION_FAILED,
//     the UPLOAD_* codes, an unknown code) gets no button.
//   * At most RETRY_CAP retries per original, read from jobs.retry_depth (migration 045) and
//     never from the retry_of chain, which the sweep breaks. A job is retried at most once
//     (jobs.retried_at).
//   * Owner only. An anonymous job (user_id NULL) and a demo song get no button, and the
//     caller is told "not found" exactly as GET /api/jobs/:id would tell a non-owner.
//   * No outage breaker (Q-A): nothing here reads a health or canary signal.
import { RETRY_CAP, mirrorRestoreCharge } from '@/lib/jobs/create-link-job';

export { RETRY_CAP, mirrorRestoreCharge };

/** #321 constraint 4: the failure is transient, so the same link may well work next time. */
export const RETRYABLE_CODES: readonly string[] = [
  'DOWNLOAD_BLOCKED',
  'DOWNLOAD_TIMEOUT',
  'FETCH_PROXY_FAILED',
  'SEPARATION_FAILED',
  'UPLOAD_FAILED',
  'INTERNAL_ERROR',
];

/** #321: the same result every time. Listed so the table test can pin them as refused. */
export const NEVER_RETRY_CODES: readonly string[] = [
  'DOWNLOAD_INVALID_URL',
  'DOWNLOAD_PRIVATE',
  'DOWNLOAD_AGE_RESTRICTED',
];

/**
 * The worker's sentence for a video YouTube says does not exist (errors.py VideoGoneError). It is
 * stored as DOWNLOAD_BLOCKED, so only the sentence tells it from a block that can clear. Pinned
 * to errors.py by test/job-retry.test.mjs.
 */
export const VIDEO_GONE_MESSAGE = "We couldn't find that video on YouTube.";

/** RATE_LIMITED: shown again only once this long has passed since the job last changed. */
export const RATE_LIMITED_COOLDOWN_S = 60;

/** The job columns the decision needs, straight from the row. */
export interface RetryCandidate {
  user_id: string | null | undefined;
  is_demo?: boolean | null;
  input_kind: string | null | undefined;
  status: string;
  error_code: string | null | undefined;
  error_message_user?: string | null;
  retry_depth: number | null | undefined;
  retried_at: string | Date | null | undefined;
  updated_at: string | Date | null | undefined;
}

export type RetryDecision =
  | { kind: 'not_found' }
  | { kind: 'none' }
  | { kind: 'upload_again' }
  | { kind: 'already_retried' }
  | { kind: 'cap_reached' }
  | { kind: 'cooldown'; retry_after_s: number }
  | { kind: 'eligible'; retries_left: number };

export function decideRetry(job: RetryCandidate, callerId: string | null, nowMs: number = Date.now()): RetryDecision {
  // Owner only: a demo song, an anonymous job, someone else's job, or no session → not found.
  if (job.is_demo === true) return { kind: 'not_found' };
  if (callerId === null || typeof job.user_id !== 'string' || job.user_id !== callerId) return { kind: 'not_found' };
  if (job.status !== 'failed') return { kind: 'none' };
  if (job.input_kind === 'upload') return { kind: 'upload_again' };
  if (job.input_kind !== 'youtube') return { kind: 'none' };
  const code = job.error_code ?? '';
  const rateLimited = code === 'RATE_LIMITED';
  if (!rateLimited && !RETRYABLE_CODES.includes(code)) return { kind: 'none' };
  if ((job.error_message_user ?? '').startsWith(VIDEO_GONE_MESSAGE)) return { kind: 'none' };
  if (job.retried_at !== null && job.retried_at !== undefined) return { kind: 'already_retried' };
  const depth = Number(job.retry_depth ?? 0);
  if (!(depth < RETRY_CAP)) return { kind: 'cap_reached' };
  if (rateLimited) {
    const at = job.updated_at ? new Date(job.updated_at).getTime() : NaN;
    const waited = Number.isFinite(at) ? (nowMs - at) / 1000 : 0;
    if (waited < RATE_LIMITED_COOLDOWN_S) {
      return { kind: 'cooldown', retry_after_s: Math.max(1, Math.ceil(RATE_LIMITED_COOLDOWN_S - waited)) };
    }
  }
  return { kind: 'eligible', retries_left: RETRY_CAP - depth };
}

// ── What else a failed link song's owner can do ─────────────────────────────────────────────
// "Upload the file" was said to people who had no way to upload (then: Free with no credits), and
// "Start a new song" to people with no songs left. The GET answers what THIS account can do,
// by the same rules as the gates (enforceEntitlement 'start_job_upload' and the monthly quota).

/** The failures an upload gets round: we could not get the audio from the link. */
export const UPLOAD_HELPS_CODES: readonly string[] = [
  'DOWNLOAD_BLOCKED',
  'DOWNLOAD_TIMEOUT',
  'DOWNLOAD_PRIVATE',
  'DOWNLOAD_AGE_RESTRICTED',
  'FETCH_PROXY_FAILED',
];

/**
 * The worker's sentences for a link refused because links are switched off there (errors.py
 * FetchPausedError and YoutubeInputDisabledError). Both are stored as INTERNAL_ERROR, so only the
 * sentence tells them apart. Pinned to errors.py by test/job-retry.test.mjs.
 */
export const LINKS_OFF_MESSAGES: readonly string[] = [
  'YouTube links are paused right now.',
  "YouTube links aren't available right now.",
];
/** How long such a failure is taken to mean "still off". After that the retry comes back. */
export const LINKS_OFF_ASSUMED_MS = 60 * 60 * 1000;

/**
 * Would starting this link again be refused because links are switched off? Yes while this app's
 * own switch is off (the first gate of every link start), and for an hour after the worker
 * refused this very song for that reason. Never for good: a pause ends.
 */
export function linksOffFor(
  job: { error_message_user?: string | null; updated_at?: string | Date | null },
  linksEnabled: boolean,
  nowMs: number = Date.now(),
): boolean {
  if (!linksEnabled) return true;
  // The sentence may be followed by "This didn't count toward your monthly songs."
  const m = job.error_message_user ?? '';
  if (!LINKS_OFF_MESSAGES.some((s) => m.startsWith(s))) return false;
  const at = job.updated_at ? new Date(job.updated_at).getTime() : NaN;
  return Number.isFinite(at) && nowMs - at < LINKS_OFF_ASSUMED_MS;
}

export interface FailedSongOptions {
  /** Uploading the file would get round this failure. */
  upload_helps: boolean;
  /** 'plan': spends a monthly song. 'credit': the month is used up, so 1 credit. 'none': this account can't. */
  upload: 'plan' | 'credit' | 'none';
  credits: number;
  /** 'used_up': no monthly songs left. 'off': links are switched off for everyone. */
  links: 'ok' | 'used_up' | 'off';
  /** A monthly song is left for a link. A live trial does not count: a retry can't spend it instead. */
  monthly_left: boolean;
  /** When the monthly songs come back, or null when that is not known. */
  resets_at: string | null;
  paid: boolean;
  /** Checkout is open, so the page may point at credits and Pro. */
  can_buy: boolean;
}

export function failedSongOptions(a: {
  errorCode: string | null | undefined;
  errorMessage: string | null | undefined;
  planCode: string;
  used: number;
  quota: number | null;
  resetsAt: string | null;
  credits: number;
  /** Songs left in a live trial: they fund a new link even when the month is used up. */
  trialSongs: number | null;
  linksOff: boolean;
  checkoutEnabled: boolean;
}): FailedSongOptions {
  const paid = a.planCode === 'pro' || a.planCode === 'studio';
  const songsLeft = a.used < (a.quota ?? 0);
  const saysUpload = (a.errorMessage ?? '').includes('pload the audio file instead');
  let upload: FailedSongOptions['upload'] = 'none';
  if (songsLeft) upload = 'plan';
  else if (!paid && a.credits > 0) upload = 'credit';
  return {
    upload_helps: a.linksOff || UPLOAD_HELPS_CODES.includes(a.errorCode ?? '') || saysUpload,
    upload,
    credits: a.credits,
    links: a.linksOff ? 'off' : songsLeft || (!paid && (a.trialSongs ?? 0) > 0) ? 'ok' : 'used_up',
    monthly_left: songsLeft,
    resets_at: a.resetsAt,
    paid,
    can_buy: a.checkoutEnabled,
  };
}
