// The /pricing feature bullets, derived from the plan row.
//
// This lives outside `app/pricing/page.tsx` because a Next.js App Router page
// may only export a fixed set of fields (`default`, `metadata`, `dynamic`, …).
// Exporting `features`/`benefitLine` from the page compiled under
// `tsc --noEmit` but failed `next build` with:
//
//   Type error: Page "src/app/pricing/page.tsx" does not match the required
//   types of a Next.js Page.  "quotaLine" is not a valid Page export field.
//
// A separate module is also what makes the bullets testable without pulling
// `next`, `@/lib/db` and a client component into the test process.
//
// ---------------------------------------------------------------------------
// The defect this file exists to prevent
//
// `features()` used to key the quota sentence off `monthly_job_quota >= 100000`
// and otherwise print the literal '3 songs per day, no account needed'. So the
// number on the page was not the number in the column, and **changing the
// quota could not change the page** — it said "3 songs per day" for a plan
// metered at 90 per month. Every bullet here is now either read off the row or
// true of every plan.
//
// Gated by `apps/web/test/pricing-features-table.test.mjs`, which checks the
// output against migrations 034 + 037 AND against a ban list of capabilities a
// buyer cannot actually reach in the app.

/** The plan fields the copy needs. Structurally satisfied by the page's `Plan`
 *  and by a row from `public.plans`. */
export type PlanCopyInput = {
  monthly_job_quota: number;
  services: string[];
  /** plans.code. Drives the retention bullet; absent or unknown -> no retention bullet. */
  code?: string;
};

/** How long each plan keeps a song (Jon, 2026-11-15; Free 7 days, Jon 2026-12-22). Free's 7 days is
 *  exact (FREE_RETENTION_HOURS in lib/retention.ts); Pro and Studio is JOB_RETAINED_UNTIL_SQL in
 *  lib/retention.ts and RETAINED_UNTIL_SQL in the worker's cleanup.py. */
export const RETENTION_BULLET: Readonly<Record<string, string>> = {
  free: 'Audio deleted after 7 days; title, BPM and key stay in your library',
  pro: 'Song library: kept while you subscribe, plus 30 days',
  studio: 'Song library: kept while you subscribe, plus 30 days',
};

// Link-import services that are ACTUALLY IMPLEMENTED, and therefore the only
// ones this page may name. Spotify and SoundCloud were listed here and carried
// on the free plan row, so the page advertised both — neither has a downloader,
// a route or an error code anywhere in the repo. Migration 034 drops them from
// `plans.services`; this map is the second half of the same fix, so a row that
// re-acquires an unbuilt service still cannot be advertised. An unrecognised
// service is dropped, never printed raw: the old `?? s` fallback would have
// rendered a bare "spotify" straight from the database.
export const SERVICE_LABEL: Record<string, string> = { youtube: 'YouTube' };

// `plans.monthly_job_quota` counts songs converted to play-along, and the
// enforcement is checkMonthlyQuota() comparing entitlements.jobs_used against
// it, rolled to the current calendar month. The period is stated here because
// the previous copy said "per day", which no code implements.
export const QUOTA_PERIOD = 'month';

/** The quota, stated ONCE per card (design P6; Slice 1b follow-up). Each card
 *  used to say it twice — "50 songs a month" as the lead line and "50 tracks
 *  converted to play-along per month" as the first bullet. This line is now
 *  the only one, read off monthly_job_quota, in the word the rest of the site
 *  uses ("songs"). Deliberately the quota ONLY: retention is stated once per
 *  card, in RETENTION_BULLET's exact wording, among the bullets, so there is
 *  no second, paraphrased retention promise to drift from it. */
export function benefitLine(p: PlanCopyInput): string {
  const n = p.monthly_job_quota;
  return `${n} ${n === 1 ? 'song' : 'songs'} a ${QUOTA_PERIOD}`;
}

/** The feature bullets for one plan.
 *
 *  Every bullet must be something the app can deliver for THAT plan today:
 *
 *   - the quota is NOT a bullet: benefitLine() above states it once;
 *   - link import is named only for implemented services the row actually
 *     carries. Its ABSENCE is rendered only as the neutral 'Works with audio
 *     files you upload' (audit F14), never as a loss. The old code
 *     pushed "File uploads only (no link import)" on the paid tiers, which
 *     turned $4.99 into an advertised loss of a free-tier feature;
 *   - 24-bit WAV loop download is listed for every plan because that is the
 *     truth: worker/encoder/wav_encoder.py writes PCM_24 for all loops and the
 *     landing page has always offered it with no account. It is a real feature
 *     and NOT a paid differentiator, so it is not gated on export_wav24.
 *
 *  Deliberately absent, for now: "Stem export". Migration 037 sets
 *  export_stems true on Studio and GET /api/jobs/[id]/download enforces it,
 *  but nothing in the UI calls that route yet, so a Studio buyer would have
 *  no way to find the feature the bullet promised. The bullet ships with the
 *  download button: when that lands, gate a "Stem export" bullet on
 *  p.export_stems here AND change "turning export flags on cannot add a
 *  bullet" in pricing-features-table.test.mjs in the same change. */
export function features(p: PlanCopyInput, billingEnforced: boolean = false): string[] {
  const out: string[] = [];
  const named = p.services.map((s) => SERVICE_LABEL[s]).filter((l): l is string => !!l);
  if (named.length) out.push(`Link import: ${named.join(', ')}`);
  // No implemented link service (no plan since 039 gave Pro and Studio YouTube): say what
  // the plan works on, neutrally.
  // Never a negative bullet: pricing-features-table.test.mjs bans "uploads only".
  else out.push('Works with audio files you upload');
  // D1 (Jon, 2026-12-07, LEDGER-26A row 122): with BILLING_ENFORCED on, a Free account's
  // upload is refused without a credit (entitlements.ts enforceEntitlement 'start_job_upload':
  // CREDIT_BALANCE_INSUFFICIENT) and the monthly allowance funds links only. Said on the Free
  // card only, and only while the flag is on, so the card is true on both sides of it.
  if (billingEnforced === true && p.code === 'free') out.push(FREE_ENFORCED_BULLET);
  // Pro and Studio only, and on both sides of the flag: chargeCredit in app/api/jobs/route.ts is
  // false for these two plans whatever BILLING_ENFORCED says, and bumpJobsUsed meters the upload.
  if (p.code === 'pro' || p.code === 'studio') out.push(PAID_UPLOADS_BULLET);
  out.push('Loop download — 24-bit WAV');
  const keep = p.code ? RETENTION_BULLET[p.code] : undefined;
  if (keep) out.push(keep);
  return out;
}

// ─── what each plan card offers, by who is looking (QA A-10, 2026-11-18) ──────
// Signed in, /pricing was not plan-aware: a Free user was offered "Start free" (a
// link home) and a Pro subscriber "Get Pro". Display only — checkout is untouched.
//
// MONEY RULE (review of #301, F-1/F-2/R2-2): /api/billing/checkout opens a NEW
// subscription (Stripe mode 'subscription'); since decision 1A it refuses (409) when one is live.
// So the page offers a plan checkout only when the caller passes current = 'free',
// which pricing/page.tsx does only for a viewer whose effective plan is Free AND who
// has no live subscription row (lib/billing/pricing-plan-state.ts). Everyone else —
// Pro/Studio, a live-but-effectively-free subscription, an unreadable plan — is sent
// to /account (the billing portal). This is a DISPLAY rule: it does not stop a
// direct POST to checkout; the server-side guard does (lib/billing/checkout-guard.ts, 1A).
//   * signed out: unchanged (Start free, and Get <plan> through sign-in, Pro lime);
//   * Free: "Current plan" on Free (neutral, not a control); checkout for paid
//     plans, Pro carrying the highlight and the page's one lime fill;
//   * Pro / Studio: "Current plan" on theirs; "Change plan" (another paid plan) or
//     "Manage plan" (Free), quiet links to /account; no highlight, no lime;
//   * plan unknown (read failed, or a code this page does not know): quiet
//     "Manage plan" links to /account on every card and a neutral note; no lime.
export type PlanCta =
  | { kind: 'start-free' }
  | { kind: 'sign-in'; primary: boolean }
  | { kind: 'checkout'; primary: boolean }
  | { kind: 'current' }
  | { kind: 'manage' }
  | { kind: 'change' }
  // B-8w "P" (Jon, 2026-11-25): checkout is off during the beta (lib/billing/checkout-switch.ts).
  // A card that would offer a purchase (checkout, or "Get <plan>" through sign-in) shows
  // non-purchasable copy instead: no button, no link.
  | { kind: 'unavailable' };

const PLAN_RANK: Readonly<Record<string, number>> = { free: 0, pro: 1, studio: 2 };
/** The viewer's plan when it is one this page knows, else null (treated as unknown). */
const knownPlan = (current: string | null): string | null => (current !== null && current in PLAN_RANK ? current : null);

/** The plan code that gets the highlight and the one lime action, or null for none. */
export function featuredPlan(planCodes: readonly string[], signedIn: boolean, current: string | null): string | null {
  // Signed out, or signed in on Free: Pro. Anyone else gets no checkout, so nothing is featured.
  if (!signedIn || knownPlan(current) === 'free') return planCodes.includes('pro') ? 'pro' : null;
  return null;
}

/** What the card for `code` offers this viewer. `current` is null when unknown.
 *  `checkoutEnabled` is isCheckoutEnabled() from lib/billing/checkout-switch.ts, passed by the
 *  page; anything but `true` (including a caller that omits it) means checkout is OFF, so no
 *  card offers a purchase: 'checkout' and 'sign-in' become 'unavailable'. */
export function planCta(code: string, signedIn: boolean, current: string | null, featured: string | null, checkoutEnabled: boolean): PlanCta {
  const purchase = (primary: boolean, kind: 'checkout' | 'sign-in'): PlanCta =>
    checkoutEnabled === true ? { kind, primary } : { kind: 'unavailable' };
  if (!signedIn) return code === 'free' ? { kind: 'start-free' } : purchase(code === featured, 'sign-in');
  const plan = knownPlan(current);
  if (plan === null) return { kind: 'manage' };
  if (code === plan) return { kind: 'current' };
  if (plan === 'free') return purchase(code === featured, 'checkout');
  // A paying viewer: never a checkout (it would open a second subscription).
  return code === 'free' ? { kind: 'manage' } : { kind: 'change' };
}

// ─── paid launch copy (gate row 11; Jon's D1, D3, D6 of 2026-12-07, LEDGER-26A row 122) ──────

/** The BILLING_ENFORCED rule, read per call. The SAME rule as lib/billing/entitlements.ts
 *  billingEnforced(): only the exact string 'true'. Inlined, not imported, because this module
 *  is import-free (the pricing and terms tests load it standalone) and entitlements.ts pulls in
 *  the database; test/launch-copy.test.mjs pins the two rules to each other. */
export function billingEnforcedNow(env: Record<string, string | undefined> = process.env): boolean {
  return env.BILLING_ENFORCED === 'true';
}

/** Free card bullet while BILLING_ENFORCED is on (D1). */
export const FREE_ENFORCED_BULLET = 'Monthly songs are song links; each file you upload uses 1 credit';

/** Pro and Studio card bullet. test/jobs-upload-single-debit.test.mjs proves it on the real route. */
export const PAID_UPLOADS_BULLET = 'Uploads need no credits; they count toward your monthly songs.';

/** D3: live prices are tax-inclusive (set per Stripe Price, Part A step 2). The checkout code
 *  never sets automatic_tax (lib/billing/providers/stripe.ts, both sessions.create calls), so
 *  Stripe adds nothing on top of the listed amount. */
export const PRICES_INCLUDE_TAX = 'All prices are in Canadian dollars and include tax.';

/** The Free monthly quota migration 034 seeds; the beta raised it in the DB by hand. */
export const STANDARD_FREE_QUOTA = 5;
/** D6: the day the Free quota goes back to STANDARD_FREE_QUOTA (a prod DB write by Jon, row 28; moved from 2026-12-26 to 2027-01-05 by Jon 2026-12-18, LEDGER-29B row 10; to 2027-01-31 by Jon 2026-12-22, LEDGER-29B row 75). */
export const FREE_QUOTA_RETURN_DAY = '2027-01-31';
/** The /pricing notice stops showing at the end of that day in Vancouver: 00:00 on 2027-02-01 in
 *  Vancouver, which is UTC-7 all year since 2026-11-01 (no PST), so 07:00Z. */
export const FREE_QUOTA_NOTICE_UNTIL = Date.parse('2027-02-01T07:00:00Z');

/** /pricing notice (D6), or null. Shown only while the Free row is above the standard quota AND
 *  the return day has not ended: once Jon writes 5 the notice goes, and it can never announce a
 *  return day that has passed. */
export function freeQuotaNotice(freeQuota: number | null | undefined, now: number = Date.now()): string | null {
  if (typeof freeQuota !== 'number' || !(freeQuota > STANDARD_FREE_QUOTA)) return null;
  if (!(now < FREE_QUOTA_NOTICE_UNTIL)) return null;
  return `Beta: the Free plan's monthly limit is raised for now. It goes back to ${STANDARD_FREE_QUOTA} songs a month on 31 January 2027, and songs already used this month still count.`;
}

/** Terms (D6): no figure (the terms page carries no monthly number), and true before and after
 *  the day, because the page is static and is only rebuilt on a deploy. */
export const TERMS_FREE_QUOTA_NOTICE =
  'The higher Free limit set for the beta ends on 31 January 2027; from then the Free limit is the standard one shown on the pricing page.';

/** What the Free plan's monthly number counts on the terms page: links only once uploads cost credits (D1). */
export function termsFreeUnit(billingEnforced: boolean): string {
  return billingEnforced === true ? 'song links' : 'songs';
}

/** The sentences after the Free plan sentence on /terms, for each side of both switches. The
 *  terms page is static, so both are read at build; a rollback (delete either variable, then
 *  Redeploy, gate section 7) rebuilds the page into the matching branch. */
export function termsPaidSentences(billingEnforced: boolean, checkoutEnabled: boolean): string {
  const prices = ' Prices are on the same page, in Canadian dollars, and include tax.';
  if (billingEnforced === true) {
    // Free plan only: a Pro or Studio upload runs on the plan quota and debits no credit
    // (app/api/jobs/route.ts chargeCredit; entitlements.ts 'start_job_upload').
    const upload = ' On the Free plan, each file you upload while signed in uses one credit (credits do not add song links).';
    return checkoutEnabled === true
      ? `${upload} Paid plans (Pro or Studio) cover more songs, from links and uploads alike.${prices}`
      : `${upload} Paid plans (Pro or Studio) and credits aren\u2019t on sale right now.${prices}`;
  }
  return checkoutEnabled === true
    ? ` For more than that you need a paid plan (Pro or Studio), or credits for uploaded files (credits do not add song links).${prices}`
    : ` Paid plans (Pro or Studio) and credits for uploaded files (credits do not add song links) cover more than that, but they aren\u2019t on sale right now.${prices}`;
}
