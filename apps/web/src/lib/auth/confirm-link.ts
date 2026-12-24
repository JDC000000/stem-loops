// The email links that work in any browser: /auth/confirm?token_hash=..&type=..&redirect_to=..
// Three emails use them: sign-up confirmation, password reset and the one-time sign-in link.
//
// The older links go through Supabase and come back to /auth/callback or /login with a `code` that
// only the browser which asked can exchange (PKCE). They keep working. A `token_hash` needs no such
// cookie. The link is written by the email templates in the Supabase dashboard, whose `redirect_to`
// is the callback (or /login) URL this app passed as emailRedirectTo / redirectTo.
//
// Shared by the page (app/auth/confirm) and the POST route (app/api/auth/confirm).

import { AFTER_SIGN_IN, sanitizeReturnTo } from './return-to.ts';

export type ConfirmType = 'signup' | 'recovery' | 'magiclink';
export type ConfirmToken = { token_hash: string; type: ConfirmType };

/**
 * The `type` of a link, and what Supabase is asked for. `email` is the sign-up template's word and
 * is always asked for as `signup`: Supabase would look an `email` token up among reset and
 * one-time-link tokens too, and the page would then describe the wrong thing.
 */
const LINK_TYPES: ReadonlyMap<unknown, ConfirmType> = new Map([
  ['email', 'signup'],
  ['signup', 'signup'],
  ['recovery', 'recovery'],
  ['magiclink', 'magiclink'],
]);

/** Where a reset link always ends, whatever the link says: the form that sets the new password. */
export const SET_PASSWORD_PATH = '/account/reset-password';

/** The token and type of a link, or null when either is missing, repeated or not one we accept. */
export function readConfirmToken(tokenHash: unknown, type: unknown): ConfirmToken | null {
  if (typeof tokenHash !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(tokenHash)) return null;
  const linkType = LINK_TYPES.get(type);
  return linkType ? { token_hash: tokenHash, type: linkType } : null;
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
