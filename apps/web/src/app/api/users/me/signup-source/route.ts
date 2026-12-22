// POST /api/users/me/signup-source — store where a new account came from (29B, migration 050).
//
// Body: { source: string } — the closed shape from lib/signup-source.ts, re-checked here with
//   parseStoredSource; anything else is 400 SIGNUP_SOURCE_INVALID.
// Auth: required (getUser). Unauth -> 401, and the browser keeps the source for later.
// CSRF: same-origin only (lib/same-origin.ts).
//
// Writes AT MOST ONCE per account, and only for a NEW account: the UPDATE matches only while
// signup_source IS NULL and created_at is within the last 7 days (a late email confirmation still counts), so a replay or an old account
// changes nothing. Answers 204 whether or not a row changed (the browser forgets the source
// either way), and 204 when migration 050 is not applied yet (42703: not stored, silently).

import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/supabase';
import { db } from '@/lib/db';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { parseStoredSource } from '@/lib/signup-source';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Not exported: a Next.js route file may export only route fields (POST, runtime, dynamic).
const SIGNUP_SOURCE_UPDATE_SQL =
  'UPDATE public.users SET signup_source = $2, signup_source_at = now() ' +
  "WHERE id = $1 AND signup_source IS NULL AND created_at > now() - interval '7 days'";

const UNDEFINED_COLUMN = '42703';

export async function POST(req: NextRequest) {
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
  const raw =
    body && typeof body === 'object' && !Array.isArray(body) ? (body as { source?: unknown }).source : undefined;
  const source = parseStoredSource(raw);
  if (!source) {
    return NextResponse.json(
      { error: 'source is not a known shape.', code: 'SIGNUP_SOURCE_INVALID' },
      { status: 400 },
    );
  }
  try {
    await db.query(SIGNUP_SOURCE_UPDATE_SQL, [user.user_id, source]);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== UNDEFINED_COLUMN) {
      console.error('[users/me/signup-source] failed:', err instanceof Error ? err.message : err);
      return NextResponse.json({ error: 'Not stored.', code: 'SIGNUP_SOURCE_FAILED' }, { status: 500 });
    }
  }
  return new NextResponse(null, { status: 204 });
}
