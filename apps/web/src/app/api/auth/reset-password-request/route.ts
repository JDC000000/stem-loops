// POST /api/auth/reset-password-request — kicks off the password reset flow.
//
// Body: { email: string, hcaptcha_token?: string }
//
// Order (mirrors /api/auth/resend-confirmation, issue #662):
//   1. same-origin guard -> 403 BAD_ORIGIN;
//   2. per-IP limit (lib/auth/reset-request-limit.ts) -> 429 RATE_LIMITED + Retry-After,
//      before the body is parsed;
//   3. email shape -> 400 RESET_INVALID_EMAIL (structural only; does not use the address window);
//   4. per-address window: inside it Supabase is NOT called and the reply is the same 200 as a send;
//   5. the Supabase call, always answered 200, except a refused bot check -> 400
//      BOT_CHALLENGE_FAILED. The token goes to Supabase, which alone decides if one is needed
//      (lib/auth/captcha.ts), and decides it before it looks at the address: the same address-free
//      answer for everyone. The refusal is reported and the address window reopened.
//
// Response: always `{ ok: true }` on anything that looks valid, so an
// attacker can't use this endpoint to enumerate registered addresses.
// Shape-invalid input gets a 400 with a generic code — that's not an
// enumeration oracle (it fires on obvious typos / empty body).
//
// Server-side, we call `supabase.auth.resetPasswordForEmail(email, { redirectTo })`
// where redirectTo points at `/auth/callback?type=recovery&next=/account/reset-password`.
// After the user clicks the email link, Supabase sends them to that callback
// which exchanges the code for a session cookie and forwards them to the
// set-new-password view of the reset-password page.
//
// Caching: forced dynamic. Runtime: nodejs (Supabase SSR cookie adapter).

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServerClient } from '@/lib/auth/supabase';
import { captchaRefusalReport, isCaptchaFailed } from '@/lib/auth/captcha';
import { validateEmail } from '@/lib/auth/password-rules';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { clientIp } from '@/lib/client-ip';
import {
  admitResetEmail,
  admitResetIp,
  releaseResetEmail,
  resetIpRetryAfterSec,
} from '@/lib/auth/reset-request-limit';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Build the redirectTo URL from the *request* origin. Honours whatever host
// the browser used (prod domain, Vercel preview, localhost) without a
// NEXT_PUBLIC_SITE_URL env coupling. The callback route then forwards to the
// reset-password page's set-new state.
function buildRedirectTo(request: NextRequest): string {
  const url = new URL(
    '/auth/callback?type=recovery&next=/account/reset-password',
    request.nextUrl.origin,
  );
  return url.toString();
}

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  const originRefusal = crossOriginRefusal(request);
  if (originRefusal) {
    return NextResponse.json(
      { ok: false, error_code: BAD_ORIGIN, message: originRefusal },
      { status: 403, headers: NO_STORE },
    );
  }

  const ip = clientIp(request);
  if (!admitResetIp(ip)) {
    return NextResponse.json(
      { ok: false, error_code: 'RATE_LIMITED', message: 'Too many tries. Wait a few minutes and try again.' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(resetIpRetryAfterSec(ip)) } },
    );
  }

  const body = await request.json().catch(() => null);
  const emailError = validateEmail(body?.email);
  if (emailError) {
    // 400 for shape-invalid inputs (empty body, missing field, obvious
    // typo). Does not reveal account existence — the error is purely
    // structural.
    return NextResponse.json(
      { ok: false, error_code: 'RESET_INVALID_EMAIL', message: emailError },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const email = String(body.email).trim();

  // Inside the per-address window: send nothing and answer exactly like a send.
  if (!admitResetEmail(email)) {
    return NextResponse.json({ ok: true }, { status: 200, headers: NO_STORE });
  }

  const token = typeof body?.hcaptcha_token === 'string' ? body.hcaptcha_token : '';
  try {
    const supabase = await createServerClient();
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: buildRedirectTo(request),
      ...(token ? { captchaToken: token } : {}),
    });
    if (error && isCaptchaFailed(error)) {
      releaseResetEmail(email); // nothing was sent, so the next try must not be skipped
      Sentry.captureMessage('auth: bot check refused', captchaRefusalReport('api/auth/reset-password-request', error));
      return NextResponse.json(
        { ok: false, error_code: 'BOT_CHALLENGE_FAILED', message: 'Bot check failed. Please try again.' },
        { status: 400, headers: NO_STORE },
      );
    }
    if (error) {
      // Supabase can return rate-limit / config errors here. Report to
      // Sentry (so a spike is visible) but STILL return ok:true to the
      // client — surfacing "unknown email" or "rate limited for this
      // address" would leak signal to an enumeration attack.
      Sentry.captureException(error, {
        tags: { route: 'api/auth/reset-password-request' },
      });
    }
  } catch (err) {
    Sentry.captureException(err, {
      tags: { route: 'api/auth/reset-password-request' },
    });
    // Same policy — no leak. The user will see the "check your email"
    // success state; if Supabase truly couldn't send the mail, they can
    // try again in a minute (which will also be rate-limited silently).
  }

  return NextResponse.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
