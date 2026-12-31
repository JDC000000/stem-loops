// DELETE /api/library/songs/:jobId: "Delete song" on a song that still plays (JON 30B-DELETE) or
// didn't finish (JON 30V-DELETE).
// For good, and only the owner's: anyone else's song, a demo song, one still being made and one
// that is already gone are the same 404 as a missing one, so the answer never confirms an id. What it
// does: lib/library-server.ts deleteOwnedSong. An expired song's row is DELETE /api/library/:entryId.
//
// Errors: 401 AUTH_REQUIRED · 403 BAD_ORIGIN · 404 NOT_FOUND · 409 LOOPS_RUNNING, GIVING_BACK · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { getUser } from '@/lib/auth/supabase';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { deleteOwnedSong } from '@/lib/library-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Ctx = { params: Promise<{ jobId: string }> };

const fail = (status: number, error_code: string, message: string) =>
  NextResponse.json({ error_code, message }, { status, headers: NO_STORE });

export async function DELETE(req: NextRequest, props: Ctx) {
  const { jobId } = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in again to delete this song.');
    const result = UUID_RE.test(jobId) ? await deleteOwnedSong(db, user.user_id, jobId) : 'not_found';
    if (result === 'not_found') return fail(404, 'NOT_FOUND', 'That song is not in your library.');
    if (result === 'loops_running') return fail(409, 'LOOPS_RUNNING', 'Loops are being made from this song. Try again in a few minutes.');
    if (result === 'giving_back') return fail(409, 'GIVING_BACK', 'We’re still giving this song back to your monthly songs. Try again in a few minutes.');
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (err) {
    Sentry.captureException(err);
    console.error('DELETE /api/library/songs/:jobId error:', err instanceof Error ? err.message : 'unknown');
    return fail(500, 'INTERNAL_ERROR', 'We could not delete that song. Please try again.');
  }
}
