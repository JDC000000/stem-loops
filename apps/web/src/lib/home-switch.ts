// Data and pure helpers for the home page's vocals switch (components/landing/HomeSwitch.tsx).
// Kept free of imports so node's test runner can load it as it is (test/home-switch.test.mjs).

/** The two clips (public/audio/home-switch/), cut from the demo's stems: see that folder's README. */
export const SWITCH_CLIPS = {
  full: '/audio/home-switch/lucky-ticket-chorus-full.m4a',
  band: '/audio/home-switch/lucky-ticket-chorus-no-vocals.m4a',
} as const;

/** Eight bars at 102 bpm: the loop length, so the chord timeline below wraps with the audio. */
export const SWITCH_LOOP_SEC = (8 * 4 * 60) / 102;

/**
 * Each clip carries this much of the song before and after the eight bars, and plays only the bars
 * in between (loopStart/loopEnd). An encoded clip can gain or lose a few milliseconds at its very
 * start (encoder priming, decoded differently by each browser); with real audio on both sides of
 * the loop, that never lands inside the loop, so the wrap has no gap and both clips stay in step.
 */
export const SWITCH_PAD_SEC = 0.25;

/**
 * The chords of those eight bars (the demo's own chord track, test/fixtures/demo-chords/
 * lucky-ticket.json, from 110.885 s, slivers under 0.4 s merged), in seconds from the loop start.
 */
export const SWITCH_CHORDS: readonly (readonly [number, string])[] = [
  [0, 'A'],
  [2.45, 'E:min7'],
  [4.95, 'A'],
  [7.08, 'E:min7'],
  [9.11, 'G'],
  [9.58, 'A'],
  [10.41, 'A:7'],
  [12.08, 'G:maj7'],
  [14.3, 'D:maj7'],
  [16.61, 'A'],
  [17.63, 'F#:min7'],
];

export const SWITCH_KICKER = 'Try it · no account needed';
/** The same line for someone who has an account (landing.css .signed-in-only, decided before first paint). */
export const SWITCH_KICKER_SIGNED_IN = 'Demo song';
export const SWITCH_FACTS = 'The Royal Sundowners · the chorus, on repeat';
export const SWITCH_ERROR = 'The sound didn’t load. Check your connection and try again.';

export type Vocals = 'on' | 'off';
export type SwitchPhase = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

/** The line under the switch: what you are hearing, in plain words. */
export function switchLine(phase: SwitchPhase, vocals: Vocals): string {
  if (phase !== 'playing') return 'Press play, then flip the switch.';
  return vocals === 'off'
    ? 'Vocals off: that’s the band without the singer. Sing along with them.'
    : 'Vocals on: the whole band. Flip the switch to take the vocals out.';
}

/** Index of the chord sounding at `t` seconds into the loop. */
export function chordIndexAt(t: number): number {
  const x = ((t % SWITCH_LOOP_SEC) + SWITCH_LOOP_SEC) % SWITCH_LOOP_SEC;
  let i = 0;
  while (i + 1 < SWITCH_CHORDS.length && SWITCH_CHORDS[i + 1][0] <= x) i += 1;
  return i;
}


/** HomeDemo fires this on window when it opens the full player, so the switch's loop never plays under it. */
export const DEMO_OPEN_EVENT = 'stem-loops:demo-open';
