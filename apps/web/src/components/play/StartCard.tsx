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
export const START_TEXT = 'Pick your part. We mute it, count you in, and the band plays.';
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
  readonly onStart: (part: Part | null) => void;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}

export function StartCard({ part, pending, stems, canCount, progress, missing, missed, areaRef, onStart, onCancel, onClose }: StartCardProps) {
  const [changing, setChanging] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const mode = pending ? 'pending' : part && !changing ? 'again' : 'pick';

  // The card only ever scrolls inside itself (large text): it stops where the chord area does.
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  // A passive effect: the chord area comes later in the tree, so its ref is set only by then.
  useEffect(() => {
    const area = areaRef.current;
    const fit = () => {
      const card = cardRef.current;
      if (!card || !area) return;
      const room = Math.floor(area.getBoundingClientRect().bottom - card.getBoundingClientRect().top);
      if (room > 0) setMaxHeight(room);
    };
    fit();
    if (!area || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(fit);
    ro.observe(area);
    if (cardRef.current) ro.observe(cardRef.current); // bigger text moves the card without resizing the area
    return () => ro.disconnect();
  }, [areaRef]);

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

  return (
    <div className={styles.anchor}>
      <section
        ref={cardRef}
        className={styles.card}
        style={maxHeight === null ? undefined : { maxHeight }}
        aria-labelledby={pending ? 'start-pending' : 'start-title'}
        data-testid="start-card"
        data-mode={mode}
      >
        {/* Drawn only: the notice bar under the card already tells assistive tech. */}
        {progress ? (
          <span className={styles.bar} aria-hidden="true" data-testid="start-progress" style={{ width: `${(progress.loaded / progress.total) * 100}%` }} />
        ) : null}
        {mode === 'pending' ? (
          <div className={styles.row}>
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
            {text ? <p className={styles.text}>{text}</p> : null}
            <div className={styles.row} role={mode === 'pick' ? 'group' : undefined} aria-labelledby={mode === 'pick' ? 'start-title' : undefined}>
              {mode === 'again' && part
                ? partButton(part, withoutLabel(part), `${styles.part} ${styles.main}`, true)
                : PARTS.map((p, i) => partButton(p, partLabel(p), styles.part, i === 0))}
            </div>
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
