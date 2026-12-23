'use client';

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { MAX_PART_NAME_LEN, PART_CHOICES, sanitizePartName } from '@/lib/play/part-names';
import { SAVED_ON_DEVICE, SAVED_TO_ACCOUNT } from './RenameParts';
import { Sheet } from './Sheet';
import styles from './NamePart.module.css';

export interface NamePartProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  /** What the part is called now ("Chorus 2?") and when it starts. */
  readonly current: string;
  readonly time: string;
  /** The choice the part already has for sure, if it is one of them. */
  readonly chosen: string | null;
  /** The part's own typed name, to edit. "" when it has none. */
  readonly typed: string;
  readonly onAccount: boolean;
  /** Called with a trimmed, non-empty name; the caller applies it and closes the sheet. */
  readonly onPick: (name: string) => void;
}

/** "Name this part": one tap on a common name, or a typed one. Opened from the section strip. */
export function NamePart({ open, onClose, returnFocus, current, time, chosen, typed, onAccount, onPick }: NamePartProps) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (open) setText(typed);
    // Only as the sheet opens: the song plays on behind it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const name = sanitizePartName(text);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name) onPick(name);
  };

  return (
    <Sheet open={open} onClose={onClose} labelledBy="name-part-title" returnFocus={returnFocus} testId="name-part-sheet">
      <div className={styles.head}>
        <h2 id="name-part-title" className={styles.title}>
          Name this part
        </h2>
        <button type="button" className={styles.button} onClick={onClose} data-testid="name-part-close">
          Close
        </button>
      </div>
      <div className={styles.body}>
        <p className={styles.note}>
          <strong className={styles.current}>{`${current} · ${time}`}</strong> {onAccount ? SAVED_TO_ACCOUNT : SAVED_ON_DEVICE}
        </p>
        <div className={styles.choices} role="group" aria-label="Part names">
          {PART_CHOICES.map((c) => (
            <button key={c} type="button" className={styles.choice} aria-pressed={c === chosen} onClick={() => onPick(c)} data-testid={`name-part-${c.toLowerCase()}`}>
              {c}
            </button>
          ))}
        </div>
        <form className={styles.form} onSubmit={submit}>
          <input
            className={styles.input}
            type="text"
            aria-label="Type a name"
            placeholder="Type a name"
            maxLength={MAX_PART_NAME_LEN}
            autoComplete="off"
            enterKeyHint="done"
            value={text}
            onChange={(e) => setText(e.target.value)}
            data-testid="name-part-input"
          />
          <button type="submit" className={styles.button} disabled={!name} data-testid="name-part-save">
            Save
          </button>
        </form>
      </div>
    </Sheet>
  );
}

export default NamePart;
