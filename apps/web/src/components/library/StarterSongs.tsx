// The library with nothing in it yet (30B item 2): a new account lands here after sign-in, so it
// offers something to play at once. The three demo songs are links to their public demo pages
// (lib/demo-catalog.ts): nothing is copied into the account and nothing is counted against it.
// No lime here: the page header's "+ New song" is the one primary (UI audit round 3).
import { DEMO_SONGS, demoHref } from '@/lib/demo-catalog';

const row: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 4, textDecoration: 'none',
};

export function StarterSongs({ lead = 'No songs yet.', newSongInHeader = true }: { lead?: string; newSongInHeader?: boolean }) {
  return (
    <div data-testid="starter-songs">
      {/* UI audit 12-23: the empty message is its own quiet panel, the page's focal point without
          competing with the headings below. Signed in, the lime "+ New song" is in the page header
          (the page's one primary) and the panel names it; without it, the panel links to it. */}
      <div style={{ margin: '24px 0 0', padding: '18px 14px', border: '1px solid rgba(255,255,255,0.14)', background: 'transparent', borderRadius: 12 }} data-testid="library-empty-panel">
        <p style={{ color: 'var(--text-primary)', fontSize: 18, fontWeight: 600, lineHeight: '24px', margin: 0 }}>{lead}</p>
        <p style={{ color: '#a1a1aa', fontSize: 14, lineHeight: '20px', textWrap: 'pretty', maxWidth: '52ch', margin: '4px 0 0' }}>
          Use{' '}
          {newSongInHeader ? (
            <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>+ New song</span>
          ) : (
            // No "+ New song" in the page header (signed out, or the library read failed): the
            // words name a real link to the same paste box, never a button that is not there.
            <a
              href="/#tool"
              data-testid="library-empty-new-song"
              style={{ display: 'inline-flex', alignItems: 'center', minHeight: 'var(--touch-min)', verticalAlign: 'middle', padding: '0 2px', color: 'var(--text-primary)', fontWeight: 500 }}
            >
              + New song
            </a>
          )}{' '}
          {/* 29B round 2 B-Q6: uploads too, not only links (an upload is the only way in while links are paused). */}
          to paste a link or upload a file, then play along with its parts.
        </p>
      </div>
      <h2 style={{ color: '#d4d4d8', fontSize: 13, lineHeight: '18px', fontWeight: 600, letterSpacing: '0.02em', margin: '32px 0 0' }}>Play one of ours</h2>
      <ul className="jp-list" style={{ margin: '10px 0 0' }}>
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
