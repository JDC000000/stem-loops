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
import { FREE_RETENTION_HOURS } from "@/lib/retention";
import { retentionWords } from "@/lib/loops/availability";

export { retentionWords };

/** 29C round 3 (reviews R2 major 1 / M3): the retention line, built from lib/retention.ts so it
 *  cannot drift. Only the signed-in Free rule is stated: a song added under a free account (on or
 *  after FREE_7D_CUTOVER, i.e. from today) keeps FREE_RETENTION_HOURS. The 24 h rule
 *  (RETENTION_HOURS) covers songs added WITHOUT an account, which this page cannot offer: uploads
 *  need sign-in (#836) and links are paused, so naming it would describe a path that does not exist. */
export const LOOPS_INTRO_RETENTION =
  `With a free account, songs you add are kept ${retentionWords(FREE_RETENTION_HOURS)}. Download what you want to keep.`;

export const LOOPS_SIGN_IN_HREF = `/login?return_to=${encodeURIComponent("/loops")}`;

export default function LoopsIntro() {
  return (
    <>
      <main className="lp-wrap lp-intro" id="main" data-testid="loops-intro">
        <header className="lp-head">
          <h1 className="lp-h1">Download loops</h1>
          <p className="lp-lede">
            Choose the parts of a song you want and get bar-length WAV loops for your DAW.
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
              No song yet? Paste one in Play along
            </a>
          </div>
        </header>
        <LoopPackPreview />
        <p className="lp-window" data-testid="loops-intro-retention">
          {LOOPS_INTRO_RETENTION}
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
          <a className="lp-link" href="/history">
            Song library
          </a>
          <a className="lp-link" href="/loops" aria-current="page">
            Download loops
          </a>
        </nav>
        {/* 29B round 2 A-Q8: the same links, in the same order, as the site footer (SiteChrome.tsx SiteFooter). */}
        <nav aria-label="Help and legal" className="lp-foot-links">
          <a className="lp-link" href="/pricing">
            Pricing
          </a>
          <a className="lp-link" href="/help">
            Help
          </a>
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
