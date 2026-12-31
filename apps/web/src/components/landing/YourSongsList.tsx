'use client';

// The list half of components/landing/YourSongs.tsx, loaded only once there are songs to show.
import { useMemo } from 'react';
import { LibraryList } from '@/components/library/LibraryList';
import { listedSongs, type LibraryRow } from '@/lib/library';

/** How many songs show before anything is typed: about one phone screen under the paste box. */
export const HOME_SONGS = 5;

export default function YourSongsList({ rows }: { rows: readonly LibraryRow[] }) {
  const songs = useMemo(() => listedSongs(rows, []), [rows]);
  if (songs.length === 0) return null;
  return (
    <section className="section your-songs" aria-labelledby="your-songs-h" data-testid="your-songs">
      <div className="container">
        <h2 id="your-songs-h">Your songs</h2>
        <LibraryList songs={songs} home={{ limit: HOME_SONGS }} />
      </div>
    </section>
  );
}
