// PUT    /api/jobs/:id/part-fixes {start_ms, name, changed_at?, model_label?, model_confidence?}  name one part.
// DELETE /api/jobs/:id/part-fixes {start_ms, changed_at?}                                         back to the default.
//
// The names a song's owner gives its parts (migration 053). They are read with the job
// (GET /api/jobs/:id, `part_fixes`), so there is no GET here.
//
// SECURITY: same-origin guard FIRST, then getUser(). The owner is always the session's user,
// never the request's. Who may name parts is lib/job-access.ts `name_parts`: the owner of an
// ordinary song. A demo song, an anonymous job, someone else's job, an expired job and a job that
// does not exist all get the same 404.
//
// NEWEST CHANGE WINS: `changed_at` is when the owner made the change (epoch ms; a future time counts
// as now, none at all means now, 0 means unknown = older than any saved name). A change older than
// the saved row by more than CLOCK_SLACK_MS is not applied; the answer is then 200 {kept: <the saved
// row>}, which the player shows instead. KNOWN: a removed name leaves nothing to compare with, so
// a change made before the removal, on a device that was offline, brings a name back.
//
// LIMIT: MAX_PART_FIXES names per song, counted inside the transaction under an advisory lock on
// the song, so parallel requests cannot all pass the count. Renaming a part that already has a
// row never counts against it.
//
// Errors: 400 INVALID_BODY · 401 AUTH_REQUIRED · 403 BAD_ORIGIN · 404 NOT_FOUND ·
//         409 PART_FIX_LIMIT · 429 RATE_LIMITED · 503 NOT_READY (053 not applied) ·
//         500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { db } from '@/lib/db';
import { getUser } from '@/lib/auth/supabase';
import { decideJobAccess } from '@/lib/job-access';
import { JOB_RETAINED_UNTIL_SQL } from '@/lib/retention';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { PART_FIX_WINDOW_MS, admitPartFixWrite } from '@/lib/part-fixes-rate-limit';
import { CLOCK_SLACK_MS, MAX_MODEL_LABEL_LEN, MAX_PART_FIXES, MAX_PART_NAME_LEN, isPartStartMs, sanitizePartName } from '@/lib/play/part-names';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ id: string }> };
type Client = { query: typeof db.query };

const fail = (status: number, error_code: string, message: string, headers: Record<string, string> = {}) =>
  NextResponse.json({ error_code, message }, { status, headers: { ...NO_STORE, ...headers } });
const notFound = () => fail(404, 'NOT_FOUND', 'Song not found.');

/** The guard, the session, the song id, the rate limit and the body, in that order. */
async function preamble(req: NextRequest, params: Awaited<Ctx['params']>) {
  const refusal = crossOriginRefusal(req);
  if (refusal) return { res: fail(403, BAD_ORIGIN, refusal) } as const;
  const user = await getUser();
  if (!user) return { res: fail(401, 'AUTH_REQUIRED', 'Sign in to save part names.') } as const;
  if (!UUID_RE.test(params.id)) return { res: notFound() } as const;
  if (!admitPartFixWrite(user.user_id)) {
    const retry = { 'Retry-After': String(PART_FIX_WINDOW_MS / 1000) };
    return { res: fail(429, 'RATE_LIMITED', 'Too many changes. Wait a minute and try again.', retry) } as const;
  }
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { res: fail(400, 'INVALID_BODY', 'Body must be JSON.') } as const;
  }
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (!isPartStartMs(body.start_ms)) return { res: fail(400, 'INVALID_BODY', 'Say which part to name.') } as const;
  const at = body.changed_at ?? Date.now();
  if (typeof at !== 'number' || !(at >= 0)) return { res: fail(400, 'INVALID_BODY', 'The time of the change is not valid.') } as const;
  return { userId: user.user_id, jobId: params.id, startMs: body.start_ms, changedAt: Math.min(at, Date.now()), body } as const;
}

/** The name as it is stored, or null: a string of 1..MAX_PART_NAME_LEN characters, no control characters. */
function parseName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name) || Array.from(name).length > MAX_PART_NAME_LEN) return null;
  return sanitizePartName(name) || null;
}

const isLabel = (v: unknown): v is string =>
  // eslint-disable-next-line no-control-regex
  typeof v === 'string' && v.length > 0 && v.length <= MAX_MODEL_LABEL_LEN && !/[\u0000-\u001f\u007f]/.test(v);
const isConfidence = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1;

/** Whether the caller may name this song's parts (the central rule; expired = gone, and so is a deleted account's song). */
async function mayName(c: Client, jobId: string, userId: string): Promise<boolean> {
  const res = await c.query<{ user_id: string | null; is_demo: boolean }>(
    `SELECT user_id, is_demo FROM jobs WHERE id = $1 AND ${JOB_RETAINED_UNTIL_SQL} > now()
        AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = jobs.user_id AND u.deleted_at IS NOT NULL)`,
    [jobId],
  );
  const row = res.rows[0];
  return !!row && decideJobAccess('name_parts', { ownerId: row.user_id, isDemo: row.is_demo }, userId);
}

/** SQL: the saved row is not newer than the change made at epoch-ms parameter `$n`. */
const notNewer = (n: number): string =>
  `$${n}::float8 > 0 AND song_part_fixes.updated_at <= to_timestamp(($${n}::float8 + ${CLOCK_SLACK_MS}) / 1000)`;

/** The saved row a refused change lost to, if it is still there. */
async function savedRow(c: Client, p: { jobId: string; userId: string; startMs: number }) {
  const res = await c.query(
    `SELECT start_ms, name, updated_at FROM public.song_part_fixes WHERE job_id = $1 AND user_id = $2 AND start_ms = $3`,
    [p.jobId, p.userId, p.startMs],
  );
  return res.rows[0] as Record<string, unknown> | undefined;
}

function onError(method: string, err: unknown): NextResponse {
  const code = (err as { code?: string } | null)?.code;
  // The song or the account was deleted between the check and the write.
  if (code === '23503') return notFound();
  // Migration 053 is not applied yet: the player keeps the name on the device.
  if (code === '42P01') return fail(503, 'NOT_READY', 'Part names cannot be saved to your account yet.');
  Sentry.captureException(err);
  console.error(`${method} /api/jobs/:id/part-fixes error:`, err instanceof Error ? err.message : 'unknown');
  return fail(500, 'INTERNAL_ERROR', 'We could not save that name. Please try again.');
}

export async function PUT(req: NextRequest, props: Ctx) {
  try {
    const p = await preamble(req, await props.params);
    if ('res' in p) return p.res;
    const name = parseName(p.body.name);
    if (!name) return fail(400, 'INVALID_BODY', `A part name is 1 to ${MAX_PART_NAME_LEN} characters.`);
    const label = p.body.model_label ?? null;
    const confidence = p.body.model_confidence ?? null;
    if ((label !== null && !isLabel(label)) || (confidence !== null && !isConfidence(confidence))) {
      return fail(400, 'INVALID_BODY', 'The detected name is not valid.');
    }
    return await db.tx(async (c: Client) => {
      if (!(await mayName(c, p.jobId, p.userId))) return notFound();
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('song_part_fixes:' || $1::text, 0))`, [p.jobId]);
      const others = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.song_part_fixes WHERE job_id = $1 AND user_id = $2 AND start_ms <> $3`,
        [p.jobId, p.userId, p.startMs],
      );
      if (Number(others.rows[0]?.n ?? 0) >= MAX_PART_FIXES) {
        return fail(409, 'PART_FIX_LIMIT', `A song holds up to ${MAX_PART_FIXES} part names.`);
      }
      const saved = await c.query(
        `INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name, model_label, model_confidence, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::float8 / 1000))
         ON CONFLICT (job_id, user_id, start_ms) DO UPDATE SET
           name = EXCLUDED.name,
           model_label = EXCLUDED.model_label,
           model_confidence = EXCLUDED.model_confidence,
           updated_at = EXCLUDED.updated_at
         WHERE ${notNewer(7)}
         RETURNING start_ms, name, updated_at`,
        [p.jobId, p.userId, p.startMs, name, label, confidence, p.changedAt],
      );
      // No row back = the saved one is newer (and locked by this statement, so it is still there).
      return NextResponse.json(saved.rows[0] ?? { kept: await savedRow(c, p) }, { headers: NO_STORE });
    });
  } catch (err) {
    return onError('PUT', err);
  }
}

export async function DELETE(req: NextRequest, props: Ctx) {
  try {
    const p = await preamble(req, await props.params);
    if ('res' in p) return p.res;
    if (!(await mayName(db, p.jobId, p.userId))) return notFound();
    const res = await db.query(
      `DELETE FROM public.song_part_fixes WHERE job_id = $1 AND user_id = $2 AND start_ms = $3 AND ${notNewer(4)}`,
      [p.jobId, p.userId, p.startMs, p.changedAt],
    );
    if (res.rowCount) return NextResponse.json({ removed: true }, { headers: NO_STORE });
    const kept = await savedRow(db, p);
    return NextResponse.json({ removed: false, ...(kept ? { kept } : {}) }, { headers: NO_STORE });
  } catch (err) {
    return onError('DELETE', err);
  }
}
