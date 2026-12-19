'use client';

// Mounted once, in the root layout, so every page hears another tab's sign-out and clears its own
// per-song mixer memory (#945; lib/auth/sign-out-tabs.ts). Renders nothing.
import { useEffect } from 'react';
import { clearMixerMemoryWhenAnotherTabSignsOut } from '@/lib/auth/sign-out-tabs';

export default function SignOutTabSync() {
  useEffect(() => clearMixerMemoryWhenAnotherTabSignsOut(), []);
  return null;
}
