/**
 * "Play sooner": may the owner play this song while it is still being made?
 *
 * Once every file that the player needs is saved, the song server writes one job event:
 * stage `extracting` with `detail = {"playable": true}`. It is the only signal and the only
 * switch: without that row every song opens when it is done, as before.
 *
 * The row must belong to the CURRENT run: a song that went back in the queue starts with a new
 * `downloading` / `started` event, and its older rows say nothing any more. Rows are ordered by
 * their id (a sequence), not by the time they were written.
 *
 * No imports: the API route tests load this file on its own.
 */

interface PlayableJob {
  readonly status?: unknown;
  /** Straight from the row. Only an account's own song opens early, never an anonymous job or a demo. */
  readonly user_id?: unknown;
  readonly is_demo?: unknown;
}
interface EventRow {
  readonly id?: unknown;
  readonly stage?: unknown;
  readonly phase?: unknown;
  readonly detail?: unknown;
}

const maybePlayable = (job: PlayableJob): boolean =>
  (job.status === 'extracting' || job.status === 'uploading') && typeof job.user_id === 'string' && job.is_demo !== true;

export function playableEarly(job: PlayableJob, events: readonly EventRow[]): boolean {
  if (!maybePlayable(job)) return false;
  let ready = -1;
  let begun = -1;
  for (const e of events) {
    const id = Number(e.id); // bigserial: the driver hands a string
    if (!Number.isFinite(id)) continue;
    if (e.stage === 'downloading' && e.phase === 'started') begun = Math.max(begun, id);
    else if (e.stage === 'extracting' && (e.detail as { playable?: unknown } | null | undefined)?.playable === true) ready = Math.max(ready, id);
  }
  return ready > begun;
}

type Query = (text: string, params: unknown[]) => Promise<{ rows: EventRow[] }>;

/**
 * The same answer for a route that has not read the events. Asks the database only when the job could be
 * playable. If that read fails the song is not playable yet, as for any unfinished song; `report` hears why.
 */
export async function readPlayableEarly(query: Query, jobId: string, job: PlayableJob, report: (err: unknown) => void): Promise<boolean> {
  if (!maybePlayable(job)) return false;
  try {
    const { rows } = await query(
      `SELECT id, stage, phase, detail FROM job_events WHERE job_id = $1 AND stage IN ('downloading', 'extracting')`,
      [jobId],
    );
    return playableEarly(job, rows);
  } catch (err) {
    report(err);
    return false;
  }
}
