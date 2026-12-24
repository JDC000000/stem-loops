'use client';

import * as Sentry from '@sentry/nextjs';
import { useEffect } from 'react';

// Route error boundary. NEVER renders the raw error, its message, digest or any stack trace (PRD §6.1).
// In production React only console.errors an error a boundary caught and the browser Sentry config has
// no console capture, so report it here. Sentry.captureException is a no-op if no DSN is configured.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <main style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 560 }}>
      <p role="alert" style={{ color: 'var(--text-primary)', fontSize: 18, margin: 0 }}>
        Something went wrong on our end. We&apos;ve logged it — please try again.
      </p>
      <button
        onClick={reset}
        className="jp-primary"
        style={{
          alignSelf: 'flex-start', minHeight: 48, padding: '0 24px', fontSize: 16, fontWeight: 600,
          border: 'none', borderRadius: 'var(--radius-md)', cursor: 'pointer',
        }}
      >
        Try again
      </button>
      {/* a way out if trying again fails too (the same back link as the job pages) */}
      <a href="/" className="jp-back" style={{ alignSelf: 'flex-start', fontSize: 'var(--text-md)', color: 'var(--text-secondary)', textDecoration: 'underline', textUnderlineOffset: 4 }}>
        Start a new song →
      </a>
    </main>
  );
}
