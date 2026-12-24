'use client';

/**
 * The play-along SCREEN (design v1.4, P1.1–P1.4 and P2.1; Jon-approved mockups
 * Main.dc.html, NoChords.dc.html, Main360/Main664.dc.html, DesktopPlayer.dc.html).
 *
 * One fixed, non-scrolling screen of exactly 100svh, top to bottom:
 *   compact header (back · song title h1 · "<BPM> BPM · <key> · <artist>" · ⋯)
 *   → CHORD STAGE (the remainder; the one notice bar sits at its top)
 *   → section strip → seek line → transport (⟲ · Play · Loop · Mix).
 * Desktop (≥ 1024 wide): two columns, the mixer always visible on the right.
 *
 * PlayerView (Player.tsx) decides everything that depends on the engine
 * (playability, the chord position, the notice); this component owns only the
 * screen's UI state: the section RUN (P2.1), which sheet is open, the
 * remembered part (DB-13), the chord names for the Mix sheet header.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChordOverlay, type NowNext } from '@/components/ChordOverlay';
import { type ChordMode, DEFAULT_CHORD_MODE, readChordMode, writeChordMode } from '@/lib/play/chord-mode';
import {
  CANCEL_SWALLOW_MS,
  COUNT_IN_NEEDS_BPM,
  type ClickSink,
  type CountIn,
  cancelOnOtherInput,
  isNewPress,
  countInBpm,
  createClickSink,
  createCountIn,
  countRateFor,
  readCountIn,
  writeCountIn,
} from '@/lib/play/count-in';
import { type CapoAdvice, capoSuits, moveShapeChord } from '@/lib/play/easiest-capo';
import { readTranspose, transposeBadge, writeTranspose } from '@/lib/play/transpose';
import { loadingNoticeText, loadingProgress, type StemProgress } from '@/lib/play/loading-notice';
import { TransposeMenuItem } from './TransposeMenuItem';
import { LIGHT_AUDIO_NOTE } from '@/lib/play/device-support';
import { songFacts } from '@/lib/play/notation';
import { readMixTouched, writeMixTouched } from '@/lib/play/part-pills';
import { type Part, type PresetId, type PresetOp, presetBlocked, presetOps, resetOps, partLabel, readPart, writePart, mixStateLabel } from '@/lib/play/presets';
import {
  NO_RUN,
  RUN_HINT,
  type RunState,
  STRIP_HINT,
  STRIP_HINT_MOUSE,
  holdChip,
  loopHere,
  nameRegions,
  placeInSong,
  reliableSectionName,
  restartTarget,
  runFromRegion,
  runReadout,
  runRegion,
  sameRegion,
  sanitizeRegions,
  sectionAt,
  tapChip,
} from '@/lib/play/sections';
import type { LoopRegion, TransportStatus } from '@/lib/play/types';
import type { Notice, PlayerViewProps } from './Player';
import Mixer from './Mixer';
import { MixSheet } from './MixSheet';
import { PartPills } from './PartPills';
import { Presets } from './Presets';
import { SectionLoop } from './SectionLoop';
import { StartCard, showStartCard, withoutLabel } from './StartCard';
import { ChordShapeSheet } from './ChordShapeSheet';
import { SHAPE_TAP_ATTR, type ShapeChord } from '@/lib/play/chord-shapes';
import { RenameParts } from './RenameParts';
import { NamePart } from './NamePart';
import { NameUndo } from './NameUndo';
import { PART_CHOICES, applyPartNames, canRenameParts, collectPartNames, partNameEdit, savedSlots, type PartNameEdit, type PartNameMap } from '@/lib/play/part-names';
import { openPartNames, parseAccountNames, type PartNameStore } from '@/lib/play/part-name-sync';
import { Sheet } from './Sheet';
import { useBackToClose } from '@/lib/ui/back-to-close';
import { Transport } from './Transport';
import styles from './Player.module.css';
import { SetListMenuItem, SetListPicker } from '@/components/setlists/AddToSetList';
import { PLAYBACK_RATES } from '@/lib/play/engine';
import { speedLabel } from '@/lib/play/stretch';
import { LOOP_TRAINER_NAME, LOOP_TRAINER_NEEDS_LOOP, LOOP_TRAINER_NOTE } from '@/lib/play/loop-trainer';
import { useLoopTrainer } from './useLoopTrainer';
import { SetListNext } from '@/components/setlists/SetListNext';
import { FEEDBACK_URL } from '@/components/landing/legal';
import setStyles from '@/components/setlists/SetLists.module.css';
import { isSetId, setHref } from '@/lib/set-lists';
import { keepClicks, leavingForNext, takeClicks, takeStart } from '@/lib/play/auto-next';
import { practiceEvents } from '@/lib/practice-events';
import { useTextScale } from '@/lib/play/text-scale';

export const DEFAULT_BACK = Object.freeze({ href: '/history', label: 'Back to song library' });

/** The signed-out sign-up card (29C; 29G funnel check 2026-12-18, item 1): it shows once the
 *  visitor has played this long and then pauses, or when the song ends. */
export const SIGN_UP_AFTER_SEC = 15;
export const SIGN_UP_TITLE = 'Play along with your own songs';
export const SIGN_UP_TEXT = 'Paste a link to a song and play along with its parts, like this one.';
export const SIGN_UP_ACTION = 'Start free';
/** Closing the card keeps it closed for the rest of this browser session. */
export const SIGN_UP_DISMISSED_KEY = 'sl.play.signUpCardClosed.v1';
/** Whether the card shows: signed out (an href), not closed, and the visitor has played a
 *  while and paused, or reached the end. A pause is the engine's 'ready' (PlayEngine.pause()
 *  sets 'ready'; TransportStatus has no 'paused'), and 'ready' before any play has played 0 s.
 *  Exported for the unit test. */
export function showSignUpCard(o: { href: string | null; dismissed: boolean; playedSec: number; status: TransportStatus }): boolean {
  if (!o.href || o.dismissed) return false;
  if (o.status === 'ended') return true;
  return o.status === 'ready' && o.playedSec >= SIGN_UP_AFTER_SEC;
}
/** Song info (P1.5): the one honest caveat about the detected facts. */
export const DETECTED_NOTE = 'Tempo and key are detected automatically and can be off.';
export const NO_CHORDS_LINE = 'No chords for this song.';
/** The one-time "Tap to jump · hold to loop" hint (D4) is remembered here once the strip is used. */
export const STRIP_HINT_SEEN_KEY = 'sl.play.sectionHintSeen.v1';
/** The "Tap a chord" hint is gone once a chord has been tapped on this device. */
export const SHAPE_HINT_SEEN_KEY = 'sl.play.shapeHintSeen.v1';
/** The chord area is never squeezed below this by the shape sheet (its CSS floor, .chords). */
const CHORDS_MIN_H = 200;
const CHORDS_MIN_W = 280;
/** P1.4 rule 4 (desktop): two columns, the mixer always visible. Rule 1 (short) wins first. */
export const DESKTOP_QUERY = '(min-width: 1024px) and (min-height: 500px)';
/** The two-column landscape phone (Player.module.css, P1.4 rule 1). */
const SHORT_LANDSCAPE_QUERY = '(max-height: 499px) and (min-width: 560px)';
/** How long the one-line set-list result ("Added to JAMS.") stays up. */
export const SET_TOAST_MS = 3000;
/** Shown when the browser refuses to keep the part names (private mode, full storage). */
export const PART_NAMES_NOT_SAVED = 'Names not saved: this browser blocked storage.';
/** Shown when a name could not reach the account; it is sent when the song is next opened. */
export const PART_NAMES_SAVED_LATER = 'Saved on this device. We will save it to your account later.';
export const PART_NAMES_FULL = 'This song has as many saved names as it can hold. This one stays on this device.';
/** Shown when a name just given lost to one saved later from another device or tab. */
export const PART_NAME_KEPT = 'This part was renamed somewhere else. We kept that name.';

/** The ⋯ button's accessible name lists what its menu holds (QA S8), in menu
 *  order. Design D6 (audit #2): seven entries at most. The chord entries (all
 *  chords, capo) only when the song has chords (#496), speed only when the
 *  engine offers it. Send feedback (#487, QA S4) is always last. The chord
 *  view (Simple / Detailed) is in the All chords sheet and Rename parts is in
 *  Song info, so neither is named here. */
export function moreMenuLabel(o: { hasChords: boolean; speed: boolean }): string {
  const items = [
    o.hasChords ? 'all chords' : null,
    o.speed ? 'speed' : null,
    o.hasChords ? 'capo' : null,
    'count-in',
    'add to set list',
    'song info',
    'send feedback',
  ].filter(Boolean);
  return `More: ${items.join(', ')}`;
}

/** The `?set=` this page was opened with (a list id or `demo`), or null. Client only. */
export function readSetParam(search: string | null | undefined): string | null {
  if (!search) return null;
  try {
    const v = new URLSearchParams(search).get('set');
    return isSetId(v) ? v : null;
  } catch {
    return null;
  }
}

interface ScreenProps extends PlayerViewProps {
  readonly playable: boolean;
  readonly chordPosition: number | null;
  readonly banner: Notice | null;
}

/**
 * React 19 takes `inert` as a boolean and renders `inert=""` for true. (React 18
 * needed the string '', which React 19 now reads as false and drops.)
 */
const INERT = { inert: true } as const;

/** After the person scrolls the chord area themselves, auto-follow waits this long (F-8). */
export const AUTO_SCROLL_PAUSE_MS = 4000;

/**
 * Scroll `area` (only it: never an ancestor, never the page) so `el` is fully
 * inside its visible box. A no-op when it already is, or when `area` does not
 * scroll. Exported for the unit test.
 */
export function scrollIntoArea(area: HTMLElement, el: Element): void {
  if (!(area.scrollHeight > area.clientHeight)) return;
  const a = area.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.top < a.top) area.scrollTop += r.top - a.top;
  else if (r.bottom > a.bottom) area.scrollTop += Math.min(r.bottom - a.bottom, r.top - a.top);
}

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(false);
  useEffect(() => {
    const mq = globalThis.matchMedia?.(query);
    if (!mq) return;
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [query]);
  return match;
}

function readFlag(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) === '1';
  } catch {
    return false;
  }
}
function writeFlag(key: string): void {
  try {
    globalThis.localStorage?.setItem(key, '1');
  } catch {
    /* private mode: the hint simply comes back next time */
  }
}

/** #951: the missing-stem notice (testId 'player-degraded', Player.tsx degradedMessage)
 *  split at its first ". " into [first sentence, the rest]; null for every other notice
 *  (the unsupported-browser notice's second sentence is the instruction, so it never
 *  hides), for an error, and for a one-sentence text. Exported for tests. */
export function noticeParts(notice: Pick<Notice, 'tone' | 'text' | 'testId'>): readonly [string, string] | null {
  if (notice.tone !== 'notice' || notice.testId !== 'player-degraded') return null;
  const i = notice.text.indexOf('. ');
  if (i <= 0) return null;
  const rest = notice.text.slice(i + 2);
  return rest ? [notice.text.slice(0, i + 1), rest] : null;
}

export function PlayerScreen(props: ScreenProps) {
  const {
    jobId,
    phase,
    snapshot,
    sections: rawSections,
    partFixes = null,
    beatGrid = null,
    lightAudio = false,
    onPlay,
    lockScreenRef,
    onPause,
    onPrime,
    onUnprime,
    getEngineLatencySec,
    onSeek: seekEngine,
    onGain: setGain,
    onMute: setMute,
    onSolo: setSolo,
    onLoop,
    onRetry,
    onSpeed,
    onTrainerSpeed,
    title,
    bpm,
    musicalKey,
    artist,
    back = DEFAULT_BACK,
    songInfo = [],
    // `loopsHref` is no longer rendered (Phase A): the play-along player does
    // not link to the loops product, which stays reachable from Account/nav.
    onBack,
    signUpHref = null,
    playable,
    chordPosition,
    banner,
  } = props;

  // ── loop trainer (29C): 75% -> 90% -> 100% on the looped part ─────────────
  // A user seek resets this step's passes (the jump back is not a loop wrap).
  const trainer = useLoopTrainer(snapshot, onSpeed, onTrainerSpeed);
  const trainerSeek = trainer.seek;
  const onSeek = useCallback(
    (positionSec: number) => {
      trainerSeek();
      seekEngine(positionSec);
    },
    [trainerSeek, seekEngine],
  );

  // ── sections and the run (P2.1) ────────────────────────────────────────────
  const sections = useMemo(() => sanitizeRegions(rawSections, snapshot.durationSec || undefined), [rawSections, snapshot.durationSec]);
  // D2: neutral names ("Part 3"; the detected name where reliable, D16) + the start time + a cycling colour per section.
  const named = useMemo(() => nameRegions(sections), [sections]);
  const defaultNames = useMemo(() => named.map((n) => n.name), [named]);
  // Saved part names: the owner's account, or this device only (lib/play/part-name-sync).
  const [customNames, setCustomNames] = useState<PartNameMap>({});
  const [namesOnAccount, setNamesOnAccount] = useState(false);
  const nameStore = useRef<PartNameStore | null>(null);
  useEffect(() => {
    const store = openPartNames({
      jobId,
      account: parseAccountNames(partFixes),
      onKept: () => {
        if (nameStore.current !== store) return;
        setCustomNames(store.names());
        endUndo();
        setSetToast(PART_NAME_KEPT);
      },
    });
    nameStore.current = store;
    setCustomNames(store.names());
    setNamesOnAccount(store.onAccount);
    void store.flush();
    // Names given offline go as soon as the connection is back.
    const online = () => void store.flush();
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [jobId, partFixes]);
  const names = useMemo(() => applyPartNames(sections, customNames), [sections, customNames]);
  /** The sections with the names on screen, for the chord stage's "where am I". */
  const namedSections = useMemo(() => sections.map((r, i) => ({ ...r, name: names[i] })), [sections, names]);
  const slots = useMemo(() => savedSlots(sections, customNames), [sections, customNames]);
  /** Each part's saved name, or null. */
  const savedNames = slots.map((k) => (k === null ? null : customNames[k]));
  const times = useMemo(() => named.map((n) => n.time), [named]);
  const tones = useMemo(() => named.map((n) => n.tone), [named]);
  // The run starts from whatever the engine is looping (a gate or a remount may
  // hand in a loop). After that the screen REMEMBERS the run, but whether it is
  // LOOPING is always the engine's answer (review S3): the UI says "Looping"
  // only while `snapshot.loop` is that run's span. An engine that refuses the
  // loop (too short, clamped) or a new engine after "Try again" therefore never
  // leaves the strip claiming a loop the audio is not doing.
  const [run, setRun] = useState<RunState>(() => {
    const r = runFromRegion(sections, snapshot.loop);
    return r ? { run: r, on: true } : NO_RUN;
  });
  const wanted = run.on ? runRegion(sections, run.run) : null;
  const engineLoops = !!wanted && sameRegion(snapshot.loop, wanted);
  const shown: RunState = { run: run.run, on: engineLoops };
  const [hintSeen, setHintSeen] = useState(false);
  const [hint, setHint] = useState(false);
  // D4: "Tap to jump · hold to loop" until the strip is first used (then remembered).
  // true until the stored flag is read, so a returning visitor never sees it flash.
  const [stripHintSeen, setStripHintSeen] = useState(true);
  useEffect(() => setStripHintSeen(readFlag(STRIP_HINT_SEEN_KEY)), []);
  const stripUsed = () => {
    if (stripHintSeen) return;
    setStripHintSeen(true);
    writeFlag(STRIP_HINT_SEEN_KEY);
  };
  const applyRun = useCallback(
    (next: RunState) => {
      setRun(next);
      onLoop(next.on ? runRegion(sections, next.run) : null);
    },
    [onLoop, sections],
  );
  // A NEW engine (Retry rebuilds it) starts with no loop: hand it the run the
  // user had on, once, when it becomes ready. If it refuses, `shown` says off.
  const phaseKind = phase.kind;
  const runRef = useRef(run);
  runRef.current = run;
  const loopRef = useRef(snapshot.loop);
  loopRef.current = snapshot.loop;
  useEffect(() => {
    if (phaseKind !== 'ready') return;
    const r = runRef.current;
    const region = r.on ? runRegion(sections, r.run) : null;
    if (region && !sameRegion(loopRef.current, region)) onLoop(region);
    // Only on entering `ready` (a load or a retry), not on every loop change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKind]);

  // #754: pressing "Try again" unmounts the focused button (the notice drops its
  // retry while loading), so focus would fall to <body>. After a press ONLY, keep
  // it somewhere sensible: the notice text while loading, the new Try again button
  // (or the text) if the retry fails, the Play button if it works. Never steal it:
  // move only while focus is on <body> or on the notice text we put it on.
  const retryPending = useRef(false);
  const noticeTextRef = useRef<HTMLParagraphElement | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusedNotice = useRef<HTMLElement | null>(null);
  // #814: Transport hands back ITS Play button, so a second player (or any other
  // `transport-play` on the page) can never be the one that gets focus.
  const playButtonRef = useRef<HTMLButtonElement | null>(null);
  // #814: a retry belongs to the song it was pressed on. A new song (set-list
  // next) ends it like a settle: its load must not move focus.
  useEffect(() => {
    retryPending.current = false;
    focusedNotice.current = null;
  }, [jobId]);
  const pressRetry = () => {
    retryPending.current = true;
    onRetry?.();
  };
  useEffect(() => {
    if (!retryPending.current) return;
    const active = document.activeElement;
    // An open modal sheet (chart/info) traps Tab but does not make the player
    // inert: if focus fell to <body> inside it, do not pull focus behind it.
    const modalOpen = document.querySelector('[aria-modal="true"]') !== null;
    const free =
      !modalOpen &&
      (!active || active === document.body || (focusedNotice.current !== null && active === focusedNotice.current));
    const text = noticeTextRef.current;
    const toText = () => {
      if (!free || !text) return;
      text.setAttribute('tabindex', '-1'); // focusable by script, not in the Tab order
      text.focus({ preventScroll: true });
      focusedNotice.current = text;
    };
    if (phaseKind === 'loading') {
      toText();
      return;
    }
    if (phaseKind === 'ready') {
      const play = playButtonRef.current;
      if (free && play) play.focus({ preventScroll: true });
    } else if (phaseKind === 'load-error' || phaseKind === 'no-stems' || phaseKind === 'unsupported') {
      const btn = retryBtnRef.current;
      if (free && btn) btn.focus({ preventScroll: true });
      else toText();
    } else {
      return; // any other phase (idle): the retry has not settled yet
    }
    retryPending.current = false;
    focusedNotice.current = null;
  }, [phaseKind]);
  const playingNow = snapshot.status === 'playing';
  const [measuredScale, textProbe] = useTextScale();
  // A phone on its side has no room for the large-text layout: it keeps the normal one.
  const textScale = useMedia(SHORT_LANDSCAPE_QUERY) ? 1 : measuredScale;
  // ── the signed-out sign-up card (29C) ──────────────────────────────────────
  // Seconds actually played (small forward steps while playing; a seek is not playing).
  const playedRef = useRef<{ last: number | null; sec: number }>({ last: null, sec: 0 });
  const [playedSec, setPlayedSec] = useState(0);
  useEffect(() => {
    const r = playedRef.current;
    const pos = snapshot.positionSec;
    if (snapshot.status === 'playing' && r.last !== null && pos > r.last && pos - r.last <= 2) {
      r.sec += pos - r.last;
      if (r.sec >= SIGN_UP_AFTER_SEC) setPlayedSec(r.sec);
    }
    r.last = snapshot.status === 'playing' ? pos : null;
  }, [snapshot.status, snapshot.positionSec]);
  const [signUpClosed, setSignUpClosed] = useState(false);
  useEffect(() => {
    try {
      setSignUpClosed(globalThis.sessionStorage?.getItem(SIGN_UP_DISMISSED_KEY) === '1');
    } catch {
      /* blocked storage: the card can show again */
    }
  }, []);
  const closeSignUp = useCallback(() => {
    setSignUpClosed(true);
    try {
      globalThis.sessionStorage?.setItem(SIGN_UP_DISMISSED_KEY, '1');
    } catch {
      /* private mode: closed for this page only */
    }
  }, []);
  // The next song of the set is about to start: the card would only flash.
  const [nextComing, setNextComing] = useState(false);
  const signUpShown = !nextComing && showSignUpCard({ href: signUpHref, dismissed: signUpClosed, playedSec, status: snapshot.status });

  // ── count-in (Phase C C2; story 4.8) ───────────────────────────────────────
  // Optional, off by default, remembered per browser. One bar of clicks (4 beats
  // at the song's BPM) before playback starts from a chip tap, a long-press loop
  // start, ⟲ (while playing) or Play from pause. Never on a loop wrap: the wrap
  // is the engine's native loop and does not come through here. Any other tap or
  // key during the count cancels it.
  const bpmNum = countInBpm(bpm);
  const [countInOn, setCountInOn] = useState(false);
  useEffect(() => setCountInOn(readCountIn()), []);
  const countInReady = countInOn && bpmNum !== null;
  const [countBeat, setCountBeat] = useState<number | null>(null);
  const countRef = useRef<CountIn | null>(null);
  // ONE click AudioContext per player: the sink owns it, opens it on the first
  // click (inside the tap) and closes it here on unmount.
  const sinkRef = useRef<ClickSink | null>(null);
  useEffect(() => {
    const sink = takeClicks(jobId) ?? createClickSink();
    sinkRef.current = sink;
    return () => {
      sinkRef.current = null;
      if (leavingForNext(jobId)) keepClicks(sink);
      else sink.close?.();
    };
    // One sink per player: a new song on the same page keeps it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const unprimeRef = useRef(onUnprime);
  unprimeRef.current = onUnprime;
  const engineLatRef = useRef(getEngineLatencySec);
  engineLatRef.current = getEngineLatencySec;
  // #387 F5: the count follows the slow-down rate (60 / (BPM x rate) per beat).
  // The rate actually PLAYING (a pending change has not taken effect yet).
  // #448: with sl.play.countPendingRate.v1 on, a pending first slow-down counts at its rate.
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;
  useEffect(() => {
    const c = createCountIn({
      bpm: bpmNum,
      onBeat: setCountBeat,
      clicks: sinkRef.current ?? undefined,
      timing: () => ({ clickLatencySec: sinkRef.current?.latencySec?.() ?? 0, engineLatencySec: engineLatRef.current?.() ?? 0 }),
      rate: () => countRateFor(snapRef.current),
      onCancel: () => unprimeRef.current?.(),
    });
    countRef.current = c;
    return () => {
      c.cancel();
      countRef.current = null;
    };
  }, [bpmNum]);
  const toggleCountIn = () => {
    if (bpmNum === null) return;
    const next = !countInOn;
    setCountInOn(next);
    writeCountIn(next);
    if (!next) countRef.current?.cancel();
  };
  /**
   * Run `go` (seek + play) after the count-in, or at once when it is off or the
   * song has no tempo. While counting, the engine is paused: `before` is the
   * seek, done now so the playhead already shows where the music will start.
   * `force`: the start card's one bar, counted even when the toggle is off.
   */
  const counted = (before: (() => void) | null, go: () => void, force = false): void => {
    const c = countRef.current;
    if (!(countInReady || (force && bpmNum !== null)) || !c) {
      before?.();
      go();
      return;
    }
    if (playingNow) onPause();
    // Synchronous, inside the tap: the click context (opened and resumed by the
    // first scheduled click) and the player's priming (audio session, element,
    // engine context). Only the transport start waits for the count. start()
    // first: it cancels a count already running, and that cancel must not undo
    // the priming below.
    c.start(go);
    onPrime?.();
    before?.();
  };
  // While the numbers are up, any other tap or key press cancels the count.
  const counting = countBeat !== null;
  useEffect(() => {
    const c = countRef.current;
    if (!counting || !c) return undefined;
    return cancelOnOtherInput(c);
  }, [counting]);
  // Whether the tap or key now going on began while a count ran, so it is the one that cut it. Added
  // at mount, before the count's own listener above, so it reads the count before that one cancels it.
  // Forgotten once the click of that press has had its time: a later click may come without a press.
  const cutCount = useRef(false);
  useEffect(() => {
    const doc = globalThis.document;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = (e: Event) => {
      if (!isNewPress(e)) return;
      clearTimeout(timer);
      cutCount.current = countRef.current?.active ?? false;
    };
    const off = () => {
      clearTimeout(timer);
      timer = setTimeout(() => (cutCount.current = false), CANCEL_SWALLOW_MS);
    };
    const press = ['pointerdown', 'keydown'];
    const release = ['pointerup', 'pointercancel', 'keyup'];
    for (const t of press) doc.addEventListener(t, on, true);
    for (const t of release) doc.addEventListener(t, off, true);
    return () => {
      clearTimeout(timer);
      for (const t of press) doc.removeEventListener(t, on, true);
      for (const t of release) doc.removeEventListener(t, off, true);
    };
  }, []);
  // Play from pause (button, Space, Replay, the Mix sheet's Play): count in first.
  const onPlayCounted = () => {
    const c = countRef.current;
    // Not gated on the toggle: the start card counts with it off, and that count cancels the same way.
    if (c) {
      if (c.swallowPlay()) return; // the click of the tap that just cancelled the count
      if (c.active) {
        c.cancel(true);
        return;
      }
    }
    firstStart();
    counted(null, onPlay);
  };
  // Every control that starts a paused song calls this first (Play, Space, the Mix sheet's Play, a tap
  // or a hold on a part): the first start mutes the remembered part, like the card's "Play without guitar".
  // "Tap to resume sound" is not that start: it only brings the sound back, and the next start mutes.
  const firstStart = () => {
    if (!snapshot.audioBlocked) setResumed(false);
    else if (!started) setResumed(true);
    if (firstPlayPart) applyOps(presetOps('mine', firstPlayPart, snapshot.stems));
  };

  // A tap or hold on a part: the same, but not when it cuts the count after "Tap to resume sound".
  // The screen promised no mute then, so it only moves that start; the next one says so and mutes.
  const firstStartOnPart = () => {
    if (!playingNow && !counting && !cutCount.current) firstStart();
  };
  // Play on the lock screen or headphones: the green Play's rule, without its count (as before). During
  // a count it does nothing (the count starts the song, on the beat), and Pause cancels the count.
  if (lockScreenRef) {
    lockScreenRef.current = {
      beforePlay: () => {
        if (countRef.current?.active) return false;
        if (playable && !playingNow && !counting) firstStart();
        return true;
      },
      // Not `cancel(true)`: no click follows this press, so the next Play must not be swallowed.
      beforePause: () => countRef.current?.cancel(),
      // A lock-screen or headphone seek resets the loop trainer's pass count, like an on-screen one.
      beforeSeek: trainerSeek,
    };
  }

  // D4: a TAP jumps to the section and plays (a loop that was on goes off);
  // a tap on a chip of the running loop stops the loop.
  const onTap = (i: number) => {
    stripUsed();
    setHint(false);
    const { state, jump } = tapChip(shown, i);
    if (state.run !== shown.run || state.on !== shown.on) applyRun(state);
    const target = sections[i];
    if (jump && target) {
      firstStartOnPart();
      if (countInReady) {
        counted(() => onSeek(target.startSec), onPlay);
      } else {
        onSeek(target.startSec);
        if (!playingNow) onPlay();
      }
    }
  };
  // D4: a HOLD loops; held while looping, it extends or shrinks the run (P2).
  const onLongPress = (i: number) => {
    stripUsed();
    const { state, extended } = holdChip(shown, i);
    const region = state.on ? runRegion(sections, state.run) : null;
    // A loop START only: a hold that extends or shrinks a loop that is already
    // playing keeps the music going, exactly as before. The count pauses a playing
    // song BEFORE the loop is installed (no blip of the new loop).
    const countLoop = countInReady && !!region && !(playingNow && shown.on);
    if (countLoop && playingNow) onPause();
    if (state.run !== shown.run || state.on !== shown.on) applyRun(state);
    if (extended && !hintSeen) {
      setHint(true);
      setHintSeen(true);
    } else {
      setHint(false);
    }
    firstStartOnPart();
    if (countLoop && region) counted(() => onSeek(region.startSec), onPlay);
    else if (!playingNow) onPlay();
  };
  // A tap on a bar of "All chords" goes there, playing or paused, and the sheet stays to read on from.
  // A loop that does not hold that bar goes off, or it would pull the song straight back. The bar's middle
  // decides: a section's first bar line can fall up to two beats before the section, and so before its loop.
  const jumpRef = useRef<(sec: number, midSec: number) => void>(() => {});
  jumpRef.current = (sec, midSec) => {
    const loop = snapshot.loop;
    // The song can end inside its last bar: then the middle of what is left of it. A bar line can also fall up to
    // two beats after a section, so a middle right on a loop's edge belongs to the section before.
    const mid = snapshot.durationSec > 0 ? Math.min(midSec, (sec + snapshot.durationSec) / 2) : midSec;
    const inLoop = loop !== null && mid > loop.startSec + 0.001 && mid <= loop.endSec + 0.001;
    if (loop && !inLoop) applyRun({ ...shown, on: false });
    onSeek(loop && inLoop ? Math.max(sec, loop.startSec) : sec);
  };
  const onSheetJump = useCallback((sec: number, midSec: number) => jumpRef.current(sec, midSec), []);
  // The Loop button: loop the section under the playhead (or resume the run).
  const currentSection = sectionAt(sections, snapshot.positionSec);
  const onToggleLoop = () => {
    setHint(false);
    applyRun(loopHere(shown, currentSection));
  };
  const runOn = shown.on && !!shown.run;
  const band = runOn ? snapshot.loop : null;
  // ⟲ back to the start of this section (the loop's start while looping; the song's start
  // once it has ended, QA-09); play state is kept.
  const onRestart = () => {
    const to = restartTarget(sections, runOn ? snapshot.loop : null, snapshot.positionSec, snapshot.status === 'ended');
    // Count-in only when it is playing (a paused ⟲ just moves the playhead).
    if (countInReady && playingNow) counted(() => onSeek(to), onPlay);
    else onSeek(to);
  };
  const mouse = useMedia('(pointer: fine)');
  // The first-use hint is drawn on the strip's top edge (SectionLoop firstHint),
  // above the chips, so it costs the chord stage no height and never sits next
  // to the "my part" pills (where "hold" solos: PR #331 r2 M-1). The run hint
  // stays under the strip.
  const firstHint = !stripHintSeen && sections.length > 0 ? (mouse ? STRIP_HINT_MOUSE : STRIP_HINT) : '';
  // The transport's loop readout ("Looping …", "Loop off" or ""). The pills'
  // first-use hint is drawn over that line, so it shows only while it is empty.
  const loopReadout = runReadout(names, sections, shown);

  // ── the mix (P1.3) ─────────────────────────────────────────────────────────
  const [part, setPart] = useState<Part | null>(null);
  useEffect(() => setPart(readPart()), []);
  const onPart = (p: Part) => {
    setPart(p);
    writePart(p);
  };
  const applyOps = (ops: readonly PresetOp[]) => {
    for (const op of ops) {
      if (op.soloed !== undefined) setSolo(op.stem, op.soloed);
      if (op.gain !== undefined) setGain(op.stem, op.gain);
      if (op.muted !== undefined) setMute(op.stem, op.muted);
    }
  };
  // The player has set this song's mix in this tab, by any control (not the
  // Mixer putting a remembered mix back): its first Play leaves the mix alone, even when every part is on again.
  const [touched, setTouched] = useState(false);
  useEffect(() => setTouched(readMixTouched(jobId)), [jobId]);
  const touch = () => {
    setTouched(true);
    writeMixTouched(jobId);
  };
  const touching = <A extends unknown[]>(go: (...a: A) => void) => (...a: A) => {
    touch();
    go(...a);
  };
  const onGain = touching(setGain);
  const onMute = touching(setMute);
  const onSolo = touching(setSolo);
  // Presets are desktop-only since design audit #6; phones get one Reset.
  const onPreset = touching((id: PresetId, p: Part) => applyOps(presetOps(id, p, snapshot.stems)));
  const onReset = touching(() => applyOps(resetOps(snapshot.stems)));
  // Created before useMedia's own list (in render, not in an effect), so its 'change' listener runs
  // first, while the old transport still has the focus (see below).
  const [desktopList] = useState(() => globalThis.matchMedia?.(DESKTOP_QUERY) ?? null);
  const desktop = useMedia(DESKTOP_QUERY);
  // Review R2 of #1109: the transport sits in a different place on a computer and on a phone, so
  // crossing DESKTOP_QUERY (a resize, a tablet turned) remounts it and the focus would drop to
  // <body>. The control that had it is noted as the query flips (before React renders the new
  // layout) and focused again once the new transport is in the DOM.
  const transportFocus = useRef<string | null>(null);
  useEffect(() => {
    const mq = desktopList;
    if (!mq) return;
    const note = () => {
      const a = document.activeElement;
      transportFocus.current = a?.closest('[data-testid="transport"]') ? (a.closest('[data-testid]')?.getAttribute('data-testid') ?? null) : null;
    };
    mq.addEventListener?.('change', note);
    return () => mq.removeEventListener?.('change', note);
  }, [desktopList]);
  useLayoutEffect(() => {
    const id = transportFocus.current;
    transportFocus.current = null;
    if (!id || (document.activeElement && document.activeElement !== document.body)) return;
    document.querySelector<HTMLElement>(`[data-testid="transport"] [data-testid="${id}"], [data-testid="${id}"]`)?.focus();
  }, [desktop]);
  const [mixOpen, setMixOpen] = useState(false);
  const mixButton = useRef<HTMLButtonElement | null>(null);
  const [nowNext, setNowNext] = useState<NowNext | null>(null);
  const onNowNext = useCallback((v: NowNext | null) => setNowNext(v), []);

  // ── the start card ("What do you play?", StartCard.tsx) ────────────────────
  const [started, setStarted] = useState(false);
  // It started by "Tap to resume sound", so its first real Play is still to come.
  const [resumed, setResumed] = useState(false);
  const [startClosed, setStartClosed] = useState(false);
  // A tap that came before the song was ready. `armed`: the song is ready and this screen has
  // rendered once with it, so `snapshot.stems` is the mix the Mixer has already restored.
  const [pendingStart, setPendingStart] = useState<{ jobId: string; part: Part | null; armed: boolean; auto?: true } | null>(null);
  // The song became ready while nobody was looking, so it did not start: the card says so.
  const [startMissed, setStartMissed] = useState(false);
  // `jobId` is not a dependency: on a song change the old song's "playing" must not count for the new one.
  useEffect(() => {
    if (playingNow || counting) setStarted(true);
  }, [playingNow, counting]);
  useEffect(() => {
    setStarted(false);
    setResumed(false);
    setStartClosed(false);
    setStartMissed(false);
  }, [jobId]);
  // The chord as it was tapped, and the capo / transpose it was tapped at.
  const [shape, setShape] = useState<{ readonly chord: ShapeChord; readonly semis: number } | null>(null);
  // The shape sheet and the card never show together: the card waits until the sheet closes.
  const startShown = !shape && showStartCard({
    phaseKind,
    loaded: phase.kind === 'loading' ? phase.loaded : 0,
    playable,
    status: snapshot.status,
    positionSec: snapshot.positionSec,
    counting,
    started,
    closed: startClosed,
    mixOpen,
  });
  const beginStart = (p: Part | null) => {
    // The whole song means every part: a mix remembered from earlier in this tab is put back first.
    applyOps(p ? presetOps('mine', p, snapshot.stems) : resetOps(snapshot.stems));
    counted(null, onPlay, p !== null);
  };
  // The next song of a set: as if Play was pressed. A set plays on behind another tab too.
  const beginNext = () => {
    firstStart();
    counted(null, onPlay);
    // The old page took the focus with it: Space and Enter work Play again.
    if (!document.activeElement || document.activeElement === document.body) playButtonRef.current?.focus({ preventScroll: true });
  };
  // The part the next Play mutes, or null: only the first Play of a song whose mix nobody touched.
  const firstPlayPart =
    (!started || resumed) && !playingNow && !snapshot.audioBlocked && !touched && presetBlocked('mine', part, snapshot.stems) === null
      ? part
      : null;
  // Said only while Play is what comes next: a count is already running towards its own start.
  const saidPart = counting ? null : firstPlayPart;
  // What Play will do comes first: a long loop text is cut at its end on a narrow phone.
  const playText = saidPart && `Play mutes ${partLabel(saidPart).toLowerCase()}`;
  const readout = [playText, loopReadout].filter(Boolean).join(' \u00b7 ');
  // Set by a tap in the card: once the card is gone, focus goes to Play (never when nobody tapped).
  const focusPlay = useRef(false);
  const onStart = (p: Part | null) => {
    focusPlay.current = true;
    if (p) onPart(p);
    else touch();
    if (playable) {
      beginStart(p);
      return;
    }
    // Inside the tap: iOS lets audio start only from here, not when the load ends.
    if (bpmNum !== null && (p || countInOn)) sinkRef.current?.prime?.();
    onPrime?.();
    setPendingStart({ jobId, part: p, armed: false });
  };
  // The song before this one in a set asked for it (lib/play/auto-next.ts): it starts when it has loaded.
  useEffect(() => {
    if (!takeStart(jobId)) return;
    setPendingStart({ jobId, part: null, armed: false, auto: true });
  }, [jobId]);
  const dropStart = () => {
    setPendingStart(null);
    onUnprime?.();
  };
  useEffect(() => {
    if (!pendingStart) return;
    if (pendingStart.jobId !== jobId || (phaseKind !== 'loading' && !playable)) {
      dropStart(); // a new song, a load error, no audio
      return;
    }
    if (!playable) return;
    if (!pendingStart.armed) {
      setPendingStart({ ...pendingStart, armed: true });
      return;
    }
    if (pendingStart.auto) {
      setPendingStart(null);
      beginNext();
      return;
    }
    // Nobody is looking, or their part is not in this song: back to the card, ready to tap.
    const blocked = presetBlocked('mine', pendingStart.part, snapshot.stems) !== null;
    if (globalThis.document?.hidden || blocked) {
      setStartMissed(!blocked);
      dropStart();
      return;
    }
    setPendingStart(null);
    beginStart(pendingStart.part);
    // Runs on a phase change or a new pending start only; everything else is read as of that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStart, phaseKind, playable, jobId]);
  useEffect(() => {
    if (startShown || !focusPlay.current) return;
    focusPlay.current = false;
    const active = document.activeElement;
    if ((active && active !== document.body) || document.querySelector('[aria-modal="true"]')) return;
    (playButtonRef.current ?? retryBtnRef.current ?? menuButton.current)?.focus({ preventScroll: true });
  }, [startShown]);

  // ── sheets and the ⋯ menu ──────────────────────────────────────────────────
  const [menuOpen, setMenuOpen] = useState(false);
  const [chartOpen, setChartOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // #742: the control that opened "All chords" (the ⋯ button for the menu item, whose own
  // button is unmounted by the same click; the aside button otherwise).
  const chartOpener = useRef<HTMLElement | null>(null);
  useBackToClose(menuOpen, () => {
    setMenuOpen(false);
    menuButton.current?.focus();
  });
  useEffect(() => {
    if (!menuOpen) return;
    const first = menuRef.current?.querySelector<HTMLElement>('button, a');
    first?.focus();
    const onDoc = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node) && e.target !== menuButton.current) setMenuOpen(false);
    };
    // Escape closes the menu wherever focus is, before anything under it (the start card, the
    // non-modal Mix sheet) but after a modal sheet over it: heard on the way down, and marked as used.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || doc.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    const doc = globalThis.document;
    doc?.addEventListener('pointerdown', onDoc);
    doc?.addEventListener('keydown', onKey, true);
    return () => {
      doc?.removeEventListener('pointerdown', onDoc);
      doc?.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen]);

  // ── Simple / Detailed chords (Phase A, D6) ─────────────────────────────────
  // Simple until the stored choice is read (after mount, so the server render
  // and the first client render agree).
  const [chordMode, setChordMode] = useState<ChordMode>(DEFAULT_CHORD_MODE);
  useEffect(() => setChordMode(readChordMode()), []);
  const pickChordMode = (m: ChordMode) => {
    setChordMode(m);
    writeChordMode(m);
  };
  const simplify = chordMode === 'simple';

  // ── Capo / transpose (Phase C, C4) ─────────────────────────────────────────
  // Display only, per job; 0 until the stored choice is read (after mount).
  // The control shows only when the song has chords (reported by the overlay).
  const [transpose, setTranspose] = useState(0);
  useEffect(() => setTranspose(readTranspose(jobId)), [jobId]);
  const pickTranspose = (n: number) => {
    setTranspose(n);
    writeTranspose(jobId, n);
  };
  const [hasChords, setHasChords] = useState(false);
  const onHasChords = useCallback((v: boolean) => setHasChords(v), []);
  // KPI board: chords were shown for this song (once per song per page; lib/practice-events.ts).
  useEffect(() => {
    if (hasChords) practiceEvents.chordsView(jobId, chordMode);
  }, [hasChords, chordMode, jobId]);
  const badge = hasChords ? transposeBadge(transpose) : '';
  // The capo that makes this song easiest, for someone who may play guitar (a capo is no use on the others).
  const [capoAdvice, setCapoAdvice] = useState<CapoAdvice | null>(null);
  const easiest = capoSuits(part) ? capoAdvice : null;

  // ── the notice bar: real problems only (a missing stem, a load error) ──────
  // Design audit #4 (2026-11-30): the phone's lighter audio is no longer a
  // first-visit notice; it is one plain sentence in Song info.
  // 27C PR-2 (Jon 12-12): while the stems load, a song whose chords are already on the
  // stage says so ("Chords ready · loading audio…"); without chords, "Loading the stems…".
  // Same slot, same role="status", same neutral tokens. Only the loading notice itself is
  // reworded: an engine error that arrives while the phase is still 'loading' keeps its own
  // sentence and role="alert" (the testId check).
  // Stem progress "(3 of 6)" is NOT part of the live text: it renders beside the role="status"
  // node as a non-live role="progressbar", so a screen reader does not hear the notice once per
  // stem but can still read the progress (see lib/play/loading-notice.ts). The counts are the
  // real Phase {kind:'loading', loaded, total} (27A #920, from loadStems' onProgress).
  const notice: (Notice & { readonly progress?: StemProgress | null }) | null =
    banner && phase.kind === 'loading' && banner.testId === 'player-loading'
      ? { ...banner, text: loadingNoticeText({ hasChords }), progress: loadingProgress(phase) }
      : banner;
  // #951 (28C PR-18): the two-sentence notice ("Other is not available for this song.
  // Every other stem still plays.") wraps its second sentence so short portrait phones
  // can hide it visually (Player.module.css .noticeMore). The text node's textContent is
  // unchanged, so the role="status" read-out and the pills' description keep it.
  const noticeMore = notice ? noticeParts(notice) : null;

  // ── set lists (#322, Phase B B2) ───────────────────────────────────────────
  // ?set=<id> (read after mount, so the server render and the first client render agree)
  // shows "Next song ›" under the header and points the back link at the set.
  const [setId, setSetId] = useState<string | null>(null);
  useEffect(() => setSetId(readSetParam(globalThis.location?.search)), []);
  const [setInfo, setSetInfo] = useState<{ id: string; name: string } | null>(null);
  const onSet = useCallback((s: { id: string; name: string }) => setSetInfo(s), []);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [setToast, setSetToast] = useState<string | null>(null);
  useEffect(() => {
    if (!setToast) return;
    const t = setTimeout(() => setSetToast(null), SET_TOAST_MS);
    return () => clearTimeout(t);
  }, [setToast]);
  // ── naming a part ──────────────────────────────────────────────────────────
  // The part the open sheet names: fixed at the tap, because the song plays on behind it.
  const [namingPart, setNamingPart] = useState<number | null>(null);
  const [nameUndo, setNameUndo] = useState<{ text: string; edit: PartNameEdit } | null>(null);
  const nameUndoRef = useRef(nameUndo);
  nameUndoRef.current = nameUndo;
  const nameOpener = useRef<HTMLElement | null>(null);
  const endUndo = useCallback(() => setNameUndo(null), []);
  useEffect(() => {
    setNamingPart(null);
    setNameUndo(null);
  }, [jobId]);
  const saveNames = (edits: readonly PartNameEdit[]) => {
    const store = nameStore.current;
    if (!store || edits.length === 0) return;
    const kept = store.save(edits);
    setCustomNames(store.names());
    // Quota or private mode: the names show now but will not survive a reload. Say so.
    if (!store.onAccount) {
      if (!kept) setSetToast(PART_NAMES_NOT_SAVED);
      return;
    }
    void store.flush().then((sent) => {
      if (sent || nameStore.current !== store) return;
      const text = !kept ? PART_NAMES_NOT_SAVED : store.full() ? PART_NAMES_FULL : PART_NAMES_SAVED_LATER;
      if (nameUndoRef.current) setNameUndo((u) => u && { ...u, text });
      else setSetToast(text);
    });
  };
  const pickName = (name: string) => {
    const i = namingPart;
    setNamingPart(null);
    if (i === null || !sections[i] || savedNames[i] === name) return;
    const edit = partNameEdit(sections, customNames, i, name);
    setSetToast(null);
    setNameUndo({ text: `Named ${name}.`, edit: { ...edit, name: savedNames[i] } });
    saveNames([edit]);
  };
  const undoName = () => {
    if (!nameUndo) return;
    endUndo();
    saveNames([nameUndo.edit]);
    // The button that was used is gone.
    nameOpener.current?.focus({ preventScroll: true });
  };
  const naming = namingPart !== null && sections[namingPart] ? namingPart : null;
  const namingSaved = naming === null ? null : savedNames[naming];
  const isChoice = (n: string | null): boolean => (PART_CHOICES as readonly string[]).includes(n ?? '');

  const backLink = setInfo ? { href: setHref(setInfo.id), label: `Back to ${setInfo.name}` } : back;
  const backClick = setInfo ? undefined : onBack;

  // ── header facts ───────────────────────────────────────────────────────────
  const facts = songFacts(bpm, musicalKey);
  const songTitle = (title ?? '').trim() || 'Your song';

  // ── QA A-03: keep the current bar in view when the chord area scrolls ──────
  // In short landscape (844x390, 800x360) a line of stacked bars can be taller
  // than the chord area, which then scrolls (Player.module.css). Bring the
  // current bar fully into view when it changes, or when the chord changes (a
  // new Now name re-sizes what is above it) — only the chord area moves, never
  // the page.
  // Review of #301, F-8:
  //   * no layout read on a render where neither changed: the key below is a
  //     DOM query and a string compare, so steady playback reads no geometry;
  //   * a person scrolling the chord area themselves (wheel, touch, keys, the
  //     scrollbar) pauses the follow for AUTO_SCROLL_PAUSE_MS; the first render
  //     after the pause re-checks, so playback then catches up.
  const chordsRef = useRef<HTMLDivElement | null>(null);
  const followKey = useRef<{ bar: Element | null; now: string | null } | null>(null);
  const userScrolledAt = useRef(-Infinity);
  const onUserScroll = useCallback(() => {
    userScrolledAt.current = Date.now();
  }, []);
  useEffect(() => {
    // A rotation or resize changes what fits: re-check on the next render.
    const reset = () => {
      followKey.current = null;
    };
    globalThis.addEventListener?.('resize', reset);
    return () => globalThis.removeEventListener?.('resize', reset);
  }, []);
  useEffect(() => {
    const box = chordsRef.current;
    if (!box) return;
    if (Date.now() - userScrolledAt.current < AUTO_SCROLL_PAUSE_MS) return;
    const bar = box.querySelector('[role="group"][aria-current="true"]');
    const now = nowNext?.now ?? null;
    const last = followKey.current;
    if (last && last.bar === bar && last.now === now) return;
    followKey.current = { bar, now };
    if (bar) scrollIntoArea(box, bar);
  });

  const place = placeInSong(sections, beatGrid, chordPosition);
  const whereText =
    place.section >= 0
      ? `${names[place.section]}${place.bar !== null ? ` · bar ${place.bar}` : ''}`
      : null;

  const playing = snapshot.status === 'playing';
  const togglePlay = () => (playing ? onPause() : onPlayCounted());

  // ── a tap on a chord: its shape (ChordShapeSheet.tsx) ──────────────────────
  const shapeFrom = useRef<HTMLElement | null>(null);
  const [shapeHintSeen, setShapeHintSeen] = useState(true);
  useEffect(() => setShapeHintSeen(readFlag(SHAPE_HINT_SEEN_KEY)), []);
  const [shapeByPointer, setShapeByPointer] = useState(false);
  const onShape = useCallback((c: ShapeChord, from: HTMLElement, byPointer: boolean) => {
    shapeFrom.current = from;
    setShapeByPointer(byPointer);
    setShape({ chord: c, semis: transpose });
    setShapeHintSeen(true);
    writeFlag(SHAPE_HINT_SEEN_KEY);
  }, [transpose]);
  const closeShape = useCallback(() => setShape(null), []);
  const shapeOpen = shape !== null;
  // Capo and the chord view are changed in the menu or a sheet, and the click that opens those closes this.
  useEffect(closeShape, [closeShape, jobId]);
  // While it is open: the chords move out from under it, what it covers is inert, and a tap
  // that is not on it, on another chord or (desktop) on a visible control closes it.
  useLayoutEffect(() => {
    if (!shapeOpen) return undefined;
    const chords = chordsRef.current;
    const layer = globalThis.document?.querySelector<HTMLElement>('[data-testid="shape-sheet"]');
    if (!chords || !layer) return undefined;
    const fit = () => {
      chords.style.margin = '';
      const c = chords.getBoundingClientRect();
      const s = layer.getBoundingClientRect();
      if (s.left > c.left + CHORDS_MIN_W / 2) chords.style.marginRight = `${Math.max(0, Math.min(c.right - s.left + 12, c.width - CHORDS_MIN_W))}px`;
      else chords.style.marginBottom = `${Math.max(0, Math.min(c.bottom - s.top + 8, c.height - CHORDS_MIN_H))}px`;
    };
    fit();
    const covered = desktop ? [] : Array.from(chords.closest('[data-testid="player-body"]')?.querySelectorAll<HTMLElement>('fieldset, [data-testid="part-pills"], [data-testid="transport"]') ?? []);
    for (const el of covered) el.inert = true;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest || layer.contains(t) || t.closest(`[${SHAPE_TAP_ATTR}]`)) return;
      if (desktop && t.closest('[data-testid="player-body"]') && t.closest('button, input, [role="slider"]') && !t.closest('[data-opens-sheet]')) return;
      closeShape();
    };
    globalThis.window.addEventListener('resize', fit);
    globalThis.document.addEventListener('click', onClick, true);
    return () => {
      globalThis.window.removeEventListener('resize', fit);
      globalThis.document.removeEventListener('click', onClick, true);
      chords.style.margin = '';
      for (const el of covered) el.inert = false;
    };
    // transpose: a capo picked in the sheet can add a line to the header, so what fits changes.
  }, [shapeOpen, desktop, playable, closeShape, transpose]);
  // A count: the numbers must be seen. The sheet stays only if it is not over them.
  useLayoutEffect(() => {
    if (!counting || !shapeOpen) return;
    const n = globalThis.document.querySelector('[data-testid="count-in"] > span')?.getBoundingClientRect();
    const s = globalThis.document.querySelector('[data-testid="shape-sheet"]')?.getBoundingClientRect();
    if (n && s && n.left < s.right && s.left < n.right && n.top < s.bottom && s.top < n.bottom) closeShape();
  }, [counting, shapeOpen, closeShape]);
  // Opened by pointer on a big screen or with a mouse: back to the chord area, where Space still plays (on a chord it would reopen the sheet).
  // The tapped cell may have left the screen as the song moved on: then the Now chord, then Play.
  const shapeReturn = () => {
    if ((desktop || mouse) && shapeByPointer && chordsRef.current) return chordsRef.current;
    const from = shapeFrom.current?.isConnected ? shapeFrom.current : chordsRef.current?.querySelector<HTMLElement>(`[${SHAPE_TAP_ATTR}]`);
    return from ?? playButtonRef.current ?? menuButton.current;
  };
  // Offered in the sheet with no capo on, or with this one on; a capo or key the player chose stays.
  const shapeCapo =
    easiest && easiest.capo > 0 && (transpose === 0 || transpose === -easiest.capo)
      ? {
          capo: easiest.capo,
          on: transpose !== 0,
          onToggle: () => pickTranspose(transpose === 0 ? -easiest.capo : 0),
        }
      : null;
  // The tapped chord as it reads now: a capo picked in the sheet moves it.
  const shapeChord = useMemo(
    () => shape && (shape.semis === transpose ? shape.chord : moveShapeChord(shape.chord, shape.semis, transpose, musicalKey ?? null)),
    [shape, transpose, musicalKey],
  );
  const shapeNow = useMemo(() => (nowNext?.nowLabel ? { label: nowNext.nowLabel, name: nowNext.now, spoken: nowNext.nowSpoken, at: nowNext.nowAt } : null), [nowNext]);
  const shapeNext = useMemo(() => (nowNext?.nextLabel ? { label: nowNext.nextLabel, name: nowNext.next, spoken: nowNext.nextSpoken } : null), [nowNext]);

  // P1.2: no chords -> the section name large, bar/beat, one line. Design audit
  // #6 (2026-11-30): no presets here any more (they were phone-only here, and
  // phones have none now); the Mix sheet, and the pills where they show, mix.
  // Desktop keeps its presets in the mixer column.
  const emptyStage = (reason: string | null) => (
    <div className={styles.noChords} data-testid="no-chords">
      <span className={styles.stageLabel}>Now playing</span>
      <span className={styles.noChordsSection} data-testid="no-chords-section">
        {place.section >= 0 ? names[place.section] : songTitle}
      </span>
      {place.bar !== null ? (
        <span className={styles.noChordsBar} data-testid="no-chords-bar">
          {`bar ${place.bar} / ${place.bars} · beat ${place.beat}`}
        </span>
      ) : null}
      <p className={styles.noChordsLine}>{NO_CHORDS_LINE}</p>
      {reason ? (
        // Why (the provider's own copy: never "failed for this track"; a load
        // failure says to refresh). A status, not live chatter: it appears once.
        <p className={styles.noChordsReason} role="status" data-testid="completed-job-message">
          {reason}
        </p>
      ) : null}
    </div>
  );

  // UI audit 12-23 (29C): on a computer the transport is the first row of the chords column, so it
  // comes first in the DOM there too (the Tab order follows the screen, WCAG 2.4.3).
  const transport = (
    <Transport
      buttonsFirst={desktop}
      status={snapshot.status}
      audioBlocked={!!snapshot.audioBlocked}
      positionSec={snapshot.positionSec}
      durationSec={snapshot.durationSec}
      onPlay={onPlayCounted}
      onPause={onPause}
      onSeek={onSeek}
      ticks={sections.slice(1).map((r: LoopRegion) => r.startSec)}
      tickTones={tones.slice(1)}
      onRestart={onRestart}
      loopBand={band}
      speedLabel={trainer.label ?? speedLabel(snapshot.playbackRate)}
      loopText={readout}
      loopState={sections.length === 0 ? 'disabled' : shown.on ? 'on' : 'off'}
      onToggleLoop={onToggleLoop}
      playButtonRef={playButtonRef}
      playLabel={saidPart ? withoutLabel(saidPart) : null}
      mix={
        desktop
          ? null
          : {
              label: mixStateLabel(snapshot.stems),
              open: mixOpen,
              onOpen: () => setMixOpen(true),
              buttonRef: (el) => {
                mixButton.current = el;
              },
            }
      }
    />
  );

  return (
    <section
      className={styles.root}
      aria-label="Play along"
      data-testid="player"
      data-phase={phase.kind}
      data-player-fullscreen=""
      data-layout={desktop ? 'desktop' : 'phone'}
      data-large-text={textScale > 1 ? '' : undefined}
      style={textScale > 1 ? ({ '--text-scale': textScale } as CSSProperties) : undefined}
    >
      <span className={styles.textProbe} ref={textProbe} aria-hidden="true" />
      {/* 29C: the loop trainer's step-ups ("Up to 90%"). Rendered only once the trainer is
          started, so the screen still has no live region by default (P1.2). */}
      {trainer.state.on || trainer.announcement ? (
        <span className={styles.sr} aria-live="polite" data-testid="loop-trainer-live">
          {trainer.announcement}
        </span>
      ) : null}
      <header className={styles.head}>
        <a
          className={styles.back}
          href={backLink.href}
          aria-label={backLink.label}
          // The home page's demo layer (Slice 2a) closes in place instead of reloading
          // the page it is already on. The href stays, so the link still works without JS.
          onClick={
            backClick
              ? (e) => {
                  e.preventDefault();
                  backClick();
                }
              : undefined
          }
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M15 18l-6-6 6-6" />
          </svg>
          <span className={styles.backText}>{backLink.label}</span>
        </a>
        <div className={styles.titles}>
          {/* 27C PR-2 (R01 I1, V5 P04): the song title is THE header text, the largest and
              heaviest; a long one is cut with an ellipsis (CSS) and named in full by `title`
              (the h1's own text stays whole, so a screen reader hears all of it). */}
          <h1 className={styles.title} data-testid="player-title" title={songTitle}>
            {songTitle}
          </h1>
          {facts || artist || badge ? (
            <span className={badge ? `${styles.sub} ${styles.subWrap}` : styles.sub} data-testid="player-meta">
              {/* ONE secondary line under the title: "<BPM> BPM · <key> · <artist>". BPM · key
                  are 20px sans in --text-primary with tabular figures (addendum v2.4 B3); the
                  artist is small, in --text-label. One source: jobs.bpm / jobs.musical_key. */}
              {facts ? (
                <span className={styles.facts} data-testid="player-facts">
                  <span className={styles.sr}>Detected: </span>
                  {facts.text}
                </span>
              ) : null}
              {artist ? <span className={styles.artist}>{artist}</span> : null}
              {/* .subWrap (badge only): when the badge does not fit it takes its own line. */}
              {badge ? (
                <span className={styles.capoBadge} data-testid="capo-indicator">
                  {badge}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
        <div className={styles.menuWrap}>
          <button
            ref={menuButton}
            type="button"
            className={styles.more}
            aria-label={moreMenuLabel({ hasChords, speed: Boolean(onSpeed) })}
            aria-haspopup="true"
            aria-expanded={menuOpen}
            aria-controls="player-menu"
            onClick={() => setMenuOpen((o) => !o)}
            data-testid="player-more"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
          </button>
          {menuOpen ? (
            <div
              id="player-menu"
              ref={menuRef}
              className={styles.menu}
            >
              {/* #496: the chord items, like Capo / transpose below, show only
                  when the song has chords (reported by the overlay). */}
              {hasChords ? (
                <button
                  type="button"
                  className={styles.menuItem}
                  onClick={() => {
                    chartOpener.current = menuButton.current;
                    setMenuOpen(false);
                    setChartOpen(true);
                  }}
                >
                  See all chords
                </button>
              ) : null}
              {onSpeed ? (
                <div className={styles.menuGroup} role="group" aria-labelledby="player-speed" data-testid="speed-group">
                  {/* Phase C C1 (Beta): pitch-kept slow-down. 50% is not offered. */}
                  <span id="player-speed" className={styles.menuLabel}>
                    Speed <span className={styles.beta}>Beta</span>
                  </span>
                  <div className={`${styles.segmented} ${styles.segmented3}`}>
                    {PLAYBACK_RATES.map((r) => (
                      <button
                        key={r}
                        type="button"
                        className={styles.segment}
                        aria-pressed={(snapshot.playbackRate ?? 1) === r}
                        aria-busy={snapshot.speedPending && (snapshot.playbackRate ?? 1) !== r ? true : undefined}
                        onClick={() => {
                          // A manual pick turns the loop trainer off (the user wins).
                          trainer.manualSpeed();
                          onSpeed(r);
                        }}
                        data-testid={`speed-${Math.round(r * 100)}`}
                      >
                        {`${Math.round(r * 100)}%`}
                      </button>
                    ))}
                  </div>
                  {/* 29C: the loop trainer. Needs a loop (hold a part); its reason is for screen readers. */}
                  <div className={styles.countInItem} data-testid="loop-trainer-item">
                    <button
                      type="button"
                      className={styles.menuItem}
                      aria-pressed={trainer.state.on}
                      disabled={!snapshot.loop}
                      aria-describedby={snapshot.loop ? 'player-loop-trainer-note' : 'player-loop-trainer-why'}
                      onClick={trainer.toggle}
                      data-testid="loop-trainer-toggle"
                    >
                      <span className={styles.countInName}>{LOOP_TRAINER_NAME}</span>
                      <span className={styles.countInState}>{trainer.state.on ? 'On' : 'Off'}</span>
                    </button>
                    <span id="player-loop-trainer-note" className={styles.trainerNote}>
                      {LOOP_TRAINER_NOTE}
                    </span>
                    {snapshot.loop ? null : (
                      <span id="player-loop-trainer-why" className={styles.sr}>
                        {LOOP_TRAINER_NEEDS_LOOP}
                      </span>
                    )}
                  </div>
                </div>
              ) : null}
              {hasChords ? <TransposeMenuItem value={transpose} onChange={pickTranspose} easiest={easiest} /> : null}
              {/* D6: the toggle only. The one case that needs words (no detected
                  tempo, so the toggle is disabled) keeps its reason for screen
                  readers; there is no note line under the item. */}
              <div className={styles.countInItem} data-testid="count-in-item">
                <button
                  type="button"
                  className={styles.menuItem}
                  aria-pressed={countInReady}
                  disabled={bpmNum === null}
                  aria-describedby={bpmNum === null ? 'player-count-in-why' : undefined}
                  onClick={toggleCountIn}
                  data-testid="count-in-toggle"
                >
                  <span className={styles.countInName}>Count-in</span>
                  <span className={styles.countInState}>{countInReady ? 'On' : 'Off'}</span>
                </button>
                {bpmNum === null ? (
                  <span id="player-count-in-why" className={styles.sr}>
                    {COUNT_IN_NEEDS_BPM}
                  </span>
                ) : null}
              </div>
              {/* D6: one set-list entry. The quick "Add to <last list>" is the first
                  thing in the sheet it opens (AddToSetList.tsx). */}
              <SetListMenuItem
                itemClassName={styles.menuItem}
                onClose={() => setMenuOpen(false)}
                onOpenPicker={() => setPickerOpen(true)}
              />
              <button
                type="button"
                className={styles.menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  setInfoOpen(true);
                }}
              >
                Song info
              </button>
              {/* #487 (QA S4): the beta feedback mailto, the same link as /account
                  (components/landing/legal.ts). No backend. Always last. It leaves the menu
                  open: closing steps back in history, which can cancel the link
                  (the rule in lib/ui/back-to-close.ts). */}
              <a
                href={FEEDBACK_URL}
                className={styles.menuItem}
                data-testid="menu-send-feedback"
              >
                Send feedback
              </a>
            </div>
          ) : null}
        </div>
      </header>

      {setId ? (
        <SetListNext
          setId={setId}
          jobId={jobId}
          onSet={onSet}
          ended={playable && snapshot.status === 'ended'}
          // Not the chord shape sheet: it covers nothing and is left open to play from ("Follow the song").
          hold={menuOpen || (mixOpen && !desktop) || chartOpen || infoOpen || renameOpen || pickerOpen || naming !== null}
          onComing={setNextComing}
        />
      ) : null}

      {/* While the non-modal Mix sheet is open, what it covers (pills, chips,
          transport) and the stage above it are inert: visible, but not in the
          Tab order and not tappable, so focus never lands under the sheet and a
          tap on a chord cannot open the editor half behind it (review M3/M4). */}
      {signUpShown && signUpHref ? (
        <aside className={styles.signUp} aria-labelledby="player-signup-title" aria-live="polite" data-testid="player-signup">
          <div className={styles.signUpText}>
            <p className={styles.signUpTitle} id="player-signup-title">
              {SIGN_UP_TITLE}
            </p>
            <p className={styles.signUpBody}>{SIGN_UP_TEXT}</p>
          </div>
          <a className={styles.signUpAction} href={signUpHref} data-testid="player-signup-action">
            {SIGN_UP_ACTION}
          </a>
          <button type="button" className={styles.signUpClose} onClick={closeSignUp} aria-label="Close sign-up card" data-testid="player-signup-close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </aside>
      ) : null}

      {startShown ? (
        <StartCard
          key={jobId}
          part={part}
          pending={pendingStart}
          stems={playable ? snapshot.stems : null}
          canCount={bpmNum !== null}
          progress={phase.kind === 'loading' ? loadingProgress(phase) : null}
          missing={notice ? (noticeParts(notice)?.[0] ?? null) : null}
          missed={startMissed && playable}
          areaRef={chordsRef}
          largeText={textScale > 1}
          onStart={onStart}
          onCancel={() => {
            focusPlay.current = false;
            dropStart();
          }}
          onClose={() => {
            focusPlay.current = true;
            setStartClosed(true);
          }}
        />
      ) : null}

      <div className={styles.body} {...(mixOpen && !desktop ? INERT : {})} data-testid="player-body">
        <div className={styles.main}>
          {playable && desktop ? transport : null}
          <div className={styles.stage}>
            {notice ? (
              <div className={notice.tone === 'error' ? styles.error : styles.notice} data-testid="player-notice">
                <p
                  className={styles.noticeText}
                  role={notice.tone === 'error' ? 'alert' : 'status'}
                  data-testid={notice.testId ?? 'player-banner'}
                  id="player-notice-text"
                  ref={noticeTextRef}
                >
                  {noticeMore ? (
                    <>
                      {noticeMore[0]}{' '}
                      <span className={styles.noticeMore} data-testid="player-notice-more">
                        {noticeMore[1]}
                      </span>
                    </>
                  ) : (
                    notice.text
                  )}
                </p>
                {notice.progress ? (
                  <span
                    className={styles.noticeCount}
                    role="progressbar"
                    aria-label="Loading audio"
                    aria-valuemin={0}
                    aria-valuemax={notice.progress.total}
                    aria-valuenow={notice.progress.loaded}
                    aria-valuetext={`${notice.progress.loaded} of ${notice.progress.total}`}
                    data-testid="player-loading-count"
                  >
                    {notice.progress.text}
                  </span>
                ) : null}
                {notice.retry && onRetry ? (
                  <button type="button" className={styles.retry} onClick={pressRetry} ref={retryBtnRef} data-testid="player-retry">
                    Try again
                  </button>
                ) : null}
              </div>
            ) : null}
            {countBeat !== null ? (
              // Neutral numbers (amber is only the current chord). No animation at all, so
              // reduced motion needs no special case; a polite live region says it once.
              <div className={styles.countIn} data-testid="count-in" data-beat={countBeat} role="status" aria-label={`Count-in ${countBeat}`}>
                <span className={styles.countInNum} aria-hidden="true">
                  {countBeat}
                </span>
              </div>
            ) : null}
            {/* Story 3. The chord stage stays mounted in EVERY phase, so a job
                with no retained stems (6.4) or an unsupported browser (5.3)
                still shows its chords. */}
            <div
              className={styles.chords}
              ref={chordsRef}
              tabIndex={-1}
              data-testid="player-harmony-track"
              onWheel={onUserScroll}
              onTouchMove={onUserScroll}
              onPointerDown={onUserScroll}
              onKeyDown={onUserScroll}
            >
              <ChordOverlay
                jobId={jobId}
                view="stage"
                positionSec={chordPosition}
                beatGrid={beatGrid}
                sections={namedSections}
                loop={snapshot.loop}
                emptyStage={emptyStage}
                onNowNext={onNowNext}
                simplify={simplify}
                transpose={transpose}
                musicalKey={musicalKey}
                onHasChords={onHasChords}
                onEasiestCapo={setCapoAdvice}
                playing={playing}
                onShape={onShape}
                shapeHint={shapeHintSeen || startShown ? null : mouse ? 'click' : 'tap'}
                textScale={textScale}
              />
            </div>
          </div>

          {playable ? (
            <>
              <SectionLoop
                names={names}
                times={times}
                tones={tones}
                current={sectionAt(sections, chordPosition ?? snapshot.positionSec)}
                state={shown}
                onTap={onTap}
                onLongPress={onLongPress}
                hint={hint && runOn ? RUN_HINT : null}
                firstHint={firstHint || null}
                mouse={mouse}
                onName={(i, button) => {
                  nameOpener.current = button;
                  setNamingPart(i);
                }}
              />
              {/* Phase A D5: lower, mute and solo a part in one tap/hold, chords still on screen.
                  Below the section strip, just above the transport: the strip's "+N more"
                  cue sits on the strip's top edge, over the stage, and must not cover a pill. */}
              {desktop ? null : <PartPills stems={snapshot.stems} onGain={onGain} onMute={onMute} onSolo={onSolo} reasonId={notice?.testId === 'player-degraded' ? 'player-notice-text' : null} hintRoom={readout === ''} />}
              {desktop ? null : transport}
            </>
          ) : null}
        </div>

        {playable && desktop ? (
          <aside className={styles.aside} aria-labelledby="mix-h">
            <h2 id="mix-h" className={styles.asideTitle}>
              Mix
            </h2>
            <Presets stems={snapshot.stems} part={part} onPreset={onPreset} onPart={onPart} idPrefix="desk-presets" />
            <div className={styles.asideMixer}>
              {/* Story 2.7: `jobId` is what makes the Mixer remember this job's
                  fader positions, mutes and solos for the session. */}
              <Mixer stems={snapshot.stems} onGain={setGain} onMute={setMute} onSolo={setSolo} onTouch={touch} jobId={jobId} />
            </div>
            {/* #498: gated like the ⋯ chord items (#496): no chords, no empty chord sheet. */}
            {hasChords ? (
              <button
                type="button"
                className={styles.asideButton}
                data-opens-sheet=""
                onClick={(e) => {
                  chartOpener.current = e.currentTarget;
                  setChartOpen(true);
                }}
              >
                See all chords
              </button>
            ) : null}
          </aside>
        ) : null}
      </div>

      {playable && !desktop ? (
        <MixSheet
          open={mixOpen}
          onClose={() => setMixOpen(false)}
          returnFocus={() => mixButton.current}
          jobId={jobId}
          stems={snapshot.stems}
          onGain={setGain}
          onMute={setMute}
          onSolo={setSolo}
          onTouch={touch}
          onReset={onReset}
          nowNext={nowNext}
          whereText={nowNext ? null : whereText}
          playing={playing}
          playLabel={saidPart ? withoutLabel(saidPart) : null}
          playText={playText}
          canPlay={snapshot.durationSec > 0}
          onTogglePlay={togglePlay}
        />
      ) : null}

      <ChordShapeSheet
        chord={shapeChord}
        tap={shape}
        now={shapeNow}
        next={shapeNext}
        defaultInstrument={part === 'keys' ? 'piano' : 'guitar'}
        playing={playing}
        canPlay={playable && snapshot.durationSec > 0}
        onTogglePlay={togglePlay}
        onClose={closeShape}
        returnFocus={shapeReturn}
        byPointer={shapeByPointer}
        easiest={shapeCapo}
      />

      <Sheet
        open={chartOpen}
        onClose={() => setChartOpen(false)}
        labelledBy="chart-title"
        returnFocus={() => (chartOpener.current?.isConnected ? chartOpener.current : menuButton.current)}
        testId="chart-sheet"
        className={styles.wideSheet}
      >
        <div className={styles.sheetHead}>
          <h2 id="chart-title" className={styles.sheetTitle}>
            All chords
          </h2>
          <button type="button" className={styles.sheetClose} onClick={() => setChartOpen(false)} data-autofocus>
            Close
          </button>
        </div>
        {/* D6 (audit #2): the chord view lives here, not in the ⋯ menu. Simple is
            the default; the same stored choice drives the stage and this chart. */}
        <div className={styles.chartMode} role="group" aria-labelledby="player-chord-mode">
          <span id="player-chord-mode" className={styles.sr}>
            Chords
          </span>
          <div className={styles.segmented}>
            {(['simple', 'detailed'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={styles.segment}
                aria-pressed={chordMode === m}
                onClick={() => pickChordMode(m)}
                data-testid={`chord-mode-${m}`}
              >
                {m === 'simple' ? 'Simple' : 'Detailed'}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.sheetBody}>
          <ChordOverlay
            jobId={jobId}
            view="chart"
            positionSec={chordPosition}
            beatGrid={beatGrid}
            sections={namedSections}
            loop={snapshot.loop}
            simplify={simplify}
            transpose={transpose}
            musicalKey={musicalKey}
            onJump={onSheetJump}
          />
        </div>
      </Sheet>

      <SetListPicker
        jobId={jobId}
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        returnFocus={() => menuButton.current}
        onMessage={setSetToast}
      />
      {setToast ? (
        <p className={`${setStyles.toast} ${styles.toast}`} role="status" data-testid="set-toast">
          {setToast}
        </p>
      ) : null}

      <NameUndo notice={nameUndo} onUndo={undoName} onDone={endUndo} />

      <NamePart
        open={naming !== null}
        onClose={() => setNamingPart(null)}
        returnFocus={() => (nameOpener.current?.isConnected ? nameOpener.current : menuButton.current)}
        current={naming === null ? '' : names[naming]}
        time={naming === null ? '' : times[naming]}
        chosen={naming === null ? null : namingSaved !== null ? (isChoice(namingSaved) ? namingSaved : null) : reliableSectionName(sections[naming])}
        typed={namingSaved !== null && !isChoice(namingSaved) ? namingSaved : ''}
        onAccount={namesOnAccount}
        onPick={pickName}
      />

      <RenameParts
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        returnFocus={() => menuButton.current}
        defaults={defaultNames}
        current={savedNames.map((n, i) => n ?? defaultNames[i])}
        times={times}
        onAccount={namesOnAccount}
        onSave={(drafts) => {
          setNameUndo(null);
          saveNames(collectPartNames(drafts, sections, defaultNames, customNames));
          setRenameOpen(false);
        }}
      />

      <Sheet open={infoOpen} onClose={() => setInfoOpen(false)} labelledBy="info-title" returnFocus={() => menuButton.current} testId="info-sheet">
        <div className={styles.sheetHead}>
          <h2 id="info-title" className={styles.sheetTitle}>
            Song info
          </h2>
          <button type="button" className={styles.sheetClose} onClick={() => setInfoOpen(false)} data-autofocus>
            Close
          </button>
        </div>
        <div className={styles.sheetBody}>
          {/* 27C PR-2 R6 (Jon 12-13): the song's FULL title first. The header cuts a long
              title with an ellipsis (one line at every width), and a `title` tooltip is not
              reachable on touch, so the whole title is here, never cut. Then design D14 (audit #5): line 1, always: the detected-facts
              caveat (+ the light-audio clause on the light path); line 2, only for a trimmed
              song: the trim note. BPM/key are in the header right above, not repeated. */}
          <p className={`${styles.info} ${styles.infoSongTitle}`} data-testid="song-info-title">
            {songTitle}
          </p>
          <p className={styles.info} data-testid="song-info-detected">
            {lightAudio ? `${DETECTED_NOTE} ${LIGHT_AUDIO_NOTE}` : DETECTED_NOTE}
          </p>
          {songInfo.length > 0 ? (
            <p className={styles.info} data-testid="song-info-line">
              {songInfo.join(' ')}
            </p>
          ) : null}
          {/* D6 (audit #2): Rename parts moved here from the ⋯ menu. Same sheet,
              same rule: a playable song with at least one part. */}
          {canRenameParts(playable, sections.length) ? (
            <button
              type="button"
              className={styles.asideButton}
              data-testid="info-rename-parts"
              onClick={() => {
                setInfoOpen(false);
                setRenameOpen(true);
              }}
            >
              Rename parts
            </button>
          ) : null}
        </div>
      </Sheet>
    </section>
  );
}

export default PlayerScreen;
