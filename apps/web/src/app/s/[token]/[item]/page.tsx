// /s/<token>/<item> — one song of a shared set: its full chord chart, with the previous and next
// song. An item that is not in that set is the same 404 as a bad token.
import { notFound } from 'next/navigation';
import { SharedChart } from '@/components/share/SharedChart';
import { loadSharedSet } from '@/components/share/load-shared-set';
import { ShareRateLimited, sharedViewer } from '@/components/share/ShareFooter';
import { JoinSet } from '@/components/set-share/JoinSet';
import shareStyles from '@/components/set-share/SetShare.module.css';
import styles from '@/components/setlists/SetLists.module.css';
import { anyChords, CHORDS_UNAVAILABLE, sharePath, sharedSongPath } from '@/lib/set-share';
import { songName } from '@/lib/song-title';

export default async function SharedSongPage(props: { params: Promise<{ token: string; item: string }> }) {
  const { token, item } = await props.params;
  const set = await loadSharedSet(token);
  if (set === 'rate_limited') return <ShareRateLimited />;
  const i = set.songs.findIndex((s) => s.item_id === item.toLowerCase());
  if (i < 0) notFound();
  const song = set.songs[i];
  const name = songName(song.title);
  const prev = set.songs[i - 1];
  const next = set.songs[i + 1];
  return (
    <main className={`${styles.page} ${styles.songPage}`} data-testid="shared-song-page">
      {/* 29C S2: the set on the left, where this song sits in it on the right. */}
      <p className={shareStyles.crumbs}>
        <a className={styles.textLink} href={sharePath(token)}>
          ‹{'\u00a0'}
          {set.name}
        </a>
        <span className={shareStyles.position}>
          <span className={styles.srOnly}>Song </span>
          {i + 1} of {set.songs.length}
        </span>
      </p>
      <h1 className={styles.title}>{name.song}</h1>
      {name.artist ? <p className={styles.songArtist}>{name.artist}</p> : null}
      {/* The same one action as the set page (S1): get the whole set, or open the one they have.
          Jon 2026-12-23: above the chart, not under it, so it is seen without scrolling a long chart. */}
      <div className={styles.songAction}>
        <JoinSet token={token} setName={set.name} songCount={set.songs.length} chords={anyChords(set.songs)} {...await sharedViewer(token, set)} sticky={false} />
      </div>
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
    </main>
  );
}
