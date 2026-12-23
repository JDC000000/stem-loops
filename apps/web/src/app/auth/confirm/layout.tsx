// Signed-in chrome for /auth/confirm. See app/account/layout.tsx for why the bar is
// mounted as one small layout per subtree rather than one route group.
import type { Metadata } from 'next';
import SignedInChrome from '@/components/chrome/SignedInChrome';

// A one-time link is not a search result.
export const metadata: Metadata = { robots: { index: false, follow: false } };

// Session-aware, so never prerendered (see app/login/layout.tsx).
export const dynamic = 'force-dynamic';

export default function ConfirmLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SignedInChrome />
      {children}
    </>
  );
}
