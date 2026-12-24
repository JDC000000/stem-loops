import styles from './SetLists.module.css';

/** Line two of a set's row: "Toto · Did not finish". One line: a long artist gives way, the state never does. */
export function RowMeta({ artist, state, of, testId = 'set-item-state' }: { artist?: string | null; state?: string | null; of?: string; testId?: string }) {
  if (!artist && !state) return null;
  return (
    <span className={`${styles.rowMeta} ${styles.rowState}`}>
      {artist ? <span>{artist}</span> : null}
      {state ? (
        <span className={styles.state} data-testid={testId} data-state={of}>
          {artist ? ` · ${state}` : state}
        </span>
      ) : null}
    </span>
  );
}
