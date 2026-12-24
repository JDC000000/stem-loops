'use client';

// Lets the player open the next song of a set without loading the page anew, so the sound that a
// tap started can go on (lib/play/auto-next.ts). Mounted by app/jobs/[id]/layout.tsx; renders nothing.
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { setInAppGo } from '@/lib/play/auto-next';

export function InAppNext() {
  const router = useRouter();
  useEffect(() => {
    setInAppGo((href) => router.push(href));
    return () => setInAppGo(null);
  }, [router]);
  return null;
}
