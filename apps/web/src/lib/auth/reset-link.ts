// "Forgot password" on /login. Same anti-enumeration rule as magic-link.ts.
//
// The auth server answers 200 (nothing sent) for an unknown address, but 429
// `over_email_send_rate_limit` for a registered one pressed twice inside its
// per-address send interval. Showing "too many tries" only for the second would
// tell a visitor which addresses have an account, so that code gets the SAME
// neutral line as success. Every other error (including the per-IP
// `over_request_rate_limit`, which does not depend on the address) is rethrown.
// No runtime imports, so a test can load this file directly.

// The wait sentence the reset-password request page shows too (ResetPasswordRequestForm).
export const ASK_AGAIN_WAIT = 'If you asked a moment ago, wait a minute before asking again.';

export const RESET_LINK_SENT = `If that email has an account, a reset link is on its way. ${ASK_AGAIN_WAIT}`;

interface ResetClient {
  auth: {
    resetPasswordForEmail(
      email: string,
      options: { redirectTo: string; captchaToken?: string },
    ): Promise<{ error: { message?: string; code?: string } | null }>;
  };
}

export async function sendResetLink(
  client: ResetClient,
  email: string,
  redirectTo: string,
  captchaToken?: string | null,
): Promise<string> {
  const { error } = await client.auth.resetPasswordForEmail(email, {
    redirectTo, ...(captchaToken ? { captchaToken } : {}),
  });
  if (error && error.code !== 'over_email_send_rate_limit') throw error;
  return RESET_LINK_SENT;
}
