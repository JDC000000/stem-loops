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
export const START_TEXT = 'Pick your part. We mute it, count one bar, and the band plays.';
/** No usable tempo: no count-in is possible, so none is promised. */
export const START_TEXT_NO_COUNT = 'Pick your part. We mute it and the band plays.';
export const START_WHOLE = 'Play the whole song';
/** A waiting start that did not happen because the page was not on screen. */
export const START_MISSED = 'The song is ready. Tap to start.';
export const START_CLOSE = 'Close and show the chords';
export const withoutLabel = (p: Part): string => `Play without ${partLabel(p).toLowerCase()}`;
export const pendingText = (p: Part | null): string =>
  p ? `Starting without ${partLabel(p).toLowerCase()} as soon as the song is ready.` : 'Starting as soon as the song is ready.';

/**
 * Why there are no chords, in the card: its first sentence, and the next ones while it stays about two
 * lines on a phone ("Refresh the page to try again."). The stage says all of it once the card is gone.
 */
export function shortWhy(why: string): string {
  const [first, ...rest] = why.replace(/([.!?]) (?=[A-Z])/g, '$1\n').split('\n'); // no lookbehind: Safari before 16.4 cannot read one
  let said = first;
  for (const s of rest) {
    if (said.length + 1 + s.length > 75) break;
    said += ` ${s}`;
  }
  // The one later sentence that saves a song of the month is always said.
  if (!/uploading it again/i.test(said) && /uploading it again won\u2019t help/i.test(why)) said += ' Uploading it again won\u2019t help.';
  return said;
}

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
  /** The part is known: there is nothing to ask, and the line by Play says it. */
  readonly known: boolean;
  /** A tap in the card is waiting for the song. */
  readonly pending: boolean;
}

/** Whether the card shows. Pure; exported for the unit test. */
export function showStartCard(s: StartCardState): boolean {
  if (s.known && !s.pending) return false;
  if (s.started || s.closed || s.counting || s.mixOpen) return false;
  if (s.status === 'playing' || s.status === 'ended' || s.positionSec !== 0) return false;
  return s.phaseKind === 'ready' ? s.playable : s.phaseKind === 'loading' && s.loaded > 0;
}

/** The chord stage's own rows (ChordOverlay, PlayerScreen emptyStage). */
const STAGE_ROWS = '[data-testid="phone-chords"] > :not([data-testid="phone-bar-lines"]), [data-testid^="phone-line-"], [data-testid="no-chords"] > *';
/** Between the card and the first row of bars. */
const UNDER_CARD_PX = 10;

export interface StartCardProps {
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
  /** Why the song has no chords. The card covers the stage that says it, so it stands here meanwhile. */
  readonly noChords?: string | null;
  /** The chord area: the card is never taller than it, so it cannot reach the section strip or the transport. */
  readonly areaRef: RefObject<HTMLElement | null>;
  /** Text drawn larger than asked: the parts come first, the sentence after them. */
  readonly largeText?: boolean;
  readonly onStart: (part: Part | null) => void;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}

export function StartCard({ pending, stems, canCount, progress, missing, missed, noChords = null, areaRef, largeText = false, onStart, onCancel, onClose }: StartCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const mode = pending ? 'pending' : 'pick';

  // The card only ever scrolls inside itself (large text): it stops where the chord area does.
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  // More of the card lies below its end: a fade over the last line says so.
  const [more, setMore] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const readMore = () => {
    const b = bodyRef.current;
    setMore(!!b && b.scrollHeight - b.scrollTop - b.clientHeight > 4);
  };
  useEffect(readMore, [maxHeight, mode, largeText, missing, missed, noChords]);
  // A passive effect: the chord area comes later in the tree, so its ref is set only by then.
  useEffect(() => {
    const area = areaRef.current;
    const fit = () => {
      const card = cardRef.current;
      if (!card || !area) return;
      const room = Math.floor(area.getBoundingClientRect().bottom - card.getBoundingClientRect().top);
      if (room > 0) setMaxHeight(room);
      skipCovered();
      readMore();
    };
    // No chord shows half under the card, and none can be reached there: a row the card touches is away,
    // whole, while the card is up. The bars move down to start under the card, as many rows as fit.
    // Drawn only: nothing is laid out again, and closing the card gives everything its place back.
    const moved = new Set<HTMLElement>();
    let ro: ResizeObserver | null = null;
    let watched: HTMLElement | null = null;
    const giveBack = () => {
      for (const el of moved) {
        el.style.visibility = '';
        el.style.transform = '';
      }
      moved.clear();
    };
    const skipCovered = () => {
      giveBack();
      const c = cardRef.current?.getBoundingClientRect();
      if (!c || !area) return;
      const put = (el: HTMLElement, prop: 'visibility' | 'transform', value: string) => {
        el.style[prop] = value;
        moved.add(el);
      };
      const end = area.getBoundingClientRect().bottom;
      const bars = area.querySelector<HTMLElement>('[data-testid="phone-bar-lines"]');
      // The stage may lay its rows out again after the card grew: then they are measured again.
      if (ro && bars && bars !== watched) {
        if (watched) ro.unobserve(watched);
        watched = bars;
        ro.observe(bars);
      }
      const down = bars ? c.bottom + UNDER_CARD_PX - bars.getBoundingClientRect().top : 0;
      for (const el of area.querySelectorAll<HTMLElement>(STAGE_ROWS)) {
        const r = el.getBoundingClientRect();
        const by = bars?.contains(el) ? Math.max(0, down) : 0;
        const covered = r.left < c.right && c.left < r.right && r.top + by < c.bottom && c.top < r.bottom + by;
        if (covered || r.bottom + by > end + 1) put(el, 'visibility', 'hidden');
        else if (by) put(el, 'transform', `translateY(${by}px)`);
      }
    };
    fit();
    // The chords can arrive after the card.
    const mo = area && typeof MutationObserver === 'function' ? new MutationObserver(skipCovered) : null;
    if (area) mo?.observe(area, { childList: true, subtree: true });
    if (!area || typeof ResizeObserver !== 'function')
      return () => {
        mo?.disconnect();
        giveBack();
      };
    ro = new ResizeObserver(fit);
    ro.observe(area);
    if (cardRef.current) ro.observe(cardRef.current); // bigger text moves the card without resizing the area
    return () => {
      ro?.disconnect();
      mo?.disconnect();
      giveBack();
    };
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
      onStart(p);
    });
  // Missed: focus comes back to the first part, and "Play the whole song" is what they had tapped. Both say it.
  const partButton = (p: Part, text: string, first: boolean) => (
    <button
      key={p}
      type="button"
      className={styles.part}
      aria-disabled={blocked(p) ? true : undefined}
      aria-describedby={[first && missed ? 'start-text' : '', blocked(p) ? (missing ? 'start-missing' : `start-why-${p}`) : ''].filter(Boolean).join(' ') || undefined}
      onClick={start(p)}
      data-start-focus={first ? '' : undefined}
      data-testid={`start-part-${p}`}
    >
      {text}
    </button>
  );
  const reasons = missing || mode === 'pending' ? [] : PARTS.filter((p) => blocked(p));
  const text = missed ? START_MISSED : canCount ? START_TEXT : START_TEXT_NO_COUNT;

  const sentence = <p className={largeText ? `${styles.text} ${styles.after}` : styles.text} id="start-text" data-missed={missed ? '' : undefined}>{text}</p>;

  const whyNoChords = noChords ? (
    <p className={largeText && mode === 'pick' ? styles.why : `${styles.why} ${styles.noChords}`} role="status" data-testid="completed-job-message">
      {shortWhy(noChords)}
    </p>
  ) : null;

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
            <button type="button" className={styles.quiet} onClick={act(onCancel)} data-testid="start-cancel">
              Cancel
            </button>
          </div>
        ) : (
          <>
            <h2 className={styles.title} id="start-title">
              {START_TITLE}
            </h2>
            {/* The title and the X stay; what does not fit scrolls between them and the card's end. */}
            <div className={styles.body} ref={bodyRef} onScroll={readMore}>
              {largeText ? null : sentence}
              <div className={styles.row} role="group" aria-labelledby="start-title">
                {PARTS.map((p, i) => partButton(p, partLabel(p), i === 0))}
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
                <button type="button" className={styles.quiet} aria-describedby={missed ? 'start-text' : undefined} onClick={act(() => onStart(null))} data-testid="start-whole">
                  {START_WHOLE}
                </button>
              </div>
              {largeText ? whyNoChords : null}
            </div>
            <button type="button" className={styles.close} onClick={onClose} aria-label={START_CLOSE} data-testid="start-close">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </>
        )}
        {/* Outside the part that scrolls, so it is read at first open. Large text: inside it, or it would leave the choices no room. */}
        {largeText && mode === 'pick' ? null : whyNoChords}
      </section>
    </div>
  );
}

export default StartCard;
