// What this browser holds for the user who is leaving: buffered player edits, a link saved for
// a sign-in round trip, the song history (lib/history.ts), the library's Recent order
// (`sl-last-opened`, lib/library.ts), where each song was left (lib/play/resume.ts) and custom part names (lib/play/part-names.ts) (#801), per-song speed and transpose and the link in-flight marks (#889) and the cached stem audio
// (lib/play/stem-cache.ts, Q2), and the per-song mixer memory in sessionStorage (#934). Each step is
// best-effort and independent: blocked storage holds nothing, and one failure must not skip the
// next. The httpOnly `sl-history` cookie is cleared by the routes.
//
// Two paths (#945, Jon 2026-12-14):
//   - forgetLocalUserState: the CHOSEN sign-out (the Sign out button, components/AccountActions.tsx,
//     #486) and account deletion (components/DeleteAccountForm.tsx, #659). Clears everything:
//     the account-linked state AND the device-only data.
//   - forgetAccountStateOnInvoluntarySignOut: the SIGNED_OUT auth event on /login
//     (components/LoginForm.tsx), which supabase-js emits when a session dies (refresh token
//     revoked or rejected), usually just before the person signs straight back in. Clears the
//     account-linked state only and KEEPS the device-only data.
// Account-linked (both paths): the saved link and its in-flight marks and claim token, the
// anonymous song history, the Recent order, where each song was left, per-song speed/transpose, the stem cache and this
// tab's mixer memory. Device-only (chosen sign-out only): custom part names (with those not yet sent to
// the account) and unsent buffered chord edits (every bucket). Both paths tell the other open tabs to clear their mixer memory
// (lib/auth/sign-out-tabs.ts).
import { clearBufferedEdits } from '@/chord/edit-collector';
import { clearPendingLink, clearPendingLinkResidue } from '@/lib/pending-link';
import { clearHistory } from '@/lib/history';
import { LAST_OPENED_KEY } from '@/lib/library';
import { clearAllPartNames } from '@/lib/play/part-names';
import { RESUME_KEY } from '@/lib/play/resume';
import { clearStemCache } from '@/lib/play/stem-cache';
import { announceSignOutToOtherTabs, clearMixerMemory } from '@/lib/auth/sign-out-tabs';

// The mixer prefix and its clear live in lib/auth/sign-out-tabs.ts (the other-tab listener needs
// them without this module's imports); re-exported for the existing callers and tests.
export { MIXER_MEMORY_KEY_PREFIX, clearMixerMemory } from '@/lib/auth/sign-out-tabs';

// Per-song player settings, one key per job (#889). The prefixes are duplicated from
// lib/play/stretch.ts (SPEED_KEY_PREFIX) and lib/play/transpose.ts (TRANSPOSE_KEY_PREFIX) so this
// shared sign-out path does not import the audio engine; test/account-actions.test.mjs pins both
// stay equal to the originals.
export const PER_JOB_PLAY_KEY_PREFIXES = ['sl.play.speed.v1.', 'sl.play.transpose.v1.'] as const;

type ScannableStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>;

// Keys are collected before removing (removing shifts the indexes). Throws when storage is blocked.
function removeKeysWithPrefixes(storage: ScannableStorage, prefixes: readonly string[]): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null && prefixes.some((p) => k.startsWith(p))) keys.push(k);
  }
  for (const k of keys) storage.removeItem(k);
}

/** Remove every per-song speed and transpose setting. Throws when storage is blocked. */
export function clearPerJobPlaySettings(storage: ScannableStorage): void {
  removeKeysWithPrefixes(storage, PER_JOB_PLAY_KEY_PREFIXES);
}

/** Account-linked state: cleared by every sign-out, chosen or involuntary. */
function clearAccountLinkedState(): void {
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
    window.localStorage.removeItem(RESUME_KEY);
  } catch {
    /* blocked storage holds nothing */
  }
  try {
    clearMixerMemory(window.sessionStorage);
  } catch {
    /* blocked storage holds nothing */
  }
  // The on-device stem audio (Q2, lib/play/stem-cache.ts). Asynchronous and never rejects; it is
  // started here, synchronously, so sign-out's form submit is not held. If a navigation cuts it
  // short, the next load by anyone else sweeps the leaving user's scope (stem-cache.ts header).
  void clearStemCache();
}

/** Device-only data: cleared by the chosen sign-out and account deletion, kept on an involuntary one. */
function clearDeviceOnlyState(): void {
  try {
    clearBufferedEdits();
  } catch {
    /* best-effort */
  }
  try {
    clearAllPartNames(window.localStorage);
  } catch {
    /* blocked storage holds nothing */
  }
}

/** The chosen sign-out (Sign out button) and account deletion: everything. Never throws. */
export function forgetLocalUserState(): void {
  clearDeviceOnlyState();
  clearAccountLinkedState();
  announceSignOutToOtherTabs();
}

/**
 * The involuntary sign-out (SIGNED_OUT from a dead session on /login, #945): account-linked state
 * only; custom part names and unsent buffered chord edits stay on this device. Never throws.
 */
export function forgetAccountStateOnInvoluntarySignOut(): void {
  clearAccountLinkedState();
  announceSignOutToOtherTabs();
}
