'use client';

import type { ReactNode, Ref } from 'react';
import styles from './PartLine.module.css';

export interface PartLineProps {
  /** What is playing, in words: "Without guitar", "Whole song" (lib/play/presets.ts mixLine). */
  readonly text: string;
  /** A card has the floor (it asks who plays, or the song is over): the row only keeps its place. */
  readonly away?: boolean;
  /** "Change", or "Pick your part" while the player has never been told one. */
  readonly action: string;
  readonly onChange: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  /** What else sets who is playing: the Mix button, on phones. */
  readonly children?: ReactNode;
}

/** The one line by Play that says who is playing, and changes it, before and during the song. */
export function PartLine({ text, away = false, action, onChange, buttonRef, children }: PartLineProps) {
  return (
    <div className={styles.root}>
      {away ? (
        <span className={styles.part} />
      ) : (
        <>
          <button ref={buttonRef} type="button" className={styles.part} aria-haspopup="dialog" onClick={onChange} data-testid="part-change">
            <span className={styles.text} data-testid="part-line-text">
              {text}
            </span>
            <span aria-hidden="true">·</span>
            <span className={styles.action}>{action}</span>
          </button>
          {children}
        </>
      )}
    </div>
  );
}

export default PartLine;
