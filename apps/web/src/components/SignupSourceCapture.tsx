'use client';

// Sign-up source (29B, migration 050). Mounted once in the root layout.
//   • Every page view: keep the FIRST-touch source in localStorage (lib/signup-source.ts).
//   • On a signed-in page (/history, /account, /sets): send it once to
//     POST /api/users/me/signup-source, then forget it. A 401 keeps it for the next try.
// Renders nothing, sets no cookie, never throws into the page.
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import {
  SIGNUP_SOURCE_KEY,
  isSignedInArea,
  nextTouch,
  readTouch,
  sourceFromLanding,
} from '@/lib/signup-source';

export default function SignupSourceCapture() {
  const pathname = usePathname() ?? '/';
  useEffect(() => {
    try {
      const now = Date.now();
      const stored = readTouch(window.localStorage.getItem(SIGNUP_SOURCE_KEY), now);
      const seen = sourceFromLanding(window.location.search, document.referrer || null, window.location.hostname);
      const next = nextTouch(stored, seen, now);
      if (next) window.localStorage.setItem(SIGNUP_SOURCE_KEY, JSON.stringify(next));
      const touch = next ?? stored;
      if (!touch || !isSignedInArea(pathname)) return;
      void fetch('/api/users/me/signup-source', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: touch.source }),
        credentials: 'same-origin',
      })
        .then((res) => {
          if (res.status !== 401 && res.status < 500) window.localStorage.removeItem(SIGNUP_SOURCE_KEY);
        })
        .catch(() => {});
    } catch {
      // intentional: private mode or a blocked storage must never surface to the user.
    }
  }, [pathname]);
  return null;
}
