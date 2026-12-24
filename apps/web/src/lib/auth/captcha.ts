// The bot check (hCaptcha) on the five email calls to Supabase Auth: password sign-in, sign-up,
// one-time link, password reset and resend.
//
// A token works once, so exactly one party may check it. AUTH_CAPTCHA_MODE says which:
//   siteverify (default, also when unset or misspelt): our sign-up and resend routes check the
//              token at hCaptcha themselves. Sign-in, one-time link and reset ask for no bot check.
//   supabase:  Supabase checks it (its Attack Protection > CAPTCHA setting). All five calls carry the
//              token and our routes never spend it.
// The two settings go together: turn them on and off in the order given in .env.example. Buying (api/billing/checkout) is not
// affected: it always checks its own token.
//
// Supabase checks the token before it looks at the address, so its `captcha_failed` answer is the
// same for every address and may be shown.
//
// Pure and import-free, so tests and the browser forms load it directly.

export type AuthCaptchaMode = 'siteverify' | 'supabase';

/** Server only (not a NEXT_PUBLIC_ value): pages pass it to the forms as a prop. Read per call. */
export function authCaptchaMode(): AuthCaptchaMode {
  return process.env.AUTH_CAPTCHA_MODE?.trim().toLowerCase() === 'supabase' ? 'supabase' : 'siteverify';
}

/** Supabase refused the bot check, or could not reach hCaptcha to check it (a 500 with no code of its own). */
export function isCaptchaFailed(err: unknown): boolean {
  const e = (err ?? {}) as { code?: unknown; message?: unknown };
  return e.code === 'captcha_failed' || (typeof e.message === 'string' && /captcha/i.test(e.message));
}

const NOT_VISIBLE = 'If you cannot see it, turn off ad or script blockers and reload the page';

export const BOT_CHECK_HINT = 'Complete the bot check above first. Each try needs a new one.';
/** /login, where Google sign-in needs no bot check. */
export const BOT_CHECK_NEEDED = `Complete the bot check, then try again. ${NOT_VISIBLE}, or use Continue with Google.`;
export const BOT_CHECK_REFUSED = `The bot check did not go through or ran out. Complete it again, then try once more. ${NOT_VISIBLE}, or use Continue with Google.`;
/** /account/reset-password, which has no Google button. */
export const RESET_BOT_CHECK_NEEDED = `Complete the bot check, then try again. ${NOT_VISIBLE}.`;
export const RESET_BOT_CHECK_REFUSED = `The bot check did not go through or ran out. Complete it again, then try once more. ${NOT_VISIBLE}.`;

/**
 * Sentry options for a refusal. hCaptcha's own reason codes ("expired-input-response",
 * "sitekey-secret-mismatch") are the last bracket of Supabase's message; only text in that shape is
 * sent, and never the address. In siteverify mode a refusal means the Supabase setting is on while
 * this app is not ready for it, so it is an error, not a warning.
 */
export function captchaRefusalReport(route: string, err: unknown) {
  const e = (err ?? {}) as { status?: unknown; message?: unknown };
  const mode = authCaptchaMode();
  const reason = typeof e.message === 'string' ? /\(([a-z_, -]{1,120})\)\s*$/.exec(e.message)?.[1] ?? '' : '';
  return {
    level: mode === 'supabase' ? ('warning' as const) : ('error' as const),
    tags: {
      route,
      captcha_mode: mode,
      captcha_reason: reason,
      auth_status: typeof e.status === 'number' ? String(e.status) : '',
    },
  };
}
