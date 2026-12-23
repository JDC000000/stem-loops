// The 404 of both shared pages. The same words for a link that was turned off, a song no longer in
// the set and a link that never existed: the page must not say which (lib/set-share-server.ts).
import styles from '@/components/setlists/SetLists.module.css';

export default function SharedLinkNotFound() {
  return (
    <main className={styles.page} data-testid="shared-not-found">
      <h1 className={styles.title}>This link doesn’t open anything any more.</h1>
      <p className={styles.status}>The person who shared it may have turned it off or taken the song out. Ask them for a new link.</p>
      <p className={styles.status}>
        <a className={styles.textLink} href="/">
          Go to the home page
        </a>
      </p>
    </main>
  );
}
