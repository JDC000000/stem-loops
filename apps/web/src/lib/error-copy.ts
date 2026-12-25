// Single source of user-facing error copy (PRD §6.2 + TSD §3.6). Rendered by error_code from
// this static map only — never interpolated from server state, never a stack trace.
//
// Copy rule (design v1.4, P7): `headline` is ONE sentence saying what happened; `action` is
// ONE sentence saying what to do. Never empty, never two sentences (test/error-copy-shape).
// Slice 1b brought the entries that broke it into line.
import type { FailedSongOptions } from '@/lib/jobs/retry-policy';

export const ERROR_COPY: Record<string, { headline: string; action: string }> = {
  // v1 pipeline codes
  DOWNLOAD_BLOCKED: { headline: 'YouTube is blocking us from getting this video right now.', action: 'Try again in a few minutes, or upload the file.' },
  DOWNLOAD_TIMEOUT: { headline: "We couldn't reach that video in time.", action: 'Check the link and try again.' },
  DOWNLOAD_INVALID_URL: { headline: "That doesn't look like a YouTube link.", action: 'Paste a full youtube.com or youtu.be URL.' },
  DOWNLOAD_AGE_RESTRICTED: { headline: "This video is age-restricted, so we can't get it.", action: 'Try another link, or upload the file.' },
  DOWNLOAD_PRIVATE: { headline: 'This video is private or unavailable.', action: 'Try another link, or upload the file.' },
  // QA-61: our proxy refused or failed the fetch (e.g. expired proxy credentials, HTTP 407).
  // Ours, not YouTube's and not the user's. No credit/refund wording: link jobs never spend a
  // credit. Whether the monthly song came back is not fixed copy (QA-64): the worker appends
  // a USAGE_RETURNED_SENTENCES line to the stored message only when it actually gave the unit
  // back (not for an anonymous job, a job from before migration 042, a rolled-over month or
  // an expired trial), so it cannot be stated here, where it would be shown unconditionally.
  // The job page shows the worker's stored sentence; this entry is the API-envelope copy.
  FETCH_PROXY_FAILED: {
    headline: 'Something went wrong on our end fetching this video.',
    action: 'Try again later.',
  },
  // Raised for provider-side failures: Replicate answering `failed`, the poll budget
  // running out, a cancelled prediction. None of those is about the song, and "Try a
  // different song" sent people away from a track that would work on a retry.
  SEPARATION_FAILED: {
    headline: 'Something broke on our end.',
    action: 'Add the same song again in a few minutes.',
  },
  EXTRACTION_FAILED: { headline: "We couldn't find a steady beat in this audio.", action: 'Try a longer song with a clear beat.' },
  UPLOAD_FAILED: { headline: "We got your song ready but couldn't save it.", action: 'Add the same song again.' },
  RATE_LIMITED: { headline: "We're busy or you've hit the limit.", action: 'Wait a moment and try again.' },
  INTERNAL_ERROR: { headline: 'Something went wrong on our end, and we have logged it.', action: 'Try again in a moment.' },
  // B8: the GLOBAL in-flight cap (admission.ts checkGlobalCapacity). Distinct from
  // RATE_LIMITED because it is not about this visitor at all — other people's songs fill
  // the queue. Returned as 503 + Retry-After: 120, which is what "a few minutes" means.
  AT_CAPACITY: {
    headline: "We're at capacity with other people's songs right now — not something you did.",
    action: 'Try again in a few minutes.',
  },

  // V3 billing codes (TSD §3.6)
  CHECKOUT_FAILED: {
    headline: "We couldn't start checkout.",
    action: 'Try again, or contact support if it keeps failing.',
  },
  UNAUTHENTICATED: {
    headline: 'Sign in to continue.',
    action: 'Create an account or sign in to access billing.',
  },
  NO_CUSTOMER: {
    headline: 'No billing account yet.',
    action: 'Make a purchase first — the billing portal opens after your first checkout.',
  },
  // Decision 1A: a plan checkout refused because a subscription is live (HTTP 409).
  // Mirrors lib/billing/checkout-guard.ts PLAN_ALREADY_ACTIVE_COPY.live (pinned by
  // test/checkout-live-sub-block.test.mjs).
  // B-8w "P": POST /api/billing/checkout while BILLING_CHECKOUT_ENABLED is not 'true' (HTTP 403).
  CHECKOUT_DISABLED: {
    // #835: true before launch and after a launch rollback alike (no "beta").
    headline: 'Checkout is not open right now.',
    action: 'Keep using the app on your current plan, and check back later.',
  },
  PLAN_ALREADY_ACTIVE: {
    headline: 'You already have a plan.',
    action: 'To change or cancel it, use Manage subscription on your Account page.',
  },
  // Mirrors lib/billing/checkout-guard.ts CHECKOUT_SUPERSEDED_COPY (HTTP 409).
  CHECKOUT_SUPERSEDED: {
    headline: 'Checkout was opened in two tabs at the same time.',
    action: 'Finish it in the other tab, or press the button again to start here.',
  },
  ENTITLEMENT_UNAVAILABLE: {
    headline: "We couldn't verify your plan right now.",
    action: 'Refresh in a moment — your access will be back as soon as billing is reachable.',
  },
  PLAN_NOT_FOUND: {
    headline: "We couldn't find that plan.",
    action: 'Head back to pricing and pick a plan.',
  },
  TRIAL_EXHAUSTED: {
    headline: "You've used all the songs in your free trial.",
    // #453 item 3: the trial is spent on song LINKS, and a credit never funds a link (013
    // trigger), so a credit pack is not offered here (RETRY_TRIAL_USED_MSG already says so).
    action: 'Pick a plan to keep adding songs.',
  },
  CREDIT_BALANCE_INSUFFICIENT: {
    headline: "You're out of credits.",
    // Since JON 30B-UPLOADS (2026-12-23) no route answers with this: an upload with no monthly
    // song and no credit is refused as FREE_MONTHLY_QUOTA_EXHAUSTED. Kept with the credit code.
    action: 'Buy a credit pack or pick a plan to upload more songs.',
  },
  FREE_MONTHLY_QUOTA_EXHAUSTED: {
    headline: "You've used all your free songs this month.",
    action: 'Your allowance resets at the start of next month.',
  },
  // LEGACY, kept so a stored error_code or an old client still resolves to
  // copy. Nothing throws it any more: TSD-V3-DELTA §1.2a (Pro/Studio
  // upload-only) was REVERSED by Jon on 2026-11-16, and every plan whose
  // catalog row lists YouTube may paste a link. The old sentence ("Credits,
  // Pro and Studio only work with files you upload.") is now false, so it is
  // not shown to anyone even here.
  PAID_LINK_INGEST_DISALLOWED: {
    headline: "We couldn't start that link.",
    action: 'Try again in a moment, or upload the audio file instead.',
  },
  PROMO_INVALID: {
    headline: "That promo code isn't valid.",
    action: 'Double-check the code or continue without one.',
  },
  BOT_CHALLENGE_FAILED: {
    headline: "We couldn't verify you're not a bot.",
    action: 'Complete the challenge again, or reload the page if it keeps failing.',
  },
};

export const DEFAULT_ERROR = ERROR_COPY.INTERNAL_ERROR;

// ── Beta: checkout hidden (#453, follows B-8w "P" / #455) ─────────────────────────────────
// While checkout is off, nothing may tell a user to buy. ERROR_COPY above keeps the
// checkout-ON sentences (they come back on their own when checkout reopens); these replace
// them while it is off. Same one-sentence + one-sentence shape (test/error-copy-shape).
// #835: "right now" / "check back later", never "during the beta": checkout is also off after a
// post-launch rollback (gate section 7), which no flag distinguishes from the beta.
export const CHECKOUT_OFF_COPY: Readonly<Record<string, { headline: string; action: string }>> = {
  TRIAL_EXHAUSTED: {
    headline: "You've used all the songs in your free trial.",
    action: "Plans aren't on sale right now, so check back later.",
  },
  CREDIT_BALANCE_INSUFFICIENT: {
    headline: "You're out of credits.",
    action: "Credit packs aren't on sale right now, so check back later.",
  },
};

/**
 * Whether checkout is on, read per call. The SAME rule as lib/billing/checkout-switch.ts
 * isCheckoutEnabled(): only the exact string 'true' in BILLING_CHECKOUT_ENABLED. Inlined, not
 * imported, because this module is loaded standalone by a dozen tests (transpiled into a
 * data: URL, where a relative import cannot resolve); test/error-copy-checkout-off.test.mjs
 * pins it to checkout-switch.ts. A server variable: in a browser bundle it reads as off,
 * and no client component renders these two codes (they come from API routes).
 */
export function checkoutEnabledNow(): boolean {
  return typeof process !== 'undefined' && process.env?.BILLING_CHECKOUT_ENABLED === 'true';
}

/** The copy for a code in the current checkout posture. */
export function errorCopy(code: string, checkoutEnabled: boolean = checkoutEnabledNow()): { headline: string; action: string } {
  if (!checkoutEnabled && CHECKOUT_OFF_COPY[code]) return CHECKOUT_OFF_COPY[code];
  return ERROR_COPY[code] ?? DEFAULT_ERROR;
}

// F72 (copy audit v1.3.1): RATE_LIMITED has two causes, and each gets its own sentence.
// Per-client: this visitor started songs or uploads too quickly (lib/admission.ts gate 1,
// checkUploadRate, checkBurstLimit's 3 starts a minute, and the atomic INSERT's per-IP WHERE).
// The routes that READ a song (its stems, its loops) keep their own "requests" sentence.
export const RATE_LIMITED_PER_CLIENT_MSG = "You're adding songs too fast. Wait a minute, then try again.";
// Spend ceiling: the rolling 24h processing budget for the whole site is used up (gate 3).
// Not about this visitor, so it must not say they went too fast.
export const RATE_LIMITED_SPEND_CEILING_MSG =
  "We've reached today's processing limit on our end. It's not something you did. Please try again later.";

// The Free plan's share of that budget is used up; the rest is kept for paid plans.
export const RATE_LIMITED_FREE_SPEND_MSG =
  "We've reached today's limit for Free songs on our end. It's not something you did. Please try again later.";
/** Songs in progress for one account (lib/admission.ts accountMaxInFlight). */
export const accountInFlightMessage = (max: number): string =>
  `You already have ${max} songs being made, the most at one time on your plan. Add this one when one of them is done.`;
/** The account is marked as deleted (lib/admission.ts claimAccountSlot). */
export const ACCOUNT_CLOSED_MSG = "This account is being deleted, so it can't start new songs.";
/** Files one account may send in 24 hours (lib/admission.ts accountUploadDailyCap). */
export const accountUploadDailyMessage = (max: number): string =>
  `You've sent us ${max} files in the last 24 hours, the most we can take in a day. Please try again later.`;

// QA track B, B-03: per-IP caps on signed-out link jobs (lib/admission.ts). Both are about
// this visitor's own usage, so they say what to do, and that signing in lifts them.
export const ANON_JOB_IN_FLIGHT_MSG =
  "You already have songs processing. Wait for one to finish, or sign in to add more.";
export const ANON_JOB_DAILY_MSG =
  "You've reached today's limit for songs without an account. Sign in to keep going, or try again tomorrow.";
// B-05: the per-IP daily cap on signed-out upload presigns (lib/admission.ts).
/** @deprecated UNUSED once PR #841 merges (#836: a signed-out upload answers 401 AUTH_REQUIRED
 *  before this cap is read, so this sentence can no longer reach a user). No link job uses it
 *  (links use ANON_JOB_DAILY_MSG). Kept because lib/admission.ts checkAnonUploadDailyRate()
 *  still imports it and #841 leaves that file alone; delete both together in a follow-up. */
export const ANON_UPLOAD_DAILY_MSG =
  "You've reached today's upload limit without an account. Sign in to keep going, or try again tomorrow.";

/** A paid plan asked for link ingest its plans.services row does not list. */
export const SERVICE_NOT_IN_PLAN_MSG =
  "YouTube links aren't switched on for your plan yet. Upload the audio file instead, or try again later.";

/** Internal detail (never shown) marking a free credit holder who pastes a link
 *  with the free monthly allowance used up. Credits fund uploads only (013
 *  trigger), and Jon capped links at the free allowance (2026-11-16, "Cap at
 *  5/month"), so the copy points them at the thing their credits do buy. */
export const LINK_CAP_CREDITS_DETAIL = 'link cap reached, credits held';
export const LINK_CAP_CREDITS_MSG =
  "You've used all your free songs this month. Your credits still work: upload the audio file instead.";

/** The sentence a user sees for an entitlement refusal. Never the thrown message: that can be a bare code or database text. */
export function entitlementMessage(code: string, detail?: string): string {
  if (code === 'ENTITLEMENT_UNAVAILABLE' && detail === 'quota exhausted') {
    return "You've used this month's allowance on your plan. Your account page shows when the period ends.";
  }
  // A paid plan whose catalog row does not (yet) list the link service — the
  // short window between the §1.2a-reversal deploy and migration 039. Not a
  // billing outage, so it must not borrow ENTITLEMENT_UNAVAILABLE's
  // "couldn't verify your plan" sentence.
  if (code === 'ENTITLEMENT_UNAVAILABLE' && detail === 'service not in plan') {
    return SERVICE_NOT_IN_PLAN_MSG;
  }
  // GET /api/jobs/:id/download on a plan without stem export. The sentence is
  // fixed text, so it is matched by equality, never by includes(): database
  // text that merely contains it must still fall through to ERROR_COPY.
  if (code === 'ENTITLEMENT_UNAVAILABLE' && detail === 'stem export is included in Studio only') {
    return 'stem export is included in Studio only';
  }
  if (code === 'FREE_MONTHLY_QUOTA_EXHAUSTED' && detail === LINK_CAP_CREDITS_DETAIL) {
    return LINK_CAP_CREDITS_MSG;
  }
  const c = errorCopy(code);
  return c.action ? `${c.headline} ${c.action}` : c.headline;
}

/**
 * Codes whose failed-job sentence comes from ERROR_COPY instead of the worker's stored
 * `error_message_user`. Deliberately a short allow-list. The worker has subclasses that
 * share a parent's code but carry a more accurate sentence of their own (FetchPausedError,
 * LiveStreamNotSupportedError, VideoBlocklistedError, LinkUnmeasurableError, the reaper's
 * poison message), and copy-audit v1.3 (#262) edited the worker strings, not this map.
 * Letting the map win for every code it knows would replace all of those with older text.
 * Add a code here only after its ERROR_COPY entry is audited and no subclass shares it.
 */
const FAILED_JOB_COPY_OVERRIDES: ReadonlySet<string> = new Set(['SEPARATION_FAILED', 'UPLOAD_FAILED']);

export const FAILED_JOB_FALLBACK = "We couldn't finish this song. Try another file.";

/**
 * QA-64. The sentence the worker appends to a failed job's stored `error_message_user` when,
 * and only when, it gave back the monthly-allowance unit or trial song that job spent
 * (worker/job_failure.py ALLOWANCE_RETURNED_SENTENCE / TRIAL_RETURNED_SENTENCE, then
 * UPLOAD_ADDED_SENTENCE when it also added a free upload; pinned
 * identical by test/allowance-restore.test.mjs). Its presence in the stored message IS
 * the record that it is true for this job, so the job page may repeat it, and never adds it
 * on its own.
 */
export const UPLOAD_ADDED_SENTENCE = 'We added a free upload to your account.';
export const USAGE_RETURNED_SENTENCES: readonly string[] = [
  "This didn't count toward your monthly songs.",
  "This didn't use one of your trial songs.",
  // Follows one of the two above, for a link YouTube blocked (job_failure.py LINK GIVE-BACK).
  UPLOAD_ADDED_SENTENCE,
];

/** After "Something broke on our end." on a failed song's page: the song is not the cause. */
export const SONG_IS_FINE = 'Your song is fine.';

/**
 * The sentence in a failed job's box on /jobs/[id]. For SEPARATION_FAILED (a provider
 * outage, not the song) the web map's sentence wins over the worker's "Try a different
 * song". Every other code shows the worker's stored sentence, then a generic line.
 * When the map wins, a USAGE_RETURNED_SENTENCES line the worker stored is kept (QA-64): it
 * is there only when it is true for this job, and replacing the message must not drop it.
 * Never includes the error code itself.
 */
export function failedJobMessage(job: { error_code?: string | null; error_message_user?: string | null }): string {
  const code = job.error_code ?? '';
  if (FAILED_JOB_COPY_OVERRIDES.has(code)) {
    const copy = ERROR_COPY[code];
    const stored = job.error_message_user ?? '';
    const returned = USAGE_RETURNED_SENTENCES.filter((s) => stored.includes(s));
    // No `action`: the button under it is the next step, and the two must not disagree (30C R2).
    const fine = code === 'SEPARATION_FAILED' ? SONG_IS_FINE : '';
    return [copy.headline, fine, ...returned].filter(Boolean).join(' ');
  }
  return job.error_message_user ?? FAILED_JOB_FALLBACK;
}

// ── "Try again" on a failed link song (#321; Phase B, B3) ──────────────────────────────────
// The failed-job box's own retry button. Its label differs from the poll panel's "Try again"
// (that one re-asks the server; this one starts the song again as a new job).
export const RETRY_BUTTON_LABEL = 'Try this song again';
/** What a retry spends, said before the tap. A charged retry spends only what came back. */
export const RETRY_COST_FREE = "This try is on us. It won't count toward your songs.";
export const RETRY_COST_CHARGED = 'This uses 1 of your songs, the one we gave back when this try failed.';
/** 429 from POST /api/jobs/:id/retry once a song has used its retries (cap 2, Jon D7). */
export const RETRY_LIMIT_MSG = "You've tried this song again twice. Paste the link again later to start it fresh.";
/** The job was already retried (a second tab): the button is replaced by a link to that try. */
export const RETRY_ALREADY_MSG = 'You already tried this song again.';
export const RETRY_GO_TO_LABEL = 'Go to the new try';
/** On a retry's own page, before the link to the job it retries. */
export const RETRY_OF_LABEL = 'Retry of';
export const RETRY_OF_LINK_TEXT = 'your earlier try';
/** A failed upload: its file is gone with the job, so the way back is a fresh upload. */
export const UPLOAD_AGAIN_LABEL = 'Upload again';
export const UPLOAD_AGAIN_MSG = "We can't try an uploaded file again. Upload it again to start over.";
/** QW-3: storage (R2) answered the upload PUT with an error status (expired presign, CORS 403,
 *  SignatureDoesNotMatch, or a 5xx; 500/502/503/504 are retried for 45 s first, and a 400/403
 *  once with a fresh presign), or the PUT failed before reaching storage in a way that is not a network/timeout error
 *  (e.g. xhr.send() throwing synchronously, RETRO868). Shown under the ToolForm upload-failed head.
 *  The raw provider body or engine error is never shown; it goes to the browser console only
 *  (lib/upload-client.ts). */
export const UPLOAD_STORAGE_REJECTED_MSG = 'Choose the file again and retry.';
/** Every try of the upload failed on the network: the connection, or something that blocks storage
 *  only (an extension, a firewall). Shown under the same head. */
export const UPLOAD_CONNECTION_LOST_MSG =
  'The file could not be sent. Check your connection, then try again. If this keeps happening, try another network or browser.';

// ── What else to do about a failed link song (30B items 3 and 4) ────────────────────────────
// Shown under the reason, from the `options` GET /api/jobs/:id/retry computes for THIS account.
export const UPLOAD_FILE_LABEL = 'Upload the file';
export const LINKS_OFF_STEP = 'YouTube links are off right now, so upload the file to try again.';
export const UPLOAD_FILE_INSTEAD_LABEL = 'Upload the file instead';
export const TRY_ANOTHER_LINK_LABEL = 'Try another link';
export const GO_TO_SONGS_LABEL = 'Go to your songs';
export const UPLOAD_USES_PLAN_MSG = 'An upload counts as 1 of your monthly songs.';
/** After "We added a free upload", on Free: the month is spent first, then that upload. */
export const UPLOAD_USES_PLAN_FIRST_MSG = `${UPLOAD_USES_PLAN_MSG} The free upload is 1 credit, for when those run out.`;
export const SEE_PRO_LABEL = 'See Pro';
/** `freeUploadAdded`: the message above just said "free upload", so say that it is a credit. */
export function uploadUsesCreditMessage(credits: number, freeUploadAdded = false): string {
  if (freeUploadAdded) return `A free upload is 1 credit. You have ${credits}.`;
  return credits === 1 ? 'An upload uses your 1 credit.' : `An upload uses 1 of your ${credits} credits.`;
}
// The button and the line of a failed link song, the same on its own page (JobView) and in Download loops.
const canUpload = (o: FailedSongOptions): boolean => o.upload_helps && o.upload !== 'none';

/** The ways on for a failed link song, in order. The first is the main one when it can't be retried. */
export function otherWaysActions(o: FailedSongOptions, eligible: boolean): { href: string; label: string; testid: string }[] {
  const actions: { href: string; label: string; testid: string }[] = [];
  if (canUpload(o)) {
    actions.push({ href: '/#tool', label: eligible ? UPLOAD_FILE_INSTEAD_LABEL : UPLOAD_FILE_LABEL, testid: 'job-upload-file' });
  }
  // One step: with "Try this song again" on screen, another link is not the way to this song.
  if (o.links === 'ok' && !eligible) actions.push({ href: '/#tool', label: TRY_ANOTHER_LINK_LABEL, testid: 'job-another-link' });
  if (!actions.length) actions.push({ href: '/history', label: GO_TO_SONGS_LABEL, testid: 'job-go-to-songs' });
  return actions;
}

/** What that upload costs, or null where none is offered. */
export function uploadCostNote(o: FailedSongOptions, freeUploadAdded = false): string | null {
  if (!canUpload(o)) return null;
  if (o.upload === 'credit') return uploadUsesCreditMessage(o.credits, freeUploadAdded);
  return freeUploadAdded && !o.paid && o.credits > 0 ? UPLOAD_USES_PLAN_FIRST_MSG : UPLOAD_USES_PLAN_MSG;
}

/** Why the button says "Upload the file" for a song that came from a link, unless `message` says it already. */
export function linksOffStep(message: string, options: FailedSongOptions | null | undefined): string {
  if (options?.links !== 'off' || !canUpload(options)) return '';
  return message.includes('YouTube link') ? '' : ` ${LINKS_OFF_STEP}`;
}

/** `timeZone` is for tests; the page uses the browser's own, as the Account page does. */
export function songsUsedUpMessage(resetsAt: string | null, timeZone?: string): string {
  return withResetDay("You've used all your songs for this month.", resetsAt, timeZone);
}
/** Only trial songs are left: they start a link, so the box offers one, but never an upload. */
export function trialLinksOnlyMessage(resetsAt: string | null, timeZone?: string): string {
  return withResetDay("Your trial songs work for links, not uploads. You've used all your monthly songs.", resetsAt, timeZone);
}
function withResetDay(head: string, resetsAt: string | null, timeZone?: string): string {
  const s = resetDaySentence(resetsAt, timeZone);
  return s ? `${head} ${s}` : head;
}
/** "You get more on January 1.", or '' when there is no usable date (29B R9: the home form's out-of-songs answer). */
export function resetDaySentence(resetsAt: string | null, timeZone?: string): string {
  const t = resetsAt ? new Date(resetsAt) : null;
  if (!t || Number.isNaN(t.getTime())) return '';
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, month: 'long', day: 'numeric' }).format(t);
  return `You get more on ${day}.`;
}
/**
 * The home form's out-of-songs sentence, with the day said ONCE. The server's sentence says "the start
 * of next month", which is midnight UTC: December 31 in the Americas. So where the day itself is shown
 * (in the visitor's own time zone), it replaces that half. Any other message is kept whole.
 */
export function usedUpWithDay(message: string, resetDay: string): string {
  if (!resetDay) return message;
  const said = [entitlementMessage('FREE_MONTHLY_QUOTA_EXHAUSTED'), entitlementMessage('ENTITLEMENT_UNAVAILABLE', 'quota exhausted')];
  return `${said.includes(message) ? message.slice(0, message.indexOf('.') + 1) : message} ${resetDay}`;
}

/** The wait, said honestly. The busy case covers a queue and slow YouTube tries. */
export const WAIT_MSG =
  "Usually about 5 minutes. When it's busy it can take 30 minutes or more. You can close this page; your song will be in your Song library.";
/** A song waiting for its automatic retry: the retry line already says how long. */
export const WAIT_CLOSE_MSG = 'You can close this page.';

/** RATE_LIMITED parent still cooling down. */
export const RETRY_COOLDOWN_MSG = 'Wait a minute, then try this song again.';
/** 402 from a retry whose given-back trial song has been used since. Credit packs never fund a
 *  link (013 trigger), so this does not offer one, unlike the generic TRIAL_EXHAUSTED line. */
export const RETRY_TRIAL_USED_MSG = "The trial song we gave back has been used since, so this one can't be tried again. Pick a plan to keep adding songs.";
/** The same refusal while checkout is hidden (#453): no "Pick a plan" when nothing can be bought. */
export const RETRY_TRIAL_USED_MSG_CHECKOUT_OFF =
  "The trial song we gave back has been used since, so this one can't be tried again. Plans aren't on sale right now, so check back later.";
/** #476: the CLIENT fallback (JobView) for a trial_used answer that lacks `message`. The checkout
 *  switch is a server variable and reads as off in the browser, so the client must not pick a
 *  posture: this sentence is true with checkout on or off. The server always sends the message. */
export const RETRY_TRIAL_USED_FALLBACK_MSG = "The trial song we gave back has been used since, so this one can't be tried again.";
/** RETRY_TRIAL_USED_MSG in the current checkout posture (read per call, like errorCopy()). */
export function retryTrialUsedMessage(checkoutEnabled: boolean = checkoutEnabledNow()): string {
  return checkoutEnabled ? RETRY_TRIAL_USED_MSG : RETRY_TRIAL_USED_MSG_CHECKOUT_OFF;
}

// ── Start refusals: quota and burst (beta QA S1/S2, QW-1) ──────────────────────────────────
// checkMonthlyQuota (402 `quota_exceeded`) and checkBurstLimit (429 `rate_limit_burst`) used to
// answer with no `message`, so a free user out of songs who pasted a link read "Something went
// wrong on our end". The servers now send the sentence; these are the same sentences, used as
// the client's fallback for a body without one (an older server, a proxy). No 'buy' wording:
// FREE_MONTHLY_QUOTA_EXHAUSTED has no CHECKOUT_OFF_COPY variant because it needs none.

/** The sentence for a refused job start, from a parsed error body. `fallback` when nothing fits. */
export function startRefusalMessage(body: unknown, fallback: string): string {
  const b = (body && typeof body === 'object' ? body : {}) as { message?: unknown; code?: unknown };
  if (typeof b.message === 'string' && b.message.trim()) return b.message;
  if (b.code === 'quota_exceeded') return entitlementMessage('FREE_MONTHLY_QUOTA_EXHAUSTED');
  if (b.code === 'rate_limit_burst') return RATE_LIMITED_PER_CLIENT_MSG;
  return fallback;
}

/**
 * A refusal that the same request cannot get past by trying again soon: 402 (the month's
 * allowance, trial or credits are used up). The UI must not offer "Try again" for it. A 429 or
 * 503 passes with time, so it keeps its retry.
 */
export function isFinalStartRefusal(status: number): boolean {
  return status === 402;
}
