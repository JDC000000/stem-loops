// "Capo / transpose" in the player's ⋯ menu (Phase C, C4). A stepper over
// -6..+6 semitones: below 0 it reads "Capo N" (shapes drop by N), above 0 "+N".
// Display only (lib/play/transpose.ts); the pills use the brand's pill radius
// and 44px targets, and no accent fill (selected is #222 + 2px #fff only).
// The focus never leaves the menu (Escape is heard there): a button at its limit is
// aria-disabled, not disabled, and Reset hands the focus to the group before it goes.
import { useRef } from 'react';
import styles from './Player.module.css';
import type { CapoAdvice } from '@/lib/play/easiest-capo';
import { MAX_TRANSPOSE, MIN_TRANSPOSE, transposeSummary } from '@/lib/play/transpose';

/**
 * The reset's accessible name, and its label outside the compact menu. It starts with the
 * compact label "Reset", so the name contains the visible text (WCAG 2.5.3, #593 review).
 */
const RESET_NAME = 'Reset to original chords';

/** Shown when no capo makes the song easier on guitar. */
export const NO_CAPO_NEEDED = 'Easiest without a capo';

/** `easiest`: the capo that makes the song easiest on guitar; null or absent shows nothing about it. */
export function TransposeMenuItem({ value, onChange, easiest = null }: { value: number; onChange: (n: number) => void; easiest?: CapoAdvice | null }) {
  const group = useRef<HTMLDivElement | null>(null);
  const atMin = value <= MIN_TRANSPOSE;
  const atMax = value >= MAX_TRANSPOSE;
  return (
    <>
      <div ref={group} tabIndex={-1} className={styles.menuGroup} role="group" aria-labelledby="player-transpose" data-testid="transpose-group">
        <span id="player-transpose" className={styles.menuLabel}>
          Capo / transpose
        </span>
        <div className={styles.stepper}>
          <button
            type="button"
            className={styles.segment}
            aria-label="Lower by one semitone"
            aria-disabled={atMin || undefined}
            onClick={() => (atMin ? undefined : onChange(value - 1))}
            data-testid="transpose-down"
          >
            {'−'}
          </button>
          <span className={styles.stepperValue} role="status" data-testid="transpose-value">
            {value > 0 ? (
              <>
                {`+${value}`}
                <span className={styles.sr}>{value === 1 ? ' semitone' : ' semitones'}</span>
              </>
            ) : (
              transposeSummary(value)
            )}
          </span>
          <button
            type="button"
            className={styles.segment}
            aria-label="Raise by one semitone"
            aria-disabled={atMax || undefined}
            onClick={() => (atMax ? undefined : onChange(value + 1))}
            data-testid="transpose-up"
          >
            +
          </button>
        </div>
        {value !== 0 ? (
          <button
            type="button"
            className={styles.segment}
            onClick={() => {
              group.current?.focus();
              onChange(0);
            }}
            data-testid="transpose-reset"
            aria-label={RESET_NAME}
          >
            {/* QA-03 (#555): on a short phone the compact ⋯ menu shows the short word, in the
                stepper's row, so the menu still fits a 568px screen while transposed. */}
            <span className={styles.resetLong}>{RESET_NAME}</span>
            <span className={styles.resetShort} aria-hidden="true">
              Reset
            </span>
          </button>
        ) : null}
      </div>
      {easiest ? (
        <div className={styles.easiestRow}>
          {easiest.capo > 0 ? (
            <button
              type="button"
              className={`${styles.segment} ${styles.easiest}`}
              aria-pressed={value === -easiest.capo}
              onClick={() => onChange(value === -easiest.capo ? 0 : -easiest.capo)}
              data-testid="easiest-capo"
            >
              <span>{`Easiest: Capo ${easiest.capo}`}</span>
              <span className={styles.easiestChords} aria-hidden="true">
                {easiest.chords.map((c) => c.text).join(' ')}
              </span>
              <span className={styles.sr}>{`. Chords: ${easiest.chords.map((c) => c.spoken).join(', ')}`}</span>
            </button>
          ) : (
            <span className={styles.menuLabel} data-testid="easiest-none">
              {NO_CAPO_NEEDED}
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}
