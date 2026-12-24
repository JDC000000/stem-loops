'use client';

// The home page's LIVE play-along demo (Slice 2a; design v1.5 P4.1 item 2, P4.2; mockup
// Home.dc.html; kicker "No account needed", heading "Play a full song"). Signed out works (DB-12a).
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
// back arrow, and the browser's Back, close the layer in place and return focus to the Play button.
import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { DEMO_SONGS, type DemoSong } from '@/lib/demo-catalog';
import { trackEvent } from '@/lib/analytics';
import { Ic } from './Icons';
import { DEMO_OPEN_EVENT } from '@/lib/home-switch';
import { useBackToClose } from '@/lib/ui/back-to-close';

type LayerComponent = ComponentType<{ jobId: string; onClose: () => void }>;

/** What GET /api/demos returns per song (lib/demo-songs.ts DemoJob). */
interface ApiDemo {
  readonly id: string;
  readonly slug: string | null;
}

const DEMOS_TIMEOUT_MS = 10_000;

interface Warm {
  readonly mod: Promise<{ default: LayerComponent }>;
  readonly demos: Promise<readonly ApiDemo[] | null>;
}

/** The player's code and the demos' ids, held for the next tap. A failure is dropped, so the tap asks again. */
function warmUp(ref: { current: Warm | null }): Warm {
  if (ref.current) return ref.current;
  const warm: Warm = {
    mod: import('./DemoPlayerLayer'),
    // A request that hangs must not leave a later tap on "Opening the player…" for good.
    demos: fetch('/api/demos', { signal: AbortSignal.timeout?.(DEMOS_TIMEOUT_MS) }).then(async (res) => {
      const body = (await res.json().catch(() => null)) as { demos?: ApiDemo[] } | null;
      return res.ok ? body?.demos ?? null : null;
    }),
  };
  ref.current = warm;
  const drop = () => {
    if (ref.current === warm) ref.current = null;
  };
  warm.mod.catch(drop);
  warm.demos.then((d) => d?.length || drop(), drop);
  return warm;
}

const savesData = (): boolean =>
  (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

type State =
  | { readonly kind: 'poster' }
  | { readonly kind: 'opening' }
  | { readonly kind: 'open'; readonly jobId: string }
  | { readonly kind: 'error' };

// 29B walk row 6 (Jon 12-24: "Lucky Ticket twice"): this card used to say "Try it now" with a big
// "Lucky Ticket" title, the same offer and the same big title as the switch card above it, so the
// two read as a duplicate. This one is the WHOLE song in the real player, so its big heading says
// that, and the chosen song is shown by its pressed button below (the facts line under it gives the
// artist, BPM and key, not the title), not by a second big "Lucky Ticket". The switch card's "Open the full song" link lands here.
export const DEMO_KICKER = 'No account needed';
export const DEMO_HEADING = 'Play a full song';
export const DEMO_ERROR = 'The demo song didn’t load. Check your connection and try again.';

/**
 * Which demo job to open for the chosen song: the catalogued row for its slug, or — when
 * that song is not available (e.g. a test stack whose demo row is not one of the three) —
 * the first playable demo. Null when there is none.
 */
export function pickDemoJob(demos: readonly ApiDemo[], slug: string): string | null {
  return (demos.find((d) => d.slug === slug) ?? demos[0])?.id ?? null;
}

export function factsLine(song: DemoSong): string {
  return `${song.artist} · ${song.bpm} BPM · ${song.musicalKey}`;
}

/**
 * `chordsShown` is the DB-17 chord-claim switch (lib/chords-claim.ts), read by the server page and
 * passed down: this is a client component and cannot read the server environment.
 */
export function HomeDemo({ chordsShown = true }: { chordsShown?: boolean } = {}) {
  const [chosen, setChosen] = useState<DemoSong>(DEMO_SONGS[0]);
  const [state, setState] = useState<State>({ kind: 'poster' });
  const [Layer, setLayer] = useState<LayerComponent | null>(null);
  const playRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  // The link this open came from ("Open the full song"), or null for a tap on Play itself.
  const opener = useRef<HTMLElement | null>(null);
  // Counts opens and closes: an answer that arrives after Back has cancelled its open is dropped.
  const attempt = useRef(0);
  const warm = useRef<Warm | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);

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

  const open = useCallback(async () => {
    // 29C: the home switch above pauses its loop, so two songs never play at once.
    window.dispatchEvent(new Event(DEMO_OPEN_EVENT));
    // "Open the full song" marked itself (DemoLink.tsx DEMO_OPENER); a tap on Play leaves no mark.
    const from = document.querySelector<HTMLElement>('[data-demo-opener]');
    from?.removeAttribute('data-demo-opener');
    opener.current = from;
    const mine = ++attempt.current;
    setState({ kind: 'opening' });
    try {
      const { mod: code, demos: list } = warmUp(warm);
      warm.current = null; // one use: a later tap asks again, as it always did
      const [mod, demos] = await Promise.all([code, list]);
      if (mine !== attempt.current) return;
      const id = demos ? pickDemoJob(demos, chosen.slug) : null;
      // A component goes into state through the updater form, or React would call it.
      setLayer(() => mod.default);
      setState(id ? { kind: 'open', jobId: id } : { kind: 'error' });
      // 2A: the public catalog slug only; this poster is the no-account entry to the demo.
      if (id) trackEvent('demo_play', { song: chosen.slug });
    } catch {
      if (mine === attempt.current) setState({ kind: 'error' });
    }
  }, [chosen.slug]);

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
      // Back to where the visitor was: the link that opened the player while it is still on
      // the page and shown, else this card's Play button.
      const back = opener.current;
      opener.current = null;
      // getClientRects is empty when the link or any card around it is not rendered (display:none:
      // the switch card hides for a signed-in visitor under 1040px, e.g. an iPad turned upright).
      const shown = back !== null && back.isConnected && back.getClientRects().length > 0;
      (shown ? back : playRef.current)?.focus();
    }
    // A failed load: Play was disabled while it held focus, which drops focus to the body. Give it
    // back, so a keyboard or screen-reader user is on the button that tries again.
    if (state.kind === 'error' && (document.activeElement === null || document.activeElement === document.body)) {
      // preventScroll: the visitor may have scrolled away while it loaded; don't pull the page back.
      playRef.current?.focus({ preventScroll: true });
    }
  }, [state.kind]);

  const busy = state.kind === 'opening';
  return (
    <section ref={cardRef} className="hero-demo" id="demo" aria-labelledby="demo-h" data-testid="home-demo" data-demo-state={state.kind}>
      <p className="demo-kicker">{DEMO_KICKER}</p>
      <h2 id="demo-h" className="demo-title" data-testid="home-demo-title">
        {DEMO_HEADING}
      </h2>
      <p className="demo-facts mono" data-testid="home-demo-facts">
        {factsLine(chosen)}
      </p>
      <div className="demo-songs" role="group" aria-label="Demo songs">
        {DEMO_SONGS.map((s) => (
          <button
            key={s.slug}
            type="button"
            className="demo-song"
            aria-pressed={s.slug === chosen.slug}
            data-testid={`home-demo-song-${s.slug}`}
            onClick={() => setChosen(s)}
          >
            {s.title}
          </button>
        ))}
      </div>
      <button
        ref={playRef}
        type="button"
        className="btn btn-secondary btn-play demo-play"
        data-testid="home-demo-play"
        aria-busy={busy || undefined}
        disabled={busy}
        onClick={open}
        onPointerEnter={onIntent}
        onPointerDown={onIntent}
      >
        <Ic name="play" />
        {/* 27C PR-13 (Jon, 12-12): the form's submit button above is the page's only "Play along",
            so this one SHOWS "Play the demo" (no two buttons with the same visible label for voice
            control) and its accessible name starts with that label and names the song
            ("Play the demo — Lucky Ticket", WCAG 2.5.3). The span's text starts with a space:
            .sr-only is position:absolute, so Chromium adds a space before it in the name, and
            ": Lucky Ticket" came out "Play the demo : Lucky Ticket" (CI j8, #921 first head).
            Pinned by test/cta-play-along.test.mjs and journey j8. */}
        {busy ? 'Opening the player…' : <>Play the demo<span className="sr-only"> — {chosen.title}</span></>}
      </button>
      <p className="demo-note">
        {/* Every chord claim on the home page hangs on the one DB-17 switch (lib/chords-claim.ts).
            A4 (home page diet): the demo is shown ONCE. The "Open it on its own page" link and the
            drawn player further down are gone; /demo/<slug> stays in the sitemap and llms.txt. */}
        {chordsShown ? 'The real player: chords in time, mute any part, loop a section.' : 'The real player: mute any part, loop a section.'}
      </p>
      {state.kind === 'error' ? (
        <p className="demo-error" role="alert" data-testid="home-demo-error">
          {DEMO_ERROR}
        </p>
      ) : null}
      {state.kind === 'open' && Layer ? <Layer jobId={state.jobId} onClose={close} /> : null}
    </section>
  );
}
