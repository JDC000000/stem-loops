import type { FinishingNote } from './Player';
import styles from './FinishingLine.module.css';

/**
 * What is still missing from a song that opened before it was done ("play sooner"), in the place where
 * the section strip will be and as tall as it, so the strip takes over and nothing moves. JobView says
 * the quiet line to a screen reader once; only a song that failed interrupts.
 */
export function FinishingLine({ note }: { readonly note: FinishingNote }) {
  const { failed, link } = note;
  if (failed) {
    return (
      <div className={styles.failed} data-finishing="failed" data-testid="player-finishing">
        <p className={styles.words} role="alert">
          <strong className={styles.heading}>{failed.heading}</strong> {note.text}
        </p>
        <button type="button" className={styles.action} onClick={failed.onAction} data-testid="player-finishing-next">
          {failed.action}
        </button>
      </div>
    );
  }
  return (
    <p className={styles.line} data-finishing="" data-testid="player-finishing">
      {note.text}
      {link ? (
        <>
          {' '}
          <a className={styles.link} href={link.href}>
            {link.label}
          </a>
        </>
      ) : null}
    </p>
  );
}
