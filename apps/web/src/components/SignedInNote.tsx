'use client';

// "Signed in as <email>. Not you? Sign out", shown once on the page a one-time email link lands
// on (lib/auth/signed-in-note.ts). Mounted once in the root layout, so it shows wherever the link
// was going.
//
// The cookie is cleared before anything else, so a refresh, another tab or a later page never
// shows it again. The email is asked of /api/auth/me (the server session); nothing in the URL or
// the cookie names an account. No session, or any failure: nothing is shown.
//
// Sign out is the same plain form POST as on /account (components/AccountActions.tsx).

import { useEffect, useState } from 'react';
import { forgetLocalUserState } from '@/lib/forget-local-state';
import { hasSignedInNote, SIGNED_IN_NOTE_COOKIE } from '@/lib/auth/signed-in-note';
import { textButton } from '@/lib/ui/form-styles';

export default function SignedInNote() {
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    try {
      if (!hasSignedInNote(document.cookie)) return;
      document.cookie = `${SIGNED_IN_NOTE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
    } catch {
      return;
    }
    fetch('/api/auth/me', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((user: { email?: unknown } | null) => {
        if (typeof user?.email === 'string') setEmail(user.email);
      })
      .catch(() => { /* the note is a courtesy: nothing shown */ });
  }, []);

  if (!email) return null;
  return (
    <div
      role="status"
      data-testid="signed-in-note"
      style={{
        position: 'fixed', top: 'calc(12px + env(safe-area-inset-top, 0px))', left: '50%', transform: 'translateX(-50%)',
        maxWidth: 'calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))', padding: '6px 8px 6px 16px', borderRadius: 'var(--radius-md)', zIndex: 1000,
        background: 'var(--bg-card, #151515)', color: 'var(--text-primary)',
        border: '1px solid var(--border-default, #444)', fontSize: 14,
        display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center',
      }}
    >
      <span style={{ overflowWrap: 'anywhere' }}>Signed in as {email}.</span>
      <form method="post" action="/api/auth/signout" onSubmit={forgetLocalUserState} style={{ margin: 0 }}>
        <button type="submit" style={{ ...textButton, fontSize: 14 }}>Not you? Sign out</button>
      </form>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => setEmail(null)}
        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', minHeight: 'var(--touch-min)', minWidth: 'var(--touch-min)' }}
      >
        ×
      </button>
    </div>
  );
}
