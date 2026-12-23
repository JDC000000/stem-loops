// PATCH /api/users/me/lifecycle-emails — turn the emails about your songs on or off (29B,
// migration 052, lib/emails/lifecycle-optout.ts).
//
// Body: { on: boolean }. Anything else is 400 LIFECYCLE_EMAILS_INVALID.
// Auth: required (getUser). Signed out -> 401. CSRF: same-origin only (lib/same-origin.ts).
// Changes ONLY the caller's own row (WHERE id = the signed-in user, not deleted); the body
// carries no user id. 200 { on } with the stored state; 404 when the account row is gone;
// 503 LIFECYCLE_EMAILS_UNAVAILABLE before migration 052 is applied (42703; nothing is sent then
// either, so the user is never emailed against their wish).

import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/supabase';
import { db } from '@/lib/db';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { LIFECYCLE_EMAILS_SET_SQL, isUndefinedColumn } from '@/lib/emails/lifecycle-optout';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PATCH(req: NextRequest) {
  const originRefusal = crossOriginRefusal(req);
  if (originRefusal) {
    return NextResponse.json({ error: originRefusal, code: BAD_ORIGIN }, { status: 403 });
  }
  const user = await getUser();
  if (!user) {
    return NextResponse.json({ error: 'Sign in first.', code: 'UNAUTHENTICATED' }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  const on =
    body && typeof body === 'object' && !Array.isArray(body) ? (body as { on?: unknown }).on : undefined;
  if (typeof on !== 'boolean') {
    return NextResponse.json({ error: 'on must be true or false.', code: 'LIFECYCLE_EMAILS_INVALID' }, { status: 400 });
  }
  try {
    const res = await db.query<{ off: boolean }>(LIFECYCLE_EMAILS_SET_SQL, [user.user_id, on]);
    const row = res.rows[0];
    if (!row) {
      return NextResponse.json({ error: 'Account not found.', code: 'NOT_FOUND' }, { status: 404 });
    }
    return NextResponse.json({ on: !row.off });
  } catch (err) {
    if (isUndefinedColumn(err)) {
      return NextResponse.json(
        { error: 'This setting is not available yet.', code: 'LIFECYCLE_EMAILS_UNAVAILABLE' },
        { status: 503 },
      );
    }
    console.error('[users/me/lifecycle-emails] failed:', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Not saved. Try again.', code: 'LIFECYCLE_EMAILS_FAILED' }, { status: 500 });
  }
}
