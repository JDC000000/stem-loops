'use client';
/**
 * Loop trainer wiring (29C): feeds lib/play/loop-trainer.ts the engine snapshot
 * on every render (the player re-renders per frame) and applies each new step
 * through `onSpeed`, the same path as the ⋯ menu's speed buttons (so the step-ups
 * are remembered and logged like any speed change). The trainer's own speed
 * changes are NOT manual picks; the menu buttons call `manualSpeed()` first.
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
  trainerReduce,
} from '@/lib/play/loop-trainer';

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export interface LoopTrainer {
  readonly state: TrainerState;
  /** The pill text while running ("75% · 1/3"); null otherwise. */
  readonly label: string | null;
  /** The last step-up said aloud ("Up to 90%"); '' until the first. */
  readonly announcement: string;
  readonly toggle: () => void;
  readonly seek: () => void;
  readonly manualSpeed: () => void;
}

export function useLoopTrainer(snapshot: EngineSnapshot, onSpeed: ((rate: number) => void) | undefined): LoopTrainer {
  const [state, setState] = useState<TrainerState>(TRAINER_OFF);
  const [announcement, setAnnouncement] = useState('');
  const ref = useRef(state);
  const speedRef = useRef(onSpeed);
  speedRef.current = onSpeed;
  const snapRef = useRef(snapshot);
  snapRef.current = snapshot;

  const dispatch = useCallback((event: TrainerEvent) => {
    const prev = ref.current;
    const next = trainerReduce(prev, event);
    if (next === prev) return;
    ref.current = next;
    setState(next);
    const said = trainerAnnouncement(prev, next);
    if (said) setAnnouncement(said);
    // Apply a new step (a step-up, a restart on another part, or the start).
    const want = next.on || next.finished ? STEPS[next.step] : undefined;
    const had = prev.on ? STEPS[prev.step] : undefined;
    const rate = snapRef.current.playbackRate ?? 1;
    if (want !== undefined && (want !== had || !prev.on) && want !== rate) speedRef.current?.(want);
  }, []);

  // Each frame: pass detection, loop changes.
  const { positionSec, status, loop } = snapshot;
  const pending = !!snapshot.speedPending;
  useEffect(() => {
    if (!ref.current.on) return;
    dispatch({ type: 'frame', positionSec, playing: status === 'playing', speedPending: pending, loop, nowMs: nowMs() });
  }, [dispatch, positionSec, status, pending, loop]);

  // Speed no longer available (the engine refused it): nothing to train.
  const speedAvailable = !!onSpeed;
  useEffect(() => {
    if (!speedAvailable) dispatch({ type: 'off' });
  }, [dispatch, speedAvailable]);

  const toggle = useCallback(() => {
    if (ref.current.on) {
      dispatch({ type: 'off' });
      return;
    }
    const s = snapRef.current;
    if (!s.loop || !speedRef.current) return;
    dispatch({ type: 'start', region: s.loop, positionSec: s.positionSec });
  }, [dispatch]);
  const seek = useCallback(() => dispatch({ type: 'seek', nowMs: nowMs() }), [dispatch]);
  const manualSpeed = useCallback(() => dispatch({ type: 'manualSpeed' }), [dispatch]);

  return { state, label: trainerLabel(state), announcement, toggle, seek, manualSpeed };
}
