// POST /api/auth/reset-password-confirm — finalises the password reset.
//
// Body: { password: string }
// Preconditions: caller must have a verified Supabase session (`getUser()`),
// AND that session must be either
//   (a) one that came from a password-recovery email link (set by
//       `/auth/callback` after the user clicks it), or
//   (b) one whose most recent sign-in is 15 minutes old or less.
// Both are read from the VERIFIED token's `amr` claim (`getClaims()`), never
// from user_metadata or an unverified cookie; see lib/auth/password-change-gate.ts.
// A signed-in session that is neither (or whose claims cannot be verified) is
// refused with 403 and told to ask for a reset email. A cross-origin request
// is refused first (403 BAD_ORIGIN).
//
// Response:
//   • 200 { ok: true }                          — password updated; other sessions revoked
//   • 400 { ok: false, error_code: RESET_INVALID_PASSWORD, message }
//   • 401 { ok: false, error_code: UNAUTHENTICATED, message }
//   • 403 { ok: false, error_code: BAD_ORIGIN | RECENT_SIGN_IN_REQUIRED, message }
//   • 500 { ok: false, error_code: INTERNAL_ERROR, message }
//
// Caching: forced dynamic. Runtime: nodejs.

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServerClient, getUser } from '@/lib/auth/supabase';
import { validatePassword } from '@/lib/auth/password-rules';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { canChangePassword } from '@/lib/auth/password-change';
import { RECENT_SIGN_IN_MESSAGE, RECENT_SIGN_IN_REQUIRED } from '@/lib/auth/password-change-gate';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  // CSRF: same-origin browser requests only (src/lib/same-origin.ts). A
  // foreign page must not be able to set a signed-in user's password.
  const originRefusal = crossOriginRefusal(request);
  if (originRefusal) {
    return NextResponse.json(
      { ok: false, error_code: BAD_ORIGIN, message: originRefusal },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const body = await request.json().catch(() => null);
  const passwordError = validatePassword(body?.password);
  if (passwordError) {
    return NextResponse.json(
      { ok: false, error_code: 'RESET_INVALID_PASSWORD', message: passwordError },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // Trust boundary: require a verified session before we accept a new
  // password. `getUser()` round-trips to Supabase (vs `getSession()` which
  // just trusts the cookie), so a forged cookie can't reach updateUser.
  const user = await getUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, error_code: 'UNAUTHENTICATED', message: 'Open the reset link again to continue.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // Recovery link or fresh sign-in only (issue #722). Fixed copy, no detail
  // about which condition failed.
  if (!(await canChangePassword())) {
    return NextResponse.json(
      { ok: false, error_code: RECENT_SIGN_IN_REQUIRED, message: RECENT_SIGN_IN_MESSAGE },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const supabase = await createServerClient();
    const { error } = await supabase.auth.updateUser({ password: String(body.password) });
    if (error) {
      // Supabase may reject the password for its own policy reasons
      // (reused recently, caught by HIBP, etc.). Surface a generic 400
      // — the client has already run our local checks and anything
      // further is Supabase's rule, not ours.
      Sentry.captureException(error, {
        tags: { route: 'api/auth/reset-password-confirm' },
      });
      return NextResponse.json(
        {
          ok: false,
          error_code: 'RESET_INVALID_PASSWORD',
          message: 'That password was rejected. Try a different one.',
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    // Revoke every OTHER session so a stolen session does not survive the
    // reset. Best-effort: the password is already changed, so a failure here
    // is reported but does not fail the request.
    const { error: revokeError } = await supabase.auth.signOut({ scope: 'others' });
    if (revokeError) {
      Sentry.captureException(revokeError, {
        tags: { route: 'api/auth/reset-password-confirm', step: 'revoke-other-sessions' },
      });
    }
  } catch (err) {
    Sentry.captureException(err, {
      tags: { route: 'api/auth/reset-password-confirm' },
    });
    return NextResponse.json(
      { ok: false, error_code: 'INTERNAL_ERROR', message: "Something went wrong on our end. We've logged it." },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return NextResponse.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
