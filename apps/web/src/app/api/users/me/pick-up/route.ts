// GET /api/users/me/pick-up?ids=<uuid,...>&since=<epoch ms>
//
// The home page's "Pick up where you left off" card (lib/pick-up.ts, components/landing/
// PickUpCard.tsx). Read-only; no table or column of its own.
//
//   ids    the newest song ids this browser opened (lib/library.ts LAST_OPENED_KEY), newest
//          first, at most 20. The answer is the FIRST of them the signed-in user owns that is
//          done and still kept (JOB_RETAINED_UNTIL_SQL). Gone, someone else's, or not finished:
//          skipped. None left: `song: null` and the page shows no card.
//   since  the start of the browser's week (local Monday), clamped (lib/pick-up.ts
//          clampWeekStart). `minutes_this_week` counts the user's own play_minutes rows
//          (practice_events, migration 046) since then. Table not there (42P01): 0.
//
// SECURITY
//   * Owner-scoped SERVER-SIDE: the user id comes from getUser() (the verified session), never
//     from the request; both queries filter `user_id = $1` on it. An id the caller does not
//     own answers exactly as an id that does not exist.
//   * Signed out: 401. Cross-site (Sec-Fetch-Site present and not same-origin): 403. No CORS
//     headers are sent, so another origin cannot read the body either.
//   * Columns are an allow-list: the id and a display label. private, no-store.
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { getUser } from '@/lib/auth/supabase';
import { JOB_RETAINED_UNTIL_SQL } from '@/lib/retention';
import { jobLabel } from '@/lib/job-label';
import { clampWeekStart, parseIdsParam, type PickUpResponse } from '@/lib/pick-up';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;
const UNDEFINED_TABLE = '42P01';

const fail = (status: number, error_code: string, message: string) =>
  NextResponse.json({ error_code, message }, { status, headers: NO_STORE });

type Row = { id: string; title: string | null; original_filename: string | null; youtube_url: string | null };

export async function GET(req: NextRequest) {
  const site = req.headers?.get?.('sec-fetch-site') ?? null;
  if (site && site !== 'same-origin') return fail(403, 'BAD_ORIGIN', 'Cross-origin request refused.');
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to pick up where you left off.');
    const params = req.nextUrl?.searchParams;
    const ids = parseIdsParam(params?.get('ids'));
    const since = clampWeekStart(params?.get('since'), Date.now());

    let song: PickUpResponse['song'] = null;
    if (ids.length > 0) {
      const res = await db.query<Row>(
        `SELECT jobs.id::text AS id, jobs.title, jobs.original_filename, jobs.youtube_url
           FROM unnest($2::uuid[]) WITH ORDINALITY AS c(id, ord)
           JOIN jobs ON jobs.id = c.id
          WHERE jobs.user_id = $1::uuid AND jobs.status = 'done' AND ${JOB_RETAINED_UNTIL_SQL} > now()
          ORDER BY c.ord
          LIMIT 1`,
        [user.user_id, ids],
      );
      const r = res.rows[0];
      if (r) song = { id: r.id, label: jobLabel(r) };
    }

    let minutes = 0;
    if (song) {
      try {
        const m = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.practice_events
            WHERE user_id = $1::uuid AND name = 'play_minutes' AND created_at >= to_timestamp($2::double precision / 1000)`,
          [user.user_id, since],
        );
        minutes = Number(m.rows[0]?.n ?? 0) || 0;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== UNDEFINED_TABLE) throw err;
      }
    }

    const body: PickUpResponse = { song, minutes_this_week: minutes };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    Sentry.captureException(err);
    console.error('GET /api/users/me/pick-up error:', err instanceof Error ? err.message : 'unknown');
    return fail(500, 'INTERNAL_ERROR', 'Temporarily unavailable.');
  }
}
