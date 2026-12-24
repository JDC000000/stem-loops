// Magic-link sign-in for EXISTING users only.
//
// `shouldCreateUser: false` stops signInWithOtp from creating accounts, which
// would bypass the hCaptcha gate on /api/auth/signup. Supabase answers an
// unknown address with an `otp_disabled` / "Signups not allowed for otp" error.
// We swallow it into the SAME message as success, matching the reset-password
// flow's anti-enumeration policy, so this form cannot be used to probe which
// addresses are registered.
//
// The same holds for `over_email_send_rate_limit`: the auth server answers it
// only for a registered address pressed twice inside its send interval (an
// unknown address gets a plain 200), so showing a "too many tries" line would
// tell the visitor the address has an account. It gets the same neutral line.
// `over_request_rate_limit` (per IP, independent of the address) still throws.

export const MAGIC_LINK_SENT = 'If an account exists for that address, a sign-in link is on its way. If you asked a moment ago, wait a minute before asking again.';

interface OtpClient {
  auth: {
    signInWithOtp(args: {
      email: string;
      options: { emailRedirectTo: string; shouldCreateUser: boolean; captchaToken?: string };
    }): Promise<{ error: { message?: string; code?: string } | null }>;
  };
}

export async function sendMagicLink(
  client: OtpClient,
  email: string,
  emailRedirectTo: string,
  captchaToken?: string | null,
): Promise<string> {
  const { error } = await client.auth.signInWithOtp({
    email,
    options: { emailRedirectTo, shouldCreateUser: false, ...(captchaToken ? { captchaToken } : {}) },
  });
  if (error) {
    if (error.code === 'otp_disabled' || error.code === 'over_email_send_rate_limit' || /signups? not allowed/i.test(error.message ?? '')) {
      return MAGIC_LINK_SENT;
    }
    throw error;
  }
  return MAGIC_LINK_SENT;
}
