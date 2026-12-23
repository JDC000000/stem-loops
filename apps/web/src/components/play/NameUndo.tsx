'use client';

import { useEffect, useState } from 'react';
import styles from './Player.module.css';

/** How long "Named Chorus. Undo" stays up while nobody is on it. */
export const NAME_UNDO_MS = 6000;

export interface NameUndoProps {
  /** What was named, in one sentence; a new object starts the time again. */
  readonly notice: { readonly text: string } | null;
  readonly onUndo: () => void;
  /** The time is up. Must be stable. */
  readonly onDone: () => void;
}

/**
 * "Named Chorus. [Undo]". It goes away by itself, but never while Undo has focus or the pointer is
 * on it: the time starts again when both have left. The status region is always in the page and is
 * filled, not inserted: a region that arrives together with its text is often not read out.
 */
export function NameUndo({ notice, onUndo, onDone }: NameUndoProps) {
  return (
    <>
      <p className={styles.srOnly} role="status" data-testid="name-undo-status">
        {notice ? `${notice.text} Undo is available.` : ''}
      </p>
      {notice ? <Bar notice={notice} onUndo={onUndo} onDone={onDone} /> : null}
    </>
  );
}

function Bar({ notice, onUndo, onDone }: NameUndoProps & { readonly notice: { readonly text: string } }) {
  const [focused, setFocused] = useState(false);
  const [pointed, setPointed] = useState(false);
  useEffect(() => {
    if (focused || pointed) return;
    const t = setTimeout(onDone, NAME_UNDO_MS);
    return () => clearTimeout(t);
  }, [notice, focused, pointed, onDone]);
  return (
    <div
      className={styles.undo}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPointerEnter={() => setPointed(true)}
      onPointerLeave={() => setPointed(false)}
      data-testid="name-undo"
    >
      {/* The status region above says it. */}
      <span aria-hidden="true">{notice.text}</span>
      <button type="button" className={styles.undoButton} onClick={onUndo} data-testid="name-undo-button">
        Undo
      </button>
    </div>
  );
}
