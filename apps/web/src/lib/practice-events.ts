// Practice events for the KPI board (north star: weekly practising users, i.e. a
// visitor with at least one play session of 5+ minutes in a week).
//
// Every event goes to OUR OWN database (table practice_events, migrations 046 and 054) through the
// page queue (lib/practice-queue.ts -> POST /api/events). Not Vercel Analytics: Hobby records
// no custom events, and the KPI board and the admin page must be able to query them.
// The closed list in lib/practice-allowlist.ts keeps each event to one short fixed word (or
// none): no user id, job id, URL, song name or file name ever leaves this module, and the
// route refuses anything off that list again. Whether a song is a demo comes from the job row's
// is_demo; the job id is read here ONLY to remember, in memory, which songs already sent
// chords_view on this page. It is never sent.
//
// Flood control, per page load (this module's singleton is page-scoped):
//   • play_minutes  one per completed minute of AUDIO actually played, capped at 60.
//   • play_reach    once per step (REACH_STEPS_SEC) per opened song, so every step counts songs and
//                   can be compared with the one before it: where do people stop? The first
//                   REACH_SONGS_CAP songs a page, each with all its steps or none.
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
import { isDemoRow } from '@/lib/retention';
import { practiceQueue } from '@/lib/practice-queue';
import { PLAYABLE_STEMS, type LoopRegion, type StemName } from '@/lib/play/types';

export const HEARTBEAT_SEC = 60;
export const MINUTES_CAP = 60;
export const PER_EVENT_CAP = 20;
export const SETTLE_MS = 1500;
export const PLAY_START_GAP_MS = 60_000;
/** The steps of play_reach, in seconds of audio played. Step 1 is "the song made sound". */
export const REACH_STEPS_SEC = [1, 10, 20, 30, 45, 60] as const;
/** Songs a page. Counted in songs, not events: a song cut off halfway would read as someone who stopped. */
export const REACH_SONGS_CAP = 20;
/** How often the heartbeat reads the engine on its own (the engine's frames stop while hidden). */
export const HEARTBEAT_TICK_MS = 1000;
/** Jitter allowed between the audio clock and the wall clock on one sample. */
export const CLOCK_SLACK_SEC = 0.25;

export type DemoFlag = 'yes' | 'no';
/** 'yes' for a demo song: the job row's own `is_demo` (lib/retention.ts isDemoRow), the one definition of a demo song. */
export const demoFlag = (row: { is_demo?: boolean | null } | null | undefined): DemoFlag => (isDemoRow(row) ? 'yes' : 'no');

/** Each event's props as the call sites build them: at most one key, one fixed word. */
export interface PracticeProps {
  play_start: { demo: DemoFlag };
  play_minutes: { demo: DemoFlag };
  play_reach: { reach: `${'demo' | 'own'}${(typeof REACH_STEPS_SEC)[number]}` };
  loop_set: Record<string, never>;
  speed_change: { rate: '100' | '90' | '75' };
  part_mute: { part: StemName };
  chords_view: { mode: 'simple' | 'detailed' };
  set_list_add: Record<string, never>;
}
export type PracticeTrack = <K extends keyof PracticeProps>(name: K, props: PracticeProps[K]) => void;

/**
 * The production sender: the one prop's value (or null) onto the page queue. An event with
 * more than one prop is dropped (none is built that way; the allowlist allows one).
 */
export const queuePracticeEvent: PracticeTrack = (name, props) => {
  const values = Object.values(props);
  if (values.length > 1) return;
  practiceQueue.enqueue(name, values.length === 1 ? values[0] : null);
};

const RATE_PROP: ReadonlyMap<number, PracticeProps['speed_change']['rate']> = new Map([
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
  readonly track?: PracticeTrack;
  /** Milliseconds; only differences are used. */
  readonly now?: () => number;
  readonly setTimer?: (cb: () => void, ms: number) => () => void;
  readonly setTick?: (cb: () => void, ms: number) => () => void;
}

export function createPracticeEvents(deps: PracticeDeps = {}) {
  const track = deps.track ?? queuePracticeEvent;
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
  function emit<K extends keyof PracticeProps>(name: K, props: PracticeProps[K], cap: number): boolean {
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
  let reachSongs = 0;
  let lastPlayStart: number | null = null;
  const playStart = (demo: DemoFlag) => {
    const t = now();
    if (lastPlayStart !== null && t - lastPlayStart < PLAY_START_GAP_MS) return;
    emit('play_start', { demo }, PER_EVENT_CAP);
    lastPlayStart = t;
  };
  const chordsSeen = new Set<string>();

  return {
    heartbeat(demo: DemoFlag, read: () => HeartbeatSample): Heartbeat {
      let prev: { pos: number; at: number; playing: boolean } | null = null;
      let playedSec = 0;
      let minutes = 0;
      let reached = 0;
      let started = false;
      // Runs inside the engine's subscription (Player.tsx): it must never throw into the audio
      // path, whatever a sender or a snapshot does.
      const sample = (s: HeartbeatSample) => {
        try {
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
            const credit = Math.min(song / rate, wall + CLOCK_SLACK_SEC);
            if (credit > 0) {
              if (!started) {
                started = true;
                playStart(demo);
              }
              playedSec += credit;
              while (reached < REACH_STEPS_SEC.length && playedSec >= REACH_STEPS_SEC[reached]) {
                if (reached === 0) {
                  if (reachSongs >= REACH_SONGS_CAP) break; // stays at step 0: no step of this song is sent
                  reachSongs += 1;
                }
                emit('play_reach', { reach: `${demo === 'yes' ? 'demo' : 'own'}${REACH_STEPS_SEC[reached]}` }, Infinity);
                reached += 1;
              }
              while (playedSec >= (minutes + 1) * HEARTBEAT_SEC) {
                minutes += 1;
                emit('play_minutes', { demo }, MINUTES_CAP);
              }
            }
          }
          if (!playing) started = false;
          prev = { pos, at, playing };
        } catch {
          // Analytics must never break playback.
        }
      };
      let stopTick: (() => void) | null = setTick(() => {
        try {
          sample(read());
        } catch {
          // A reader that throws (a disposed engine) skips this tick.
        }
      }, HEARTBEAT_TICK_MS);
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
    chordsView(jobId: string, mode: PracticeProps['chords_view']['mode']) {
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
