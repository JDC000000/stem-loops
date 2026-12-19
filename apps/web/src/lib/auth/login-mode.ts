// Which form /login opens on, and where /signup sends a visitor (PR-B, growth funnel, Jon
// 2026-12-18): someone who wants to start lands on "Create account", not "Sign in".
// Import-free apart from the return_to guard, so tests load it with node's type stripping.
import { sanitizeReturnTo } from './return-to.ts';

/** Only the exact string 'signup' opens the sign-up form; anything else (a missing value,
 *  'SIGNUP', 'reset', a repeated ?mode= that arrives as an array) is the ordinary sign-in. */
export function loginInitialMode(raw: unknown): 'signin' | 'signup' {
  return raw === 'signup' ? 'signup' : 'signin';
}

/** The sign-up form, keeping a return_to only when the existing same-origin guard
 *  (sanitizeReturnTo) accepts it. A rejected or missing value is dropped, never passed on. */
export function signupHref(rawReturnTo: unknown): string {
  const safe = sanitizeReturnTo(typeof rawReturnTo === 'string' ? rawReturnTo : null, '');
  return safe ? `/login?mode=signup&return_to=${encodeURIComponent(safe)}` : '/login?mode=signup';
}
