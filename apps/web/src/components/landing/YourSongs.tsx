'use client';

// "Your songs" on Play along (Jon, 2026-12-30, 30V): a returning player finds a song they already
// have, or deletes the ones they no longer want, without leaving the page. The few they opened last, a search
// over all of them, and a link to the rest in the Song library.
//
// Signed-in only. A visitor makes no request and downloads none of the list's code: without a session
// cookie nothing here renders (lib/session-hint.ts). It comes last on the page, so its arrival moves
// nothing above it. A failed read, a 401 or an empty library shows nothing: the page is then exactly
// the paste box it always was.
//
// Only songs that are still here: one whose audio is gone can't be played along to, and stays in the
// Song library with "Make it again".
import { Suspense, lazy, useEffect, useState } from 'react';
import { mayBeSignedIn } from '@/lib/session-hint';
import type { LibraryRow } from '@/lib/library';

const List = lazy(() => import('@/components/landing/YourSongsList'));

export function YourSongs() {
  const [rows, setRows] = useState<readonly LibraryRow[] | null>(null);
  // Counts the good reads: a page restored by Back starts the list afresh.
  const [read, setRead] = useState(0);
  useEffect(() => {
    let live = true;
    const load = async () => {
      if (!mayBeSignedIn()) return;
      try {
        const res = await fetch('/api/library', { cache: 'no-store', credentials: 'same-origin' });
        if (!res.ok) return;
        const body = (await res.json()) as { songs?: LibraryRow[] };
        if (!live || !Array.isArray(body.songs)) return;
        setRows(body.songs);
        setRead((n) => n + 1);
      } catch {
        // Nothing to show: the paste box still works.
      }
    };
    void load();
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) void load();
    };
    window.addEventListener('pageshow', onShow);
    return () => {
      live = false;
      window.removeEventListener('pageshow', onShow);
    };
  }, []);
  if (!rows || rows.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <List key={read} rows={rows} />
    </Suspense>
  );
}
