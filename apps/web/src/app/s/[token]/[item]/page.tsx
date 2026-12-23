// /s/<token>/<item> — one song of a shared set: its full chord chart, with the previous and next
// song. An item that is not in that set is the same 404 as a bad token.
import { notFound } from 'next/navigation';
import { SharedChart } from '@/components/share/SharedChart';
import { loadSharedSet } from '@/components/share/load-shared-set';
import { ShareFooter, ShareRateLimited, viewerSignedIn } from '@/components/share/ShareFooter';
import styles from '@/components/setlists/SetLists.module.css';
import { CHORDS_UNAVAILABLE, sharePath, sharedSongPath } from '@/lib/set-share';

export default async function SharedSongPage(props: { params: Promise<{ token: string; item: string }> }) {
  const { token, item } = await props.params;
  const set = await loadSharedSet(token);
  if (set === 'rate_limited') return <ShareRateLimited />;
  const i = set.songs.findIndex((s) => s.item_id === item.toLowerCase());
  if (i < 0) notFound();
  const song = set.songs[i];
  const prev = set.songs[i - 1];
  const next = set.songs[i + 1];
  return (
    <main className={`${styles.page} ${styles.sharePage}`} data-testid="shared-song-page">
      <p className={styles.status} style={{ margin: 0 }}>
        <a className={styles.textLink} href={sharePath(token)}>
          ‹ {set.name}
        </a>
      </p>
      <h1 className={styles.title}>{song.title}</h1>
      <p className={styles.status}>
        Song {i + 1} of {set.songs.length}
      </p>
      {song.available ? <SharedChart token={token} itemId={song.item_id} /> : <p className={styles.status}>{CHORDS_UNAVAILABLE}</p>}
      <nav className={styles.shareNav} aria-label="Songs in this set">
        {prev ? (
          <a className={styles.secondary} href={sharedSongPath(token, prev.item_id)} aria-label={`Previous song: ${prev.title}`}>
            ‹ Previous song
          </a>
        ) : null}
        {next ? (
          <a className={styles.secondary} href={sharedSongPath(token, next.item_id)} aria-label={`Next song: ${next.title}`}>
            Next song ›
          </a>
        ) : null}
      </nav>
      <ShareFooter signedIn={await viewerSignedIn()} />
    </main>
  );
}
