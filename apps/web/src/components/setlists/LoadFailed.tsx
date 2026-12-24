'use client';

// /sets and one set, when they could not be read: what happened, and "Try again" in place (a reload
// link would lose the page to the browser's own offline page).
import { useEffect, useRef, useState } from 'react';
import styles from './SetLists.module.css';

/** fetch itself failed, so there was no answer: the connection, not us. */
export const NO_ANSWER = 'We could not reach stem-loops. Check your connection and try again.';
/** `fetch` rejects with a TypeError when there is no answer at all. */
export const isNoAnswer = (e: unknown): boolean => e instanceof TypeError;

export function LoadFailed({ message, onRetry }: { message: string; onRetry: () => Promise<unknown> }) {
  const [trying, setTrying] = useState(false);
  const pressed = useRef(false);
  // Once the page has loaded this button is gone: the keyboard's place goes to the title, not to <body>.
  useEffect(
    () => () => {
      const doc = globalThis.document;
      if (pressed.current && (!doc.activeElement || doc.activeElement === doc.body)) doc.querySelector<HTMLElement>('main h1')?.focus();
    },
    [],
  );
  const retry = async () => {
    if (trying) return;
    pressed.current = true;
    setTrying(true);
    await onRetry();
    setTrying(false);
  };
  return (
    <>
      <p className={styles.error} role="status">
        {message}
      </p>
      <button type="button" className={styles.secondary} aria-disabled={trying} onClick={() => void retry()} data-testid="sets-retry">
        {trying ? 'Trying…' : 'Try again'}
      </button>
    </>
  );
}
