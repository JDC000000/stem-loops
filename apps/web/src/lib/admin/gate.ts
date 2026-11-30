// Server-side gate for the Jon-only admin pages (defence in depth: src/middleware.ts already
// turns every non-admin request under /admin into the app's ordinary missing-path 404 before
// this page module, or its stylesheet, is ever reached).
//
// getAdminUser() asks Supabase for the VERIFIED session user (`auth.getUser()`, which
// round-trips to Supabase; never getSession) and passes it only when its AUTH email is
// confirmed and on the ADMIN_EMAILS allowlist (isAdminAuthUser). user_metadata (display
// name, full name, anything else the user can write) is never read. Every other outcome is
// null, and the caller answers 404 (never 403, never a redirect to /login):
//   signed out, unverified session, unconfirmed email, Supabase error, env var missing/blank,
//   email not listed.
// Server-only: no 'use client' module may import this file (test/admin-kpi-bundle.test.mjs).
import { createServerClient } from '@/lib/auth/supabase';
import { isAdminAuthUser } from './allowlist';

/** The admin's opaque id only: no email or name is handed to the page. */
export type AdminUser = { user_id: string };

export async function getAdminUser(): Promise<AdminUser | null> {
  try {
    const supabase = await createServerClient();
    const { data, error } = await supabase.auth.getUser();
    const user = error ? null : data?.user ?? null;
    // isAdminAuthUser(null) is false: no user, no admin.
    return isAdminAuthUser(user) ? { user_id: (user as { id: string }).id } : null;
  } catch {
    // Supabase unreachable or its public env missing: same answer as signed out.
    return null;
  }
}
