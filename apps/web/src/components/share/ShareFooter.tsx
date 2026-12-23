// Helpers for both shared pages (/s/<token> and /s/<token>/<item>). Their one action is JoinSet
// (components/set-share/JoinSet.tsx), which brings the set along; the old plain sign-up footer is gone.
import { getUser } from '@/lib/auth/supabase';
import { SHARE_RATE_LIMIT_MSG, type SharedViewer } from '@/lib/set-share';
import { getSharedViewer } from '@/lib/set-share-join-server';
import styles from '@/components/setlists/SetLists.module.css';

/**
 * Who is looking, for JoinSet: only what is about themselves. A failed sign-in check counts as
 * signed out, and a failed look-up (their set, their seat) as neither owner nor member: the page
 * is for reading, and the join route decides again on a tap. Signed out, no query runs; `full` came with the set. Someone who joined before and
 * deleted their copy keeps their seat, so for them the set is not full (the join route agrees).
 */
export async function sharedViewer(token: string, full: boolean): Promise<{ signedIn: boolean; mine: SharedViewer['mine']; full: boolean }> {
  const user = await getUser().catch(() => null);
  if (!user) return { signedIn: false, mine: null, full };
  const { mine, seat } = await getSharedViewer(user.user_id, token).catch((e: unknown) => {
    console.error('sharedViewer: look-up failed', e instanceof Error ? e.name : typeof e);
    return { mine: null, seat: false };
  });
  return { signedIn: true, mine, full: full && !seat };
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
