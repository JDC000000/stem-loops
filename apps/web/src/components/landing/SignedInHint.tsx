'use client';

// html.signed-in-hint for a visitor who comes home by a link inside the app. The landing layout's boot
// script sets it before first paint on a full load, but the browser does not run an inline script that
// React puts in the page, so from a song's page the signed-out home page would show. This runs before
// that paint. A hint only (lib/session-hint.ts): no auth decision rests on it.
import { useEffect, useLayoutEffect } from 'react';
import { hasSessionCookie } from '@/lib/session-hint';

export function SignedInHint() {
  // On the server useLayoutEffect only warns.
  const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;
  useBeforePaint(() => {
    try {
      // Both ways: someone who signed out inside the app gets the visitor's page back.
      document.documentElement.classList.toggle('signed-in-hint', hasSessionCookie(document.cookie));
    } catch {
      /* cookies cannot be read: the page stays as it is */
    }
  }, []);
  return null;
}
