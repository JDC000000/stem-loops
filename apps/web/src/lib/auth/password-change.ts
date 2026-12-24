// Server-side check shared by POST /api/auth/reset-password-confirm and the
// /account/reset-password page (issue #722): may THIS request set a password?
// Claims come from `getVerifiedAuthClaims()` (signature-checked), never from
// user_metadata or a raw cookie. The rule itself is in password-change-gate.ts.
// hasRecentSignIn() is the same check without the recovery-link exception, for DELETE /api/users/me
// and /account/delete.

import { getVerifiedAuthClaims } from '@/lib/auth/supabase';
import { evaluatePasswordChange, isRecentSignIn } from '@/lib/auth/password-change-gate';

/** `nowMs` is the injectable clock; production passes nothing. */
export async function canChangePassword(nowMs: number = Date.now()): Promise<boolean> {
  const claims = await getVerifiedAuthClaims();
  if (!claims) return false;
  return evaluatePasswordChange(claims.amr, nowMs).allowed;
}

/** False when the claims cannot be read or verified (fails closed). */
export async function hasRecentSignIn(nowMs: number = Date.now()): Promise<boolean> {
  try {
    const claims = await getVerifiedAuthClaims();
    return claims !== null && isRecentSignIn(claims.amr, nowMs);
  } catch {
    return false;
  }
}
