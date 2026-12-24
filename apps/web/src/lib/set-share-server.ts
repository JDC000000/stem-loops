// SERVER ONLY. Share links for set lists (migration 051): the owner's on/off switch, and what a
// visitor holding a link may read.
//
// OWNER SIDE. Same boundary as lib/set-lists-server.ts: every statement carries the owner id from
// getUser(); a list that is not the caller's is null (the route answers 404).
//
// PUBLIC SIDE. A visitor names a token and an item id, nothing else. The only way to a song is
//   live token -> its set -> an item of that set -> the job getSetList resolves for that set's
//   OWNER (their own live job, or a demo song).
// So an item of another set, a revoked token and an unknown token all come back null. What is
// returned is built field by field: titles and chord data. No job id, user id, YouTube URL, R2
// key or signed URL (a presigned chord URL has the job id in its path) ever leaves this module.
import { randomBytes } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { readPlayChords } from '@/lib/r2';
import { isDemoSetItem, isDemoSetSongTitle } from '@/lib/demo-sets';
import { getSetList } from '@/lib/set-lists-server';
import { isShareToken, type SharedSet } from '@/lib/set-share';
import { SHARE_MEMBER_LIMIT } from '@/lib/set-share-join';
import { songPartsFromEvents, type SongPart } from '@/lib/song-parts';
import { beatGridFromLoops, deriveSections, type BeatGrid } from '@/lib/play/sections';
import { songPartRegions } from '@/lib/play/song-part-regions';
import type { LoopRegion } from '@/lib/play/types';

type Client = { query: typeof db.query };

// ─── owner ───────────────────────────────────────────────────────────────────

const LIVE_TOKEN_SQL = `SELECT token FROM public.set_list_shares WHERE set_list_id = $1::uuid AND revoked_at IS NULL`;

/** The live token of the caller's list (null: not shared), or null when the list is not theirs. */
export async function getLiveShare(ownerId: string, listId: string): Promise<{ token: string | null; full: boolean } | null> {
  const r = await db.query<{ token: string | null; full: boolean }>(
    `SELECT s.token, (${memberCountSql('l.id')}) >= ${SHARE_MEMBER_LIMIT} AS full
       FROM public.set_lists l
       LEFT JOIN public.set_list_shares s ON s.set_list_id = l.id AND s.revoked_at IS NULL
      WHERE l.id = $1::uuid AND l.user_id = $2::uuid`,
    [listId, ownerId],
  );
  return r.rows[0] ? { token: r.rows[0].token, full: r.rows[0].full === true } : null;
}

/** The seats are the set's, over every link it ever had: a new link can be full from the start. */
async function isFull(c: Client, listId: string): Promise<boolean> {
  const seats = await c.query<{ n: number }>(memberCountSql('$1::uuid'), [listId]);
  return Number(seats.rows[0]?.n ?? 0) >= SHARE_MEMBER_LIMIT;
}

/** Turn sharing on: the live token if there is one, else a new one. Null: not the caller's list. */
export async function createShare(ownerId: string, listId: string): Promise<{ token: string; full: boolean } | null> {
  return db.tx(async (c: Client) => {
    // The row lock serialises two taps (or two tabs), so both get the same link.
    const own = await c.query(`SELECT 1 FROM public.set_lists WHERE id = $1::uuid AND user_id = $2::uuid FOR UPDATE`, [listId, ownerId]);
    if (own.rows.length === 0) return null;
    const full = await isFull(c, listId);
    const live = await c.query<{ token: string }>(LIVE_TOKEN_SQL, [listId]);
    if (live.rows[0]) return { token: live.rows[0].token, full };
    const token = randomBytes(24).toString('base64url');
    await c.query(`INSERT INTO public.set_list_shares (set_list_id, token) VALUES ($1::uuid, $2)`, [listId, token]);
    return { token, full };
  });
}

/** Turn sharing off (whether or not a link was live). Null: not the caller's list. */
export async function revokeShare(ownerId: string, listId: string): Promise<{ full: boolean } | null> {
  return db.tx(async (c: Client) => {
    const own = await c.query(`SELECT 1 FROM public.set_lists WHERE id = $1::uuid AND user_id = $2::uuid FOR UPDATE`, [listId, ownerId]);
    if (own.rows.length === 0) return null;
    await c.query(`UPDATE public.set_list_shares SET revoked_at = now() WHERE set_list_id = $1::uuid AND revoked_at IS NULL`, [listId]);
    return { full: await isFull(c, listId) };
  });
}

// ─── public ──────────────────────────────────────────────────────────────────

/** How many people hold a seat in a set, over every link it ever had. The join route and the page
 * both ask this, so "full" on the page is the route's own limit. `listId` is SQL, never input. */
export const memberCountSql = (listId: string): string =>
  `SELECT count(DISTINCT m.user_id)::int AS n
     FROM public.set_list_share_members m
     JOIN public.set_list_shares s ON s.id = m.share_id
    WHERE s.set_list_id = ${listId}`;

/** The set behind a live token, with its owner. NEVER hand this result to a response. */
async function resolveToken(token: unknown, askFull = false) {
  if (!isShareToken(token)) return null;
  const r = await db.query<{ list_id: string; owner_id: string; full: boolean }>(
    `SELECT l.id::text AS list_id, l.user_id::text AS owner_id,
            ${askFull ? `(${memberCountSql('l.id')}) >= ${SHARE_MEMBER_LIMIT}` : 'false'} AS full
       FROM public.set_list_shares s
       JOIN public.set_lists l ON l.id = s.set_list_id
       JOIN public.users u ON u.id = l.user_id AND u.deleted_at IS NULL
      WHERE s.token = $1 AND s.revoked_at IS NULL`,
    [token],
  );
  const hit = r.rows[0];
  if (!hit) return null;
  const list = await getSetList(hit.owner_id, hit.list_id);
  return list ? { ownerId: hit.owner_id, list, full: hit.full } : null;
}

/** Is every song a demo set's, by the rule that makes its audio free? The links are read and stay here. */
async function allDemoSongs(listId: string, items: readonly { item_id: string; title: string }[]): Promise<boolean> {
  if (items.length === 0 || !items.every((it) => isDemoSetSongTitle(it.title))) return false;
  const r = await db.query<{ item_id: string; url: string }>(
    `SELECT item_id::text AS item_id, youtube_url AS url FROM public.set_list_songs WHERE set_list_id = $1::uuid AND source = 'link'`,
    [listId],
  );
  const urls = new Map(r.rows.map((x) => [x.item_id, x.url]));
  return items.every((it) => isDemoSetItem({ url: urls.get(it.item_id) ?? null, title: it.title }));
}

/** The page opens without this answer: it then says that songs cost, as for any other set. */
const notKnown = (err: unknown): false => {
  Sentry.captureException(err, { tags: { component: 'set-share.demo' } });
  return false;
};

/** What /s/<token> shows, or null (-> 404) for an unknown, revoked or malformed token. */
export async function getSharedSet(token: unknown): Promise<SharedSet | null> {
  const s = await resolveToken(token, true);
  if (!s) return null;
  return {
    name: s.list.name,
    full: s.full,
    ...((await allDemoSongs(s.list.id, s.list.items).catch(notKnown)) ? { demo: true as const } : {}),
    songs: s.list.items.map((it) => ({ item_id: it.item_id, title: it.title, available: it.state === 'ready' && !!it.job_id })),
  };
}

export type SharedSegment = { start_sec: number; end_sec: number; label: string; confidence: number };
export type SharedChords =
  | { available: false }
  | { available: true; segments: SharedSegment[]; musical_key: string | null; beat_grid: BeatGrid | null; sections: LoopRegion[] };

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Only the four chord fields, only when they are what they should be. Null: not a chord file. */
function cleanSegments(payload: unknown): SharedSegment[] | null {
  const p = payload as { status?: unknown; segments?: unknown } | null;
  if (!p || typeof p !== 'object' || p.status === 'unavailable' || !Array.isArray(p.segments)) return null;
  const out: SharedSegment[] = [];
  for (const s of p.segments as Array<Record<string, unknown> | null>) {
    if (!s || !isNumber(s.start_sec) || !isNumber(s.end_sec) || typeof s.label !== 'string') continue;
    if (s.label === '' || s.label.length > 40) continue;
    out.push({ start_sec: s.start_sec, end_sec: s.end_sec, label: s.label, confidence: isNumber(s.confidence) ? s.confidence : 1 });
  }
  return out;
}

/** One song's chords through a live token. Null (-> 404): bad token, or not an item of that set. */
export async function getSharedChords(token: unknown, itemId: string): Promise<SharedChords | null> {
  const s = await resolveToken(token);
  const item = s?.list.items.find((it) => it.item_id === itemId.toLowerCase());
  if (!s || !item) return null;
  if (item.state !== 'ready' || !item.job_id) return { available: false };
  const job = await db.query<{ musical_key: string | null }>(
    `SELECT musical_key FROM jobs WHERE id = $1::uuid AND status = 'done' AND (user_id = $2::uuid OR is_demo = true)`,
    [item.job_id, s.ownerId],
  );
  return job.rows[0] ? readChart(item.job_id, job.rows[0].musical_key) : { available: false };
}

/** The loop columns a chart is built from. */
export type ChartLoop = { section_label: string | null; start_sec: string; end_sec: string; bar_count: number; bpm: string | null; section_confidence: number | null };

/** A chord file and its loop rows (in start order) as a chart. `parts`: the detected song parts, or null. */
export function chartFrom(payload: unknown, loops: ChartLoop[], musicalKey: string | null, parts: SongPart[] | null): SharedChords {
  const segments = cleanSegments(payload);
  if (!segments || segments.length === 0) return { available: false };
  // The same bars, section starts and part names the player uses, so a bandmate reads the owner's chart.
  return {
    available: true,
    segments,
    musical_key: musicalKey ?? null,
    beat_grid: beatGridFromLoops(loops),
    sections: songPartRegions(parts, undefined, loops[0]?.bpm) ?? deriveSections(loops, { durationSec: segments[segments.length - 1].end_sec }),
  };
}

/**
 * The chart of a job the caller has ALREADY been cleared to read chords from: this function
 * checks nothing. Used by the public route above and by getItemChords (set-share-join-server.ts).
 */
export async function readChart(jobId: string, musicalKey: string | null): Promise<SharedChords> {
  const payload = await readPlayChords(jobId);
  if (!payload) return { available: false };
  const loops = await db.query<ChartLoop>(
    `SELECT section_label, start_sec, end_sec, bar_count, bpm, section_confidence FROM loops WHERE job_id = $1::uuid ORDER BY start_sec, stem`,
    [jobId],
  );
  // Only the part list is taken from the event: `detail` also carries costs and never leaves here.
  const events = await db.query<{ stage: string; phase: string; detail: unknown }>(
    `SELECT stage, phase, detail FROM job_events
      WHERE job_id = $1::uuid AND stage = 'extracting' AND phase = 'completed' ORDER BY created_at`,
    [jobId],
  );
  return chartFrom(payload, loops.rows, musicalKey, songPartsFromEvents(events.rows));
}
