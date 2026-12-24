// Live chord overlay — Variant Y (free tier) wedge component.
// Decision record: claude/phase-2-y1-chord-model-decision.md v1.3 §1.6a.
//
// Pipeline: tab-capture → cqt-frontend → chordnet-session → smoothChordLogits
//           → collapseRuns → timeline render.
//
// NOT WIRED (parked 2026-11-05). This component exposes `onChordEdit` and
// `onChordLabelEdit`, but NOTHING consumes them. So the "Change chord" editor
// is HIDDEN unless one of them is passed (Phase A, 2026-11-21: a picker that
// drops the pick is a broken button): with no handler, chord cells and chips
// are plain, non-interactive text. History: jobs/[id]/page.tsx mounts
// <ChordOverlay jobId={...} /> with no handler, so every correction a user
// makes is dropped on the floor. The write path behind them is also
// incomplete -- play.chords.json carries neither `track_hash` nor
// `alphabet_sha`, both of which /api/chord-edits requires and chord_edits
// has as NOT NULL, and no part of the system computes a track_hash at all.
// The props are kept as the integration seam, deliberately: the flywheel
// feeds the Y1 chord model, and Variant Y is paused pending a WASM librosa
// port, so there is no consumer for the data yet. Do not describe this path
// as working, and do not wire a handler without closing the write path first.
// Full finding + the four options considered: issue #135.
// This component owns no state beyond the UI.
'use client';

import {
  type CSSProperties,
  type FC,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { N_CHORD_CLASSES } from '../chord/alphabet.ts';
import {
  type ChordnetSession,
  loadChordnetSession,
  resolveModelUrl,
} from '../chord/chordnet-session.ts';
import { computeCQT, loadCqtPlan } from '../chord/cqt-frontend.ts';
import { collapseRuns, smoothChordLogits } from '../chord/smoother.ts';
import { type PlayChordsResult, usePlayChords } from '../chord/play-chords-loader.ts';
import {
  type TabCapture,
  UnsupportedBrowserError,
  checkTabCaptureSupport,
  startTabCapture,
} from '../chord/tab-capture.ts';
import type { ChordPlayheadProps, LoopRegion } from '../lib/play/types.ts';
import { SHAPE_TAP_ATTR, type ShapeChord } from '../lib/play/chord-shapes.ts';
import { type CapoAdvice, easiestCapo } from '../lib/play/easiest-capo.ts';
import {
  type BeatGrid,
  type LineBox,
  type PhoneModel,
  CELL_HEAD_PX,
  SLOT_PAD_PX,
  beatInCell,
  buildPhoneModel,
  cellIndexAt,
  layoutLine,
  leadSheetSymbol,
  lineIndexOfCell,
  nextChord,
  nextLineIndex,
  phoneBarLabel,
  phoneSlotLabel,
  positionLabel,
  spokenSymbol,
  TALL_NOW_PX,
  TALLER_NOW_PX,
  growScale,
  linesThatFit,
  MAX_LINES,
  grownFontPx,
  stageChromePx,
  STAGE_GAP_PX,
  MIN_LINE_SCALE,
  COUNTDOWN_ROW_PX,
  COUNTDOWN_SEGMENTS,
  type CountdownState,
  countdownState,
  countdownText,
  splitRaised,
} from './ChordPhone.helpers.ts';
import {
  NOW_PX,
  NOW_NEXT_GAP_PX,
  NOW_SIZES,
  RAISED_SCALE,
  nameWidthPx,
  nowFitCandidates,
  nowFitWidthPx,
  chooseNowLayout,
  type NowFit,
} from './now-fit.ts';
import {
  type ChordAlternative,
  type ChordEdit,
  type ChordLabelEdit,
  type OverlayRun,
  MAX_PX_PER_SEC,
  NARROW_BREAKPOINT_PX,
  WRAP_DEFAULT_ROW_SEC,
  WRAP_MAX_ROW_SEC,
  activeRunIndex,
  alternativeSpoken,
  alternativeText,
  buildChordEdit,
  buildChordLabelEdit,
  CHIP_FULL_PAD_PX,
  CHIP_TIGHT_FONT_PX,
  CURRENT_CHORD_FONT_PX,
  chipContentPx,
  chipDensity,
  segmentDensityCounts,
  displayRuns,
  zoomCeilingPxPerSec,
  MAX_TIMELINE_PX,
  estimateLabelPx,
  makeCanvasMeasurer,
  readablePxPerSec,
  CHIP_FONT_PX,
  type LabelMeasure,
  chordAlternatives,
  classIndexOrNull,
  classifyLabel,
  clampPxPerSec,
  completedJobStatus,
  displayText,
  durationSec,
  formatTime,
  isManualScroll,
  layoutRows,
  layoutTapRows,
  layoutTapStrip,
  stripCentreSec,
  stripMinPxPerSec,
  stripRulerTicks,
  stripScrollLeftForCentre,
  stripVisibleSec,
  type StripLayout,
  wrapPaintBudgetPx,
  markMonotoneRuns,
  observationsToRuns,
  playheadGeometry,
  ppsToSlider,
  resolveAutoScroll,
  rootHue,
  runAriaLabel,
  spokenText,
  sliderToPps,
} from './ChordOverlay.helpers.ts';

export type { ChordEdit, ChordLabelEdit };

// Visual constants for the timeline.
const RULER_H = 20;
// The strip of a phone, where it is not drawn: nothing to lay out.
const EMPTY_STRIP: StripLayout = { boxes: [], row: { startSec: 0, segments: [] }, widthPx: 0, knotSec: [0, 0], knotPx: [0, 0] };
const GUTTER_PX = 44; // row-time labels in the wrapped (narrow) layout
const CHIP_H_STRIP = 36;
const CHIP_H_WRAP = 44; // touch target
const WRAP_ROW_GAP_PX = 6; // gap between wrapped rows; the playhead ring needs it

/**
 * `Partial<ChordPlayheadProps>` is how Story 3's one new prop arrives, and the
 * `Partial` is load-bearing: the existing mount in jobs/[id]/page.tsx passes
 * `jobId` only, so `positionSec` MUST be optional or that page stops compiling.
 * Extending the contract type rather than restating it means the compiler, not
 * a comment, is what keeps this in step with lib/play/types.ts.
 */
export interface ChordOverlayProps extends Partial<ChordPlayheadProps> {
  onStart?: () => void;
  onStop?: () => void;
  /**
   * Fired when the user picks a replacement chord that exists in the legacy
   * flat-60 vocabulary. Shape unchanged (class indices). Slash chords, 9ths,
   * sus, N and X have no class index, so they are NOT delivered here; use
   * `onChordLabelEdit` to collect every correction.
   */
  onChordEdit?: (edit: ChordEdit) => void;
  /** Fired for EVERY picked correction, carrying Harte label strings. */
  onChordLabelEdit?: (edit: ChordLabelEdit) => void;
  /** Override for tests. */
  modelUrl?: string;
  /**
   * Completed-job mode. When set, the overlay skips the live tab-capture path
   * entirely and renders the chord timeline produced by the worker (Klangio /
   * future internal model), loaded from R2 via `usePlayChords`. Omit (or pass
   * null) to get the default live-capture mode.
   */
  jobId?: string | null;
  /**
   * Completed-job mode with the chords handed in instead of loaded by job id: a shared set's
   * page (/s/<token>), whose visitor may not know the job id. Nothing is fetched. Keep the
   * object stable between renders (it is an effect dependency).
   */
  chords?: PlayChordsResult | null;
  /**
   * The job's beat grid (from its loops rows; see beatGridFromLoops). The
   * phone view draws bars with it when it fits the chords; absent or a poor
   * fit, the phone view shows a plain chord sequence (no invented beats).
   */
  beatGrid?: BeatGrid | null;
  /** Song sections: the phone view's "where am I" and its per-section re-anchoring. */
  sections?: readonly LoopRegion[];
  /** The section loop being played, if any (the phone view's Next follows it). */
  loop?: LoopRegion | null;
  /**
   * What to render (design v1.4, P1.1 / P1.2):
   *   'both'  (default) the phone chord view on narrow widths with the full
   *           chord chart below it, as before;
   *   'stage' the player's CHORD STAGE only: Now / Next, the beat row and two
   *           bar lines, at every width, filling its container. No chart, no
   *           zoom. When the song has no chords, `emptyStage` is rendered;
   *   'chart' the full chord chart only ("See all chords").
   */
  view?: 'both' | 'stage' | 'chart';
  /**
   * Stage view only: what to show when this song has no chords (P1.2
   * no-chords state). A function is given WHY when chords are unavailable
   * (the provider's reason, e.g. "usually on our end"; a load failure's "Refresh
   * the page"), or null when the song simply has none.
   */
  emptyStage?: ReactNode | ((reason: string | null) => ReactNode);
  /**
   * Stage view only: told the current and next chord names whenever they
   * change (never per frame), so the Mix sheet's header can show them while it
   * covers the stage. `null` when there is no current chord.
   */
  onNowNext?: (v: NowNext | null) => void;
  /**
   * "Simple" chords (Phase A, D6): show the runs with every chord under two
   * beats merged and every change snapped to the beat. Display only; the
   * loaded chord data is not changed. Default false (the data as loaded).
   */
  simplify?: boolean;
  /**
   * Capo / transpose (Phase C, C4): show every chord name moved by this many
   * semitones (-6..+6), spelled for the song's key. A display layer: the
   * loaded chord data is not changed. Default 0.
   */
  transpose?: number;
  /** The song's key ("A# major"), for spelling accidentals, shifted or not. */
  musicalKey?: string | null;
  /** Stage view: told whether the song has chords (to show the capo control). */
  onHasChords?: (has: boolean) => void;
  /** Told the capo that makes these chords easiest on guitar (lib/play/easiest-capo.ts);
   *  null without chords. Pass a stable function: each new one is told the advice again. */
  onEasiestCapo?: (advice: CapoAdvice | null) => void;
  /**
   * The audio is playing. While it is, chord cells are never interactive, so
   * a strumming hand cannot open anything (Phase A). Only matters when an
   * edit handler is passed; without one they are never interactive.
   */
  playing?: boolean;
  /**
   * Stage view: a tap on the Now chord or a chord cell asks for that chord's
   * shape, playing or paused. A cell that would open the editor still does.
   * "No chord" and "?" are not tappable. Omitted: the chords are plain text.
   */
  onShape?: (chord: ShapeChord, from: HTMLElement, byPointer: boolean) => void;
  /** Stage view: show the "tap a chord" line, where it fits beside the position. */
  shapeHint?: 'tap' | 'click' | null;
  /** Stage: only the section's name on the top line, clear of "Start from the beginning" (PlayerScreen). */
  sectionOnly?: boolean;
  /** Stage view: how much larger than asked the browser draws text (lib/play/text-scale.ts). */
  textScale?: number;
}

/** The chord names the Mix sheet header shows (P1.3 "mixing by ear"). */
export interface NowNext {
  readonly now: string;
  readonly nowSpoken: string;
  readonly next: string;
  readonly nextSpoken: string;
  /** The same chords as Harte labels, as shown (after transpose); '' when there is none. */
  readonly nowLabel: string;
  readonly nextLabel: string;
  /** When the current chord starts, in seconds: a capo renames a chord, this stays. */
  readonly nowAt: number;
}

export const SHAPE_HINT = 'Tap a chord to see how to play it';
export const SHAPE_HINT_MOUSE = 'Click a chord to see how to play it';
/** The narrowest phones, where the line above does not fit beside "Section 2". */
export const SHAPE_HINT_SHORT = 'Tap a chord to learn it';

export { observationsToRuns };

interface State {
  phase: 'idle' | 'loading' | 'capturing' | 'error';
  runs: OverlayRun[];
  unsupportedMessage?: string;
  errorMessage?: string;
  provider?: 'webgpu' | 'wasm';
}

const INITIAL_STATE: State = { phase: 'idle', runs: [] };

/** Browser-UI bar listing recent chord runs. */
export const ChordOverlay: FC<ChordOverlayProps> = ({
  onStart,
  onStop,
  onChordEdit,
  onChordLabelEdit,
  modelUrl,
  jobId,
  chords = null,
  // Story 3. `null`/absent = not playing: no marker, no auto-scroll, and the
  // timeline renders exactly as it did before this prop existed.
  positionSec = null,
  beatGrid = null,
  sections,
  loop = null,
  view = 'both',
  emptyStage = null,
  onNowNext,
  simplify = false,
  transpose = 0,
  musicalKey = null,
  onHasChords,
  onEasiestCapo,
  playing = false,
  onShape,
  shapeHint = null,
  sectionOnly = false,
  textScale = 1,
}) => {
  // The chord editor exists only when someone consumes its picks (see the
  // file header). Cells open it only while paused.
  const editable = Boolean(onChordEdit || onChordLabelEdit);
  const cellsOpen = editable && !playing;
  const [state, setState] = useState<State>(INITIAL_STATE);
  const [popoverFor, setPopoverFor] = useState<{ run: OverlayRun; idx: number } | null>(null);
  // Zoom: null = fit-to-width (the default); otherwise explicit px/sec.
  const [userPps, setUserPps] = useState<number | null>(null);
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null);
  const [widthPx, setWidthPx] = useState(0);
  // The stage view also reads its height, to let Now and the bars grow into spare room.
  const [heightPx, setHeightPx] = useState(0);
  const [scrollInfo, setScrollInfo] = useState({ left: 0, client: 0, total: 0 });
  // Story 3 criterion 4: set once the user scrolls by hand, so auto-scroll
  // stops fighting them. It lifts itself again in the auto-scroll effect.
  const [followSuspended, setFollowSuspended] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const centerSecRef = useRef<number | null>(null);
  // The scrollLeft WE last set. Anything else is the user (see isManualScroll).
  const lastAutoLeftRef = useRef(0);
  // Last sounding chord, as an O(1) lookup hint. A cache only: activeRunIndex
  // returns the same answer with a stale hint, an absent one or a hostile one.
  const activeHintRef = useRef(-1);
  const sessionRef = useRef<ChordnetSession | null>(null);
  const captureRef = useRef<TabCapture | null>(null);

  // Completed-job mode: load the worker-written chord timeline from R2 instead
  // of running tab capture. A truthy jobId makes the component ignore the
  // feature-detect path below and swap the start/stop controls out of the UI.
  const loadedChords = usePlayChords(chords ? null : (jobId ?? null));
  const completedJobChords = chords ?? loadedChords;
  const isCompletedJobMode = Boolean(jobId) || chords !== null;

  // Early feature-detect so we can show the banner without starting capture.
  // Completed-job mode bypasses this: tab capture never runs there.
  const support = useMemo(() => {
    if (isCompletedJobMode) return { supported: true } as const;
    if (typeof window === 'undefined') return { supported: true } as const;
    return checkTabCaptureSupport();
  }, [isCompletedJobMode]);

  const completedStatus = completedJobStatus(completedJobChords);

  // Push the loaded observations into the shared `state.runs` so the render
  // path below is identical to the live-capture one. Only `ready` carries
  // observations; loading / unavailable are rendered from `completedStatus`.
  useEffect(() => {
    if (!isCompletedJobMode) return;
    if (completedJobChords.status !== 'ready') return;
    setState({
      phase: 'capturing',
      runs: observationsToRuns(completedJobChords.observations),
    });
  }, [isCompletedJobMode, completedJobChords]);

  useEffect(() => {
    return () => {
      // Cleanup on unmount.
      if (captureRef.current) void captureRef.current.stop();
      if (sessionRef.current) void sessionRef.current.dispose();
    };
  }, []);

  const handleStart = useCallback(async () => {
    if (state.phase === 'loading' || state.phase === 'capturing') return;
    setState({ phase: 'loading', runs: [] });
    onStart?.();
    try {
      const resolvedUrl = modelUrl ?? resolveModelUrl();
      // Load plan + model in parallel. Plan hash is verified inside loadCqtPlan.
      const [plan, session] = await Promise.all([
        loadCqtPlan(),
        loadChordnetSession(resolvedUrl),
      ]);
      sessionRef.current = session;
      // Seconds per hop at inference time. Must come from the plan — the
      // CQT training/runtime parity gate asserts we share these numbers.
      const frameSec = plan.hop / plan.sr;

      const capture = await startTabCapture({
        sampleRate: 22050,
        bufferSeconds: 5,
        chunkSeconds: 1,
      });
      captureRef.current = capture;

      capture.onAudioChunk(async (chunk) => {
        try {
          if (!sessionRef.current) return;
          const { frames, nFrames } = await computeCQT(chunk);
          if (nFrames === 0) return;
          const logits = await sessionRef.current.runFrames(frames, nFrames);
          // Logits → Viterbi best-path class indices → run-length segments.
          const classes = smoothChordLogits(logits, nFrames);
          // collapseRuns walks the frame array once and emits
          // startSec = i * frameSec with endSec = the next run's startSec, so
          // its output is sorted and contiguous by construction. `.map` makes a
          // new array, which drops the mark, so re-assert it here — otherwise
          // the live path pays a binary search every frame for nothing.
          const runs: OverlayRun[] = markMonotoneRuns(
            collapseRuns(classes, frameSec).map((r) => ({
              startFrame: r.startFrame,
              endFrame: r.endFrame,
              startSec: r.startSec,
              endSec: r.endSec,
              label: r.label,
              kind: classifyLabel(r.label),
              chordClass: classIndexOrNull(r.label) ?? r.chordClass,
            })),
          );
          setState((s) => ({ ...s, runs }));
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('chord overlay: chunk failed', err);
        }
      });
      capture.onError((err) => {
        setState({
          phase: 'error',
          runs: [],
          errorMessage: err.message,
        });
      });

      setState({
        phase: 'capturing',
        runs: [],
        provider: session.provider,
      });
    } catch (err) {
      if (err instanceof UnsupportedBrowserError) {
        setState({
          phase: 'error',
          runs: [],
          unsupportedMessage: err.message,
        });
        return;
      }
      setState({
        phase: 'error',
        runs: [],
        errorMessage: (err as Error).message,
      });
    }
  }, [modelUrl, onStart, state.phase]);

  const handleStop = useCallback(async () => {
    if (captureRef.current) {
      await captureRef.current.stop();
      captureRef.current = null;
    }
    if (sessionRef.current) {
      await sessionRef.current.dispose();
      sessionRef.current = null;
    }
    setState(INITIAL_STATE);
    onStop?.();
  }, [onStop]);

  const handlePickAlternative = useCallback(
    (run: OverlayRun, alt: ChordAlternative) => {
      // Legacy collector path: unchanged shape, only for labels that have a
      // flat-60 class index (never -1, never labelAt).
      if (alt.cls !== null) onChordEdit?.(buildChordEdit(run, alt.cls));
      onChordLabelEdit?.(buildChordLabelEdit(run, alt.label));
      setPopoverFor(null);
    },
    [onChordEdit, onChordLabelEdit],
  );

  // ---- timeline geometry ---------------------------------------------------
  useEffect(() => {
    if (!wrapEl) return;
    const measure = () => {
      const r = wrapEl.getBoundingClientRect();
      setWidthPx(Math.floor(r.width));
      setHeightPx(Math.floor(r.height));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(wrapEl);
    return () => ro.disconnect();
  }, [wrapEl]);

  // D6 "Simple" chords: a display layer over the loaded runs, memoised (it is
  // O(n^2) in the worst case, never per frame). Section starts re-anchor the
  // beat grid; the job's measured grid only (no pseudo-bars).
  const sectionStarts = useMemo(() => (sections ?? []).map((s) => s.startSec), [sections]);
  const runs = useMemo(
    () => displayRuns(state.runs, { simplify, grid: beatGrid, anchors: sectionStarts, transpose, musicalKey }),
    [simplify, state.runs, beatGrid, sectionStarts, transpose, musicalKey],
  );
  const hasChordRuns = state.runs.some((r) => r.kind === 'chord');
  useEffect(() => {
    onHasChords?.(hasChordRuns);
  }, [onHasChords, hasChordRuns]);
  // From the chords as shown (Simple or Detailed) before any capo, so picking one never changes the advice.
  // A string, so equal advice is not told twice.
  const capoAdvice = useMemo(
    () => (onEasiestCapo ? JSON.stringify(easiestCapo(displayRuns(state.runs, { simplify, grid: beatGrid, anchors: sectionStarts }), musicalKey)) : 'null'),
    [onEasiestCapo, simplify, state.runs, beatGrid, sectionStarts, musicalKey],
  );
  useEffect(() => {
    onEasiestCapo?.(JSON.parse(capoAdvice) as CapoAdvice | null);
  }, [onEasiestCapo, capoAdvice]);

  // O(n) over the runs, so memoised: `positionSec` changes every frame and
  // must not re-walk 159 runs to re-derive a duration that cannot have moved.
  const dur = useMemo(() => durationSec(runs), [runs]);
  const measured = widthPx > 0;
  const narrow = measured && widthPx < NARROW_BREAKPOINT_PX;
  const rowWidthPx = Math.max(120, widthPx - GUTTER_PX);
  // Strip: the minimum zoom is "whole track fits" WITH every chip at least
  // MIN_TAP_PX, when the song can fit that way; otherwise the zoom at which its
  // long chords are still drawn clearly longer than a short one (QA-73,
  // stripMinPxPerSec). O(n log n), so memoised: never per frame. Wrapped: rows
  // of at most 16s.
  const stripFloorPps = useMemo(
    () => (narrow ? 0 : stripMinPxPerSec(runs, widthPx)),
    [narrow, runs, widthPx],
  );
  const minPps = narrow
    ? Math.min(MAX_PX_PER_SEC, rowWidthPx / WRAP_MAX_ROW_SEC)
    : stripFloorPps;
  // Real text metrics for the chips: FAMILY and WEIGHT are read off the element
  // the chips inherit them from; the SIZE is not read, it is declared (every
  // chip carries an inline px font size, see renderChip). Built once per
  // container element and memoised per (label, size); nothing
  // here runs per frame. Falls back to the calibrated table when there is no
  // canvas (SSR, happy-dom, a hardened browser that returns a null context).
  // The measuring itself lives in makeCanvasMeasurer (a pure, exported factory
  // over a narrow 2D-context interface) so that the path which runs in every
  // real browser is reachable from a test. This hook only sources the context
  // and the font off the element the chips inherit from. happy-dom's
  // getContext('2d') returns null, so without that split the production
  // measurer would be executed by no test at all.
  const measureLabel = useMemo<LabelMeasure>(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined' || !wrapEl) {
      return estimateLabelPx;
    }
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = document.createElement('canvas').getContext('2d');
    } catch {
      ctx = null;
    }
    const cs = window.getComputedStyle(wrapEl);
    return makeCanvasMeasurer(ctx, {
      fontFamily: cs.fontFamily,
      fontWeight: cs.fontWeight,
    });
  }, [wrapEl]);

  // THE DEFAULT ZOOM. The strip used to default to fit-the-whole-track, which
  // for a 3:33 track in a 904px container is 4.2px/sec -- every chip a 7px
  // sliver, every chord name invisible. It now defaults to the zoom this job's
  // own chord data needs to print its names (see readablePxPerSec), floored at
  // fit-to-width so a short track still fills the strip. The wrapped (narrow)
  // layout already derived its default from seconds-per-row and already read
  // correctly; it is unchanged.
  //
  // NOTE THE MISSING THIRD ARGUMENT, because it is deliberate and it is the one
  // place MAX_PX_PER_SEC still decides a default. `readablePxPerSec` caps its
  // own answer at MAX_PX_PER_SEC, so the DEFAULT never goes above 80px/sec even
  // where the derivation asks for more, while the CEILING below does. The two
  // caps answer different questions: the ceiling is "how far may the user
  // reach", which must be derived from the text or chords become unreadable
  // forever; the default is "how much of the song does the first view show",
  // which is a product choice and not a claim about any text.
  //
  // What that costs, measured: on a song at one chord per beat at 160bpm (533
  // runs of 0.375s) the derivation wants 214.9px/sec and the default stays at
  // 80, where 246 of 533 chords are nameless. They are all REACHABLE now and
  // the hint line says so, which is the difference this PR is about -- but the
  // default on such a song is still worse than the rule would make it. Left
  // deliberately: lifting it would default a dense song to a ~4s window, which
  // is a separate decision about the first view and wants its own measurement.
  const readablePps = useMemo(
    () => readablePxPerSec(runs, measureLabel),
    [runs, measureLabel],
  );

  // THE MAXIMUM ZOOM. Was the bare MAX_PX_PER_SEC constant, which bounded
  // nothing: a chord whose run is under ~0.52s (one per beat at 115bpm) could
  // not be read at ANY zoom the slider reached, so on a song with real dynamic
  // range between its sections nearly half the chords had no name and no way
  // to get one. It is now derived from the job's chord data -- the zoom at
  // which even the SHORTEST run carries the LONGEST name at full size -- and
  // floored at MAX_PX_PER_SEC so a job can only gain range, never lose it.
  //
  // The wrapped layout folds the same painted length into rows instead of
  // scrolling it, and a row is DOM, so it gets the tighter of the two budgets.
  // Never below the strip's tap floor (QA-73), or clamping would put the zoom
  // under the floor that minPps sets.
  const maxPps = useMemo(
    () =>
      Math.max(
        zoomCeilingPxPerSec(runs, measureLabel, {
          durSec: dur,
          maxPaintedPx: narrow
            ? wrapPaintBudgetPx(runs.length, rowWidthPx)
            : MAX_TIMELINE_PX,
        }),
        minPps,
      ),
    [runs, measureLabel, dur, narrow, rowWidthPx, minPps],
  );

  const defaultPps = narrow
    ? clampPxPerSec(rowWidthPx / WRAP_DEFAULT_ROW_SEC, minPps, maxPps)
    : clampPxPerSec(readablePps, minPps, maxPps);
  const pps = userPps === null ? defaultPps : clampPxPerSec(userPps, minPps, maxPps);

  const canZoomFurther = pps < maxPps * 0.999;
  const chipH = narrow ? CHIP_H_WRAP : CHIP_H_STRIP;

  // QA-73: the strip's chips, each at least MIN_TAP_PX wide (layoutTapStrip),
  // and the time -> px map that the ruler, the playhead, the hint and zoom
  // centring share with them. Zoom/resize only, never per frame.
  // Not drawn on phones (the wrapped rows are), so not built there.
  const strip: StripLayout = useMemo(
    () => (narrow ? EMPTY_STRIP : layoutTapStrip(runs, pps)),
    [narrow, runs, pps],
  );

  const setZoom = useCallback(
    (next: number | null) => {
      const el = scrollRef.current;
      if (el && !narrow && pps > 0) centerSecRef.current = stripCentreSec(strip, el.scrollLeft, el.clientWidth);
      setUserPps(next);
    },
    [narrow, pps, strip],
  );

  const syncScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A scroll we did not cause is the user taking over: back off (Story 3
    // criterion 4). Every programmatic scroll records its target in
    // lastAutoLeftRef first, so our own scrolls do not trip this.
    if (isManualScroll(el.scrollLeft, lastAutoLeftRef.current)) {
      lastAutoLeftRef.current = el.scrollLeft;
      setFollowSuspended(true);
    }
    setScrollInfo((p) =>
      p.left === el.scrollLeft && p.client === el.clientWidth && p.total === el.scrollWidth
        ? p
        : { left: el.scrollLeft, client: el.clientWidth, total: el.scrollWidth },
    );
  }, []);

  // After a zoom change keep the same moment centred, then refresh scroll state.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && centerSecRef.current !== null) {
      const next = stripScrollLeftForCentre(strip, centerSecRef.current, el.clientWidth);
      // Ours, not the user's — so syncScroll below must not read this as a
      // manual scroll. Record what the element ACTUALLY took, not what we
      // asked for: the scrollLeft setter clamps to scrollWidth - clientWidth
      // (CSSOM View), so zooming out while parked in the last half-screen
      // lands short of `next`, and recording `next` would read that gap as the
      // user taking over and silently suspend auto-follow.
      el.scrollLeft = next;
      lastAutoLeftRef.current = el.scrollLeft;
      centerSecRef.current = null;
    }
    syncScroll();
  }, [pps, widthPx, runs, strip, syncScroll]);

  // ---- chord playhead (Story 3) -------------------------------------------
  // `positionSec` changes at animation frequency, so this block is written so
  // that a new position costs an O(1) lookup and moves two absolutely
  // positioned <div>s. It must NOT cost 159 chip re-renders, which is why the
  // chips below are memoised on geometry only and know nothing about position.
  const activeIdx = activeRunIndex(runs, positionSec, activeHintRef.current);
  // Only fires when the sounding chord CHANGES, not every frame.
  useEffect(() => {
    if (activeIdx >= 0) activeHintRef.current = activeIdx;
  }, [activeIdx]);
  // Stepped: a function of the run and the zoom, never of positionSec. Stable
  // by reference between chord changes, so effects keyed on it stay quiet.
  // The strip's marker comes from the chip's own (fitted) box, so the line and
  // the ring stay on the chip of the chord being heard (QA-73).
  const playhead = useMemo(() => {
    const g = playheadGeometry(runs, activeIdx, pps);
    if (!g || narrow) return g;
    const box = strip.boxes[g.runIndex];
    return box ? { runIndex: g.runIndex, leftPx: box.leftPx, widthPx: box.widthPx } : g;
  }, [runs, activeIdx, pps, narrow, strip]);
  const activeRun = activeIdx >= 0 ? runs[activeIdx] : null;

  // ---- phone view (Stories 3 / 4.8 on phones) ------------------------------
  // The stage view draws the phone model at every width (it IS the player's
  // chord stage); the default view keeps it to narrow widths, as before.
  const stage = view === 'stage';
  const wantPhone = (narrow || stage) && view !== 'chart';
  const phoneModel = useMemo(
    () => (wantPhone ? buildPhoneModel(runs, beatGrid, sections, dur) : null),
    [wantPhone, runs, beatGrid, sections, dur],
  );
  const showPhone = wantPhone && measured && !!phoneModel && phoneModel.cells.length > 0;
  // "Playing" for LAYOUT purposes: a usable position arrived. Deliberately
  // distinct from "a chord is sounding" — positionSec can legitimately sit in
  // a gap Klangio left, and the Now-row must not vanish when it does.
  const isPlaying =
    typeof positionSec === 'number' && Number.isFinite(positionSec) && positionSec >= 0;

  // Chips, memoised WITHOUT the playhead. Reusing the same element references
  // lets React bail out of the whole chip subtree when only the position has
  // changed. Together with the ruler and width memos below, that is what makes
  // "a frame costs the marker" true: the per-frame render then allocates only
  // the handful of control elements and the two marker <div>s, and touches
  // nothing that is O(number of runs).
  const stripChips = useMemo(
    () =>
      narrow ? null : runs.map((run, idx) => {
        const box = strip.boxes[idx];
        return renderChip(run, idx, box.leftPx, box.widthPx, chipH, null, editable ? setPopoverFor : null, measureLabel);
      }),
    [narrow, runs, strip, chipH, measureLabel, editable],
  );

  // The ruler and the timeline width are the other two things a frame used to
  // rebuild. Both are O(n) or O(ticks) and neither can be moved by
  // `positionSec`, so both are memoised on the geometry that CAN move them.
  // Without this the per-frame claim above was false: every frame re-walked
  // the runs twice (durationSec, timelineWidthPx) and rebuilt every ruler tick.
  const timelineTotalPx = strip.widthPx;
  const rulerTickEls = useMemo(
    () =>
      stripRulerTicks(strip, dur, pps).map((t) => (
        <span key={t.sec} style={{ ...tickStyle, left: `${t.leftPx}px` }} data-testid={`tick-${t.sec}`}>
          {t.label}
        </span>
      )),
    [strip, dur, pps],
  );

  // Wrapped (narrow) layout. `byRun` turns "which segments belong to run i"
  // into an array index instead of a per-frame scan over every segment.
  // QA-68: layoutTapRows, not bare layoutRows, so every chip is a >= 24px tap
  // target (short chords widen, over-full rows split; see fitRowsToTap).
  // `split` is whether any row was split, which makes the hint's "Ns per row"
  // an upper bound.
  const wrapped = useMemo(() => {
    const rows = layoutTapRows(runs, rowWidthPx / pps, pps, rowWidthPx);
    const split = rows.length > layoutRows(runs, rowWidthPx / pps, pps).length;
    const byRun: { rowIndex: number; leftPx: number; widthPx: number }[][] = runs.map(() => []);
    rows.forEach((row, ri) => {
      for (const seg of row.segments) {
        byRun[seg.runIndex]?.push({ rowIndex: ri, leftPx: seg.leftPx, widthPx: seg.widthPx });
      }
    });
    return { rows, byRun, split };
  }, [runs, rowWidthPx, pps]);

  // CHIPS the user cannot read at this zoom -- not RUNS. The wrapped layout
  // splits a run that crosses a row boundary and each piece is narrower than
  // the run, so the run-based count is wrong there: measured in Chromium at
  // 390px on a 400-chord song it said 354 where 379 chips rendered nameless.
  // This number is shown to the user, so it has to be the one on screen.
  const nameless = useMemo(
    () =>
      narrow
        ? segmentDensityCounts(runs, wrapped.rows, measureLabel).tick
        : segmentDensityCounts(runs, [strip.row], measureLabel).tick,
    [narrow, runs, wrapped.rows, strip, measureLabel],
  );

  const wrappedRows = useMemo(
    () =>
      wrapped.rows.map((row, ri) => (
        <div key={ri} style={{ display: 'flex', alignItems: 'center', gap: 0 }}>
          <span style={rowLabelStyle}>{formatTime(row.startSec)}</span>
          <div style={{ position: 'relative', height: chipH, width: rowWidthPx, flex: 'none' }}>
            {row.segments.map((seg) =>
              renderChip(
                runs[seg.runIndex],
                seg.runIndex,
                seg.leftPx,
                seg.widthPx,
                chipH,
                seg.continued ? ri : null,
                editable ? setPopoverFor : null,
                measureLabel,
              ),
            )}
          </div>
        </div>
      )),
    [wrapped.rows, runs, rowWidthPx, chipH, measureLabel, editable],
  );

  // Keep the sounding chord visible — on chord change only. `playhead` is
  // reference-stable within a chord, so this does not run per frame.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || narrow || !playhead) return;
    const decision = resolveAutoScroll({
      activeLeftPx: playhead.leftPx,
      activeWidthPx: playhead.widthPx,
      scrollLeft: el.scrollLeft,
      clientWidth: el.clientWidth,
      totalWidth: el.scrollWidth,
      suspended: followSuspended,
    });
    if (decision.suspended !== followSuspended) setFollowSuspended(decision.suspended);
    if (decision.scrollLeftTarget !== null) {
      // Same rule as the zoom effect: record what the element took. The target
      // is already clamped against el.scrollWidth/clientWidth here, so this is
      // belt-and-braces rather than a fix — one rule, no second convention.
      el.scrollLeft = decision.scrollLeftTarget;
      lastAutoLeftRef.current = el.scrollLeft;
      syncScroll();
    }
  }, [playhead, narrow, followSuspended, syncScroll]);

  const popover = (
    <>
      {popoverFor && editable ? (
        <div
          role="dialog"
          aria-label="Pick a different chord"
          style={popoverStyle}
          data-testid="chord-popover"
        >
          {/* Painted with the glyphs ("Change F♯m7"); named in words for a
              screen reader, which reads "♯" inconsistently (review L-4). A
              heading, because ARIA does not allow a name on a generic div. */}
          <div
            style={popoverHeaderStyle}
            data-testid="chord-popover-header"
            role="heading"
            aria-level={2}
            aria-label={`Change ${spokenText(popoverFor.run)}`}
          >
            Change {displayText(popoverFor.run)}
          </div>
          <div style={popoverGridStyle}>
            {chordAlternatives(popoverFor.run.label, {
              prevLabel: runs[popoverFor.idx - 1]?.label ?? null,
              nextLabel: runs[popoverFor.idx + 1]?.label ?? null,
            }).map((alt) => (
              <button
                type="button"
                key={alt.label}
                onClick={() => handlePickAlternative(popoverFor.run, alt)}
                data-testid={`alt-${alt.label}`}
                data-reason={alt.reason}
                title={altTitle(alt)}
                aria-label={alternativeSpoken(alt)}
                style={altButtonStyle}
              >
                {alternativeText(alt)}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setPopoverFor(null)}
            style={{ ...altButtonStyle, marginTop: '0.5rem' }}
          >
            Cancel
          </button>
        </div>
      ) : null}
    </>
  );

  // ---- the player's chord stage (view="stage", design v1.4 P1.2) ----------
  if (stage) {
    const noChords =
      isCompletedJobMode &&
      (completedJobChords.status === 'unavailable' ||
        (completedJobChords.status === 'ready' && completedJobChords.observations.length === 0));
    return (
      <div ref={setWrapEl} data-testid="chord-overlay" data-view="stage" style={stageRootStyle}>
        {noChords ? (
          typeof emptyStage === 'function'
            ? emptyStage(completedJobChords.status === 'unavailable' ? completedStatus.message : null)
            : emptyStage
        ) : showPhone ? (
          <PhoneChords
            runs={runs}
            model={phoneModel!}
            positionSec={isPlayingPos(positionSec) ? positionSec : null}
            activeIdx={activeIdx}
            widthPx={widthPx}
            loop={loop}
            onOpen={cellsOpen ? setPopoverFor : null}
            onNowNext={onNowNext}
            beatGrid={beatGrid}
            heightPx={heightPx}
            onShape={onShape}
            shapeHint={shapeHint}
            sectionOnly={sectionOnly}
            textScale={textScale}
          />
        ) : (
          <p role="status" style={stageWaitStyle} data-testid="completed-job-message" data-state={completedJobChords.status}>
            {completedStatus.message ?? ''}
          </p>
        )}
        {/* Phase A (A2): the edit popover OVERLAYS the stage instead of taking
            height from it. In flow it squeezed the chord view below its floor
            whenever the screen gave the stage less room (the part pills row),
            and the bars then painted over the popover's own buttons. */}
        {popoverFor ? <div style={stagePopoverLayerStyle}>{popover}</div> : null}
      </div>
    );
  }

  const bannerMessage =
    !support.supported && support.message
      ? support.message
      : state.unsupportedMessage;

  return (
    <div data-testid="chord-overlay" style={containerStyle}>
      {bannerMessage ? (
        <div role="alert" style={bannerStyle} data-testid="unsupported-banner">
          {bannerMessage}
        </div>
      ) : null}

      <div style={controlsStyle}>
        {isCompletedJobMode ? (
          // Completed-job mode owns no start/stop — the timeline is prebaked.
          // Render a status pill while the fetch is in flight so the empty
          // chip row doesn't look like a no-op. No pill once the chords are
          // ready (design audit #13): the chart itself says so.
          completedStatus.pill === 'Ready' ? null : (
          <span
            style={providerPillStyle}
            data-testid="completed-job-pill"
            aria-label={`Chord data status: ${completedStatus.pill.toLowerCase()}`}
          >
            {completedStatus.pill}
          </span>
          )
        ) : state.phase !== 'capturing' ? (
          <button
            type="button"
            onClick={handleStart}
            disabled={
              state.phase === 'loading' || !support.supported
            }
            data-testid="start-overlay"
            style={buttonStyle}
          >
            {state.phase === 'loading' ? 'Starting…' : 'Start live overlay'}
          </button>
        ) : (
          <button
            type="button"
            onClick={handleStop}
            data-testid="stop-overlay"
            style={buttonStyle}
          >
            Stop
          </button>
        )}
        {state.provider ? (
          <span
            style={providerPillStyle}
            data-testid="provider-pill"
            aria-label={`Inference backend: ${state.provider}`}
          >
            {state.provider.toUpperCase()}
          </span>
        ) : null}
      </div>

      {state.errorMessage ? (
        <div role="alert" style={errorStyle} data-testid="error-toast">
          {state.errorMessage}
        </div>
      ) : null}

      {isCompletedJobMode && completedStatus.message ? (
        <div
          role="status"
          style={emptyStyle}
          data-testid="completed-job-message"
          data-state={completedJobChords.status}
        >
          {completedStatus.message}
        </div>
      ) : null}

      {showPhone && (!isCompletedJobMode || completedStatus.showTimeline) ? (
        <>
          <PhoneChords
            runs={runs}
            model={phoneModel!}
            positionSec={isPlayingPos(positionSec) ? positionSec : null}
            activeIdx={activeIdx}
            widthPx={widthPx}
            loop={loop}
            onOpen={cellsOpen ? setPopoverFor : null}
            beatGrid={beatGrid}
          />
          <h3 style={allChordsHeadingStyle} data-testid="all-chords-heading">All chords</h3>
        </>
      ) : null}

      {(!isCompletedJobMode || completedStatus.showTimeline) && runs.length > 0 ? (
        <div style={zoomBarStyle} data-testid="zoom-bar">
          <button
            type="button"
            style={!measured || pps <= minPps * 1.001 ? { ...zoomBtnStyle, ...zoomBtnUnavailableStyle } : zoomBtnStyle}
            aria-label="Zoom out"
            data-testid="zoom-out"
            // aria-disabled, not `disabled` (#737, same class as #723): a focused
            // button that turns disabled drops focus to <body>, and the modal sheet's
            // Escape / Tab trap only hear keys on the sheet. The button stays focusable.
            aria-disabled={!measured || pps <= minPps * 1.001 ? true : undefined}
            onClick={() => {
              if (!measured || pps <= minPps * 1.001) return;
              setZoom(clampPxPerSec(pps / 1.5, minPps, maxPps));
            }}
          >
            {'−'}
          </button>
          <input
            type="range"
            min={0}
            max={1000}
            value={Math.round(ppsToSlider(pps, minPps, maxPps) * 1000)}
            disabled={!measured || minPps >= maxPps}
            aria-label="Timeline zoom"
            data-testid="zoom-slider"
            // height: the 44px touch bar (--touch-min). An unsized range input is
            // about 16px tall, which j7 measured at 146x16 (390) and 116x16 (360);
            // Chromium keeps the track centred, so only the hit area grows.
            // marginBlock: 0 is load-bearing, not tidying. Chromium's UA sheet gives
            // this control `margin: 2px`, so height alone makes the flex line 48px and
            // pushes everything below the chord timeline down 4px at every width,
            // desktop included (measured; `margin-block: 0` puts the bar back at 44).
            style={{ flex: 1, minWidth: 80, height: 'var(--touch-min, 44px)', marginBlock: 0, accentColor: '#60a5fa' }}
            onChange={(e) => setZoom(sliderToPps(Number(e.target.value) / 1000, minPps, maxPps))}
          />
          <button
            type="button"
            style={!measured || !canZoomFurther ? { ...zoomBtnStyle, ...zoomBtnUnavailableStyle } : zoomBtnStyle}
            aria-label="Zoom in"
            data-testid="zoom-in"
            aria-disabled={!measured || !canZoomFurther ? true : undefined}
            onClick={() => {
              if (!measured || !canZoomFurther) return;
              setZoom(clampPxPerSec(pps * 1.5, minPps, maxPps));
            }}
          >
            +
          </button>
          <button
            type="button"
            style={{ ...zoomBtnStyle, width: 'auto', padding: '0 0.75rem', ...(userPps === null ? zoomBtnUnavailableStyle : null) }}
            data-testid="zoom-reset"
            aria-disabled={userPps === null ? true : undefined}
            onClick={() => {
              if (userPps === null) return;
              setZoom(null);
            }}
          >
            {/* Not 'Fit': the default is no longer whole-track, it is the zoom
                this job's chord names need. Whole-track is still one drag of the
                slider (or the - button) away, and the hint line below says which
                of the two the user is looking at. */}
            Reset
          </button>
        </div>
      ) : null}

      {!isCompletedJobMode || completedStatus.showTimeline ? (
        <div
          ref={setWrapEl}
          style={{ position: 'relative', visibility: measured ? 'visible' : 'hidden' }}
          data-testid="chord-timeline"
          data-layout={narrow ? 'wrapped' : 'strip'}
          data-px-per-sec={pps.toFixed(3)}
        >
          <style>{SCROLLBAR_CSS}</style>
          {runs.length === 0 && state.phase === 'capturing' ? (
            <div style={emptyStyle}>Listening…</div>
          ) : null}
          {narrow ? (
            <div
              style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: WRAP_ROW_GAP_PX }}
              data-testid="chord-rows"
            >
              {wrappedRows}
              {/* Playhead ring, drawn OUTSIDE the memoised rows so a chord
                  change never re-renders a chip. A run split across rows gets
                  a ring on each of its pieces. */}
              {playhead
                ? wrapped.byRun[playhead.runIndex]?.map((seg, i) => (
                    <div
                      key={`ph-${seg.rowIndex}-${i}`}
                      data-testid="chord-playhead-ring"
                      data-run-index={playhead.runIndex}
                      aria-hidden="true"
                      style={{
                        ...playheadRingStyle,
                        top: `${seg.rowIndex * (chipH + WRAP_ROW_GAP_PX)}px`,
                        left: `${GUTTER_PX + seg.leftPx}px`,
                        width: `${Math.max(2, seg.widthPx - 1)}px`,
                        height: `${chipH}px`,
                      }}
                    />
                  ))
                : null}
            </div>
          ) : (
            <>
              <div
                ref={scrollRef}
                className="co-scroll"
                style={timelineStyle}
                onScroll={syncScroll}
                data-testid="chord-scroll"
                tabIndex={0}
                role="region"
                aria-label="Chord timeline, scrolls horizontally"
              >
                <div style={{ position: 'relative', width: `${timelineTotalPx}px`, height: RULER_H + chipH }}>
                  <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: RULER_H, overflow: 'hidden' }} data-testid="time-ruler" aria-hidden="true">
                    {rulerTickEls}
                  </div>
                  <div style={{ position: 'absolute', top: RULER_H, left: 0, right: 0, height: chipH }}>
                    {stripChips}
                  </div>
                  {/* The marker. Two nodes, outside the memoised chips: a line
                      that STEPS to each chord change (Chordify, not a smooth
                      score) and a ring round the chord being heard. Both are
                      pointer-events:none, so nothing here is a control — the
                      only control on this timeline is still the zoom slider. */}
                  {playhead ? (
                    <>
                      <div
                        data-testid="chord-playhead"
                        data-run-index={playhead.runIndex}
                        data-left-px={playhead.leftPx.toFixed(2)}
                        aria-hidden="true"
                        style={{ ...playheadLineStyle, left: `${playhead.leftPx}px`, height: RULER_H + chipH }}
                      />
                      <div
                        data-testid="chord-playhead-ring"
                        data-run-index={playhead.runIndex}
                        aria-hidden="true"
                        style={{
                          ...playheadRingStyle,
                          top: `${RULER_H}px`,
                          left: `${playhead.leftPx}px`,
                          width: `${Math.max(2, playhead.widthPx - 1)}px`,
                          height: `${chipH}px`,
                        }}
                      />
                    </>
                  ) : null}
                </div>
              </div>
              {scrollInfo.left > 1 ? <div style={{ ...fadeStyle, left: 0, background: 'linear-gradient(90deg, rgba(0,0,0,0.7), transparent)' }} aria-hidden="true" /> : null}
              {scrollInfo.total - scrollInfo.client - scrollInfo.left > 1 ? (
                <div style={{ ...fadeStyle, right: 0, background: 'linear-gradient(270deg, rgba(0,0,0,0.7), transparent)' }} aria-hidden="true" />
              ) : null}
            </>
          )}
          {/* Now-playing readout and the re-engage affordance. Deliberately
              BELOW the timeline, nowhere near the zoom bar: the zoom slider
              must not read as transport (Story 3 criterion 5). No aria-live —
              a chord a second would make a screen reader unusable. */}
          {isPlaying && !showPhone ? (
            <div style={playheadBarStyle} data-testid="playhead-bar" data-sounding={playhead && activeRun ? 'true' : 'false'}>
              {/* Mounted for the whole of playback, not just while a chord is
                  sounding, so the ~28px row cannot appear and disappear as
                  playback crosses a gap between chords and shove the hint line
                  (and everything under the timeline) up and down. The CHIP is
                  what toggles; the row keeps its height. Still absent entirely
                  when not playing, which is Story 3 criterion 6. */}
              <span
                style={{ ...nowChordStyle, visibility: playhead && activeRun ? 'visible' : 'hidden' }}
                data-testid="playhead-now"
                data-run-index={activeIdx}
                aria-hidden={playhead && activeRun ? undefined : true}
              >
                {/* Story 3.7 / A11: the CURRENT chord is the largest text in
                    the chord track. "Now" is a small label; the name is
                    CURRENT_CHORD_FONT_PX. textContent stays "Now <name>". */}
                <span style={nowLabelStyle}>Now</span>{' '}
                <span style={nowNameStyle} data-testid="playhead-now-name">
                  {activeRun ? displayText(activeRun) : '\u2014'}
                </span>
              </span>
              {!narrow && followSuspended ? (
                <button
                  type="button"
                  style={followBtnStyle}
                  data-testid="playhead-follow"
                  onClick={() => setFollowSuspended(false)}
                >
                  Follow playback
                </button>
              ) : null}
            </div>
          ) : null}

          {runs.length > 0 ? (
            <div style={hintStyle} data-testid="timeline-hint">
              {narrow
                ? `${formatTime(dur)} total · ${wrapped.split ? 'up to ' : ''}${Math.round(rowWidthPx / pps)}s per row · zoom for more or less per row`
                : scrollInfo.total - scrollInfo.client > 1
                  ? `Showing ${stripVisibleSec(strip, scrollInfo.left, scrollInfo.client).map(formatTime).join('–')} of ${formatTime(dur)} · scroll sideways or zoom out`
                  : `Whole song (${formatTime(dur)}) shown · zoom in for detail`}
              {/* The chords that are too short to name AT THIS ZOOM, and
                  whether zooming in reaches them. Without this the raised
                  ceiling is a capability nothing tells the user about: the
                  chips in a fast bridge are colour blocks, and a colour block
                  does not advertise that it has a name one drag away. */}
              {nameless > 0 ? (
                <span data-testid="timeline-nameless">
                  {` · ${nameless} too short to name here${canZoomFurther ? ' · zoom in to read them' : ''}`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {popover}
    </div>
  );
};

export { N_CHORD_CLASSES };

function isPlayingPos(p: number | null): p is number {
  return typeof p === 'number' && Number.isFinite(p) && p >= 0;
}

function altTitle(a: ChordAlternative): string {
  switch (a.reason) {
    case 'neighbour': return 'The chord next to this one';
    case 'inversion': return 'Same chord, different bass note';
    case 'quality': return 'Same root, different chord type';
    case 'relative': return 'Relative major/minor';
    case 'degree': return 'Dominant or subdominant';
    case 'none': return 'No chord (silence or non-harmonic)';
    case 'unknown': return 'Mark as unknown';
  }
}

/** One chip, shared by the strip and the wrapped layout. */
function renderChip(
  run: OverlayRun,
  idx: number,
  leftPx: number,
  widthPx: number,
  heightPx: number,
  continuedRow: number | null,
  open: ((v: { run: OverlayRun; idx: number }) => void) | null,
  measureLabel: LabelMeasure,
) {
  // CHIP_GAP_PX, not a bare 1: fullChipPx reserves this same gap when deciding
  // a label fits, so the number that decides and the number that renders are
  // one value. It was the last untied literal of the family #207 closed for
  // padding and font-size.
  const w = chipContentPx(widthPx);
  const text = displayText(run);
  const density = chipDensity(w, measureLabel(text, CHIP_FONT_PX));
  const hue = run.kind === 'chord' ? rootHue(run.label) : null;
  // With no chord editor (the file header) a chip is a picture of the chord,
  // not a button: role="img" carries its spoken name.
  const Tag = open ? 'button' : 'span';
  return (
    <Tag
      type={open ? 'button' : undefined}
      role={open ? undefined : 'img'}
      key={continuedRow === null ? `${run.startFrame}-${run.endFrame}-${idx}` : `${run.startFrame}-${run.endFrame}-${idx}-r${continuedRow}`}
      onClick={open ? () => open({ run, idx }) : undefined}
      style={{
        ...chipStyle,
        ...(hue !== null ? { background: `hsl(${hue} 50% 30%)` } : null),
        ...(run.kind === 'none' ? restChipStyle : null),
        ...(run.kind === 'unknown' ? unknownChipStyle : null),
        position: 'absolute',
        top: 0,
        left: `${leftPx}px`,
        width: `${w}px`,
        height: `${heightPx}px`,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        boxSizing: 'border-box',
        // Narrow chips drop their padding, then their label (they become
        // colour ticks); zooming in restores both.
        //
        // THESE COME FROM THE CONSTANTS chipDensity DECIDES WITH, and must keep
        // doing so. They were `'0 0.5rem'` and `'0.625rem'` -- numerically equal
        // to CHIP_FULL_PAD_PX and CHIP_TIGHT_FONT_PX at a 16px root, but tied to
        // them by nothing. The number that decides a label fits and the number
        // that renders were four independent values in two files, and no test
        // referenced the rendered pair. Measured: widening the padding literal
        // alone to `0 1rem` clipped 20 desktop and 25 mobile chord names with
        // all 1210 tests passing -- this PR's own defect, reintroduced, with a
        // green suite. Written as one number each, that edit cannot be made.
        // (The comment below this chip's styles announces a later polish PR;
        // padding and font-size are the first things such a pass touches.)
        padding: density === 'full' ? `0 ${CHIP_FULL_PAD_PX / 2}px` : '0',
        // EVERY chip declares its font size, in px, from the constants the
        // measurer and chipDensity use. Only `tight` used to, and `full`
        // INHERITED (1rem) while the measurer assumed CHIP_FONT_PX: a browser
        // whose default font size is 20px rendered every full chip 25% wider
        // than the width that decided it fit, with no code change anywhere
        // (measured: 21 chips clipped 13.2px at the ceiling, 29 clipped 15.2px
        // at the default). A px size the browser cannot re-base makes the size
        // that is measured and the size that renders one number. The cost is
        // that chord names no longer follow the user's default font size; the
        // sizing pass should do that on purpose (scale CHIP_FONT_PX, measure at
        // the scaled size) rather than by inheritance.
        // A tick has no text node, so its size is moot; it gets the full one.
        fontSize: `${density === 'tight' ? CHIP_TIGHT_FONT_PX : CHIP_FONT_PX}px`,
        borderRadius: density === 'tick' ? '2px' : '6px',
        // A span gets what a <button> does by default: its label centred. Flex
        // centring, so no text property (glyph advances) is added to a chip.
        ...(open ? null : { cursor: 'default', display: 'flex', alignItems: 'center', justifyContent: 'center' }),
        ...(continuedRow !== null ? { opacity: 0.85, borderTopLeftRadius: 0, borderBottomLeftRadius: 0 } : null),
      }}
      data-testid={continuedRow === null ? `chord-chip-${idx}` : `chord-chip-${idx}-r${continuedRow}`}
      data-kind={run.kind}
      data-start-sec={run.startSec.toFixed(3)}
      data-end-sec={run.endSec.toFixed(3)}
      data-density={density}
      // The chord's DISPLAYED name (guitarist notation), never the Harte data
      // label: the tooltip shows what the chip shows, and the real-Chromium
      // chip-fit gate reads a tick's name off `title` to prove the tick was
      // justified -- it must measure the string that would have been painted.
      title={run.kind === 'chord' ? text : runAriaLabel(run)}
      aria-label={runAriaLabel(run)}
    >
      {/* A tick is too narrow for any legible size, so it renders as a colour
          block with NO text node. It used to render the label at
          `color: transparent`: in the DOM, satisfying every text-content
          assertion, and invisible on screen. The chord is still on
          `aria-label` and `title`, which is where an unreadable-but-present
          label belongs. */}
      {density === 'tick' ? null : text}
    </Tag>
  );
}

// WebKit has no inline way to style scrollbars; Firefox/Chrome also get
// scrollbar-color/-width inline on the scroller. An always-visible track is
// the point: overlay scrollbars on macOS/iOS hide until touched.
const SCROLLBAR_CSS = `
.co-scroll{scrollbar-width:auto;scrollbar-color:rgba(255,255,255,.55) rgba(255,255,255,.12)}
.co-scroll::-webkit-scrollbar{height:12px}
.co-scroll::-webkit-scrollbar-track{background:rgba(255,255,255,.12);border-radius:6px}
.co-scroll::-webkit-scrollbar-thumb{background:rgba(255,255,255,.55);border-radius:6px;border:2px solid transparent;background-clip:padding-box}
`;

// ---------------- inline styles ----------------
// Visual polish happens in a later PR — these are plain, dark-mode-safe
// defaults so the component renders without any CSS wiring.
const containerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '0.5rem',
  padding: '0.75rem',
  background: 'rgba(0,0,0,0.6)',
  color: '#fff',
  borderRadius: '8px',
  minHeight: '96px',
  fontFamily:
    'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
};
const controlsStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '0.5rem',
};
const bannerStyle: CSSProperties = {
  background: '#fff3cd',
  color: '#664d03',
  padding: '0.5rem 0.75rem',
  borderRadius: '6px',
  fontSize: '0.875rem',
};
const errorStyle: CSSProperties = {
  background: '#f8d7da',
  color: '#842029',
  padding: '0.5rem 0.75rem',
  borderRadius: '6px',
  fontSize: '0.875rem',
};
const buttonStyle: CSSProperties = {
  background: '#2563eb',
  color: '#fff',
  border: 'none',
  padding: '0.5rem 1rem',
  borderRadius: '6px',
  cursor: 'pointer',
  fontWeight: 600,
};
const providerPillStyle: CSSProperties = {
  background: 'rgba(255,255,255,0.15)',
  padding: '0.125rem 0.5rem',
  borderRadius: '999px',
  fontSize: '0.75rem',
  letterSpacing: '0.05em',
};
const timelineStyle: CSSProperties = {
  overflowX: 'scroll', // 'scroll' (not 'auto') so the track is always drawn
  overflowY: 'hidden',
  padding: '0.25rem 0 0.5rem',
  minHeight: '36px',
};
const allChordsHeadingStyle: CSSProperties = {
  margin: '8px 0 0',
  fontSize: '14px',
  fontWeight: 600,
  color: 'rgba(255,255,255,0.85)',
};
const zoomBarStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: '0.5rem' };
const zoomBtnStyle: CSSProperties = {
  background: '#374151',
  color: '#fff',
  border: 'none',
  borderRadius: '6px',
  minWidth: 44,
  width: 44,
  height: 44,
  fontSize: '1.125rem',
  cursor: 'pointer',
};
// Unavailable zoom button: aria-disabled keeps focus, so the look is ours to draw.
const zoomBtnUnavailableStyle: CSSProperties = { opacity: 0.4, cursor: 'not-allowed' };
const tickStyle: CSSProperties = {
  position: 'absolute',
  top: 0,
  height: RULER_H,
  paddingLeft: 4,
  borderLeft: '1px solid rgba(255,255,255,0.35)',
  fontSize: '0.6875rem',
  lineHeight: `${RULER_H}px`,
  color: 'rgba(255,255,255,0.7)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  pointerEvents: 'none',
};
const fadeStyle: CSSProperties = {
  position: 'absolute',
  top: 0,
  bottom: 28,
  width: 28,
  pointerEvents: 'none',
};
const hintStyle: CSSProperties = {
  color: 'rgba(255,255,255,0.65)',
  fontSize: '0.75rem',
  paddingTop: 4,
};
// Playhead. Amber/pink, pointer-events:none, no border-radius on the line:
// unmistakably an indicator and never a handle, so it cannot be confused with
// the zoom slider (which stays blue, interactive, and in its own bar above).
const PLAYHEAD_COLOR = '#f472b6';
const playheadLineStyle: CSSProperties = {
  position: 'absolute',
  top: 0,
  width: 2,
  background: PLAYHEAD_COLOR,
  pointerEvents: 'none',
  zIndex: 2,
};
const playheadRingStyle: CSSProperties = {
  position: 'absolute',
  boxSizing: 'border-box',
  border: `2px solid ${PLAYHEAD_COLOR}`,
  borderRadius: 6,
  background: 'rgba(244,114,182,0.16)',
  pointerEvents: 'none',
  zIndex: 1,
};
const playheadBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '0.5rem',
  paddingTop: 4,
};
// The "Now" readout: the current chord at reading size (Story 3.7, brand book
// v2.2 A11: >= 20px, weight 600). Sizes are px on purpose, like the chips: the
// real-Chromium gate measures what renders, and a px size is what it measures.
// Colours unchanged (a token/colour pass is a separate PR).
const nowChordStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'baseline',
  gap: 8,
  background: 'rgba(244,114,182,0.18)',
  border: `1px solid ${PLAYHEAD_COLOR}`,
  color: '#fbcfe8',
  padding: '2px 12px',
  borderRadius: '6px',
  whiteSpace: 'nowrap',
};
const nowLabelStyle: CSSProperties = {
  fontSize: '14px',
  fontWeight: 500,
};
const nowNameStyle: CSSProperties = {
  fontSize: `${CURRENT_CHORD_FONT_PX}px`,
  fontWeight: 600,
  lineHeight: 1.25,
  color: '#fff',
};
const followBtnStyle: CSSProperties = {
  background: 'transparent',
  color: '#fbcfe8',
  border: `1px solid ${PLAYHEAD_COLOR}`,
  borderRadius: '6px',
  padding: '0.125rem 0.5rem',
  fontSize: '0.75rem',
  cursor: 'pointer',
};
const rowLabelStyle: CSSProperties = {
  width: GUTTER_PX,
  flex: 'none',
  fontSize: '0.6875rem',
  color: 'rgba(255,255,255,0.65)',
  fontVariantNumeric: 'tabular-nums',
};
const emptyStyle: CSSProperties = {
  color: 'rgba(255,255,255,0.6)',
  fontStyle: 'italic',
  padding: '0.25rem',
};
const chipStyle: CSSProperties = {
  background: '#1e40af',
  color: '#fff',
  border: 'none',
  padding: '0.25rem 0.5rem',
  borderRadius: '6px',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  // Deliberately NO font property here, and none on any element above a chip
  // (the container's fontFamily is the one the measurer reads). Canvas 2D has
  // no font-variant-numeric, no font-feature-settings, no letter-spacing, and
  // it is told one size and one weight: the zoom ceiling and chipDensity size
  // chips with that canvas measurer. A chip that renders tabular digits is
  // wider than the width that decided it fits (measured in Chromium: C:11 by
  // 7.4px, up to 15.2px across the alphabet), so it clips; so does a heavier
  // weight, a larger size or any tracking. Proportional digits make the canvas
  // width and the rendered width agree to within 0.01px at 16px.
  // test/chord-default-zoom.test.mjs ALLOWLISTS what a chip and each of its
  // ancestors may declare, so a font property here fails the suite whatever it
  // is spelled. The ruler and the time readouts keep tabular digits; they are
  // not sized by the measurer.
};
// N (no chord): muted, dashed outline. X (unknown): amber, dotted outline.
const restChipStyle: CSSProperties = {
  background: 'transparent',
  border: '1px dashed rgba(255,255,255,0.5)',
  color: 'rgba(255,255,255,0.7)',
};
const unknownChipStyle: CSSProperties = {
  background: '#78350f',
  border: '1px dotted #fbbf24',
  color: '#fde68a',
};
const popoverStyle: CSSProperties = {
  background: '#111827',
  border: '1px solid rgba(255,255,255,0.15)',
  borderRadius: '8px',
  padding: '0.75rem',
};
const popoverHeaderStyle: CSSProperties = {
  fontWeight: 600,
  marginBottom: '0.5rem',
  fontSize: '0.875rem',
};
const popoverGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))',
  gap: '0.25rem',
};
const altButtonStyle: CSSProperties = {
  background: '#374151',
  color: '#fff',
  border: 'none',
  minHeight: 44,
  padding: '0.25rem 0.5rem',
  borderRadius: '4px',
  cursor: 'pointer',
  fontSize: '0.75rem',
};

// ===========================================================================
// Phone chord view (Stories 3 and 4.8 on phone widths, under
// NARROW_BREAKPOINT_PX). Jon on a phone, 2026-11-15: "You just see a whole
// large list of different chords. You don't know where you're at ... especially
// chords when you have two chords in one bar."
//
//   1. a Now card: where you are ("Chorus 2 · bar 3/16"), the CURRENT chord at
//      NOW_PX, the beat of the bar, and the NEXT chord with "in N beats" (it
//      follows a section loop back to its start);
//   2. the line being played and the next one. In bars mode a bar with two
//      chords is ONE cell split by beats; in sequence mode (no trustworthy
//      grid) one cell per chord, and no beats are shown at all.
// The model, the fit test and the layout are pure: ChordPhone.helpers.ts.
// Nothing slides or scrolls by itself (lines page when playback crosses one),
// so there is no motion to reduce. No aria-live: a chord a second would make a
// screen reader unusable; the current bar and chord carry aria-current. The
// full song stays below ("All chords"), every chord reachable and editable (#212).
// ===========================================================================
interface PhoneChordsProps {
  runs: readonly OverlayRun[];
  model: PhoneModel;
  positionSec: number | null;
  activeIdx: number;
  widthPx: number;
  loop: LoopRegion | null;
  /** Opens the chord editor; null = cells are plain text (no editor, or playing). */
  onOpen: ((v: { run: OverlayRun; idx: number }) => void) | null;
  onNowNext?: (v: NowNext | null) => void;
  onShape?: ChordOverlayProps['onShape'];
  shapeHint?: 'tap' | 'click' | null;
  /** Stage: only the section's name on the top line, clear of "Start from the beginning" (PlayerScreen). */
  sectionOnly?: boolean;
  /** The stage's height (stage view); 0 = unknown, nothing grows. */
  heightPx?: number;
  textScale?: number;
  /** The job's beat grid: the countdown counts its beats in every mode, sequence included. */
  beatGrid?: BeatGrid | null;
}

// ── colours (design v1.4 + Jon 2026-11-17) ──────────────────────────────────
// The CURRENT chord, at the playhead, is Amber Gold: token --chord-now, whose
// one job is exactly that (the Now name, the current bar's edge and its chord,
// the Mix sheet header chord). It stays amber while paused: it marks where the
// playhead IS, not that audio is running. Everything else on the stage is
// neutral: bars on --bg-card, the current bar on --bg-selected, past bars'
// chords in --text-muted, coming ones in --text-secondary.
const CHORD_NOW = 'var(--chord-now, #f59e0b)';
// 27C PR-2 (R01 I7): with NO current chord (the stems still loading, a paused engine
// before the first chord, no playable position) the Now slot shows the "—" placeholder.
// That dash is not a chord, so it is not amber: it drew an amber bar on the stage
// while "Loading the stems…" showed. Neutral --text-subtle (it is >= 28px, large text).
const NOW_PLACEHOLDER = 'var(--text-subtle, #666666)';
/** Next's size (review of #333, H-4: >= 44px); it grows to GROWN_NEXT_PX on a change's last beat when there is room. */
const NEXT_PX = 44;
const GROWN_NEXT_PX = 64;
/** Next on a stage too short for a 44px one (a phone on its side). */
const SHORT_NEXT_PX = 32;
/** Now keeps at least this before the NEXT bar line, then smaller steps (v4.0 1.2). */
const NOW_FLOOR_PX = 72;
/** The stage's bar background: past, coming and current. */
function phoneCellBg(current: boolean): string {
  return current ? 'var(--bg-selected, #222222)' : 'var(--bg-card, #161616)';
}

/** Where the press began. A touch scroll sends no click, but a mouse drag that ends on the same chord does. */
let pressAt = { x: 0, y: 0 };
const DRAG_PX = 10;
const SHAPE_TARGET = {
  [SHAPE_TAP_ATTR]: '',
  'aria-haspopup': 'dialog',
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
    pressAt = { x: e.clientX, y: e.clientY };
  },
  // A mouse press leaves the focus where it was: on a chord, Space would press the chord, not Play.
  onMouseDown: (e: ReactMouseEvent<HTMLElement>) => e.preventDefault(),
} as const;
const shapeTap = (run: OverlayRun, onShape: NonNullable<ChordOverlayProps['onShape']>) => (e: ReactMouseEvent<HTMLElement>) => {
  // detail 0: a key press, a screen reader or a script; it has no place on screen.
  if (e.detail > 0 && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > DRAG_PX) return;
  onShape({ label: run.label, name: leadSheetSymbol(run), spoken: spokenSymbol(run) }, e.currentTarget, e.detail > 0);
};

interface PhoneLineViewProps {
  model: PhoneModel;
  runs: readonly OverlayRun[];
  box: LineBox;
  lineIndex: number;
  role: 'current' | 'next' | 'later';
  currentCell: number;
  activeIdx: number;
  positionSec: number | null;
  onOpen: PhoneChordsProps['onOpen'];
  onShape?: PhoneChordsProps['onShape'];
  /** Vertical growth into spare stage height (1 = the laid-out size). Widths and fonts are untouched. */
  scale?: number;
  textScale?: number;
}

/** The top of a bar: its number, or the section's name where one starts (its number would be 1). Takes no
 *  room of its own. Read aloud with the bar (phoneBarLabel). */
const CellHead: FC<{ number: number; section: string | null; widthPx: number; textScale: number }> = ({ number, section, widthPx, textScale }) => {
  const name = number === 1 ? section : null;
  if (!name)
    return (
      <span style={textScale > 1 ? { ...barNumberStyle, fontSize: 14 / textScale } : barNumberStyle} aria-hidden="true" data-testid="phone-bar-number">
        {number}
      </span>
    );
  const room = widthPx - 2 * CELL_HEAD_LEFT_PX;
  const px = widthPx >= 74 ? 13 : 12; // one size for every name on a screen
  return (
    <span style={{ ...sectionStartStyle, maxWidth: room, fontSize: px / textScale }} aria-hidden="true" data-testid="phone-section-start">
      {name}
    </span>
  );
};

const PhoneLineView: FC<PhoneLineViewProps> = memo(function PhoneLineView({ model, runs, box, lineIndex, role, currentCell, activeIdx, positionSec, onOpen, onShape, scale = 1, textScale = 1 }) {
  const bars = model.mode === 'bars';
  const k = Number.isFinite(scale) && scale > 0 ? Math.max(MIN_LINE_SCALE, scale) : 1;
  return (
    <div
      data-testid={`phone-line-${role}`}
      data-line={lineIndex}
      data-rows={box.rows}
      data-scale={k.toFixed(3)}
      style={{ position: 'relative', height: box.h * k }}
    >
      {box.cells.map((cb) => {
        const cell = model.cells[cb.cell];
        const isCur = cb.cell === currentCell;
        const past = !isCur && positionSec !== null && cell.endSec <= positionSec;
        // Bars mode: each bar is a group NAMED with its place and its chords in
        // order ("Bar 3 of 16, Chorus 2: G 7, B flat"), and the chord buttons
        // are INSIDE it, so a screen reader hears which chords share a bar.
        // Sequence mode has no bars to group.
        return (
          <div
            key={cb.cell}
            role={bars ? 'group' : undefined}
            aria-label={bars ? phoneBarLabel(model, runs, cb.cell) : undefined}
            aria-current={isCur ? 'true' : undefined}
            data-testid={`phone-cell-${cb.cell}`}
            data-cell={cb.cell}
            data-current={isCur ? 'true' : undefined}
            data-slots={cell.slots.length}
            data-start-sec={cell.startSec.toFixed(3)}
            data-end-sec={cell.endSec.toFixed(3)}
            data-stacked={cb.stacked ? 'true' : undefined}
            style={{
              position: 'absolute',
              left: cb.x,
              top: cb.y * k,
              width: cb.w,
              height: cb.h * k,
              boxSizing: 'border-box',
              borderRadius: 6,
              background: phoneCellBg(isCur),
              outline: isCur ? `2px solid ${CHORD_NOW}` : 'none',
              outlineOffset: -2,
            }}
          >
            {bars ? (
              <CellHead number={cell.numberInSection} section={model.sections[cell.section]?.name ?? null} widthPx={cb.w} textScale={textScale} />
            ) : null}
            {cb.slots.map((sb, i) => {
              const run = runs[sb.runIndex];
              const slot = cell.slots[i];
              const isCurSlot = isCur && sb.runIndex === activeIdx;
              const shape = !onOpen && onShape && run.kind === 'chord' ? onShape : null;
              const tap = onOpen ? () => onOpen({ run, idx: sb.runIndex }) : shape ? shapeTap(run, shape) : undefined;
              const Slot = tap ? 'button' : 'span';
              return (
                <Slot
                  type={tap ? 'button' : undefined}
                  role={tap ? undefined : 'img'}
                  // Not a Tab stop: up to 32 cells would stand before Play. The Now chord is the stop.
                  tabIndex={shape ? -1 : undefined}
                  {...(shape ? SHAPE_TARGET : null)}
                  key={sb.runIndex}
                  data-testid={`phone-slot-${sb.runIndex}`}
                  data-cell={cb.cell}
                  data-run-index={sb.runIndex}
                  data-start-sec={run.startSec.toFixed(3)}
                  data-end-sec={run.endSec.toFixed(3)}
                  data-current={isCurSlot ? 'true' : undefined}
                  aria-current={isCurSlot ? 'true' : undefined}
                  aria-label={shape ? `${phoneSlotLabel(run, slot.beats, false)}, show shape` : phoneSlotLabel(run, slot.beats, !!onOpen)}
                  title={run.label}
                  onClick={tap}
                  style={{
                    position: 'absolute',
                    left: sb.x - cb.x,
                    top: (sb.y - cb.y) * k,
                    width: sb.w,
                    height: sb.h * k,
                    border: run.kind === 'none' ? '1px dashed var(--border-control, #737373)' : 'none',
                    borderRadius: 4,
                    background: 'transparent',
                    color: isCurSlot ? CHORD_NOW : past ? 'var(--text-muted, #999999)' : 'var(--text-secondary, #e0e0e0)',
                    padding: `0 ${PHONE_SLOT_PAD_PX}px`,
                    boxSizing: 'border-box',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    textAlign: 'center',
                    fontSize: grownFontPx(sb.text, sb.fontPx, sb.w, sb.wrap, k) / textScale,
                    lineHeight: sb.wrap ? 1.05 : 1.2,
                    fontWeight: isCurSlot ? 700 : 500,
                    whiteSpace: sb.wrap ? 'normal' : 'nowrap',
                    overflowWrap: sb.wrap ? 'anywhere' : undefined,
                    overflow: 'hidden',
                    cursor: tap ? 'pointer' : 'default',
                  }}
                >
                  {sb.text}
                </Slot>
              );
            })}
          </div>
        );
      })}
    </div>
  );
});

/**
 * #993 option C applies only on short portrait phones (the 320x568 class), the same
 * query as the #951 short-portrait rules in Player.module.css. Landscape phones keep
 * the current bar on screen always (A-03), as Jon's card said ("every other phone is
 * unchanged").
 */
const SHORT_PORTRAIT_QUERY = '(max-width: 559px) and (max-height: 600px)';
function useShortPortrait(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const mq = typeof window !== 'undefined' ? window.matchMedia?.(SHORT_PORTRAIT_QUERY) : null;
    if (!mq) return;
    const set = () => setOn(mq.matches);
    set();
    mq.addEventListener?.('change', set);
    return () => mq.removeEventListener?.('change', set);
  }, []);
  return on;
}

/** prefers-reduced-motion: reduce, live (Phase A: discrete steps only, no transitions). */
function useReducedMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : null;
    if (!mq) return;
    const on = () => setReduce(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return reduce;
}

/**
 * The countdown to the next chord, under Now (Phase A, J5): four segments that
 * light (neutral #e0e0e0 on #737373; amber is the current chord's only), one per beat, over the last four beats of the current
 * chord (all four lit = the last beat), and "3 beats" in 20px words. With no
 * beat grid it is a time bar to the change, full width, with no words
 * (design audit #14). Reduced motion: the
 * time bar is drawn as the same four discrete segments; nothing transitions.
 * Hidden from screen readers: the sr-only Now line says "Next in 3 beats".
 */
const Countdown: FC<{ cd: CountdownState; reduceMotion: boolean; textScale: number }> = ({ cd, reduceMotion, textScale }) => {
  const continuous = cd.kind === 'time' && !reduceMotion;
  const cdText = countdownText(cd);
  const pct = `${(cd.fraction * 100).toFixed(1)}%`;
  return (
    <div
      aria-hidden="true"
      data-testid="phone-countdown"
      data-kind={cd.kind}
      data-beats-left={cd.beatsLeft ?? undefined}
      data-filled={cd.filled}
      data-continuous={continuous ? 'true' : undefined}
      // Pulled 4px up to Now (it reads as Now's own time left) so the stage's
      // short landscape layouts keep the current bar on screen.
      style={{ display: 'flex', alignItems: 'center', gap: 12, height: COUNTDOWN_ROW_PX * textScale, flex: 'none', marginTop: -4 }}
    >
      {continuous ? (
        <span style={{ ...countdownTrackStyle, flex: '1 1 auto' }} data-testid="phone-countdown-track">
          <span style={{ display: 'block', height: '100%', width: pct, borderRadius: 4, background: COUNTDOWN_ON }} />
        </span>
      ) : (
        <span style={{ flex: '1 1 auto', display: 'grid', gridTemplateColumns: `repeat(${COUNTDOWN_SEGMENTS}, minmax(0, 1fr))`, gap: 6 }}>
          {Array.from({ length: COUNTDOWN_SEGMENTS }, (_, i) => {
            const on = i < cd.filled;
            return (
              <span
                key={i}
                data-testid="phone-countdown-seg"
                data-on={on ? 'true' : undefined}
                style={{ ...countdownTrackStyle, background: on ? COUNTDOWN_ON : COUNTDOWN_OFF }}
              />
            );
          })}
        </span>
      )}
      {/* Bar only when there is no beat grid (design audit #14): no text slot, so the bar runs full width. */}
      {cdText ? (
        <span data-testid="phone-countdown-text" style={countdownTextStyle}>
          {cdText}
        </span>
      ) : null}
    </div>
  );
};

const PhoneChords: FC<PhoneChordsProps> = ({ runs, model, positionSec, activeIdx, widthPx, loop, onOpen, onNowNext, heightPx = 0, beatGrid = null, onShape, shapeHint = null, sectionOnly = false, textScale = 1 }) => {
  const reduceMotion = useReducedMotion();
  const shortPortrait = useShortPortrait();
  const bars = model.mode === 'bars';
  const cur = cellIndexAt(model, positionSec);
  const line = cur >= 0 ? lineIndexOfCell(model, cur) : 0;
  const next = nextLineIndex(model, line, loop, positionSec);
  // Layout depends on which chord is current (it may take a larger size), so
  // it is recomputed per chord change, never per frame.
  const curBox = useMemo(
    () => (model.lines[line] ? layoutLine(model, runs, model.lines[line], widthPx, activeIdx) : null),
    [model, runs, line, widthPx, activeIdx],
  );
  const nextBox = useMemo(
    () => (next >= 0 && model.lines[next] ? layoutLine(model, runs, model.lines[next], widthPx, -1) : null),
    [model, runs, next, widthPx],
  );
  // The lines after the next one, for a stage tall enough to show them.
  const laterBoxes = useMemo(() => {
    const out: { line: number; box: LineBox }[] = [];
    for (let from = next; from >= 0 && out.length < MAX_LINES - 2; ) {
      const first = model.cells[model.lines[from]?.cells[0]];
      // Inside a loop the line after its end is its start again.
      const at = first ? Math.max(first.startSec, loop && first.startSec < loop.startSec && first.endSec > loop.startSec ? loop.startSec : first.startSec) : null;
      from = nextLineIndex(model, from, loop, at);
      if (from >= 0) out.push({ line: from, box: layoutLine(model, runs, model.lines[from], widthPx, -1) });
    }
    return out;
  }, [model, runs, next, loop, widthPx]);
  const nowRun = activeIdx >= 0 ? runs[activeIdx] : null;
  const nx = nextChord(runs, positionSec, activeIdx, loop);
  const nextRun = nx ? runs[nx.runIndex] : null;
  const cell = cur >= 0 ? model.cells[cur] : null;
  const beat = bars && cell && positionSec !== null ? beatInCell(cell, positionSec, model.beatsPerBar) : -1;
  const cd = countdownState(model, cell, beatGrid, nx, nowRun, positionSec);
  const count = cd.beatsLeft;
  const nowText = nowRun ? leadSheetSymbol(nowRun) : '—';
  const nextText = nextRun ? leadSheetSymbol(nextRun) : '';
  // The count itself is the countdown's ("3 beats", 20px, under Now); this
  // label only says what the name beside it is.
  const whenText = nx ? (nx.wraps ? 'Loops back' : 'Next') : '';
  const spokenWhen = nx ? `${whenText}${count !== null ? ` in ${count} beat${count === 1 ? '' : 's'}` : ''}` : '';
  // Use the stage's spare HEIGHT (Jon, 2026-11-17: no empty band between the
  // beat row and the bars): when the 96px step fits beside the laid-out bars the
  // ladder starts there, and what is still spare grows the bar lines, up to
  // GROWN_BAR_PX tall. The fit ladder itself is unchanged.
  // No room for the next line at the smallest Now (a short or zoomed screen):
  // drop it rather than clip it. The current line always stays.
  // Fit EVERYTHING to the measured height (review R2 on #288: never draw a bar
  // line under the section strip). Ladders are tried largest first; for each,
  // the Now name is fitted to the width (P1.2's ladder, unchanged), then the
  // stage needs its chrome + that Now + (Next's own row if it moved) + the bar
  // lines. The first ladder that fits with both lines wins; failing that, the
  // first that fits with the current line alone (the NEXT line is dropped, not
  // clipped). Unknown height: the plain ladders, both lines.
  const wide = widthPx >= WIDE_STAGE_PX;
  // Review of #333 (B-1, H-4, M-3): NOW IS SIZED FIRST. Next has a 44px
  // baseline (48 on a wide stage); Now takes the largest ladder step that fits
  // beside (or above) that baseline AND the stage height, keeping >= 72px
  // before anything else: below 72 it first drops the NEXT bar line, and only
  // then steps down. Next's last-beat growth (to 64 / 96) takes only the width
  // and height that are left; it never shrinks Now.
  const grownNextPx = wide ? 2 * WIDE_NEXT_PX : GROWN_NEXT_PX;
  const curH = curBox?.h ?? 0;
  const bothH = curH + (nextBox ? nextBox.h + LINE_GAP_PX : 0);
  const ladder = wide ? WIDE_NOW_SIZES : TALLER_NOW_SIZES;
  const nextLabelH = Math.ceil(14 * 1.3 * textScale);
  // Larger text (lib/play/text-scale.ts): the words around the chords grow, so their rows do. The
  // chord names are already as large as the stage allows: they are drawn at the size chosen here.
  const wordsH = Math.ceil((textScale - 1) * (20 + COUNTDOWN_ROW_PX));
  // THE LADDER (review of #333, rounds 1 and 2). Now >= 72px comes first,
  // then the NEXT bar line, then Next's own size:
  //   for Now >= 72, then (only if nothing fits) Now < 72:
  //     with the NEXT line, then with the current line only:
  //       Next 44px reserving its last-beat growth, then 44px not growing,
  //       then 32px (not wide stages);
  //         lines at full height, then squeezed x0.8 (a line holding a
  //         wrapped name is never squeezed).
  // `need` counts the Next column where it is taller than Now (a small Now on
  // a short screen), so the estimate is the real height.
  // How far a line may squeeze: to MIN_LINE_SCALE, but never so far that a
  // name no longer fits its slot (the drawn name is fontPx x 1.2 tall; a name
  // wrapped onto two lines is never squeezed).
  const minScale = (b: LineBox | null) => {
    if (!b) return 1;
    let k = MIN_LINE_SCALE;
    for (const c of b.cells)
      for (const x of c.slots) k = Math.max(k, x.wrap ? 1 : Math.min(1, (x.fontPx * 1.2 + 1) / x.h));
    return k;
  };
  const kC = minScale(curBox);
  const kN = minScale(nextBox);
  const configs: readonly (readonly [number, number])[] = wide
    ? [[WIDE_NEXT_PX, grownNextPx], [WIDE_NEXT_PX, WIDE_NEXT_PX]]
    : [[NEXT_PX, grownNextPx], [NEXT_PX, NEXT_PX], [SHORT_NEXT_PX, SHORT_NEXT_PX]];
  const sizedFor = (nowName: string, nextName: string) => configs.map(([basePx, belowPx]) => {
    const w = nx ? Math.max(nameWidthPx(whenText, 14 * textScale, 0.975), nameWidthPx(nextName, basePx, 1.12)) : 0;
    const colH = nextLabelH + Math.ceil(basePx * 1.1) + 6;
    const need = (f: NowFit, lines: number) =>
      stageChromePx(f.lines.length * f.px, !nx) +
      wordsH +
      (!nx ? 0 : f.nextBelow ? Math.ceil(belowPx * 1.1) + 6 + NEXT_BELOW_GAP_PX : Math.max(0, colH - Math.ceil(f.lines.length * f.px * 1.05))) +
      lines;
    const cands = nowFitCandidates(nowName, widthPx - 4, w, ladder);
    return { basePx, belowPx, need, cands };
  });
  const sized = sizedFor(nowText, nextText);
  type Pick = { fit: NowFit; both: boolean; /** false: no bar lines (#993 option C). */ cur?: boolean; need: (f: NowFit, lines: number) => number; squeeze: [number, number] | null; basePx: number; belowPx: number };
  const pickLayout = (): Pick => {
    const first = sized[0];
    if (!(heightPx > 0)) {
      const plain = first.cands.find((c) => c.px <= (wide ? WIDE_NOW_SIZES[0] : NOW_PX)) ?? first.cands[first.cands.length - 1];
      return { fit: plain, both: !!nextBox, need: first.need, squeeze: null, basePx: first.basePx, belowPx: first.belowPx };
    }
    // `cb` is the current line's box; #993 option C asks it for each chord of the line,
    // laid out as that chord would be when it is the current one.
    const heights = (both: boolean, sq: boolean, cb: LineBox | null = curBox) => {
      const h = cb?.h ?? 0;
      const k = cb === curBox ? kC : minScale(cb);
      return both
        ? sq ? Math.ceil(h * k + (nextBox ? nextBox.h * kN + LINE_GAP_PX : 0)) : h + (nextBox ? nextBox.h + LINE_GAP_PX : 0)
        : sq ? Math.ceil(h * k) : h;
    };
    // #993: plain vs raised is chosen by chooseNowLayout (now-fit.ts).
    const search = (big: boolean, raisedOk: boolean): Pick | null => {
      const r = big && lineNoLines ? null : searchLines(sized, big, raisedOk);
      if (r || !big || !raisedOk || !shortPortrait) return r;
      // #993 (29C, Jon's card 2026-12-19, option C): on the smallest phones (320x568, the
      // Simple view's two-row bar line) Now could not reach 72 even with the NEXT line
      // dropped. Now >= 72 wins over the bar line: only after the plain AND the raised
      // layouts with a bar line failed at Now >= 72 (chooseNowLayout tries plain, then
      // raised), the bar lines are hidden and Now (+ Next) take the stage. Below that, as
      // before, Now steps down with the current line kept.
      return noLines(sized) ?? (lineNoLines ? searchLines(sized, true, false) ?? searchLines(sized, true, true) : null);
    };
    // Now >= 72 with no bar lines at all (Now + Next only), or null.
    const noLines = (zs: typeof sized): Pick | null => {
      for (const z of zs) {
        const f = z.cands.find((c) => c.px >= NOW_FLOOR_PX && z.need(c, 0) <= heightPx);
        if (f) return { fit: f, both: false, cur: false, need: z.need, squeeze: null, basePx: z.basePx, belowPx: z.belowPx };
      }
      return null;
    };
    const searchLines = (zs: typeof sized, big: boolean, raisedOk: boolean, cb: LineBox | null = curBox): Pick | null => {
      const kc = cb === curBox ? kC : minScale(cb);
      for (const both of [true, false]) {
        if (both && !nextBox) continue;
        for (const z of zs)
          for (const sq of [false, true]) {
            if (sq && (both ? kc >= 1 && kN >= 1 : kc >= 1)) continue;
            const h = heights(both, sq, cb);
            const fitIn = (y: typeof z) => y.cands.find((c) => (raisedOk ? c.raised : !c.raised) && (big ? c.px >= NOW_FLOOR_PX : c.px < NOW_FLOOR_PX) && y.need(c, h) <= heightPx);
            const f = fitIn(z);
            if (!f) continue;
            // Room kept for Next's last-beat growth never makes Now smaller: without it, at the
            // same Next and the same lines, Now may be a step larger.
            const still = zs.find((y) => y.basePx === z.basePx && y.belowPx < z.belowPx);
            const g = still && fitIn(still);
            const [y, fit] = still && g && g.px > f.px ? [still, g] : [z, f];
            return { fit, both, need: y.need, squeeze: sq ? [kC, both ? kN : 1] : null, basePx: y.basePx, belowPx: y.belowPx };
          }
      }
      return null;
    };
    // #993 option C, decided per BAR LINE (not per chord), so the bar line never comes
    // and goes between the chords of one line: when any chord of the current line could
    // not get Now >= 72 with a bar line (plain or raised), the whole line is shown
    // without bar lines. It can only change where the line changes anyway.
    const lineRuns = curBox ? Array.from(new Set(curBox.cells.flatMap((c) => c.slots.map((x) => x.runIndex)))).filter((i) => runs[i] !== undefined) : [];
    const lineNoLines = shortPortrait && lineRuns.some((i) => {
      const own = i === activeIdx;
      const cb = own ? curBox : layoutLine(model, runs, model.lines[line], widthPx, i);
      const zs = own ? sized : sizedFor(leadSheetSymbol(runs[i]), nextText);
      // Only a chord that hiding the bar lines would bring to Now >= 72 counts: a name too
      // long for 72 either way (e.g. "C♯m7♭5/G♯" on a 320px stage) changes nothing.
      return !searchLines(zs, true, false, cb) && !searchLines(zs, true, true, cb) && noLines(zs) !== null;
    });
    // Nothing fits (a phone on its side, 400% zoom): the layout that needs the
    // least height, so as little as possible goes past the stage (plain
    // candidates only, as before #993).
    const fallback = (): Pick | null => {
      let best: Pick | null = null;
      let bestNeed = Infinity;
      const h = heights(false, kC < 1);
      for (const z of sized)
        for (const c of z.cands) {
          if (c.raised) continue;
          const n = z.need(c, h);
          if (n < bestNeed || (n === bestNeed && best && c.px > best.fit.px)) {
            bestNeed = n;
            best = { fit: c, both: false, need: z.need, squeeze: kC < 1 ? [kC, 1] : null, basePx: z.basePx, belowPx: z.belowPx };
          }
        }
      return best;
    };
    return chooseNowLayout(search, fallback)!;
  };
  const picked = pickLayout();
  // The room for the big name is the song's, not the chord's: the largest size any of its chords can
  // take here. So the beat bar and the bars under it stay where they are when a longer name comes.
  const names = useMemo(() => Array.from(new Set(runs.filter((r) => r.kind === 'chord').map((r) => leadSheetSymbol(r)))), [runs]);
  const nextPx = picked.basePx;
  const belowPx = picked.belowPx;
  const fit = picked.fit;
  const showNext = picked.both;
  const need = picked.need;
  const showCur = picked.cur !== false;
  const linesH = !showCur ? 0 : showNext ? bothH : curH;
  const nowPx = fit.lines.length * fit.px;
  const roomPx = useMemo(() => {
    if (!(heightPx > 0) || !showCur) return 0;
    const w = nameWidthPx('A', NEXT_PX, 1.12);
    const best = Math.max(0, ...names.map((n) => nowFitCandidates(n, widthPx - 4, w, ladder).find((c) => c.lines.length === 1 && !c.nextBelow && stageChromePx(c.px, false) + wordsH + linesH <= heightPx)?.px ?? 0));
    return best;
  }, [names, heightPx, widthPx, ladder, wordsH, linesH, showCur]);
  /** Empty height over a name smaller than the song's largest. */
  const nowPad = nx && !fit.nextBelow && fit.px >= NOW_FLOOR_PX ? Math.max(0, Math.ceil(roomPx * 1.05) - Math.ceil(nowPx * 1.05)) : 0;
  // How far Next may grow WITHOUT moving anything or touching Now: its column
  // keeps one fixed height on every beat (the bars below never jump); beside
  // Now it gets the width Now left and stays inside Now's own height; below
  // Now, `need` already holds its room and the full width is its.
  const nowW = nowFitWidthPx(fit);
  const roomW = fit.nextBelow ? widthPx - 4 : widthPx - 4 - nowW - NOW_NEXT_GAP_PX;
  const roomH = fit.nextBelow ? belowPx : Math.floor((fit.lines.length * fit.px * 1.05 - nextLabelH - 6) / 1.1);
  let nextGrowPx = nextPx;
  for (let px = grownNextPx; px > nextPx; px -= 2) {
    if (px <= roomH && nameWidthPx(nextText, px, 1.12) <= roomW) {
      nextGrowPx = px;
      break;
    }
  }
  const nextNowPx = cd.lastBeat ? nextGrowPx : nextPx;
  const sq = picked.squeeze;
  // Spare height goes to the bars, once Now has its 72px (it is Now's first): more lines of them
  // where they stay tall, then taller ones. Nothing is left as an empty band over them.
  const grows = !sq && fit.px >= NOW_FLOOR_PX && heightPx > 0;
  const linesRoom = heightPx - need(fit, 0) - nowPad;
  const coming = curBox && nextBox && showNext ? [curBox, nextBox, ...laterBoxes.map((l) => l.box)] : [];
  const nLines = grows ? linesThatFit(coming, linesRoom, LINE_GAP_PX) : coming.length > 1 ? 2 : 1;
  const later = laterBoxes.slice(0, Math.max(0, nLines - 2));
  const lineScale = !grows
    ? 1
    : growScale(
        linesRoom - linesH - later.reduce((a, l) => a + l.box.h + LINE_GAP_PX, 0),
        curBox,
        ...(showNext ? [nextBox, ...later.map((l) => l.box)] : []),
      );

  // The Mix sheet header reads these. Fired on a CHANGE of name, never per frame.
  const nowSpoken = nowRun ? spokenSymbol(nowRun) : '';
  const nextSpoken = nextRun ? spokenSymbol(nextRun) : '';
  const nowLabel = nowRun?.label ?? '';
  const nextLabel = nextRun?.label ?? '';
  const nowAt = nowRun?.startSec ?? 0;
  const place = cur >= 0 ? positionLabel(model, cur, positionSec) : 'Now';
  const where = sectionOnly ? place.replace(/ · bar [\d/]+$/, '') : place;
  const hintFits = (px: number) => (where.length * 9 + px) * textScale <= widthPx;
  useEffect(() => {
    if (!onNowNext) return;
    onNowNext(nowRun ? { now: nowText, nowSpoken, next: nextText, nextSpoken, nowLabel, nextLabel, nowAt } : null);
  }, [onNowNext, nowRun, nowText, nowSpoken, nextText, nextSpoken, nowLabel, nextLabel, nowAt]);
  useEffect(() => () => onNowNext?.(null), [onNowNext]);

  return (
    <div
      data-testid="phone-chords"
      data-mode={model.mode}
      data-beats-per-bar={model.beatsPerBar}
      data-reason={model.reason}
      data-lines-h={`${curBox?.h ?? 0}/${nextBox?.h ?? 0}`}
      data-squeeze={sq ? sq.map((k) => k.toFixed(2)).join('/') : undefined}
      style={{ display: 'flex', flexDirection: 'column', gap: STAGE_GAP_PX, flex: '1 1 auto', minHeight: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 20 * textScale }}>
        <span style={sectionOnly ? { ...positionStyle, maxWidth: 'calc(100% - 172px)' } : positionStyle} data-testid="phone-position">
          {where}
        </span>
        {/* In the position row's empty half, so it takes no height; left out where it does not fit. */}
        {shapeHint && onShape && hintFits(shapeHint === 'tap' ? SHAPE_HINT_SHORT_PX : SHAPE_HINT_PX) ? (
          <span style={shapeHintStyle} data-testid="shape-hint">
            {shapeHint === 'click' ? SHAPE_HINT_MOUSE : hintFits(SHAPE_HINT_PX) ? SHAPE_HINT : SHAPE_HINT_SHORT}
          </span>
        ) : null}
      </div>
      {nowRun ? (
        // The names in words, for a screen reader (the glyph text is hidden from it).
        // Not live: a chord a second would make a screen reader unusable (DECISION.md:44).
        <p style={srOnlyStyle} data-testid="phone-now-spoken">
          {`Now ${nowSpoken}.${nextRun ? ` ${spokenWhen} ${nextSpoken}.` : ''}`}
        </p>
      ) : null}
      <div style={{ display: 'flex', flexWrap: fit.nextBelow ? 'wrap' : 'nowrap', paddingTop: nowPad, alignItems: 'flex-end', justifyContent: 'space-between', columnGap: NOW_NEXT_GAP_PX, rowGap: NEXT_BELOW_GAP_PX }}>
        <span data-testid="playhead-now" data-run-index={activeIdx} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative' }}>
          <span
            data-testid="playhead-now-name"
            data-fit={fit.how}
            data-placeholder={nowRun ? undefined : 'true'}
            aria-hidden={nowRun ? true : undefined}
            style={{ fontSize: fit.px, fontWeight: 700, lineHeight: 1.05, letterSpacing: '-0.02em', color: nowRun ? CHORD_NOW : NOW_PLACEHOLDER, whiteSpace: 'nowrap' }}
          >
            {fit.lines.map((l, i) => {
              const sp = fit.raised ? splitRaised(l) : null;
              return (
                <span key={i} style={{ display: 'block', fontSize: textScale > 1 ? `${1 / textScale}em` : undefined }}>
                  {sp ? (
                    <>
                      {sp[0]}
                      <span data-testid="playhead-now-raised" style={raisedStyle}>
                        {sp[1]}
                      </span>
                    </>
                  ) : (
                    l
                  )}
                </span>
              );
            })}
          </span>
          {/* Laid over the big name, so the name's own size and layout do not change. */}
          {onShape && nowRun?.kind === 'chord' ? (
            <button type="button" {...SHAPE_TARGET} aria-label={`${nowSpoken}, show shape`} onClick={shapeTap(nowRun, onShape)} style={nowTapStyle} data-testid="now-shape" />
          ) : null}
        </span>
        {nextRun && nx ? (
          <span
            // Below Now (a long Now on a narrow screen), the label and the name
            // share one row, so the Next block costs one name height.
            style={
              fit.nextBelow
                ? { display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 10, flex: 'none', width: '100%', paddingBottom: 6, boxSizing: 'content-box', height: Math.ceil(nextGrowPx * 1.1) }
                : { display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'flex-end', flex: 'none', paddingBottom: 6, boxSizing: 'content-box', height: nextLabelH + Math.ceil(nextGrowPx * 1.1) }
            }
            data-testid="phone-next"
            data-run-index={nx.runIndex}
            data-wraps={nx.wraps ? 'true' : undefined}
          >
            <span style={stageLabelStyle} data-testid="phone-next-when" aria-hidden="true">
              {whenText}
            </span>
            <span
              aria-hidden="true"
              style={{
                fontSize: nextNowPx / textScale,
                lineHeight: 1.1,
                fontWeight: cd.lastBeat ? 700 : 600,
                color: cd.lastBeat ? 'var(--text-primary, #ffffff)' : 'var(--text-secondary, #e0e0e0)',
                whiteSpace: 'nowrap',
                // Only the last-beat growth animates; a shrink or a re-layout is
                // instant (an animated shrink would cross Now for 120ms).
                transition: reduceMotion || !cd.lastBeat ? 'none' : 'font-size 120ms ease-out',
              }}
              data-testid="phone-next-name"
              data-grown={cd.lastBeat ? 'true' : undefined}
              data-grow-px={nextGrowPx}
            >
              {nextText}
            </span>
          </span>
        ) : null}
      </div>
      {nx ? <Countdown cd={cd} reduceMotion={reduceMotion} textScale={textScale} /> : null}
      {/* The beat-in-bar row only when there is no countdown: two 4-segment
          bars that can disagree read as one (review of #333, H-1). The bar
          number is still in the line above ("Verse · bar 3/16"). */}
      {beat >= 0 && !nx ? (
        <div
          role="img"
          aria-label={`Beat ${beat + 1} of ${model.beatsPerBar}`}
          style={{ display: 'grid', gridTemplateColumns: `repeat(${model.beatsPerBar}, minmax(0, 1fr))`, gap: 6 }}
          data-testid="phone-beats"
          data-beat={beat + 1}
        >
          {Array.from({ length: model.beatsPerBar }, (_, b) => (
            <span
              key={b}
              data-testid="phone-beat-dot"
              data-on={b === beat ? 'true' : undefined}
              style={{ height: 6, borderRadius: 3, background: b <= beat ? 'var(--text-primary, #ffffff)' : 'var(--text-subtle, #666666)' }}
            />
          ))}
        </div>
      ) : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: LINE_GAP_PX }} data-testid="phone-bar-lines" data-shown={showCur ? 'true' : 'false'}>
        {curBox && showCur ? (
          <PhoneLineView model={model} runs={runs} box={curBox} lineIndex={line} role="current" currentCell={cur} activeIdx={activeIdx} positionSec={positionSec} onOpen={onOpen} onShape={onShape} scale={sq ? sq[0] : lineScale} textScale={textScale} />
        ) : null}
        {nextBox && showNext ? (
          <PhoneLineView model={model} runs={runs} box={nextBox} lineIndex={next} role="next" currentCell={-1} activeIdx={-1} positionSec={null} onOpen={onOpen} onShape={onShape} scale={sq ? sq[1] : lineScale} textScale={textScale} />
        ) : null}
        {later.map((l, i) => (
          <PhoneLineView key={i} model={model} runs={runs} box={l.box} lineIndex={l.line} role="later" currentCell={-1} activeIdx={-1} positionSec={null} onOpen={onOpen} onShape={onShape} scale={lineScale} textScale={textScale} />
        ))}
      </div>
    </div>
  );
};

const PHONE_SLOT_PAD_PX = SLOT_PAD_PX;
/** When Next sits below Now: room for the big name's glyphs, which overhang its 1.05 line box. */
const NEXT_BELOW_GAP_PX = 12;
const LINE_GAP_PX = 6;
/** A stage at least this wide (the desktop column) starts the ladder higher. */
export const WIDE_STAGE_PX = 700;
export const WIDE_NOW_SIZES = [128, 96, ...NOW_SIZES] as const;
export const TALL_NOW_SIZES = [TALL_NOW_PX, ...NOW_SIZES] as const;
export const TALLER_NOW_SIZES = [TALLER_NOW_PX, TALL_NOW_PX, ...NOW_SIZES] as const;
const WIDE_NEXT_PX = 48;
// Option A render: see now-fit.ts.
/** Lift of the raised part, in its own em: its cap top meets the root's (cap ~0.72em). */
const RAISED_LIFT_EM = 0.48;

const raisedStyle: CSSProperties = {
  fontSize: `${RAISED_SCALE}em`,
  position: 'relative',
  top: `-${RAISED_LIFT_EM}em`,
  marginLeft: '0.04em',
  letterSpacing: '-0.01em',
};

const CELL_HEAD_LEFT_PX = 5;
const barNumberStyle: CSSProperties = {
  position: 'absolute',
  top: 1,
  left: CELL_HEAD_LEFT_PX,
  height: CELL_HEAD_PX - 2,
  fontSize: 14,
  lineHeight: `${CELL_HEAD_PX - 2}px`,
  color: 'var(--text-label, #8a8a8a)',
  fontFamily: 'var(--font-mono)',
  fontVariantNumeric: 'tabular-nums',
  pointerEvents: 'none',
};
const sectionStartStyle: CSSProperties = {
  ...barNumberStyle,
  top: 3, // clear of the current bar's edge
  color: 'var(--text-secondary, #e0e0e0)',
  fontFamily: 'inherit',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};
// The countdown is NEUTRAL (review of #333, H-1): amber is the current chord's
// alone. Lit: --text-secondary (15.4:1 on #0d0d0d); unlit: --border-control
// (4.10:1, WCAG 1.4.11).
const COUNTDOWN_ON = 'var(--text-secondary, #e0e0e0)';
const COUNTDOWN_OFF = 'var(--border-control, #737373)';
const countdownTrackStyle: CSSProperties = {
  display: 'block',
  height: 8,
  borderRadius: 4,
  overflow: 'hidden',
  background: COUNTDOWN_OFF,
};
const countdownTextStyle: CSSProperties = {
  flex: 'none',
  minWidth: '4.2em',
  textAlign: 'right',
  fontSize: 20,
  lineHeight: 1.1,
  fontWeight: 600,
  color: 'var(--text-secondary, #e0e0e0)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
};
const positionStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--text-secondary, #e0e0e0)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};
/** The hint's room: 33 letters at 14px (about 220px) and a gap; the short one has 23 (about 155px). */
const SHAPE_HINT_PX = 236;
const SHAPE_HINT_SHORT_PX = 170;
const shapeHintStyle: CSSProperties = { fontSize: 14, color: 'var(--text-label, #8a8a8a)', whiteSpace: 'nowrap', flex: 'none' };
const nowTapStyle: CSSProperties = { position: 'absolute', inset: 0, minWidth: 44, minHeight: 44, padding: 0, border: 0, borderRadius: 6, background: 'transparent', cursor: 'pointer', WebkitTapHighlightColor: 'transparent' };
const stageLabelStyle: CSSProperties = {
  fontSize: 14,
  lineHeight: 1.3,
  color: 'var(--text-muted, #999999)',
  textTransform: 'uppercase',
  letterSpacing: '0.02em', // as wide at 14px as it was at 13px: the big name keeps its size
  whiteSpace: 'nowrap',
};
/** The stage's edit popover, laid over the bottom of the stage (scrolls if taller). */
const stagePopoverLayerStyle: CSSProperties = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  maxHeight: '100%',
  overflowY: 'auto',
  zIndex: 2,
};
const stageRootStyle: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
  minWidth: 0,
};
const srOnlyStyle: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
};
const stageWaitStyle: CSSProperties = {
  margin: 0,
  fontSize: 15,
  color: 'var(--text-muted, #999999)',
};

export default ChordOverlay;
