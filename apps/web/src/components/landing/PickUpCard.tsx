'use client';

// "Pick up where you left off" on the home page (Jon 2026-12-22, idea 5; lib/pick-up.ts).
// For a returning signed-in player: the last song they opened, the part they play, one Play
// button, and this week's minutes when there is at least one.
//
// RENDERS NOTHING until it knows, and nothing at all for:
//   * a signed-out visitor (no session cookie: no request is made, lib/session-hint.ts);
//   * a first visit on this browser (no song ever opened here: no request is made);
//   * a song that is gone, not theirs or not finished (the route answers song: null);
//   * any error. The home page is then exactly as it was.
// No space is reserved, so first-time and signed-out visitors see no jump. A returning player
// sees the card appear once, above the paste box.
//
// The page is static and CDN-cached, so all of this happens in the browser after mount.
import { useEffect, useState } from 'react';
import { mayBeSignedIn } from '@/lib/session-hint';
import { readLastOpened } from '@/lib/library';
import { readPart, type Part } from '@/lib/play/presets';
import { PICK_UP_KICKER, PICK_UP_PLAY, localWeekStartMs, pickUpCandidates, pickUpView, type PickUpView } from '@/lib/pick-up';

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export type PickUpDeps = {
  cookie: () => string;
  storage: () => KV | null;
  part: () => Part | null;
  fetch: (url: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  now: () => Date;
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
};

export function PickUpCard({ deps = browserDeps }: { deps?: PickUpDeps }) {
  const [view, setView] = useState<PickUpView | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        if (!mayBeSignedIn(deps.cookie)) return;
        const ids = pickUpCandidates(readLastOpened(deps.storage()));
        if (ids.length === 0) return;
        const qs = new URLSearchParams({ ids: ids.join(','), since: String(localWeekStartMs(deps.now())) });
        const res = await deps.fetch(`/api/users/me/pick-up?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' });
        if (!res.ok) return;
        const v = pickUpView(await res.json(), deps.part());
        if (live && v) setView(v);
      } catch {
        // Nothing to show: the home page stays as it is.
      }
    })();
    return () => {
      live = false;
    };
  }, [deps]);

  if (!view) return null;
  return (
    <section className="pick-up" aria-labelledby="pick-up-h" data-testid="pick-up">
      <p className="pick-up-kicker">{PICK_UP_KICKER}</p>
      <h2 id="pick-up-h" className="pick-up-title" data-testid="pick-up-title">
        {view.title}
      </h2>
      {view.part || view.minutes ? (
        <p className="pick-up-facts">
          {view.part ? <span data-testid="pick-up-part">{view.part}</span> : null}
          {view.part && view.minutes ? <span aria-hidden="true"> · </span> : null}
          {view.minutes ? <span data-testid="pick-up-minutes">{view.minutes}</span> : null}
        </p>
      ) : null}
      <a className="btn btn-secondary btn-play pick-up-play" href={view.href} data-testid="pick-up-play">
        {PICK_UP_PLAY}
        <span className="sr-only"> {view.title}</span>
      </a>
    </section>
  );
}
