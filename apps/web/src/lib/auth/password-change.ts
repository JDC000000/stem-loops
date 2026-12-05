// Server-side check shared by POST /api/auth/reset-password-confirm and the
// /account/reset-password page (issue #722): may THIS request set a password?
// Claims come from `getVerifiedAuthClaims()` (signature-checked), never from
// user_metadata or a raw cookie. The rule itself is in password-change-gate.ts.

import { getVerifiedAuthClaims } from '@/lib/auth/supabase';
import { evaluatePasswordChange } from '@/lib/auth/password-change-gate';

/** `nowMs` is the injectable clock; production passes nothing. */
export async function canChangePassword(nowMs: number = Date.now()): Promise<boolean> {
  const claims = await getVerifiedAuthClaims();
  if (!claims) return false;
  return evaluatePasswordChange(claims.amr, nowMs).allowed;
}
