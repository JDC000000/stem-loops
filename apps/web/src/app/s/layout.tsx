// /s/<token>: a set list someone shared. Public, no sign-in, never indexed. The token is the
// page's only credential: middleware.ts sends Referrer-Policy: no-referrer, X-Robots-Tag and
// no-store on every /s/ page (404s too; not paths ending in an image suffix, which match no page), and these meta tags say the same.
import type { Metadata } from 'next';
import SignedInChrome from '@/components/chrome/SignedInChrome';

export const metadata: Metadata = {
  title: 'Shared set',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};
// The bar is session-aware (it works signed out too): never prerendered.
export const dynamic = 'force-dynamic';

export default function ShareLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SignedInChrome />
      {children}
    </>
  );
}
