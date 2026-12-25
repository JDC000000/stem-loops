'use client';

// Beside "Continue with Google": inside a social app's own browser that button may be refused, so say
// where it works. Email sign-in works there. Not in the server's HTML: only the browser knows.
import { useSyncExternalStore } from 'react';
import { isInAppBrowser } from '@/lib/in-app-browser';

const never = () => () => {};

export function InAppBrowserNote() {
  const inApp = useSyncExternalStore(never, () => isInAppBrowser(navigator.userAgent), () => false);
  if (!inApp) return null;
  return (
    <p data-testid="login-in-app" style={{ margin: 0, fontSize: 14, color: 'var(--text-secondary)' }}>
      Google sign-in may not work inside this app. Open this page in Safari or Chrome, or use email instead.
    </p>
  );
}
