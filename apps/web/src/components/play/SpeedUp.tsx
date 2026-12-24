'use client';

import { LOOP_TRAINER_NAME } from '@/lib/play/loop-trainer';
import styles from './PracticeSheets.module.css';

export interface SpeedUpProps {
  readonly on: boolean;
  /** What it will do, or is doing, in plain sight (lib/play/loop-trainer.ts trainerNote). */
  readonly note: string;
  readonly onToggle: () => void;
}

/** "Speed up as I loop": one switch with its effect under its name. Next to an active loop, and in the Speed sheet. */
export function SpeedUp({ on, note, onToggle }: SpeedUpProps) {
  return (
    <button type="button" className={styles.up} role="switch" aria-checked={on} onClick={onToggle} data-testid="loop-trainer-toggle">
      <span className={styles.upText}>
        <span className={styles.upName}>{LOOP_TRAINER_NAME}</span> <span className={styles.upNote}>{note}</span>
      </span>
      <span className={styles.track} aria-hidden="true" />
    </button>
  );
}

export default SpeedUp;
