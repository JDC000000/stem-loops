// The end of every shared page. It must not promise that the set comes along: copying a shared
// set into an account does not exist yet.
import { SHARE_RATE_LIMIT_MSG } from '@/lib/set-share';
import styles from '@/components/setlists/SetLists.module.css';

export function ShareFooter() {
  return (
    <footer className={styles.shareFoot}>
      <a className={styles.secondary} href="/signup" data-testid="share-signup">
        Play along with this set
      </a>
      <p className={styles.status}>Make an account, then add these songs yourself to play along with them.</p>
    </footer>
  );
}

export function ShareRateLimited() {
  return (
    <main className={styles.page}>
      <p className={styles.error} role="status">
        {SHARE_RATE_LIMIT_MSG}
      </p>
    </main>
  );
}
