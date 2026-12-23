// /s/<token> — a shared set: its name and songs in order, each opening its chord chart.
import { loadSharedSet } from '@/components/share/load-shared-set';
import { ShareFooter, ShareRateLimited, viewerSignedIn } from '@/components/share/ShareFooter';
import styles from '@/components/setlists/SetLists.module.css';
import { CHORDS_UNAVAILABLE, sharedSongPath } from '@/lib/set-share';

export default async function SharedSetPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const set = await loadSharedSet(token);
  if (set === 'rate_limited') return <ShareRateLimited />;
  return (
    <main className={styles.page} data-testid="shared-set">
      <h1 className={styles.title}>{set.name}</h1>
      {set.songs.length === 0 ? (
        <p className={styles.status}>No songs in this set yet.</p>
      ) : (
        <ol className={styles.list}>
          {set.songs.map((song, i) => {
            const body = (
              <>
                <span className={styles.pos} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={styles.rowText}>
                  <span className={`${styles.rowTitle} ${song.available ? '' : styles.dim}`}>{song.title}</span>
                  {song.available ? null : <span className={styles.rowMeta}>{CHORDS_UNAVAILABLE}</span>}
                </span>
              </>
            );
            return (
              <li key={song.item_id} className={styles.row} data-testid="shared-song">
                {song.available ? (
                  <a className={styles.rowLink} href={sharedSongPath(token, song.item_id)}>
                    {body}
                  </a>
                ) : (
                  <span className={styles.rowLink}>{body}</span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <ShareFooter signedIn={await viewerSignedIn()} />
    </main>
  );
}
