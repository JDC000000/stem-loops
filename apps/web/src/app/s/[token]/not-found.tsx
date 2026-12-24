// The 404 of both shared pages. The same words for a link that was turned off, a song no longer in
// the set, a link cut short and one that never existed: the page must not say which
// (lib/set-share-server.ts). So it names all of them, and asks for a new link.
import styles from '@/components/setlists/SetLists.module.css';
import shareStyles from '@/components/set-share/SetShare.module.css';
import { PLAY_OWN, PLAY_OWN_HREF } from '@/components/set-share/set-share-ui';
import { DEMO_SONGS, demoHref } from '@/lib/demo-catalog';

export default function SharedLinkNotFound() {
  return (
    <main className={styles.page} data-testid="shared-not-found">
      <h1 className={styles.title}>This link doesn’t open anything</h1>
      <p className={styles.status}>
        It may have been turned off, it may not be complete, or the song was taken out of the set. Ask the person who sent it for a new link.
      </p>
      <div className={shareStyles.deadLink}>
        <a className={shareStyles.primary} href={PLAY_OWN_HREF} data-testid="dead-link-play-own">
          {PLAY_OWN}
        </a>
        <a className={`${styles.textLink} ${shareStyles.quietLink}`} href={demoHref(DEMO_SONGS[0].slug)} data-testid="dead-link-demo">
          Or try a demo song
        </a>
        <p className={shareStyles.note}>Only the demo needs no account.</p>
      </div>
    </main>
  );
}
