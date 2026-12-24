// The mixer's order, and whether the player has set this song's mix themselves.
// Pure: no DOM, no engine. Pinned by test/play-mix-parts.test.mjs.

import type { StemName } from './types';

/** The parts in the order every list of them uses: what people play first, then the rest. */
export const MIX_ORDER: readonly StemName[] = ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other'];

type SessionKV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

/** The session store, or null where it is missing or throws (private mode, sandboxed frame). */
function sessionStore(scope: unknown): SessionKV | null {
  try {
    const s = (scope as { sessionStorage?: SessionKV } | null | undefined)?.sessionStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

// Starts like the mix's own key, so signing out clears both (lib/auth/sign-out-tabs.ts).
const mixTouchedKey = (jobId: string) => `sl.play.mixer.touched.${jobId}`;

/** Has the player set this song's mix in this tab? Every part on again counts too. Never throws. */
export function readMixTouched(jobId: string, scope: unknown = globalThis): boolean {
  try {
    return sessionStore(scope)?.getItem(mixTouchedKey(jobId)) === '1';
  } catch {
    return false;
  }
}

export function writeMixTouched(jobId: string, scope: unknown = globalThis): void {
  try {
    sessionStore(scope)?.setItem(mixTouchedKey(jobId), '1');
  } catch {
    /* storage full or blocked */
  }
}
