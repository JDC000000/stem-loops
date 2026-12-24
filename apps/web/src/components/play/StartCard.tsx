'use client';

/**
 * "What do you play?": the start card over the chord stage. One tap on a part
 * remembers it, mutes it, counts one bar and plays; a tap while the song is
 * still loading waits here and starts by itself. PlayerScreen owns the start
 * (mix, count, engine); this file owns what the card says and its own focus.
 */

import { useEffect, useRef, useState, type RefObject } from 'react';
import { PARTS, type Part, partLabel, presetBlocked } from '@/lib/play/presets';
import type { StemProgress } from '@/lib/play/loading-notice';
import type { StemState, TransportStatus } from '@/lib/play/types';
import styles from './StartCard.module.css';

export const START_TITLE = 'What do you play?';
export const START_TITLE_AGAIN = 'Play along';
export const START_TEXT = 'Pick your part. We mute it, count one bar, and the band plays.';
/** No usable tempo: no count-in is possible, so none is promised. */
export const START_TEXT_NO_COUNT = 'Pick your part. We mute it and the band plays.';
export const START_WHOLE = 'Play the whole song';
export const START_CHANGE = 'Change instrument';
/** A waiting start that did not happen because the page was not on screen. */
export const START_MISSED = 'The song is ready. Tap to start.';
export const START_CLOSE = 'Close and show the chords';
export const withoutLabel = (p: Part): string => `Play without ${partLabel(p).toLowerCase()}`;
export const pendingText = (p: Part | null): string =>
  p ? `Starting without ${partLabel(p).toLowerCase()} as soon as the song is ready.` : 'Starting as soon as the song is ready.';

/**
 * A computer: how long the card waits unseen for the chord stage to be drawn, so it can show over
 * the big chord at once. Slower chords: it shows at its CSS place and stays there (29C, review R2).
 */
export const CHORDS_WAIT_MS = 300;
/** The chord stage's message while its chords are still to come (ChordOverlay, play-chords-loader). */
const CHORDS_ON_THE_WAY = '[data-testid="completed-job-message"]:is([data-state="loading"], [data-state="ready"])';

export interface StartCardState {
  readonly phaseKind: string;
  /** Stems in hand while loading. 0 = the audio may have expired: show nothing yet. */
  readonly loaded: number;
  readonly playable: boolean;
  readonly status: TransportStatus;
  readonly positionSec: number;
  readonly counting: boolean;
  /** Playback or a count has started once for this song on this page. */
  readonly started: boolean;
  readonly closed: boolean;
  readonly mixOpen: boolean;
}

/** Whether the card shows. Pure; exported for the unit test. */
export function showStartCard(s: StartCardState): boolean {
  if (s.started || s.closed || s.counting || s.mixOpen) return false;
  if (s.status === 'playing' || s.status === 'ended' || s.positionSec !== 0) return false;
  return s.phaseKind === 'ready' ? s.playable : s.phaseKind === 'loading' && s.loaded > 0;
}

export interface StartCardProps {
  /** The remembered part, or null (ask). */
  readonly part: Part | null;
  /** A start waiting for the song to load; its part is null for the whole song. */
  readonly pending: { readonly part: Part | null } | null;
  /** The stems once loaded; null while loading, when nothing is known to be missing. */
  readonly stems: readonly StemState[] | null;
  readonly canCount: boolean;
  /** The load, while there is one. The card covers the notice bar on a phone, so it shows both of these. */
  readonly progress: StemProgress | null;
  /** "Keys and Other are not available for this song.", when stems are missing. */
  readonly missing: string | null;
  readonly missed: boolean;
  /** The chord area: the card is never taller than it, so it cannot reach the pills or the transport. */
  readonly areaRef: RefObject<HTMLElement | null>;
  /** Text drawn larger than asked: the parts come first, the sentence after them. */
  readonly largeText?: boolean;
  /**
   * A computer (DESKTOP_QUERY): the card lies over exactly the big-chord block. Its top is the
   * block's top, measured, and `onCover` hands its height to the chord stage, which makes the
   * block that tall and hides it, so the bars start below the card (29C).
   */
  readonly desktop?: boolean;
  readonly onCover?: (px: number) => void;
  readonly onStart: (part: Part | null) => void;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}

export function StartCard({ part, pending, stems, canCount, progress, missing, missed, areaRef, largeText = false, desktop = false, onCover, onStart, onCancel, onClose }: StartCardProps) {
  const [changing, setChanging] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const mode = pending ? 'pending' : part && !changing ? 'again' : 'pick';

  // The card only ever scrolls inside itself (large text): it stops where the chord area does.
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  // More of the card lies below its end: a fade over the last line says so.
  const [more, setMore] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const readMore = () => {
    const b = bodyRef.current;
    setMore(!!b && b.scrollHeight - b.scrollTop - b.clientHeight > 4);
  };
  useEffect(readMore, [maxHeight, mode, largeText, missing, missed]);
  const cover = useRef(onCover);
  cover.current = onCover;
  // A computer: the card is drawn once it is placed over the big chord, so it never shows first
  // where it would not stay (the CSS `top`, then the block's).
  const [placed, setPlaced] = useState(false);

  // A passive effect: the chord area comes later in the tree, so its ref is set only by then.
  useEffect(() => {
    const area = areaRef.current;
    // On a computer the card lies over the big-chord block, which is made as tall as the part of
    // the card above the current bar line (`onCover`), so the bars start below the card.
    let coverPx = -1;
    // The chords are slow (CHORDS_WAIT_MS): the card stops waiting for the block and shows at its
    // CSS place. Shown there, it stays there for as long as it is up (`atCss`), block or not, so it
    // never moves; the block below it still takes the card's height.
    let waited = false;
    let atCss = false;
    // The card's top in this window, from the anchor. It may go up (the block moves up once
    // covered) but not down while the window keeps its size: with large text a missing part's
    // notice is drawn above the chords once the song is ready (Player.module.css), which moves the
    // block down, and the card then lies over the notice (it says the same) rather than move.
    let held: { top: number; size: string } | null = null;
    const fit = () => {
      const card = cardRef.current;
      if (!card || !area) return;
      const box = area.getBoundingClientRect();
      const b = bodyRef.current;
      // All of the card, with what it scrolls out of view.
      const natural = Math.ceil(card.getBoundingClientRect().height + (b ? b.scrollHeight - b.clientHeight : 0));
      let block: number | null = null;
      let line = 0;
      if (desktop) {
        const hero = area.querySelector<HTMLElement>('[data-testid="phone-hero"]');
        const anchor = card.offsetParent;
        // Set here, not through React: the room below (maxHeight) is read from it straight after.
        // React never writes `top` (it is not in the style prop), so it stays. Without it the card
        // is at its CSS place, where it was before 29C.
        card.style.removeProperty('top');
        if (hero && anchor) {
          // Not covered yet: where it will be once covered (`data-cover-pull` up), so neither the
          // card nor the block's height changes a frame after the card shows (R2 m5).
          block = hero.getBoundingClientRect().top - (hero.dataset.covered ? 0 : Number(hero.dataset.coverPull) || 0);
          // The current bar line at its least and the gap above it (the stage says).
          line = Number(area.querySelector<HTMLElement>('[data-testid="phone-bar-lines"]')?.dataset.lineMin) || 0;
          // The card's top is the block's, so the position line above the block stays in view.
          // With large text the block starts below the CSS place (the position line and the
          // transport grow): there the card keeps the CSS place, as before 29C, and lies over the
          // position line rather than lose its own room. Neither place depends on the area's
          // height, which changes as the song becomes ready, so the card does not move then.
          if (!atCss) {
            const size = `${window.innerWidth}x${window.innerHeight}`;
            let top = Math.round(Math.min(block, card.getBoundingClientRect().top) - anchor.getBoundingClientRect().top);
            if (held && held.size === size) top = Math.min(top, held.top);
            held = { top, size };
            card.style.top = `${top}px`;
          }
        } else if (!waited && area.querySelector(CHORDS_ON_THE_WAY)) {
          // The chords are on their way (fetched, or fetched and the stage not drawn yet): the card
          // waits unseen, so it never shows here and then moves. Not for long (CHORDS_WAIT_MS).
          return;
        } else {
          // No block, and none coming soon (no chords, or slow ones): the CSS place, for good.
          atCss = true;
        }
      }
      const top = card.getBoundingClientRect().top;
      const full = Math.floor(box.bottom - top);
      // The bars start below the card when all of the card and the current bar line fit. If not
      // (large text, a short window) the card takes the whole room to the area's end, as before
      // 29C, and lies over the line: a choice is never hidden to keep a line of bars in view.
      if (full > 0) setMaxHeight(full);
      if (block !== null) {
        // The block ends where the card does, or (the card lying over the bar line) above the line.
        const h = Math.max(0, Math.floor(Math.min(top + Math.min(natural, full), box.bottom - line) - block));
        if (h !== coverPx) {
          coverPx = h;
          cover.current?.(h);
        }
      }
      if (desktop) setPlaced(true);
      skipCovered();
      readMore();
    };
    // No Tab stop under the card: a chord the card lies over leaves the Tab order while the card is up.
    // A tap on the part that still shows works, and closing the card gives the stop back.
    const skipped = new Map<HTMLElement, string | null>();
    const giveBack = () => {
      for (const [el, was] of skipped) {
        if (was === null) el.removeAttribute('tabindex');
        else el.setAttribute('tabindex', was);
      }
      skipped.clear();
    };
    const skipCovered = () => {
      giveBack();
      const c = cardRef.current?.getBoundingClientRect();
      if (!c || !area) return;
      for (const el of area.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]')) {
        const r = el.getBoundingClientRect();
        if (r.left >= c.right || c.left >= r.right || r.top >= c.bottom || c.top >= r.bottom) continue;
        skipped.set(el, el.getAttribute('tabindex'));
        el.setAttribute('tabindex', '-1');
      }
    };
    fit();
    const late = desktop
      ? setTimeout(() => {
          waited = true;
          fit();
        }, CHORDS_WAIT_MS)
      : null;
    // The chords can arrive after the card.
    // On a computer the room below the card depends on the bar lines, which can change with them,
    // and the big-chord block moves up a little once it is covered (its style).
    const mo = area && typeof MutationObserver === 'function' ? new MutationObserver(desktop ? fit : skipCovered) : null;
    if (area) mo?.observe(area, desktop ? { childList: true, subtree: true, attributeFilter: ['data-line-min', 'style'] } : { childList: true, subtree: true });
    const off = () => {
      if (late !== null) clearTimeout(late);
      mo?.disconnect();
      giveBack();
      if (desktop) {
        cardRef.current?.style.removeProperty('top');
        setPlaced(false);
      }
    };
    if (!area || typeof ResizeObserver !== 'function') return off;
    // The area resizes with the window, and when the transport arrives above it.
    const ro = new ResizeObserver(fit);
    ro.observe(area);
    if (cardRef.current) ro.observe(cardRef.current); // bigger text moves the card without resizing the area
    return () => {
      ro.disconnect();
      off();
    };
  }, [areaRef, desktop]);

  // Focus: never taken when the card appears. After a tap inside it that unmounts the tapped
  // button, focus goes to the waiting text or to the first choice. The waiting text is read
  // because it is focused, so it is not a live region too (that would say it twice).
  const acted = useRef(false);
  const lastMode = useRef(mode);
  useEffect(() => {
    if (lastMode.current === mode) return;
    lastMode.current = mode;
    if (!acted.current) return;
    const active = document.activeElement;
    if (active && active !== document.body && !cardRef.current?.contains(active)) return;
    cardRef.current?.querySelector<HTMLElement>('[data-start-focus]')?.focus({ preventScroll: true });
  }, [mode]);
  const act = (go: () => void) => () => {
    acted.current = true;
    go();
  };

  // Escape does what the X does; a waiting start has no X, so there it is Cancel. An open menu or
  // sheet has the key first.
  const escape = useRef<() => void>(onClose);
  escape.current = pending ? act(onCancel) : onClose;
  useEffect(() => {
    const doc = globalThis.document;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || doc.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      escape.current();
    };
    doc.addEventListener('keydown', onKey);
    return () => doc.removeEventListener('keydown', onKey);
  }, []);

  const blocked = (p: Part) => (stems ? presetBlocked('mine', p, stems) : null);
  const start = (p: Part) =>
    act(() => {
      if (blocked(p)) return;
      setChanging(false);
      onStart(p);
    });
  const partButton = (p: Part, text: string, className: string, first: boolean) => (
    <button
      key={p}
      type="button"
      className={className}
      aria-disabled={blocked(p) ? true : undefined}
      aria-describedby={blocked(p) ? (missing ? 'start-missing' : `start-why-${p}`) : undefined}
      onClick={start(p)}
      data-start-focus={first ? '' : undefined}
      data-testid={`start-part-${p}`}
    >
      {text}
    </button>
  );
  const shownParts: readonly Part[] = mode === 'again' && part ? [part] : PARTS;
  const reasons = missing || mode === 'pending' ? [] : shownParts.filter((p) => blocked(p));
  const text = missed ? START_MISSED : mode === 'pick' ? (canCount ? START_TEXT : START_TEXT_NO_COUNT) : null;

  const sentence = text ? <p className={largeText ? `${styles.text} ${styles.after}` : styles.text}>{text}</p> : null;

  return (
    <div className={styles.anchor}>
      <section
        ref={cardRef}
        className={styles.card}
        style={maxHeight === null ? undefined : { maxHeight }}
        aria-labelledby={pending ? 'start-pending' : 'start-title'}
        data-testid="start-card"
        data-mode={mode}
        data-more={more ? '' : undefined}
        data-placed={desktop && placed ? '' : undefined}
      >
        {/* Drawn only: the notice bar under the card already tells assistive tech. */}
        {progress ? (
          <span className={styles.bar} aria-hidden="true" data-testid="start-progress" style={{ width: `${(progress.loaded / progress.total) * 100}%` }} />
        ) : null}
        {mode === 'pending' ? (
          <div className={`${styles.body} ${styles.row}`}>
            <p className={styles.pending} id="start-pending" tabIndex={-1} data-start-focus="" data-testid="start-pending">
              {pendingText(pending?.part ?? null)}
            </p>
            {progress ? (
              <span className={styles.count} aria-hidden="true">
                {progress.text}
              </span>
            ) : null}
            <button type="button" className={styles.quiet} onClick={act(onCancel)} data-testid="start-cancel">
              Cancel
            </button>
          </div>
        ) : (
          <>
            <h2 className={styles.title} id="start-title">
              {mode === 'again' ? START_TITLE_AGAIN : START_TITLE}
            </h2>
            {/* The title and the X stay; what does not fit scrolls between them and the card's end. */}
            <div className={styles.body} ref={bodyRef} onScroll={readMore}>
              {largeText ? null : sentence}
              <div className={styles.row} role={mode === 'pick' ? 'group' : undefined} aria-labelledby={mode === 'pick' ? 'start-title' : undefined}>
                {mode === 'again' && part
                  ? partButton(part, withoutLabel(part), `${styles.part} ${styles.main}`, true)
                  : PARTS.map((p, i) => partButton(p, partLabel(p), styles.part, i === 0))}
              </div>
              {largeText ? sentence : null}
              {missing ? (
                <p className={styles.why} id="start-missing">
                  {missing}
                </p>
              ) : null}
              {reasons.length > 0 ? (
                <p className={styles.why}>
                  {reasons.map((p, i) => (
                    <span key={p} id={`start-why-${p}`}>
                      {i > 0 ? ' ' : ''}
                      {blocked(p)}
                    </span>
                  ))}
                </p>
              ) : null}
              <div className={styles.row}>
                <button type="button" className={styles.quiet} onClick={act(() => onStart(null))} data-testid="start-whole">
                  {START_WHOLE}
                </button>
                {mode === 'again' ? (
                  <button type="button" className={styles.quiet} onClick={act(() => setChanging(true))} data-testid="start-change">
                    {START_CHANGE}
                  </button>
                ) : null}
              </div>
            </div>
            <button type="button" className={styles.close} onClick={onClose} aria-label={START_CLOSE} data-testid="start-close">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </>
        )}
      </section>
    </div>
  );
}

export default StartCard;
