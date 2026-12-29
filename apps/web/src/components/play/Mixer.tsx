'use client';

/**
 * The mixer: six vertical faders with mute and solo. Story 2 of
 * `claude/user-stories-play-along-2026-11-10.md` v2.0.
 *
 * This component is deliberately DUMB about audio. It takes `MixerProps`
 * (a snapshot plus three callbacks) and calls back; it never touches the
 * engine, an AudioContext or a transport. That is what keeps Stories 2.5 and
 * 2.6 — "no glitch, no restart, no reseek" — an engine property rather than a
 * UI property, and what lets this file be built in parallel with the engine.
 *
 * Three things here exist specifically so the component cannot DEFEAT 2.5/2.6:
 *
 *  1. Continuous drag input is rAF-coalesced (`makeGainCoalescer`). A pointer
 *     drag fires `input` at pointer rate; the engine gets at most one `onGain`
 *     per stem per frame, last value wins, and a `flush()` on pointerup/keyup/
 *     blur guarantees the value the user let go of is the value that lands.
 *  2. Children are keyed by STEM NAME, never by index, and each channel is
 *     memoised on primitives, so a fader move re-renders one channel and
 *     remounts nothing.
 *  3. The thumb follows the pointer from local `draft` state while a drag is in
 *     flight, and the draft is dropped once the engine's snapshot catches up.
 *     Without that, a throttled callback plus a controlled `value` makes the
 *     thumb stutter backwards under the finger.
 *
 * Solo semantics are NOT reimplemented here. The contract computes
 * `StemState.effectivelySilent` upstream in one place, and this component
 * renders from it. What the component does decide is how to NAME the silence,
 * because "I muted this" and "this went quiet because I soloed something else"
 * are different states to a user and must not look alike.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  PLAYABLE_STEMS,
  type MixerProps,
  type StemAvailability,
  type StemName,
  type StemState,
} from '@/lib/play/types';
import { MIX_ORDER } from '@/lib/play/mix-parts';

import styles from './Mixer.module.css';

// ─── pure helpers (exported so node:test can reach them without a DOM) ───────

/** Story 2.2: continuous 0..1. The slider itself works in whole percent. */
export const PERCENT_MIN = 0;
export const PERCENT_MAX = 100;

/**
 * [0,1]. NaN collapses to 0 (there is no sensible level for "not a number");
 * the infinities clamp to the bound they are past, like any other out-of-range
 * value, so a bad caller can never widen the range the engine sees.
 */
export function clampGain(gain: number): number {
  if (typeof gain !== 'number' || Number.isNaN(gain)) return 0;
  if (gain <= 0) return 0;
  if (gain >= 1) return 1;
  return gain;
}

/** 0 -> 0, 1 -> 100. Exactly, at both ends. */
export function gainToPercent(gain: number): number {
  return Math.round(clampGain(gain) * 100);
}

export function percentToGain(percent: number): number {
  return clampGain(percent / 100);
}

/** Title case for the accessible name; display case is CSS's business. */
export function stemLabel(stem: StemName): string {
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

// ─── the per-stem envelope ───────────────────────────────────────────────────

/**
 * Round 3's complaint about this surface was "six faders floating in a card
 * with nothing between them -- Moises puts a waveform behind every stem; this
 * puts air". Measured on the shipped component before this change: a channel is
 * 141.66px wide at 1280/1440 and carries a 6px painted track, so ~96% of each
 * column was empty. The envelope fills it.
 *
 * It is DECORATIVE and says so (`aria-hidden`): it is a visual stand-in for the
 * stem's shape, not a measurement of this track's audio, and nothing is claimed
 * about it in text. What it must be is STABLE and PER-SONG -- the same job and
 * stem always draw the same figure, and two jobs never draw the same one, so
 * the mixer does not look like the same picture for every upload.
 *
 * Derived from a string seed rather than `Math.random()` because this renders
 * on the server too: a random envelope would differ between the server and the
 * client pass and React would log a hydration mismatch.
 */
/**
 * 16, derived against the NARROWEST slot this component actually gets, not
 * picked for looks. The bars are flex items with a 1px floor and a 1px gap, so
 * N bars need at least 2N - 1 px before anything can shrink. The narrowest slot
 * is the six-across phone case at a 360px viewport: a 48.66px channel less its
 * two 1px borders is 46.66px, hand-measured in Chromium, which caps N at 23.
 *
 * 28 was the design canvas's count and it does not port: 28 bars need 55px, so
 * the figure overflowed its column by 3.17px at 360, 1.92px at 375 and 0.67px
 * at 390 -- measured, each one spilling into the neighbouring channel.
 *
 * At the widest slot (a 141.66px channel at 1280/1440, so 139.66px) 16 bars at
 * the 8px cap plus 15px of gaps span 139.66px, so the figure fills the column
 * at desktop instead of floating in the middle of it.
 */
export const ENVELOPE_BARS = 16;
/** Never a flat line at either end: a quiet stem still has to read as audio. */
export const ENVELOPE_MIN_PCT = 14;
export const ENVELOPE_MAX_PCT = 96;

/** FNV-1a. Small, stable across engines, and good enough to decorrelate names. */
function envelopeSeed(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) || 1; // xorshift is a fixed point at 0, so never seed 0
}

/**
 * Bar heights as whole percentages of the fader slot, for one (song, stem).
 *
 * Noise alone looked like noise rather than music, so each bar is noise under a
 * slow per-stem shape: the shape gives the figure a contour a listener reads as
 * an arrangement, the noise keeps neighbouring bars from stepping evenly.
 */
export function stemEnvelope(
  songKey: string,
  stem: StemName,
  bars: number = ENVELOPE_BARS,
): number[] {
  let state = envelopeSeed(`${songKey}/${stem}`);
  const lobes = 1 + (state % 3); // 1..3 humps, per song+stem
  const span = ENVELOPE_MAX_PCT - ENVELOPE_MIN_PCT;
  const out: number[] = [];
  for (let i = 0; i < bars; i += 1) {
    // xorshift32
    state ^= (state << 13) >>> 0;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    const noise = state / 0xffffffff;
    const shape = 0.5 + 0.5 * Math.sin(((i + 0.5) / bars) * Math.PI * lobes);
    const unit = Math.min(1, Math.max(0, 0.45 * noise + 0.55 * shape));
    out.push(Math.round(ENVELOPE_MIN_PCT + unit * span));
  }
  return out;
}

/**
 * Why a stem is silent, as a user would describe it. Derived from the state we
 * were GIVEN — this does not recompute solo.
 *
 *  'muted'          the user pressed Mute on this stem
 *  'solo-elsewhere' quiet because another stem is soloed, not because of Mute
 *  'silent'         `effectivelySilent` with no reason we can honestly name
 *                   (e.g. the engine reports a soloed stem as silent too)
 */
export type SilenceReason = 'muted' | 'solo-elsewhere' | 'silent';

export function silenceReason(stem: StemState): SilenceReason | null {
  if (stem.muted) return 'muted';
  if (!stem.effectivelySilent) return null;
  return stem.soloed ? 'silent' : 'solo-elsewhere';
}

export function silenceText(reason: SilenceReason | null): string {
  switch (reason) {
    case 'muted':
      return ''; // the pressed Mute button says it
    case 'solo-elsewhere':
      return 'Silent: another part is on solo';
    case 'silent':
      return 'Silent';
    default:
      return '';
  }
}

/**
 * Stories 5.1 / 5.2: a stem that is not there is disabled and SAYS WHY. Never a
 * dead fader dressed as a live one.
 */
export function unavailableText(availability: StemAvailability, present: boolean): string | null {
  if (availability === 'ready') return null;
  if (availability === 'encode_failed') return 'Unavailable: this part could not be prepared.';
  if (availability === 'unavailable') {
    return present
      ? 'Unavailable: this song has no such part.'
      : 'Unavailable: no audio was loaded for this part.';
  }
  // Defensive: an availability value this build does not know about is still
  // not playable, so it is disabled rather than silently treated as ready.
  return 'Unavailable: this part can’t be played.';
}

export interface MixerRow {
  readonly stem: StemState;
  /** False when the snapshot carried no entry for this stem at all. */
  readonly present: boolean;
  readonly disabled: boolean;
  readonly unavailableReason: string | null;
  readonly silence: SilenceReason | null;
}

/**
 * A stem the snapshot never mentioned at all.
 *
 * `effectivelySilent` is FALSE here on purpose. "Silent" is a thing that
 * happened to audio the user can reach; this stem has no audio and no controls,
 * and `unavailableReason` is what says so. Claiming silence made
 * `silenceReason` answer 'solo-elsewhere' with nothing soloed, which dressed
 * every absent row up as "quiet because you soloed something" and dimmed the
 * one sentence that explains the absence.
 */
function absentStem(name: StemName): StemState {
  return {
    name,
    availability: 'unavailable',
    gain: 0,
    muted: false,
    soloed: false,
    effectivelySilent: false,
  };
}

/**
 * Story 2.1: always these six, always in MIX_ORDER, whatever order (or
 * absence, or duplication) the snapshot arrived in. A stem the snapshot does
 * not mention is rendered as an explicitly unavailable channel rather than
 * dropped — six channels is the product, and a silently missing one would be
 * the Story 5 bug.
 */
export function mixerRows(stems: readonly StemState[] | null | undefined): MixerRow[] {
  const byName = new Map<StemName, StemState>();
  for (const stem of stems ?? []) {
    if (!stem) continue;
    if (!(PLAYABLE_STEMS as readonly string[]).includes(stem.name)) continue;
    if (!byName.has(stem.name)) byName.set(stem.name, stem); // first entry wins
  }
  return MIX_ORDER.map((name) => {
    const found = byName.get(name);
    const stem = found ?? absentStem(name);
    const present = found !== undefined;
    return {
      stem,
      present,
      disabled: stem.availability !== 'ready',
      unavailableReason: unavailableText(stem.availability, present),
      silence: silenceReason(stem),
    };
  });
}

// ─── rAF coalescing for continuous drag input ────────────────────────────────

export type Scheduler = (run: () => void) => void;

export interface GainCoalescer {
  /** Record the latest gain for a stem; emits on the next frame. */
  push(stem: StemName, gain: number): void;
  /** Emit everything pending right now (pointerup / keyup / blur). */
  flush(): void;
  /** Drop everything pending (unmount). */
  cancel(): void;
  readonly pendingCount: number;
}

const defaultScheduler: Scheduler = (run) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => run());
  else setTimeout(run, 16);
};

export function makeGainCoalescer(
  emit: (stem: StemName, gain: number) => void,
  schedule: Scheduler = defaultScheduler,
): GainCoalescer {
  const pending = new Map<StemName, number>();
  let armed = false;

  const flush = () => {
    armed = false;
    if (pending.size === 0) return;
    const batch = Array.from(pending.entries());
    pending.clear(); // clear BEFORE emitting, so a push from inside emit re-arms
    for (const [stem, gain] of batch) emit(stem, gain);
  };

  return {
    push(stem, gain) {
      pending.set(stem, clampGain(gain));
      if (armed) return;
      armed = true;
      schedule(flush);
    },
    flush,
    cancel() {
      pending.clear();
      armed = false;
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

// ─── per-job session memory (Story 2.7) ──────────────────────────────────────

export interface RememberedChannel {
  readonly gain: number;
  readonly muted: boolean;
  readonly soloed: boolean;
}
export type MixerMemory = Partial<Record<StemName, RememberedChannel>>;

export const MIXER_MEMORY_VERSION = 'v1';
export const mixerMemoryKey = (jobId: string) => `sl.play.mixer.${MIXER_MEMORY_VERSION}.${jobId}`;

export function snapshotMemory(stems: readonly StemState[]): MixerMemory {
  const out: Record<string, RememberedChannel> = {};
  for (const stem of stems) {
    if (!(PLAYABLE_STEMS as readonly string[]).includes(stem.name)) continue;
    out[stem.name] = {
      gain: clampGain(stem.gain),
      muted: Boolean(stem.muted),
      soloed: Boolean(stem.soloed),
    };
  }
  return out as MixerMemory;
}

/** Never throws, whatever is in sessionStorage. Unknown keys and bad shapes drop. */
export function parseMixerMemory(raw: string | null | undefined): MixerMemory {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, RememberedChannel> = {};
  for (const name of PLAYABLE_STEMS) {
    const entry = (parsed as Record<string, unknown>)[name];
    if (!entry || typeof entry !== 'object') continue;
    const { gain, muted, soloed } = entry as Record<string, unknown>;
    if (typeof gain !== 'number' || !Number.isFinite(gain)) continue;
    out[name] = { gain: clampGain(gain), muted: muted === true, soloed: soloed === true };
  }
  return out as MixerMemory;
}

export interface RestoreOp {
  readonly stem: StemName;
  readonly gain?: number;
  readonly muted?: boolean;
  readonly soloed?: boolean;
}

/**
 * The minimum set of callbacks needed to put a remembered mix back. Only ready
 * stems, and only fields that actually differ — so re-mounting with a mix that
 * already matches costs the engine nothing.
 */
export function memoryRestoreOps(memory: MixerMemory, rows: readonly MixerRow[]): RestoreOp[] {
  const ops: RestoreOp[] = [];
  for (const row of rows) {
    if (row.disabled) continue;
    const remembered = memory[row.stem.name];
    if (!remembered) continue;
    const op: { stem: StemName; gain?: number; muted?: boolean; soloed?: boolean } = {
      stem: row.stem.name,
    };
    if (gainToPercent(remembered.gain) !== gainToPercent(row.stem.gain)) op.gain = remembered.gain;
    if (remembered.muted !== row.stem.muted) op.muted = remembered.muted;
    if (remembered.soloed !== row.stem.soloed) op.soloed = remembered.soloed;
    if (op.gain !== undefined || op.muted !== undefined || op.soloed !== undefined) ops.push(op);
  }
  return ops;
}

/**
 * Story 2.7, per stem rather than per mount.
 *
 * A job's stems become ready one at a time. Restoring once, at the first moment
 * ANY stem was ready, meant every stem that arrived later was never restored —
 * and because the write effect opened as soon as that single restore had run,
 * the next snapshot overwrote those stems' remembered levels with whatever
 * placeholder state an unloaded channel happens to carry. A saved level was
 * destroyed, in storage, permanently.
 *
 * So each stem travels: `pending` (remembered, not pushed yet) -> `awaiting`
 * (pushed, waiting to see the engine answer) -> authoritative. Only an
 * authoritative stem's live state is written; anything else keeps the value
 * memory already holds, so a stem that has not loaded yet cannot be clobbered.
 */
export interface MixerMemoryState {
  readonly memory: MixerMemory;
  /** Remembered stems whose state has not been pushed to the engine yet. */
  readonly pending: ReadonlySet<StemName>;
  /** Pushed stems, against the snapshot signature they were pushed at. */
  readonly awaiting: ReadonlyMap<StemName, string>;
  /**
   * The payload already in storage for this job, so a playing track that
   * republishes 60 times a second does not write 60 times a second. It lives
   * HERE, rather than in a ref beside the effect, so that a new job cannot
   * inherit it: `beginRestore` is the only way to get a state, and it starts
   * this at null. As a separate ref it was simply never reset, and the first
   * write for a new job was swallowed whenever the two mixes serialised alike.
   */
  readonly written: string | null;
}

/** What a channel looks like right now, as one comparable string. */
function stemSignature(stem: StemState): string {
  return `${gainToPercent(stem.gain)}|${stem.muted ? 1 : 0}|${stem.soloed ? 1 : 0}`;
}

export function beginRestore(memory: MixerMemory): MixerMemoryState {
  return {
    memory,
    pending: new Set(Object.keys(memory) as StemName[]),
    awaiting: new Map(),
    written: null,
  };
}

/**
 * One step: retire the stems the engine has answered on, then push the restore
 * for any remembered stem that has just become ready. Pure — it returns the
 * next state and the callbacks to make, and makes none itself.
 */
export function planRestore(
  state: MixerMemoryState,
  rows: readonly MixerRow[],
): { readonly next: MixerMemoryState; readonly ops: RestoreOp[] } {
  const pending = new Set(state.pending);
  const awaiting = new Map(state.awaiting);

  // A pushed stem becomes authoritative as soon as its snapshot moves at all —
  // whether the engine took the value, clamped it to something else, or the
  // user got to the fader first. Waiting for an exact match instead would pin
  // the stem forever the moment the engine disagreed, and the user's own edits
  // would then never be remembered.
  for (const row of rows) {
    const pushedAt = awaiting.get(row.stem.name);
    if (pushedAt !== undefined && stemSignature(row.stem) !== pushedAt) {
      awaiting.delete(row.stem.name);
    }
  }

  const ready = rows.filter((row) => !row.disabled && pending.has(row.stem.name));
  if (ready.length === 0) {
    const unchanged = awaiting.size === state.awaiting.size;
    return { next: unchanged ? state : { ...state, pending, awaiting }, ops: [] };
  }

  const ops = memoryRestoreOps(state.memory, ready);
  const pushed = new Set(ops.map((op) => op.stem));
  for (const row of ready) {
    pending.delete(row.stem.name);
    // Nothing to push means nothing to wait for: already authoritative.
    if (pushed.has(row.stem.name)) awaiting.set(row.stem.name, stemSignature(row.stem));
  }
  return { next: { ...state, pending, awaiting }, ops };
}

/**
 * What should be in storage for this snapshot. A stem contributes its LIVE
 * state only when it is present, ready, and settled; otherwise its remembered
 * entry is carried through untouched. Keys follow `PLAYABLE_STEMS`, so the
 * payload is canonical and can be compared as a string.
 */
export function memoryWritePayload(
  state: MixerMemoryState,
  rows: readonly MixerRow[],
): { readonly payload: string; readonly memory: MixerMemory; readonly changed: boolean } {
  const settled = (name: StemName) => !state.pending.has(name) && !state.awaiting.has(name);
  const live = snapshotMemory(
    rows.filter((row) => row.present && !row.disabled && settled(row.stem.name)).map((row) => row.stem),
  );
  const merged: Record<string, RememberedChannel> = {};
  for (const name of PLAYABLE_STEMS) {
    const entry = live[name] ?? state.memory[name];
    if (entry) merged[name] = entry;
  }
  const memory = merged as MixerMemory;
  const payload = JSON.stringify(memory);
  return { payload, memory, changed: payload !== state.written };
}

function sessionStore(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage ?? null;
  } catch {
    return null; // private mode / blocked storage
  }
}

/** Whatever is remembered for this job, or `{}`. Never throws. */
export function readMixerMemory(jobId: string): MixerMemory {
  const store = sessionStore();
  if (!store) return {};
  try {
    return parseMixerMemory(store.getItem(mixerMemoryKey(jobId)));
  } catch {
    return {}; // a getItem that throws is a blocked store, not a bad mix
  }
}

// ─── one channel ─────────────────────────────────────────────────────────────

/**
 * `orient` is the pre-`writing-mode` way to get a vertical range input in
 * Firefox. It is not in React's typings and it is not standard CSS, so it goes
 * on through a cast rather than by widening React's global types.
 */
const VERTICAL_ATTR = { orient: 'vertical' } as unknown as { orient?: string };

interface ChannelProps {
  readonly stem: StemName;
  readonly percent: number;
  /** Whole percentages, from `stemEnvelope`. Decorative; see that function. */
  readonly envelope: readonly number[];
  readonly muted: boolean;
  readonly soloed: boolean;
  readonly disabled: boolean;
  readonly unavailableReason: string | null;
  readonly silence: SilenceReason | null;
  readonly onInput: (stem: StemName, percent: number) => void;
  readonly onCommit: () => void;
  readonly onMuteToggle: (stem: StemName, next: boolean) => void;
  readonly onSoloToggle: (stem: StemName, next: boolean) => void;
  /** 'columns': vertical faders (desktop). 'rows': one horizontal row per stem (the phone Mix sheet). */
  readonly layout?: MixerLayout;
}

/** Design v1.4: vertical faders on desktop (P1.4), horizontal rows in the phone Mix sheet (P1.3). */
export type MixerLayout = 'columns' | 'rows';

const Channel = memo(function Channel({
  stem,
  percent,
  envelope,
  muted,
  soloed,
  disabled,
  unavailableReason,
  silence,
  onInput,
  onCommit,
  onMuteToggle,
  onSoloToggle,
  layout = 'columns',
}: ChannelProps) {
  const faderId = `mixer-fader-${stem}`;
  const noteId = `mixer-note-${stem}`;
  const name = stemLabel(stem);
  const note = unavailableReason ?? silenceText(silence);

  const className = [
    styles.channel,
    disabled ? styles.isDisabled : '',
    muted ? styles.isMuted : '',
    // Ducking means "live, but quiet because of a solo somewhere else". Two
    // channels must never get it:
    //   - a DISABLED one: its note is the only thing telling the user why the
    //     stem is missing, so it is the last text on screen that may be dimmed.
    //   - a SOLOED one: the engine can report a soloed stem as silent too, and
    //     dimming a channel that is simultaneously styled as lifted is a
    //     contradiction for the user to resolve. The note already says 'Silent'.
    !disabled && !soloed && (silence === 'solo-elsewhere' || silence === 'silent')
      ? styles.isDucked
      : '',
    soloed ? styles.isSoloed : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (layout === 'rows') {
    // P1.3 + design audit #6: name · Mute · Solo · horizontal slider. One 52px row
    // per stem, so six rows fit a phone sheet with every target at 44px.
    return (
      <div className={styles.row} data-stem={stem} role="group" aria-label={name} data-layout="rows" data-silent={silence && !disabled ? '' : undefined}>
        <span className={styles.dot} aria-hidden="true" />
        <span className={styles.rowName}>{name}</span>
        <button
          type="button"
          className={`${styles.rowToggle} ${styles.mute}`}
          data-role="mute"
          disabled={disabled}
          aria-pressed={muted}
          aria-label={`Mute ${name}`}
          onClick={() => onMuteToggle(stem, !muted)}
        >
          Mute
        </button>
        <button
          type="button"
          className={`${styles.rowToggle} ${styles.solo}`}
          data-role="solo"
          disabled={disabled}
          aria-pressed={soloed}
          aria-label={`Solo ${name}`}
          onClick={() => onSoloToggle(stem, !soloed)}
        >
          Solo
        </button>
        <input
          id={faderId}
          className={styles.hfader}
          type="range"
          min={PERCENT_MIN}
          max={PERCENT_MAX}
          step={1}
          value={disabled ? 0 : percent}
          disabled={disabled}
          aria-label={`${name} level`}
          aria-valuetext={disabled ? 'Unavailable' : `${percent} percent`}
          aria-describedby={note ? noteId : undefined}
          onChange={(event) => onInput(stem, Number(event.currentTarget.value))}
          onPointerUp={onCommit}
          onKeyUp={onCommit}
          onBlur={onCommit}
        />
        {/* Design audit #6 (Jon, 2026-11-30): no "80%" readout in the phone
            rows; the slider's position is the level, and `aria-valuetext`
            still speaks it. An unavailable stem says why in its note below. */}
        {/* Heard with the slider, not drawn: a solo would put the same line under five rows and move them. */}
        {note ? (
          <p className={unavailableReason ? styles.rowNote : styles.rowsSr} id={noteId}>
            {note}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className={className} data-stem={stem} role="group" aria-label={name}>
      <div className={styles.head}>
        <span className={styles.name}>{name}</span>
        <span className={styles.readout} aria-hidden="true">
          {disabled ? '—' : `${percent}%`}
        </span>
      </div>

      <div className={styles.slot}>
        {/* Behind the fader, not beside it: the track is painted opaque over
            its middle 6px, so the figure reads as the stem's own shape without
            anything sitting on top of text. Decorative, so it is hidden from
            assistive tech and takes no pointer events -- there was never
            anything to click here, so nothing is taken away by that. */}
        <div className={styles.wave} aria-hidden="true" data-testid={`mixer-envelope-${stem}`}>
          {envelope.map((height, i) => (
            // Only a custom PROPERTY is set inline; the height itself is a
            // stylesheet rule reading it. An inline `height` would beat the
            // stylesheet and there deliberately is not one.
            <span
              key={`${stem}-bar-${i}`}
              style={{ '--mx-bar': `${height}%` } as React.CSSProperties}
            />
          ))}
        </div>
        <input
          {...VERTICAL_ATTR}
          id={faderId}
          className={styles.fader}
          type="range"
          min={PERCENT_MIN}
          max={PERCENT_MAX}
          step={1}
          value={disabled ? 0 : percent}
          disabled={disabled}
          aria-label={`${name} level`}
          aria-valuenow={disabled ? 0 : percent}
          aria-valuemin={PERCENT_MIN}
          aria-valuemax={PERCENT_MAX}
          aria-valuetext={disabled ? 'Unavailable' : `${percent} percent`}
          aria-describedby={note ? noteId : undefined}
          style={{ '--mx-fill': `${disabled ? 0 : percent}%` } as React.CSSProperties}
          onChange={(event) => onInput(stem, Number(event.currentTarget.value))}
          onPointerUp={onCommit}
          onKeyUp={onCommit}
          onBlur={onCommit}
        />
      </div>

      <div className={styles.toggles}>
        <button
          type="button"
          className={`${styles.toggle} ${styles.mute}`}
          data-role="mute"
          disabled={disabled}
          aria-pressed={muted}
          aria-label={`Mute ${name}`}
          onClick={() => onMuteToggle(stem, !muted)}
        >
          Mute
        </button>
        <button
          type="button"
          className={`${styles.toggle} ${styles.solo}`}
          data-role="solo"
          disabled={disabled}
          aria-pressed={soloed}
          aria-label={`Solo ${name}`}
          onClick={() => onSoloToggle(stem, !soloed)}
        >
          Solo
        </button>
      </div>

      {/* Only a part that is not there says why on screen. A silence is heard with the fader: the pressed
          buttons and the dimmed column show it, and a line kept free for it was an empty box. */}
      {note ? (
        <p className={unavailableReason ? styles.note : styles.rowsSr} id={noteId}>
          {note}
        </p>
      ) : null}
    </div>
  );
});

// ─── the mixer ───────────────────────────────────────────────────────────────

export interface MixerComponentProps extends MixerProps {
  /**
   * Optional, additive to `MixerProps` (which this does not modify). When it is
   * given, fader positions, mutes and solos are remembered for this job for the
   * browser session — Story 2.7. Left out, the component is purely
   * props-driven and whoever owns the engine owns persistence.
   */
  readonly jobId?: string;
  /** The person moved a control here. Not called when the Mixer puts a remembered mix back. */
  readonly onTouch?: () => void;
  /** See MixerLayout. Default 'columns' (the layout every earlier caller got). */
  readonly layout?: MixerLayout;
  /** The caller already shows a heading over the mixer ("Mix" in the desktop panel and the phone
   *  sheet), so the mixer adds no hidden heading of its own: one panel, one heading (QA F7: "Mix",
   *  then a hidden "Mixer", read as two). The region keeps its "Mixer" name either way. */
  readonly headed?: boolean;
}

export default function Mixer({ stems, onGain, onMute, onSolo, onTouch, jobId, layout = 'columns', headed = false }: MixerComponentProps) {
  const rows = useMemo(() => mixerRows(stems), [stems]);

  // One figure per stem, for THIS song. Memoised on the song key alone, so a
  // fader move -- which produces a new `stems` array every frame while playing
  // -- never recomputes it and never re-renders a channel for it.
  const songKey = jobId ?? 'no-job';
  const envelopes = useMemo(() => {
    const out = {} as Record<StemName, number[]>;
    for (const name of PLAYABLE_STEMS) out[name] = stemEnvelope(songKey, name);
    return out;
  }, [songKey]);

  // Latest callbacks behind a ref, so the handlers below stay referentially
  // stable and `Channel`'s memo actually bites.
  const callbacks = useRef({ onGain, onMute, onSolo, onTouch });
  callbacks.current = { onGain, onMute, onSolo, onTouch };

  const coalescer = useMemo<GainCoalescer>(
    () => makeGainCoalescer((stem, gain) => callbacks.current.onGain(stem, gain)),
    [],
  );
  useEffect(() => () => coalescer.cancel(), [coalescer]);

  /** In-flight drag positions, so the thumb tracks the pointer 1:1. */
  const [draft, setDraft] = useState<Partial<Record<StemName, number>>>({});

  // Drop a draft once the engine's snapshot has caught up with it.
  useEffect(() => {
    setDraft((current) => {
      let changed = false;
      const next = { ...current };
      for (const row of rows) {
        const held = next[row.stem.name];
        if (held !== undefined && gainToPercent(held) === gainToPercent(row.stem.gain)) {
          delete next[row.stem.name];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [rows]);

  const handleInput = useCallback(
    (stem: StemName, percent: number) => {
      const gain = percentToGain(percent);
      callbacks.current.onTouch?.();
      setDraft((current) => (current[stem] === gain ? current : { ...current, [stem]: gain }));
      coalescer.push(stem, gain);
    },
    [coalescer],
  );

  const handleCommit = useCallback(() => coalescer.flush(), [coalescer]);

  const handleMuteToggle = useCallback(
    (stem: StemName, next: boolean) => {
      coalescer.flush(); // never let a queued gain land after the mute
      callbacks.current.onTouch?.();
      callbacks.current.onMute(stem, next);
    },
    [coalescer],
  );

  const handleSoloToggle = useCallback((stem: StemName, next: boolean) => {
    callbacks.current.onTouch?.();
    callbacks.current.onSolo(stem, next);
  }, []);

  // ── Story 2.7: restore each stem as it becomes ready, then keep writing ──
  const book = useRef<{ jobId: string | null; state: MixerMemoryState }>({
    jobId: null,
    state: beginRestore({}),
  });

  useEffect(() => {
    if (!jobId) return;
    // A new job inherits none of the previous job's bookkeeping, write cache
    // included — `beginRestore` is the only constructor and it starts clean.
    if (book.current.jobId !== jobId) {
      book.current = { jobId, state: beginRestore(readMixerMemory(jobId)) };
    }
    const { next, ops } = planRestore(book.current.state, rows);
    book.current.state = next;
    for (const op of ops) {
      if (op.gain !== undefined) callbacks.current.onGain(op.stem, op.gain);
      if (op.muted !== undefined) callbacks.current.onMute(op.stem, op.muted);
      if (op.soloed !== undefined) callbacks.current.onSolo(op.stem, op.soloed);
    }
  }, [jobId, rows]);

  // The engine may publish a snapshot every frame while playing, and `stems` is
  // a new array each time. Serialise first and only touch storage when the mix
  // has actually changed, so a playing track is not writing sessionStorage 60
  // times a second.
  useEffect(() => {
    if (!jobId || book.current.jobId !== jobId) return; // memory not read yet
    const store = sessionStore();
    if (!store) return;
    const { payload, memory, changed } = memoryWritePayload(book.current.state, rows);
    if (!changed) return;
    // Carry the merged result forward, so a stem that drops back to unavailable
    // keeps its last known good level rather than the one it mounted with.
    book.current.state = { ...book.current.state, memory, written: payload };
    try {
      store.setItem(mixerMemoryKey(jobId), payload);
    } catch {
      /* storage full or blocked — remembering a mix is not worth an error */
    }
  }, [jobId, rows]);

  return (
    <section
      className={layout === 'rows' ? styles.mixerRows : styles.mixer}
      aria-label="Mixer"
      data-layout={layout === 'rows' ? 'rows' : undefined}
    >
      {/* A six-channel control surface was an unlabelled region in the document
          outline: `aria-label` names it for a screen reader that has already
          landed on it, but nothing put it in the heading list a keyboard user
          navigates by. The `aria-label` stays as the region's name (it is the
          more specific of the two) and this is the outline entry, unless the caller
          already shows one (headed). */}
      {headed ? null : <h2 className={styles.rowsSr}>Mixer</h2>}
      <div className={layout === 'rows' ? styles.rowsRail : styles.rail}>
        {rows.map((row) => {
          const held = draft[row.stem.name];
          return (
            <Channel
              key={row.stem.name}
              stem={row.stem.name}
              percent={gainToPercent(held !== undefined ? held : row.stem.gain)}
              envelope={envelopes[row.stem.name]}
              muted={row.stem.muted}
              soloed={row.stem.soloed}
              disabled={row.disabled}
              unavailableReason={row.unavailableReason}
              silence={row.silence}
              onInput={handleInput}
              onCommit={handleCommit}
              onMuteToggle={handleMuteToggle}
              onSoloToggle={handleSoloToggle}
              layout={layout}
            />
          );
        })}
      </div>
      <p className={styles.rowsSr}>
        Each fader sets one part&rsquo;s level from 0 to 100 percent. Several parts can be on solo at once.
      </p>
    </section>
  );
}
