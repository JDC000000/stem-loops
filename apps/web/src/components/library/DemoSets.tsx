'use client';

// The four demo sets on /history (lib/demo-sets.ts; 29C design v0.1): each card is one control.
// Signed in, a tap puts a copy in the account (or finds the one already there) and opens it.
// Signed out, the card is a link to sign up that comes back here with ?open=<slug>, and the set they
// picked opens by itself. Only in the browser that tapped the card, within the hour: an address
// with ?open= that was passed on opens nothing. Signed in, it brings that card into view, one tap away.
import { useEffect, useRef, useState } from 'react';
import { markJoin, takeJoinMark } from '@/components/set-share/set-share-ui';
import {
  DEMO_SETS, DEMO_SET_COPY, PICKED_SET_PARAM, demoSetApi, demoSetBySlug, demoSetSignup, type DemoSet, type OpenDemoSetResponse,
} from '@/lib/demo-sets';
import { setHref } from '@/lib/set-lists';
import styles from './DemoSets.module.css';

export const DEMO_SETS_NOTE = 'Chords open right away. These songs don’t count toward your monthly songs.';
export const DEMO_SETS_NOTE_SIGNED_OUT = 'Open one with a free account. Chords open right away. These songs don’t count toward your monthly songs.';

/** With this many songs of your own the demo sets are one line, opened by a tap. */
export const DEMO_SETS_FOLD_FROM = 5;

export interface DemoSetsProps {
  readonly signedIn: boolean;
  /** The three demo songs are listed just above. */
  readonly afterStarters?: boolean;
  /** One line until tapped (DEMO_SETS_FOLD_FROM). */
  readonly folded?: boolean;
  readonly go?: (href: string) => void;
}

/** Back from sign-up with a set picked: its card must be on screen. */
const hasPick = (): boolean => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has(PICKED_SET_PARAM);

/** The shared sets' one-time mark (30B), under a key no share token can have. */
const pickMark = (set: DemoSet): string => `demo-set:${set.slug}`;

const navigate = (href: string) => window.location.assign(href);

export function DemoSets({ signedIn, afterStarters = false, folded = false, go = navigate }: DemoSetsProps) {
  const [unfolded, setUnfolded] = useState(hasPick);
  const shown = !folded || unfolded;
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<{ slug: string; message: string } | null>(null);
  const busy = useRef(false);
  // Back from the set (bfcache): the cards are live again.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      busy.current = false;
      setOpening(null);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const open = async (set: DemoSet, byItself = false) => {
    if (busy.current) return; // one request, however fast the taps
    busy.current = true;
    setOpening(set.slug);
    setError(null);
    let leaving = false;
    try {
      const res = await fetch(demoSetApi(set.slug), { method: 'POST', cache: 'no-store' });
      if (res.status === 401) {
        leaving = true; // the session ended while the page was open
        if (!byItself) markJoin(pickMark(set)); // a tap only: an opening by itself must not go round again
        return go(demoSetSignup(set));
      }
      const body = (await res.json().catch(() => null)) as (Partial<OpenDemoSetResponse> & { message?: string }) | null;
      if (res.ok && body?.set) {
        leaving = true; // navigation has started: stay busy until the page goes
        return go(setHref(body.set.id));
      }
      setError({ slug: set.slug, message: body?.message || DEMO_SET_COPY.INTERNAL_ERROR });
    } catch {
      setError({ slug: set.slug, message: DEMO_SET_COPY.INTERNAL_ERROR });
    } finally {
      if (!leaving) {
        busy.current = false;
        setOpening(null);
      }
    }
  };

  // Back from sign-up. The address is cleaned first, so a reload or a copied address opens nothing.
  const cards = useRef<HTMLUListElement | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (!signedIn || asked.current) return;
    asked.current = true;
    const url = new URL(window.location.href);
    const picked = demoSetBySlug(url.searchParams.get(PICKED_SET_PARAM));
    if (!url.searchParams.has(PICKED_SET_PARAM)) return;
    url.searchParams.delete(PICKED_SET_PARAM);
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    if (!picked) return;
    // In view: the card says "Opening…", or why the set could not be opened.
    const card = cards.current?.querySelector<HTMLElement>(`[data-demo-set="${picked.slug}"]`);
    card?.scrollIntoView?.({ block: 'center' });
    card?.focus({ preventScroll: true });
    if (takeJoinMark(pickMark(picked))) void open(picked, true);
  });

  return (
    <section aria-labelledby="demo-sets-title" data-testid="demo-sets">
      <h2 id="demo-sets-title" className={folded ? styles.foldHead : styles.head}>
        {folded ? (
          <button type="button" className={styles.fold} aria-expanded={shown} aria-controls="demo-sets-body" onClick={() => setUnfolded(!shown)} data-testid="demo-sets-fold">
            <span className={styles.foldName}>Try a demo set</span>{' '}
            <span className={styles.foldGenres}>{DEMO_SETS.map((s) => s.genre).join(', ')}</span>
          </button>
        ) : afterStarters ? 'Or try a demo set' : 'Try a demo set'}
      </h2>
      <div id="demo-sets-body" hidden={!shown}>
      <p className={styles.note}>{signedIn ? DEMO_SETS_NOTE : DEMO_SETS_NOTE_SIGNED_OUT}</p>
      <ul ref={cards} className={styles.grid} data-demo-sets="">
        {DEMO_SETS.map((set) => {
          const body = (
            <>
              <span className={styles.genre}>{set.genre}</span>
              {set.songs.map((s) => (
                <span key={s.videoId} className={styles.song} data-testid="demo-set-song">
                  <span className={styles.title}>{s.title}</span>
                  <span className={styles.artist}>{` · ${s.artist}`}</span>
                </span>
              ))}
              <span className={styles.open}>{opening === set.slug ? 'Opening…' : <>Open set <span aria-hidden="true">→</span></>}</span>
            </>
          );
          const shared = { className: `jp-row ${styles.card}`, 'data-demo-set': set.slug };
          return (
            <li key={set.slug}>
              {signedIn ? (
                <button type="button" {...shared} aria-disabled={opening !== null || undefined} data-waiting={(opening !== null && opening !== set.slug) || undefined} data-failed={error?.slug === set.slug || undefined} onClick={() => void open(set)}>
                  {body}
                </button>
              ) : (
                <a href={demoSetSignup(set)} onClick={() => markJoin(pickMark(set))} {...shared}>
                  {body}
                </a>
              )}
              {error?.slug === set.slug ? (
                <p className={styles.error} role="alert" data-testid="demo-sets-error">
                  {error.message}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      </div>
      <p className={styles.said} role="status" data-testid="demo-sets-status">
        {opening ? `Opening the ${DEMO_SETS.find((s) => s.slug === opening)?.genre} set…` : ''}
      </p>
    </section>
  );
}
