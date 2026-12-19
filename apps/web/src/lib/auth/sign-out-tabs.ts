// Sign-out reaches the other open tabs of this browser (#945).
//
// The per-song mixer memory (`sl.play.mixer.*`) lives in sessionStorage, which is per tab, and the
// Sign out button is a form POST, so no auth event reaches another open tab: it kept the leaving
// user's mixer memory (job ids included) until it closed. Now every sign-out path in
// lib/forget-local-state.ts (the Sign out button, account delete and the involuntary SIGNED_OUT on
// /login) calls announceSignOutToOtherTabs(), and every page listens through
// components/SignOutTabSync.tsx (mounted once in app/layout.tsx): a tab that hears it clears its
// own `sl.play.mixer.*` keys and nothing else.
//
// Transport: a BroadcastChannel; where BroadcastChannel is missing (or throws), a localStorage
// `storage` event (set, then remove, a key no one reads). The storage event is never delivered to
// the tab that wrote it, and a channel never hears its own post, so neither path loops.
//
// This module imports nothing: it is in the root layout's bundle on every page.

// Per-song mixer memory (Story 2.7), sessionStorage, one key per job and version (#934). The prefix
// is duplicated from components/play/Mixer.tsx (mixerMemoryKey) so the shared sign-out path does
// not import the player; it stops at the version so every version's keys go.
// test/account-actions.test.mjs pins it to mixerMemoryKey.
export const MIXER_MEMORY_KEY_PREFIX = 'sl.play.mixer.';

/** The BroadcastChannel name, and the localStorage key of the `storage`-event fallback. */
export const SIGN_OUT_CHANNEL = 'sl.signOut.v1';
export const SIGN_OUT_STORAGE_KEY = 'sl.signOut.v1';
/** The one message: "clear your mixer memory". Anything else on the channel is ignored. */
export const CLEAR_MIXER_MEMORY_MESSAGE = 'clear-mixer-memory';

type ScannableStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>;

/**
 * Remove every per-song mixer memory (pass sessionStorage). Keys are collected before removing
 * (removing shifts the indexes); a key whose removal throws does not stop the others. Throws only
 * when the storage cannot be read at all (blocked).
 */
export function clearMixerMemory(storage: ScannableStorage): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null && k.startsWith(MIXER_MEMORY_KEY_PREFIX)) keys.push(k);
  }
  for (const k of keys) {
    try {
      storage.removeItem(k);
    } catch {
      /* the next key still goes */
    }
  }
}

type TabWindow = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  readonly localStorage: Storage;
  readonly sessionStorage: Storage;
  readonly BroadcastChannel?: typeof BroadcastChannel;
};

const channelCtor = (win: TabWindow): typeof BroadcastChannel | null =>
  typeof win.BroadcastChannel === 'function' ? win.BroadcastChannel : null;

// Read inside each function's try, never as a default parameter: with no `window` (server render,
// node) a default parameter would throw before any try runs.
const currentWindow = (): TabWindow => window;

/** Tell the other open tabs of this browser to clear their mixer memory. Never throws. */
export function announceSignOutToOtherTabs(given?: TabWindow): void {
  let win: TabWindow;
  try {
    win = given ?? currentWindow();
  } catch {
    return;
  }
  try {
    const Channel = channelCtor(win);
    if (Channel) {
      const ch = new Channel(SIGN_OUT_CHANNEL);
      try {
        ch.postMessage(CLEAR_MIXER_MEMORY_MESSAGE);
      } finally {
        ch.close();
      }
      return;
    }
  } catch {
    /* fall back to the storage event */
  }
  try {
    // A fresh value each time: setting the value a key already holds fires no event. Removed at
    // once (a second event, newValue null, which the listener ignores) so nothing lingers.
    win.localStorage.setItem(SIGN_OUT_STORAGE_KEY, `${Date.now()}:${Math.random()}`);
    win.localStorage.removeItem(SIGN_OUT_STORAGE_KEY);
  } catch {
    /* blocked storage: no other tab can be told */
  }
}

/**
 * Listen for another tab's sign-out and clear this tab's mixer memory (sessionStorage
 * `sl.play.mixer.*` only). Returns the unsubscribe. Never throws.
 */
export function clearMixerMemoryWhenAnotherTabSignsOut(given?: TabWindow): () => void {
  let win: TabWindow;
  try {
    win = given ?? currentWindow();
  } catch {
    return () => {};
  }
  const clear = () => {
    try {
      clearMixerMemory(win.sessionStorage);
    } catch {
      /* blocked sessionStorage holds nothing */
    }
  };
  const stops: Array<() => void> = [];
  try {
    const Channel = channelCtor(win);
    if (Channel) {
      const ch = new Channel(SIGN_OUT_CHANNEL);
      ch.onmessage = (e: MessageEvent) => {
        if (e.data === CLEAR_MIXER_MEMORY_MESSAGE) clear();
      };
      stops.push(() => ch.close());
    }
  } catch {
    /* the storage event below still works */
  }
  // Always listened to: a sender whose BroadcastChannel threw falls back to this.
  const onStorage = (e: StorageEvent) => {
    if (e.key === SIGN_OUT_STORAGE_KEY && e.newValue !== null) clear();
  };
  try {
    win.addEventListener('storage', onStorage);
    stops.push(() => win.removeEventListener('storage', onStorage));
  } catch {
    /* nothing to listen with */
  }
  return () => {
    for (const stop of stops) {
      try {
        stop();
      } catch {
        /* already closed */
      }
    }
  };
}
