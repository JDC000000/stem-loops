'use client';

// "Open the full song" on the home switch (HomeSwitch.tsx): opens the demo card's player from a link.
// ("Try the demo", the phone link under the form, is gone: the card it jumped to is the next thing down.)
import type { MouseEvent } from 'react';

/** Marks the link that opened the demo player, for one open (HomeDemo reads and clears it). */
export const DEMO_OPENER = 'data-demo-opener';

function scrollToDemo(demo: HTMLElement): void {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  demo.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  demo.querySelector<HTMLButtonElement>('.demo-play')?.focus({ preventScroll: true });
}

/** "Open the full song" (the home switch): scrolls to the demo card and presses
 *  its "Play the demo" there, so the visitor sees "Opening the player…" (or the error, with the
 *  button to try again) instead of a link that seems to do nothing (29C phone test 2). The card's
 *  own button then works as always; closing the player gives focus back to this link. Opening or
 *  already open: only the scroll. Without the card it is followed.
 *  It leaves the URL as it is: with #demo in it, the browser's Back (which closes
 *  the player) scrolled the page to the card and dropped focus to the body (#1082 round 2). */
export function openDemo(e: MouseEvent<HTMLAnchorElement>): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const demo = document.getElementById('demo');
  if (!demo) return;
  e.preventDefault();
  scrollToDemo(demo);
  const play = demo.querySelector<HTMLButtonElement>('.demo-play');
  // HomeDemo's data-demo-state: a poster or an error can be opened; opening or open is left so.
  const idle = demo.dataset.demoState === 'poster' || demo.dataset.demoState === 'error';
  if (!play || !idle) return;
  // HomeDemo's open() takes this mark (DEMO_OPENER), so closing the player focuses this link.
  e.currentTarget.setAttribute(DEMO_OPENER, '');
  // #demo already in the address (arriving at /#demo): take it off first, or
  // Back (which closes the player) scrolls to the card and drops focus, as above (round 3).
  if (location.hash === '#demo') history.replaceState(history.state, '', location.pathname + location.search);
  play.click();
}
