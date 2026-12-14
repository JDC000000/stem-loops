'use client';

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { StemName, StemState } from '@/lib/play/types';
import {
  PILL_LONG_PRESS_MS,
  PILL_SLOP_PX,
  PILL_SWALLOW_MS,
  PILLS_HINT,
  PILLS_HOW,
  PILL_SHORT,
  type PillOp,
  longPressOps,
  pillStems,
  pillView,
  readPillHintSeen,
  tapOps,
  writePillHintSeen,
} from '@/lib/play/part-pills';
import styles from './PartPills.module.css';


export interface PartPillsProps {
  readonly stems: readonly StemState[];
  readonly onGain: (stem: StemName, gain: number) => void;
  readonly onMute: (stem: StemName, muted: boolean) => void;
  readonly onSolo: (stem: StemName, soloed: boolean) => void;
  /**
   * The id of the element that says why a stem is missing (the player's notice
   * bar, which names it). A disabled pill points its aria-describedby there,
   * instead of repeating the reason in a second line under the row (review M1).
   */
  readonly reasonId?: string | null;
  /**
   * May the first-use hint (PILLS_HINT) show? On a portrait phone it is drawn
   * over the transport's loop readout line just under the row, so it takes no
   * height; the screen passes false while that line has text ("Looping …",
   * "Loop off"). Landscape phones never draw it (PartPills.module.css): the
   * section strip's hint and "+N more" cue sit under the pills there.
   * hintRoom (and the landscape CSS) only decide whether the line is DRAWN: a
   * tap still marks it seen when it is not (27C N3), so a part tapped in
   * landscape does not bring the hint back after rotating to portrait.
   */
  readonly hintRoom?: boolean;
}

/**
 * The "my part" pills (Phase A D5): one row on the play screen, Gtr · Bass ·
 * Keys · Drums · Vox (+ Other), each a 44px button.
 *
 *   tap / Enter / Space   100% -> 30% -> muted -> 100%; while a solo is on, a
 *                         tap ends the solo instead (never a hidden change)
 *   long-press / S        solo (at 100%, unmuted); again to un-solo
 *
 * A gesture never leaves the song silent (lib/play/part-pills.ts neverSilent).
 *
 * Each pill is a button with aria-pressed (changed from the full song) and an
 * accessible name that states the level, so a screen reader reads the new
 * state on the focused pill. No live region: the play screen has none by
 * design (DECISION.md:44). The long-press is 500 ms, cancelled when the pointer
 * moves, and swallows the click its release produces (as the section chips).
 */
export function PartPills({ stems, onGain, onMute, onSolo, reasonId = null, hintRoom = true }: PartPillsProps) {
  // 27C PR-3 (I3): "Tap a part: quieter, then mute" until the first tap this
  // session. true until sessionStorage is read, so it never flashes on a revisit.
  const [hintSeen, setHintSeen] = useState(true);
  useEffect(() => setHintSeen(readPillHintSeen()), []);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const swallow = useRef(false);
  const swallowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };
  const clearSwallow = () => {
    swallow.current = false;
    if (swallowTimer.current) clearTimeout(swallowTimer.current);
    swallowTimer.current = null;
  };
  useEffect(
    () => () => {
      cancel();
      clearSwallow();
    },
    [],
  );

  const shown = pillStems(stems);
  const anySolo = shown.some((s) => s.availability === 'ready' && s.soloed);
  const showHint = !hintSeen && hintRoom && shown.some((s) => s.availability === 'ready');
  // The first tap on a part, whether or not the hint is drawn (hintRoom false,
  // or a landscape phone, where PartPills.module.css hides it): 27C N3.
  const tapped = (s: StemState) => {
    if (hintSeen || s.availability !== 'ready') return;
    setHintSeen(true);
    writePillHintSeen();
  };

  const run = (ops: readonly PillOp[]) => {
    for (const op of ops) {
      if (op.soloed !== undefined) onSolo(op.stem, op.soloed);
      if (op.gain !== undefined) onGain(op.stem, op.gain);
      if (op.muted !== undefined) onMute(op.stem, op.muted);
    }
  };

  const down = (s: StemState) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    cancel();
    clearSwallow();
    if (s.availability !== 'ready') return;
    start.current = { x: e.clientX, y: e.clientY };
    timer.current = setTimeout(() => {
      timer.current = null;
      swallow.current = true;
      run(longPressOps(s, stems));
    }, PILL_LONG_PRESS_MS);
  };
  const release = () => {
    cancel();
    if (swallow.current && !swallowTimer.current) swallowTimer.current = setTimeout(clearSwallow, PILL_SWALLOW_MS);
  };
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const p = start.current;
    if (!p) return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > PILL_SLOP_PX) cancel();
  };
  const key = (s: StemState) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    clearSwallow();
    if ((e.key === 's' || e.key === 'S') && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat) run(longPressOps(s, stems));
    }
  };

  return (
    <fieldset className={styles.root} data-testid="part-pills">
      <legend className={styles.sr}>{PILLS_HOW}</legend>
      <div className={styles.row}>
        {shown.map((s) => {
          const v = pillView(s, anySolo);
          return (
            <button
              key={s.name}
              type="button"
              className={styles.pill}
              data-stem={s.name}
              data-level={v.level}
              data-solo={v.solo ? '' : undefined}
              data-silent={v.silentBySolo ? '' : undefined}
              aria-pressed={v.pressed}
              aria-label={v.ariaLabel}
              aria-keyshortcuts={v.available ? 'S' : undefined}
              aria-disabled={v.available ? undefined : true}
              aria-describedby={!v.available && reasonId ? reasonId : undefined}
              style={{ ['--pill-level' as string]: v.level === 'muted' ? '0%' : `${v.percent}%` }}
              onPointerDown={down(s)}
              onPointerMove={move}
              onPointerUp={release}
              onPointerCancel={release}
              onPointerLeave={cancel}
              onContextMenu={(e) => e.preventDefault()}
              onKeyDown={key(s)}
              onClick={(e) => {
                // Only a pointer click (detail >= 1) can be a long-press's release.
                if (swallow.current && e.detail > 0) {
                  clearSwallow();
                  return;
                }
                clearSwallow();
                tapped(s);
                run(tapOps(s, stems));
              }}
            >
              <span className={styles.name}>{PILL_SHORT[s.name]}</span> <span className={styles.state}>{v.state}</span>
              <span className={styles.bar} aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {showHint ? (
        // The legend says the same to assistive tech, in full: not read twice.
        <p className={styles.hint} data-testid="part-pills-hint" aria-hidden="true">
          {PILLS_HINT}
        </p>
      ) : null}
    </fieldset>
  );
}

export default PartPills;
