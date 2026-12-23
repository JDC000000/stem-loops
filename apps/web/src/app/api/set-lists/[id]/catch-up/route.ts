// POST /api/set-lists/:id/catch-up — add the songs the owner put in a shared set since the caller's
// copy last took any, at the end of that copy.
//
// 200 { added: [item ids] }, empty when there was nothing left to add. It starts no job and spends
// nothing, as a join does. Nothing about the owner is returned.
//
// Order: same-origin guard, rate limit (per IP, before any database work), getUser(), the write.
// Errors (copy: lib/set-share-join.ts CATCH_UP_COPY): 401 AUTH_REQUIRED · 403 BAD_ORIGIN ·
// 404 NOT_FOUND (not the caller's copy, or its link, set or owner is gone: one answer) ·
// 409 SET_LIST_FULL · 429 RATE_LIMITED · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { clientIpHashOf } from '@/lib/client-ip';
import { admitJobRead, jobReadRetryAfterSec } from '@/lib/read-rate-limit';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { isUuid } from '@/lib/set-lists';
import { CATCH_UP_COPY, type CatchUpErrorCode, type CatchUpResponse } from '@/lib/set-share-join';
import { catchUpCopy } from '@/lib/set-share-join-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ id: string }> };

const fail = (status: number, error_code: string, message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...NO_STORE, ...extra } });
const refuse = (status: number, code: CatchUpErrorCode, extra?: Record<string, string>) => fail(status, code, CATCH_UP_COPY[code], extra);

export async function POST(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const key = clientIpHashOf(req);
    if (!admitJobRead(key)) return refuse(429, 'RATE_LIMITED', { 'Retry-After': String(jobReadRetryAfterSec(key)) });
    const user = await getUser();
    if (!user) return refuse(401, 'AUTH_REQUIRED');
    if (!isUuid(params?.id)) return refuse(404, 'NOT_FOUND');
    const r = await catchUpCopy(user.user_id, params.id);
    if (!r.ok) return r.reason === 'full' ? refuse(409, 'SET_LIST_FULL') : refuse(404, 'NOT_FOUND');
    const body: CatchUpResponse = { added: r.added };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    Sentry.captureException(err);
    console.error('POST /api/set-lists/:id/catch-up error:', err instanceof Error ? err.message : 'unknown');
    return refuse(500, 'INTERNAL_ERROR');
  }
}
