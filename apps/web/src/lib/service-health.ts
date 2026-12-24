import { db } from '@/lib/db';

// "Are songs being processed?", for GET /api/health, which an outside checker polls once a minute. The worker's
// own alerts are sent by the worker, so they cannot report that it is gone. Two questions, both must be yes:
//
//  1. Does the song server answer? WORKER_HEALTH_URL is its /health. Unset (staging has no song server) = no.
//     A busy worker can answer late (fly.toml: loop cutting starves its HTTP server), so NO ANSWER IN TIME counts
//     as up while a song in progress has written its heartbeat. A refused connection or an error status never does.
//  2. Is the queue moving? A song's wait starts when it last became claimable: `updated_at` is set when it is
//     queued and when it is put back, and a blocked link put back for later waits until `auto_retry_until`
//     (consumer.py CLAIM_SQL). Two limits, so that a full queue is not an alarm and a stopped one is a quick one:
//       * no song in progress: 10 minutes. The worker looks for a song every 2 s, so with nothing in progress a song
//         waits only through a restart: at most 5 min to drain (kill_timeout 300) plus the start.
//       * songs in progress: 60 minutes. Admission stops at 20 songs in flight (admission.ts). At about 3 min a song
//         (133 s measured on 2026-12-19, up to 3 min under load) the last of 20 starts after about 30 min with the
//         usual 2 slots and 57 min with 1. It is below the 90 min at which the song page itself says "stalled".
//         Raise it if ADMISSION_MAX_IN_FLIGHT is raised without more slots.
//     The spend brake (spend_gate.py) stops the queue on purpose; songs then wait, and this says so too.
export const QUEUE_IDLE_LIMIT_S = 10 * 60;
export const QUEUE_BUSY_LIMIT_S = 60 * 60;
/** "In progress" = a heartbeat within the reaper's own window (reaper.py STALE_SECONDS). */
export const HEARTBEAT_FRESH_S = 300;
export const PROBE_TIMEOUT_MS = 4_000;
export const CACHE_MS = 20_000;
/** A read that has not come back is waited on again, not repeated, for this long (the pool has 3 connections). */
export const READ_REUSE_MS = 60_000;

const RUNNING = ['downloading', 'separating', 'extracting', 'uploading'];

// One statement; both halves use jobs_status_idx, and the event lookup job_events_job_id_idx.
export const QUEUE_SQL = `
  SELECT (SELECT EXTRACT(EPOCH FROM now() - MIN(GREATEST(j.updated_at, COALESCE(
                   (SELECT MAX((w.detail->>'auto_retry_until')::timestamptz) FROM job_events w WHERE w.job_id = j.id),
                   j.updated_at))))::float8
            FROM jobs j WHERE j.status = 'queued') AS waited_s,
         EXISTS (SELECT 1 FROM jobs r WHERE r.status = ANY($1::text[])
                    AND r.updated_at > now() - $2::int * interval '1 second') AS running`;

type Queue = { waited_s: number | null; running: boolean };
type Worker = 'up' | 'slow' | 'down';

async function probeWorker(): Promise<Worker> {
  const url = process.env.WORKER_HEALTH_URL?.trim();
  if (!url) return 'down';
  try {
    const res = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return res.ok && (await res.json())?.status === 'ok' ? 'up' : 'down';
  } catch (e) {
    return (e as Error)?.name === 'TimeoutError' ? 'slow' : 'down';
  }
}

let read: { at: number; rows: Promise<Queue> } | null = null;

async function readQueue(): Promise<Queue> {
  if (!read || Date.now() - read.at >= READ_REUSE_MS) {
    const mine = {
      at: Date.now(),
      rows: db.query<Queue>(QUEUE_SQL, [RUNNING, HEARTBEAT_FRESH_S]).then((r) => r.rows[0]),
    };
    const done = () => {
      if (read === mine) read = null;
    };
    mine.rows.then(done, done);
    read = mine;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no answer in time')), PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read.rows, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** null = healthy, else which check failed (for our own log only). */
export function verdict(worker: Worker, q: Queue | null): string | null {
  if (!q) return 'database';
  if (worker === 'down' || (worker === 'slow' && !q.running)) return 'song server';
  const limit = q.running ? QUEUE_BUSY_LIMIT_S : QUEUE_IDLE_LIMIT_S;
  return q.waited_s !== null && !(Number(q.waited_s) <= limit) ? 'queue' : null;
}

let cached: { at: number; ok: Promise<boolean> } | null = null;

/** The answer, computed at most once per CACHE_MS and shared by callers that arrive together. Never throws. */
export function servicesOk(): Promise<boolean> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.ok;
  const ok = (async () => {
    const [worker, queue] = await Promise.all([probeWorker(), readQueue().catch(() => null)]);
    const why = verdict(worker, queue);
    if (why) console.error(`[health] not ok: ${why}`);
    return why === null;
  })();
  cached = { at: Date.now(), ok };
  return ok;
}
