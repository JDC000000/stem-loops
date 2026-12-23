// GET /api/set-lists/:id/items/:item/chords — the chords of a song the caller copied from a shared
// set. The song is found only through an item of the CALLER's own list (lib/set-share-join-server.ts
// getItemChords); a job id is never accepted and never returned.
//
// 200 { available: true, segments, musical_key, beat_grid, sections } | { available: false }
//     (not a copied song, or the bandmate deleted theirs, or nothing was kept when it expired), the body of the public chords route.
// Errors: 401 AUTH_REQUIRED · 404 NOT_FOUND · 429 RATE_LIMITED (per IP, before any database
//         work) · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { clientIpHashOf } from '@/lib/client-ip';
import { admitJobRead, jobReadRetryAfterSec } from '@/lib/read-rate-limit';
import { isUuid } from '@/lib/set-lists';
import { SHARE_RATE_LIMIT_MSG } from '@/lib/set-share';
import type { ItemChordsResponse } from '@/lib/set-share-join';
import { getItemChords } from '@/lib/set-share-join-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ id: string; item: string }> };

const fail = (status: number, error_code: string, message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...NO_STORE, ...extra } });
const notFound = () => fail(404, 'NOT_FOUND', 'Song not found.');

export async function GET(req: NextRequest, props: Ctx) {
  const params = await props.params;
  try {
    const key = clientIpHashOf(req);
    if (!admitJobRead(key)) {
      return fail(429, 'RATE_LIMITED', SHARE_RATE_LIMIT_MSG, { 'Retry-After': String(jobReadRetryAfterSec(key)) });
    }
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to see your set lists.');
    if (!isUuid(params?.id) || !isUuid(params?.item)) return notFound();
    const chords: ItemChordsResponse | null = await getItemChords(user.user_id, params.id, params.item);
    return chords ? NextResponse.json(chords, { headers: NO_STORE }) : notFound();
  } catch (err) {
    Sentry.captureException(err);
    console.error('GET /api/set-lists/:id/items/:item/chords error:', err instanceof Error ? err.message : 'unknown');
    return fail(500, 'INTERNAL_ERROR', 'We could not load these chords just now. Please try again.');
  }
}
