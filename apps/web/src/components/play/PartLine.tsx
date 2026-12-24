'use client';

import type { ReactNode, Ref } from 'react';
import styles from './PartLine.module.css';

export interface PartLineProps {
  /** What is playing, in words: "Without guitar", "Whole song" (lib/play/presets.ts mixLine). */
  readonly text: string;
  /** "Change", or "Pick your part" while the player has never been told one. Null while the
   *  start card asks the same question: the line only says what is on. */
  readonly action: string | null;
  readonly onChange: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  /** What else sets who is playing: the Mix button, on phones. */
  readonly children?: ReactNode;
}

/** The one line by Play that says who is playing, and changes it, before and during the song. */
export function PartLine({ text, action, onChange, buttonRef, children }: PartLineProps) {
  return (
    <div className={styles.root}>
      <button ref={buttonRef} type="button" className={styles.part} disabled={action === null} aria-haspopup="dialog" onClick={onChange} data-testid="part-change">
        <span className={styles.text} data-testid="part-line-text">
          {text}
        </span>
        {action ? (
          <>
            <span aria-hidden="true">·</span>
            <span className={styles.action}>{action}</span>
          </>
        ) : null}
      </button>
      {children}
    </div>
  );
}

export default PartLine;
