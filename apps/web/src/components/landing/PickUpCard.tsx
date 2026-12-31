'use client';

// "Pick up where you left off" on the home page (Jon 2026-12-22, idea 5; lib/pick-up.ts).
// For a returning signed-in player: the last song they opened, the part they play and one Play
// button.
// A SONG STILL BEING MADE comes first (29B QA R2): after Back from the waiting page the card says
// "Your song is being made", its title when known, and "Open it" back to /jobs/<id>, so the same
// song is not sent again. Once it is done the card is the last song, as before.
//
// RENDERS NOTHING until it knows, and nothing at all for:
//   * a signed-out visitor (no session cookie: no request is made, lib/session-hint.ts);
//   * a first visit on this browser (no song ever opened here: no request is made);
//   * a song that is gone or not theirs, and nothing being made (the route answers song: null,
//     making: null);
//   * any error. The home page is then exactly as it was.
// WHERE IT GOES (29C, 12-23; the home page mounts it twice, place="top" and place="below"):
//   * a device that showed the card last time: ABOVE the paste box, in space the landing's boot
//     script reserves before first paint (html.pick-up-expected: this device's flag plus a session
//     cookie), so the card fills a hole that is already there and nothing moves;
//   * anyone else: UNDER the paste box, where its arrival moves nothing a visitor already sees.
// Only one of the two ever renders or asks the server. Signed-out and first-time visitors get no
// reserved space and no jump. If the reserved card turns out to have nothing to show (no song, a
// refusal such as 401/403/5xx, a network error) or takes longer than HOLD_MS, the class comes off
// (the space closes once) and the saved height is cleared, so the next visit holds nothing. On a
// network that is always slower than HOLD_MS, that close (the paste box moves up once) comes back on
// every second visit: the visit after it shows the card below and saves its height again.
// The card's height depends only on the screen width: a one-line title and a one-line artist, each cut
// with an ellipsis, and a facts line that always keeps room for two lines, even when empty.
//
// The page is static and CDN-cached, so all of this happens in the browser after mount.
import { useEffect, useRef, useState } from 'react';
import { SONG_DELETED_EVENT } from '@/lib/song-events';
import { mayBeSignedIn } from '@/lib/session-hint';
import { readLastOpened } from '@/lib/library';
import { readPart, type Part } from '@/lib/play/presets';
import { readResume } from '@/lib/play/resume';
import {
  PICK_UP_EXPECTED_CLASS,
  PICK_UP_SHOWN_KEY,
  localWeekStartMs,
  pickUpCandidates,
  pickUpView,
  type PickUpView,
} from '@/lib/pick-up';

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export type PickUpDeps = {
  cookie: () => string;
  storage: () => KV | null;
  part: () => Part | null;
  fetch: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  now: () => Date;
  /** Did the boot script reserve the space above the paste box (html.pick-up-expected)? */
  expected: () => boolean;
  /** The space turned out not to be needed: close it. */
  release: () => void;
  /** A restored page has a card for the space above the paste box: hold it again. */
  hold?: () => void;
  /** Run fn after ms; returns a cancel. Defaults to setTimeout. */
  after?: (ms: number, fn: () => void) => () => void;
};

/** How long the held space waits for the card before it closes. */
export const HOLD_MS = 3000;
const after = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const browserDeps: PickUpDeps = {
  cookie: () => document.cookie,
  storage: () => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  },
  part: () => readPart(),
  fetch: (url, init) => fetch(url, init),
  now: () => new Date(),
  expected: () => {
    try {
      return document.documentElement.classList.contains(PICK_UP_EXPECTED_CLASS);
    } catch {
      return false;
    }
  },
  release: () => {
    try {
      document.documentElement.classList.remove(PICK_UP_EXPECTED_CLASS);
    } catch {
      /* nothing reserved */
    }
  },
  hold: () => {
    try {
      document.documentElement.classList.add(PICK_UP_EXPECTED_CLASS);
    } catch {
      /* the card stays hidden, as before */
    }
  },
};

/** Remember for the next visit how tall the card was, or 0 for none (read by the boot script). */
function remember(store: KV | null, height: number) {
  try {
    store?.setItem(PICK_UP_SHOWN_KEY, String(Math.max(0, Math.round(height))));
  } catch {
    /* private mode: no reserved space next time, the card goes under the paste box */
  }
}

export type PickUpPlace = 'top' | 'below';

export function PickUpCard({ deps = browserDeps, place }: { deps?: PickUpDeps; place?: PickUpPlace }) {
  const [view, setView] = useState<PickUpView | null>(null);
  const card = useRef<HTMLElement | null>(null);
  // Once shown, its height is what the next visit holds before paint (1 when it can't be measured).
  useEffect(() => {
    if (view) remember(deps.storage(), card.current?.offsetHeight || 1);
  }, [view, deps]);

  useEffect(() => {
    let live = true;
    // With a place, only the instance that matches the reserved space does anything.
    const top = place === 'top';
    const mine = place === undefined || deps.expected() === top;
    if (!mine) return;
    let shown = false;
    let late = false;
    const store = deps.storage();
    // The held space waits HOLD_MS at most: then it closes, the height is forgotten, and a late
    // answer shows nothing this visit (it would move the page).
    const cancel = top
      ? (deps.after ?? after)(HOLD_MS, () => {
          if (shown || !live) return;
          late = true;
          remember(store, 0);
          deps.release();
        })
      : () => {};
    // restored: Back brought this page back from the back/forward cache (pageshow, persisted).
    // React keeps its old state and runs no mount effect, so the card asks again: the song sent
    // just before leaving may now be in the making (29B QA R2). The page is already laid out, so
    // the answer replaces what the card shows, card or none, and the held-space timer is not used;
    // above the paste box the space is held again for a card and closed for none.
    const load = async (restored: boolean) => {
      const store = deps.storage();
      try {
        if (!mayBeSignedIn(deps.cookie)) return;
        const ids = pickUpCandidates(readLastOpened(store));
        if (ids.length === 0) return remember(store, 0);
        const qs = new URLSearchParams({ ids: ids.join(','), since: String(localWeekStartMs(deps.now())) });
        const res = await deps.fetch(`/api/users/me/pick-up?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' });
        if (!res.ok) return remember(store, 0); // a refusal now is likely next time too
        const v = pickUpView(await res.json(), deps.part(), (id) => readResume(id, store));
        if (!v) remember(store, 0);
        if (live && restored) {
          shown = shown || !!v;
          // The top slot is shown only with html.pick-up-expected: hold it again for a card,
          // close it when there is none (no empty hole above the paste box).
          if (top && v) deps.hold?.();
          if (top && !v) deps.release();
          setView(v);
        } else if (live && v && !late) {
          shown = true;
          setView(v);
        }
      } catch {
        // Nothing to show: the home page stays as it is, and no space is held next time.
        remember(store, 0);
      } finally {
        if (!restored) {
          cancel();
          if (top && !shown && live) deps.release();
        }
      }
    };
    void load(false);
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) void load(true);
    };
    window.addEventListener('pageshow', onShow);
    // A song deleted from "Your songs" below may be the one on this card: ask again.
    const onDeleted = () => {
      if (shown) void load(true);
    };
    window.addEventListener(SONG_DELETED_EVENT, onDeleted);
    return () => {
      live = false;
      cancel();
      window.removeEventListener('pageshow', onShow);
      window.removeEventListener(SONG_DELETED_EVENT, onDeleted);
    };
  }, [deps, place]);

  if (!view) return null;
  return (
    <section
      ref={card}
      className="pick-up"
      aria-labelledby="pick-up-h"
      data-testid="pick-up"
      data-state={view.making ? 'making' : 'last'}
    >
      <p className="pick-up-kicker">{view.kicker}</p>
      <h2 id="pick-up-h" className="pick-up-title" data-testid="pick-up-title">
        {view.title}
      </h2>
      <p className="pick-up-artist" data-testid="pick-up-artist">
        {view.artist}
      </p>
      <p className="pick-up-facts">
        {view.place ? (
          <span className="pick-up-place" data-testid="pick-up-place">
            {view.place}
          </span>
        ) : null}
        {view.part ? <span data-testid="pick-up-part">{view.part}</span> : null}
      </p>
      <a className="btn btn-secondary btn-play pick-up-play" href={view.href} data-testid="pick-up-play">
        {view.action}
        <span className="sr-only"> {view.title}</span>
      </a>
    </section>
  );
}
