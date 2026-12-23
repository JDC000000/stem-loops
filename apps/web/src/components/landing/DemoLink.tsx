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

/** The click handler of every in-page link to #demo (the home switch has one too). Following the
 *  link itself would add a history entry, which closes a demo that is open (lib/ui/back-to-close). */
export function goToDemo(e: MouseEvent<HTMLAnchorElement>): void {
  // A modified or non-primary click (new tab, new window, download...) is the browser's.
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const demo = document.getElementById('demo');
  if (!demo) return;
  e.preventDefault();
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  demo.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  demo.querySelector<HTMLButtonElement>('.demo-play')?.focus({ preventScroll: true });
  // The URL says #demo, as it would without JS. replaceState neither scrolls nor adds a
  // history entry; history.state is passed back so Next's router state is kept.
  history.replaceState(history.state, '', '#demo');
}

/** "Open the full song" (the home switch): opens the demo player at once, from this tap, instead of
 *  only scrolling to the card where "Play the demo" was one more tap (29C phone test 2). The tap
 *  is the user's gesture, so the player may start sound. Without the card it behaves as goToDemo. */
export function openDemo(e: MouseEvent<HTMLAnchorElement>): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const demo = document.getElementById('demo');
  const play = demo?.querySelector<HTMLButtonElement>('.demo-play');
  // Opening or already open (HomeDemo's data-demo-state): leave it so, as before.
  const idle = demo?.dataset.demoState === 'poster' || demo?.dataset.demoState === 'error';
  if (!play || !idle) return goToDemo(e);
  e.preventDefault();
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
