/**
 * Input trim — "we used the first 5 minutes of your song".
 *
 * Since 2026-11-14 a track longer than the worker's MAX_UPLOAD_DURATION_SEC (300 s, the same
 * number as MAX_TRACK_SEC) is TRIMMED to its first 300 s instead of refused (Jon: "If a song
 * is more than 5 minutes, it should still be converted to a play along"). The worker records
 * the trim on the `downloading` / `completed` job event:
 *
 *     job_events.detail = {"trimmed": true, "source_sec": 372.4, "used_sec": 300.0}
 *
 * `source_sec` is null when the original length could not be read. GET /api/jobs/:id reads
 * that detail (and ONLY that: `detail` also carries `cost_usd` on other events, which is
 * never sent to the browser) and exposes it as `input_trim_used_sec` / `input_trim_source_sec`.
 *
 * Relative imports WITH the .ts extension: node:test loads this file directly.
 */

export interface InputTrim {
  /** Seconds of the track that were processed (the cap). */
  usedSec: number;
  /** The original length, or null when it could not be read. */
  sourceSec: number | null;
}

interface EventLike {
  stage?: unknown;
  phase?: unknown;
  detail?: unknown;
}

const positive = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

/**
 * The trim recorded on a job's events, or null if the input was not trimmed. Reads the LAST
 * `downloading`/`completed` event (a reaper rerun emits a fresh one) and accepts only the
 * exact shape the worker writes — anything else is "not trimmed", never a guess.
 */
export function inputTrimFromEvents(events: readonly EventLike[]): InputTrim | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.stage !== 'downloading' || e.phase !== 'completed') continue;
    const d = e.detail;
    if (!d || typeof d !== 'object') return null;
    const rec = d as Record<string, unknown>;
    if (rec.trimmed !== true) return null;
    const usedSec = positive(rec.used_sec);
    if (usedSec === null) return null;
    return { usedSec, sourceSec: positive(rec.source_sec) };
  }
  return null;
}

/** m:ss. Tracks shown here are minutes long; hours are rendered as large minutes. */
function clock(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec - m * 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * The one-line note for the job page, e.g. "Using the first 5:00 of a 6:12 song."
 *
 * The used length is ROUNDED (a cut can read 299.98 s), the source length is rounded UP so
 * a 300.4 s original never reads as "the first 5:00 of a 5:00 song".
 */
export function trimNote(usedSec: number, sourceSec: number | null): string {
  const used = clock(Math.round(usedSec));
  if (sourceSec === null || !(sourceSec > usedSec)) return `Using the first ${used} of this song.`;
  return `Using the first ${used} of a ${clock(Math.ceil(sourceSec))} song.`;
}

/** The note for a job JSON as served by GET /api/jobs/:id, or null if it was not trimmed. */
export function jobTrimNote(job: {
  input_trim_used_sec?: number | null;
  input_trim_source_sec?: number | null;
}): string | null {
  const used = positive(job.input_trim_used_sec);
  if (used === null) return null;
  return trimNote(used, positive(job.input_trim_source_sec));
}

// ───────────────────── automatic retry of a blocked link (#1027) ─────────────────────
//
// Lives here, beside the trim reader, because this file is the ONE place GET /api/jobs/:id
// reads `job_events.detail`: every detail field that reaches a browser is named in this file.
//
// When YouTube blocks or times out a link download, the worker (pipeline._schedule_auto_retry)
// puts the song back in the queue ONCE and writes a downloading/failed event with
//
//     job_events.detail = {"auto_retry_until": "<ISO time>", "error_code": "DOWNLOAD_BLOCKED"}
//
// and the claim query skips the song until that time. Meanwhile the page used to show
// "Getting your song ready · 0%" with no reason. The route turns the marker into
// `auto_retry_in_sec` (seconds left, on the SERVER's clock, so a user's laptop clock that is
// minutes off cannot skew it) and the page words it (Jon, 2026-12-22: "YouTube is busy,
// retrying in 15 minutes").

/** The worker's longest hold (AUTO_RETRY_DELAY_MAX_S in pipeline.py). A later time is not trusted. */
export const AUTO_RETRY_MAX_WAIT_SEC = 3600;

/**
 * Whole seconds until the song's automatic retry, or null when it is not waiting for one.
 * Only a QUEUED song waits (once the worker claims it the status moves on); the newest marker
 * wins; a marker in the past, unparseable, or further off than the worker ever holds is null.
 */
export function autoRetryWaitSec(status: unknown, events: readonly EventLike[], nowMs: number): number | null {
  if (status !== 'queued' || !Number.isFinite(nowMs)) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const d = events[i].detail;
    if (!d || typeof d !== 'object') continue;
    const until = (d as Record<string, unknown>).auto_retry_until;
    if (until === undefined) continue;
    if (typeof until !== 'string') return null;
    const t = Date.parse(until);
    if (!Number.isFinite(t)) return null;
    const sec = Math.ceil((t - nowMs) / 1000);
    if (sec <= 0 || sec > AUTO_RETRY_MAX_WAIT_SEC) return null;
    return sec;
  }
  return null;
}

/** The note for a job JSON as served by GET /api/jobs/:id, or null if it is not waiting. */
export function jobAutoRetryNote(job: { status?: unknown; auto_retry_in_sec?: number | null }): string | null {
  if (job.status !== 'queued') return null;
  const sec = positive(job.auto_retry_in_sec);
  if (sec === null) return null;
  const min = Math.ceil(sec / 60);
  return min <= 1
    ? 'YouTube is busy, retrying in about a minute.'
    : `YouTube is busy, retrying in ${min} minutes.`;
}
