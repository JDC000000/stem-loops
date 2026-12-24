// POST /api/set-lists/:id/items/:item/audio — make a link song's audio in the caller's own account.
//
// For the first time a bandmate opens a song they copied from a shared set (and for any link song
// whose audio is gone). The page cannot paste the link itself: no set-list response carries it. So
// the link is read here from an item of the CALLER's own list and handed to createAuthedLinkJob, the
// path of a pasted link and of Re-make, with every gate, limit and charge of theirs.
// A demo set's song is the exception: it does not count toward their songs (lib/demo-set-audio.ts). Library
// Re-make itself cannot serve this: it needs a library entry, which a copied song has none of.
//
// 201 { id, status } a new job · 200 { id } the caller's live job for this link, nothing spent.
// Errors: 401 AUTH_REQUIRED · 403 BAD_ORIGIN / DOWNLOAD_INVALID_URL (links paused) · 404 NOT_FOUND ·
//         409 NO_LINK (an uploaded song) · 402 / 429 / 503 from the gates (429 DEMO_SONG_LIMIT: a demo song made too often) · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { clientIpHashOf } from '@/lib/client-ip';
import { makeDemoSongAudio } from '@/lib/demo-set-audio';
import { isDemoSetItem } from '@/lib/demo-sets';
import { createAuthedLinkJob } from '@/lib/jobs/create-link-job';
import { linkJobDeps } from '@/lib/jobs/link-job-deps';
import { setItemHooks } from '@/lib/library-server';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { isUuid } from '@/lib/set-lists';
import { NO_LINK, NO_LINK_MSG } from '@/lib/set-share-join';
import { getItemLink } from '@/lib/set-share-join-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ id: string; item: string }> };

const fail = (status: number, error_code: string, message: string) =>
  NextResponse.json({ error_code, message }, { status, headers: NO_STORE });
const notFound = () => fail(404, 'NOT_FOUND', 'Song not found.');

export async function POST(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to play this song.');
    if (!isUuid(params?.id) || !isUuid(params?.item)) return notFound();
    const link = await getItemLink(user.user_id, params.id, params.item);
    if (!link) return notFound();
    if (!link.url) return fail(409, NO_LINK, NO_LINK_MSG);
    const ip = () => clientIpHashOf(req);
    const r = isDemoSetItem(link)
      ? await makeDemoSongAudio(user.user_id, link.url, ip)
      : await createAuthedLinkJob({ user, url: link.url, clientIpHash: ip, ...setItemHooks() }, linkJobDeps());
    return NextResponse.json(r.body, { status: r.status, headers: { ...NO_STORE, ...(r.headers ?? {}) } });
  } catch (err) {
    Sentry.captureException(err);
    console.error('POST /api/set-lists/:id/items/:item/audio error:', err instanceof Error ? err.message : 'unknown');
    return fail(500, 'INTERNAL_ERROR', 'We could not make this song’s audio. Please try again.');
  }
}
