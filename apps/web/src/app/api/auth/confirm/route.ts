// POST /api/auth/confirm: spends an email link's token (sign-up confirmation, password reset or
// one-time sign-in) and signs the person in, in whatever browser they opened the email
// (lib/auth/confirm-link.ts). Sent by the form on /auth/confirm.
//
// Form fields: token_hash, type (email or signup, recovery, magiclink), next.
//
// Response:
//   • 303 to the sanitized `next` (default /history), session cookies set. A recovery token always
//     goes to /account/reset-password: the sign-in is fresh, so that page shows the new-password
//     form for 15 minutes (lib/auth/password-change-gate.ts). A one-time link also sets the
//     short-lived `sl-signed-in-note` cookie, so the page it lands on says once which account
//     this is (lib/auth/signed-in-note.ts)
//   • 303 to /login?error=<code>&return_to=<next> on a failure (copy: lib/auth/login-errors.ts):
//       auth_confirm_incomplete  the token or type is missing or malformed
//       auth_confirm_retry       Supabase was unreachable, failing or rate limiting, so the token
//                                is most likely unspent and the same link can be opened again
//       auth_link_retry          the same, for a reset or one-time link
//       auth_signup_link_failed  the token is used, expired or unknown (Supabase does not say
//                                which); the account exists, so sign in, and an unconfirmed
//                                account is offered a new email there
//       auth_reset_link_failed   the same, for a reset link: ask for a new one
//       auth_onetime_link_failed the same, for a one-time link: ask for a new one
//   • 403 { ok: false, error_code: BAD_ORIGIN, … }: another site must not be able to sign a
//     visitor in to an account of its choosing
//
// Sentry gets the error's code and status only, never the token.

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServerClient } from '@/lib/auth/supabase';
import { readConfirmToken, SET_PASSWORD_PATH, type ConfirmType } from '@/lib/auth/confirm-link';
import { AFTER_SIGN_IN, sanitizeReturnTo } from '@/lib/auth/return-to';
import { SIGNED_IN_NOTE_COOKIE, SIGNED_IN_NOTE_MAX_AGE_S } from '@/lib/auth/signed-in-note';
import { safeAuthCode } from '@/lib/auth/signup-errors';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

const INCOMPLETE = '/login?error=auth_confirm_incomplete';
const FAILURES: Record<ConfirmType, { refused: string; retry: string }> = {
  signup: { refused: '/login?error=auth_signup_link_failed', retry: '/login?error=auth_confirm_retry' },
  recovery: { refused: '/login?error=auth_reset_link_failed', retry: '/login?error=auth_link_retry' },
  magiclink: { refused: '/login?error=auth_onetime_link_failed', retry: '/login?error=auth_link_retry' },
};

export async function POST(request: NextRequest) {
  const originRefusal = crossOriginRefusal(request);
  if (originRefusal) {
    return NextResponse.json(
      { ok: false, error_code: BAD_ORIGIN, message: originRefusal },
      { status: 403, headers: NO_STORE },
    );
  }

  const form = await request.formData().catch(() => null);
  const token = readConfirmToken(form?.get('token_hash'), form?.get('type'));
  const nextRaw = form?.get('next');
  const next = token?.type === 'recovery'
    ? SET_PASSWORD_PATH
    : sanitizeReturnTo(typeof nextRaw === 'string' ? nextRaw : null, AFTER_SIGN_IN);
  // 303, so the browser follows with a GET and never re-sends the token.
  const go = (path: string) =>
    NextResponse.redirect(new URL(path, request.nextUrl.origin), { status: 303, headers: NO_STORE });
  const fail = (base: string) => go(`${base}&return_to=${encodeURIComponent(next)}`);

  if (!token) return fail(INCOMPLETE);

  let error: unknown;
  try {
    const supabase = await createServerClient();
    ({ error } = await supabase.auth.verifyOtp(token));
  } catch (err) {
    error = err ?? new Error('verifyOtp threw');
  }
  if (!error) {
    const res = go(next);
    if (token.type === 'magiclink') {
      res.cookies.set(SIGNED_IN_NOTE_COOKIE, '1', {
        path: '/',
        maxAge: SIGNED_IN_NOTE_MAX_AGE_S,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
      });
    }
    return res;
  }

  const { code, status } = error as { code?: unknown; status?: unknown };
  Sentry.captureMessage('confirm: verifyOtp failed', {
    level: 'warning',
    tags: {
      route: 'api/auth/confirm',
      auth_code: safeAuthCode(code),
      auth_status: typeof status === 'number' ? String(status) : '',
    },
  });
  // supabase-js reports a network failure as status 0; a throw has no status at all.
  const refused = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
  return fail(refused ? FAILURES[token.type].refused : FAILURES[token.type].retry);
}
