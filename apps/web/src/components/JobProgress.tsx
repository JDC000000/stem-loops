import type { Job } from '@stem-loops/types';
import { progressPct } from '@/lib/job-progress';

// From "separating" on, the song exists as stems: the bar shows the stem key from then.
const STEM_STAGES = new Set(['separating', 'extracting', 'uploading', 'done']);

// The stems the user asked for, in the lane order the rest of the site uses.
// THE stem order, the mixer's (Story 2.1; brand book A3). test/brand-tokens.test.mjs pins it.
const STEM_ORDER = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];

// One equal segment per requested stem: a 22% tint for the track, full hue for the fill.
function stemKey(stems: string[], tint: boolean): string {
  const step = 100 / stems.length;
  const stops = stems.map((s, i) => {
    const c = tint ? `color-mix(in srgb, var(--stem-${s}) 22%, #2a2a2a)` : `var(--stem-${s})`;
    return `${c} ${(i * step).toFixed(3)}% ${((i + 1) * step).toFixed(3)}%`;
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

// The page's one status line (design audit #8, sign-off D13): "Getting your song ready · 61%".
// No stage names ("Finding bars and sections" and "Saving stems" are pipeline terms), no ticking
// seconds counter and no second "Processing…" line: the bar and the percentage show the wait, and
// the "This is taking too long" panel (JobView) covers a stuck song. The live region holds only the
// fixed words, so a screen reader hears them once, not on every percent; the bar's aria-valuenow
// carries the figure.
export const STATUS_LABEL = 'Getting your song ready';

export function JobProgress({ job }: { job: Job }) {
  const events = job.events ?? [];
  const pct = progressPct(job.status, events);

  // The jobs API returns requested_stems (route.ts selects it); the generated Job type omits it.
  const asked = new Set((job as Job & { requested_stems?: string[] | null }).requested_stems ?? []);
  const requested = STEM_ORDER.filter((s) => asked.has(s));
  const keyStems = requested.length ? requested : STEM_ORDER;
  const keyVars = {
    '--sl-req-track': stemKey(keyStems, true),
    '--sl-req-strip': stemKey(keyStems, false),
  } as React.CSSProperties;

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
        style={{ ...keyVars, width: '100%', height: 10, borderRadius: 'var(--radius-full)', overflow: 'hidden' }}
      >
        <div
          className={`jp-progress-fill${STEM_STAGES.has(job.status) ? ' is-stems' : ''}`}
          style={{ width: `${pct}%`, height: '100%', borderRadius: 'var(--radius-full)' }}
        />
      </div>
    </div>
  );
}
