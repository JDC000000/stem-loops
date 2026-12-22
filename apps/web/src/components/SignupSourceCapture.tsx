'use client';

// Sign-up source (29B, migration 050). Mounted once in the root layout.
//   • Every page view: keep the FIRST-touch source in localStorage (lib/signup-source.ts).
//   • Once this browser holds a session cookie (lib/session-hint.ts), on whatever page the
//     sign-in lands: send it to POST /api/users/me/signup-source. A final answer (anything but
//     401, 5xx or a network error) sets SIGNUP_SOURCE_SENT_KEY, and this browser never sends
//     again; a 401, 5xx or network error keeps the source for the next page view.
// Renders nothing, sets no cookie, never throws into the page.
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { mayBeSignedIn } from '@/lib/session-hint';
import {
  SIGNUP_SOURCE_KEY,
  SIGNUP_SOURCE_SENT_KEY,
  nextTouch,
  readTouch,
  sourceFromLanding,
} from '@/lib/signup-source';

export default function SignupSourceCapture() {
  const pathname = usePathname() ?? '/';
  useEffect(() => {
    try {
      const ls = window.localStorage;
      if (ls.getItem(SIGNUP_SOURCE_SENT_KEY)) return;
      const now = Date.now();
      const stored = readTouch(ls.getItem(SIGNUP_SOURCE_KEY), now);
      const seen = sourceFromLanding(window.location.search, document.referrer || null, window.location.hostname);
      const next = nextTouch(stored, seen, now);
      if (next) ls.setItem(SIGNUP_SOURCE_KEY, JSON.stringify(next));
      const touch = next ?? stored;
      if (!touch || !mayBeSignedIn()) return;
      void fetch('/api/users/me/signup-source', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: touch.source }),
        credentials: 'same-origin',
      })
        .then((res) => {
          if (res.status === 401 || res.status >= 500) return;
          ls.setItem(SIGNUP_SOURCE_SENT_KEY, '1');
          ls.removeItem(SIGNUP_SOURCE_KEY);
        })
        .catch(() => {});
    } catch {
      // intentional: private mode or a blocked storage must never surface to the user.
    }
  }, [pathname]);
  return null;
}
