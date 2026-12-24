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
// PHONE: the switch is >= 44x44 (--h-control) and the row wraps.
import { useState, type CSSProperties } from 'react';
import { buttonBase, secondaryButton } from '@/lib/ui/form-styles';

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

  async function toggle() {
    if (on === null || busy) return;
    setBusy(true);
    setError(null);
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
        setError('Sign in again to change this.');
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
          aria-labelledby="lifecycle-emails-label"
          disabled={on === null || busy}
          onClick={toggle}
          style={switchButton}
        >
          {on === null ? 'Unavailable' : on ? 'Turn off' : 'Turn on'}
        </button>
        {!live && <span data-testid="lifecycle-emails-not-live" style={{ color: 'var(--text-muted)', fontSize: 14 }}>Not sent yet.</span>}
      </div>
      {on === null && <p style={muted}>This setting is not available yet. Try again later.</p>}
      {error && (
        <p role="alert" style={{ ...muted, color: 'var(--status-failed, #f66)' }}>
          {error}
        </p>
      )}
    </div>
  );
}
