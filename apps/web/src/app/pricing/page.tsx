import { db } from '@/lib/db';
import { getUser } from '@/lib/auth/supabase';
import BillingButton, { CreditPackCheckout, PackBuyButton } from '@/components/BillingButton';
// The feature bullets live in their own module: a Next.js App Router page may
// only export a fixed set of fields, so exporting features()/benefitLine() from
// here passed `tsc --noEmit` but failed `next build`.
import { benefitLine, billingEnforcedNow, featuredPlan, features, freeQuotaNotice, planCta, PRICES_INCLUDE_TAX } from '@/lib/pricing-copy';
// Display only (QA A-10): which plan the signed-in viewer is on, to mark it "Current plan".
import { getEntitlementSnapshot } from '@/lib/billing/entitlements';
// Read only (review of #301, R2-2): an effective-Free viewer may still hold a live subscription.
import { freeViewerHasLiveSubscription } from '@/lib/billing/pricing-plan-state';
// B-8w "P" (Jon, 2026-11-25): checkout is hidden during the beta unless
// BILLING_CHECKOUT_ENABLED=true (default off). Prices stay visible; purchase actions do not.
import { CHECKOUT_DISABLED_LABEL, isCheckoutEnabled } from '@/lib/billing/checkout-switch';
// Founding-member offer (29B): the banner's open/closed decision is the same one checkout uses.
import { foundingBannerText, foundingOfferState, readFoundingCount } from '@/lib/billing/founding-offer';

// P6 (Jon, 2026-11-17): /pricing is a public, indexable page. Its metadata comes
// from the page registry (lib/seo/pages.ts) and is declared in ./layout.tsx, as
// /loops does: this page stays free of the SEO modules so the pricing tests can
// keep loading it in isolation.
export const dynamic = 'force-dynamic';

type Plan = {
  code: string;
  display_name: string;
  // CAD cents per TSD §1.2 — Stripe sandbox is a BC CAD catalog. Column
  // renamed from price_usd_cents in migration 016_v3_rename_price_cad.sql.
  price_cad_cents: number;
  monthly_job_quota: number;
  services: string[];
  export_stems: boolean;
  export_wav24: boolean;
};

type CreditPack = {
  pack_code: 'credits_20' | 'credits_60' | 'credits_180';
  credits: number;
  price_cad_cents: number;
  display_name: string;
};

// Fallback if public.plans is unreachable, so the page still renders (TSD §1.2).
// Must mirror the catalog the migration chain leaves: 034_v3_pricing_model_truth.sql
// for every value, with 037_v3_studio_stem_export.sql's override on top (studio
// export_stems true) and 039_v3_paid_plans_youtube_links.sql's (pro/studio
// services ['youtube']). Kept in step by pricing-features-table.test.mjs, which
// parses 034, applies 037's and 039's UPDATEs, and compares the result to this
// array field by field — so a migration that changes a plan value and leaves
// this stale fails the suite.
const FALLBACK: Plan[] = [
  { code: 'free', display_name: 'Free', price_cad_cents: 0, monthly_job_quota: 5, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'pro', display_name: 'Pro', price_cad_cents: 499, monthly_job_quota: 50, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'studio', display_name: 'Studio', price_cad_cents: 1200, monthly_job_quota: 150, services: ['youtube'], export_stems: true, export_wav24: false },
];

// Fallback for the one-time credit SKUs if public.credit_packs is unreachable.
// Source of truth lives in that table (migration 020); this mirror only runs
// in degraded mode so the page still renders during a Postgres outage.
// Audit MINOR (session-4): previously the only source — migrated to DB-driven
// to parallel the `plans` catalog and avoid a code deploy for price changes.
const CREDIT_PACKS_FALLBACK: CreditPack[] = [
  { pack_code: 'credits_20',  credits: 20,  price_cad_cents: 500,  display_name: '20 credits'  },
  { pack_code: 'credits_60',  credits: 60,  price_cad_cents: 1200, display_name: '60 credits'  },
  { pack_code: 'credits_180', credits: 180, price_cad_cents: 3000, display_name: '180 credits' },
];

function priceCad(cents: number): string {
  const dollars = cents / 100;
  const whole = dollars === Math.floor(dollars);
  return `$${whole ? dollars.toString() : dollars.toFixed(2)} CAD`;
}

async function loadPlans(): Promise<{ plans: Plan[]; degraded: boolean }> {
  try {
    const r = await db.query(
      `SELECT code, display_name, price_cad_cents, monthly_job_quota, services, export_stems, export_wav24
         FROM public.plans WHERE active = true`,
    );
    const rows = r.rows as Plan[];
    const order = ['free', 'pro', 'studio'];
    const plans = order.map((c) => rows.find((p) => p.code === c)).filter((p): p is Plan => !!p);
    if (plans.length) return { plans, degraded: false };
  } catch (err) {
    // Silently swallowing the error hides exactly what we need to see when
    // staging/prod degrade to FALLBACK. Log it so Vercel runtime logs (and
    // Sentry's console-integration) capture the cause, then fall through.
    console.error('[pricing] loadPlans query failed; serving FALLBACK:', err);
  }
  return { plans: FALLBACK, degraded: true };
}

async function loadCreditPacks(): Promise<{ packs: CreditPack[]; degraded: boolean }> {
  try {
    const r = await db.query(
      `SELECT pack_code, credits, price_cad_cents, display_name
         FROM public.credit_packs WHERE active = true`,
    );
    const rows = r.rows as CreditPack[];
    // Stable display order — smallest pack first, same as the hardcoded list
    // used to render. A row missing from the DB falls through (no entry); a
    // row present with an unknown pack_code is skipped (defensive: only the
    // three TSD-locked SKUs render as buy buttons, per /api/billing/checkout
    // which validates pack_code against the same enum).
    const order: CreditPack['pack_code'][] = ['credits_20', 'credits_60', 'credits_180'];
    const packs = order
      .map((pc) => rows.find((p) => p.pack_code === pc))
      .filter((p): p is CreditPack => !!p);
    if (packs.length) return { packs, degraded: false };
  } catch (err) {
    console.error('[pricing] loadCreditPacks query failed; serving FALLBACK:', err);
  }
  return { packs: CREDIT_PACKS_FALLBACK, degraded: true };
}

// Plans are priced in CAD cents per TSD §1.2, so every price, Free's $0
// included, carries " CAD" (design P6 / copy rules: prices always with
// currency). One formatter for plans and packs.
const price = priceCad;

export default async function PricingPage() {
  const [{ plans, degraded: plansDegraded }, { packs, degraded: packsDegraded }, user] = await Promise.all([
    loadPlans(),
    loadCreditPacks(),
    getUser().catch(() => null),
  ]);
  // Either catalog being on FALLBACK is enough to show the banner — the two
  // live in the same DB and typically degrade together.
  const degraded = plansDegraded || packsDegraded;
  // The viewer's plan (QA A-10). null when signed out or when it cannot be read:
  // the cards then fall back to offers that are right for anyone (lib/pricing-copy.ts).
  const effectivePlan: string | null = user
    ? await getEntitlementSnapshot(user.user_id).then((s) => s.plan_code, () => null)
    : null;
  // R2-2: an effective 'free' is only Free for checkout purposes when the viewer has
  // no live subscription (past_due after grace, paused, a lapsed active period,
  // incomplete, or a paid entitlements row whose subscription row has not landed).
  // A match, or a failed read, is treated as unknown: Manage plan, a note, no checkout.
  const currentPlan: string | null =
    user && effectivePlan === 'free'
      ? (await freeViewerHasLiveSubscription(user.user_id)) === false
        ? 'free'
        : null
      : effectivePlan;
  // Read on the server, per request. Off: no card is featured (nothing to buy, so no lime).
  const checkoutOn = isCheckoutEnabled();
  const featuredCode = checkoutOn ? featuredPlan(plans.map((p) => p.code), !!user, currentPlan) : null;
  // D1 (2026-12-07): read per request, the same rule the upload gate uses (entitlements.ts).
  const enforced = billingEnforcedNow();
  // D6 (2026-12-07): the notice reads the Free row it describes, so it goes when Jon writes 5.
  const quotaNotice = freeQuotaNotice(plans.find((p) => p.code === 'free')?.monthly_job_quota);
  // Founding offer (29B): only for a signed-out viewer or a Free user, only while checkout is on
  // and the offer is open. The count is read only when everything else already says open.
  const foundingAudience = checkoutOn && (!user || currentPlan === 'free');
  const foundingNow = Date.now();
  const founding =
    foundingAudience && foundingOfferState(foundingNow, 0).open
      ? foundingOfferState(foundingNow, await readFoundingCount(db.query.bind(db)))
      : null;
  const proMonthlyCents = plans.find((p) => p.code === 'pro')?.price_cad_cents ?? null;

  // The V3-C10 trial banner used to render here, directly above the Free card.
  // It pitched a three-track signup offer to every signed-out viewer, while the
  // Free card beside it offers five tracks a month and asks for no account at
  // all: two different free amounts in one viewport, the smaller of them
  // gated behind a signup. Removed rather than re-numbered, because the trial
  // cap is enforced by a CHECK constraint in migration 013 and by the shared
  // constant in lib/trial.ts, so making the banner agree with the Free tier
  // would take a second migration to raise that cap -- for a nudge that now
  // offers strictly less than doing nothing. The /trial route is untouched and
  // still works for anyone who reaches it.

  return (
    <main className="pr-wrap">
      <h1 className="pr-h1">Pricing</h1>
      <p className="pr-lede">Every plan includes the player and loop downloads. Plans differ in songs per month and how long they are kept.</p>
      {/* D3 (2026-12-07): live prices are tax-inclusive; see PRICES_INCLUDE_TAX. */}
      <p className="pr-note" data-testid="prices-include-tax">{PRICES_INCLUDE_TAX}</p>
      {quotaNotice && (
        <p role="status" className="pr-note" data-testid="free-quota-notice">
          {quotaNotice}
        </p>
      )}
      {degraded && (
        <p role="status" className="pr-note">
          Showing standard pricing; live plan data is temporarily unavailable.
        </p>
      )}

      {founding?.open && (
        <section className="pr-card pr-founding" aria-label="Founding members" data-testid="founding-banner">
          <p className="pr-benefit">{foundingBannerText(founding, proMonthlyCents)}</p>
          {user ? (
            // Quiet, not lime: the Pro card keeps the page's one lime action (brand rule A5).
            <BillingButton
              label="Get the founding price"
              endpoint="/api/billing/checkout"
              body={{ plan_code: 'pro', billing_interval: 'year', offer: 'founding' }}
              returnTo="/pricing"
              primary={false}
            />
          ) : (
            <a href="/login?return_to=/pricing" className="pr-cta pr-cta-quiet">
              Sign in to get it
            </a>
          )}
        </section>
      )}

      {user && (currentPlan === null || !['free', 'pro', 'studio'].includes(currentPlan)) && (
        <p role="status" className="pr-note" data-testid="plan-unknown">
          We couldn&apos;t load your current plan just now. To change plan, go to your account.
        </p>
      )}

      <div className="pr-plans">
        {plans.map((p) => {
          // The next plan up carries the highlight (design P6; QA A-10): a white
          // edge on the selected surface, and the page's one lime action. Pro for a
          // visitor or a Free user, Studio for Pro, none for Studio. No badge or
          // "recommended" / "most popular" text: there is no data behind either claim.
          const featured = p.code === featuredCode;
          const cta = planCta(p.code, !!user, currentPlan, featuredCode, checkoutOn);
          return (
            <section key={p.code} className={`pr-card${featured ? ' pr-featured' : ''}`} aria-label={p.display_name}>
              <h2 className="pr-name">{p.display_name}</h2>
              <p className="pr-benefit">{benefitLine(p)}</p>
              <div className="pr-price">
                {price(p.price_cad_cents)}
                {p.price_cad_cents > 0 && <span className="pr-per"> /mo</span>}
              </div>
              <ul className="pr-features">
                {features(p, enforced).map((f) => <li key={f}>{f}</li>)}
              </ul>
              {/* PR-B (Jon 2026-12-18): signed out, Start free and the buy links open Create account
                  (/signup redirects to /login?mode=signup), not the home page or Sign in. */}
              {cta.kind === 'start-free' ? (
                <a href="/signup" className="pr-cta pr-cta-quiet">
                  Start free
                </a>
              ) : cta.kind === 'current' ? (
                // Neutral and not a control: nothing to do on the plan you have.
                <p className="pr-cta pr-cta-current" data-testid="plan-current">
                  Current plan
                </p>
              ) : cta.kind === 'manage' || cta.kind === 'change' ? (
                // A paying (or unknown) viewer changes plan in the billing portal on
                // /account, never through a new checkout (review of #301, F-1/F-2).
                <a href="/account" className="pr-cta pr-cta-quiet">
                  {cta.kind === 'change' ? 'Change plan' : 'Manage plan'}
                </a>
              ) : cta.kind === 'checkout' ? (
                <BillingButton
                  label={`Get ${p.display_name}`}
                  endpoint="/api/billing/checkout"
                  body={{ plan_code: p.code }}
                  returnTo="/pricing"
                  primary={cta.primary}
                />
              ) : cta.kind === 'unavailable' ? (
                // Checkout is off during the beta: copy, not a control.
                <p className="pr-cta pr-cta-current" data-testid="checkout-unavailable">
                  {CHECKOUT_DISABLED_LABEL}
                </p>
              ) : cta.kind === 'sign-in' ? (
                <a href="/login?mode=signup&return_to=/pricing" className={cta.primary ? 'pr-cta jp-primary' : 'pr-cta pr-cta-quiet'}>
                  Get {p.display_name}
                </a>
              ) : null}
            </section>
          );
        })}
      </div>

      <h2 className="pr-h2">Credits</h2>
      <p className="pr-lede">One credit is one uploaded song on the Free plan. Credits never expire.</p>
      {checkoutOn ? (
      <CreditPackCheckout returnTo="/pricing">
      <div className="pr-packs">
        {packs.map((c) => (
          <section key={c.pack_code} className="pr-card" aria-label={`${c.credits} credits for ${priceCad(c.price_cad_cents)}`}>
            <div className="pr-pack-credits">{c.credits} credits</div>
            <div className="pr-pack-price">
              {priceCad(c.price_cad_cents)}
            </div>
            {user ? (
              <PackBuyButton packCode={c.pack_code} label="Buy credits" variant="quiet" />
            ) : (
              <a href="/login?mode=signup&return_to=/pricing" className="pr-cta pr-cta-quiet">
                Buy credits
              </a>
            )}
          </section>
        ))}
      </div>
      </CreditPackCheckout>
      ) : (
      // Checkout off (beta): the packs and prices stay; no hCaptcha, no buy button, no link.
      <div className="pr-packs">
        {packs.map((c) => (
          <section key={c.pack_code} className="pr-card" aria-label={`${c.credits} credits for ${priceCad(c.price_cad_cents)}`}>
            <div className="pr-pack-credits">{c.credits} credits</div>
            <div className="pr-pack-price">
              {priceCad(c.price_cad_cents)}
            </div>
            <p className="pr-cta pr-cta-current" data-testid="checkout-unavailable">
              {CHECKOUT_DISABLED_LABEL}
            </p>
          </section>
        ))}
      </div>
      )}
    </main>
  );
}
