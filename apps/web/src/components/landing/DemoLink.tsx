'use client';

// "Try the demo" (28C PR-19, ASTRA post-launch): a plain text link under the home form for someone
// with no song to hand. It is a LINK, not a button: lime stays with the form's one primary action
// (brand: links are never lime), so it uses the page's standalone-link style (.more-link: white,
// underlined, 44px tall). The demo is shown once (A4); this only takes you to it.
//
// Without JavaScript it is an ordinary in-page link to #demo (HomeDemo's section). With it, the
// page scrolls to the demo card and focus lands on the card's "Play the demo" button, so a keyboard
// or screen-reader user is where a tap would put them. Off the home page (no #demo) it is followed.
export const DEMO_LINK_TEXT = 'Try the demo';

export function DemoLink() {
  return (
    <p className="demo-jump more-link">
      <a
        href="#demo"
        data-testid="home-demo-link"
        onClick={(e) => {
          const demo = document.getElementById('demo');
          if (!demo) return;
          e.preventDefault();
          const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          demo.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
          demo.querySelector<HTMLButtonElement>('.demo-play')?.focus({ preventScroll: true });
        }}
      >
        {DEMO_LINK_TEXT}
      </a>
    </p>
  );
}
