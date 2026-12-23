// SERVER ONLY. The chords a bandmate keeps after the owner's audio expires. Before the retention
// sweep deletes a song, the worker writes set-chords/<item_id>.json for each copy of it in someone
// else's set. This file reads those snapshots, and deletes one when its item goes.
//
// NOT AFTER A DELETE. A snapshot is served only while the owner's account and their library entry
// for the song are there, asked in the database on every read: Remove or an account deletion ends
// it at once. The callers have already found the item in the CALLER's own list.
//
// A snapshot is untrusted input. It holds the owner's id, the job id and the link: only
// chartFrom's fields ever leave this module. Any fault is "no chart", never an error.
//
// A refused snapshot is not deleted here: between the worker's write and its library entry a good
// one is refused too. The worker's clean-up pass removes the dead ones.
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { db } from '@/lib/db';
import { PLAY_CHORDS_MAX_BYTES, r2 } from '@/lib/r2';
import { isUuid, type SetListDetail } from '@/lib/set-lists';
import { chartFrom, type ChartLoop, type SharedChords } from '@/lib/set-share-server';

type Chart = Extract<SharedChords, { available: true }>;
type Snapshot = { item_id: string; owner_id: string; kind: 'youtube' | 'upload'; url: string | null; made: string; chart: Chart };

/** Mirrors the worker, which writes exactly this key (item_id in lower case). */
export const keptChordsKey = (itemId: string): string => `set-chords/${itemId}.json`;

/** The chord file it holds, plus its loop rows. */
const MAX_BYTES = PLAY_CHORDS_MAX_BYTES + 500_000;
const MAX_LOOPS = 2_000;
/** Storage requests at once, and how long a page may wait for all of them. */
const AT_ONCE = 16;
const READ_ONE_MS = 8_000;
const READ_LIST_MS = 2_500;
const DELETE_MS = 2_500;

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const isNumeric = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v));

/** ISO with an offset, and a real date: Postgres must be able to read it, to the microsecond. */
function isTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || !/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/.test(v)) return false;
  const d = new Date(`${v.slice(0, 19)}Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 19) === v.slice(0, 19);
}

function isLoop(v: unknown): v is ChartLoop {
  const l = v as Record<keyof ChartLoop, unknown> | null;
  return (
    !!l && typeof l === 'object' &&
    (l.section_label === null || typeof l.section_label === 'string') &&
    isNumeric(l.start_sec) && isNumeric(l.end_sec) && (l.bpm === null || isNumeric(l.bpm)) &&
    Number.isInteger(l.bar_count) && (l.section_confidence === null || Number.isFinite(l.section_confidence))
  );
}

/** The snapshot of this item, or null for anything that is not one. */
export function parseSnapshot(text: string, itemId: string): Snapshot | null {
  let s: Record<string, unknown> | null;
  try {
    s = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object' || s.v !== 1 || s.item_id !== itemId || !isUuid(s.owner_id) || !isTimestamp(s.job_created_at)) return null;
  if (s.input_kind !== 'youtube' && s.input_kind !== 'upload') return null;
  if (s.input_kind === 'youtube' && !isText(s.youtube_url, 2_048)) return null;
  if (s.musical_key !== null && !isText(s.musical_key, 40)) return null;
  if (!Array.isArray(s.loops) || s.loops.length > MAX_LOOPS || !s.loops.every(isLoop)) return null;
  // No detected parts in a snapshot: its sections come from the loop rows.
  const chart = chartFrom(s.chords, s.loops, s.musical_key as string | null, null);
  if (!chart.available) return null;
  const url = s.input_kind === 'youtube' ? (s.youtube_url as string) : null;
  return { item_id: itemId, owner_id: s.owner_id, kind: s.input_kind, url, made: s.job_created_at, chart };
}

/** Which of these the owner has not taken back. `made` goes to Postgres as text: a JS Date would lose the microseconds. */
async function notTakenBack(snaps: Snapshot[]): Promise<Set<string>> {
  const r = await db.query<{ item_id: string }>(
    `SELECT k.item_id::text AS item_id
       FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::timestamptz[]) AS k(item_id, owner_id, kind, url, made)
       JOIN public.users u ON u.id = k.owner_id AND u.deleted_at IS NULL
      WHERE EXISTS (
        SELECT 1 FROM public.library_entries e
         WHERE e.user_id = k.owner_id
           AND ((k.kind = 'youtube' AND e.youtube_url = k.url)
                OR (k.kind = 'upload' AND e.input_kind = 'upload' AND e.first_created_at = k.made)))`,
    [snaps.map((s) => s.item_id), snaps.map((s) => s.owner_id), snaps.map((s) => s.kind), snaps.map((s) => s.url), snaps.map((s) => s.made)],
  );
  return new Set(r.rows.map((x) => x.item_id));
}

const logFault = (what: string, e: unknown): void => {
  console.error(`kept chords: ${what} failed:`, e instanceof Error ? e.name : 'unknown'); // no ids, no message
};

/** `run` for every id, AT_ONCE at a time, for at most `ms`; what is not done by then is left. Never throws. */
async function forEachWithin(ids: string[], ms: number, what: string, run: (id: string, signal: AbortSignal) => Promise<void>): Promise<void> {
  if (ids.length === 0) return;
  const queue = [...ids];
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((done) => {
    timer = setTimeout(() => {
      stop.abort();
      done();
    }, ms);
  });
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined && !stop.signal.aborted; id = queue.shift()) {
      try {
        await run(id, stop.signal);
      } catch (e) {
        logFault(what, e);
      }
    }
  };
  await Promise.race([Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, worker)), late]);
  clearTimeout(timer);
}

async function keptCharts(itemIds: string[], ms: number): Promise<Map<string, Chart>> {
  const found: Snapshot[] = [];
  await forEachWithin(itemIds, ms, 'read', async (id, abortSignal) => {
    try {
      const res = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: keptChordsKey(id) }), { abortSignal });
      if (!res.Body || (res.ContentLength ?? 0) > MAX_BYTES) return;
      const snap = parseSnapshot(await res.Body.transformToString(), id);
      if (snap) found.push(snap);
    } catch (e) {
      const x = e as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
      if (x?.name !== 'NoSuchKey' && x?.$metadata?.httpStatusCode !== 404) throw e;
    }
  });
  if (found.length === 0) return new Map();
  try {
    const ok = await notTakenBack(found);
    return new Map(found.filter((s) => ok.has(s.item_id)).map((s) => [s.item_id, s.chart]));
  } catch (e) {
    logFault('owner check', e);
    return new Map();
  }
}

/** The kept chart of an item ALREADY found in the caller's own list. */
export async function readKeptChords(itemId: string): Promise<SharedChords> {
  return (await keptCharts([itemId], READ_ONE_MS)).get(itemId) ?? { available: false };
}

/**
 * The caller's own list with `chart` on each song that has a kept chart. Nothing in the database
 * tells an expired copied song from the caller's own expired one, so each is looked up. A kept chart
 * also makes the set a bandmate's copy: its member row is gone if the owner deleted the shared set.
 */
export async function withKeptCharts(list: SetListDetail): Promise<SetListDetail> {
  const ask = list.items.filter((it) => !it.job_id && !it.chart && it.source !== 'demo').map((it) => it.item_id);
  const kept = await keptCharts(ask, READ_LIST_MS);
  if (kept.size === 0) return list;
  return { ...list, from_share: true, items: list.items.map((it) => (kept.has(it.item_id) ? { ...it, chart: true } : it)) };
}

/** After the items are gone from the database. Best effort: the worker's clean-up pass is the backstop. */
export async function forgetKeptChords(itemIds: string[]): Promise<void> {
  await forEachWithin(itemIds, DELETE_MS, 'delete', async (id, abortSignal) => {
    await r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: keptChordsKey(id) }), { abortSignal });
  });
}
