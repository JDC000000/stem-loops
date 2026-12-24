import type { Job } from '@stem-loops/types';
import { progressPct } from '@/lib/job-progress';

// The page's one status line (design audit #8, sign-off D13): "Getting your song ready · 61%".
// No stage names ("Finding bars and sections" and "Saving stems" are pipeline terms), no ticking
// seconds counter and no second "Processing…" line: the bar and the percentage show the wait, and
// the "This is taking too long" panel (JobView) covers a stuck song. The live region holds only the
// fixed words, so a screen reader hears them once, not on every percent; the bar's aria-valuenow
// carries the figure.
export const STATUS_LABEL = 'Getting your song ready';

// One colour (30C R1): in the six part colours it looked like six parts finishing one by one.
export function JobProgress({ job }: { job: Job }) {
  const events = job.events ?? [];
  const pct = progressPct(job.status, events);

  return (
    <div style={{ width: '100%', maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <p data-testid="job-status-line" style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 'var(--text-md)' }}>
        <span aria-live="polite">{STATUS_LABEL}</span>
        <span aria-hidden="true" style={{ color: 'var(--text-muted)' }}>{' · '}</span>
        <span style={{ color: 'var(--text-muted)' }}>{pct}%</span>
      </p>
      <div
        role="progressbar"
        aria-label={STATUS_LABEL}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="jp-progress"
        style={{ width: '100%', height: 10, borderRadius: 'var(--radius-full)', overflow: 'hidden' }}
      >
        <div
          className="jp-progress-fill"
          style={{ width: `${pct}%`, height: '100%', borderRadius: 'var(--radius-full)' }}
        />
      </div>
    </div>
  );
}
