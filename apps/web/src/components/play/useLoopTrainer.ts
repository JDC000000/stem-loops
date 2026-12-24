'use client';
/**
 * Loop trainer wiring (29C): feeds lib/play/loop-trainer.ts the engine snapshot
 * on every render (the player re-renders per frame) and applies each new step
 * through `onTrainerSpeed`: the engine rate is set, but the step is NOT saved as
 * the song's remembered speed nor logged as a speed_change (that is `onSpeed`, the
 * ⋯ menu's speed buttons, which call `manualSpeed()` first and so turn the
 * trainer off; a manual pick is remembered as before).
 *
 * Speed memory: turning the trainer off before it finishes (its toggle, the loop
 * cleared, the part gone) puts back the speed that was playing when it started.
 * Finishing at 100% stays at 100%. If speed stops being available, or the
 * engine settles on a rate the trainer did not ask for, the trainer turns off:
 * the pill never shows a trainer step the song is not playing at.
 *
 * Renders: the reducer's state changes on every frame (`lastPos`), but only the
 * fields the screen shows (on, step, passes, finished, region) set React state.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { EngineSnapshot } from '@/lib/play/types';
import {
  STEPS,
  TRAINER_OFF,
  type TrainerEvent,
  type TrainerState,
  trainerAnnouncement,
  trainerLabel,
  sameTrainerRegion,
  trainerReduce,
} from '@/lib/play/loop-trainer';

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export interface LoopTrainer {
  readonly state: TrainerState;
  /** The pill text while running ("75% · 1/3"); null otherwise. */
  readonly label: string | null;
  /** The last step-up said aloud ("Up to 90%"); '' at each start, restart and off. */
  readonly announcement: string;
  readonly toggle: () => void;
  readonly seek: () => void;
  readonly manualSpeed: () => void;
}

/** True when the screen would show something different (`lastPos`, `seekAtMs` and `armed` are not shown). */
function shownChange(a: TrainerState, b: TrainerState): boolean {
  return a.on !== b.on || a.step !== b.step || a.passes !== b.passes || a.finished !== b.finished || !sameTrainerRegion(a.region, b.region);
}

export function useLoopTrainer(
  snapshot: EngineSnapshot,
  onSpeed: ((rate: number) => void) | undefined,
  onTrainerSpeed: ((rate: number) => void) | undefined,
): LoopTrainer {
  const [state, setState] = useState<TrainerState>(TRAINER_OFF);
  const [announcement, setAnnouncement] = useState('');
  const ref = useRef(state);
  const applyRef = useRef(onTrainerSpeed);
  applyRef.current = onTrainerSpeed;
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;
  /** The speed playing when the trainer started: put back if it is turned off before it finishes. */
  const priorRef = useRef(1);

  const dispatch = useCallback((event: TrainerEvent) => {
    const prev = ref.current;
    const next = trainerReduce(prev, event);
    if (next === prev) return;
    ref.current = next;
    if (shownChange(prev, next)) setState(next);
    const rate = snapRef.current.playbackRate ?? 1;
    // Where the engine is heading: a rate still pending (the first slow-down warms up) counts as set.
    const target = snapRef.current.pendingRate ?? rate;
    // Started, or started over on another part: a new run, so a repeat of an earlier "Up to 90%" is said again.
    if (next.on && (!prev.on || !sameTrainerRegion(prev.region, next.region))) {
      if (!prev.on) priorRef.current = target;
      setAnnouncement('');
    }
    const said = trainerAnnouncement(prev, next);
    if (said) setAnnouncement(said);
    // Off before finishing: clear the live text and put the earlier speed back
    // (not for a manual pick: the user's own speed follows at once).
    if (prev.on && !next.on && !next.finished) {
      setAnnouncement('');
      const prior = priorRef.current;
      if (event.type !== 'manualSpeed' && prior !== target) applyRef.current?.(prior);
      return;
    }
    // Apply a new step (a step-up, a restart on another part, or the start).
    const want = next.on || next.finished ? STEPS[next.step] : undefined;
    const had = prev.on ? STEPS[prev.step] : undefined;
    if (want !== undefined && (want !== had || !prev.on) && want !== target) applyRef.current?.(want);
  }, []);

  // Each frame: pass detection, loop changes.
  const { positionSec, status, loop, playbackRate } = snapshot;
  const pending = !!snapshot.speedPending;
  useEffect(() => {
    if (!ref.current.on) return;
    dispatch({ type: 'frame', positionSec, playing: status === 'playing', speedPending: pending, loop, nowMs: nowMs() });
  }, [dispatch, positionSec, status, pending, loop]);

  // The engine settled on a rate the trainer did not ask for (the stretch
  // failed, or the rate was refused): stop, so the pill cannot read "75%"
  // while the song plays at 100%.
  const settledRate = pending ? null : (playbackRate ?? 1);
  const shownOn = state.on;
  const shownStep = state.step;
  useEffect(() => {
    // Rendered values on both sides (a step-up this frame has not rendered yet), and still that step.
    const s = ref.current;
    if (!shownOn || settledRate === null || settledRate === STEPS[shownStep]) return;
    if (s.on && s.step === shownStep) dispatch({ type: 'off' });
  }, [dispatch, settledRate, shownOn, shownStep]);

  // Speed no longer available (the engine refused it): nothing to train.
  const speedAvailable = !!onSpeed && !!onTrainerSpeed;
  useEffect(() => {
    if (!speedAvailable) dispatch({ type: 'off' });
  }, [dispatch, speedAvailable]);

  const toggle = useCallback(() => {
    if (ref.current.on) {
      dispatch({ type: 'off' });
      return;
    }
    const s = snapRef.current;
    if (!s.loop || !applyRef.current) return;
    dispatch({ type: 'start', region: s.loop, positionSec: s.positionSec });
  }, [dispatch]);
  const seek = useCallback(() => dispatch({ type: 'seek', nowMs: nowMs() }), [dispatch]);
  const manualSpeed = useCallback(() => dispatch({ type: 'manualSpeed' }), [dispatch]);

  return { state, label: trainerLabel(state), announcement, toggle, seek, manualSpeed };
}
