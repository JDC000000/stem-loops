// SERVER ONLY. Opening a demo set (lib/demo-sets.ts): the caller gets their own copy of it.
//
// THE COPY is what a joined set is (lib/set-share-join-server.ts, migration 051): three 'link'
// items with job_id NULL, so nothing plays until the caller makes the audio in their own account,
// and shared_job_id = a song whose CHORDS the item may show. That song is only ever one that
//   * is owned by the ONE account named in DEMO_SET_OWNER_ID (a Vercel setting: that account's user
//     id, not a secret; absent or malformed: no set opens), and
//   * was made from exactly this link, and
//   * passes CHART_JOB_SQL (done, retained, its account still there), and
//   * has chords: a song can be done without them, and the worker says which (CHORDS_OK below).
// So no user's song can be picked, and shared_job_id never gives access to audio.
//
// WHEN SUCH A SONG GOES, its shared_job_id turns NULL (051); a song can still be played. If it
// expired, a copy keeps its chords (lib/kept-chords-server.ts). If it was removed, the copies lose
// them. Making the song again brings them back: new copies use it at once, and an older copy that
// still holds all the set's links does the next time its owner taps the card (the UPDATE below).
//
// NO MEMBERSHIP: there is no set_list_share_members row, because there is no set behind the copy
// that someone could change, turn off or be told about.
//
// ONE COPY EACH: a list of the caller's that still holds all of the set's links is opened again,
// whatever it is called now. Never a bandmate's copy, which follows the bandmate's set. LOCKS: SET_LISTS_LOCK_SQL, then the caller's users row FOR SHARE,
// then the songs FOR KEY SHARE in id order: steps 2 and 3 of a join, in its order.
import { db } from '@/lib/db';
import { CHART_JOB_SQL, SET_LISTS_LOCK_SQL, type Client } from '@/lib/set-lists-server';
import { MAX_SET_LISTS, canAddList, isUuid } from '@/lib/set-lists';
import { copyName } from '@/lib/set-share-join-server';
import { demoSetSongTitle, demoSetSongUrl, type DemoSet, type OpenDemoSetResponse } from '@/lib/demo-sets';

export type OpenDemoSetResult =
  /** `chartsMissing`: a song of this demo set has no chords to give right now (for our own alert). */
  | ({ ok: true; chartsMissing: boolean } & OpenDemoSetResponse)
  | { ok: false; reason: 'no_account' | 'list_limit' | 'not_ready' };

/** The worker's own word that this song's chords were made and stored (pipeline.py, the chords
 *  marker on extracting/completed). No marker is a no: the cards promise chords. */
const CHORDS_OK = `(SELECT e.detail->>'chords' FROM job_events e
         WHERE e.job_id = jobs.id AND e.stage = 'extracting' AND e.phase = 'completed'
         ORDER BY e.created_at DESC LIMIT 1) = 'ok'`;

/** The song whose chords each link shows: the newest one, or null. In the order of `urls`. */
async function chartJobs(c: Client, urls: string[]): Promise<(string | null)[]> {
  const owner = process.env.DEMO_SET_OWNER_ID?.trim();
  if (!isUuid(owner)) return urls.map(() => null);
  const found = await c.query<{ id: string; url: string }>(
    `SELECT DISTINCT ON (jobs.youtube_url) jobs.id::text AS id, jobs.youtube_url AS url
       FROM jobs
      WHERE jobs.youtube_url = ANY($1::text[])
        AND jobs.user_id = $2::uuid
        AND ${CHART_JOB_SQL}
        AND ${CHORDS_OK}
      ORDER BY jobs.youtube_url, jobs.created_at DESC`,
    [urls, owner],
  );
  // Hold them, so none is deleted before the insert; one already gone is null.
  const held = await c.query<{ id: string }>(
    `SELECT id::text AS id FROM jobs WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE`,
    [found.rows.map((r) => r.id)],
  );
  const there = new Set(held.rows.map((r) => r.id));
  return urls.map((url) => found.rows.find((r) => r.url === url && there.has(r.id))?.id ?? null);
}

/** Open a demo set: the caller's copy, made at most once. `userId` is getUser()'s. */
export async function openDemoSet(userId: string, set: DemoSet): Promise<OpenDemoSetResult> {
  const urls = set.songs.map(demoSetSongUrl);
  return db.tx(async (c: Client): Promise<OpenDemoSetResult> => {
    await c.query(SET_LISTS_LOCK_SQL, [userId]);
    const me = await c.query(`SELECT 1 FROM public.users WHERE id = $1::uuid AND deleted_at IS NULL FOR SHARE`, [userId]);
    if (me.rows.length === 0) return { ok: false, reason: 'no_account' };

    const mine = await c.query<{ id: string; name: string }>(
      `SELECT l.id::text AS id, l.name
         FROM public.set_lists l
         JOIN public.set_list_songs s ON s.set_list_id = l.id AND s.youtube_url = ANY($2::text[])
        WHERE l.user_id = $1::uuid
          AND NOT EXISTS (SELECT 1 FROM public.set_list_share_members m WHERE m.copied_set_list_id = l.id)
        GROUP BY l.id
       HAVING count(*) = cardinality($2::text[])
        ORDER BY l.created_at
        LIMIT 1`,
      [userId, urls],
    );
    if (mine.rows[0]) {
      // Reconnect LOST chords to a song that was made again: only on an item a demo set made (its
      // name says so), and never on one with a song of its own. The caller's own list stays theirs.
      const charts = await chartJobs(c, urls);
      await c.query(
        `UPDATE public.set_list_songs s SET shared_job_id = x.chart
           FROM unnest($2::text[], $3::uuid[], $4::text[]) AS x(url, chart, title)
          WHERE s.set_list_id = $1::uuid AND s.youtube_url = x.url AND s.title = x.title AND s.job_id IS NULL
            AND x.chart IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id = s.shared_job_id AND ${CHART_JOB_SQL})`,
        [mine.rows[0].id, urls, charts, set.songs.map(demoSetSongTitle)],
      );
      return { ok: true, set: mine.rows[0], added: false, chartsMissing: charts.some((id) => id === null) };
    }

    const own = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.set_lists WHERE user_id = $1::uuid`, [userId]);
    if (!canAddList(Number(own.rows[0]?.n ?? 0))) return { ok: false, reason: 'list_limit' };

    // The cards promise chords right away (Jon, 2026-12-23), so a set with one missing is not opened.
    const charts = await chartJobs(c, urls);
    if (charts.some((id) => id === null)) return { ok: false, reason: 'not_ready' };

    let copy: { id: string; name: string } | undefined;
    // ON CONFLICT, so a rename in another tab cannot break it; the slack is for renames meanwhile.
    for (let n = 1; !copy && n <= MAX_SET_LISTS * 2; n += 1) {
      const r = await c.query<{ id: string; name: string }>(
        `INSERT INTO public.set_lists (user_id, name) VALUES ($1::uuid, $2)
         ON CONFLICT (user_id, lower(name)) DO NOTHING
         RETURNING id::text AS id, name`,
        [userId, copyName(set.name, n)],
      );
      copy = r.rows[0];
    }
    if (!copy) throw new Error('no free name for the demo set');

    await c.query(
      `INSERT INTO public.set_list_songs (set_list_id, source, youtube_url, video_id, title, position, shared_job_id)
       SELECT $1::uuid, 'link', x.url, x.video_id, x.title, x.ord - 1, x.chart
         FROM unnest($2::text[], $3::text[], $4::text[], $5::uuid[]) WITH ORDINALITY AS x(url, video_id, title, chart, ord)`,
      [copy.id, urls, set.songs.map((s) => s.videoId), set.songs.map(demoSetSongTitle), charts],
    );
    return { ok: true, set: copy, added: true, chartsMissing: false };
  });
}
