import { IconSprite } from '@/components/landing/Icons';
import { SignedInHint } from '@/components/landing/SignedInHint';
import { PICK_UP_EXPECTED_CLASS, PICK_UP_SHOWN_KEY } from '@/lib/pick-up';
import { DEMO_EARLY_TAP_BOOT, SWITCH_EARLY_TAP_BOOT } from '@/lib/home-switch';
import '@/styles/landing.css';
import '@/styles/landing-color.css';

// JetBrains Mono is loaded app-wide by app/layout.tsx (it sets --font-jbm on <html>).

// (3) a device that showed "Pick up where you left off" last time, and still holds a session
// cookie, gets html.pick-up-expected: its space above the paste box is held before first paint
// (components/landing/PickUpCard.tsx), and the demo card is one line (landing.css). The cookie test is lib/session-hint.ts hasSessionCookie.
// The flag is the card's last height in px ('0' = nothing to show), so the held space matches it.
const PICK_UP_BOOT =
  `try{var h=+localStorage.getItem('${PICK_UP_SHOWN_KEY}'),d=document.documentElement;if(h>0&&/(?:^|;\\s*)sb-[^=;]+-auth-token(?:\\.\\d+)?=[^;]/.test(document.cookie))` +
  `{d.classList.add('${PICK_UP_EXPECTED_CLASS}');d.style.setProperty('--pick-up-h',Math.min(Math.max(h,120),400)+'px')}}catch(e){}`;

const INLINE_BOOT =
  PICK_UP_BOOT +
  "document.documentElement.classList.add('js');" +
  "document.addEventListener('submit',function(e){if(e.target&&e.target.id==='tool')e.preventDefault()},true);" +
  // (4) 29B R11: a tap on the demo switch's Play before hydration is remembered (lib/home-switch.ts).
  SWITCH_EARLY_TAP_BOOT +
  // (5) 29B round 2 A-Q3: the same for the demo card's "Play the full song" (lib/home-switch.ts).
  DEMO_EARLY_TAP_BOOT +
  signedInHint();

// Landing, /terms and /privacy. The job and history pages keep their own styles: this
// group's stylesheet only loads here, and the landing hands off to a job with a full
// navigation so it never follows the user there.
export default function LandingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="sl-root">
      {/* Inline, before any markup: (1) mark JS so JS-only parts (lanes, players) show without a
          flash; (2) never let the tool form do a native GET submit (a tap before hydration would
          reload the page as /?source=… and lose the input). React's onSubmit still runs. */}
      <script dangerouslySetInnerHTML={{ __html: INLINE_BOOT }} />
      <noscript>
        <p className="noscript">The tool and the audio example need JavaScript.</p>
      </noscript>
      <SignedInHint />
      <IconSprite />
      {children}
    </div>
  );
}

/** (3) html.signed-in-hint when this browser holds a session cookie (lib/session-hint.ts
 *  hasSessionCookie): a returning player gets the home page without "What you
 *  get" and the questions (landing.css), decided before first paint so nothing moves. A hint only: no auth decision rests on it. */
function signedInHint(): string {
  return `try{if(/(?:^|;\\s*)sb-[^=;]+-auth-token(?:\\.\\d+)?=[^;]/.test(document.cookie))document.documentElement.classList.add('signed-in-hint')}catch(e){}`;
}
