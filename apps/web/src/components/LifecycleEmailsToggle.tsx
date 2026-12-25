'use client';

// /account#emails: "Song emails: on/off" (29B, migration 052).
//
// The lifecycle emails ("Your song is ready", the Free welcome) link here. One switch; tapping
// it sends PATCH /api/users/me/lifecycle-emails { on } (signed in, same-origin) and shows the
// state the server stored, never an optimistic guess: the switch moves only on a 200.
// `initial` comes from the server (lib/emails/lifecycle-optout.ts readLifecycleEmailsSetting);
// 'unavailable' (migration 052 not applied, or the read failed) shows a disabled switch and a
// plain note, so the page never claims a state it does not know.
// `live` is LIFECYCLE_EMAILS_LIVE (lib/emails/lifecycle.ts), passed by the Account page: while it
// is false a short "Not sent yet." says so, so no one waits for one.
//
// R3 (Jon 2026-12-24, "the song email switch kept"): the setting is one short line on Account, its
// state, the switch and that note in one row. Only the markup is shorter: the PATCH, the
// server-confirmed state and the unavailable and error lines are as before.
//
// 29B round 2 B-Q7: a 401 (the session ended with the page open) says "Sign in again to change
// this." with "Sign in again" a link to sign-in that comes back to this switch.
//
// QA round 3 F6 (29C): the switch's name is the label AND its own visible text ("Song emails: On
// Turn off"), so a voice-control user who says "click Turn off" finds it (WCAG 2.5.3).
//
// PHONE: the switch is >= 44x44 (--h-control) and the row wraps.
import { useState, type CSSProperties } from 'react';
import { buttonBase, secondaryButton } from '@/lib/ui/form-styles';

/** Sign-in, then back to this switch on Account. '#emails' is lib/emails/lifecycle-optout.ts
 *  LIFECYCLE_EMAILS_SECTION_ID, written out: that module reads the database, so a client component
 *  must not import it (test/emails-unsubscribe.test.mjs checks the two agree). */
export const LIFECYCLE_EMAILS_SIGN_IN_HREF = `/login?return_to=${encodeURIComponent('/account#emails')}`;

export type LifecycleEmailsInitial = 'on' | 'off' | 'unavailable';

const row: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 };
const switchButton: CSSProperties = {
  ...buttonBase,
  ...secondaryButton,
  width: 'auto',
  minWidth: 'var(--h-control)',
  fontSize: 14,
};
const muted: CSSProperties = { color: 'var(--text-muted)', fontSize: 14, margin: '8px 0 0' };

export default function LifecycleEmailsToggle({ initial, live = false }: { initial: LifecycleEmailsInitial; live?: boolean }) {
  const [on, setOn] = useState<boolean | null>(initial === 'unavailable' ? null : initial === 'on');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);

  async function toggle() {
    if (on === null || busy) return;
    setBusy(true);
    setError(null);
    setSignedOut(false);
    try {
      const res = await fetch('/api/users/me/lifecycle-emails', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ on: !on }),
      });
      const body = (await res.json().catch(() => null)) as { on?: unknown; error?: unknown } | null;
      if (res.status === 200 && typeof body?.on === 'boolean') {
        setOn(body.on);
      } else if (res.status === 401) {
        setSignedOut(true);
      } else {
        setError(typeof body?.error === 'string' ? body.error : 'Not saved. Try again.');
      }
    } catch {
      setError('Not saved. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const state = on === null ? null : on ? 'On' : 'Off';
  return (
    <div data-testid="lifecycle-emails">
      <div style={row}>
        <span id="lifecycle-emails-label" style={{ color: 'var(--text-primary)' }}>
          Song emails:{' '}
          <strong data-testid="lifecycle-emails-state">{state ?? 'not available yet'}</strong>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={on === true}
          id="lifecycle-emails-switch"
          aria-labelledby="lifecycle-emails-label lifecycle-emails-switch"
          disabled={on === null || busy}
          onClick={toggle}
          style={switchButton}
        >
          {on === null ? 'Unavailable' : on ? 'Turn off' : 'Turn on'}
        </button>
        {!live && <span data-testid="lifecycle-emails-not-live" style={{ color: 'var(--text-muted)', fontSize: 14 }}>Not sent yet.</span>}
      </div>
      {on === null && <p style={muted}>This setting is not available yet. Try again later.</p>}
      {signedOut && (
        <p role="alert" style={{ ...muted, color: 'var(--status-failed, #f66)' }}>
          <a href={LIFECYCLE_EMAILS_SIGN_IN_HREF} data-testid="lifecycle-emails-sign-in" style={{ color: 'inherit' }}>
            Sign in again
          </a>{' '}
          to change this.
        </p>
      )}
      {error && (
        <p role="alert" style={{ ...muted, color: 'var(--status-failed, #f66)' }}>
          {error}
        </p>
      )}
    </div>
  );
}
