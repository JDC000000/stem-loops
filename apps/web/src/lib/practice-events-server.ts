// Server side of the practice events: one INSERT per accepted batch into public.practice_events
// (migration 046), through the app's shared pool (lib/db.ts, role stemloops_app, the same
// server-side path every route uses). The browser never reaches the table: RLS is on and
// anon / authenticated hold nothing on it.
//
// TABLE NOT THERE YET (Jon applies migration 046 to prod himself, and the web may deploy
// first): Postgres answers 42P01 (undefined_table). That is "not stored", silently: the
// route still answers 204, nothing reaches Sentry, nothing is shown to anyone.
import { createHash } from 'crypto';
import { db } from '@/lib/db';
import type { PracticeEvent } from '@/lib/practice-allowlist';
import { ipHashKey } from '@/lib/secret-env';

export const UNDEFINED_TABLE = '42P01';

/** Monday 1970-01-05T00:00Z: weeks for the anonymous hash start on a Monday, UTC. */
const MONDAY_EPOCH_MS = 4 * 86_400_000;
const WEEK_MS = 7 * 86_400_000;

/** The week number (Monday-start, UTC) the anonymous hash is scoped to. */
export function practiceWeek(nowMs: number): number {
  return Math.floor((nowMs - MONDAY_EPOCH_MS) / WEEK_MS);
}

/**
 * A signed-out visitor's key for ONE week: keyed SHA-256 of (week, IP), 32 hex characters.
 * It changes every Monday, so it counts weekly practising visitors without following anyone
 * across weeks, and it is not jobs.client_ip_hash (a different input), so it cannot be joined
 * to a job, a song or an account.
 */
export function practiceAnonHash(ip: string, nowMs: number = Date.now()): string {
  return createHash('sha256')
    .update(`${ipHashKey()}|practice-events|${practiceWeek(nowMs)}|${ip}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Store one batch. Exactly one of `userId` (from the server session) and `anonHash` is set.
 * Returns 'stored', or 'no-table' while migration 046 is not applied. Any other DB error throws.
 */
export async function insertPracticeEvents(
  userId: string | null,
  anonHash: string | null,
  events: readonly PracticeEvent[],
): Promise<'stored' | 'no-table'> {
  try {
    await db.query(
      `INSERT INTO public.practice_events (user_id, anon_hash, name, prop)
       SELECT $1::uuid, $2::text, e.name, e.prop
         FROM unnest($3::text[], $4::text[]) AS e(name, prop)`,
      [userId, anonHash, events.map((e) => e.name), events.map((e) => e.prop)],
    );
    return 'stored';
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === UNDEFINED_TABLE) return 'no-table';
    throw err;
  }
}
