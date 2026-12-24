'use client';

// S3 (and the join itself): the bottom of both shared pages, /s/<token> and /s/<token>/<item>. One lime action,
// "Get this set, free" or, signed in, "Add to my set lists". Signed out, it opens the sign-up panel with the set's name still
// on screen; the tap on either way in leaves a one-time mark for this set in this browser, and
// both come back to /s/<token>?join=1. The page joins by itself only when that mark is there, so
// an address with ?join=1 that was passed on, typed or opened elsewhere joins nobody: it just
// shows the button. Signed in, the button joins (POST /api/s/<token>/join, 30B's route), asks S4
// once if no part is remembered, then opens the bandmate's own copy of the set.
// The page says who is looking (sharedViewer): the owner gets a quiet link to their own set, someone
// who joined before gets "Open your copy", and a full set says so, what is still open
// to them, and the way on: their own songs (signed out) or their own sets (signed in).
// Uses the existing sign-up and sign-in: no new auth.
import { useCallback, useEffect, useRef, useState } from 'react';
import { JOIN_COPY, joinApi, type JoinErrorCode, type JoinResponse } from '@/lib/set-share-join';
import { readPart } from '@/lib/play/presets';
import { setHref } from '@/lib/set-lists';
import type { SharedViewer } from '@/lib/set-share';
import { useBackToClose } from '@/lib/ui/back-to-close';
import setStyles from '@/components/setlists/SetLists.module.css';
import styles from './SetShare.module.css';
import { PartForSet } from './PartForSet';
import {
  FULL_CAN_OPEN,
  FULL_CAN_SEE,
  FULL_SIGNIN,
  HAVE_COPY,
  JOIN_AUDIO_NOTE,
  JOIN_CTA,
  JOIN_CTA_SIGNED_IN,
  JOIN_LEAD,
  JOIN_LEAD_NO_CHORDS,
  JOIN_LEAD_SIGNED_IN,
  JOIN_LEAD_SIGNED_IN_NO_CHORDS,
  JOIN_SIGNIN,
  JOIN_SIGNUP,
  JOIN_TEXT,
  JOIN_TEXT_NO_CHORDS,
  JOIN_TITLE,
  JOINING,
  MAKE_OWN_SET,
  OPEN_COPY,
  OPEN_OWN_SET,
  PLAY_OWN,
  PLAY_OWN_HREF,
  SET_FULL,
  markJoin,
  missingNames,
  missingSongs,
  signinWithJoin,
  signupWithJoin,
  songCount,
  takeJoinMark,
} from './set-share-ui';

type Phase =
  | { kind: 'idle' }
  | { kind: 'signup' }
  | { kind: 'joining' }
  | { kind: 'part'; set: JoinResponse['set'] }
  | { kind: 'error'; message: string };

export interface JoinSetProps {
  readonly token: string;
  readonly setName: string;
  readonly songCount: number;
  readonly signedIn: boolean;
  /** false: not one song of this set shows chords (its page says so per song), so none are promised. */
  readonly chords?: boolean;
  /** The viewer's own set (own) or the copy they already have. Null: neither, or signed out. */
  readonly mine?: Pick<NonNullable<SharedViewer['mine']>, 'id' | 'own'> | null;
  /** The names of the set's songs that copy does not have. */
  readonly missing?: readonly string[];
  /** No one new can join. False for someone who already has a seat. */
  readonly full?: boolean;
  /** The page was opened with ?join=1 (back from sign-up or sign-in). Joins only with this browser's mark. */
  readonly autoJoin?: boolean;
  /** false on the song page: the bar stays in the page instead of over the chart. */
  readonly sticky?: boolean;
  /** Navigation, injectable for tests. */
  readonly go?: (href: string) => void;
}

const navigate = (href: string) => window.location.assign(href);

export function JoinSet({ token, setName, songCount: count, signedIn, chords = true, mine = null, missing = [], full = false, autoJoin = false, sticky = true, go = navigate }: JoinSetProps) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    // Back from the set (bfcache, usual on iPhone Safari): the page is live again, not "Adding…".
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      busy.current = false;
      setPhase({ kind: 'idle' });
    };
    window.addEventListener('pageshow', onShow);
    return () => {
      live.current = false;
      window.removeEventListener('pageshow', onShow);
    };
  }, []);

  const join = useCallback(async () => {
    if (busy.current) return; // a second tap while the first is in flight does nothing
    busy.current = true;
    setPhase({ kind: 'joining' });
    let leaving = false;
    try {
      const res = await fetch(joinApi(token), { method: 'POST', cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as (JoinResponse & { error_code?: JoinErrorCode; message?: string }) | null;
      if (!live.current) return;
      if (res.status === 401) return setPhase({ kind: 'signup' });
      if (!res.ok || !body?.set) {
        const code = body?.error_code;
        const known = code && code !== 'BAD_ORIGIN' ? JOIN_COPY[code] : null;
        return setPhase({ kind: 'error', message: body?.message || known || JOIN_COPY.INTERNAL_ERROR });
      }
      // Their own set, or a part already chosen: straight to the set.
      if (body.own || readPart() !== null) {
        leaving = true; // navigation has started: stay busy until the page goes
        return go(setHref(body.set.id));
      }
      setPhase({ kind: 'part', set: body.set });
    } catch {
      if (live.current) setPhase({ kind: 'error', message: JOIN_COPY.INTERNAL_ERROR });
    } finally {
      if (!leaving) busy.current = false;
    }
  }, [token, go]);

  // ?join=1 does its work once: off the address first, so a copied or reloaded address does
  // nothing more; then a join only if this browser left its mark on the way out.
  const asked = useRef(false);
  const mineId = mine?.id;
  useEffect(() => {
    if (!autoJoin || asked.current) return;
    asked.current = true;
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('join');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch {
      /* the mark still decides */
    }
    if (!takeJoinMark(token) || !signedIn) return;
    if (mineId) go(setHref(mineId)); // back from sign-in, and it is theirs already: straight there
    else if (!full) void join();
  }, [autoJoin, signedIn, mineId, full, go, join, token]);

  // The sign-up panel replaces the tapped button at the end of the page: all of it comes into view
  // (its buttons, not only its heading) and its heading takes focus. The phone's Back closes it:
  // the songs are where they were at the tap, with focus on the button again.
  const signupPanel = useRef<HTMLElement | null>(null);
  const signupTitle = useRef<HTMLHeadingElement | null>(null);
  const cta = useRef<HTMLButtonElement | null>(null);
  const scrollAtTap = useRef(0);
  const wasSignup = useRef(false);
  const signup = phase.kind === 'signup';
  useEffect(() => {
    if (signup) {
      signupTitle.current?.focus({ preventScroll: true });
      signupPanel.current?.scrollIntoView?.({ block: 'nearest' });
    } else if (wasSignup.current) {
      window.scrollTo?.(0, scrollAtTap.current);
      cta.current?.focus({ preventScroll: true });
    }
    wasSignup.current = signup;
  }, [signup]);
  useBackToClose(signup, () => setPhase({ kind: 'idle' }));

  const joining = phase.kind === 'joining';
  const tap = () => {
    if (joining) return;
    scrollAtTap.current = window.scrollY;
    if (signedIn) void join();
    else setPhase({ kind: 'signup' });
  };

  if (phase.kind === 'part') {
    const set = phase.set;
    return <PartForSet setName={set.name} onDone={() => go(setHref(set.id))} />;
  }

  if (phase.kind === 'signup') {
    return (
      <section ref={signupPanel} className={styles.join} aria-labelledby="join-title" data-testid="join-signup">
        <p className={styles.kicker}>
          {setName} · {songCount(count)}
        </p>
        <h2 className={`${styles.joinTitle} ${styles.focusHead}`} id="join-title" ref={signupTitle} tabIndex={-1}>
          {JOIN_TITLE}
        </h2>
        <p className={setStyles.status}>{chords ? JOIN_TEXT : JOIN_TEXT_NO_CHORDS}</p>
        <a className={styles.primary} href={signupWithJoin(token)} onClick={() => markJoin(token)} data-testid="join-signup-link">
          {JOIN_SIGNUP}
        </a>
        <a className={setStyles.secondary} href={signinWithJoin(token)} onClick={() => markJoin(token)} data-testid="join-signin-link">
          {JOIN_SIGNIN}
        </a>
        <p className={styles.note}>{JOIN_AUDIO_NOTE}</p>
      </section>
    );
  }

  if (mine?.own) {
    return (
      <p className={setStyles.status}>
        <a className={setStyles.textLink} href={setHref(mine.id)} data-testid="open-own-set">
          {OPEN_OWN_SET}
        </a>
      </p>
    );
  }

  const bar = sticky ? styles.bar : `${styles.bar} ${styles.flat}`;
  if (mine) {
    return (
      <div className={bar} data-testid="have-copy">
        <p className={styles.lead}>{HAVE_COPY}</p>
        {missing.length > 0 ? (
          <div className={`${styles.lead} ${styles.missing}`} data-testid="copy-missing">
            <p>{missingSongs(missing.length)}</p>
            <p className={styles.missingNames}>{missingNames(missing)}</p>
          </div>
        ) : null}
        <a className={styles.primary} href={setHref(mine.id)} data-testid="open-copy">
          {OPEN_COPY}
        </a>
      </div>
    );
  }
  if (full) {
    return (
      <div className={bar} data-testid="set-full">
        <p className={styles.lead}>
          {`${SET_FULL} ${chords ? FULL_CAN_OPEN : FULL_CAN_SEE}`}
        </p>
        {signedIn ? (
          <a className={setStyles.secondary} href="/sets" data-testid="full-own-set">
            {MAKE_OWN_SET}
          </a>
        ) : (
          <a className={styles.primary} href={PLAY_OWN_HREF} data-testid="full-play-own">
            {PLAY_OWN}
          </a>
        )}
        {signedIn ? null : (
          <a className={`${setStyles.textLink} ${styles.quietLink}`} href={signinWithJoin(token)} onClick={() => markJoin(token)} data-testid="full-signin">
            {FULL_SIGNIN}
          </a>
        )}
      </div>
    );
  }

  return (
    <div className={bar} data-testid="join-bar">
      <p className={styles.lead} data-testid="join-lead">
        {signedIn ? (chords ? JOIN_LEAD_SIGNED_IN : JOIN_LEAD_SIGNED_IN_NO_CHORDS) : chords ? JOIN_LEAD : JOIN_LEAD_NO_CHORDS}
      </p>
      <button ref={cta} type="button" className={styles.primary} onClick={tap} aria-disabled={joining || undefined} data-testid="join-cta">
        {signedIn ? JOIN_CTA_SIGNED_IN : JOIN_CTA}
      </button>
      <p className={styles.note} role="status" data-testid="join-status">
        {joining ? JOINING : ''}
      </p>
      {phase.kind === 'error' ? (
        <p className={setStyles.error} role="alert" data-testid="join-error">
          {phase.message}
        </p>
      ) : null}
    </div>
  );
}
