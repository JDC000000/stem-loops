'use client';

// S3 (and the join itself): the bottom of a shared set's page, /s/<token>. One lime action,
// "Play along with this set". Signed out, it opens the sign-up panel with the set's name still
// on screen, and both ways in come back to /s/<token>?join=1, which joins by itself. Signed in,
// it joins (POST /api/s/<token>/join, 30B's route), asks S4 once if no part is remembered, then
// opens the bandmate's own copy of the set. Uses the existing sign-up and sign-in: no new auth.
import { useCallback, useEffect, useRef, useState } from 'react';
import { JOIN_COPY, joinApi, type JoinErrorCode, type JoinResponse } from '@/lib/set-share-join';
import { readPart, type Part } from '@/lib/play/presets';
import { setHref } from '@/lib/set-lists';
import setStyles from '@/components/setlists/SetLists.module.css';
import styles from './SetShare.module.css';
import { PartForSet } from './PartForSet';
import {
  JOIN_AUDIO_NOTE,
  JOIN_CTA,
  JOIN_SIGNIN,
  JOIN_SIGNUP,
  JOIN_TEXT,
  JOIN_TITLE,
  JOINING,
  signinWithJoin,
  signupWithJoin,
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
  /** The page was opened with ?join=1 (back from sign-up or sign-in): join without a second tap. */
  readonly autoJoin?: boolean;
  /** Navigation, injectable for tests. */
  readonly go?: (href: string) => void;
}

const navigate = (href: string) => window.location.assign(href);

export function JoinSet({ token, setName, songCount, signedIn, autoJoin = false, go = navigate }: JoinSetProps) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => () => {
    live.current = false;
  }, []);

  const join = useCallback(async () => {
    if (busy.current) return; // a second tap while the first is in flight does nothing
    busy.current = true;
    setPhase({ kind: 'joining' });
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
      if (body.own || readPart() !== null) return go(setHref(body.set.id));
      setPhase({ kind: 'part', set: body.set });
    } catch {
      if (live.current) setPhase({ kind: 'error', message: JOIN_COPY.INTERNAL_ERROR });
    } finally {
      busy.current = false;
    }
  }, [token, go]);

  const asked = useRef(false);
  useEffect(() => {
    if (!autoJoin || asked.current) return;
    asked.current = true;
    // ?join=1 does its work once: take it off the address before anything else, so a copied or
    // reloaded address never joins again.
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('join');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch {
      /* the join still happens */
    }
    if (signedIn) void join();
  }, [autoJoin, signedIn, join]);

  const tap = () => (signedIn ? void join() : setPhase({ kind: 'signup' }));

  if (phase.kind === 'part') {
    const set = phase.set;
    return <PartForSet setName={set.name} onDone={(_p: Part | null) => go(setHref(set.id))} />;
  }

  if (phase.kind === 'signup') {
    const count = `${songCount} ${songCount === 1 ? 'song' : 'songs'}`;
    return (
      <section className={styles.join} aria-labelledby="join-title" data-testid="join-signup">
        <p className={styles.kicker}>
          {setName} · {count}
        </p>
        <h2 className={styles.joinTitle} id="join-title">
          {JOIN_TITLE}
        </h2>
        <p className={setStyles.status}>{JOIN_TEXT}</p>
        <a className={styles.primary} href={signupWithJoin(token)} data-testid="join-signup-link">
          {JOIN_SIGNUP}
        </a>
        <a className={setStyles.secondary} href={signinWithJoin(token)} data-testid="join-signin-link">
          {JOIN_SIGNIN}
        </a>
        <p className={styles.note}>{JOIN_AUDIO_NOTE}</p>
      </section>
    );
  }

  return (
    <div className={styles.bar} data-testid="join-bar">
      <button
        type="button"
        className={styles.primary}
        onClick={tap}
        aria-busy={phase.kind === 'joining' || undefined}
        disabled={phase.kind === 'joining'}
        data-testid="join-cta"
      >
        {phase.kind === 'joining' ? JOINING : JOIN_CTA}
      </button>
      {phase.kind === 'error' ? (
        <p className={setStyles.error} role="alert" data-testid="join-error">
          {phase.message}
        </p>
      ) : null}
    </div>
  );
}
