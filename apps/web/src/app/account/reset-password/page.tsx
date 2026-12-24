// /account/reset-password — two states driven by whether the viewer has
// a Supabase session that may change the password:
//
//   1. UNAUTHENTICATED  → "Request reset" form (email in, success message).
//   2. SIGNED IN, session from a recovery link OR latest sign-in <= 15 min
//      old (lib/auth/password-change.ts, issue #722)
//                       → "Set new password" form (new password + confirm).
//   3. SIGNED IN, anything else
//                       → the same "Request reset" form plus a one-line reason.
//
// The link in the recovery email points at `/auth/callback?type=recovery&
// next=/account/reset-password`; the callback exchanges the code for a
// session cookie and forwards here. By the time this page renders in the
// authenticated branch, `getUser()` returns a verified user.
//
// We keep everything in a single page so bookmarking /account/reset-password
// works whether the user is signed in or not — they always see something
// actionable instead of a redirect to /login (which would strand them if
// the recovery session was what brought them here).

import type { Metadata } from 'next';
import { getUser } from '@/lib/auth/supabase';
import { authCaptchaMode } from '@/lib/auth/captcha';
import { canChangePassword } from '@/lib/auth/password-change';
import { RECENT_SIGN_IN_PAGE_NOTE } from '@/lib/auth/password-change-gate';
import ResetPasswordRequestForm from '@/components/ResetPasswordRequestForm';
import ResetPasswordSetForm from '@/components/ResetPasswordSetForm';

export const metadata: Metadata = { title: 'Reset password' };
export const dynamic = 'force-dynamic';

export default async function ResetPasswordPage() {
  const user = await getUser();
  const mayChange = user ? await canChangePassword() : false;
  return (
    <main
      style={{
        minHeight: 'var(--page-min-h)',
        padding: '24px 16px',
        maxWidth: 400,
        margin: '0 auto',
        boxSizing: 'border-box',
      }}
    >
      {mayChange ? (
        <ResetPasswordSetForm />
      ) : (
        <>
          {user ? (
            <p role="note" data-testid="reset-needs-email" style={{ margin: '0 0 16px', fontSize: 14 }}>
              {RECENT_SIGN_IN_PAGE_NOTE}
            </p>
          ) : null}
          <ResetPasswordRequestForm botCheck={authCaptchaMode() === 'supabase'} />
        </>
      )}
    </main>
  );
}
