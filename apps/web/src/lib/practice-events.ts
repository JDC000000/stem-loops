// Practice events for the KPI board (north star: weekly practising users, i.e. a
// visitor with at least one play session of 5+ minutes in a week).
//
// Every event goes through trackEvent (lib/analytics.ts), whose typed allowlist and
// runtime value check keep the props closed and categorical: no user id, job id, URL,
// song name or file name ever leaves this module. The job id is read here ONLY to
// answer "is this a demo song?" (demo-catalog prefix) and to remember, in memory, which
// songs already sent chords_view on this page. It is never sent.
//
// Flood control, per page load (this module's singleton is page-scoped):
//   • play_minutes  one per completed minute of AUDIO actually played, capped at 60.
//   • play_start    once per real start of audio, at most one per PLAY_START_GAP_MS.
//   • loop_set, speed_change, part_mute, set_list_add: trailing "settle" debounce
//     (SETTLE_MS after the last change; only the final state is reported), then a cap
//     of PER_EVENT_CAP each.
//   • chords_view   once per song per page (and at most PER_EVENT_CAP songs).
//
// Playing time is measured from the ENGINE: the position it reports (read from the
// AudioContext clock, so a suspended context does not advance it), turned into audio
// seconds by the playback rate, folded across loop wraps, and never more than the wall
// time between two samples (so a seek forward is not credited as playing). Paused,
// ended, or hidden with the context stopped: the position does not move, nothing counts.
import { trackEvent, type AnalyticsEvents } from '@/lib/analytics';
import { demoForJobId } from '@/lib/demo-catalog';
import { PLAYABLE_STEMS, type LoopRegion, type StemName } from '@/lib/play/types';

export const HEARTBEAT_SEC = 60;
export const MINUTES_CAP = 60;
export const PER_EVENT_CAP = 20;
export const SETTLE_MS = 1500;
export const PLAY_START_GAP_MS = 60_000;
/** How often the heartbeat reads the engine on its own (the engine's frames stop while hidden). */
export const HEARTBEAT_TICK_MS = 1000;
/** Jitter allowed between the audio clock and the wall clock on one sample. */
export const CLOCK_SLACK_SEC = 0.25;

export type DemoFlag = 'yes' | 'no';
export const demoFlag = (jobId: string): DemoFlag => (demoForJobId(jobId) ? 'yes' : 'no');

const RATE_PROP: ReadonlyMap<number, AnalyticsEvents['speed_change']['rate']> = new Map([
  [1, '100'],
  [0.9, '90'],
  [0.75, '75'],
]);

/** What the heartbeat reads from an engine snapshot. */
export interface HeartbeatSample {
  readonly status: string;
  readonly positionSec: number;
  readonly playbackRate?: number;
  readonly loop: LoopRegion | null;
}

export interface Heartbeat {
  /** Feed one engine snapshot (the engine's own subscription calls this on every frame). */
  sample(s: HeartbeatSample): void;
  /** Stop the tick. Safe to call twice. */
  stop(): void;
}

export interface PracticeDeps {
  readonly track?: typeof trackEvent;
  /** Milliseconds; only differences are used. */
  readonly now?: () => number;
  readonly setTimer?: (cb: () => void, ms: number) => () => void;
  readonly setTick?: (cb: () => void, ms: number) => () => void;
}

export function createPracticeEvents(deps: PracticeDeps = {}) {
  const track = deps.track ?? trackEvent;
  const now = deps.now ?? (() => Date.now());
  const setTimer =
    deps.setTimer ??
    ((cb: () => void, ms: number) => {
      const t = setTimeout(cb, ms);
      return () => clearTimeout(t);
    });
  const setTick =
    deps.setTick ??
    ((cb: () => void, ms: number) => {
      const t = setInterval(cb, ms);
      return () => clearInterval(t);
    });

  const sent = new Map<string, number>();
  function emit<K extends keyof AnalyticsEvents>(name: K, props: AnalyticsEvents[K], cap: number): boolean {
    const n = sent.get(name) ?? 0;
    if (n >= cap) return false;
    sent.set(name, n + 1);
    track(name, props);
    return true;
  }
  const pending = new Map<string, () => void>();
  const settle = (key: string, fire: () => void) => {
    pending.get(key)?.();
    pending.set(
      key,
      setTimer(() => {
        pending.delete(key);
        fire();
      }, SETTLE_MS),
    );
  };
  let lastPlayStart: number | null = null;
  const playStart = (demo: DemoFlag) => {
    const t = now();
    if (lastPlayStart !== null && t - lastPlayStart < PLAY_START_GAP_MS) return;
    if (emit('play_start', { demo }, PER_EVENT_CAP)) lastPlayStart = t;
  };
  const chordsSeen = new Set<string>();

  return {
    heartbeat(demo: DemoFlag, read: () => HeartbeatSample): Heartbeat {
      let prev: { pos: number; at: number; playing: boolean } | null = null;
      let playedSec = 0;
      let minutes = 0;
      let started = false;
      const sample = (s: HeartbeatSample) => {
        const at = now();
        const playing = s.status === 'playing';
        const pos = s.positionSec;
        if (!Number.isFinite(pos)) return;
        if (prev && prev.playing) {
          let song = pos - prev.pos;
          const loop = s.loop;
          if (song < 0 && loop && prev.pos >= loop.startSec && prev.pos <= loop.endSec && pos >= loop.startSec && pos < loop.endSec) {
            song += loop.endSec - loop.startSec;
          }
          const r = s.playbackRate;
          const rate = typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 1;
          const wall = (at - prev.at) / 1000;
          const credit = Math.max(0, Math.min(song / rate, wall + CLOCK_SLACK_SEC));
          if (credit > 0) {
            if (!started) {
              started = true;
              playStart(demo);
            }
            playedSec += credit;
            while (playedSec >= (minutes + 1) * HEARTBEAT_SEC) {
              minutes += 1;
              emit('play_minutes', { demo }, MINUTES_CAP);
            }
          }
        }
        if (!playing) started = false;
        prev = { pos, at, playing };
      };
      let stopTick: (() => void) | null = setTick(() => sample(read()), HEARTBEAT_TICK_MS);
      return {
        sample,
        stop() {
          stopTick?.();
          stopTick = null;
        },
      };
    },
    loopSet(region: LoopRegion | null) {
      settle('loop', () => {
        if (region) emit('loop_set', {}, PER_EVENT_CAP);
      });
    },
    speed(rate: number) {
      const prop = RATE_PROP.get(rate);
      if (!prop) return;
      settle('speed', () => emit('speed_change', { rate: prop }, PER_EVENT_CAP));
    },
    mute(part: StemName, muted: boolean) {
      if (!(PLAYABLE_STEMS as readonly string[]).includes(part)) return;
      settle(`mute:${part}`, () => {
        if (muted) emit('part_mute', { part }, PER_EVENT_CAP);
      });
    },
    chordsView(jobId: string, mode: AnalyticsEvents['chords_view']['mode']) {
      if (chordsSeen.has(jobId)) return;
      chordsSeen.add(jobId);
      emit('chords_view', { mode }, PER_EVENT_CAP);
    },
    setListAdd() {
      settle('set_list', () => emit('set_list_add', {}, PER_EVENT_CAP));
    },
  };
}

export type PracticeEvents = ReturnType<typeof createPracticeEvents>;

/** The page's one tracker (module scope = one page load). */
export const practiceEvents: PracticeEvents = createPracticeEvents();
