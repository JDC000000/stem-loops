'use client';

// "Try the demo" (28C PR-19, ASTRA post-launch): a plain text link under the home form for someone
// with no song to hand. It is a LINK, not a button: lime stays with the form's one primary action
// (brand: links are never lime), so it uses the page's standalone-link style (.more-link: white,
// underlined, 44px tall). The demo is shown once (A4); this only takes you to it.
//
// Without JavaScript it is an ordinary in-page link to #demo (HomeDemo's section). With it, the
// page scrolls to the demo card and focus lands on the card's "Play the demo" button, so a keyboard
// or screen-reader user is where a tap would put them. Off the home page (no #demo) it is followed.
// It shows only below 1040px: on a wide screen the demo card is already beside the form (landing.css).
import type { MouseEvent } from 'react';

export const DEMO_LINK_TEXT = 'Try the demo';

/** Marks the link that opened the demo player, for one open (HomeDemo reads and clears it). */
export const DEMO_OPENER = 'data-demo-opener';

/** The click handler of every in-page link to #demo (the home switch has one too). Following the
 *  link itself would add a history entry, which closes a demo that is open (lib/ui/back-to-close). */
export function goToDemo(e: MouseEvent<HTMLAnchorElement>): void {
  // A modified or non-primary click (new tab, new window, download...) is the browser's.
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const demo = document.getElementById('demo');
  if (!demo) return;
  e.preventDefault();
  scrollToDemo(demo);
  // The URL says #demo, as it would without JS. replaceState neither scrolls nor adds a
  // history entry; history.state is passed back so Next's router state is kept.
  history.replaceState(history.state, '', '#demo');
}

function scrollToDemo(demo: HTMLElement): void {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  demo.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  demo.querySelector<HTMLButtonElement>('.demo-play')?.focus({ preventScroll: true });
}

/** "Open the full song" (the home switch): scrolls to the demo card, as goToDemo does, and presses
 *  its "Play the demo" there, so the visitor sees "Opening the player…" (or the error, with the
 *  button to try again) instead of a link that seems to do nothing (29C phone test 2). The card's
 *  own button then works as always; closing the player gives focus back to this link. Opening or
 *  already open: only the scroll. Without the card it is followed.
 *  Unlike goToDemo it leaves the URL as it is: with #demo in it, the browser's Back (which closes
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
  // #demo already in the address ("Try the demo", or arriving at /#demo): take it off first, or
  // Back (which closes the player) scrolls to the card and drops focus, as above (round 3).
  if (location.hash === '#demo') history.replaceState(history.state, '', location.pathname + location.search);
  play.click();
}

export function DemoLink() {
  return (
    <p className="demo-jump more-link">
      <a
        href="#demo"
        data-testid="home-demo-link"
        onClick={goToDemo}
      >
        {DEMO_LINK_TEXT}
      </a>
    </p>
  );
}
