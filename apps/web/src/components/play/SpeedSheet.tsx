'use client';

import { PLAYBACK_RATES } from '@/lib/play/engine';
import { Sheet } from './Sheet';
import { SpeedUp, type SpeedUpProps } from './SpeedUp';
import player from './Player.module.css';
import styles from './PracticeSheets.module.css';

export interface SpeedSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  /** The speed on now, or the one being got ready. */
  readonly rate: number;
  readonly pending: boolean;
  readonly onPick: (rate: number) => void;
  /** "Speed up as I loop"; null when the song has nothing to loop. */
  readonly speedUp: SpeedUpProps | null;
}

/** The Speed button's sheet: three speeds, and the one that climbs by itself. */
export function SpeedSheet({ open, onClose, returnFocus, rate, pending, onPick, speedUp }: SpeedSheetProps) {
  return (
    <Sheet open={open} onClose={onClose} labelledBy="speed-sheet-title" returnFocus={returnFocus} testId="speed-sheet" className={styles.small}>
      <div className={player.sheetHead}>
        <h2 id="speed-sheet-title" className={player.sheetTitle}>
          Speed <span className={player.beta}>Beta</span>
        </h2>
        <button type="button" className={player.sheetClose} onClick={onClose}>
          Close
        </button>
      </div>
      <div className={player.sheetBody}>
        <p className={styles.note}>Slower, in the same key.</p>
        <div className={`${styles.choices} ${styles.three}`} role="group" aria-labelledby="speed-sheet-title" data-testid="speed-group">
          {PLAYBACK_RATES.map((r) => (
            <button
              key={r}
              type="button"
              className={styles.choice}
              aria-pressed={rate === r}
              aria-busy={pending && rate === r ? true : undefined}
              data-autofocus={rate === r ? '' : undefined}
              onClick={() => onPick(r)}
              data-testid={`speed-${Math.round(r * 100)}`}
            >
              {`${Math.round(r * 100)}%`}
            </button>
          ))}
        </div>
        {speedUp ? (
          <div className={styles.speedUp}>
            <SpeedUp {...speedUp} />
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}

export default SpeedSheet;
