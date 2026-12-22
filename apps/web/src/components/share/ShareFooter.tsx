// The end of every shared page. It must not promise that the set comes along: copying a shared
// set into an account does not exist yet.
import { getUser } from '@/lib/auth/supabase';
import { SHARE_RATE_LIMIT_MSG } from '@/lib/set-share';
import styles from '@/components/setlists/SetLists.module.css';

/** For the pages' `signedIn`: a failed check counts as signed out, which only shows the link. */
export const viewerSignedIn = async (): Promise<boolean> => (await getUser().catch(() => null)) !== null;

export function ShareFooter({ signedIn }: { signedIn: boolean }) {
  if (signedIn) return null; // they already have what it offers
  return (
    <footer className={styles.shareFoot}>
      <a className={styles.secondary} href="/signup" data-testid="share-signup">
        Create a free account
      </a>
      <p className={styles.status}>With an account you can add songs of your own and play along with the band.</p>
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
