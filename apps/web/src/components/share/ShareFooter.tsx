// Helpers for both shared pages (/s/<token> and /s/<token>/<item>). Their one action is JoinSet
// (components/set-share/JoinSet.tsx), which brings the set along; the old plain sign-up footer is gone.
import { getUser } from '@/lib/auth/supabase';
import { SHARE_RATE_LIMIT_MSG } from '@/lib/set-share';
import styles from '@/components/setlists/SetLists.module.css';

/** For the pages' `signedIn`: a failed check counts as signed out, which only shows the link. */
export const viewerSignedIn = async (): Promise<boolean> => (await getUser().catch(() => null)) !== null;


export function ShareRateLimited() {
  return (
    <main className={styles.page}>
      <p className={styles.error} role="status">
        {SHARE_RATE_LIMIT_MSG}
      </p>
    </main>
  );
}
