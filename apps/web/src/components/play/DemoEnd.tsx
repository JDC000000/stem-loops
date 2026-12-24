'use client';

/**
 * The end of a demo song for someone signed out (30M audit 12-24): the space the chords had holds the
 * next step, their own song, and the next demo. A pause keeps the quiet strip (PlayerScreen's sign-up
 * card); both close with the same button, for the rest of the visit.
 * While it shows, its "Start free" is the page's one lime action and the replay button is outlined.
 * It covers the chords only. Focus that was on a chord moves to the chord area (a hidden button would
 * drop it to the page), and closing leaves it there too. PlayerScreen decides when it shows.
 * Its own test id, not the strip's `player-signup`: the player's CSS makes room for the strip by that id.
 */
import { useLayoutEffect, useRef } from 'react';
import { demoForJobId, demoHref, DEMO_SONGS, type DemoSong } from '@/lib/demo-catalog';
import styles from './DemoEnd.module.css';

export const DEMO_END_TITLE = 'Now play along with your own song';
/** No number: the free plan's monthly songs change (lib/pricing-copy.ts). No chord promise (DB-17). */
export const DEMO_END_TEXT = 'Paste a link to it. The account is free and needs no card.';
export const DEMO_END_ACTION = 'Start free';

/** The demo after this one, the first again after the last; null when this song is not one of ours. */
export function nextDemo(jobId: string): DemoSong | null {
  const now = demoForJobId(jobId);
  return now ? DEMO_SONGS[(DEMO_SONGS.indexOf(now) + 1) % DEMO_SONGS.length] : null;
}

export interface DemoEndProps {
  readonly next: DemoSong;
  readonly signUpHref: string;
  readonly onClose: () => void;
}

export function DemoEnd({ next, signUpHref, onClose }: DemoEndProps) {
  const root = useRef<HTMLElement>(null);
  const focusChords = () => root.current?.parentElement?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    if (root.current?.parentElement?.contains(document.activeElement)) focusChords();
  }, []);
  return (
    <section className={styles.root} ref={root} aria-labelledby="demo-end-title" aria-live="polite" data-testid="player-demo-end">
      <div className={styles.scroll}>
        <div className={styles.inner}>
          <h2 className={styles.title} id="demo-end-title">
            {DEMO_END_TITLE}
          </h2>
          <p className={styles.text}>{DEMO_END_TEXT}</p>
          <div className={styles.actions}>
            <a className={styles.primary} href={signUpHref} data-testid="player-signup-action">
              {DEMO_END_ACTION}
            </a>
            <a className={styles.second} href={demoHref(next.slug)} data-testid="player-next-demo">
              Next demo: {next.title}
            </a>
          </div>
        </div>
      </div>
      <button
        type="button"
        className={styles.close}
        onClick={() => {
          focusChords();
          onClose();
        }}
        aria-label="Close sign-up card"
        data-testid="player-signup-close"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </section>
  );
}

export default DemoEnd;
