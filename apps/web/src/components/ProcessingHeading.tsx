import { processingHeading, type JobLabelFields } from '@/lib/job-label';
import { songName } from '@/lib/song-title';

/**
 * The processing page's <h1> (QA A-04, 2026-11-18). The title once it is
 * known; until then a plain name ("YouTube song"), never the raw URL or a
 * video ID (design audit #12). Any text that still has no break opportunity (a long unbroken
 * file name or title) wraps instead of running off both edges.
 */
export function ProcessingHeading({ job }: { job: Omit<JobLabelFields, 'id'> }) {
  const heading = processingHeading(job);
  // Song first, artist small, as everywhere (lib/song-title.ts).
  const name = heading.isSource ? { song: heading.text, artist: null } : songName(heading.text);
  return (
    <div style={{ width: '100%', maxWidth: 560, minWidth: 0 }}>
    <h1
      data-testid="job-heading"
      data-source={heading.isSource ? 'true' : undefined}
      style={{
        fontSize: heading.isSource ? 'var(--text-xl)' : 'var(--text-2xl)',
        margin: 0,
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      }}
    >
      {name.song}
    </h1>
    {name.artist ? <p style={{ margin: '2px 0 0', color: 'var(--text-label)', overflowWrap: 'anywhere' }}>{name.artist}</p> : null}
    </div>
  );
}
