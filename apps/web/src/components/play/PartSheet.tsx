'use client';

import { PARTS, type Part, partLabel, presetBlocked } from '@/lib/play/presets';
import type { StemState } from '@/lib/play/types';
import { START_TITLE } from './StartCard';
import { Sheet } from './Sheet';
import player from './Player.module.css';
import styles from './PracticeSheets.module.css';

export const PART_SHEET_NOTE = 'We mute it, so you can play it.';
export const WHOLE_SONG = 'Whole song';

export interface PartSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  readonly stems: readonly StemState[];
  /** What is on now: a part (muted), 'full', or null for any other mix. */
  readonly chosen: Part | 'full' | null;
  /** A part to leave out, or null for the whole song. */
  readonly onPick: (part: Part | null) => void;
  /** The player's own part, once they have said it: they can also hear it alone. */
  readonly part: Part | null;
  readonly only: boolean;
  readonly onOnly: () => void;
}

/** "Change" on the part line: the five parts and the whole song, one tap each. Playback goes on. */
export function PartSheet({ open, onClose, returnFocus, stems, chosen, onPick, part, only, onOnly }: PartSheetProps) {
  const reasons = PARTS.map((p) => presetBlocked('mine', p, stems)).filter(Boolean);
  return (
    <Sheet open={open} onClose={onClose} labelledBy="part-sheet-title" returnFocus={returnFocus} testId="part-sheet" className={styles.small}>
      <div className={player.sheetHead}>
        <h2 id="part-sheet-title" className={player.sheetTitle}>
          {START_TITLE}
        </h2>
        <button type="button" className={player.sheetClose} onClick={onClose}>
          Close
        </button>
      </div>
      <div className={player.sheetBody}>
        <p className={styles.note}>{PART_SHEET_NOTE}</p>
        <div className={styles.choices} role="group" aria-labelledby="part-sheet-title">
          {PARTS.map((p) => {
            const blocked = presetBlocked('mine', p, stems);
            return (
              <button
                key={p}
                type="button"
                className={styles.choice}
                aria-pressed={chosen === p}
                aria-disabled={blocked ? true : undefined}
                aria-describedby={blocked ? 'part-sheet-why' : undefined}
                data-autofocus={chosen === p ? '' : undefined}
                onClick={() => {
                  if (!blocked) onPick(p);
                }}
                data-testid={`part-pick-${p}`}
              >
                {partLabel(p)}
              </button>
            );
          })}
          <button
            type="button"
            className={styles.choice}
            aria-pressed={chosen === 'full'}
            data-autofocus={chosen === 'full' ? '' : undefined}
            onClick={() => onPick(null)}
            data-testid="part-pick-whole"
          >
            {WHOLE_SONG}
          </button>
          {/* To learn the part: the opposite of leaving it out. */}
          {part && !presetBlocked('solo', part, stems) ? (
            <div className={styles.apart}>
              <button
                type="button"
                className={styles.choice}
                aria-pressed={only}
                data-autofocus={only ? '' : undefined}
                onClick={onOnly}
                data-testid="part-pick-only"
              >
                {`Hear only ${partLabel(part).toLowerCase()}`}
              </button>
            </div>
          ) : null}
        </div>
        {reasons.length > 0 ? (
          <p className={styles.note} id="part-sheet-why">
            {reasons.join(' ')}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}

export default PartSheet;
