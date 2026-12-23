'use client';

/**
 * How to play the chord that was tapped. A non-modal sheet (Sheet modal={false}): the
 * song keeps playing and the chords stay in view. It knows nothing about the engine:
 * it is given chord names and a play/pause callback, so another page can reuse it.
 * The page that opens it decides what stays live around it and when a tap closes it.
 */

import { type MouseEvent as ReactMouseEvent, useEffect, useState } from 'react';
import { type Instrument, type ShapeChord, parseChord, shapeFor, spokenNote } from '@/lib/play/chord-shapes';
import { FretDiagram, PianoDiagram } from './ChordShape';
import { Sheet } from './Sheet';
import styles from './ChordShapeSheet.module.css';

export const SHAPE_INSTRUMENT_KEY = 'sl.play.shapeInstrument.v1';
export const SHAPE_FOLLOW_KEY = 'sl.play.shapeFollow.v1';
export const NO_SHAPE = 'No shape yet';
const INSTRUMENTS: readonly (readonly [Instrument, string])[] = [['guitar', 'Guitar'], ['ukulele', 'Ukulele'], ['piano', 'Piano']];

function readKey(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function writeKey(key: string, v: string): void {
  try {
    globalThis.localStorage?.setItem(key, v);
  } catch {
    /* private mode: kept for this page only */
  }
}

/** The chord without its slash bass: "C/E" -> "C". */
const plainName = (name: string): string => name.replace(/\/[A-G][♯♭]?$/, '');

function ShapeView({ chord, instrument, small = false }: { readonly chord: ShapeChord; readonly instrument: Instrument; readonly small?: boolean }) {
  const parsed = parseChord(chord.label);
  if (!parsed) return <p className={styles.none}>{small ? chord.name : `No shape for ${chord.name}.`}</p>;
  const all = parsed.bass ? [parsed.bass, ...parsed.notes.filter((n) => n.pc !== parsed.bass?.pc)] : parsed.notes;
  const notes = (
    <span className={styles.notes} data-testid={small ? undefined : 'shape-notes'}>
      <span aria-hidden="true">{all.map((n) => n.name).join(' ')}</span>
      <span className={styles.sr}>{all.map((n) => spokenNote(n.name)).join(', ')}</span>
    </span>
  );
  if (instrument === 'piano') return small ? notes : <PianoDiagram chord={parsed} spoken={chord.spoken} className={styles.piano} />;
  const shape = shapeFor(parsed, instrument);
  if (!shape)
    return (
      <p className={styles.none}>
        {NO_SHAPE}
        {small ? null : <span className={styles.noneNotes}>Notes: {notes}</span>}
      </p>
    );
  return (
    <>
      <FretDiagram shape={shape} instrument={instrument} spoken={parsed.bass ? chord.spoken.replace(/ over .*$/, '') : chord.spoken} className={small ? styles.fretsSmall : styles.frets} />
      {parsed.bass && !small ? (
        <p className={styles.bass} data-testid="shape-bass">
          {`Shape for ${plainName(chord.name)}. Bass note: ${parsed.bass.name}.`}
        </p>
      ) : null}
    </>
  );
}

/** A mouse press leaves the focus where it was, so Space stays Play and Pause. Focus on one of the
    sheet's own buttons (Close, when the sheet was opened with a key) moves to the sheet itself. */
const keepFocus = (e: ReactMouseEvent) => {
  e.preventDefault();
  const sheet = e.currentTarget.closest<HTMLElement>('[role="dialog"]');
  if (!sheet?.contains(globalThis.document.activeElement)) return;
  sheet.tabIndex = -1;
  sheet.focus();
};

export interface ChordShapeSheetProps {
  /** The tapped chord; null = closed. */
  readonly chord: ShapeChord | null;
  /** Which tap that is, when `chord` can change without a new one (a capo moves it). Default: `chord` itself. */
  readonly tap?: object | null;
  /** The chord sounding now and the one after it, for "Follow the song". */
  readonly now: (ShapeChord & { readonly at: number }) | null;
  readonly next: ShapeChord | null;
  /** The instrument shown until one is picked on this device. */
  readonly defaultInstrument: Instrument;
  readonly playing: boolean;
  readonly canPlay: boolean;
  readonly onTogglePlay: () => void;
  readonly onClose: () => void;
  readonly returnFocus?: () => HTMLElement | null;
  /** Opened with a mouse or finger: focus goes to the sheet, not to Close, so Space still plays. */
  readonly byPointer?: boolean;
  /** The capo that makes the whole song easiest on guitar, shown on the Guitar tab. */
  readonly easiest?: { readonly capo: number; readonly on: boolean; readonly onToggle: () => void } | null;
}

export function ChordShapeSheet({ chord, tap = chord, now, next, defaultInstrument, playing, canPlay, onTogglePlay, onClose, returnFocus, byPointer = false, easiest = null }: ChordShapeSheetProps) {
  const [picked, setPicked] = useState<Instrument | null>(null);
  const [follow, setFollow] = useState(false);
  useEffect(() => {
    const v = readKey(SHAPE_INSTRUMENT_KEY);
    setPicked(INSTRUMENTS.find(([id]) => id === v)?.[0] ?? null);
    setFollow(readKey(SHAPE_FOLLOW_KEY) === '1');
  }, []);
  const instrument = picked ?? defaultInstrument;
  // Following: a tapped chord is shown until the next chord sounds. With nothing sounding yet it stays.
  const [tapped, setTapped] = useState<object | null>(null);
  const [heldBy, setHeldBy] = useState<number | null>(null);
  if (tap !== tapped) {
    setTapped(tap);
    setHeldBy(tap ? (now?.at ?? null) : null);
  } else if (heldBy !== null && now?.at !== heldBy) setHeldBy(null);
  const live = follow && now !== null && heldBy === null;
  const shown = live ? now : chord;
  const capo = instrument === 'guitar' ? easiest : null;
  return (
    <Sheet open={chord !== null} onClose={onClose} labelledBy="shape-title" modal={false} focusDialog={byPointer} returnFocus={returnFocus} testId="shape-sheet" className={styles.layer}>
      <div className={styles.head}>
        <h2 id="shape-title" className={styles.title}>
          <span className={[styles.name, live && styles.live, capo && (shown?.name.length ?? 0) > 5 && styles.nameSmall].filter(Boolean).join(' ')} aria-hidden="true" data-testid="shape-name" data-live={live ? 'true' : undefined}>
            {shown?.name}
          </span>
          <span className={styles.sr}>{`How to play ${shown?.spoken ?? ''}`}</span>
        </h2>
        {capo ? (
          <button type="button" className={`${styles.tab} ${styles.capo}`} aria-pressed={capo.on} onMouseDown={keepFocus} onClick={capo.onToggle} data-testid="shape-capo">
            {`Easiest: Capo ${capo.capo}`}
          </button>
        ) : null}
        <button type="button" className={styles.close} onClick={onClose} aria-label="Close" data-autofocus data-testid="shape-close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <div className={styles.tabs} role="group" aria-label="Instrument">
        {INSTRUMENTS.map(([id, text]) => (
          <button
            key={id}
            type="button"
            className={styles.tab}
            aria-pressed={instrument === id}
            onMouseDown={keepFocus}
            onClick={() => {
              setPicked(id);
              writeKey(SHAPE_INSTRUMENT_KEY, id);
            }}
            data-testid={`shape-tab-${id}`}
          >
            {text}
          </button>
        ))}
      </div>
      <div className={instrument === 'piano' ? `${styles.view} ${styles.viewPiano}` : styles.view} data-testid="shape-view">
        {shown ? (
          <div className={styles.main}>
            <ShapeView chord={shown} instrument={instrument} />
          </div>
        ) : null}
        {live && next ? (
          <div className={styles.next} data-testid="shape-next">
            <span className={styles.nextLabel}>
              Next <b>{next.name}</b>
            </span>
            <ShapeView chord={next} instrument={instrument} small />
          </div>
        ) : null}
      </div>
      <div className={styles.foot}>
        <button
          type="button"
          role="switch"
          aria-checked={follow}
          className={styles.follow}
          onMouseDown={keepFocus}
          onClick={() => {
            setFollow(!follow);
            setHeldBy(null);
            writeKey(SHAPE_FOLLOW_KEY, follow ? '0' : '1');
          }}
          data-testid="shape-follow"
        >
          <span className={styles.track} aria-hidden="true">
            <span className={styles.thumb} />
          </span>
          Follow the song
        </button>
        <button type="button" className={styles.play} aria-label={playing ? 'Pause' : 'Play'} disabled={!canPlay} onClick={onTogglePlay} data-testid="shape-play">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
            {playing ? <path d="M6 5h4v14H6zM14 5h4v14h-4z" /> : <path d="M8 5v14l11-7z" />}
          </svg>
        </button>
      </div>
    </Sheet>
  );
}

export default ChordShapeSheet;
