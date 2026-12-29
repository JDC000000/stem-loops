'use client';

/**
 * The play-along SCREEN (design v1.4, P1.1–P1.4 and P2.1; Jon-approved mockups
 * Main.dc.html, NoChords.dc.html, Main360/Main664.dc.html, DesktopPlayer.dc.html).
 *
 * One fixed, non-scrolling screen of exactly 100svh, top to bottom:
 *   compact header (back · song title h1 · "<BPM> BPM · <key>", on a computer with the artist · ⋯)
 *   → CHORD STAGE (the remainder; the one notice bar sits at its top)
 *   → section strip → who is playing · Mix → seek line → transport (⟲ · Play · Loop · Speed).
 * Desktop (≥ 1024 wide): two columns, the mixer always visible on the right.
 *
 * PlayerView (Player.tsx) decides everything that depends on the engine
 * (playability, the chord position, the notice); this component owns only the
 * screen's UI state: the section RUN (P2.1), which sheet is open, the
 * remembered part (DB-13), the chord names for the Mix sheet header.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChordOverlay, type NowNext } from '@/components/ChordOverlay';
import { CHORDS_LOAD_FAILED } from '@/components/ChordOverlay.helpers';
import { type ChordMode, DEFAULT_CHORD_MODE, readChordMode, writeChordMode } from '@/lib/play/chord-mode';
import {
  COUNT_IN_NAME,
  COUNT_IN_NEEDS_BPM,
  COUNT_IN_NOTE,
  type ClickSink,
  type CountIn,
  cancelOnOtherInput,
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
import { readMixTouched, writeMixTouched } from '@/lib/play/mix-parts';
import { type Part, type PresetOp, presetBlocked, presetOps, activePreset, resetOps, mixLine, readPart, writePart } from '@/lib/play/presets';
import {
  NO_RUN,
  type RunState,
  holdChip,
  loopHere,
  nameRegions,
  placeInSong,
  reliableSectionName,
  restartTarget,
  runFromRegion,
  runName,
  runRegion,
  sameRegion,
  sanitizeRegions,
  sectionAt,
  sectionTone,
  tapChip,
} from '@/lib/play/sections';
import type { LoopRegion, TransportStatus } from '@/lib/play/types';
import type { Notice, PlayerViewProps } from './Player';
import Mixer from './Mixer';
import { MixSheet } from './MixSheet';
import { PartLine } from './PartLine';
import { PartSheet } from './PartSheet';
import { SectionLoop } from './SectionLoop';
import { FinishingLine } from './FinishingLine';
import { SpeedSheet } from './SpeedSheet';
import { StartCard, showStartCard, withoutLabel } from './StartCard';
import { END_CARD_DELAY_MS, EndCard, NextCard, type NextCardProps } from './EndCard';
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
import practice from './PracticeSheets.module.css';
import styles from './Player.module.css';
import { SetListMenuItem, SetListPicker } from '@/components/setlists/AddToSetList';
import { trainerNote, trainerPass } from '@/lib/play/loop-trainer';
import { useLoopTrainer } from './useLoopTrainer';
import { SetListNext, type SetPlace } from '@/components/setlists/SetListNext';
import { DemoEnd, nextDemo } from './DemoEnd';
import demoEndStyles from './DemoEnd.module.css';
import { FEEDBACK_URL } from '@/components/landing/legal';
import setStyles from '@/components/setlists/SetLists.module.css';
import { isSetId, setHref } from '@/lib/set-lists';
import { keepClicks, leavingForNext, openNext, takeClicks, takeStart, willStart } from '@/lib/play/auto-next';
import { type ResumePoint, readResume, writeResume } from '@/lib/play/resume';
import { songName } from '@/lib/song-title';
import { practiceEvents } from '@/lib/practice-events';
import { useTextScale } from '@/lib/play/text-scale';

export const DEFAULT_BACK = Object.freeze({ href: '/history', label: 'Back to song library' });

/** The signed-out sign-up card (29C; 29G funnel check 2026-12-18, item 1): it shows once the
 *  visitor has played this long and then pauses, or when the song ends. */
export const SIGN_UP_AFTER_SEC = 15;
export const SIGN_UP_TITLE = 'Play along with your own songs';
export const SIGN_UP_TEXT = 'Paste a link to a song and play along with its parts, like this one.';
export const SIGN_UP_ACTION = 'Start free';
/** QA F1: the tail of a double tap on the title must not land on Song info's backdrop and close it. */
const INFO_REPEAT_GUARD_MS = 400;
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
export const FROM_START = 'Start from the beginning';
export const DETECTED_NOTE = 'Tempo and key are detected automatically and can be off.';
export const NO_CHORDS_LINE = 'No chords for this song.';
/** QA R10 (12-24): when the chords didn't load, "No chords for this song" is not true. */
export const CHORDS_DIDNT_LOAD_LINE = 'The chords didn\u2019t load.';
/** Says why there are no chords for as long as the stage without chords is there. Draws nothing. */
function ReportNoChords({ why, onWhy }: { readonly why: string; readonly onWhy: (why: string | null) => void }) {
  useEffect(() => {
    onWhy(why);
    return () => onWhy(null);
  }, [why, onWhy]);
  return null;
}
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
export const PART_NAME_KEPT = 'This section was renamed somewhere else. We kept that name.';

/** The ⋯ button's accessible name lists what its menu holds (QA S8), in menu
 *  order. The chord entries (all chords, capo) only when the song has chords
 *  (#496). Speed is on the screen, in the transport. Send feedback (#487, QA S4) is always last. The chord
 *  view (Simple / Detailed) is in the All chords sheet and Rename parts is in
 *  Song info, so neither is named here. */
export function moreMenuLabel(o: { hasChords: boolean; countIn?: boolean }): string {
  const items = [
    o.hasChords ? 'all chords' : null,
    o.hasChords ? 'capo' : null,
    o.countIn === false ? null : 'count-in',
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

const NO_SECTIONS: readonly LoopRegion[] = [];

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
    finishing = null,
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
    retryCount = 0,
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
    chordPosition: enginePosition,
    banner,
  } = props;

  // ── loop trainer (29C): 75% -> 90% -> 100% on the looped part ─────────────
  // A user seek resets this step's passes (the jump back is not a loop wrap).
  const trainer = useLoopTrainer(snapshot, onSpeed, onTrainerSpeed);
  const trainerSeek = trainer.seek;
  const onSeek = useCallback(
    (positionSec: number) => {
      trainerSeek();
      setChordsHeldFor(null);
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
  // By the names on screen: a section renamed to "Verse" takes the verses' colour.
  const tones = useMemo(() => names.map(sectionTone), [names]);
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
  const [nextUp, setNextUp] = useState<NextCardProps | null>(null);
  const signUpShown = !nextComing && showSignUpCard({ href: signUpHref, dismissed: signUpClosed, playedSec, status: snapshot.status });
  // At the end of one of our demos the next step takes the chords' place instead (DemoEnd.tsx).
  const demoAfter = signUpShown && snapshot.status === 'ended' ? nextDemo(jobId) : null;

  // ── count-in (Phase C C2; story 4.8) ───────────────────────────────────────
  // The FIRST start of a song counts one bar when the player's own part is muted, whichever control
  // starts it: they have to come in. The whole song just starts. After that it is
  // optional ("Count in every time"), off by default, remembered per browser: one bar of clicks
  // (4 beats at the song's BPM) before playback starts from a chip tap, a long-press loop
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
    // jobId: a count that is running belongs to its song and does not start the next one.
  }, [bpmNum, jobId]);
  // ── the song opened before it was done ("play sooner") ─────────────────────
  // The tempo, the key and the sections come while the player may be reading along, and each can change the
  // chords on screen: the key respells them (A♯ to B♭), the tempo decides which short ones Simple leaves
  // out, bars take the place of the row of chords. So the header and the strip have them at once, and the
  // chords stay exactly as they were until the music stops or jumps, when nobody is reading the next one.
  // The id of the song they are held for, or null; decided while rendering, so they never change for a frame.
  const [chordsHeldFor, setChordsHeldFor] = useState<string | null>(finishing ? jobId : null);
  const holdChords = !!finishing || (chordsHeldFor === jobId && (playingNow || countBeat !== null));
  if (holdChords !== (chordsHeldFor === jobId)) setChordsHeldFor(holdChords ? jobId : null);
  const chordGrid = holdChords ? null : beatGrid;
  const chordKey = holdChords ? null : musicalKey;
  const chordSections = holdChords ? NO_SECTIONS : namedSections;
  // A jump: a seek, a tap on a section, or a loop starting over.
  const lastPos = useRef(0);
  useEffect(() => {
    if (snapshot.positionSec < lastPos.current - 0.05) setChordsHeldFor(null);
    lastPos.current = snapshot.positionSec;
  }, [snapshot.positionSec]);
  /** No tempo yet, but there may be one soon: no switch that says there is none. */
  const noCountYet = !!finishing && bpmNum === null;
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
   * `force`: the first start's one bar, counted even when the toggle is off.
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
  // Play from pause (button, Space, Replay, the Mix sheet's Play): count in first.
  const onPlayCounted = () => {
    const c = countRef.current;
    // Not gated on the toggle: the first start counts with it off, and that count cancels the same way.
    if (c) {
      if (c.swallowPlay()) return; // the click of the tap that just cancelled the count
      if (c.active) {
        c.cancel(true);
        return;
      }
    }
    firstStart();
    counted(null, onPlay, firstCount);
  };
  // Every control that starts a paused song calls this first (Play, Space, the Mix sheet's Play, a tap
  // or a hold on a section): the first start is without the remembered part, as the line by Play says.
  // It is already muted by then (the effect below); this is for a press that comes before it.
  // "Tap to resume sound" is not that start: it only brings the sound back.
  const firstStart = () => {
    if (!snapshot.audioBlocked) setResumed(false);
    else if (!started) setResumed(true);
    if (firstPlayPart) applyOps(presetOps('mine', firstPlayPart, snapshot.stems));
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
    const { state, jump } = tapChip(shown, i);
    if (state.run !== shown.run || state.on !== shown.on) applyRun(state);
    const target = sections[i];
    if (jump && target) {
      if (!playingNow) firstStart();
      if (countInReady || (firstCount && bpmNum !== null)) {
        counted(() => onSeek(target.startSec), onPlay, firstCount);
      } else {
        onSeek(target.startSec);
        if (!playingNow) onPlay();
      }
    }
  };
  // D4: a HOLD loops; held while looping, it extends or shrinks the run (P2).
  const onLongPress = (i: number) => {
    const { state } = holdChip(shown, i);
    const region = state.on ? runRegion(sections, state.run) : null;
    // A loop START only: a hold that extends or shrinks a loop that is already
    // playing keeps the music going, exactly as before. The count pauses a playing
    // song BEFORE the loop is installed (no blip of the new loop).
    const countLoop = (countInReady || (firstCount && bpmNum !== null)) && !!region && !(playingNow && shown.on);
    if (countLoop && playingNow) onPause();
    if (state.run !== shown.run || state.on !== shown.on) applyRun(state);
    if (!playingNow) firstStart();
    if (countLoop && region) counted(() => onSeek(region.startSec), onPlay, firstCount);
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
    applyRun(loopHere(shown, currentSection));
  };
  const runOn = shown.on && !!shown.run;
  const band = runOn ? snapshot.loop : null;
  // ⟲ back to the start of this section (the loop's start while looping); play state is kept.
  const onRestart = () => {
    const to = restartTarget(sections, runOn ? snapshot.loop : null, snapshot.positionSec);
    // Count-in only when it is playing (a paused ⟲ just moves the playhead).
    if (countInReady && playingNow) counted(() => onSeek(to), onPlay);
    else onSeek(to);
  };
  const mouse = useMedia('(pointer: fine)');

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

  // ── continue where you stopped (lib/play/resume.ts) ────────────────────────
  // The song opens at the start of the section it was left in. `waiting` until the engine has been
  // moved there. A visitor's demo and the next song of a set (it starts by itself) open at 0:00.
  const remembers = !signUpHref && !onBack;
  const [resume, setResume] = useState<(ResumePoint & { readonly jobId: string; readonly waiting: boolean }) | null>(null);
  // The engine was told to go there and still says 0:00: that is not "back at the beginning".
  const opening = useRef(false);
  // Before the effect below that takes the set's request to start: it must still be there to see.
  useLayoutEffect(() => {
    const p = remembers && !willStart(jobId) ? readResume(jobId) : null;
    opening.current = false;
    setResume(p && { ...p, jobId, waiting: true });
  }, [jobId, remembers]);
  // `placeOf`: the song that the engine's position belongs to. The first render of a new song still has
  // the old one's: until the engine has let go of it, nothing is moved and nothing is written.
  const [placeOf, setPlaceOf] = useState<string | null>(null);
  useEffect(() => {
    if (placeOf !== jobId && (placeOf === null || !playable || snapshot.positionSec === 0)) setPlaceOf(jobId);
  }, [placeOf, jobId, playable, snapshot.positionSec]);
  useEffect(() => {
    if (!resume?.waiting || resume.jobId !== jobId || placeOf !== jobId || !playable || snapshot.durationSec <= 0) return;
    // The sections as they are now: a corrected song may have moved the line it was saved at.
    const at = sections[sectionAt(sections, resume.atSec)]?.startSec ?? 0;
    if (at > 0 && at < snapshot.durationSec && snapshot.positionSec === 0 && snapshot.status === 'ready') {
      opening.current = true;
      onSeek(at);
      setResume({ ...resume, atSec: at, waiting: false });
    } else setResume(null);
  }, [resume, jobId, placeOf, playable, sections, snapshot.durationSec, snapshot.positionSec, snapshot.status, onSeek]);
  const resuming = resume?.jobId === jobId ? resume : null;
  // Shown there from the first paint, so nothing jumps when the sound is ready.
  const chordPosition = resuming?.waiting ? resuming.atSec : enginePosition;
  // Still where it opened: nothing played, nothing tapped.
  const atResume = !!resuming && !resuming.waiting && snapshot.status === 'ready' && Math.abs(snapshot.positionSec - resuming.atSec) < 0.05;
  const fromStart = () => {
    setResume(null);
    onSeek(0);
    playButtonRef.current?.focus({ preventScroll: true });
  };
  // Written as each section starts, so it is already there on a pause, on leaving, or if the phone
  // kills the page. Forgotten at the end.
  const hereIdx = playable && remembers && placeOf === jobId && !resuming?.waiting && snapshot.durationSec > 0 ? sectionAt(sections, snapshot.positionSec) : -1;
  const hereName = hereIdx >= 0 ? names[hereIdx] : '';
  const hereAt = hereIdx > 0 ? sections[hereIdx].startSec : 0;
  useEffect(() => {
    if (hereIdx < 0 || (opening.current && hereIdx === 0 && snapRef.current.positionSec === 0)) return;
    opening.current = false;
    writeResume(jobId, snapshot.status === 'ended' ? null : { atSec: hereAt, name: hereName });
  }, [jobId, hereIdx, hereAt, hereName, snapshot.status]);

  // ── the start card ("What do you play?", StartCard.tsx) ────────────────────
  const [started, setStarted] = useState(false);
  // It started by "Tap to resume sound", so its first real Play is still to come.
  const [resumed, setResumed] = useState(false);
  const [startClosed, setStartClosed] = useState(false);
  // A tap that came before the song was ready. `armed`: the song is ready and this screen has
  // rendered once with it, so `snapshot.stems` is the mix the Mixer has already restored.
  const [pendingStart, setPendingStart] = useState<{ jobId: string; part: Part | null; armed: boolean; auto?: true } | null>(null);
  // The song has been heard on this page: until then the next start counts one bar.
  const [heard, setHeard] = useState(false);
  // Why there are no chords, while the stage says so (ReportNoChords): the start card covers the stage, so it says it.
  const [noChordsWhy, setNoChordsWhy] = useState<string | null>(null);
  // The song became ready while nobody was looking, so it did not start: the card says so.
  const [startMissed, setStartMissed] = useState(false);
  // `jobId` is not a dependency: on a song change the old song's "playing" must not count for the new one.
  useEffect(() => {
    if (playingNow || counting) setStarted(true);
    if (playingNow) setHeard(true);
  }, [playingNow, counting]);
  useEffect(() => {
    setStarted(false);
    setHeard(false);
    setResumed(false);
    setStartClosed(false);
    setStartMissed(false);
  }, [jobId]);
  // The chord as it was tapped, and the capo / transpose it was tapped at.
  const [shape, setShape] = useState<{ readonly chord: ShapeChord; readonly semis: number } | null>(null);
  // The shape sheet and the card never show together: the card waits until the sheet closes.
  const startShown = !shape && !resuming?.waiting && showStartCard({
    phaseKind,
    loaded: phase.kind === 'loading' ? phase.loaded : 0,
    playable,
    status: snapshot.status,
    positionSec: snapshot.positionSec,
    counting,
    started,
    closed: startClosed,
    mixOpen,
    known: part !== null,
    pending: pendingStart !== null,
  });
  // The part the next Play mutes, or null: only the first Play of a song whose mix nobody touched.
  const firstPlayPart =
    (!started || resumed) && !playingNow && !snapshot.audioBlocked && !touched && presetBlocked('mine', part, snapshot.stems) === null
      ? part
      : null;
  // The player's own part is out, or the next Play takes it out: they are the one who comes in.
  const playsAlong = firstPlayPart !== null || (part !== null && snapshot.stems.some((s) => s.name === part && s.availability === 'ready' && s.muted));
  // "Tap to resume sound" only brings the sound back: the start after it is the first one.
  // Never while the song plays: a tap on a section then only moves it.
  const firstCount = !playingNow && (!heard || resumed) && !snapshot.audioBlocked && playsAlong;
  const beginStart = (p: Part | null) => {
    // The whole song means every part: a mix remembered from earlier in this tab is put back first.
    applyOps(p ? presetOps('mine', p, snapshot.stems) : resetOps(snapshot.stems));
    counted(null, onPlay, p !== null);
  };
  // The next song of a set: as if Play was pressed. A set plays on behind another tab too.
  const beginNext = () => {
    firstStart();
    // Behind another tab the browser slows our timers, so a count could hold the set up: start at once.
    counted(null, onPlay, firstCount && !globalThis.document?.hidden);
    // The old page took the focus with it: Space and Enter work Play again.
    if (!document.activeElement || document.activeElement === document.body) playButtonRef.current?.focus({ preventScroll: true });
  };
  // The screen says "Without guitar" from the start, so it is true from the start: the part is
  // muted as soon as the song is ready, not at the first Play. Runs until it holds (the Mixer may
  // still be putting a remembered mix back); any touch of the mix ends it (`touched`).
  useEffect(() => {
    if (playable && !startShown && firstPlayPart) applyOps(presetOps('mine', firstPlayPart, snapshot.stems));
  });
  // Said only while Play is what comes next: a count is already running towards its own start.
  const saidPart = counting ? null : firstPlayPart;
  // Who is playing, for the line by Play and the sheet it opens.
  const mixNow = activePreset(snapshot.stems, part);
  const partOn = firstPlayPart ?? (mixNow === 'mine' ? part : mixNow === 'full' ? ('full' as const) : null);
  const [partOpen, setPartOpen] = useState(false);
  const partButton = useRef<HTMLButtonElement | null>(null);
  const onPickPart = (p: Part | null) => {
    setPartOpen(false);
    if (p) onPart(p);
    touch();
    applyOps(p ? presetOps('mine', p, snapshot.stems) : resetOps(snapshot.stems));
  };
  const onOnlyPart = () => {
    setPartOpen(false);
    if (!part) return;
    touch();
    applyOps(presetOps('solo', part, snapshot.stems));
  };

  // ── speed, and "Speed up as I loop" ────────────────────────────────────────
  const [speedOpen, setSpeedOpen] = useState(false);
  const speedButton = useRef<HTMLButtonElement | null>(null);
  const rate = snapshot.pendingRate ?? snapshot.playbackRate ?? 1;
  const pickSpeed = (next: number) => {
    setSpeedOpen(false);
    // A manual pick turns the loop trainer off (the user wins).
    trainer.manualSpeed();
    onSpeed?.(next);
  };
  // The switch is only there while a loop is on: a speed setting never starts a loop.
  const loopOn = snapshot.loop !== null;
  const speedUp =
    onSpeed && loopOn
      ? {
          on: trainer.state.on,
          note: trainerNote(trainer.state),
          onToggle: () => {
            setSpeedOpen(false);
            trainer.toggle();
          },
        }
      : null;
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
  /** QA F1: the title opens Song info too; focus goes back to whichever opened it. */
  const infoOpener = useRef<HTMLElement | null>(null);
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
    // QA F2 (12-24): Tab past the last item (or focus moved anywhere else) closes the menu, as a
    // disclosure menu does. Focus stays where it went; back on ⋯ the menu stays open.
    doc?.addEventListener('focusin', onDoc);
    return () => {
      doc?.removeEventListener('pointerdown', onDoc);
      doc?.removeEventListener('keydown', onKey, true);
      doc?.removeEventListener('focusin', onDoc);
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
  // stage says so ("Chords ready · loading audio…"); without chords, "Loading the parts…".
  // Same slot, same role="status", same neutral tokens. Only the loading notice itself is
  // reworded: an engine error that arrives while the phase is still 'loading' keeps its own
  // sentence and role="alert" (the testId check).
  // Stem progress is NOT part of the live text and is not drawn: it renders beside the role="status"
  // node as a non-live role="progressbar", so a screen reader does not hear the notice once per
  // stem but can still read the progress (see lib/play/loading-notice.ts). The counts are the
  // real Phase {kind:'loading', loaded, total} (27A #920, from loadStems' onProgress).
  const notice: (Notice & { readonly progress?: StemProgress | null }) | null =
    banner && phase.kind === 'loading' && banner.testId === 'player-loading'
      ? { ...banner, text: loadingNoticeText({ hasChords }), progress: loadingProgress(phase) }
      : banner;
  // #951 (28C PR-18): the two-sentence notice ("Other is not available for this song.
  // Every other part still plays.") wraps its second sentence so short portrait phones
  // can hide it visually (Player.module.css .noticeMore). The text node's textContent is
  // unchanged, so the role="status" read-out keeps it.
  const noticeMore = notice ? noticeParts(notice) : null;

  // ── set lists (#322, Phase B B2) ───────────────────────────────────────────
  // ?set=<id> (read after mount, so the server render and the first client render agree)
  // shows "Next song ›" under the header and points the back link at the set.
  const [setId, setSetId] = useState<string | null>(null);
  useEffect(() => setSetId(readSetParam(globalThis.location?.search)), []);
  const [setInfo, setSetInfo] = useState<SetPlace | null>(null);
  const onSet = useCallback((s: SetPlace) => setSetInfo(s), []);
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
    menuButton.current?.focus({ preventScroll: true });
  };
  const naming = namingPart !== null && sections[namingPart] ? namingPart : null;
  const namingSaved = naming === null ? null : savedNames[naming];
  const isChoice = (n: string | null): boolean => (PART_CHOICES as readonly string[]).includes(n ?? '');

  const backLink = setInfo ? { href: setHref(setInfo.id), label: `Back to ${setInfo.name}` } : back;
  const backClick = setInfo ? undefined : onBack;

  // ── the end of the song (EndCard.tsx) ──────────────────────────────────────
  const [endCard, setEndCard] = useState(false);
  // "Stay here": the last chord has rung out already, so the card comes at once.
  const [stayed, setStayed] = useState(false);
  const atEnd = playable && snapshot.status === 'ended' && !nextComing;
  useEffect(() => {
    if (!atEnd) {
      setEndCard(false);
      return undefined;
    }
    if (stayed) {
      setEndCard(true);
      return undefined;
    }
    const t = setTimeout(() => setEndCard(true), END_CARD_DELAY_MS);
    return () => clearTimeout(t);
  }, [atEnd, stayed]);
  const songOver = snapshot.status === 'ended';
  useEffect(() => {
    if (!songOver) setStayed(false);
  }, [songOver, jobId]);
  const endShown = endCard && atEnd && !signUpShown && !shape && !mixOpen;
  const nextCovered = !!shape || (mixOpen && !desktop);
  // Under an open sheet the set's row does the counting, and it keeps it until this count is over: the
  // tap on its "Next song" also closes the sheet, and the link must still be there to take that tap.
  const [nextInRow, setNextInRow] = useState(false);
  const nextIsUp = nextUp !== null;
  useEffect(() => {
    if (!nextIsUp) setNextInRow(false);
    else if (nextCovered) setNextInRow(true);
  }, [nextIsUp, nextCovered]);
  const nextShown = nextIsUp && snapshot.status === 'ended' && !nextCovered && !nextInRow;
  const cardUp = endShown || nextShown;
  // The end of a demo, signed out, is a card in the same place: it puts the same controls away.
  const toolsAway = cardUp || demoAfter !== null;
  // On a computer the green button stands in that card, and the mixer beside it is put away too, as the
  // song's bar is everywhere: focus in there goes to the green button.
  const [playSlot, setPlaySlot] = useState<HTMLElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (toolsAway && (asideRef.current?.contains(at) || at?.closest('[data-testid="transport-seek"]'))) playButtonRef.current?.focus({ preventScroll: true });
  }, [toolsAway]);
  // Focus comes back from a sheet to its button, or to the green one where a card has put the others away.
  const backTo = (el: { readonly current: HTMLElement | null }) => (playable && songOver && (!signUpShown || demoAfter) ? playButtonRef.current : el.current);
  const loopSection = (i: number) => {
    const region = sections[i];
    if (!region) return;
    applyRun({ run: { lo: i, hi: i }, on: true });
    counted(() => onSeek(region.startSec), onPlay);
    playButtonRef.current?.focus({ preventScroll: true });
  };
  // The last song of a set is over: Play is for the set. From its first song, or this one when it is the only one.
  const setFirst = setInfo?.last && atEnd ? setInfo.first : null;
  const playSet = setFirst && setFirst.jobId !== jobId ? () => openNext(setFirst.jobId, setFirst.href) : null;

  const playSongAgain = () => {
    onSeek(0);
    onPlayCounted();
    playButtonRef.current?.focus({ preventScroll: true });
  };

  // ── header facts ───────────────────────────────────────────────────────────
  const facts = songFacts(bpm, musicalKey);
  const songTitle = (title ?? '').trim() || 'Your song';
  // Song first, artist small (lib/song-title.ts); a demo song comes with its artist already apart.
  const shownName = artist ? { song: songTitle, artist } : songName(songTitle);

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
  // The section on screen: the strip follows the chords, which can run a little behind the audio.
  const shownSection = sectionAt(sections, chordPosition ?? snapshot.positionSec);
  const whereText =
    place.section >= 0
      ? `${names[place.section]}${place.bar !== null ? ` · bar ${place.bar}` : ''}`
      : null;

  const playing = snapshot.status === 'playing';
  // On its way: the controls are laid out but not shown, so the chords already stand where they will stay.
  const coming = !playable && (phaseKind === 'idle' || (phaseKind === 'loading' && notice?.tone !== 'error'));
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
    const covered = desktop ? [] : Array.from(chords.closest('[data-testid="player-body"]')?.querySelectorAll<HTMLElement>('fieldset, [data-testid="transport"]') ?? []);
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
    if (demoAfter && chordsRef.current) return chordsRef.current; // the end of a demo hides the chords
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
    () => shape && (shape.semis === transpose ? shape.chord : moveShapeChord(shape.chord, shape.semis, transpose, chordKey ?? null)),
    [shape, transpose, chordKey],
  );
  const shapeNow = useMemo(() => (nowNext?.nowLabel ? { label: nowNext.nowLabel, name: nowNext.now, spoken: nowNext.nowSpoken, at: nowNext.nowAt } : null), [nowNext]);
  const shapeNext = useMemo(() => (nowNext?.nextLabel ? { label: nowNext.nextLabel, name: nowNext.next, spoken: nowNext.nextSpoken } : null), [nowNext]);

  // P1.2: no chords -> the section name large, bar/beat, one line.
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
      <p className={styles.noChordsLine}>{reason === CHORDS_LOAD_FAILED ? CHORDS_DIDNT_LOAD_LINE : NO_CHORDS_LINE}</p>
      <ReportNoChords why={reason ?? NO_CHORDS_LINE} onWhy={setNoChordsWhy} />
      {reason && !startShown ? (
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
      status={coming ? 'idle' : snapshot.status}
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
      line={
        <PartLine
          text={mixLine(snapshot.stems, part, firstPlayPart)}
          // The start card asks the same thing; under an end card there is nothing to mix.
          away={startShown || toolsAway}
          action={part ? 'Change' : 'Pick your part'}
          onChange={() => setPartOpen(true)}
          buttonRef={partButton}
        >
          {desktop ? null : (
            <button
              type="button"
              className={styles.mixButton}
              aria-haspopup="dialog"
              aria-expanded={mixOpen}
              ref={mixButton}
              onClick={() => setMixOpen(true)}
              data-testid="transport-mix"
            >
              Mix
            </button>
          )}
        </PartLine>
      }
      loopName={runOn && shown.run ? runName(names, shown.run) : null}
      loopSpoken={runOn && shown.run ? runName(names, shown.run, true) : null}
      loopState={sections.length === 0 ? (finishing ? 'coming' : 'disabled') : shown.on ? 'on' : 'off'}
      onToggleLoop={onToggleLoop}
      playButtonRef={coming ? undefined : playButtonRef}
      playLabel={saidPart ? withoutLabel(saidPart) : null}
      onPlaySet={playSet}
      onNextSong={
        nextShown && nextUp
          ? () => {
              if (!nextUp.onNow()) globalThis.location.assign(nextUp.href);
            }
          : null
      }
      endCard={toolsAway}
      playSlot={playSlot}
      speed={
        onSpeed
          ? { rate, climb: trainerPass(trainer.state), pending: !!snapshot.speedPending, open: speedOpen, onOpen: () => setSpeedOpen(true), buttonRef: speedButton }
          : null
      }
    />
  );

  // The one notice. While the song loads it stands where Play will be, so the chords do not move when
  // it goes; everything else is said at the top of the stage. While the start card is up the card shows
  // the loading, so the line is only heard (data-heard): one loading line on screen at a time.
  const noticeBar = notice ? (
      <div className={notice.tone === 'error' ? styles.error : coming ? styles.loading : styles.notice} data-heard={startShown && coming ? '' : undefined} data-testid="player-notice">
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
          />
        ) : null}
        {notice.retry && onRetry ? (
          <button type="button" className={styles.retry} onClick={pressRetry} ref={retryBtnRef} data-testid="player-retry">
            Try again
          </button>
        ) : null}
      </div>
  ) : null;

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
            {/* QA F1 (12-24): a long title is cut to one line, so a tap on it opens Song info, which
                shows the whole name. The chords keep every pixel on every phone. */}
            <button
              type="button"
              className={styles.titleButton}
              aria-haspopup="dialog"
              aria-describedby="player-title-hint"
              onClick={(e) => {
                infoOpener.current = e.currentTarget;
                setMenuOpen(false);
                setInfoOpen(true);
              }}
              data-testid="player-title-open"
            >
              {shownName.song}
            </button>
          </h1>
          {facts || shownName.artist || badge || finishing ? (
            <span className={styles.sub} data-testid="player-meta">
              {/* ONE quiet line under the title: "<artist> · <BPM> BPM · <key>". A long artist is cut,
                  the facts never are. One source: jobs.bpm / jobs.musical_key. */}
              {shownName.artist ? <span className={styles.artist}>{shownName.artist}</span> : null}
              {facts ? (
                <span className={styles.facts} data-testid="player-facts">
                  <span className={styles.sr}>Detected: </span>
                  {facts.text}
                </span>
              ) : finishing ? (
                // The tempo's line keeps its height, so the title does not move when it comes.
                <span aria-hidden="true">{'\u00a0'}</span>
              ) : null}
              {badge ? (
                <span className={styles.capoBadge} data-testid="capo-indicator">
                  {badge}
                </span>
              ) : null}
            </span>
          ) : null}
          <span id="player-title-hint" hidden>
            Opens Song info
          </span>
        </div>
        <div className={styles.menuWrap}>
          <button
            ref={menuButton}
            type="button"
            className={styles.more}
            aria-label={moreMenuLabel({ hasChords, countIn: !noCountYet })}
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
              tabIndex={-1} /* a press on its blank space focuses the menu, not <main> behind it (QA F2) */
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
              {hasChords ? <TransposeMenuItem value={transpose} onChange={pickTranspose} easiest={easiest} /> : null}
              {/* The first play always counts, so the toggle says "every time" and the
                  note says the rest; with no tempo it says why there is no count. */}
              {noCountYet ? null : (
              <div className={styles.countInItem} data-testid="count-in-item">
                <button
                  type="button"
                  className={styles.menuItem}
                  role="switch"
                  aria-checked={countInReady}
                  disabled={bpmNum === null}
                  aria-describedby="player-count-in-note"
                  onClick={toggleCountIn}
                  data-testid="count-in-toggle"
                >
                  <span className={styles.countInName}>{COUNT_IN_NAME}</span>
                  <span className={practice.track} aria-hidden="true" />
                </button>
                <span id="player-count-in-note" className={styles.countInNote}>
                  {bpmNum === null ? COUNT_IN_NEEDS_BPM : COUNT_IN_NOTE}
                </span>
              </div>
              )}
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
                  infoOpener.current = null;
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
          hold={menuOpen || (mixOpen && !desktop) || chartOpen || infoOpen || renameOpen || pickerOpen || partOpen || speedOpen || naming !== null}
          onComing={setNextComing}
          onNext={setNextUp}
          cardShown={nextShown}
        />
      ) : null}

      {/* While the non-modal Mix sheet is open, what it covers (chips,
          transport) and the stage above it are inert: visible, but not in the
          Tab order and not tappable, so focus never lands under the sheet and a
          tap on a chord cannot open the editor half behind it (review M3/M4). */}
      {signUpShown && signUpHref && !demoAfter ? (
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
          pending={pendingStart}
          stems={playable ? snapshot.stems : null}
          canCount={bpmNum !== null}
          progress={phase.kind === 'loading' ? loadingProgress(phase) : null}
          missing={notice ? (noticeParts(notice)?.[0] ?? null) : null}
          missed={startMissed && playable}
          noChords={noChordsWhy}
          areaRef={chordsRef}
          largeText={textScale > 1}
          onStart={onStart}
          onCancel={() => {
            // A part picked and cancelled is still their part: the card has nothing left to ask, and goes.
            focusPlay.current = part !== null;
            dropStart();
          }}
          onClose={() => {
            focusPlay.current = true;
            setStartClosed(true);
          }}
        />
      ) : null}

      <div className={styles.body} {...(mixOpen && !desktop ? INERT : {})} data-testid="player-body">
        <div className={styles.main} data-coming={coming ? '' : undefined}>
          {(playable || coming) && desktop ? transport : null}
          <div className={styles.stage}>
            {/* One place in the page whatever it says (the CSS moves it), so focus on it survives a retry. */}
            {noticeBar}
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
              className={demoAfter ? `${styles.chords} ${demoEndStyles.host}` : styles.chords}
              ref={chordsRef}
              tabIndex={-1}
              data-ended={cardUp ? '' : undefined}
              data-over={toolsAway ? '' : undefined}
              data-behind={startShown ? '' : undefined}
              data-testid="player-harmony-track"
              onWheel={onUserScroll}
              onTouchMove={onUserScroll}
              onPointerDown={onUserScroll}
              onKeyDown={onUserScroll}
            >
              {endShown ? (
                <EndCard
                  key={`end-${jobId}`}
                  song={shownName.song}
                  artist={shownName.artist}
                  setName={setInfo?.last ? setInfo.name : null}
                  sections={names.map((name, i) => ({ name, time: times[i] }))}
                  onLoop={loopSection}
                  setHref={backLink.href}
                  onSongAgain={playSet ? playSongAgain : null}
                  playSlot={desktop ? setPlaySlot : undefined}
                />
              ) : null}
              {nextShown && nextUp ? (
                <NextCard
                  song={nextUp.song}
                  left={nextUp.left}
                  notice={nextUp.notice}
                  onAgain={playSongAgain}
                  playSlot={desktop ? setPlaySlot : undefined}
                  onStop={() => {
                    setStayed(true);
                    nextUp.onStop();
                    // The button that was tapped goes away.
                    playButtonRef.current?.focus({ preventScroll: true });
                  }}
                />
              ) : null}
              {atResume && !counting && !shapeOpen ? (
                <button type="button" className={styles.fromStart} onClick={fromStart} data-testid="player-from-start">
                  {FROM_START}
                </button>
              ) : null}
              {demoAfter && signUpHref ? <DemoEnd next={demoAfter} signUpHref={signUpHref} playSlot={desktop ? setPlaySlot : undefined} /> : null}
              <ChordOverlay
                jobId={jobId}
                retryKey={retryCount}
                view="stage"
                positionSec={chordPosition}
                beatGrid={chordGrid}
                sections={chordSections}
                loop={snapshot.loop}
                emptyStage={emptyStage}
                onNowNext={onNowNext}
                simplify={simplify}
                transpose={transpose}
                musicalKey={chordKey}
                onHasChords={onHasChords}
                onEasiestCapo={setCapoAdvice}
                playing={playing}
                onShape={onShape}
                shapeHint={shapeHintSeen || startShown || atResume ? null : mouse ? 'click' : 'tap'}
                textScale={textScale}
                sectionOnly={atResume}
              />
            </div>
          </div>

          {/* A song that could not be finished says so whatever else is wrong. */}
          {finishing && (finishing.failed || ((playable || coming) && !toolsAway)) ? <FinishingLine note={finishing} /> : null}
          {playable || coming ? (
            <>
              {/* Under an end card there is nothing to jump to: its own button offers the sections. */}
              {toolsAway ? null : (
                <SectionLoop
                  names={names}
                  times={times}
                  tones={tones}
                  current={shownSection}
                  state={shown}
                  onTap={onTap}
                  onLongPress={onLongPress}
                  mouse={mouse}
                />
              )}
              {desktop ? null : transport}
            </>
          ) : null}
        </div>

        {coming && desktop ? (
          <div className={styles.aside} aria-hidden="true">
            <span className={styles.asideTitle}>Mix</span>
          </div>
        ) : null}
        {playable && desktop ? (
          <aside className={styles.aside} ref={asideRef} data-away={toolsAway ? '' : undefined} aria-labelledby="mix-h">
            <h2 id="mix-h" className={styles.asideTitle}>
              Mix
            </h2>
            <div className={styles.asideMixer}>
              {/* Story 2.7: `jobId` is what makes the Mixer remember this job's
                  fader positions, mutes and solos for the session. */}
              <Mixer stems={snapshot.stems} onGain={setGain} onMute={setMute} onSolo={setSolo} onTouch={touch} jobId={jobId} titledBy="mix-h" />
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
          returnFocus={() => backTo(mixButton)}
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

      <PartSheet
        open={partOpen}
        onClose={() => setPartOpen(false)}
        returnFocus={() => backTo(partButton)}
        stems={snapshot.stems}
        chosen={partOn}
        onPick={onPickPart}
        part={part}
        only={mixNow === 'solo'}
        onOnly={onOnlyPart}
      />
      <SpeedSheet
        open={speedOpen && !!onSpeed}
        onClose={() => setSpeedOpen(false)}
        returnFocus={() => backTo(speedButton)}
        rate={rate}
        pending={!!snapshot.speedPending}
        onPick={pickSpeed}
        speedUp={speedUp}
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
            retryKey={retryCount}
            view="chart"
            positionSec={chordPosition}
            beatGrid={chordGrid}
            sections={chordSections}
            loop={snapshot.loop}
            simplify={simplify}
            transpose={transpose}
            musicalKey={chordKey}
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
        returnFocus={() => (infoOpener.current?.isConnected ? infoOpener.current : menuButton.current)}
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
        returnFocus={() => (infoOpener.current?.isConnected ? infoOpener.current : menuButton.current)}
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

      <Sheet open={infoOpen} onClose={() => setInfoOpen(false)} labelledBy="info-title" returnFocus={() => infoOpener.current ?? menuButton.current} testId="info-sheet" backdropHoldMs={INFO_REPEAT_GUARD_MS}>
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
            {/* The phone's header leaves the artist out. */}
            {shownName.artist && !songTitle.includes(shownName.artist) ? `${songTitle} · ${shownName.artist}` : songTitle}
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
            <div className={styles.infoActions}>
              {/* One tap for the section being played, or a list for all of them. */}
              <button
                type="button"
                className={styles.asideButton}
                data-testid="name-part"
                onClick={() => {
                  setInfoOpen(false);
                  setNamingPart(Math.max(0, shownSection));
                }}
              >
                {`Rename ${names[Math.max(0, shownSection)].replace(/\?$/, '')}`}
              </button>
              <button
                type="button"
                className={styles.asideButton}
                data-testid="info-rename-parts"
                onClick={() => {
                  setInfoOpen(false);
                  setRenameOpen(true);
                }}
              >
                Rename all sections
              </button>
            </div>
          ) : null}
        </div>
      </Sheet>
    </section>
  );
}

export default PlayerScreen;
