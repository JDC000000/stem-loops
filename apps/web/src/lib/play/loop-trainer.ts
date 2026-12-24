/**
 * Loop trainer (29C): a looped part plays at 75%, then 90%, then 100%, three
 * passes at each slow step. A pure state machine; the hook
 * (components/play/useLoopTrainer.ts) feeds it the engine snapshot each frame
 * and applies `trainerRate` through the player's normal speed path.
 *
 * A pass is counted when the playhead wraps from the loop's end back to its
 * start: while playing, the position jumps BACKWARDS by more than half the loop
 * span and lands within ARM_SLACK_SEC of the loop start. Not counted: a jump
 * within SEEK_GRACE_MS of a user seek (a seek resets this step's passes but
 * keeps the step), a smaller jump back or one that lands mid-loop (a seek from
 * the lock screen or headphones), any frame while a speed change is still
 * pending (the engine has not switched yet), and a partial pass: a pass counts
 * only when it began at the loop start (`armed`), so turning the trainer on
 * near the loop's end makes the first wrap arm the count instead of adding one.
 *
 * The user always wins: a manual speed pick or clearing the loop turns the
 * trainer off. Looping a different part restarts it at 75%. Reaching 100%
 * finishes it: the loop keeps going at 100% and the pill shows no trainer text.
 */

export const STEPS: readonly number[] = Object.freeze([0.75, 0.9, 1]);
export const PASSES_PER_STEP = 3;
/** A backwards jump this soon after a user seek is the seek landing, not a wrap. */
export const SEEK_GRACE_MS = 500;
/** A pass starts at the loop start: a position this close to it counts as "at the start". */
export const ARM_SLACK_SEC = 1;

export interface TrainerRegion {
  readonly startSec: number;
  readonly endSec: number;
}

export interface TrainerState {
  /** Running (not off, not finished). */
  readonly on: boolean;
  /** Index into STEPS. */
  readonly step: number;
  /** Passes completed in this step. */
  readonly passes: number;
  /** Reached 100%: the trainer is done (and no longer `on`). */
  readonly finished: boolean;
  /** The loop the trainer is running on. */
  readonly region: TrainerRegion | null;
  /** Last position seen (song seconds), for wrap detection. */
  readonly lastPos: number | null;
  /** When the last user seek happened (ms clock of the frames). */
  readonly seekAtMs: number | null;
  /** The pass under way began at the loop start, so its wrap counts. */
  readonly armed: boolean;
}

export interface TrainerFrame {
  readonly positionSec: number;
  readonly playing: boolean;
  readonly speedPending: boolean;
  readonly loop: TrainerRegion | null;
  readonly nowMs: number;
}

export type TrainerEvent =
  | { readonly type: 'start'; readonly region: TrainerRegion | null; readonly positionSec?: number }
  | ({ readonly type: 'frame' } & TrainerFrame)
  | { readonly type: 'seek'; readonly nowMs: number }
  | { readonly type: 'loopCleared' }
  | { readonly type: 'manualSpeed' }
  | { readonly type: 'off' };

export const TRAINER_OFF: TrainerState = Object.freeze({
  on: false,
  step: 0,
  passes: 0,
  finished: false,
  region: null,
  lastPos: null,
  seekAtMs: null,
  armed: false,
});

const validRegion = (r: TrainerRegion | null | undefined): r is TrainerRegion =>
  !!r && Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec;

export function sameTrainerRegion(a: TrainerRegion | null, b: TrainerRegion | null): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.startSec - b.startSec) < 1e-3 && Math.abs(a.endSec - b.endSec) < 1e-3;
}

const atStart = (region: TrainerRegion, pos: number | null): boolean =>
  pos !== null && Number.isFinite(pos) && pos >= region.startSec - ARM_SLACK_SEC && pos - region.startSec <= ARM_SLACK_SEC;

function startAt(region: TrainerRegion, positionSec: number | null): TrainerState {
  const r = { startSec: region.startSec, endSec: region.endSec };
  return { ...TRAINER_OFF, on: true, region: r, lastPos: positionSec, armed: atStart(r, positionSec) };
}

export function trainerReduce(state: TrainerState, event: TrainerEvent): TrainerState {
  switch (event.type) {
    case 'start':
      return validRegion(event.region) ? startAt(event.region, event.positionSec ?? null) : state;
    case 'off':
    case 'manualSpeed':
    case 'loopCleared':
      return state.on || state.finished ? TRAINER_OFF : state;
    case 'seek':
      return state.on ? { ...state, passes: 0, lastPos: null, seekAtMs: event.nowMs, armed: false } : state;
    case 'frame':
      return frame(state, event);
  }
}

function frame(state: TrainerState, f: TrainerFrame): TrainerState {
  if (!state.on) return state;
  if (!validRegion(f.loop)) return TRAINER_OFF;
  // A different part: start over at the first step.
  if (!sameTrainerRegion(state.region, f.loop)) return startAt(f.loop, f.positionSec);
  const pos = f.positionSec;
  if (!Number.isFinite(pos)) return state;
  const prev = state.lastPos;
  const next = { ...state, lastPos: pos };
  // The first frame after a start or a seek: the pass under way counts only if it begins at the loop start.
  if (prev === null) return { ...next, armed: atStart(f.loop, pos) };
  if (!f.playing || f.speedPending) return next;
  const span = f.loop.endSec - f.loop.startSec;
  if (prev - pos <= span / 2 || !atStart(f.loop, pos)) return next;
  // A user seek landing at the loop start: not a pass, but the pass from there counts.
  if (state.seekAtMs !== null && f.nowMs - state.seekAtMs < SEEK_GRACE_MS) return { ...next, armed: true };
  // A wrap ends a partial pass (started mid-loop): it only arms the count.
  if (!state.armed) return { ...next, armed: true };
  const passes = state.passes + 1;
  if (passes < PASSES_PER_STEP) return { ...next, passes };
  const step = Math.min(state.step + 1, STEPS.length - 1);
  if (step === STEPS.length - 1) return { ...next, on: false, finished: true, step, passes: 0 };
  return { ...next, step, passes: 0 };
}

/** The speed the trainer wants now, or null when it wants nothing. */
export function trainerRate(state: TrainerState): number | null {
  if (state.on || state.finished) return STEPS[state.step] ?? null;
  return null;
}

/** "75% · 2/3" for the transport pill while running; null otherwise. */
export function trainerLabel(state: TrainerState): string | null {
  if (!state.on) return null;
  const rate = STEPS[state.step];
  if (rate === undefined || rate === 1) return null;
  return `${Math.round(rate * 100)}% · ${Math.min(state.passes + 1, PASSES_PER_STEP)}/${PASSES_PER_STEP}`;
}

/** The live announcement for a step-up from `prev` to `next`, or null. */
export function trainerAnnouncement(prev: TrainerState, next: TrainerState): string | null {
  if (!prev.on || next.step <= prev.step || !sameTrainerRegion(prev.region, next.region)) return null;
  const rate = STEPS[next.step];
  return rate === undefined ? null : `Up to ${Math.round(rate * 100)}%`;
}

export const LOOP_TRAINER_NAME = 'Speed up as I loop';

/** What the switch will do, or is doing. */
export function trainerNote(state: TrainerState): string {
  const pct = (i: number) => `${Math.round((STEPS[i] ?? 1) * 100)}%`;
  if (state.on) return `${pct(state.step)} now, loop ${Math.min(state.passes + 1, PASSES_PER_STEP)} of ${PASSES_PER_STEP}. Then ${pct(state.step + 1)}.`;
  if (state.finished) return `Done, you are at ${pct(STEPS.length - 1)}. Turn on to go again.`;
  return `Starts at ${pct(0)}, faster every ${PASSES_PER_STEP} loops.`;
}

/** "1 of 3", beside the speed on the Speed button while it climbs; null otherwise. */
export function trainerPass(state: TrainerState): string | null {
  return trainerLabel(state) === null ? null : `${Math.min(state.passes + 1, PASSES_PER_STEP)} of ${PASSES_PER_STEP}`;
}
