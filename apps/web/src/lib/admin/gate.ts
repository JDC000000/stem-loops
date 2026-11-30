// Server-side gate for the Jon-only admin pages.
//
// getAdminUser() resolves the VERIFIED session user (lib/auth/supabase getUser, which
// round-trips to Supabase; never getSession) and returns it only when its email is on the
// ADMIN_EMAILS allowlist. Every other outcome is null, and the caller answers 404 (never 403,
// never a redirect to /login), so the page's existence is not disclosed:
//   signed out, unverified session, Supabase error, env var missing/blank, email not listed.
// Server-only: no 'use client' module may import this file (test/admin-kpi-bundle.test.mjs).
import { getUser, type AuthenticatedUser } from '@/lib/auth/supabase';
import { isAdminEmail } from './allowlist';

export async function getAdminUser(): Promise<AuthenticatedUser | null> {
  let user: AuthenticatedUser | null;
  try {
    user = await getUser();
  } catch {
    // Supabase unreachable or its public env missing: same answer as signed out.
    return null;
  }
  if (!user) return null;
  return isAdminEmail(user.email) ? user : null;
}
