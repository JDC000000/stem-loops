// What this browser holds for the user who is leaving: buffered player edits, a link saved for
// a sign-in round trip, the song history (lib/history.ts), the library's Recent order
// (`sl-last-opened`, lib/library.ts) and custom part names (lib/play/part-names.ts) (#801), per-song speed and transpose and the link in-flight marks (#889) and the cached stem audio
// (lib/play/stem-cache.ts, Q2). Shared by sign-out
// (components/AccountActions.tsx, #486) and account deletion (components/DeleteAccountForm.tsx,
// #659). Each step is best-effort and independent: blocked storage holds nothing, and one
// failure must not skip the next. The httpOnly `sl-history` cookie is cleared by the routes.
import { clearBufferedEdits } from '@/chord/edit-collector';
import { clearPendingLink, clearPendingLinkResidue } from '@/lib/pending-link';
import { clearHistory } from '@/lib/history';
import { LAST_OPENED_KEY } from '@/lib/library';
import { clearAllPartNames } from '@/lib/play/part-names';
import { clearStemCache } from '@/lib/play/stem-cache';

// Per-song player settings, one key per job (#889). The prefixes are duplicated from
// lib/play/stretch.ts (SPEED_KEY_PREFIX) and lib/play/transpose.ts (TRANSPOSE_KEY_PREFIX) so this
// shared sign-out path does not import the audio engine; test/account-actions.test.mjs pins both
// stay equal to the originals.
export const PER_JOB_PLAY_KEY_PREFIXES = ['sl.play.speed.v1.', 'sl.play.transpose.v1.'] as const;

/** Remove every per-song speed and transpose setting. Throws when storage is blocked. */
export function clearPerJobPlaySettings(storage: Pick<Storage, 'length' | 'key' | 'removeItem'>): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null && PER_JOB_PLAY_KEY_PREFIXES.some((p) => k.startsWith(p))) keys.push(k);
  }
  for (const k of keys) storage.removeItem(k);
}

export function forgetLocalUserState(): void {
  try {
    clearBufferedEdits();
  } catch {
    /* best-effort */
  }
  try {
    clearPendingLink(window.localStorage);
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    clearPendingLinkResidue(window.localStorage);
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    clearPerJobPlaySettings(window.localStorage);
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    clearHistory();
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    window.localStorage.removeItem(LAST_OPENED_KEY);
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    clearAllPartNames(window.localStorage);
  } catch {
    /* blocked storage holds nothing */
  }
  // The on-device stem audio (Q2, lib/play/stem-cache.ts). Asynchronous and never rejects; it is
  // started here, synchronously, so sign-out's form submit is not held. If a navigation cuts it
  // short, the next load by anyone else sweeps the leaving user's scope (stem-cache.ts header).
  void clearStemCache();
}
