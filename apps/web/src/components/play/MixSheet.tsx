'use client';

import type { StemName, StemState } from '@/lib/play/types';
import { resetOps } from '@/lib/play/presets';
import type { NowNext } from '@/components/ChordOverlay';
import Mixer from './Mixer';
import { Sheet } from './Sheet';
import styles from './MixSheet.module.css';

export interface MixSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  readonly jobId: string;
  readonly stems: readonly StemState[];
  readonly onGain: (stem: StemName, gain: number) => void;
  readonly onMute: (stem: StemName, muted: boolean) => void;
  readonly onSolo: (stem: StemName, soloed: boolean) => void;
  /** The person moved a control in the sheet (Mixer's `onTouch`). */
  readonly onTouch?: () => void;
  /** Reset (design audit #6): every stem back to unmuted, unsoloed, 100% (`resetOps`). */
  readonly onReset: () => void;
  /** The chord names under the playhead; null when the song has no chords. */
  readonly nowNext: NowNext | null;
  /** Shown instead of the chords when there are none ("Pre-chorus 1 · bar 3"). */
  readonly whereText?: string | null;
  readonly playing: boolean;
  /** Play's name when it does more than play ("Play without guitar"). */
  readonly playLabel?: string | null;
  /** The same in words on the screen ("Play mutes guitar"): the line above the seek bar is behind the sheet. */
  readonly playText?: string | null;
  readonly canPlay: boolean;
  readonly onTogglePlay: () => void;
}

/**
 * The Mix sheet (design v1.4, P1.3; Phase A D5): a NON-MODAL, half-height
 * bottom sheet (Sheet modal={false}), so the chord stage stays visible and
 * bright above it while mixing. PlayerScreen makes the player body inert while
 * it is open, so Tab and taps never land on what the sheet covers. The header is pinned (title, the Now/Next chord names so the harmony stays in
 * view while mixing, play/pause and Close), one Reset pinned under it, and
 * the six stem rows (name · M · S · slider) scrolling below.
 *
 * Design audit #6 (Jon, 2026-11-30): no presets row and no helper text here.
 * The pills on the play screen lower, mute and solo a part in one tap; the
 * rows do the rest; Reset is the old "Full song". The sheet stays complete on
 * its own, because on short phones the pills are hidden (PartPills.module.css). Kept MOUNTED while closed (`hidden`) so
 * the Mixer's per-job memory (sessionStorage, Story 2.7) is restored when the
 * song loads, not when the sheet first opens.
 */
export function MixSheet({
  open,
  onClose,
  returnFocus,
  jobId,
  stems,
  onGain,
  onMute,
  onSolo,
  onTouch,
  onReset,
  nowNext,
  whereText = null,
  playing,
  playLabel = null,
  playText = null,
  canPlay,
  onTogglePlay,
}: MixSheetProps) {
  // Nothing to reset: the button stays focusable (no `disabled`, so focus never
  // drops to <body> after the tap that resets) and says so with aria-disabled.
  const clean = resetOps(stems).length === 0;
  return (
    <Sheet open={open} onClose={onClose} labelledBy="mix-title" keepMounted modal={false} returnFocus={returnFocus} testId="mix-sheet">
      <div className={styles.head}>
        <h2 id="mix-title" className={styles.title}>
          Mix
        </h2>
        {nowNext ? (
          <>
            <span className={styles.sr}>{`Now ${nowNext.nowSpoken}${nowNext.next ? `, next ${nowNext.nextSpoken}` : ''}`}</span>
            <span className={styles.now} data-testid="mix-now" aria-hidden="true">
              {nowNext.now}
            </span>
            {nowNext.next ? (
              <span className={styles.next} aria-hidden="true">
                next {nowNext.next}
              </span>
            ) : null}
          </>
        ) : whereText ? (
          <span className={styles.next}>{whereText}</span>
        ) : null}
        <button
          type="button"
          className={styles.round}
          aria-label={playing ? 'Pause' : (playLabel ?? 'Play')}
          disabled={!canPlay}
          onClick={onTogglePlay}
        >
          {playing ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>
        <button type="button" className={styles.close} onClick={onClose} data-autofocus>
          Close
        </button>
      </div>
      <div className={styles.tools}>
        <button
          type="button"
          className={styles.reset}
          data-testid="mix-reset"
          aria-disabled={clean ? true : undefined}
          onClick={() => {
            if (!clean) onReset();
          }}
        >
          Reset<span className={styles.sr}> mix</span>
        </button>
        {playText ? (
          <span className={styles.says} data-testid="mix-play-text">
            {playText}
          </span>
        ) : null}
      </div>
      <div className={styles.list} role="group" aria-label="Stems">
        <Mixer stems={stems} onGain={onGain} onMute={onMute} onSolo={onSolo} onTouch={onTouch} jobId={jobId} layout="rows" />
      </div>
    </Sheet>
  );
}

export default MixSheet;
