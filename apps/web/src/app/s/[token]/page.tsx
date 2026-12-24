// /s/<token> — a shared set: its name and songs in order, each opening its chord chart.
import { loadSharedSet } from '@/components/share/load-shared-set';
import { ShareRateLimited, sharedViewer } from '@/components/share/ShareFooter';
import { JoinSet } from '@/components/set-share/JoinSet';
import styles from '@/components/setlists/SetLists.module.css';
import shareStyles from '@/components/set-share/SetShare.module.css';
import { NO_ACCOUNT_NEEDED, SET_NO_CHORDS, SHARED_KICKER, songCount, TAP_FOR_CHORDS } from '@/components/set-share/set-share-ui';
import { anyChords, CHORDS_UNAVAILABLE, sharedSongPath } from '@/lib/set-share';
import { songName } from '@/lib/song-title';

export default async function SharedSetPage(props: {
  params: Promise<{ token: string }>;
  searchParams?: Promise<{ join?: string | string[] }>;
}) {
  const { token } = await props.params;
  // ?join=1: back from sign-up or sign-in (29C S3), so the set is saved without a second tap.
  const autoJoin = (await props.searchParams)?.join === '1';
  const set = await loadSharedSet(token);
  if (set === 'rate_limited') return <ShareRateLimited />;
  const viewer = await sharedViewer(token, set);
  const chords = anyChords(set.songs);
  return (
    <main className={styles.page} data-testid="shared-set">
      {/* 29C S1: who it is from stays out (the page never names the sharer); what it is, and how big. */}
      <p className={shareStyles.kicker}>{SHARED_KICKER}</p>
      <h1 className={styles.title}>{set.name}</h1>
      {set.songs.length > 0 ? <p className={shareStyles.meta}>{songCount(set.songs.length)}</p> : null}
      {/* The chords are open to everyone with the link: said before the songs, not after a sign-up. */}
      {chords ? (
        <p className={shareStyles.hint} data-testid="shared-hint">
          {TAP_FOR_CHORDS}
          {viewer.signedIn ? null : ` ${NO_ACCOUNT_NEEDED}`}
        </p>
      ) : set.songs.length > 0 ? (
        <p className={shareStyles.hint} data-testid="shared-bare">
          {SET_NO_CHORDS}
        </p>
      ) : null}
      {set.songs.length === 0 ? (
        <p className={styles.status}>No songs in this set yet.</p>
      ) : (
        <ol className={`${styles.list} ${styles.surface}`}>
          {set.songs.map((song, i) => {
            const name = songName(song.title);
            const body = (
              <>
                <span className={styles.pos} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={styles.rowText}>
                  <span className={`${styles.rowTitle} ${song.available ? '' : styles.dim}`}>{name.song}</span>
                  {name.artist ? <span className={styles.rowMeta}>{name.artist}</span> : null}
                  {song.available || !chords ? null : <span className={styles.rowMeta}>{CHORDS_UNAVAILABLE}</span>}
                </span>
              </>
            );
            return (
              <li key={song.item_id} className={styles.row} data-testid="shared-song">
                {song.available ? (
                  <a className={styles.rowLink} href={sharedSongPath(token, song.item_id)}>
                    {body}
                    <span className={styles.rowCount} aria-hidden="true">
                      ›
                    </span>
                  </a>
                ) : (
                  <span className={styles.rowLink}>{body}</span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {/* With no songs there is nothing to join, but the owner and earlier joiners still get to their own set. */}
      {set.songs.length > 0 || viewer.mine ? (
        <JoinSet token={token} setName={set.name} songCount={set.songs.length} chords={chords} {...viewer} autoJoin={autoJoin} />
      ) : null}
    </main>
  );
}
