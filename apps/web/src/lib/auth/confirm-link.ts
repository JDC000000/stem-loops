// The sign-up confirmation link that works in any browser: /auth/confirm?token_hash=..&type=..&redirect_to=..
//
// The older link goes through Supabase and comes back to /auth/callback with a `code` that only the
// browser which signed up can exchange (PKCE). A `token_hash` needs no such cookie. The link is
// written by the "Confirm sign up" email template in the Supabase dashboard, whose `redirect_to`
// is the callback (or /login) URL this app passed as emailRedirectTo.
//
// Shared by the page (app/auth/confirm) and the POST route (app/api/auth/confirm).

import { AFTER_SIGN_IN, sanitizeReturnTo } from './return-to.ts';

/** Sign-up confirmation only. Password reset keeps /auth/callback and one-time links keep /login. */
export type ConfirmType = 'email' | 'signup';

export type ConfirmToken = { token_hash: string; type: ConfirmType };

/** The token and type of a link, or null when either is missing, repeated or not one we accept. */
export function readConfirmToken(tokenHash: unknown, type: unknown): ConfirmToken | null {
  if (typeof tokenHash !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(tokenHash)) return null;
  if (type !== 'email' && type !== 'signup') return null;
  return { token_hash: tokenHash, type };
}

/**
 * Where the person goes after signing in: the `next` (callback URL) or `return_to` (/login URL)
 * inside `redirect_to`, through the same guard as /auth/callback. Only that inner path is ever
 * used, never the host of `redirect_to`, which anyone can edit.
 */
export function confirmDestination(redirectTo: unknown): string {
  if (typeof redirectTo !== 'string') return AFTER_SIGN_IN;
  try {
    const q = new URL(redirectTo).searchParams;
    return sanitizeReturnTo(q.get('next') ?? q.get('return_to'), AFTER_SIGN_IN);
  } catch {
    return AFTER_SIGN_IN;
  }
}
