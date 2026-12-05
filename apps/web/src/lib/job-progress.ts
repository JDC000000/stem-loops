// Processing-page progress bar: one overall figure (0..100) from the job's status and events.
//
// The worker's `started` events carry an overall figure (downloading 0, separating 15,
// extracting 70, uploading 90) but every `completed` event carries 100, meaning "this stage
// is finished". So the figure is read only from the CURRENT stage's events and kept inside
// that stage's band; a `completed` event is the band's end. Pure: no I/O, no JSX.

// Stage bands → overall progress %. separating is the heavy stage.
export const STAGE_BANDS: Record<string, [number, number]> = {
  downloading: [0, 15],
  separating: [15, 70],
  extracting: [70, 90],
  uploading: [90, 100],
};

type ProgressEvent = { stage?: string | null; phase?: string | null; pct?: number | null };

export function progressPct(status: string, events: ReadonlyArray<ProgressEvent> | null | undefined): number {
  if (status === 'done') return 100;
  if (!Object.hasOwn(STAGE_BANDS, status)) return 0;
  const [lo, hi] = STAGE_BANDS[status];
  // Events arrive oldest first. Walk back from the newest and STOP at the first event of
  // another stage: the worker sets the status before it writes that stage's events, so a
  // newer event of another stage means this stage has not reported in THIS run. Anything
  // older is a previous run's (a requeued song keeps its old events) and must not be shown.
  // A same-stage event without a figure (the separation cost rows) is skipped, not a stop.
  const list = events ?? [];
  let latest: ProgressEvent | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e.stage !== status) break;
    if (e.pct != null && Number.isFinite(e.pct)) {
      latest = e;
      break;
    }
  }
  if (!latest) return lo;
  if (latest.phase === 'completed') return hi;
  // Floor and cap at 99: a stage that has not completed never reads 100 (100 means done).
  return Math.floor(Math.min(hi, 99, Math.max(lo, latest.pct as number)));
}
