// POST /api/s/:token/join — the signed-in caller joins a shared set and gets their own copy of it.
//
// 201 { set: { id, name }, joined: true, own: false } the copy was made by this request.
// 200 joined: false: they already have a copy (the same one is returned), or it is their own link.
// It starts no job and spends nothing: a song's audio is made when they open it
// (POST /api/set-lists/:id/items/:item/audio). Nothing about the owner is returned.
//
// Order: same-origin guard, rate limit (per IP, before any database work), getUser(), the join.
// Errors (copy: lib/set-share-join.ts): 401 AUTH_REQUIRED · 403 BAD_ORIGIN · 404 NOT_FOUND
// (unknown, revoked or malformed link: one answer) · 409 SHARE_FULL / SET_LIST_LIMIT ·
// 429 RATE_LIMITED · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { clientIpHashOf } from '@/lib/client-ip';
import { admitJobRead, jobReadRetryAfterSec } from '@/lib/read-rate-limit';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { isShareToken } from '@/lib/set-share';
import { JOIN_COPY, type JoinResponse } from '@/lib/set-share-join';
import { joinSharedSet } from '@/lib/set-share-join-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
} as const;

type Ctx = { params: Promise<{ token: string }> };

const fail = (status: number, error_code: string, message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...HEADERS, ...extra } });
const refuse = (status: number, code: keyof typeof JOIN_COPY, extra?: Record<string, string>) =>
  fail(status, code, JOIN_COPY[code], extra);

export async function POST(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const key = clientIpHashOf(req);
    if (!admitJobRead(key)) return refuse(429, 'RATE_LIMITED', { 'Retry-After': String(jobReadRetryAfterSec(key)) });
    const user = await getUser();
    if (!user) return refuse(401, 'AUTH_REQUIRED');
    if (!isShareToken(params?.token)) return refuse(404, 'NOT_FOUND');
    const r = await joinSharedSet(user.user_id, params.token);
    if (!r.ok) {
      if (r.reason === 'share_full') return refuse(409, 'SHARE_FULL');
      if (r.reason === 'list_limit') return refuse(409, 'SET_LIST_LIMIT');
      if (r.reason === 'no_account') return refuse(401, 'AUTH_REQUIRED');
      return refuse(404, 'NOT_FOUND');
    }
    const body: JoinResponse = { set: { id: r.set.id, name: r.set.name }, joined: r.joined, own: r.own };
    return NextResponse.json(body, { status: r.joined ? 201 : 200, headers: HEADERS });
  } catch (err) {
    Sentry.captureException(err);
    // Never the path: the token is in it.
    console.error('POST /api/s/:token/join error:', err instanceof Error ? err.message : 'unknown');
    return refuse(500, 'INTERNAL_ERROR');
  }
}
