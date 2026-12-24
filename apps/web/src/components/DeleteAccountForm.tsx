'use client';

// Type-to-confirm account deletion. The submit button stays disabled until
// the typed text equals the user's own email. The server re-checks.
//
// Deleting needs a sign-in from the last 15 minutes. Without one (known when the page loads, or
// when the server says so) a "Sign in again" button takes the form's place. It ends this browser's
// session first: /login sends a browser that still has a session straight back here.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createBrowserClient } from '@/lib/auth/supabase';
import { DELETE_SIGN_IN_MESSAGE, RECENT_SIGN_IN_REQUIRED } from '@/lib/auth/password-change-gate';
import { forgetAccountStateOnInvoluntarySignOut, forgetLocalUserState } from '@/lib/forget-local-state';
import { fieldStyle, buttonBase, secondaryEmphasisButton } from '@/lib/ui/form-styles';

const input = fieldStyle;

export default function DeleteAccountForm({ email, signInFirst = false }: { email: string; signInFirst?: boolean }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [refused, setRefused] = useState(false);
  const againRef = useRef<HTMLButtonElement>(null);
  // The refusal removes the form, and with it the focused button.
  useEffect(() => {
    if (refused) againRef.current?.focus();
  }, [refused]);

  const matches = typed.trim().toLowerCase() === email.trim().toLowerCase();

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/users/me', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm_email: typed.trim() }),
      });
      if (res.status !== 204) {
        const body = await res.json().catch(() => ({}));
        if (body?.code === RECENT_SIGN_IN_REQUIRED) {
          setRefused(true);
          setBusy(false);
          return;
        }
        setError(
          typeof body?.error === 'string'
            ? body.error
            : "We couldn't delete your account. Please try again.",
        );
        setBusy(false);
        return;
      }
      // Auth user is gone: drop what this browser holds for it (buffered chord edits, so they
      // can't be flushed under the next user's session, security audit §3 M3; a saved link; the
      // song history, #659). Same clear as sign-out; it never throws. The route has expired the
      // httpOnly sl-history cookie.
      try {
        forgetLocalUserState();
      } catch {
        /* non-fatal; every step is best-effort anyway */
      }
      try {
        await createBrowserClient().auth.signOut({ scope: 'local' });
      } catch {
        /* cookies are invalid server-side anyway */
      }
      window.location.assign('/?flash=account_deleted');
    } catch {
      setError("We couldn't delete your account. Please try again.");
      setBusy(false);
    }
  }

  async function signInAgain() {
    try {
      forgetAccountStateOnInvoluntarySignOut();
    } catch {
      /* best-effort, as in /login */
    }
    try {
      await createBrowserClient().auth.signOut({ scope: 'local' });
    } catch {
      /* /login then sends the browser back here, and the button is still here */
    }
    window.location.assign('/login?return_to=/account/delete');
  }

  if (signInFirst || refused) {
    return (
      <div data-testid="delete-sign-in-again" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p id="delete-sign-in-note" role={refused ? 'alert' : 'note'} style={{ color: 'var(--text-primary)', margin: 0 }}>
          {DELETE_SIGN_IN_MESSAGE} You will come back to this page.
        </p>
        <button ref={againRef} type="button" onClick={signInAgain} aria-describedby="delete-sign-in-note"
          style={{ ...buttonBase, ...secondaryEmphasisButton }}>
          Sign in again
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, color: 'var(--text-secondary)', fontSize: 14 }}>
        Type your email address <strong style={{ overflowWrap: 'anywhere' }}>{email}</strong> to confirm
        <input
          type="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          style={input}
        />
      </label>
      <button
        type="submit"
        disabled={!matches || busy}
        style={{
          ...buttonBase,
          // the failed red from the token file, not an off-palette red (brand book M23):
          // #0d0d0d on #ff5f5f is 6.53:1 (white on it would be 2.98:1)
          border: 'none',
          background: 'var(--status-failed)',
          color: 'var(--text-inverse)',
          cursor: !matches || busy ? 'not-allowed' : 'pointer',
          opacity: !matches || busy ? 0.5 : 1,
          boxSizing: 'border-box',
        }}
      >
        {busy ? 'Deleting…' : 'Permanently delete my account'}
      </button>
      {error && (
        <p role="alert" style={{ color: 'var(--status-failed, #f66)', margin: 0, fontSize: 14 }}>
          {error}
        </p>
      )}
    </form>
  );
}
