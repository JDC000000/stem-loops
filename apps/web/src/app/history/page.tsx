'use client';

import { useState, useEffect, useCallback } from 'react';
import { getHistoryEntries } from '@/lib/history';
import {
  historyRetentionNote,
  LIBRARY_NOTE_LINK,
  listedSongs,
  type LibraryEntryRow,
  type LibraryRow,
  type ListedSong,
  type PlanRead,
} from '@/lib/library';
import { LibraryList } from '@/components/library/LibraryList';
import { DEMO_SETS_FOLD_FROM, DemoSets } from '@/components/library/DemoSets';
import { LibraryTabs, kit } from '@/components/ui/PageKit';
import { LibraryLoading, StarterSongs } from '@/components/library/StarterSongs';
import { mayBeSignedIn } from '@/lib/session-hint';
import { purgeStemCacheExcept } from '@/lib/play/stem-cache';
import { playerStemCacheScope } from '@/lib/play/stem-cache-scope';

/** PR-20 R2: how long /history waits for GET /api/entitlements before treating it as failed. */
const PLAN_READ_BOUND_MS = 8000;

type LibraryState =
  | { kind: 'loading' }
  | { kind: 'ok'; rows: LibraryRow[]; entries: LibraryEntryRow[]; truncated: boolean }
  | { kind: 'signed_out' }
  | { kind: 'error' };

// Library (P3-7; library 2026-11-15). Slice 2a (design P5.2) renamed the "Job history" label to Library, and #316 to Song library; the URL stays /history.
// Signed in: the account's songs from the database (GET /api/library, owner-scoped on the
// server) — a Pro/Studio subscriber's library outlives the 24 h browser history, and works on
// any device. Plus this browser's anonymous songs. Signed out: this browser's history only.
// Phase B, B1: the library also lists every song whose audio is gone (`entries`, migration
// 043) with Re-make / Upload again / Remove, and has search and sort (components/library).
export default function HistoryPage() {
  const [browser, setBrowser] = useState<{ id: string; at: number }[]>([]);
  const [lib, setLib] = useState<LibraryState>({ kind: 'loading' });
  // 27C S3: the EFFECTIVE plan (GET /api/entitlements `plan_code`, as /account reads it).
  // PR-20 (28C, #925 F4): pending until it answers; no retention note while pending, so a paid
  // viewer never sees the Free note flash (lib/library.ts historyRetentionNote).
  const [plan, setPlan] = useState<PlanRead>({ kind: 'pending' });
  // Every listed song removed or deleted on this visit (LibraryList keeps the list itself).
  const [emptied, setEmptied] = useState(false);
  const onEmptied = useCallback(() => setEmptied(true), []);

  useEffect(() => {
    const local = getHistoryEntries();
    setBrowser(local);
    // QA-04 (#555): signed out (no session cookie), this browser's songs only, and no
    // GET /api/library that could only answer 401.
    if (!mayBeSignedIn()) {
      setLib({ kind: 'signed_out' });
      return undefined;
    }
    const ac = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/library', { cache: 'no-store', signal: ac.signal });
        if (res.status === 401) return setLib({ kind: 'signed_out' });
        if (!res.ok) return setLib({ kind: 'error' });
        const body = (await res.json()) as { songs?: LibraryRow[]; entries?: LibraryEntryRow[]; truncated?: boolean };
        setLib({ kind: 'ok', rows: body.songs ?? [], entries: body.entries ?? [], truncated: body.truncated === true });
        // Q2 (Jon: wipe a song's cached audio when it expires or is deleted). `songs` is every
        // job the account still has, so this viewer's cached jobs it does not list are gone.
        // Only on a COMPLETE list: never on an error, a truncated list or an unexpected shape.
        // Songs this browser lists (anonymous history) are kept too. Never rejects.
        if (Array.isArray(body.songs) && body.truncated === false) {
          const keep = [...body.songs.map((r) => r?.id), ...local.map((e) => e.id)].filter((id): id is string => typeof id === 'string');
          void purgeStemCacheExcept(keep, { scope: () => playerStemCacheScope() });
        }
      } catch {
        if (!ac.signal.aborted) setLib({ kind: 'error' });
      }
    })();
    // 27C S3: a paid viewer (Pro, Studio) sees no Free retention note. Read alongside the
    // library. PR-20: any failure settles the plan as `failed`, which shows the Free note (the
    // safe copy; historyRetentionNote). Never rejects.
    // PR-20 R2 (Fable R1 finding 2): the pending window is bounded. A plan read that has not
    // answered within PLAN_READ_BOUND_MS is a failed one (the Free note), so a Free viewer is
    // never left without the 24 h warning for as long as the read hangs. The FIRST settle wins:
    // a late paid answer does not remove a note already shown (no flash the other way).
    const settlePlan = (next: PlanRead) => setPlan((p) => (p.kind === 'pending' ? next : p));
    const planBound = setTimeout(() => settlePlan({ kind: 'failed' }), PLAN_READ_BOUND_MS);
    (async () => {
      try {
        const res = await fetch('/api/entitlements', { cache: 'no-store', signal: ac.signal });
        const body = res.ok ? ((await res.json()) as { plan_code?: unknown } | null) : null;
        if (ac.signal.aborted) return;
        clearTimeout(planBound);
        settlePlan(typeof body?.plan_code === 'string' ? { kind: 'known', code: body.plan_code } : { kind: 'failed' });
      } catch {
        if (ac.signal.aborted) return;
        clearTimeout(planBound);
        settlePlan({ kind: 'failed' });
      }
    })();
    return () => {
      clearTimeout(planBound);
      ac.abort();
    };
  }, []);

  const signedIn = lib.kind === 'ok';
  const retentionNote = historyRetentionNote(lib.kind, plan);
  const songs: ListedSong[] = listedSongs(
    lib.kind === 'ok' ? lib.rows : null,
    browser,
    Date.now(),
    lib.kind === 'ok' ? lib.entries : [],
  );

  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: 'var(--space-4) var(--space-4) var(--space-8)', maxWidth: 640, margin: '0 auto', boxSizing: 'border-box' }}>
      {/* UI audit 12-23: one header pattern (components/ui/PageKit): the title row with the page's
          one lime action, "+ New song" (signed in), then the Songs | Set lists tabs. Without the
          header action (signed out, failed read) the empty panel carries its own link. */}
      <div className={kit.titleRow} data-testid="history-head">
        <h1 className={kit.title}>Song library</h1>
        {signedIn ? (
          <a href="/#tool" className={kit.primary} data-testid="history-new-song">
            + New song
          </a>
        ) : null}
      </div>
      {signedIn ? <LibraryTabs current="songs" /> : null}
      {lib.kind === 'error' && (
        <p style={{ color: 'var(--text-muted)' }} role="status">
          We could not load your library just now. This is on our end.
          {songs.length > 0 && ' Showing the songs on this browser.'}
        </p>
      )}
      {lib.kind === 'error' && songs.length === 0 && (
        // A plain link that reloads the page: no button that unmounts itself and drops focus (#754).
        <p style={{ margin: '4px 0 0' }}>
          <a
            href={`/history${window.location.search}`} // only after a failed read, so never on the server; keeps ?open= (DemoSets)
            data-testid="history-retry"
            style={{ display: 'inline-flex', alignItems: 'center', minHeight: 'var(--touch-min)', padding: '0 2px' }}
          >
            Try again
          </a>
        </p>
      )}
      {lib.kind === 'loading' ? (
        <LibraryLoading />
      ) : songs.length === 0 && lib.kind === 'signed_out' ? (
        // QA A-14: signed out on a new device, "No songs yet" read as a lost library.
        <p style={{ color: 'var(--text-muted)' }} data-testid="history-sign-in">
          Sign in to see your library.{' '}
          {/* A >= 24px tap target (review of #301, F-5), still inline in the sentence. */}
          <a href="/login?return_to=/history" style={{ display: 'inline-flex', alignItems: 'center', minHeight: 24, padding: '0 2px' }}>
            Sign in →
          </a>
        </p>
      ) : songs.length === 0 && lib.kind === 'error' ? null : songs.length === 0 ? (
        <StarterSongs newSongInHeader={signedIn} />
      ) : (
        <LibraryList songs={songs} newSongInHeader={signedIn} onEmptied={onEmptied} />
      )}
      {lib.kind === 'ok' && lib.truncated && (
        <p style={{ color: 'var(--text-muted)' }}>Showing your newest 500 songs.</p>
      )}
      {/* The plan note is a quiet footnote directly under the song list (a Free viewer's 24 h
          warning), above the demo sets; not between the tabs and the search. Only once there are
          songs: an empty library has nothing to download. */}
      {retentionNote !== null && songs.length > 0 && !emptied && (
        <p className={kit.meta} style={{ marginTop: 16, fontSize: 13 }} data-testid="history-retention-note">
          {retentionNote.endsWith(LIBRARY_NOTE_LINK) ? (
            <>
              {retentionNote.slice(0, -LIBRARY_NOTE_LINK.length)}
              <a href="/loops" data-testid="history-note-loops" style={{ color: 'inherit', textDecoration: 'underline', textUnderlineOffset: 3 }}>
                {LIBRARY_NOTE_LINK}
              </a>
            </>
          ) : (
            retentionNote
          )}
        </p>
      )}
      {(lib.kind === 'ok' || lib.kind === 'signed_out') && (
        // Not while loading or after a failed read: whether the viewer is signed in is not known then.
        <DemoSets signedIn={signedIn} afterStarters={signedIn && songs.length === 0} folded={signedIn && songs.length >= DEMO_SETS_FOLD_FROM} />
      )}
    </main>
  );
}
