// When a song's loops can still be asked for, and what to say when they cannot.
//
// JON, 2026-11-14: loops can be requested only while the song is retained. After
// that the control is DISABLED with a plain explanation.
// JON, 2026-11-15: retention is per plan — Free 24 hours; Pro and Studio while
// subscribed plus 30 days (lib/retention.ts). So the window is per plan too.
//
// Why the window IS the retention window: the on-demand cut (migration 033,
// worker/loop_cutter.py) slices the retained stem WAVs, and those are deleted
// with everything else when the job's retention ends. There is nothing to cut
// from after that. The job routes return that end AS `expires_at`
// (JOB_RETAINED_UNTIL_SQL), so `expiresAtMs` below is already per plan; the
// `createdAtMs + LOOPS_WINDOW_MS` fallback is Free's 24 hours, read from
// RETENTION_MS rather than restated.
//
// The SERVER already refuses: POST /api/jobs/:id/loops selects with
// `${JOB_RETAINED_UNTIL_SQL} > now()` and answers 404 past it. This module is the
// UI half — it decides when to show the button disabled instead of letting a
// press fail.
//
// Erasable-syntax only, and no `@/` imports, so node's type stripping can run
// its tests directly (test/loops-page.test.mjs).
import { RETENTION_MS } from '../retention.ts';

/** How long after a FREE song is split its loops can be cut. Same as Free retention, by design. */
export const LOOPS_WINDOW_MS = RETENTION_MS;

/** Why the Cut control is off. `null` means it is on. */
export type LoopsClosedReason = 'expired' | 'not_found' | 'no_stems';

/**
 * The plain explanations shown beside a disabled Cut control. One sentence of
 * what happened, one of what to do. Brand tone: "on our end".
 */
export const LOOPS_CLOSED_COPY: Readonly<Record<LoopsClosedReason, string>> = {
  expired:
    'Loops can only be cut while a song is kept: within 24 hours of splitting it on Free, or while it is in your Pro or Studio library. ' +
    'This song is past that, so its audio has been deleted on our end. To get its loops, start the song again. It counts as a new song.',
  not_found:
    // #357: since Phase B B1 only the audio and its files go at 24 h. No library promise here:
    // a 404 can also be an unfinished, demo, someone else's or mistyped song (PR #358 review).
    'We could not find that song. On Free, a song’s audio is deleted 24 hours after it is split, so it may be older than that, or the link may be wrong. ' +
    'To get its loops, start the song again. It counts as a new song.',
  no_stems:
    'This song’s stems were not kept, so its loops cannot be cut. To get its loops, start the song again. It counts as a new song.',
};

/**
 * 29C loops redesign (inventory CP-3, PA-5): the one short sentence shown under "Add this song
 * again" (round 2: the label says what it does). The long copy above stays for the places that still explain the whole rule.
 */
export const LOOPS_CLOSED_SHORT: Readonly<Record<LoopsClosedReason, string>> = {
  expired: 'This song’s audio has been deleted. Adding it again counts as a new song.',
  not_found: 'The link may be mistyped, or the song was deleted. Your songs are in the list.',
  no_stems: 'This song’s parts weren’t kept, so loops can’t be made from it. Adding it again counts as a new song.',
};

/**
 * Is the loops window still open for a job?
 *
 * Prefers the job's own `expires_at` (the server's clock decided it) and falls
 * back to `createdAtMs + LOOPS_WINDOW_MS` (this browser's history entry, which
 * is all the picker has before the job is fetched). With neither, it is open:
 * the server is the authority and will say 404 if it is not.
 */
export function loopsWindowOpen(
  job: { readonly expiresAtMs?: number | null; readonly createdAtMs?: number | null },
  nowMs: number = Date.now(),
): boolean {
  const end = loopsWindowEnd(job);
  return end === null || nowMs < end;
}

/** The moment (ms) a job's loops window closes, by the same rule as loopsWindowOpen; null when unknown. */
export function loopsWindowEnd(job: {
  readonly expiresAtMs?: number | null;
  readonly createdAtMs?: number | null;
}): number | null {
  return typeof job.expiresAtMs === 'number' && Number.isFinite(job.expiresAtMs)
    ? job.expiresAtMs
    : typeof job.createdAtMs === 'number' && Number.isFinite(job.createdAtMs)
      ? job.createdAtMs + LOOPS_WINDOW_MS
      : null;
}

/** `expires_at` as ms, or null when absent or unparseable. */
export function expiresAtMsOf(expiresAt: string | null | undefined): number | null {
  if (expiresAt == null) return null;
  const t = new Date(expiresAt).getTime();
  return Number.isNaN(t) ? null : t;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * A job id out of whatever was pasted: a bare id, a /jobs/<id> link, or a
 * /loops?job=<id> link. Lowercased, because Postgres renders uuids lowercase
 * and the stems route builds an R2 prefix from the id (see its comment).
 */
export function jobIdFrom(input: string | null | undefined): string | null {
  const m = (input ?? '').trim().match(UUID_RE);
  return m ? m[0].toLowerCase() : null;
}

/** Past this far ahead, no expiry is shown: a demo song (2099) or a long paid library. */
export const EXPIRY_SHOWN_WITHIN_MS = 120 * 24 * 60 * 60 * 1000;

/**
 * 29C loops redesign, round 2 (review M8 / M3): the song's OWN deadline, in place of the general
 * three-plan rule. `endMs` is loopsWindowEnd() (the server's retained-until when known). Under a
 * day: "Expires in 9 h" (or "in 40 min"); later: "Expires Dec 30" in the visitor's zone. Null when
 * unknown, already past (the row says "Expired") or more than EXPIRY_SHOWN_WITHIN_MS away.
 */
export function expiryLabel(endMs: number | null | undefined, nowMs: number = Date.now()): string | null {
  if (typeof endMs !== 'number' || !Number.isFinite(endMs)) return null;
  const left = endMs - nowMs;
  if (left <= 0 || left > EXPIRY_SHOWN_WITHIN_MS) return null;
  const HOUR = 60 * 60 * 1000;
  if (left < HOUR) return `Expires in ${Math.max(1, Math.floor(left / 60000))} min`;
  if (left < 24 * HOUR) return `Expires in ${Math.floor(left / HOUR)} h`;
  return `Expires ${new Date(endMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

/** Round 3 (29C lane, R2 minor 2 / m7): a LIST ROW shows its expiry only this close to it. The
 *  song head always shows it (expiryLabel). */
export const ROW_EXPIRY_WITHIN_MS = 72 * 60 * 60 * 1000;

/** The list row's expiry: expiryLabel() when the song ends within ROW_EXPIRY_WITHIN_MS, else null. */
export function rowExpiryLabel(endMs: number | null | undefined, nowMs: number = Date.now()): string | null {
  if (typeof endMs !== 'number' || !Number.isFinite(endMs) || endMs - nowMs > ROW_EXPIRY_WITHIN_MS) return null;
  return expiryLabel(endMs, nowMs);
}

/**
 * Round 3 (R2 minor 10 / m4): the worker's failure line says "video"; this page says "song". A first
 * sentence that names a video becomes "We couldn't get this song."; later sentences that name a
 * video are dropped; anything else is kept as the worker wrote it. The worker is not changed.
 */
export function songFailureLine(msg: string | null | undefined): string | null {
  const t = (msg ?? '').trim();
  if (!t) return null;
  if (!/\bvideos?\b/i.test(t)) return t;
  const sentences = t.match(/[^.!?]+[.!?]*/g) ?? [t];
  const rest = sentences.slice(1).map((x) => x.trim()).filter((x) => x && !/\bvideos?\b/i.test(x));
  const first = /\bvideos?\b/i.test(sentences[0]) ? 'We couldn’t get this song.' : sentences[0].trim();
  return [first, ...rest].join(' ');
}

/** "Dec 23": the day a song expired (the expired state's one line). Null when unknown. */
export function expiredOnLabel(endMs: number | null | undefined): string | null {
  if (typeof endMs !== 'number' || !Number.isFinite(endMs)) return null;
  return new Date(endMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
