import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { getUser } from '@/lib/auth/supabase';
import { serverGet, type CreditsBalance } from '@/lib/billing/server-fetch';

export const metadata: Metadata = { title: 'Thank you', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

const PACKS = new Set(['20', '60', '180']);
// The page's one action, signed in ("Go to your account") or out ("Sign in"): a full-size button
// either way (QA F9: signed out it was a 51x20 text link).
const primaryAction: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: 44,
  padding: '0 16px',
  borderRadius: 8,
  background: 'var(--btn-primary-bg, var(--accent))',
  color: 'var(--btn-primary-text, #000)',
  textDecoration: 'none',
  fontWeight: 600,
};

export default async function SuccessPage(
  props: {
    searchParams: Promise<{ session_id?: string; credits?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const user = await getUser().catch(() => null);
  const credits = searchParams.credits && PACKS.has(searchParams.credits) ? searchParams.credits : null;
  // No valid pack means a plan purchase (checkout adds &credits= only for packs). A plan buyer
  // has no credit balance to show, so the balance is only read and shown for a pack.
  const balance = user && credits ? await serverGet<CreditsBalance>('/api/billing/credits/balance') : null;

  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: '24px 16px', maxWidth: 560, margin: '0 auto', boxSizing: 'border-box' }}>
      {user ? (
        <>
          <h1 style={{ fontSize: 28, margin: 0, color: 'var(--text-primary)' }}>Thank you</h1>
          {credits ? (
            <>
              <p style={{ color: 'var(--text-secondary)' }}>
                {`Your ${credits} credits appear on your account once the payment is confirmed.`}
              </p>
              {balance?.ok ? (
                <p style={{ color: 'var(--text-primary)', fontSize: 18 }}>
                  New balance: <strong>{balance.data.credits_remaining}</strong> credits
                </p>
              ) : (
                <p style={{ color: 'var(--text-muted)', fontSize: 14 }}>
                  Your balance may take a moment to update. Check your account shortly.
                </p>
              )}
            </>
          ) : (
            <p style={{ color: 'var(--text-secondary)' }}>
              Your plan is active once the payment is confirmed. It can take a minute.
            </p>
          )}
          <a href="/account" style={primaryAction}>
            Go to your account
          </a>
        </>
      ) : (
        <>
          <h1 style={{ fontSize: 28, margin: 0, color: 'var(--text-primary)' }}>Your purchase</h1>
          <p style={{ color: 'var(--text-secondary)' }}>Sign in to see your purchase.</p>
          <a href="/login?return_to=/account" style={primaryAction}>
            Sign in
          </a>
        </>
      )}
    </main>
  );
}
