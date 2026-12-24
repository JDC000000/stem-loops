'use client';

/**
 * "All chords": the whole song as a chord sheet. A heading per section, four bars to a line, a bar
 * never split over two lines. The same bars, names and "where am I" as the play screen, because both
 * read the one model (buildPhoneModel). With `onJump` each bar is a button that goes there; without it
 * (a shared song has no sound) the bars are plain text.
 *
 * A song with no usable beat grid has no bars to draw: its chords stand four to a line instead.
 */
import { type CSSProperties, Fragment, memo, useEffect, useMemo, useRef } from 'react';
import type { OverlayRun } from './ChordOverlay.helpers.ts';
import { type PhoneModel, leadSheetSymbol, phoneBarLabel } from './ChordPhone.helpers.ts';
import { formatTime } from '../lib/play/sections.ts';
import styles from './ChordSheet.module.css';

/** After the person scrolls the sheet, it stops following the song for this long. */
export const FOLLOW_PAUSE_MS = 4000;
/** A longer name, or a third chord in the bar, takes the smaller size. */
const DENSE_CHARS = 5;
/** A chord this little after its bar line belongs on it. */
const CHORD_LATE_SEC = 0.2;

export interface ChordSheetProps {
  readonly model: PhoneModel;
  readonly runs: readonly OverlayRun[];
  /** The bar being played (cellIndexAt), or -1: no bar is marked. */
  readonly current: number;
  /** The chord at the playhead, or -1. */
  readonly activeIdx: number;
  /** How the current bar and its sounding chord look: ChordOverlay's, so the song's "now" has one colour. */
  readonly mark: { readonly bar: (isCurrent: boolean) => CSSProperties; readonly chord: (isCurrent: boolean) => CSSProperties };
  /** Go to second `sec`. `midSec`, the middle of the section the bar is listed under, says which loop the bar is in: bar lines and section lines need not meet. */
  readonly onJump?: (sec: number, midSec: number) => void;
}

/** Where a tap on a bar goes: its start, or its first chord when that starts just after the bar line. */
export function barJumpSec(model: PhoneModel, runs: readonly Pick<OverlayRun, 'startSec'>[], cell: number): number {
  const c = model.cells[cell];
  const first = c.slots.length ? runs[c.slots[0].runIndex].startSec : c.startSec;
  return Math.max(0, first > c.startSec && first - c.startSec < CHORD_LATE_SEC ? first : c.startSec);
}

/** A long name breaks before its bass note or bracket ("C♯m7♭5" / "/G♯"), not in the middle of a word. */
function ChordName({ text }: { text: string }) {
  return text.split(/(?=[/(])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}

interface BarProps extends Omit<ChordSheetProps, 'current'> {
  readonly cell: number;
  readonly current: boolean;
}

const Bar = memo(function Bar({ model, runs, cell, current, activeIdx, mark, onJump }: BarProps) {
  const c = model.cells[cell];
  // A section can be a beat or two short of whole bars, so its last bar's own middle can lie past its end.
  const home = c.section >= 0 ? model.sections[c.section] : c;
  const names = c.slots.map((s) => leadSheetSymbol(runs[s.runIndex]));
  // Round a bar line the sounding chord can be one this bar does not show: the bar before's (a chord starts a
  // hair late: then the first here), or already the next bar's (it starts a hair early: then the last here).
  const last = c.slots[c.slots.length - 1];
  const now = current ? (c.slots.find((s) => s.runIndex === activeIdx) ?? (last && activeIdx > last.runIndex ? last : c.slots[0]))?.runIndex : -1;
  const common = {
    className: styles.bar,
    style: mark.bar(current),
    'aria-label': phoneBarLabel(model, runs, cell).replace(/^Bar/, model.mode === 'bars' ? 'Bar' : 'Chord'),
    'aria-current': current ? ('true' as const) : undefined,
    'data-dense': names.length > 2 || names.some((n) => n.length > DENSE_CHARS) ? '' : undefined,
    'data-cell': cell,
    'data-testid': `sheet-bar-${cell}`,
  };
  const chords = names.map((n, i) => (
    <span key={c.slots[i].runIndex} className={styles.chord} style={mark.chord(c.slots[i].runIndex === now)}>
      <ChordName text={n} />
    </span>
  ));
  return onJump ? (
    <button type="button" {...common} onClick={() => onJump(barJumpSec(model, runs, cell), (home.startSec + home.endSec) / 2)}>
      {chords}
    </button>
  ) : (
    <div role="group" {...common}>
      {chords}
    </div>
  );
});

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/** Memoised: the player renders many times a second, the sheet only when the bar or the chord changes. */
export const ChordSheet = memo(function ChordSheet({ model, runs, current, activeIdx, mark, onJump }: ChordSheetProps) {
  const root = useRef<HTMLDivElement | null>(null);

  // One block per section, holding its lines of four.
  const blocks = useMemo(() => {
    const out: { section: number; lines: (readonly number[])[] }[] = [];
    for (const l of model.lines) {
      const last = out[out.length - 1];
      if (last && last.section === l.section) last.lines.push(l.cells);
      else out.push({ section: l.section, lines: [l.cells] });
    }
    return out;
  }, [model]);

  // The current bar stays in view, unless the person is reading somewhere else.
  const scrolledAt = useRef(-Infinity);
  const followedTo = useRef(-1);
  useEffect(() => {
    const box = scrollParent(root.current);
    if (!box) return undefined;
    const on = () => {
      scrolledAt.current = Date.now();
    };
    // Tab and the arrow keys move through the sheet too.
    const by = ['wheel', 'touchmove', 'keydown'] as const;
    for (const e of by) box.addEventListener(e, on, { passive: true });
    // The scroll bar sends none of those, only the scroll itself; the sheet's own scroll does not count.
    const onScroll = () => {
      if (Math.abs(box.scrollTop - followedTo.current) > 1) on();
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      box.removeEventListener('scroll', onScroll);
      for (const e of by) box.removeEventListener(e, on);
    };
  }, []);
  useEffect(() => {
    if (current < 0 || Date.now() - scrolledAt.current < FOLLOW_PAUSE_MS) return;
    const box = scrollParent(root.current);
    const bar = root.current?.querySelector(`[data-cell="${current}"]`);
    if (!box || !bar) return;
    const b = box.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) {
      box.scrollTop += r.top - b.top - b.height / 3;
      followedTo.current = box.scrollTop; // read back: the browser stops at the end of the sheet
    }
  }, [current]);

  // Under the sheet's own title in the player; straight under the song's name on a shared song.
  const Heading = onJump ? 'h3' : 'h2';
  return (
    <div ref={root} className={styles.sheet} data-testid="chord-sheet" data-mode={model.mode}>
      {blocks.map((b, i) => {
        const sec = b.section >= 0 ? model.sections[b.section] : null;
        return (
          <section key={`${b.section}-${i}`} className={styles.section}>
            {model.sections.length > 0 ? (
              <Heading className={styles.heading}>
                {sec?.name ?? 'Start'}
                <span className={styles.time}>{` \u00b7 ${formatTime(sec ? sec.startSec : 0)}`}</span>
              </Heading>
            ) : null}
            <div className={styles.lines}>
              {b.lines.map((cells) => (
                <div key={cells[0]} className={styles.line}>
                  {cells.map((c) => (
                    <Bar key={c} model={model} runs={runs} cell={c} current={c === current} activeIdx={c === current ? activeIdx : -1} mark={mark} onJump={onJump} />
                  ))}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
});

/** Why there is no sheet to show yet, or at all. */
export function ChordSheetStatus({ text }: { text: string }) {
  return (
    <p className={styles.status} role="status" data-testid="completed-job-message">
      {text}
    </p>
  );
}
