// GET /api/s/:token/songs/:item/chords — one song's chords, for anyone holding a live share link.
//
// PUBLIC (no sign-in). The song is found only through the live token and that set's own items
// (lib/set-share-server.ts); a job id is never accepted and never returned. The chord data is
// returned itself, not as a signed URL, because that URL's path is the job id.
//
// 200 { available: true, segments, musical_key, beat_grid, sections } | { available: false }
// 404 NOT_FOUND: unknown, revoked or malformed token, or an item that is not in that set (one
//     answer for all). 429 RATE_LIMITED (per IP, before any database work). 500 INTERNAL_ERROR.
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { clientIpHashOf } from '@/lib/client-ip';
import { admitJobRead, jobReadRetryAfterSec } from '@/lib/read-rate-limit';
import { isUuid } from '@/lib/set-lists';
import { SHARE_RATE_LIMIT_MSG, isShareToken } from '@/lib/set-share';
import { getSharedChords } from '@/lib/set-share-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
} as const;

type Ctx = { params: Promise<{ token: string; item: string }> };

const fail = (status: number, error_code: string, message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...HEADERS, ...extra } });
const notFound = () => fail(404, 'NOT_FOUND', 'Not found.');

export async function GET(req: NextRequest, props: Ctx) {
  const params = await props.params;
  try {
    const key = clientIpHashOf(req);
    if (!admitJobRead(key)) {
      return fail(429, 'RATE_LIMITED', SHARE_RATE_LIMIT_MSG, { 'Retry-After': String(jobReadRetryAfterSec(key)) });
    }
    if (!isShareToken(params?.token) || !isUuid(params?.item)) return notFound();
    const chords = await getSharedChords(params.token, params.item);
    return chords ? NextResponse.json(chords, { headers: HEADERS }) : notFound();
  } catch (err) {
    Sentry.captureException(err);
    // Never the path: the token is in it.
    console.error('GET /api/s/:token/songs/:item/chords error:', err instanceof Error ? err.message : 'unknown');
    return fail(500, 'INTERNAL_ERROR', 'We could not load these chords just now. Please try again.');
  }
}
