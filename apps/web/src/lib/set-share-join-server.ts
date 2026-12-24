// SERVER ONLY. Set sharing step 2 (migration 051): a bandmate joins a link and gets their own copy
// of the set, and reads the chords of the songs in it.
//
// WHAT A COPIED ITEM IS (044's constraints on source / job_id / youtube_url hold unchanged)
//   link    source 'link', youtube_url copied (a link item must have one, and it is what lets the
//           audio be made in the bandmate's OWN account), job_id NULL.
//   upload  source 'upload', job_id NULL, no URL: getSetList says "unavailable", as it does for any
//           upload whose job is gone. Chords only, never audio.
//   demo    source 'demo', job_id = the demo song, which everyone may play. No shared_job_id.
//   shared_job_id (link, upload) = the job getSetList resolves for the OWNER at the moment of the
//   copy, or NULL. Only CHART_JOB_SQL and getItemChords read it: every route under /api/jobs asks
//   lib/job-access.ts, which knows nothing about it.
//
// LOCK ORDER of a join: (1) the OWNER's set_lists row FOR UPDATE, (2) the joiner's set_lists
// advisory lock (SET_LISTS_LOCK_SQL), then their users row FOR SHARE, (3) the owner's jobs FOR KEY SHARE, in id order, then inserts.
//   createSetList takes only (2); createShare, revokeShare and the item writes take only one
//   set_lists row. Nothing takes (1) while holding (2), so no cycle: two people joining each
//   other's sets hold different rows and different advisory locks, and one person joining two sets
//   waits at (2) for a transaction that already has its row. The retention sweep deletes one job
//   per statement and never locks a set_lists row.
// LOCK ORDER of a catch-up: (1) the OWNER's set_lists row, (2) the copy's own set_lists row, both FOR
// UPDATE, (3) the owner's jobs, as above. A copy is always newer than the set it came from, so along
// any chain of copies (1) before (2) is older before newer, and two catch-ups cannot form a cycle.
//
// joined_at IS THE CUTOFF: when this copy last took songs from the shared set (the join, a second join
// after deleting the copy, or a catch-up). A song the owner added later is new; one the member took out
// before it stays out. It is written, like every added_at in the owner's set, while the owner's row is
// locked and with clock_timestamp(), so "later" is the order the two really happened in.
//
// (1) is what makes the member limit, the double tap and "is the link still on?" exact: createShare
// and revokeShare take the same lock, and the token is read AGAIN after it is held.
import { db } from '@/lib/db';
import {
  CHART_JOB_SQL,
  SET_LISTS_LOCK_SQL,
  UNTITLED_SONG,
  getSetList,
  type Client,
} from '@/lib/set-lists-server';
import { MAX_SET_LISTS, MAX_SET_LIST_SONGS, SET_LIST_NAME_MAX, canAddList, type NewFromOwner } from '@/lib/set-lists';
import { isShareToken, type SharedViewer } from '@/lib/set-share';
import { SHARE_MEMBER_LIMIT, type JoinResponse } from '@/lib/set-share-join';
import { readKeptChords } from '@/lib/kept-chords-server';
import { memberCountSql, readChart, type SharedChords } from '@/lib/set-share-server';

export type JoinResult =
  | ({ ok: true } & JoinResponse)
  | { ok: false; reason: 'not_found' | 'share_full' | 'list_limit' | 'no_account' };

type LiveShare = { share_id: string; list_id: string; owner_id: string; name: string };

async function liveShare(c: Client, token: string): Promise<LiveShare | null> {
  const r = await c.query<LiveShare>(
    `SELECT s.id::text AS share_id, l.id::text AS list_id, l.user_id::text AS owner_id, l.name
       FROM public.set_list_shares s
       JOIN public.set_lists l ON l.id = s.set_list_id
       JOIN public.users u ON u.id = l.user_id AND u.deleted_at IS NULL
      WHERE s.token = $1 AND s.revoked_at IS NULL`,
    [token],
  );
  return r.rows[0] ?? null;
}

/** One person's membership of a set, through ANY link of it, revoked ones too; one whose copy is
 * still there first. Both arguments are SQL, never input (and never the aliases m, s or l). */
const membershipSql = (listId: string, userId: string): string =>
  `SELECT m.id::text AS id, l.id::text AS copy_id, l.name AS copy_name
     FROM public.set_list_share_members m
     JOIN public.set_list_shares s ON s.id = m.share_id
     LEFT JOIN public.set_lists l ON l.id = m.copied_set_list_id AND l.user_id = m.user_id
    WHERE s.set_list_id = ${listId} AND m.user_id = ${userId}
    ORDER BY (l.id IS NULL), m.joined_at
    LIMIT 1`;

/**
 * The items of the shared set a copy does not have, in order (null: none). Copied items keep no pointer to the item
 * they came from, so a song is matched by what the copy kept: a link by its address, a demo or an
 * upload by its job or its title. In doubt a song counts as there: too few is better than telling
 * someone they lack a song they have. So not counted: a song that kept no link, job or title, and any
 * upload once the copy holds an upload without a shared job (the member's own, mostly) that fits none of the shared set's by
 * title (it may be that song, under their file's name: NO_LINK_MSG asks for exactly that).
 * Arguments are SQL, never input.
 */
const missingSql = (listId: string, copyId: string): string => {
  const title = (song: string, job: string) => `lower(COALESCE(NULLIF(btrim(${song}.title), ''), btrim(${job}.title), ''))`;
  return `SELECT array_agg(theirs.item_id::text ORDER BY theirs.position)
     FROM public.set_list_songs theirs
     LEFT JOIN jobs tj ON tj.id = theirs.job_id
    WHERE theirs.set_list_id = ${listId}
      AND (theirs.source = 'link' OR ${title('theirs', 'tj')} <> '')
      AND NOT (theirs.source = 'upload' AND EXISTS (
        SELECT 1 FROM public.set_list_songs own
          LEFT JOIN jobs oj ON oj.id = own.job_id
         WHERE own.set_list_id = ${copyId} AND own.source = 'upload' AND own.shared_job_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM public.set_list_songs o LEFT JOIN jobs j ON j.id = o.job_id
              WHERE o.set_list_id = ${listId} AND o.source = 'upload' AND ${title('o', 'j')} = ${title('own', 'oj')})))
      AND NOT EXISTS (
        SELECT 1 FROM public.set_list_songs c
          LEFT JOIN jobs cj ON cj.id = c.job_id
         WHERE c.set_list_id = ${copyId}
           AND (c.youtube_url = theirs.youtube_url
                OR theirs.job_id IN (c.job_id, c.shared_job_id)
                OR (theirs.source IN ('upload', 'demo') AND ${title('c', 'cj')} = ${title('theirs', 'tj')})))`;
};

/**
 * What a shared page may tell the SIGNED-IN person looking about themselves: this is their set, or
 * they have a copy, or neither. `userId` is getUser()'s. One read; nothing about anyone else.
 */
export async function getSharedViewer(userId: string, token: unknown): Promise<SharedViewer> {
  if (!isShareToken(token)) return { mine: null, seat: false };
  const r = await db.query<{ own_id: string | null; seat: boolean; copy_id: string | null; missing: string[] | null }>(
    `SELECT CASE WHEN src.user_id = $2::uuid THEN src.id::text END AS own_id, me.id IS NOT NULL AS seat, me.copy_id,
            CASE WHEN me.copy_id IS NOT NULL THEN (${missingSql('src.id', 'me.copy_id::uuid')}) END AS missing
       FROM public.set_list_shares link
       JOIN public.set_lists src ON src.id = link.set_list_id
       LEFT JOIN LATERAL (${membershipSql('src.id', '$2::uuid')}) me ON true
      WHERE link.token = $1 AND link.revoked_at IS NULL`,
    [token, userId],
  );
  const hit = r.rows[0];
  if (hit?.own_id) return { mine: { id: hit.own_id, own: true }, seat: false };
  const missing = hit?.missing;
  return { mine: hit?.copy_id ? { id: hit.copy_id, own: false, ...(missing ? { missing } : {}) } : null, seat: hit?.seat ?? false };
}

/** "JAMS", then "JAMS (2)", "JAMS (3)"...; the name gives way so the whole fits the 60 characters. */
export function copyName(name: string, n: number): string {
  if (n <= 1) return name;
  const suffix = ` (${n})`;
  return Array.from(name).slice(0, SET_LIST_NAME_MAX - suffix.length).join('').trimEnd() + suffix;
}

/** A new list with the first free name. ON CONFLICT, so a rename in another tab cannot break it. */
async function insertList(c: Client, userId: string, name: string): Promise<{ id: string; name: string }> {
  // At most MAX_SET_LISTS - 1 names are taken; the slack is for renames while this runs.
  for (let n = 1; n <= MAX_SET_LISTS * 2; n += 1) {
    const r = await c.query<{ id: string; name: string }>(
      `INSERT INTO public.set_lists (user_id, name) VALUES ($1::uuid, $2)
       ON CONFLICT (user_id, lower(name)) DO NOTHING
       RETURNING id::text AS id, name`,
      [userId, copyName(name, n)],
    );
    if (r.rows[0]) return r.rows[0];
  }
  throw new Error('no free name for the copied set');
}

/** Copy the set's songs (or only the items in `only`) to `toListId` from position `at`. Returns the new ids in order. */
async function copyItems(c: Client, from: Pick<LiveShare, 'list_id' | 'owner_id'>, toListId: string, only?: Set<string>, at = 0): Promise<string[]> {
  const items = ((await getSetList(from.owner_id, from.list_id, c))?.items ?? []).filter((it) => !only || only.has(it.item_id));
  if (items.length === 0) return [];
  // Hold the songs so none is deleted between here and the insert; one already gone is null.
  const held = await c.query<{ id: string }>(
    `SELECT id::text AS id FROM jobs WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE`,
    [items.map((it) => it.job_id).filter((id) => id !== null)],
  );
  const there = new Set(held.rows.map((r) => r.id));
  const made = await c.query<{ item_id: string; position: number }>(
    `INSERT INTO public.set_list_songs (set_list_id, source, youtube_url, video_id, title, position, job_id, shared_job_id, added_at)
     SELECT $1::uuid, s.source, CASE WHEN s.source = 'link' THEN s.youtube_url END, s.video_id, x.title, x.ord - 1 + $6::int,
            CASE WHEN s.source = 'demo' THEN x.job_id END,
            CASE WHEN s.source <> 'demo' THEN x.job_id END,
            clock_timestamp()
       FROM unnest($3::uuid[], $4::uuid[], $5::text[]) WITH ORDINALITY AS x(item_id, job_id, title, ord)
       JOIN public.set_list_songs s ON s.item_id = x.item_id AND s.set_list_id = $2::uuid
     RETURNING item_id::text AS item_id, position`,
    [
      toListId,
      from.list_id,
      items.map((it) => it.item_id),
      items.map((it) => (it.job_id && there.has(it.job_id) ? it.job_id : null)),
      items.map((it) => (it.title === UNTITLED_SONG ? null : it.title)),
      at,
    ],
  );
  return made.rows.sort((a, b) => a.position - b.position).map((r) => r.item_id);
}

/** Join the set behind a live token: the caller's own copy, made at most once. `userId` is getUser()'s. */
export async function joinSharedSet(userId: string, token: unknown): Promise<JoinResult> {
  if (!isShareToken(token)) return { ok: false, reason: 'not_found' };
  return db.tx(async (c: Client): Promise<JoinResult> => {
    const seen = await liveShare(c, token);
    if (!seen) return { ok: false, reason: 'not_found' };
    await c.query(`SELECT 1 FROM public.set_lists WHERE id = $1::uuid FOR UPDATE`, [seen.list_id]);
    const src = await liveShare(c, token); // the link may have been turned off while we waited
    if (!src) return { ok: false, reason: 'not_found' };
    if (src.owner_id === userId) return { ok: true, set: { id: src.list_id, name: src.name }, joined: false, own: true };

    const mine = await c.query<{ id: string; copy_id: string | null; copy_name: string | null }>(
      membershipSql('$1::uuid', '$2::uuid'),
      [src.list_id, userId],
    );
    const member = mine.rows[0];
    if (member?.copy_id) {
      return { ok: true, set: { id: member.copy_id, name: member.copy_name ?? src.name }, joined: false, own: false };
    }
    if (!member) {
      const n = await c.query<{ n: number }>(memberCountSql('$1::uuid'), [src.list_id]);
      if (Number(n.rows[0]?.n ?? 0) >= SHARE_MEMBER_LIMIT) return { ok: false, reason: 'share_full' };
    }

    await c.query(SET_LISTS_LOCK_SQL, [userId]);
    // Held until commit: an account deletion waits, and its triggers then take the copy and the
    // seat. One already deleted gets neither.
    const me = await c.query(`SELECT 1 FROM public.users WHERE id = $1::uuid AND deleted_at IS NULL FOR SHARE`, [userId]);
    if (me.rows.length === 0) return { ok: false, reason: 'no_account' };
    const own = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.set_lists WHERE user_id = $1::uuid`, [userId]);
    if (!canAddList(Number(own.rows[0]?.n ?? 0))) return { ok: false, reason: 'list_limit' };

    const copy = await insertList(c, userId, src.name);
    await copyItems(c, src, copy.id);
    if (member) {
      // share_id too: the link they joined through before may be off, and this copy came through this one.
      await c.query(
        `UPDATE public.set_list_share_members SET share_id = $3::uuid, copied_set_list_id = $2::uuid, joined_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [member.id, copy.id, src.share_id],
      );
    } else {
      await c.query(
        `INSERT INTO public.set_list_share_members (share_id, user_id, copied_set_list_id, joined_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, clock_timestamp())`,
        [src.share_id, userId, copy.id],
      );
    }
    return { ok: true, set: copy, joined: true, own: false };
  });
}

/**
 * The live shared set behind a copy ($1) of the caller's ($2), as a FROM clause: m, src. No row: not
 * their copy, not made by joining, the link they joined through is off, or its owner's account is gone.
 */
const COPY_SOURCE_SQL = `FROM public.set_list_share_members m
       JOIN public.set_list_shares s ON s.id = m.share_id AND s.revoked_at IS NULL
       JOIN public.set_lists src ON src.id = s.set_list_id
       JOIN public.users u ON u.id = src.user_id AND u.deleted_at IS NULL`;
const COPY_WHERE_SQL = `m.copied_set_list_id = $1::uuid AND m.user_id = $2::uuid`;
/**
 * A song of the shared set (theirs) added since the cutoff that the copy does not have: not by its link,
 * not by its job (an upload's is the copy's shared_job_id, a demo song's its job_id).
 */
const NEW_SONG_SQL = `theirs.set_list_id = src.id AND theirs.added_at > m.joined_at
        AND NOT EXISTS (
          SELECT 1 FROM public.set_list_songs c
           WHERE c.set_list_id = m.copied_set_list_id
             AND (c.youtube_url = theirs.youtube_url OR theirs.job_id IN (c.job_id, c.shared_job_id)))`;

/** What the owner added that the caller's copy lacks, or null (-> no card). One query. */
export async function getNewFromOwner(userId: string, copyId: string): Promise<NewFromOwner | null> {
  const r = await db.query<{ count: number; titles: (string | null)[] | null; latest: Date | string | null }>(
    `SELECT count(*)::int AS count, max(theirs.added_at) AS latest,
            (array_agg(COALESCE(NULLIF(btrim(theirs.title), ''), NULLIF(btrim(j.title), '')) ORDER BY theirs.position))[1:3] AS titles
       ${COPY_SOURCE_SQL}
       JOIN public.set_list_songs theirs ON ${NEW_SONG_SQL}
       LEFT JOIN jobs j ON j.id = theirs.job_id
      WHERE ${COPY_WHERE_SQL}`,
    [copyId, userId],
  );
  const hit = r.rows[0];
  if (!hit?.latest) return null;
  return {
    count: Number(hit.count),
    titles: (hit.titles ?? []).map((t) => t ?? UNTITLED_SONG),
    latest: new Date(hit.latest).toISOString(),
  };
}

export type CatchUpResult = { ok: true; added: string[] } | { ok: false; reason: 'not_found' | 'full' };

/** Put the owner's new songs at the end of the caller's copy, all or none. A second tap adds nothing. */
export async function catchUpCopy(userId: string, copyId: string): Promise<CatchUpResult> {
  return db.tx(async (c: Client): Promise<CatchUpResult> => {
    const source = async () =>
      (await c.query<{ list_id: string; owner_id: string }>(
        `SELECT src.id::text AS list_id, src.user_id::text AS owner_id ${COPY_SOURCE_SQL} WHERE ${COPY_WHERE_SQL}`,
        [copyId, userId],
      )).rows[0] ?? null;
    const seen = await source();
    if (!seen) return { ok: false, reason: 'not_found' };
    await c.query(`SELECT 1 FROM public.set_lists WHERE id = $1::uuid FOR UPDATE`, [seen.list_id]);
    await c.query(`SELECT 1 FROM public.set_lists WHERE id = $1::uuid AND user_id = $2::uuid FOR UPDATE`, [copyId, userId]);
    const src = await source(); // the link, the set or the copy may have gone while we waited
    if (!src) return { ok: false, reason: 'not_found' };

    const fresh = await c.query<{ item_id: string }>(
      `SELECT theirs.item_id::text AS item_id ${COPY_SOURCE_SQL}
         JOIN public.set_list_songs theirs ON ${NEW_SONG_SQL}
        WHERE ${COPY_WHERE_SQL}`,
      [copyId, userId],
    );
    if (fresh.rows.length === 0) return { ok: true, added: [] };
    const n = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.set_list_songs WHERE set_list_id = $1::uuid`, [copyId]);
    const have = Number(n.rows[0]?.n ?? 0);
    // Not "as many as fit": the cutoff moves past all of them, so the rest would never be offered again.
    if (have + fresh.rows.length > MAX_SET_LIST_SONGS) return { ok: false, reason: 'full' };

    const added = await copyItems(c, src, copyId, new Set(fresh.rows.map((r) => r.item_id)), have);
    await c.query(`UPDATE public.set_list_share_members m SET joined_at = clock_timestamp() WHERE ${COPY_WHERE_SQL}`, [copyId, userId]);
    await c.query(`UPDATE public.set_lists SET updated_at = now() WHERE id = $1::uuid`, [copyId]);
    return { ok: true, added };
  });
}

/**
 * The chords of an item of the CALLER's set: through shared_job_id while that song is kept, else the
 * snapshot the worker left when it expired. Null (-> 404): not their item.
 */
export async function getItemChords(userId: string, listId: string, itemId: string): Promise<SharedChords | null> {
  const r = await db.query<{ item_id: string; source: string; job_id: string | null; musical_key: string | null }>(
    `SELECT s.item_id::text AS item_id, s.source, j.id AS job_id, j.musical_key
       FROM public.set_list_songs s
       JOIN public.set_lists l ON l.id = s.set_list_id
       LEFT JOIN LATERAL (
         SELECT jobs.id::text AS id, jobs.musical_key FROM jobs WHERE jobs.id = s.shared_job_id AND ${CHART_JOB_SQL}
       ) j ON true
      WHERE s.item_id = $1::uuid AND l.id = $2::uuid AND l.user_id = $3::uuid`,
    [itemId, listId, userId],
  );
  const hit = r.rows[0];
  if (!hit) return null;
  if (hit.job_id) return readChart(hit.job_id, hit.musical_key);
  return hit.source === 'demo' ? { available: false } : readKeptChords(hit.item_id);
}

/** The link an item of the CALLER's set was made from. Null: not their item. Never put it in a response. */
export async function getItemLink(userId: string, listId: string, itemId: string): Promise<{ url: string | null; title: string } | null> {
  const r = await db.query<{ url: string | null; title: string }>(
    `SELECT CASE WHEN s.source = 'link' THEN s.youtube_url END AS url, s.title
       FROM public.set_list_songs s
       JOIN public.set_lists l ON l.id = s.set_list_id
      WHERE s.item_id = $1::uuid AND l.id = $2::uuid AND l.user_id = $3::uuid`,
    [itemId, listId, userId],
  );
  return r.rows[0] ?? null;
}
