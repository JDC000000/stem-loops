// Founding-member offer (Jon, 2026-12-18; lane 29B).
//
//   "C$39 for your first year of Pro (save 35%), first 100 members", from Wed 30 Dec 2026 until
//   100 are sold or 14 March 2027, whichever is first.
//
// ONE function decides whether the offer is open, for /pricing (the banner) and for
// POST /api/billing/checkout (whether the founding coupon is applied). Import-free, so route and
// page tests load the real module; the count is read through the caller's query function.
//
// How it is sold: an ANNUAL Pro subscription (STRIPE_PRICE_PRO_ANNUAL, the normal annual price
// Jon sets in Stripe) with a Stripe coupon (STRIPE_COUPON_FOUNDING: amount off = annual price
// minus C$39, duration once, max_redemptions 100, redeem_by FOUNDING_END_MS). The coupon's
// max_redemptions is the hard stop at 100; founding_redemptions (migration 049, written by the
// webhook) is our count, for the "n of 100 left" line and to stop offering it at 100.
//
// Fail closed: the flag off, any env missing or malformed, the count unreadable (049 not applied
// yet), or 100 recorded -> closed. Closed means no banner and no coupon, never an error page.

/** 00:00 Wed 30 Dec 2026 in Vancouver. Vancouver is UTC-7 all year since BC's permanent time
 *  (tzdata 2026e), so local midnight is 07:00Z. Open when now >= this. */
export const FOUNDING_START_MS = Date.UTC(2026, 11, 30, 7, 0, 0);
/** 24:00 Sun 14 Mar 2027 in Vancouver (14 March is the last day). Open when now < this. The
 *  Stripe coupon's redeem_by is this instant in seconds: 1805094000. */
export const FOUNDING_END_MS = Date.UTC(2027, 2, 15, 7, 0, 0);
/** The first 100 members. */
export const FOUNDING_CAP = 100;
/** C$39.00 for the first year, tax included (live prices are tax-inclusive). */
export const FOUNDING_PRICE_CAD_CENTS = 3900;

export const FOUNDING_FLAG_ENV = 'FOUNDING_OFFER';
export const FOUNDING_COUPON_ENV = 'STRIPE_COUPON_FOUNDING';
export const PRO_ANNUAL_PRICE_ENV = 'STRIPE_PRICE_PRO_ANNUAL';
export const PRO_ANNUAL_DISPLAY_ENV = 'PRO_ANNUAL_PRICE_CAD_CENTS';

/** The 409 code POST /api/billing/checkout answers when a founding checkout is asked for but the
 *  offer is closed, or this account has already had it. */
export const FOUNDING_OFFER_CLOSED = 'FOUNDING_OFFER_CLOSED';
export const FOUNDING_OFFER_CLOSED_COPY = 'The founding offer is not available for this account right now.';

export type FoundingClosedReason =
  | 'flag_off'
  | 'not_started'
  | 'ended'
  | 'env_missing'
  | 'count_unavailable'
  | 'sold_out';

export type FoundingOfferState =
  | { open: true; left: number; couponId: string; annualCents: number }
  | { open: false; reason: FoundingClosedReason };

type Env = Record<string, string | undefined>;

const COUPON_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CENTS = /^[1-9][0-9]{0,6}$/;

/** The coupon id, or null when unset, empty or not a plausible Stripe coupon id. */
export function foundingCouponId(env: Env = process.env): string | null {
  const v = (env[FOUNDING_COUPON_ENV] ?? '').trim();
  return COUPON_ID.test(v) ? v : null;
}

/** The normal annual Pro price in CAD cents, for display, or null when unset or malformed. It
 *  must be more than the founding price (else the coupon would be zero or negative). */
export function proAnnualDisplayCents(env: Env = process.env): number | null {
  const v = (env[PRO_ANNUAL_DISPLAY_ENV] ?? '').trim();
  if (!CENTS.test(v)) return null;
  const n = Number(v);
  return n > FOUNDING_PRICE_CAD_CENTS ? n : null;
}

function annualPriceConfigured(env: Env): boolean {
  const v = (env[PRO_ANNUAL_PRICE_ENV] ?? '').trim();
  return v.startsWith('price_') && v.length > 'price_'.length;
}

/** Whether the founding offer is open at `nowMs` with `count` redemptions recorded (null = the
 *  count could not be read). Reads env per call, never cached. */
export function foundingOfferState(
  nowMs: number,
  count: number | null,
  env: Env = process.env,
): FoundingOfferState {
  if (env[FOUNDING_FLAG_ENV] !== 'on') return { open: false, reason: 'flag_off' };
  if (!(nowMs >= FOUNDING_START_MS)) return { open: false, reason: 'not_started' };
  if (!(nowMs < FOUNDING_END_MS)) return { open: false, reason: 'ended' };
  const couponId = foundingCouponId(env);
  const annualCents = proAnnualDisplayCents(env);
  if (!couponId || annualCents === null || !annualPriceConfigured(env)) {
    return { open: false, reason: 'env_missing' };
  }
  if (count === null || !Number.isInteger(count) || count < 0) {
    return { open: false, reason: 'count_unavailable' };
  }
  if (count >= FOUNDING_CAP) return { open: false, reason: 'sold_out' };
  return { open: true, left: FOUNDING_CAP - count, couponId, annualCents };
}

/** The webhook's write (app/api/billing/webhook/route.ts), here so the real-Postgres test runs
 *  the same statement. One row per subscription: a Stripe redelivery is a no-op. user_id is NULL
 *  when the users row is missing (FK), so the sale is still counted and a missing row cannot make
 *  Stripe retry for days. Params: $1 user id, $2 provider, $3 subscription id, $4 coupon id. */
export const FOUNDING_INSERT_SQL = `INSERT INTO public.founding_redemptions (user_id, provider, provider_subscription_id, coupon_id)
       SELECT (SELECT id FROM public.users WHERE id = $1::uuid), $2, $3, $4
       ON CONFLICT (provider, provider_subscription_id) DO NOTHING`;

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

/** Recorded founding redemptions, or null when the read fails (e.g. migration 049 not applied:
 *  42P01). Never throws: a failed read closes the offer, it does not break /pricing. */
export async function readFoundingCount(query: QueryFn): Promise<number | null> {
  try {
    const r = await query(`SELECT count(*)::int AS n FROM public.founding_redemptions`);
    const n = (r.rows[0] as { n?: unknown } | undefined)?.n;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
  } catch (err) {
    console.warn('[founding] count read failed; offer treated as closed:', err instanceof Error ? err.message : 'unknown error');
    return null;
  }
}

/** Whether this account already has a founding redemption (one per account). null when the read
 *  fails: the caller treats that as "cannot offer it". */
export async function userHasFoundingRedemption(query: QueryFn, userId: string): Promise<boolean | null> {
  try {
    const r = await query(
      `SELECT 1 FROM public.founding_redemptions WHERE user_id = $1::uuid LIMIT 1`,
      [userId],
    );
    return r.rows.length > 0;
  } catch (err) {
    console.warn('[founding] per-user read failed:', err instanceof Error ? err.message : 'unknown error');
    return null;
  }
}

function cad(cents: number): string {
  const whole = cents % 100 === 0;
  return `C$${whole ? String(cents / 100) : (cents / 100).toFixed(2)}`;
}

/** Percent the founding year saves against 12 months of monthly Pro, rounded; null when it saves
 *  nothing (the line then names no percentage). */
export function foundingSavingPercent(monthlyCents: number): number | null {
  if (!Number.isInteger(monthlyCents) || monthlyCents <= 0) return null;
  const year = monthlyCents * 12;
  if (year <= FOUNDING_PRICE_CAD_CENTS) return null;
  return Math.round(((year - FOUNDING_PRICE_CAD_CENTS) / year) * 100);
}

/** The banner sentence. Plain words, the comparison named, no hype (brand rules). */
export function foundingBannerText(
  state: { left: number; annualCents: number },
  monthlyCents: number | null,
): string {
  const pct = monthlyCents === null ? null : foundingSavingPercent(monthlyCents);
  const saving = pct === null || monthlyCents === null ? '' : `, ${pct}% less than 12 months at ${cad(monthlyCents)}`;
  return (
    `Founding members: ${cad(FOUNDING_PRICE_CAD_CENTS)} for your first year of Pro${saving}. ` +
    `Then ${cad(state.annualCents)} a year. ${state.left} of ${FOUNDING_CAP} left. Ends 14 March 2027.`
  );
}
