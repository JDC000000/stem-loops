// /auth/confirm: the page a sign-up, password-reset or one-time-link email opens
// (lib/auth/confirm-link.ts).
//
// Opening it changes nothing. Mail scanners open links before people do, and a token works once,
// so signing in on GET would let a scanner use the link up. The token is spent only by the button,
// a plain form POST to /api/auth/confirm (it works without JavaScript).
//
// The token is in this page's URL. Analytics and Sentry drop query strings, and the site-wide
// `Referrer-Policy: strict-origin` (middleware.ts, pinned by test/csp-headers.test.mjs) sends the bare origin only. Do NOT tighten this
// page to `no-referrer`: browsers then send `Origin: null` on the form POST and the same-origin
// guard refuses it.

import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import ConfirmEmailForm from '@/components/ConfirmEmailForm';
import { getUser } from '@/lib/auth/supabase';
import { confirmDestination, readConfirmToken, SET_PASSWORD_PATH, type ConfirmType } from '@/lib/auth/confirm-link';
import { isPendingReturnTo } from '@/lib/pending-link';

export const dynamic = 'force-dynamic';

type Query = { token_hash?: string | string[]; type?: string | string[]; redirect_to?: string | string[] };

const COPY: Record<ConfirmType, { title: string; text: string; button: string }> = {
  signup: {
    title: 'Confirm your email',
    text: 'Press the button to confirm your email address and sign in here. If you did not create a stem-loops account, close this page.',
    button: 'Confirm and sign in',
  },
  recovery: {
    title: 'Reset your password',
    text: 'Press the button to sign in here and choose a new password. If you did not ask for this, close this page and your password stays as it is.',
    button: 'Choose a new password',
  },
  magiclink: {
    title: 'Sign in with your link',
    text: 'Press the button to sign in here. If you did not ask for this link, close this page.',
    button: 'Sign in',
  },
};

export async function generateMetadata(props: { searchParams: Promise<Query> }): Promise<Metadata> {
  const q = await props.searchParams;
  return { title: COPY[readConfirmToken(q.token_hash, q.type)?.type ?? 'signup'].title };
}

const line = { margin: '0 0 16px', fontSize: 16, color: 'var(--text-secondary)' };

export default async function ConfirmPage(
  props: { searchParams: Promise<Query> }
) {
  const q = await props.searchParams;
  const token = readConfirmToken(q.token_hash, q.type);
  const next = token?.type === 'recovery' ? SET_PASSWORD_PATH : confirmDestination(q.redirect_to);
  if (!token) redirect(`/login?error=auth_confirm_incomplete&return_to=${encodeURIComponent(next)}`);

  // A failed lookup only loses the warning below.
  const user = await getUser().catch(() => null);
  const copy = COPY[token.type];
  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: '24px 16px', maxWidth: 400, margin: '0 auto', boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: 'var(--text-2xl)', margin: '0 0 16px', color: 'var(--text-primary)' }}>{copy.title}</h1>
      <p style={line}>{copy.text}</p>
      {user && (
        <p role="note" data-testid="confirm-signed-in" style={line}>
          You are signed in here as {user.email}. The button signs you in to the account this email was sent for instead.
        </p>
      )}
      {isPendingReturnTo(next) && (
        <p data-testid="confirm-song" style={line}>If your song does not start by itself, paste its link again.</p>
      )}
      <ConfirmEmailForm token={token} next={next} label={copy.button} />
    </main>
  );
}
