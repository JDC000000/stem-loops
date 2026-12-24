'use client';

/**
 * The end of a song, in the space the chords had: the song's name and what else there is to do.
 * Playing again is the green button's job (Transport.tsx: "Play again"). On a phone it stands where it
 * always is; on a computer, where that is a far corner, it stands here, under the title (`playSlot`). After the last song of a set that button plays the set, so there the
 * song itself is a link here. Leaving is the back arrow's job.
 * NextCard is the same card in the middle of a set, while the next song counts down: there the green
 * button is "Next song", and playing this one again is the quiet choice.
 * PlayerScreen decides when it shows (never while a next song is on its way) and does the work.
 * It takes no focus and covers no control.
 */
import { type Ref, useEffect, useRef, useState } from 'react';
import { NEXT_COUNT_SEC } from '@/lib/play/auto-next';
import styles from './EndCard.module.css';

export const END_LOOP = 'Loop a section';
export const END_LOOP_PICK = 'Which section?';
export const END_SET_TITLE = 'That’s the set.';
export const END_SONG_AGAIN = 'Play this song again';
/** The green button's words after a song (Transport.tsx PLAY_AGAIN), here on the quiet link. */
export const NEXT_AGAIN = 'Play again';
/** The last chord rings out before this comes; a set also uses it to find out what is next. */
export const END_CARD_DELAY_MS = 600;

export interface EndCardProps {
  readonly song: string;
  readonly artist: string | null;
  /** The last song of this set has ended. */
  readonly setName: string | null;
  /** Name and start time of each section; one or none: there is nothing to pick. */
  readonly sections: readonly { readonly name: string; readonly time: string }[];
  readonly onLoop: (index: number) => void;
  /** The set's page, for its last song. */
  readonly setHref: string;
  /** Set where the green button plays the set. */
  readonly onSongAgain: (() => void) | null;
  /** Given on a computer: the place for the green button. */
  readonly playSlot?: Ref<HTMLDivElement>;
}

export function EndCard({ song, artist, setName, sections, onLoop, setHref, onSongAgain, playSlot }: EndCardProps) {
  const [picking, setPicking] = useState(false);
  const card = useRef<HTMLElement | null>(null);
  // The button that was tapped is gone: the focus stays here.
  const swapped = useRef(false);
  useEffect(() => {
    if (!swapped.current) return;
    swapped.current = false;
    card.current?.querySelector<HTMLElement>('[data-testid="end-loop-0"], [data-testid="end-loop"]')?.focus({ preventScroll: true });
  }, [picking]);
  const pick = (on: boolean) => {
    swapped.current = true;
    setPicking(on);
  };
  const setDone = setName !== null;
  return (
    <section ref={card} className={styles.root} aria-labelledby="end-title" data-testid="end-card" data-mode={picking ? 'pick' : setDone ? 'set' : 'song'}>
      <div className={styles.inner}>
        <h2 className={styles.title} id="end-title">
          {picking ? END_LOOP_PICK : setDone ? END_SET_TITLE : song}
        </h2>
        {picking ? (
          <>
            <div className={styles.sections} role="group" aria-labelledby="end-title">
              {sections.map((s, i) => (
                <button key={i} type="button" className={styles.pill} onClick={() => onLoop(i)} data-testid={`end-loop-${i}`}>
                  <span className={styles.name}>{s.name}</span>
                  <span className={styles.time}>{s.time}</span>
                </button>
              ))}
            </div>
            {playSlot ? <div className={styles.play} ref={playSlot} data-testid="end-play" /> : null}
            <button type="button" className={styles.quiet} onClick={() => pick(false)} data-testid="end-loop-cancel">
              Cancel
            </button>
          </>
        ) : (
          <>
            {setDone || artist ? <p className={styles.sub}>{setDone ? setName : artist}</p> : null}
            {playSlot ? <div className={styles.play} ref={playSlot} data-testid="end-play" /> : null}
            {!setDone && sections.length > 1 ? (
              <button type="button" className={styles.pill} onClick={() => pick(true)} data-testid="end-loop">
                {END_LOOP}
              </button>
            ) : null}
            {setDone ? (
              <a className={styles.pill} href={setHref} data-testid="end-back">
                Back to the set
              </a>
            ) : null}
            {setDone && onSongAgain ? (
              <button type="button" className={styles.quiet} onClick={onSongAgain} data-testid="end-song-again">
                {END_SONG_AGAIN}
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

export interface NextCardProps {
  readonly song: string;
  /** Seconds left; 0 while its page opens; null while a menu is open and nothing counts. */
  readonly left: number | null;
  /** "Skipping 1 song that can't play yet." or nothing. */
  readonly notice: string;
  readonly href: string;
  readonly onStop: () => void;
  /** Starts it now. False: too late to be the same tap, the page may be loaded from `href`. */
  readonly onNow: () => boolean;
}

/** In a set, between two songs: what comes, when, and the two ways out of it. Starting it now is the
 *  green button's job (Transport.tsx `next`). */
export function NextCard({ song, left, notice, onStop, onAgain, playSlot }: Pick<NextCardProps, 'song' | 'left' | 'notice' | 'onStop'> & { readonly onAgain: () => void; readonly playSlot?: Ref<HTMLDivElement> }) {
  return (
    <section className={styles.root} aria-labelledby="next-title" data-testid="next-card">
      <div className={styles.inner}>
        <h2 className={styles.title} id="next-title">{`Next: ${song}`}</h2>
        {/* Heard once, not every second. */}
        <p className={styles.heard} role="status">{`Next: ${song}, starts in ${NEXT_COUNT_SEC} seconds. ${notice}`}</p>
        <p className={styles.count} aria-hidden="true" data-testid="set-next-count">
          {left === null ? '\u00a0' : left > 0 ? `Starts in ${left}` : 'Starting…'}
        </p>
        {notice ? <p className={styles.sub}>{notice}</p> : null}
        {playSlot ? <div className={styles.play} ref={playSlot} data-testid="end-play" /> : null}
        <div className={styles.pair}>
          <button type="button" className={styles.pill} onClick={onStop} data-testid="set-next-stop">
            Stay here
          </button>
          <button type="button" className={styles.quiet} onClick={onAgain} data-testid="next-again">
            {NEXT_AGAIN}
          </button>
        </div>
      </div>
    </section>
  );
}

export default EndCard;
