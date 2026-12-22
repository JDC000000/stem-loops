// The library with nothing in it yet (30B item 2): a new account lands here after sign-in, so it
// offers something to play at once. The three demo songs are links to their public demo pages
// (lib/demo-catalog.ts): nothing is copied into the account and nothing is counted against it.
// No lime here (LibraryList's brand note): the page has no primary fill.
import { DEMO_SONGS, demoHref } from '@/lib/demo-catalog';

const row: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 4, minHeight: 48,
  padding: '8px 14px', borderRadius: 'var(--radius-md)', textDecoration: 'none',
};

export function StarterSongs({ lead = 'No songs yet.' }: { lead?: string }) {
  return (
    <div data-testid="starter-songs">
      <p style={{ color: 'var(--text-muted)', margin: '12px 0 0' }}>
        {lead}{' '}
        <a href="/" style={{ display: 'inline-flex', alignItems: 'center', minHeight: 'var(--touch-min)', padding: '0 2px' }}>
          Start a new song →
        </a>
      </p>
      <h2 style={{ color: 'var(--text-primary)', fontSize: 16, margin: '16px 0 0' }}>Or play one of ours now</h2>
      <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0 0', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {DEMO_SONGS.map((d) => (
          <li key={d.slug}>
            <a href={demoHref(d.slug)} className="jp-row" data-demo={d.slug} style={row}>
              <span className="jp-row-id" style={{ fontSize: 16 }}>{d.title}</span>
              <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                {d.artist} · {d.bpm} BPM · {d.musicalKey}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** While GET /api/library is in flight: the page used to be blank below its heading. */
export function LibraryLoading() {
  return (
    <div data-testid="library-loading">
      <p role="status" style={{ color: 'var(--text-muted)', margin: '12px 0' }}>Loading your songs…</p>
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          aria-hidden="true"
          style={{ height: 52, marginTop: 8, borderRadius: 'var(--radius-md)', background: 'var(--bg-elevated)' }}
        />
      ))}
    </div>
  );
}
