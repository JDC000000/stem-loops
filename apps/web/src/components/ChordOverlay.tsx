// Live chord overlay — Variant Y (free tier) wedge component.
// Decision record: claude/phase-2-y1-chord-model-decision.md v1.3 §1.6a.
//
// Pipeline: tab-capture → cqt-frontend → chordnet-session → smoothChordLogits
//           → collapseRuns → the chord view.
// What the app mounts is the other two views of the same component: a finished
// song's chords on the player's stage, and as a chord sheet (`view` below).
//
// NOT WIRED (parked 2026-11-05). This component exposes `onChordEdit` and
// `onChordLabelEdit`, but NOTHING consumes them. So the "Change chord" editor
// is HIDDEN unless one of them is passed (Phase A, 2026-11-21: a picker that
// drops the pick is a broken button): with no handler, chord cells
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
import { ChordSheet, type ChordSheetProps, ChordSheetStatus } from './ChordSheet.tsx';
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
  raisedWidthPx,
  nameWidthPx,
  nowFitCandidates,
  nowFitWidthPx,
  chooseNowLayout,
  type NowFit,
} from './now-fit.ts';
import {
  NO_CHORDS_FOUND,
  type ChordAlternative,
  type ChordEdit,
  type ChordLabelEdit,
  type OverlayRun,
  activeRunIndex,
  alternativeSpoken,
  alternativeText,
  buildChordEdit,
  buildChordLabelEdit,
  chordAlternatives,
  classIndexOrNull,
  classifyLabel,
  completedJobMessage,
  displayRuns,
  displayText,
  durationSec,
  markMonotoneRuns,
  observationsToRuns,
  spokenText,
} from './ChordOverlay.helpers.ts';

export type { ChordEdit, ChordLabelEdit };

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
   * entirely and renders the chords produced by the worker (Klangio /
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
   * What to render:
   *   'live'  (default) live tab capture (parked, see the header): Start / Stop and the
   *           chord view, as chords are heard. No page mounts it;
   *   'stage' the player's CHORD STAGE (design v1.4, P1.2): Now / Next, the beat row and
   *           two bar lines, at every width, filling its container. When the song has no
   *           chords, `emptyStage` is rendered;
   *   'chart' the whole song as a chord sheet ("All chords", a shared song): a heading
   *           per section, four bars to a line (ChordSheet).
   */
  view?: 'live' | 'stage' | 'chart';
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
  /** Chart view: a tap on a bar goes to second `sec`; `midSec` is the bar's middle. Omitted: the bars are plain text. */
  onJump?: ChordSheetProps['onJump'];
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
  // chords render exactly as they did before this prop existed.
  positionSec = null,
  beatGrid = null,
  sections,
  loop = null,
  view = 'live',
  emptyStage = null,
  onNowNext,
  simplify = false,
  transpose = 0,
  musicalKey = null,
  onHasChords,
  onEasiestCapo,
  playing = false,
  onShape,
  onJump,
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
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null);
  const [widthPx, setWidthPx] = useState(0);
  // The stage view also reads its height, to let Now and the bars grow into spare room.
  const [heightPx, setHeightPx] = useState(0);
  // Last sounding chord, as an O(1) lookup hint. A cache only: activeRunIndex
  // returns the same answer with a stale hint, an absent one or a hostile one.
  const activeHintRef = useRef(-1);
  const sessionRef = useRef<ChordnetSession | null>(null);
  const captureRef = useRef<TabCapture | null>(null);

  // Completed-job mode: load the worker-written chords from R2 instead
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

  const completedMessage = completedJobMessage(completedJobChords);

  // The loaded chords, in the same shape as the live capture's. Read while rendering, not in an effect:
  // an effect leaves one frame in which a song full of chords says it has none. Only `ready` carries
  // observations; loading / unavailable are rendered from `completedMessage`.
  const loadedRuns = useMemo(
    () => (isCompletedJobMode && completedJobChords.status === 'ready' ? observationsToRuns(completedJobChords.observations) : null),
    [isCompletedJobMode, completedJobChords],
  );
  const heardRuns = loadedRuns ?? state.runs;
  useEffect(() => {
    if (loadedRuns) setState({ phase: 'capturing', runs: [] });
  }, [loadedRuns]);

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

  // ---- the room the chord view has ------------------------------------------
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
    () => displayRuns(heardRuns, { simplify, grid: beatGrid, anchors: sectionStarts, transpose, musicalKey }),
    [simplify, heardRuns, beatGrid, sectionStarts, transpose, musicalKey],
  );
  const hasChordRuns = heardRuns.some((r) => r.kind === 'chord');
  useEffect(() => {
    onHasChords?.(hasChordRuns);
  }, [onHasChords, hasChordRuns]);
  // From the chords as shown (Simple or Detailed) before any capo, so picking one never changes the advice.
  // A string, so equal advice is not told twice.
  const capoAdvice = useMemo(
    () => (onEasiestCapo ? JSON.stringify(easiestCapo(displayRuns(heardRuns, { simplify, grid: beatGrid, anchors: sectionStarts }), musicalKey)) : 'null'),
    [onEasiestCapo, simplify, heardRuns, beatGrid, sectionStarts, musicalKey],
  );
  useEffect(() => {
    onEasiestCapo?.(JSON.parse(capoAdvice) as CapoAdvice | null);
  }, [onEasiestCapo, capoAdvice]);

  // O(n) over the runs, so memoised: `positionSec` changes every frame and
  // must not re-walk 159 runs to re-derive a duration that cannot have moved.
  const dur = useMemo(() => durationSec(runs), [runs]);
  const measured = widthPx > 0;

  // ---- chord playhead (Story 3) -------------------------------------------
  // `positionSec` changes at animation frequency, so this block is written so
  // that a new position costs an O(1) lookup. The chord sheet is memoised on the
  // bar and the chord, so a frame inside a bar re-renders none of its bars.
  const activeIdx = activeRunIndex(runs, positionSec, activeHintRef.current);
  // Only fires when the sounding chord CHANGES, not every frame.
  useEffect(() => {
    if (activeIdx >= 0) activeHintRef.current = activeIdx;
  }, [activeIdx]);

  // ---- the song in bars: one model for the stage, the live view and the chord sheet ----
  const phoneModel = useMemo(() => buildPhoneModel(runs, beatGrid, sections, dur), [runs, beatGrid, sections, dur]);
  const showPhone = measured && phoneModel.cells.length > 0;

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

  // ---- the whole song as a chord sheet (view="chart") ----------------------
  if (view === 'chart') {
    // Chords that last no time leave no bar to draw: the same as no chords, never an empty sheet.
    const why = completedMessage ?? (phoneModel.cells.length === 0 ? NO_CHORDS_FOUND : null);
    if (why) return <ChordSheetStatus text={why} />;
    return <ChordSheet model={phoneModel} runs={runs} current={cellIndexAt(phoneModel, positionSec)} activeIdx={activeIdx} mark={sheetMark} onJump={onJump} />;
  }

  // ---- the player's chord stage (view="stage", design v1.4 P1.2) ----------
  if (view === 'stage') {
    const noChords =
      isCompletedJobMode &&
      (completedJobChords.status === 'unavailable' ||
        (completedJobChords.status === 'ready' && completedJobChords.observations.length === 0));
    return (
      <div ref={setWrapEl} data-testid="chord-overlay" data-view="stage" style={stageRootStyle}>
        {noChords ? (
          typeof emptyStage === 'function'
            ? emptyStage(completedJobChords.status === 'unavailable' ? completedMessage : null)
            : emptyStage
        ) : showPhone ? (
          <PhoneChords
            runs={runs}
            model={phoneModel}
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
            {completedMessage ?? ''}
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
        {state.phase !== 'capturing' ? (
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

      {state.phase === 'capturing' && runs.length === 0 ? <div style={emptyStyle}>Listening…</div> : null}

      <div ref={setWrapEl}>
        {showPhone ? (
          <PhoneChords
            runs={runs}
            model={phoneModel}
            positionSec={isPlayingPos(positionSec) ? positionSec : null}
            activeIdx={activeIdx}
            widthPx={widthPx}
            loop={loop}
            onOpen={cellsOpen ? setPopoverFor : null}
            beatGrid={beatGrid}
          />
        ) : null}
      </div>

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
const emptyStyle: CSSProperties = {
  color: 'rgba(255,255,255,0.6)',
  fontStyle: 'italic',
  padding: '0.25rem',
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
// The live chord view (Stories 3 and 4.8), at every width. Jon on a phone, 2026-11-15: "You just see a whole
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
// full song is one tap away ("All chords", ChordSheet).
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
/** The current bar of the chord sheet and its sounding chord, marked as the stage marks them. */
const sheetMark: ChordSheetProps['mark'] = {
  bar: (isCur) => ({
    outline: isCur ? `2px solid ${CHORD_NOW}` : undefined,
  }),
  // Colour only: a bolder name is wider, and could wrap and move the whole sheet while the song plays.
  chord: (isCurSlot) => ({
    color: isCurSlot ? CHORD_NOW : undefined,
  }),
};
// 27C PR-2 (R01 I7): with NO current chord (the stems still loading, a paused engine
// before the first chord, no playable position) the Now slot shows the "—" placeholder.
// That dash is not a chord, so it is not amber: it drew an amber bar on the stage
// while "Loading the parts…" showed. Neutral --text-subtle (it is >= 28px, large text).
const NOW_PLACEHOLDER = 'var(--text-subtle, #666666)';
/** Next's size (review of #333, H-4: >= 44px); it grows to GROWN_NEXT_PX on a change's last beat when there is room. */
const NEXT_PX = 44;
const GROWN_NEXT_PX = 64;
/** Next on a stage too short for a 44px one (a phone on its side). */
const SHORT_NEXT_PX = 32;
/** On a stage narrower than this (a 320px phone) a long name beside Next may go under NOW_FLOOR_PX, down to this size. */
const SMALL_STAGE_PX = 300;
const SMALL_STAGE_FLOOR_PX = 56;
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
  /** A loop's line that is on screen already: it keeps the grid's height, dimmed, unnamed and out of reach. */
  again?: boolean;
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

const PhoneLineView: FC<PhoneLineViewProps> = memo(function PhoneLineView({ model, runs, box, lineIndex, role, currentCell, activeIdx, positionSec, onOpen, onShape, scale = 1, textScale = 1, again = false }) {
  const bars = model.mode === 'bars';
  const k = Number.isFinite(scale) && scale > 0 ? Math.max(MIN_LINE_SCALE, scale) : 1;
  return (
    <div
      data-testid={`phone-line-${role}`}
      data-line={lineIndex}
      data-rows={box.rows}
      data-scale={k.toFixed(3)}
      data-again={again ? 'true' : undefined}
      {...(again ? { inert: true } : null)}
      style={{ position: 'relative', height: box.h * k, opacity: again ? 0.35 : undefined }}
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
            {bars && !again ? (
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
  // A short loop comes round again on the same screen: its bars are said once.
  const nextAgain = !!loop && next === line;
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
  const fullLadder: readonly number[] = wide ? WIDE_NOW_SIZES : TALLER_NOW_SIZES;
  const nextLabelH = Math.ceil(14 * 1.3 * textScale);
  // Larger text (lib/play/text-scale.ts): the words around the chords grow, so their rows do. The
  // chord names are already as large as the stage allows: they are drawn at the size chosen here.
  const wordsH = Math.ceil((textScale - 1) * (20 + COUNTDOWN_ROW_PX));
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
  // The big name's row has ONE height for the whole song on a phone: the largest size any of its chords
  // can take over the song's tallest bar lines. A wide name (F♯m, C♯m7) is set smaller in that row,
  // Next stays at its right, and the bars under it never move.
  const names = useMemo(() => Array.from(new Set(runs.filter((r) => r.kind === 'chord').map((r) => leadSheetSymbol(r)))), [runs]);
  // The least height each line can take, whichever of its chords is the current one, squeezed as far as it may be.
  const leastH = useMemo(
    () =>
      wide
        ? []
        : model.lines.map((l) =>
            Math.max(
              ...Array.from(new Set([-1, ...l.cells.flatMap((c) => model.cells[c].slots.map((x) => x.runIndex))]), (i) => {
                const box = layoutLine(model, runs, l, widthPx, i);
                return Math.ceil(box.h * minScale(box));
              }),
            ),
          ),
    [wide, model, runs, widthPx],
  );
  // The song's tallest two lines on screen together, and its tallest line. In a loop its last and first line meet too,
  // and that counts all through the loop.
  const tallest = Math.max(0, ...leastH);
  const tallestTwo = useMemo(() => Math.max(0, ...leastH.map((h, i) => (i + 1 < leastH.length ? h + leastH[i + 1] + LINE_GAP_PX : h))), [leastH]);
  const loopFrom = loop?.startSec ?? null;
  const loopTo = loop?.endSec ?? null;
  const twoH = useMemo(() => {
    if (loopFrom === null || loopTo === null || !leastH.length) return tallestTwo;
    const inLoop = model.lines.flatMap((l, i) => (l.cells.some((c) => model.cells[c].endSec > loopFrom + 0.01 && model.cells[c].startSec < loopTo - 0.01) ? [i] : []));
    return inLoop.length ? Math.max(tallestTwo, leastH[inLoop[0]] + leastH[inLoop[inLoop.length - 1]] + LINE_GAP_PX) : tallestTwo;
  }, [leastH, tallestTwo, loopFrom, loopTo, model]);
  const nextColPx = nextLabelH + Math.ceil(NEXT_PX * 1.1) + 6;
  /** The row's height with a name of this size in it: Next's column is taller than a small one. */
  const rowPx = (px: number) => Math.max(Math.ceil(px * 1.05), nextColPx);
  const songPx = useMemo(() => {
    if (wide || !(heightPx > 0)) return 0;
    const besideA = nameWidthPx('A', NEXT_PX, 1.12);
    const largest = (linesPx: number) =>
      Math.max(0, ...names.map((n) => nowFitCandidates(n, widthPx - 4, besideA, fullLadder).find((c) => c.lines.length === 1 && !c.nextBelow && stageChromePx(c.px, false) + Math.max(0, nextColPx - Math.ceil(c.px * 1.05)) + wordsH + linesPx <= heightPx)?.px ?? 0));
    const both = largest(twoH);
    // Not even 72 over two lines: 72 over the one being played.
    const px = both >= NOW_FLOOR_PX ? both : Math.min(NOW_FLOOR_PX, largest(tallest));
    return px >= NOW_FLOOR_PX ? px : 0;
  }, [wide, heightPx, widthPx, names, fullLadder, wordsH, tallest, twoH, nextColPx]);
  // The smallest phones with large text: 72 and one line of bars do not both fit, and 72 wins (#993 option C).
  // Then it is so for the whole song, so the bars never come and go between two chords.
  const noBars = textScale > 1 && shortPortrait && !wide && heightPx > 0 && !songPx && stageChromePx(NOW_FLOOR_PX, false) + wordsH <= heightPx;
  const ladder = songPx ? fullLadder.filter((px) => px <= songPx) : fullLadder;
  // THE LADDER (review of #333, rounds 1 and 2). Now >= 72px comes first,
  // then the NEXT bar line, then Next's own size:
  //   for Now >= 72, then (only if nothing fits) Now < 72:
  //     with the NEXT line, then with the current line only:
  //       Next 44px reserving its last-beat growth, then 44px not growing,
  //       then 44px with its chord type raised, then 32px the same two ways (not wide stages);
  //         lines at full height, then squeezed x0.8 (a line holding a
  //         wrapped name is never squeezed).
  // `need` counts the Next column where it is taller than Now (a small Now on
  // a short screen), so the estimate is the real height.
  const kC = minScale(curBox);
  const kN = minScale(nextBox);
  // On a phone a wide Next beside a wide Now keeps its size too: its chord type is set raised, as Now's is.
  const configs: readonly (readonly [number, number, boolean?])[] = wide
    ? [[WIDE_NEXT_PX, grownNextPx], [WIDE_NEXT_PX, WIDE_NEXT_PX]]
    : [[NEXT_PX, grownNextPx], [NEXT_PX, NEXT_PX], [NEXT_PX, NEXT_PX, true], [SHORT_NEXT_PX, SHORT_NEXT_PX], [SHORT_NEXT_PX, SHORT_NEXT_PX, true]];
  const sizedAll = (nowName: string, nextName: string) =>
    configs.map(([basePx, belowPx, nextRaised = false]) => {
      const w = nx ? Math.max(nameWidthPx(whenText, 14 * textScale, 0.975), (nextRaised ? raisedWidthPx : nameWidthPx)(nextName, basePx, 1.12)) : 0;
      const colH = nextLabelH + Math.ceil(basePx * 1.1) + 6;
      const need = (f: NowFit, lines: number) =>
        stageChromePx(f.lines.length * f.px, !nx) +
        wordsH +
        // Beside Next the row has the song's height, whatever this name's size.
        (nx && songPx && !f.nextBelow ? rowPx(songPx) - Math.ceil(f.lines.length * f.px * 1.05) : 0) +
        (!nx || (songPx && !f.nextBelow) ? 0 : f.nextBelow ? Math.ceil(belowPx * 1.1) + 6 + NEXT_BELOW_GAP_PX : Math.max(0, colH - Math.ceil(f.lines.length * f.px * 1.05))) +
        lines;
      return { basePx, belowPx, nextRaised, need, cands: nowFitCandidates(nowName, widthPx - 4, w, ladder) };
    });
  const sizedFor = (nowName: string, nextName: string) => {
    const all = sizedAll(nowName, nextName);
    if (wide || (!songPx && widthPx >= SMALL_STAGE_PX && textScale === 1)) return all;
    // On a phone Next stays beside Now, so the bars stay where they are. Only a name that cannot be
    // 72 there (C♯m7♭5 before B♭maj7), or 56 on the narrowest phones, sends Next under it, as before.
    const besideFrom = widthPx < SMALL_STAGE_PX ? SMALL_STAGE_FLOOR_PX : songPx ? NOW_FLOOR_PX : 0;
    const beside = all.map((z) => ({ ...z, cands: z.cands.filter((c) => !c.nextBelow && c.px >= besideFrom) })).filter((z) => z.cands.length > 0);
    // Next gives way to 32 only where Now could not be 72 beside it at 44.
    const atFull = beside.filter((z) => z.basePx === NEXT_PX);
    const kept = atFull.some((z) => z.cands.some((c) => c.px >= NOW_FLOOR_PX)) && textScale === 1 && songPx ? atFull : beside;
    return kept.length ? kept : all;
  };
  const sized = sizedFor(nowText, nextText);
  type Pick = { fit: NowFit; both: boolean; /** false: no bar lines (#993 option C). */ cur?: boolean; need: (f: NowFit, lines: number) => number; squeeze: [number, number] | null; basePx: number; belowPx: number; nextRaised: boolean };
  const pickLayout = (): Pick => {
    const first = sized[0];
    if (!(heightPx > 0)) {
      const plain = first.cands.find((c) => c.px <= (wide ? WIDE_NOW_SIZES[0] : NOW_PX)) ?? first.cands[first.cands.length - 1];
      return { fit: plain, both: !!nextBox, need: first.need, squeeze: null, basePx: first.basePx, belowPx: first.belowPx, nextRaised: first.nextRaised };
    }
    if (noBars) {
      const fits = sized.flatMap((z) => z.cands.filter((c) => z.need(c, 0) <= heightPx).map((c) => ({ z, c })));
      const top = fits.reduce<(typeof fits)[number] | null>((m, f) => (!m || f.c.px > m.c.px ? f : m), null);
      if (top) return { fit: top.c, both: false, cur: false, need: top.z.need, squeeze: null, basePx: top.z.basePx, belowPx: top.z.belowPx, nextRaised: top.z.nextRaised };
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
      if (r || !big || !raisedOk || !shortPortrait || songPx) return r;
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
        if (f) return { fit: f, both: false, cur: false, need: z.need, squeeze: null, basePx: z.basePx, belowPx: z.belowPx, nextRaised: z.nextRaised };
      }
      return null;
    };
    const searchLines = (zs: typeof sized, big: boolean, raisedOk: boolean, cb: LineBox | null = curBox): Pick | null => {
      const kc = cb === curBox ? kC : minScale(cb);
      for (const both of [true, false]) {
        if (both && !nextBox) continue;
        // Under 72 beside Next: the Next size that leaves the big name the most room.
        const order = big || wide ? zs : [...zs].sort((p, q) => (q.cands.find((c) => !!c.raised === raisedOk)?.px ?? 0) - (p.cands.find((c) => !!c.raised === raisedOk)?.px ?? 0));
        for (const z of order)
          for (const sq of [false, true]) {
            if (sq && (both ? kc >= 1 && kN >= 1 : kc >= 1)) continue;
            const h = heights(both, sq, cb);
            const fitIn = (y: typeof z) => y.cands.find((c) => (raisedOk ? c.raised : !c.raised) && (big ? c.px >= NOW_FLOOR_PX : c.px < NOW_FLOOR_PX) && y.need(c, h) <= heightPx);
            const f = fitIn(z);
            if (!f) continue;
            // Room kept for Next's last-beat growth never makes Now smaller: without it, at the
            // same Next and the same lines, Now may be a step larger.
            const still = zs.find((y) => y.basePx === z.basePx && y.belowPx < z.belowPx && y.nextRaised === z.nextRaised);
            const g = still && fitIn(still);
            const [y, fit] = still && g && g.px > f.px ? [still, g] : [z, f];
            return { fit, both, need: y.need, squeeze: sq ? [kC, both ? kN : 1] : null, basePx: y.basePx, belowPx: y.belowPx, nextRaised: y.nextRaised };
          }
      }
      return null;
    };
    // #993 option C, decided per BAR LINE (not per chord), so the bar line never comes
    // and goes between the chords of one line: when any chord of the current line could
    // not get Now >= 72 with a bar line (plain or raised), the whole line is shown
    // without bar lines. It can only change where the line changes anyway.
    const lineRuns = curBox ? Array.from(new Set(curBox.cells.flatMap((c) => c.slots.map((x) => x.runIndex)))).filter((i) => runs[i] !== undefined) : [];
    const lineNoLines = shortPortrait && !songPx && lineRuns.some((i) => {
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
      // Two wide names on a small phone: no plain layout beside Next. A raised one with a bar line stays; without
      // it Next goes under the name and the bar lines give way, before the name does.
      const beside = sized.some((z) => z.cands.some((c) => !c.raised));
      const all = beside ? sized : sizedAll(nowText, nextText);
      const kept = beside ? null : search(false, true) ?? noLines(all);
      if (kept) return kept;
      for (const z of all)
        for (const c of z.cands) {
          if (c.raised) continue;
          const n = z.need(c, h);
          if (n < bestNeed || (n === bestNeed && best && c.px > best.fit.px)) {
            bestNeed = n;
            best = { fit: c, both: false, need: z.need, squeeze: kC < 1 ? [kC, 1] : null, basePx: z.basePx, belowPx: z.belowPx, nextRaised: z.nextRaised };
          }
        }
      return best;
    };
    return chooseNowLayout(search, fallback)!;
  };
  const picked = pickLayout();
  const nextPx = picked.basePx;
  const belowPx = picked.belowPx;
  const fit = picked.fit;
  const showNext = picked.both;
  const need = picked.need;
  const showCur = picked.cur !== false;
  const linesH = !showCur ? 0 : showNext ? bothH : curH;
  const nowPx = fit.lines.length * fit.px;
  // The same on a computer, for the bar lines on screen.
  const roomPx = useMemo(() => {
    if (!(heightPx > 0) || !showCur) return 0;
    if (!wide) return songPx;
    const w = nameWidthPx('A', NEXT_PX, 1.12);
    const best = Math.max(0, ...names.map((n) => nowFitCandidates(n, widthPx - 4, w, ladder).find((c) => c.lines.length === 1 && !c.nextBelow && stageChromePx(c.px, false) + wordsH + linesH <= heightPx)?.px ?? 0));
    return best;
  }, [names, heightPx, widthPx, ladder, wordsH, linesH, showCur, wide, songPx]);
  const besideRowPx = Math.max(Math.ceil(nowPx * 1.05), nextLabelH + Math.ceil(nextPx * 1.1) + 6);
  /** Empty height over a name smaller than the song's largest. On a phone `need` counts it already. */
  const nowPad = !nx || fit.nextBelow || !showCur || !roomPx
    ? 0
    : wide
      ? fit.px >= NOW_FLOOR_PX ? Math.max(0, Math.ceil(roomPx * 1.05) - Math.ceil(nowPx * 1.05)) : 0
      : Math.max(0, rowPx(songPx) - besideRowPx);
  // How far Next may grow WITHOUT moving anything or touching Now: its column
  // keeps one fixed height on every beat (the bars below never jump); beside
  // Now it gets the width Now left and stays inside Now's own height; below
  // Now, `need` already holds its room and the full width is its.
  const nowW = nowFitWidthPx(fit);
  const roomW = fit.nextBelow ? widthPx - 4 : widthPx - 4 - nowW - NOW_NEXT_GAP_PX;
  const roomH = fit.nextBelow ? belowPx : Math.floor((fit.lines.length * fit.px * 1.05 - nextLabelH - 6) / 1.1);
  let nextGrowPx = nextPx;
  for (let px = grownNextPx; px > nextPx; px -= 2) {
    if (px <= roomH && (picked.nextRaised ? raisedWidthPx : nameWidthPx)(nextText, px, 1.12) <= roomW) {
      nextGrowPx = px;
      break;
    }
  }
  const nextSplit = picked.nextRaised ? splitRaised(nextText) : null;
  const nextNowPx = cd.lastBeat ? nextGrowPx : nextPx;
  const sq = picked.squeeze;
  // Spare height goes to the bars, once Now has its 72px (it is Now's first): more lines of them
  // where they stay tall, then taller ones. Nothing is left as an empty band over them.
  const grows = !sq && (fit.px >= NOW_FLOOR_PX || (songPx > 0 && showNext)) && heightPx > 0;
  const linesRoom = heightPx - need(fit, 0) - (wide ? nowPad : 0);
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
      <div style={{ display: 'flex', flexWrap: fit.nextBelow ? 'wrap' : 'nowrap', paddingTop: wide ? nowPad : 0, minHeight: !wide && nx && !fit.nextBelow && showCur ? besideRowPx + nowPad : undefined, alignItems: 'flex-end', justifyContent: 'space-between', columnGap: NOW_NEXT_GAP_PX, rowGap: NEXT_BELOW_GAP_PX }}>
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
              {nextSplit ? (
                <>
                  {nextSplit[0]}
                  <span style={raisedStyle}>{nextSplit[1]}</span>
                </>
              ) : (
                nextText
              )}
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
          <PhoneLineView model={model} runs={runs} box={nextBox} lineIndex={next} role="next" currentCell={-1} activeIdx={-1} positionSec={null} onOpen={onOpen} onShape={onShape} scale={sq ? sq[1] : lineScale} textScale={textScale} again={nextAgain} />
        ) : null}
        {later.map((l, i) => (
          <PhoneLineView key={i} model={model} runs={runs} box={l.box} lineIndex={l.line} role="later" currentCell={-1} activeIdx={-1} positionSec={null} onOpen={onOpen} onShape={onShape} scale={lineScale} textScale={textScale} again={!!loop && [line, next, ...later.slice(0, i).map((x) => x.line)].includes(l.line)} />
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
export const TALLER_NOW_SIZES = [TALLER_NOW_PX, 112, 104, TALL_NOW_PX, 88, 80, ...NOW_SIZES] as const;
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
