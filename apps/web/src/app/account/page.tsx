import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/supabase';
import { serverGet, type CreditsBalance, type Entitlements } from '@/lib/billing/server-fetch';
import BillingButton from '@/components/BillingButton';
import AccountActions from '@/components/AccountActions';
import { usageParts, usageHead } from '@/lib/account-usage';
import UsageLine from '@/components/UsageLine';
import LocalDate from '@/components/LocalDate';
import { hasPortalSubscription, showManageSubscription } from '@/lib/billing/portal-eligibility';
import LifecycleEmailsToggle from '@/components/LifecycleEmailsToggle';
import { LIFECYCLE_EMAILS_SECTION_ID, readLifecycleEmailsSetting } from '@/lib/emails/lifecycle-optout';
import { LIFECYCLE_EMAILS_LIVE } from '@/lib/emails/lifecycle';
import styles from './account.module.css';

export const metadata: Metadata = { title: 'Account', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

const section = {
  border: '1px solid var(--border-default, #333)', borderRadius: 'var(--radius-lg)', padding: 16,
  background: 'var(--bg-card, #151515)', marginTop: 16,
};
const h2 = { margin: '0 0 8px', fontSize: 18, color: 'var(--text-primary)' };
const muted = { color: 'var(--text-muted)', fontSize: 14 };

export default async function AccountPage() {
  const user = await getUser();
  if (!user) redirect('/login?return_to=/account');

  const [ent, bal, billingCustomer, emailsSetting] = await Promise.all([
    serverGet<Entitlements>('/api/entitlements'),
    serverGet<CreditsBalance>('/api/billing/credits/balance'),
    hasPortalSubscription(user.user_id),
    LIFECYCLE_EMAILS_LIVE ? readLifecycleEmailsSetting(user.user_id) : null,
  ]);
  const showPortal = showManageSubscription({
    hasPortalSubscription: billingCustomer,
    planCode: ent.ok ? ent.data.plan_code : null,
  });

  const showCredits = !bal.ok || bal.data.credits_remaining > 0 || !!bal.data.purchases?.length;

  const usage = ent.ok ? usageParts(ent.data.jobs_used, ent.data.jobs_quota, ent.data.period_end, ent.data.plan_code) : null;

  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: '24px 16px', maxWidth: 720, margin: '0 auto', boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Account</h1>
      <p style={{ ...muted, overflowWrap: 'anywhere' }}>{user.display_name ? `${user.display_name} · ` : ''}{user.email}</p>

      <section style={section} aria-label="Plan">
        <h2 style={h2}>Plan</h2>
        {ent.ok ? (
          <>
            <p style={{ margin: '0 0 4px', color: 'var(--text-primary)' }}>
              <strong>{({ free: 'Free', pro: 'Pro', studio: 'Studio' } as Record<string, string>)[ent.data.plan_code] ?? ent.data.plan_code}</strong>
            </p>
            {/* "monthly songs", not "songs this month" (a credit-funded song does not spend the monthly
                allowance, #233). A Free period that has ended is shown as the next song will find it (0 used);
                a paid row is shown as the gate enforces it (stored, undated). The date is added in the browser's time zone. lib/account-usage.ts. */}
            {usage && <UsageLine style={muted} head={usageHead(usage)} resetsAt={usage.resetsAt} />}
          </>
        ) : (
          <p style={muted}>Plan details are temporarily unavailable.</p>
        )}
        {/* Shown to anyone with a paid-at-least-once subscription and a
            customers_billing row for the current provider (E6): a paused or
            lapsed past_due subscriber reads as 'free' here but still needs
            the portal to fix their card, which is where the billing emails
            send them. Not shown for an abandoned Checkout or credit-only
            buyer. See lib/billing/portal-eligibility.ts. */}
        {showPortal && (
          <div style={{ maxWidth: 260, marginTop: 8 }}>
            <BillingButton label="Manage subscription" endpoint="/api/billing/portal" returnTo="/account" primary={false} />
          </div>
        )}
        <p style={{ ...muted, marginTop: 8 }}><a href="/pricing">See plans</a></p>
      </section>

      {/* A4 (2026-11-21): the phone top bar is Play · Songs · Account, so the second product and
          Pricing (above) are reached from here on a phone. */}
      <section style={section} className={styles.phoneOnly} aria-label="Download loops">
        <h2 style={h2}>Download loops</h2>
        <p style={muted}>Loops cut from your songs, as WAV files.</p>
        <p style={{ ...muted, marginTop: 8 }}><a href="/loops">Open Download loops</a></p>
      </section>

      {/* Only for someone who holds or bought credits: packs are not on sale (lib/pricing-copy.ts
          creditPacksShown). A failed read still says so, for the few who do. */}
      {showCredits && (
      <section style={section} aria-label="Credits">
        <h2 style={h2}>Credits</h2>
        {bal.ok ? (
          <>
            <p style={{ margin: '0 0 8px', color: 'var(--text-primary)' }}>
              <strong>{bal.data.credits_remaining}</strong> remaining
            </p>
            {bal.data.purchases?.length ? (
              <ul style={{ margin: 0, paddingLeft: 18, ...muted }}>
                {bal.data.purchases.slice(0, 5).map((p, i) => (
                  <li key={i}>{p.credits_granted ?? '?'} credits<LocalDate at={p.created_at} /></li>
                ))}
              </ul>
            ) : (
              <p style={muted}>No purchases yet.</p>
            )}
          </>
        ) : (
          <p style={muted}>Credit balance is temporarily unavailable.</p>
        )}
      </section>
      )}

      {/* 29B (migration 052): every lifecycle email links here (/account#emails) to turn them off.
          components/LifecycleEmailsToggle.tsx, lib/emails/lifecycle-optout.ts. While none are sent
          there is nothing to switch, so only the link target stays; the card is back by itself with
          LIFECYCLE_EMAILS_LIVE. */}
      {emailsSetting !== null ? (
        <section id={LIFECYCLE_EMAILS_SECTION_ID} style={section} aria-label="Emails">
          <h2 style={h2}>Emails</h2>
          <LifecycleEmailsToggle initial={emailsSetting} live={LIFECYCLE_EMAILS_LIVE} />
        </section>
      ) : (
        <span id={LIFECYCLE_EMAILS_SECTION_ID} />
      )}

      {/* Beta QA S4/S5: Send feedback (mailto) and Sign out. components/AccountActions.tsx. */}
      <AccountActions />

      <p style={{ marginTop: 24, fontSize: 14 }}>
        <a href="/account/delete" style={{ color: 'var(--status-failed, #f66)' }}>Delete account</a>
      </p>
    </main>
  );
}
