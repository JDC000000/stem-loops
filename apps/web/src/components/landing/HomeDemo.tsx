'use client';

// The home page's ONE demo card (2026-12-24: it joins the vocals switch, HomeSwitch.tsx, and the
// "Play a full song" card that stood under it). Hear the chorus and flip the switch, then "Play the
// full song", or one of the other two demo songs, in the real player. Signed out works (DB-12a).
// It stands UNDER the paste box on a phone (pasting a song is what the page is for) and beside it on
// a computer. A returning player whose last song is on this page (html.pick-up-expected, set before
// first paint) gets one line instead, "Try a demo song", which opens the same player.
//
// LOADING (P4.2, changed 2026-12-23 for a faster first sound): the page itself is a static
// poster rendered from lib/demo-catalog.ts, and NO AUDIO loads until Play is tapped. The player's
// code (a separate chunk, a dynamic `import()`) and GET /api/demos (the demos' job ids: no
// credential, cached at the edge) are fetched once this card is on screen and the page is idle, or
// when the visitor points at Play, whichever is first; a visitor who asked their browser to save
// data gets both on the tap, as before. The tap then opens the REAL player
// (JobView → Player, the Slice 1a screen) over the page. Audio comes from the demo job's
// own stems through the public demo read path (lib/job-access.ts), because the static demo
// host carries only the old loop-cut files, not stems or chords (the P4.2 export was not
// done; TSD-V3-DELTA §12.11).
//
// The player is a fixed, full-screen layer on purpose: on a phone it IS the P1 screen,
// which was designed to fit 390×844 and 360×800 portrait without turning the phone. Its
// back arrow, and the browser's Back, close the layer in place and return focus to the button it came from.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { DEMO_SONGS, type DemoSong } from '@/lib/demo-catalog';
import { trackEvent } from '@/lib/analytics';
import { DEMO_ERROR, pickDemoJob, warmUp, type DemoLayerComponent, type Warm } from './demo-loader';
import { HomeSwitch } from './HomeSwitch';
import { Ic } from './Icons';
import { DEMO_EARLY_TAP_CLASS, DEMO_OPEN_EVENT } from '@/lib/home-switch';
import { useBackToClose } from '@/lib/ui/back-to-close';

const savesData = (): boolean =>
  (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

type State =
  | { readonly kind: 'poster' }
  | { readonly kind: 'opening' }
  | { readonly kind: 'open'; readonly jobId: string }
  | { readonly kind: 'error' };

/** The song the switch plays, and the one "Play the full song" opens. */
const MAIN_SONG = DEMO_SONGS[0];
const OTHER_SONGS = DEMO_SONGS.slice(1);

export { DEMO_ERROR, pickDemoJob };

/**
 * An old link to /#demo: the hash comes off before the player adds its Back entry, or Back (which closes the
 * player) would jump to the card and drop focus (#1082). Chrome still counts the card as the place the address
 * points at, and on that Back it moves an address without a hash to the top of the page: the page is put back.
 * popstate comes before that move, the timer after it.
 */
function dropDemoHash(): void {
  history.replaceState(history.state, '', location.pathname + location.search);
  const stay = () => {
    const y = window.scrollY;
    setTimeout(() => window.scrollTo({ top: y, behavior: 'instant' }), 0);
  };
  window.addEventListener('popstate', stay, { once: true });
}

/** `from`, or the card's full-song button when `from` is not on the page any more: the one line goes when the last
 *  song's held space closes (PickUpCard.tsx), and focus on a hidden button drops to the body. */
function backTo(from: HTMLButtonElement | null, card: HTMLElement | null): HTMLButtonElement | null {
  if (from && from.getClientRects().length > 0) return from;
  return card?.querySelector<HTMLButtonElement>('.demo-play') ?? null;
}

export function HomeDemo() {
  const [state, setState] = useState<State>({ kind: 'poster' });
  const [Layer, setLayer] = useState<DemoLayerComponent | null>(null);
  const restoreFocus = useRef(false);
  // The button that opened the player: focus goes back to it.
  const opener = useRef<HTMLButtonElement | null>(null);
  const scrollAtTap = useRef(0);
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  // Counts opens and closes: an answer that arrives after Back has cancelled its open is dropped.
  const attempt = useRef(0);
  const warm = useRef<Warm | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const playRef = useRef<HTMLButtonElement | null>(null);
  const lineRef = useRef<HTMLButtonElement | null>(null);
  // 29B round 2 A-Q3: false in the server markup; the boot script treats a tap on a full-song button without data-ready as early.
  const [ready, setReady] = useState(false);

  // On screen, then idle: the home page's own load always comes first.
  useEffect(() => {
    const card = cardRef.current;
    if (!card || savesData() || typeof IntersectionObserver === 'undefined') return;
    let idle: number | null = null;
    const canIdle = typeof window.requestIdleCallback === 'function';
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      const go = () => void warmUp(warm);
      idle = canIdle ? window.requestIdleCallback(go, { timeout: 3000 }) : window.setTimeout(go, 1000);
    });
    seen.observe(card);
    return () => {
      seen.disconnect();
      if (idle !== null) (canIdle ? window.cancelIdleCallback : window.clearTimeout)(idle);
    };
  }, []);
  const onIntent = () => {
    if (!savesData()) warmUp(warm);
  };

  const open = useCallback(async (song: DemoSong, from: HTMLButtonElement) => {
    // 29C: the switch pauses its loop, so two songs never play at once.
    window.dispatchEvent(new Event(DEMO_OPEN_EVENT));
    // Any open takes the early-tap memory with it: a tap between mount and data-ready sets the class again.
    document.documentElement.classList.remove(DEMO_EARLY_TAP_CLASS);
    opener.current = from;
    scrollAtTap.current = window.scrollY;
    if (location.hash === '#demo') dropDemoHash();
    const mine = ++attempt.current;
    setState({ kind: 'opening' });
    try {
      const { mod: code, demos: list } = warmUp(warm);
      warm.current = null; // one use: a later tap asks again, as it always did
      const [mod, demos] = await Promise.all([code, list]);
      if (mine !== attempt.current) return;
      const id = demos ? pickDemoJob(demos, song.slug) : null;
      // Again: the chorus may have been started while "Opening the player…" showed.
      if (id) window.dispatchEvent(new Event(DEMO_OPEN_EVENT));
      // A component goes into state through the updater form, or React would call it.
      setLayer(() => mod.default);
      setState(id ? { kind: 'open', jobId: id } : { kind: 'error' });
      // 2A: the public catalog slug only; this poster is the no-account entry to the demo.
      if (id) trackEvent('demo_play', { song: song.slug });
    } catch {
      if (mine === attempt.current) setState({ kind: 'error' });
    }
  }, []);

  // 29B round 2 A-Q3: the tap made before hydration (lib/home-switch.ts DEMO_EARLY_TAP_BOOT) counts as a tap
  // on "Play the full song", from whichever of the two full-song buttons is on screen.
  useEffect(() => {
    setReady(true);
    const html = document.documentElement;
    if (!html.classList.contains(DEMO_EARLY_TAP_CLASS)) return;
    html.classList.remove(DEMO_EARLY_TAP_CLASS);
    const from = [playRef.current, lineRef.current].find((b) => b && b.getClientRects().length > 0) ?? playRef.current;
    if (from) void open(MAIN_SONG, from);
  }, [open]);

  const close = useCallback(() => {
    attempt.current++;
    restoreFocus.current = true;
    setState({ kind: 'poster' });
  }, []);
  // From the tap on, not only once the player is up: Back on "Opening the player…" cancels it.
  useBackToClose(state.kind === 'opening' || state.kind === 'open', close);

  useEffect(() => {
    if (state.kind === 'poster' && restoreFocus.current) {
      restoreFocus.current = false;
      backTo(opener.current, cardRef.current)?.focus();
    }
    // A failed load: the message stands under the card, so bring it on screen, but only for a visitor
    // who has not scrolled since the tap.
    if (state.kind === 'error' && window.scrollY === scrollAtTap.current) errorRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    // The button was disabled while it held focus, which drops focus to the body. Give it
    // back, so a keyboard or screen-reader user is on the button that tries again.
    if (state.kind === 'error' && (document.activeElement === null || document.activeElement === document.body)) {
      // preventScroll: the visitor may have scrolled away while it loaded; don't pull the page back.
      backTo(opener.current, cardRef.current)?.focus({ preventScroll: true });
    }
  }, [state.kind]);

  const busy = state.kind === 'opening';
  // The three songs' buttons and the line: one way to open, whichever is tapped.
  const opens = (song: DemoSong) => ({
    type: 'button' as const,
    disabled: busy,
    onClick: (e: MouseEvent<HTMLButtonElement>) => void open(song, e.currentTarget),
    onPointerEnter: onIntent,
    onPointerDown: onIntent,
  });
  return (
    <section ref={cardRef} className="hero-demo" id="demo" aria-label="Demo song" data-testid="home-demo" data-demo-state={state.kind}>
      <div className="demo-card">
        <HomeSwitch />
        <button
          {...opens(MAIN_SONG)}
          ref={playRef}
          className="btn btn-secondary btn-play demo-play"
          data-testid="home-demo-play"
          data-ready={ready || undefined}
          aria-busy={busy || undefined}
        >
          {/* 27C PR-13 (Jon, 12-12): the form's submit button is the page's only "Play along". This
              one's accessible name starts with its visible label and names the song (WCAG 2.5.3).
              The span's text starts with a space: .sr-only is position:absolute, so Chromium adds a
              space before it in the name (CI j8, #921 first head). Pinned by
              test/cta-play-along.test.mjs and journey j8. */}
          {busy ? 'Opening the player…' : <>Play the full song<span className="sr-only"> — {MAIN_SONG.title}</span></>}
        </button>
        <div className="demo-songs" role="group" aria-label="Play another demo song">
          <span aria-hidden="true">Or play:</span>
          {OTHER_SONGS.map((s) => (
            <button key={s.slug} {...opens(s)} className="demo-song" data-testid={`home-demo-song-${s.slug}`}>
              “{s.title}”
            </button>
          ))}
        </div>
      </div>
      <button {...opens(MAIN_SONG)} ref={lineRef} className="demo-line" data-testid="home-demo-line" data-ready={ready || undefined} aria-busy={busy || undefined}>
        <Ic name="play" />
        {busy ? 'Opening the player…' : 'Try a demo song'}
      </button>
      {state.kind === 'error' ? (
        <p ref={errorRef} className="demo-error" role="alert" data-testid="home-demo-error">
          {DEMO_ERROR}
        </p>
      ) : null}
      {state.kind === 'open' && Layer ? <Layer jobId={state.jobId} onClose={close} /> : null}
    </section>
  );
}
