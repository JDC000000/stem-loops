'use client';

/**
 * The end of a song, in the space the chords had: the song's name and what else there is to do.
 * Playing again is not here: that is the green button's job, in the place where it always is
 * (Transport.tsx: "Play again", or "Play the set" after the last song of a set).
 * PlayerScreen decides when it shows (never while a next song is on its way) and does the work.
 * It takes no focus and covers no control.
 */
import { useEffect, useRef, useState } from 'react';
import styles from './EndCard.module.css';

export const END_LOOP = 'Loop a section';
export const END_LOOP_PICK = 'Which section?';
export const END_SET_TITLE = 'That’s the set.';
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
  readonly back: { readonly href: string; readonly label: string };
  /** The player closes in place (the home page's demo). */
  readonly onBack?: () => void;
}

export function EndCard({ song, artist, setName, sections, onLoop, back, onBack }: EndCardProps) {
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
            <button type="button" className={styles.quiet} onClick={() => pick(false)} data-testid="end-loop-cancel">
              Cancel
            </button>
          </>
        ) : (
          <>
            {setDone || artist ? <p className={styles.sub}>{setDone ? setName : artist}</p> : null}
            {!setDone && sections.length > 1 ? (
              <button type="button" className={styles.pill} onClick={() => pick(true)} data-testid="end-loop">
                {END_LOOP}
              </button>
            ) : null}
            <a
              className={setDone ? styles.pill : styles.quiet}
              href={back.href}
              onClick={
                onBack
                  ? (e) => {
                      e.preventDefault();
                      onBack();
                    }
                  : undefined
              }
              data-testid="end-back"
            >
              {setDone ? 'Back to the set' : back.label}
            </a>
          </>
        )}
      </div>
    </section>
  );
}

export default EndCard;
