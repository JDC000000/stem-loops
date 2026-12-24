'use client';

import { useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { type RunState, stripLegend } from '@/lib/play/sections';
import styles from './SectionLoop.module.css';

/** Long-press threshold (design v1.4, P2.1; D4). */
export const LONG_PRESS_MS = 500;
/** A finger that moves this far is scrolling the strip, not pressing a chip. */
export const LONG_PRESS_SLOP_PX = 10;

/**
 * How long after the long-press is RELEASED (pointerup / pointercancel) its
 * click may still arrive. The flag is held for as long as the pointer stays
 * down — a 2-second hold must still swallow its release click (review R1 on
 * #288) — and dropped this long after the release, so a click that never comes
 * cannot eat a later activation.
 *
 * pointerleave is NOT a release (Slice 1b, review nit on #288): a mouse held
 * down can slide off the chip and back before letting go. Starting the window
 * there let it expire mid-hold, so the eventual release click read as a tap and
 * undid the loop. Leaving only cancels a long-press that has not fired yet. If
 * the button is released elsewhere no click reaches the chip at all, and the
 * next pointerdown or key press clears the flag.
 */
export const SWALLOW_WINDOW_MS = 700;

// The strip's two one-time hints live with the rules they describe.
export { RUN_HINT, STRIP_HINT } from '@/lib/play/sections';

export interface SectionStripProps {
  /** Display names, in strip order ("Section 1", "Section 2", ...). */
  readonly names: readonly string[];
  /** Each section's start, shown after the name ("Section 3 · 1:50"). */
  readonly times?: readonly string[];
  /** Each section's colour slot (nameRegions `tone`); absent = no colour. */
  readonly tones?: readonly number[];
  /** The section under the playhead (aria-current; kept scrolled into view), or -1. */
  readonly current?: number;
  /** The run on screen: looping, or remembered while the loop is off. */
  readonly state: RunState;
  /** A tap, click, Enter or Space on chip `i`: jump (the table lives in tapChip). */
  readonly onTap: (i: number) => void;
  /** Long-press or Shift+Enter on chip `i`: loop (the table lives in holdChip). */
  readonly onLongPress: (i: number) => void;
  /** A line under the strip (STRIP_HINT or RUN_HINT), or nothing. */
  readonly hint?: string | null;
  /**
   * The first-run line ("Tap to jump · hold to loop") drawn on the strip's TOP
   * edge, left: it names the chips, sits
   * above them (never next to or under the "my part" pills, where "hold" means
   * solo), and costs the stage above no height (PR #331 r2 M-1).
   */
  readonly firstHint?: string | null;
  /** The pointer is a mouse: the legend says "Click", like the hint. */
  readonly mouse?: boolean;
}

/** Where to scroll the sliding row so `chip` sits in its middle, clamped to its ends. Pure. */
export function centredScroll(chipLeft: number, chipWidth: number, listWidth: number, scrollWidth: number): number {
  return Math.max(0, Math.min(chipLeft - (listWidth - chipWidth) / 2, scrollWidth - listWidth));
}

/** Bring `chip` into view in `list` (only it, never the page): to the middle of the sliding row,
 *  or onto the shown rows where the chips wrap (a computer). */
export function showChip(list: HTMLElement, chip: HTMLElement, smooth: boolean): void {
  const l = list.getBoundingClientRect();
  const c = chip.getBoundingClientRect();
  const behavior: ScrollBehavior = smooth ? 'smooth' : 'auto';
  if (list.scrollWidth > list.clientWidth) {
    list.scrollTo({ left: centredScroll(c.left - l.left + list.scrollLeft, c.width, list.clientWidth, list.scrollWidth), behavior });
  } else if (list.scrollHeight > list.clientHeight) {
    if (c.top < l.top) list.scrollTo({ top: list.scrollTop + c.top - l.top, behavior });
    else if (c.bottom > l.bottom) list.scrollTo({ top: list.scrollTop + c.bottom - l.bottom, behavior });
  }
}

/**
 * The section strip (design v1.4 P1.1 + P2.1; D2 + D4, 2026-11-21): chips that
 * sit in ONE row that slides sideways on phones and keeps the section being played in
 * its middle, and wrap onto rows on a computer, in a fieldset whose legend says how to use it and
 * names the run. Stateless about the run itself: `state` comes from the
 * player, which owns it, so what is pressed can never disagree with what the
 * engine loops.
 *
 * Chips are buttons with `aria-pressed` (true while looping). Tap, Enter or
 * Space = JUMP. Long-press (touch or mouse) or Shift+Enter = LOOP: 500 ms,
 * cancelled when the pointer moves (so scrolling the strip never triggers it),
 * and the click that follows its release is SWALLOWED, or the release would
 * read as a tap and stop the loop it just started.
 *
 * The section being played is filled with its colour; a looping one has a white edge and
 * the loop sign, so the two never look alike, also when they are the same section.
 */
export function SectionLoop({ names, times, tones, current = -1, state, onTap, onLongPress, hint = null, firstHint = null, mouse = false }: SectionStripProps) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const swallow = useRef(false);
  const swallowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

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

  const namesKey = names.join('\u0000');
  // Follow the song: the section being played slides to the middle of the row. Also after a
  // rename (the chips' widths change) and a resize. The first time, and when motion is
  // reduced, at once.
  const placed = useRef(false);
  useEffect(() => {
    const el = listRef.current;
    if (!el || current < 0) return undefined;
    const go = (smooth: boolean) => {
      const chip = el.querySelector<HTMLElement>(`button[data-index="${current}"]`);
      if (chip) showChip(el, chip, smooth);
    };
    go(placed.current && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    placed.current = true;
    const onResize = () => go(false);
    globalThis.addEventListener?.('resize', onResize);
    return () => globalThis.removeEventListener?.('resize', onResize);
  }, [current, namesKey]);

  if (names.length === 0) return null;

  const down = (i: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    cancel();
    clearSwallow();
    start.current = { x: e.clientX, y: e.clientY };
    timer.current = setTimeout(() => {
      timer.current = null;
      // Held: swallow the click that follows the RELEASE. The expiry window is
      // armed at release (see `release`), never here.
      swallow.current = true;
      onLongPress(i);
    }, LONG_PRESS_MS);
  };
  /** The pointer let go: end the press, and start the swallow window if armed. */
  const release = () => {
    cancel();
    if (swallow.current && !swallowTimer.current) swallowTimer.current = setTimeout(clearSwallow, SWALLOW_WINDOW_MS);
  };
  /** The pointer left the chip, still down: cancel a pending long-press, nothing else. */
  const leave = () => cancel();
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = start.current;
    if (!s) return;
    if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > LONG_PRESS_SLOP_PX) cancel();
  };

  return (
    <fieldset className={styles.root} data-testid="section-strip">
      <legend className={styles.srOnly}>{stripLegend(names, state, mouse)}</legend>
      <div className={styles.listWrap}>
        <div className={styles.list} ref={listRef}>
          {names.map((name, i) => {
            const inRun = !!state.run && i >= state.run.lo && i <= state.run.hi;
            const pressed = inRun && state.on;
            const time = times?.[i];
            const tone = tones?.[i];
            return (
              <button
                key={i}
                type="button"
                className={styles.chip}
                data-index={i}
                data-tone={tone}
                data-run={inRun ? (state.on ? 'on' : 'remembered') : undefined}
                aria-pressed={pressed}
                aria-current={i === current ? 'true' : undefined}
                aria-keyshortcuts="Shift+Enter"
                onPointerDown={down(i)}
                onPointerMove={move}
                onPointerUp={release}
                onPointerCancel={release}
                onPointerLeave={leave}
                onContextMenu={(e) => e.preventDefault()}
                onKeyDown={(e) => {
                  clearSwallow();
                  if (e.key === 'Enter' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                    // The keyboard's long-press: loop this section.
                    e.preventDefault();
                    if (!e.repeat) onLongPress(i);
                  }
                }}
                onClick={(e) => {
                  // Only a POINTER click (detail >= 1) can be the long-press's
                  // release. Keyboard, switch and AT activation dispatch a click
                  // with detail 0 and is never swallowed.
                  if (swallow.current && e.detail > 0) {
                    clearSwallow();
                    return;
                  }
                  clearSwallow();
                  onTap(i);
                }}
              >
                {pressed ? <LoopSign /> : null}
                <span className={styles.label}>
                  <span className={styles.name} data-name={name}>
                    {name}
                  </span>
                  {time ? (
                    <span className={styles.time}>
                      <span className={styles.sep}>{' · '}</span>
                      {time}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
        {firstHint ? (
          <span className={styles.first} data-testid="section-first-hint">
            {firstHint}
          </span>
        ) : null}
      </div>
      {hint ? (
        <p className={styles.hint} data-testid="section-hint">
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}

/** The Loop button's sign, on the chip it loops. */
function LoopSign() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M17 2l4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3" />
    </svg>
  );
}

export default SectionLoop;
