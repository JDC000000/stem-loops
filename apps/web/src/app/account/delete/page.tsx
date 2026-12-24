import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/supabase';
import { hasRecentSignIn } from '@/lib/auth/password-change';
import DeleteAccountForm from '@/components/DeleteAccountForm';

export const metadata: Metadata = { title: 'Delete account' };
export const dynamic = 'force-dynamic';

export default async function DeleteAccountPage() {
  // Auth is enforced per-route (middleware only refreshes cookies).
  const user = await getUser();
  if (!user) redirect('/login?return_to=/account/delete');
  // The same check DELETE /api/users/me makes; here it only decides which control is shown.
  const recent = await hasRecentSignIn();

  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: '24px 16px', maxWidth: 560, margin: '0 auto', boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Delete account</h1>
      <p style={{ color: 'var(--text-secondary)' }}>
        This permanently deletes your stem-loops account. It cannot be undone.
      </p>
      <p style={{ color: 'var(--text-primary)', marginBottom: 4 }}>What will be deleted:</p>
      <ul style={{ color: 'var(--text-secondary)', marginTop: 0, paddingLeft: 20, lineHeight: 1.6 }}>
        <li>Your sign-in account (email, password and Google sign-in)</li>
        <li>Your song library</li>
        <li>Your set lists. Any link you shared to one stops working.</li>
        <li>Any chord corrections you saved</li>
        <li>Your remaining credit balance. Unused credits are not refunded.</li>
        <li>Any active subscription, which is cancelled immediately</li>
      </ul>
      <p style={{ color: 'var(--text-primary)', marginBottom: 4 }}>What is kept:</p>
      <ul style={{ color: 'var(--text-secondary)', marginTop: 0, paddingLeft: 20, lineHeight: 1.6 }}>
        <li>
          Copies of your set lists that other people saved. They keep the song names but lose the chords that came from
          your songs.
        </li>
        <li>
          A shell of any job that charged a credit, so purchases and credits stay accounted for. Your file names,
          your links and your audio are gone from it.
        </li>
        <li>
          Counters and diagnostics, including play activity, which is no longer linked to you, and the record that a
          payment was attempted or refunded. They hold no audio, no file names and no links.
        </li>
      </ul>
      <p style={{ color: 'var(--text-secondary)' }}>
        The <a href="/privacy">privacy notice</a> sets out exactly what each of those keeps.
      </p>
      <DeleteAccountForm email={user.email} signInFirst={!recent} />
      <p style={{ marginTop: 16, fontSize: 14 }}>
        <a href="/account" style={{ color: 'var(--text-muted)' }}>Cancel and go back</a>
      </p>
    </main>
  );
}
