'use client';

/**
 * "All chords": the whole song as a chord sheet. A heading per section, four bars to a line, a bar
 * never split over two lines. The same bars, names and "where am I" as the play screen, because both
 * read the one model (buildPhoneModel). With `onJump` each bar is a button that goes there; without it
 * (a shared chart has no sound) the bars are plain text.
 *
 * A song with no usable beat grid has no bars to draw: its chords stand four to a line instead.
 */
import { memo, useEffect, useMemo, useRef } from 'react';
import type { OverlayRun } from './ChordOverlay.helpers.ts';
import { type PhoneModel, cellIndexAt, leadSheetSymbol, phoneBarLabel } from './ChordPhone.helpers.ts';
import { formatTime } from '../lib/play/sections.ts';
import styles from './ChordSheet.module.css';

/** After the person scrolls the sheet, it stops following the song for this long. */
const FOLLOW_PAUSE_MS = 4000;
const DENSE_CHARS = 5;
/** A chord this little after its bar line belongs on it. */
const CHORD_LATE_SEC = 0.2;

export interface ChordSheetProps {
  readonly model: PhoneModel;
  readonly runs: readonly OverlayRun[];
  /** Null: no player here, no bar is marked. */
  readonly positionSec: number | null;
  /** The chord at the playhead, or -1. */
  readonly activeIdx: number;
  /** Go to this second. */
  readonly onJump?: (sec: number) => void;
}

interface BarProps {
  readonly model: PhoneModel;
  readonly runs: readonly OverlayRun[];
  readonly cell: number;
  readonly current: boolean;
  /** The sounding chord, for the current bar only (-1 elsewhere, so only one bar re-renders). */
  readonly activeIdx: number;
  readonly onJump?: (sec: number) => void;
}

const Bar = memo(function Bar({ model, runs, cell, current, activeIdx, onJump }: BarProps) {
  const c = model.cells[cell];
  const names = c.slots.map((s) => leadSheetSymbol(runs[s.runIndex]));
  // At a bar line the sounding chord can still be the one before (a chord starts a hair late): then the first.
  const now = current ? (c.slots.find((s) => s.runIndex === activeIdx) ?? c.slots[0])?.runIndex : -1;
  // Onto the chord itself when it starts just after the bar line.
  const first = c.slots.length ? runs[c.slots[0].runIndex].startSec : c.startSec;
  const to = Math.max(0, first > c.startSec && first - c.startSec < CHORD_LATE_SEC ? first : c.startSec);
  const common = {
    className: styles.bar,
    'aria-label': phoneBarLabel(model, runs, cell).replace(/^Bar/, model.mode === 'bars' ? 'Bar' : 'Chord'),
    'aria-current': current ? ('true' as const) : undefined,
    'data-dense': names.length > 2 || names.some((n) => n.length > DENSE_CHARS) ? '' : undefined,
    'data-cell': cell,
    'data-testid': `sheet-bar-${cell}`,
  };
  const chords = names.map((n, i) => (
    <span key={c.slots[i].runIndex} className={c.slots[i].runIndex === now ? `${styles.chord} ${styles.now}` : styles.chord}>
      {n}
    </span>
  ));
  return onJump ? (
    <button type="button" {...common} onClick={() => onJump(to)}>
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

export function ChordSheet({ model, runs, positionSec, activeIdx, onJump }: ChordSheetProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const current = cellIndexAt(model, positionSec);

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
  useEffect(() => {
    const box = scrollParent(root.current);
    if (!box) return undefined;
    const on = () => {
      scrolledAt.current = Date.now();
    };
    box.addEventListener('wheel', on, { passive: true });
    box.addEventListener('touchmove', on, { passive: true });
    return () => {
      box.removeEventListener('wheel', on);
      box.removeEventListener('touchmove', on);
    };
  }, []);
  useEffect(() => {
    if (current < 0 || Date.now() - scrolledAt.current < FOLLOW_PAUSE_MS) return;
    const box = scrollParent(root.current);
    const bar = root.current?.querySelector(`[data-cell="${current}"]`);
    if (!box || !bar) return;
    const b = box.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - b.height / 3;
  }, [current]);

  return (
    <div ref={root} className={styles.sheet} data-testid="chord-sheet" data-mode={model.mode}>
      {blocks.map((b, i) => {
        const sec = b.section >= 0 ? model.sections[b.section] : null;
        const at = formatTime(sec ? sec.startSec : 0);
        return (
          <section key={`${b.section}-${i}`} className={styles.section}>
            {model.sections.length > 0 ? (
              <h3 className={styles.heading}>
                {sec?.name ?? 'Start'}
                <span className={styles.time}>{` \u00b7 ${at}`}</span>
              </h3>
            ) : null}
            <div className={styles.lines}>
              {b.lines.map((cells) => (
                <div key={cells[0]} className={styles.line}>
                  {cells.map((c) => (
                    <Bar key={c} model={model} runs={runs} cell={c} current={c === current} activeIdx={c === current ? activeIdx : -1} onJump={onJump} />
                  ))}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** Why there is no sheet to show yet, or at all. */
export function ChordSheetStatus({ text }: { text: string }) {
  return (
    <p className={styles.status} role="status" data-testid="completed-job-message">
      {text}
    </p>
  );
}
