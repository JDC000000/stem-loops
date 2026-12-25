// Data and pure helpers for the home page's vocals switch (components/landing/HomeSwitch.tsx).
// Kept free of imports so node's test runner can load it as it is (test/home-switch.test.mjs).

/** The two clips (public/audio/home-switch/), cut from the demo's stems: see that folder's README. */
export const SWITCH_CLIPS = {
  full: '/audio/home-switch/lucky-ticket-chorus-full.m4a',
  band: '/audio/home-switch/lucky-ticket-chorus-no-vocals.m4a',
} as const;

/** Eight bars at 102 bpm: the loop length. */
export const SWITCH_LOOP_SEC = (8 * 4 * 60) / 102;

/**
 * Each clip carries this much of the song before and after the eight bars, and plays only the bars
 * in between (loopStart/loopEnd). An encoded clip can gain or lose a few milliseconds at its very
 * start (encoder priming, decoded differently by each browser); with real audio on both sides of
 * the loop, that never lands inside the loop, so the wrap has no gap and both clips stay in step.
 */
export const SWITCH_PAD_SEC = 0.25;

export const SWITCH_KICKER = 'Try it · no account needed';
/** The same line for someone who has an account (landing.css .signed-in-only, decided before first paint). */
export const SWITCH_KICKER_SIGNED_IN = 'Demo song';
export const SWITCH_FACTS = 'The Royal Sundowners · the chorus, on repeat';
export const SWITCH_ERROR = 'The sound didn’t load. Check your connection and try again.';

export type Vocals = 'on' | 'off';
export type SwitchPhase = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

/** The line under the song's name: what it is, and what is happening. Never longer than the first, so the card
 *  keeps its height (a failed load may take two lines). */
export function switchLine(phase: SwitchPhase, vocals: Vocals): string {
  if (phase === 'loading') return 'Getting the band ready…';
  if (phase === 'error') return SWITCH_ERROR;
  return phase === 'playing' && vocals === 'off' ? 'Vocals off: sing along with the band.' : SWITCH_FACTS;
}

/**
 * 29B R11: on a slow phone the switch's Play shows seconds before the page's scripts run, and a tap in
 * that window was lost. The landing's inline boot script (app/(landing)/layout.tsx) runs this: a tap
 * on Play that is not ready yet (no data-ready, which HomeSwitch sets on mount) puts this class on
 * <html>, and HomeSwitch, once mounted, takes it as the tap and starts. Plain ES5, no globals.
 */
export const SWITCH_EARLY_TAP_CLASS = 'switch-early-tap';
export const SWITCH_EARLY_TAP_BOOT =
  "document.addEventListener('click',function(e){try{var b=e.target&&e.target.closest&&e.target.closest('[data-testid=\"home-switch-play\"]');" +
  `if(b&&!b.hasAttribute('data-ready'))document.documentElement.classList.add('${SWITCH_EARLY_TAP_CLASS}')}catch(x){}},true);`;

/** HomeDemo fires this on window when it opens the full player, so the switch's loop never plays under it. */
export const DEMO_OPEN_EVENT = 'stem-loops:demo-open';

/**
 * 29B round 2 A-Q3 (round 1 R11, for the demo card): the same early tap, for "Play the full song"
 * (and the one-line "Try a demo song" that stands in for the card on a returning player's phone).
 * A tap on either before HomeDemo has mounted (no data-ready) puts this class on <html>, and
 * HomeDemo, once mounted, opens the player as if tapped. Plain ES5, no globals.
 */
export const DEMO_EARLY_TAP_CLASS = 'demo-early-tap';
export const DEMO_EARLY_TAP_BOOT =
  "document.addEventListener('click',function(e){try{var b=e.target&&e.target.closest&&e.target.closest('[data-testid=\"home-demo-play\"],[data-testid=\"home-demo-line\"]');" +
  `if(b&&!b.hasAttribute('data-ready'))document.documentElement.classList.add('${DEMO_EARLY_TAP_CLASS}')}catch(x){}},true);`;
