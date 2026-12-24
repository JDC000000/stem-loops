// /loops, signed OUT: the Download loops product page.
//
// Design sign-off D4b (audit #15, 2026-12-07): about 40 words of copy. A signed-out visitor who
// pressed "Download loops" in the nav asked "what is this?"; the answer is one line, the retention
// rule once with the same "Download what you want to keep" data-safety line the signed-in page
// carries (LoopsView.tsx), then sign-in one click on with a return path back here. The spec
// sheet, steps, example WAV and rights section are gone; the full policy is on /pricing and
// /terms, both linked from the footer. Uploads need an account, so sign-in stays the main action.
//
// A deep link with ?job=<id> still redirects to sign-in (app/loops/page.tsx).
//
// Server component, no client JS. Styled by styles/loops-page.css (`lp-` classes).

import LoopPackPreview from "./LoopPackPreview";

export const LOOPS_SIGN_IN_HREF = `/login?return_to=${encodeURIComponent("/loops")}`;

export default function LoopsIntro() {
  return (
    <>
      <main className="lp-wrap lp-intro" id="main" data-testid="loops-intro">
        <header className="lp-head">
          <h1 className="lp-h1">Download loops</h1>
          <p className="lp-lede">
            Choose the parts of a song you want and get one-bar WAV loops for your DAW.
          </p>
          {/* 29C (ST-8): the primary action is the first thing after the promise, then a picture
              of the product, then the retention rule once, quietly. */}
          <div className="lp-cta-row">
            <a
              className="jp-primary lp-cta"
              href={LOOPS_SIGN_IN_HREF}
              data-testid="loops-intro-sign-in"
            >
              Sign in to download loops
            </a>
            <a className="lp-link" href="/">
              No song yet? Paste one on the home page
            </a>
          </div>
        </header>
        <LoopPackPreview />
        <p className="lp-window" data-testid="loops-intro-retention">
          On Free, songs are kept 24 hours after you split them. Download what
          you want to keep.
        </p>
      </main>
      {/* The marketing footer's links, in this page's own styles (landing.css does not load here). */}
      <footer
        className="lp-foot lp-intro-foot"
        data-testid="loops-intro-footer"
      >
        <nav aria-label="Products" className="lp-foot-links">
          <a className="lp-link" href="/">
            Play along
          </a>
          <a className="lp-link" href="/loops" aria-current="page">
            Download loops
          </a>
          <a className="lp-link" href="/pricing">
            Pricing
          </a>
        </nav>
        <nav aria-label="Legal" className="lp-foot-links">
          <a className="lp-link" href="/terms">
            Terms
          </a>
          <a className="lp-link" href="/privacy">
            Privacy
          </a>
        </nav>
      </footer>
    </>
  );
}
