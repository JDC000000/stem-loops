// POST /api/demo-sets/:slug — the signed-in caller opens one of the four demo sets (lib/demo-sets.ts)
// and gets their own copy of it in their set lists. No body.
//
// 201 { set: { id, name }, added: true } the copy was made by this request.
// 200 added: false: they already have it, and that one is returned.
// Either way the audio of the set's first song is started too (Jon, 2026-12-23), unless they have it or
// it was made for them in the last 30 days,
// so it is on its way while they look at the set. It counts toward nothing (lib/demo-set-audio.ts).
// If it can't be started the set opens all the same: Play along asks again. The other songs' audio
// is made when they ask for it (POST /api/set-lists/:id/items/:item/audio).
//
// Order: same-origin guard, rate limit (per IP, before any database work), getUser(), the copy, song 1.
// Errors (copy: lib/demo-sets.ts): 401 AUTH_REQUIRED · 403 BAD_ORIGIN · 404 NOT_FOUND ·
// 409 SET_LIST_LIMIT · 429 RATE_LIMITED · 500 INTERNAL_ERROR · 503 NOT_READY
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { clientIpHashOf } from '@/lib/client-ip';
import { DEMO_SONG_LIMIT_ON_OPEN, makeDemoSongAudio } from '@/lib/demo-set-audio';
import { DEMO_SET_COPY, demoSetBySlug, demoSetSongUrl, type OpenDemoSetResponse } from '@/lib/demo-sets';
import { openDemoSet } from '@/lib/demo-sets-server';
import { admitJobRead, jobReadRetryAfterSec } from '@/lib/read-rate-limit';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ slug: string }> };

const fail = (status: number, error_code: string, message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...NO_STORE, ...extra } });
const refuse = (status: number, code: keyof typeof DEMO_SET_COPY, extra?: Record<string, string>) =>
  fail(status, code, DEMO_SET_COPY[code], extra);

export async function POST(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const key = clientIpHashOf(req);
    if (!admitJobRead(key)) return refuse(429, 'RATE_LIMITED', { 'Retry-After': String(jobReadRetryAfterSec(key)) });
    const user = await getUser();
    if (!user) return refuse(401, 'AUTH_REQUIRED');
    const set = demoSetBySlug(params?.slug);
    if (!set) return refuse(404, 'NOT_FOUND');
    const r = await openDemoSet(user.user_id, set);
    // The songs behind the cards are ours to keep: say so, or a card could refuse everyone unseen.
    if (r.ok ? r.chartsMissing : r.reason === 'not_ready') Sentry.captureMessage(`demo set not ready: ${set.slug}`, 'warning');
    if (!r.ok) {
      if (r.reason === 'list_limit') return refuse(409, 'SET_LIST_LIMIT');
      if (r.reason === 'not_ready') return refuse(503, 'NOT_READY');
      return refuse(401, 'AUTH_REQUIRED');
    }
    try {
      await makeDemoSongAudio(user.user_id, demoSetSongUrl(set.songs[0]), () => key, DEMO_SONG_LIMIT_ON_OPEN);
    } catch (err) {
      Sentry.captureException(err);
    }
    const body: OpenDemoSetResponse = { set: { id: r.set.id, name: r.set.name }, added: r.added };
    return NextResponse.json(body, { status: r.added ? 201 : 200, headers: NO_STORE });
  } catch (err) {
    Sentry.captureException(err);
    console.error('POST /api/demo-sets/:slug error:', err instanceof Error ? err.message : 'unknown');
    return refuse(500, 'INTERNAL_ERROR');
  }
}
