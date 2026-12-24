'use client';

/**
 * One song's loops on /loops: choose parts, make them, download them (29C loops redesign).
 *
 * Top to bottom, every action at the TOP (Jon: no primary actions at the bottom):
 *   1. "Choose parts": six stem chips, multi-select (role=group, aria-pressed). Every part that
 *      was made starts selected; a part this song was not made with is a disabled chip that says
 *      "Not made for this song" (older songs, made before PR 1133 gave every song all six).
 *   2. ONE lime primary whose label follows the state, scoped to the chosen parts:
 *      "Make 24 loops" → "Making loops… 12 of 24" (with a progress bar) → "Download 24 loops (ZIP)".
 *   3. One quiet line: "24-bit WAV, one bar each. Drag any loop into your DAW."
 *   4. The loops, grouped by part under h3 headings, chosen parts only.
 * On a phone, 1 and 2 stick to the top while the loops scroll (loops-page.css `.lp-dock`).
 *
 * THE CUT IS WHOLE-SONG. POST /api/jobs/:id/loops takes no body and writes one loop_requests row
 * per job; worker/loop_cutter.py then cuts every uncut loop of that job. There is no way to ask
 * for some stems only without a column on loop_requests (a database change) and a worker filter.
 * So "Make" cuts the whole song, while the button counts, the progress and the ZIP follow the
 * chosen parts only; and as soon as every chosen loop is cut, Download is offered even if other
 * parts are still being made.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Job, Loop } from '@stem-loops/types';
import { LoopCard } from '@/components/LoopCard';
import { downloadLoopPack } from '@/lib/zipLoops';
import {
  LOOPS_CLOSED_SHORT,
  expiresAtMsOf,
  loopsWindowOpen,
  type LoopsClosedReason,
} from '@/lib/loops/availability';

// Stable stem order for the filter tabs (guitar is first-class, never 'piano').
// THE stem order, the mixer's (Story 2.1; brand book A3). test/brand-tokens.test.mjs pins it.
const STEM_ORDER = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
export { STEM_ORDER };

/** The chip and heading name of each part. */
export const STEM_LABEL: Readonly<Record<string, string>> = {
  drums: 'Drums',
  bass: 'Bass',
  guitar: 'Guitar',
  keys: 'Keys',
  vocals: 'Vocals',
  other: 'Other',
};

/** The disabled chip's reason, for a part this song was not made with. */
export const NOT_MADE_COPY = 'Not made for this song';

/** How often the retention window is re-checked while the page is open, in ms. */
export const WINDOW_CHECK_MS = 30 * 1000;

/** How often to re-poll while a cut is running, in ms. */
export const CUT_POLL_MS = 2500;
/** Stop polling a cut that has not finished after this long, and say so. */
export const CUT_POLL_MAX_MS = 10 * 60 * 1000;

type LoopRow = Loop & { signed_url?: string | null };

/** A loop whose WAV exists in R2. Migration 033: `cut_at` null means described, not cut. */
export function isCut(loop: Pick<LoopRow, 'cut_at'>): boolean {
  return loop.cut_at !== null && loop.cut_at !== undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The parts this song was made with: `requested_stems` when the job carries it (it decides which
 * loop rows exist), else the stems its loop rows name. Always in STEM_ORDER.
 */
export function partsMade(requested: readonly string[] | null | undefined, loops: readonly Pick<Loop, 'stem'>[]): string[] {
  const fromRows = new Set(loops.map((l) => l.stem));
  const req = Array.isArray(requested) && requested.length ? new Set(requested) : null;
  return STEM_ORDER.filter((s) => (req ? req.has(s) || fromRows.has(s) : fromRows.has(s)));
}

/** The primary action's state, from the chosen loops. Pure so tests can read it without a DOM. */
export type PrimaryState =
  | { kind: 'none' }
  | { kind: 'make'; count: number }
  | { kind: 'making'; done: number; total: number }
  | { kind: 'download'; count: number };

export function primaryState(chosen: readonly Pick<LoopRow, 'cut_at'>[], cutting: boolean): PrimaryState {
  if (chosen.length === 0) return { kind: 'none' };
  const done = chosen.filter(isCut).length;
  if (done === chosen.length) return { kind: 'download', count: done };
  if (cutting) return { kind: 'making', done, total: chosen.length };
  return { kind: 'make', count: chosen.length - done };
}

export interface LoopResultsDeps {
  /** POST /api/jobs/:id/loops — ask for the cut (the whole song: see the header). */
  requestCut: (jobId: string) => Promise<void>;
  /**
   * Re-read this job's loop rows so freshly cut ones (and their signed URLs) arrive.
   * Returns the rows, or nothing when it could not read them (the poll just tries again).
   */
  refresh: (jobId: string) => Promise<LoopRow[] | null | void>;
  /** The ZIP. Injectable so a test need not drive a real Blob/anchor. */
  zip: typeof downloadLoopPack;
}

const defaultDeps: LoopResultsDeps = {
  requestCut: async (jobId) => {
    const res = await fetch(`/api/jobs/${jobId}/loops`, { method: 'POST' });
    if (!res.ok) throw new Error(`cut request failed: ${res.status}`);
  },
  // NOT a page reload. A reload reset `cutting` mid-cut, so the page came back
  // showing part of the set beside a "Cut N loops" button and stopped polling (W4
  // browser journey j1), and it re-fetched every stem each time. The job page's own
  // poll has stopped (the job is `done`), so this component reads the rows itself.
  refresh: async (jobId) => {
    const res = await fetch(`/api/jobs/${jobId}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { loops?: unknown } | null;
    return Array.isArray(body?.loops) ? (body.loops as LoopRow[]) : null;
  },
  zip: downloadLoopPack,
};

export function LoopResults({
  job,
  deps = defaultDeps,
  closed = null,
  now = Date.now,
  onLoopsChange,
}: {
  job: Job & { title?: string | null; requested_stems?: string[] | null };
  deps?: LoopResultsDeps;
  /**
   * A reason the Make control must be off that the CALLER knows and this
   * component cannot (e.g. the job kept no stems). The retention window is
   * checked here, from `job.expires_at`, so a page left open past it turns off
   * by itself.
   */
  closed?: LoopsClosedReason | null;
  /** Clock seam for tests. */
  now?: () => number;
  /** Told the loop rows whenever they change (the page's list row says "Loops ready" once all are cut). */
  onLoopsChange?: (loops: readonly LoopRow[]) => void;
}) {
  // Rows read by the cut poll win over the props once there are any.
  const [fresh, setFresh] = useState<LoopRow[] | null>(null);
  const loops = useMemo(() => (fresh ?? job.loops ?? []) as LoopRow[], [fresh, job.loops]);
  // Bumped after every refresh, so a reply with an unchanged pending count still
  // schedules the next poll (the effect would otherwise not re-run).
  const [pollTick, setPollTick] = useState(0);
  const cutStarted = useRef<number | null>(null);
  const [zipping, setZipping] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [cutting, setCutting] = useState(false);
  const [cutError, setCutError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const partsLabelId = useId();
  const quietId = useId();

  const made = useMemo(() => partsMade(job.requested_stems, loops), [job.requested_stems, loops]);
  // Every part that was made starts chosen. A part is a key here, so a chip's state survives the poll.
  const [chosen, setChosen] = useState<readonly string[]>(made);
  const chosenSet = useMemo(() => new Set(chosen.filter((s) => made.includes(s))), [chosen, made]);
  const countByStem = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of loops) m.set(l.stem, (m.get(l.stem) ?? 0) + 1);
    return m;
  }, [loops]);

  useEffect(() => {
    onLoopsChange?.(loops);
  }, [loops, onLoopsChange]);

  // Jon, 2026-11-14: loops can be requested only while the song is kept.
  // Re-checked on a slow tick so a page left open across the line disables
  // itself instead of offering a press the server will refuse.
  const expiresAtMs = expiresAtMsOf(job.expires_at);
  const [windowOpen, setWindowOpen] = useState(() => loopsWindowOpen({ expiresAtMs }, now()));
  useEffect(() => {
    setWindowOpen(loopsWindowOpen({ expiresAtMs }, now()));
    if (expiresAtMs === null) return;
    const id = setInterval(() => setWindowOpen(loopsWindowOpen({ expiresAtMs }, now())), WINDOW_CHECK_MS);
    return () => clearInterval(id);
  }, [expiresAtMs, now]);
  const closedReason: LoopsClosedReason | null = closed ?? (windowOpen ? null : 'expired');

  // Migration 033: the worker records every loop and encodes none of them, so a
  // job can be `done` with a full set of rows and nothing yet in R2. Only a cut
  // row has bytes to offer; an uncut one has no signed URL (the API withholds
  // it) and must not be presented as a download.
  const pending = loops.filter((l) => !isCut(l)).length;
  const chosenLoops = useMemo(() => loops.filter((l) => chosenSet.has(l.stem)), [loops, chosenSet]);
  const chosenCut = useMemo(() => chosenLoops.filter(isCut), [chosenLoops]);
  const state = primaryState(chosenLoops, cutting);
  const title = job.title || 'stem-loops';

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // Once a cut is running, nothing pushes the finished rows here — poll until
  // the refresh brings them in. `pending` reaching 0 ends it via the re-render.
  useEffect(() => {
    if (!cutting || pending === 0) return;
    if (cutStarted.current !== null && Date.now() - cutStarted.current > CUT_POLL_MAX_MS) {
      setCutting(false);
      setCutError('This is taking longer than usual. Reload the page in a few minutes to check on your loops.');
      return;
    }
    let live = true;
    timer.current = setTimeout(async () => {
      try {
        const rows = await deps.refresh(job.id);
        if (live && rows) setFresh(rows);
      } catch {
        /* a failed read is retried on the next tick */
      }
      if (live) setPollTick((n) => n + 1);
    }, CUT_POLL_MS);
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [cutting, pending, deps, job.id, pollTick]);

  useEffect(() => {
    if (pending === 0) setCutting(false);
  }, [pending]);

  const onCut = useCallback(async () => {
    if (closedReason || cutting) return;
    setCutError(null);
    setCutting(true);
    cutStarted.current = Date.now();
    try {
      await deps.requestCut(job.id);
    } catch {
      setCutting(false);
      setCutError('We could not start making your loops. Try again.');
    }
  }, [deps, job.id, closedReason, cutting]);

  async function onZip() {
    if (zipping) return;
    setZipError(null);
    setZipping(true);
    try {
      await deps.zip(chosenCut, title);
    } catch {
      setZipError('We could not build the ZIP. Try again.');
    } finally {
      setZipping(false);
    }
  }

  const toggle = (stem: string) =>
    setChosen((cur) => (cur.includes(stem) ? cur.filter((s) => s !== stem) : [...cur, stem]));

  // A closed song (past its window, or kept no stems) cannot be cut. Its already-cut loops stay
  // downloadable unless the song itself is gone (expired).
  const blocked = closedReason !== null && (state.kind === 'make' || state.kind === 'making' || closedReason === 'expired');

  let primary: React.ReactNode;
  if (blocked) {
    primary = (
      <a href="/" className="jp-primary lp-primary" data-testid="remake-song">
        Make this song again
      </a>
    );
  } else if (state.kind === 'download') {
    primary = (
      <button
        type="button"
        onClick={onZip}
        aria-disabled={zipping || undefined}
        aria-busy={zipping}
        aria-describedby={quietId}
        className="jp-primary lp-primary"
        data-testid="zip-loops"
      >
        {zipping ? `Preparing ${plural(state.count, 'loop', 'loops')}…` : `Download ${plural(state.count, 'loop', 'loops')} (ZIP)`}
      </button>
    );
  } else if (state.kind === 'make' || state.kind === 'making') {
    const making = state.kind === 'making';
    primary = (
      <button
        type="button"
        onClick={onCut}
        aria-disabled={making || undefined}
        aria-busy={making}
        aria-describedby={quietId}
        className="jp-primary lp-primary"
        data-testid="cut-loops"
      >
        {making ? `Making loops… ${state.done} of ${state.total}` : `Make ${plural(state.count, 'loop', 'loops')}`}
      </button>
    );
  } else {
    primary = (
      <button type="button" className="jp-primary lp-primary" disabled data-testid="no-parts">
        Choose at least one part
      </button>
    );
  }

  const shownStems = made.filter((s) => chosenSet.has(s));

  return (
    <div className="loop-results" data-testid="loop-results">
      <p className="lp-parts-label" id={partsLabelId}>
        Choose parts
      </p>
      <div className="lp-dock" data-testid="lp-dock">
        <div className="lp-parts">
          <div className="lp-chips" role="group" aria-labelledby={partsLabelId} data-testid="lp-parts">
            {STEM_ORDER.map((s) => {
              const isMade = made.includes(s);
              const n = countByStem.get(s) ?? 0;
              return (
                <button
                  key={s}
                  type="button"
                  className="lp-chip"
                  data-stem={s}
                  data-testid="lp-chip"
                  aria-pressed={isMade ? chosenSet.has(s) : false}
                  disabled={!isMade}
                  aria-label={isMade ? `${STEM_LABEL[s]}, ${plural(n, 'loop', 'loops')}` : `${STEM_LABEL[s]}, ${NOT_MADE_COPY.toLowerCase()}`}
                  title={isMade ? undefined : NOT_MADE_COPY}
                  onClick={() => toggle(s)}
                >
                  <span className="lp-chip-mark" aria-hidden="true" />
                  <span className="lp-chip-name">{STEM_LABEL[s]}</span>
                  <span className="lp-chip-n">{isMade ? n : '–'}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="lp-action">
          {primary}
          {state.kind === 'making' && !blocked && (
            <div
              className="lp-progress"
              role="progressbar"
              aria-label="Making loops"
              aria-valuemin={0}
              aria-valuemax={state.total}
              aria-valuenow={state.done}
              data-testid="cut-progress"
            >
              <span className="lp-progress-fill" style={{ width: `${Math.round((state.done / Math.max(1, state.total)) * 100)}%` }} />
            </div>
          )}
        </div>
      </div>

      {made.length < STEM_ORDER.length && (
        <p className="lp-parts-note" data-testid="lp-not-made">
          {STEM_ORDER.filter((s) => !made.includes(s)).map((s) => STEM_LABEL[s]).join(', ')}: {NOT_MADE_COPY.toLowerCase()}.
          {' '}This song was split into fewer parts when it was added.
        </p>
      )}
      {blocked ? (
        <p className="lp-quiet" id={quietId} role="status" data-testid="cut-closed" data-reason={closedReason ?? ''}>
          {LOOPS_CLOSED_SHORT[closedReason as LoopsClosedReason]}
        </p>
      ) : (
        <p className="lp-quiet" id={quietId} data-testid="cut-explainer">
          {state.kind === 'making'
            ? 'This takes about a minute. Stay on this page or come back later: your loops will be here.'
            : '24-bit WAV, one bar each. Drag any loop into your DAW.'}
        </p>
      )}
      {zipError && (
        <p role="alert" className="lp-alert" data-testid="zip-error">
          {zipError}
        </p>
      )}
      {cutError && (
        <p role="alert" className="lp-alert" data-testid="cut-error">
          {cutError}
        </p>
      )}

      {shownStems.map((s) => {
        const rows = loops.filter((l) => l.stem === s);
        const cut = rows.filter(isCut);
        if (!cut.length) return null;
        return (
          <section key={s} className="lp-group" data-stem={s} aria-labelledby={`lp-g-${s}`} data-testid="lp-group">
            <h3 className="lp-group-h" id={`lp-g-${s}`}>
              <span className="lp-group-mark" aria-hidden="true" />
              {STEM_LABEL[s]}
              <span className="lp-group-n">{plural(cut.length, 'loop', 'loops')}</span>
            </h3>
            <ul className="loop-grid">
              {rows.map((loop, i) => (isCut(loop) ? <LoopCard key={loop.id} loop={loop} n={i + 1} /> : null))}
            </ul>
          </section>
        );
      })}
      {state.kind === 'make' && !blocked && chosenCut.length === 0 && (
        <p className="lp-muted lp-empty-loops">Your loops will appear here, grouped by part.</p>
      )}
    </div>
  );
}
