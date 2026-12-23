'use client';

import { useState, useEffect } from 'react';
import { getHistoryEntries } from '@/lib/history';
import {
  historyRetentionNote,
  listedSongs,
  type LibraryEntryRow,
  type LibraryRow,
  type ListedSong,
  type PlanRead,
} from '@/lib/library';
import { LibraryList } from '@/components/library/LibraryList';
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
    <main style={{ minHeight: 'var(--page-min-h)', padding: 24, maxWidth: 640, margin: '0 auto', boxSizing: 'border-box' }}>
      {/* UI audit 12-23: a full library still offers "+ New song" in its header, not only the empty state. */}
      <div data-testid="history-head" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <h1 style={{ color: 'var(--text-primary)', fontSize: 'var(--text-2xl)' }}>
          {signedIn ? 'Your song library' : 'Song library'}
        </h1>
        {signedIn && songs.length > 0 ? (
          <a
            href="/#tool"
            data-testid="history-new-song"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              minHeight: 'var(--touch-min)',
              padding: '0 16px',
              borderRadius: 'var(--radius-md)',
              border: '1.5px solid var(--border-control)',
              color: 'var(--text-secondary)',
              fontWeight: 500,
              textDecoration: 'none',
              marginLeft: 'auto',
            }}
          >
            + New song
          </a>
        ) : null}
      </div>
      {retentionNote !== null && (
        <p style={{ color: 'var(--text-muted)', marginTop: 4 }} data-testid="history-retention-note">
          {retentionNote}
        </p>
      )}
      {signedIn && (
        // Set lists have no nav item of their own (A4: three phone items), so the library links
        // to them. A real link with a 44 px tap target; its focus ring is the global :focus-visible
        // style (styles/stem-color.css).
        <p style={{ margin: '4px 0 0' }}>
          <a
            href="/sets"
            data-testid="history-sets-link"
            style={{ display: 'inline-flex', alignItems: 'center', minHeight: 'var(--touch-min)', padding: '0 2px' }}
          >
            Your set lists →
          </a>
        </p>
      )}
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
            href="/history"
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
        <StarterSongs />
      ) : (
        <LibraryList songs={songs} />
      )}
      {lib.kind === 'ok' && lib.truncated && (
        <p style={{ color: 'var(--text-muted)' }}>Showing your newest 500 songs.</p>
      )}
    </main>
  );
}
