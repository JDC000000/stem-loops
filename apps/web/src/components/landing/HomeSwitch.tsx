'use client';

// The home page's "hear it with one switch" card (29C, Jon approved the mockup 2026-12-22:
// /mnt/project-files/29C/what-do-you-play-2026-12-22/, frames B0 and B1).
//
// An eight-bar chorus of Lucky Ticket (the band's own public demo song) loops, and one switch takes
// the vocals out and puts it back. There is no player to open: the point is to hear what
// stem-loops does in the first seconds on the page.
//
// HOW IT PLAYS. Two clips, cut from the demo's own stems at the same sample: the full band, and the
// band without the vocals (Jon picked vocals over guitar on 2026-12-22, after listening: the
// guitar is a quiet rhythm part in this chorus, the vocals are the loudest part). Nothing loads until Play is tapped. The tap creates the AudioContext
// (which is also what unlocks audio on an iPhone), both clips are fetched and decoded in parallel,
// and then both start on the same audio clock, looping, with only one of them audible. The switch
// moves the gain from one to the other over 25 ms, so the change has no gap and no click and the
// two never drift apart. A tap while the clips load is kept: the card says it is loading and starts
// by itself (the "Play always answers" rule from the 12-22 player plan).
//
// Lime stays with the page's one primary action (the paste form's button, brand v2.3 A3), so this
// Play is the secondary style, as the demo card's Play is. Amber marks only the chord that is
// sounding, so no chord is amber before Play. Every chord claim reads the DB-17 switch
// (lib/chords-claim.ts), passed down by the server page.
import { useCallback, useEffect, useRef, useState } from 'react';
import { chordAscii, toGlyphs } from '@/lib/play/notation';
import {
  SWITCH_CHORDS,
  SWITCH_CLIPS,
  SWITCH_ERROR,
  SWITCH_FACTS,
  SWITCH_KICKER,
  SWITCH_KICKER_SIGNED_OUT,
  SWITCH_LOOP_SEC,
  SWITCH_PAD_SEC,
  DEMO_OPEN_EVENT,
  chordIndexAt,
  switchLine,
  type Vocals,
  type SwitchPhase,
} from '@/lib/home-switch';
import { setPlaybackAudioSession } from '@/lib/play/background-audio';
import { openDemo } from './DemoLink';
import { Ic } from './Icons';

/** The four chords the strip shows from index `i`, wrapping round the loop. */
export function stripFrom(i: number): string[] {
  return [0, 1, 2, 3].map((k) => {
    const harte = SWITCH_CHORDS[(i + k) % SWITCH_CHORDS.length][1];
    return toGlyphs(chordAscii(harte) ?? harte);
  });
}

interface Engine {
  ctx: AudioContext;
  gains: Record<'full' | 'band', GainNode>;
  sources: AudioBufferSourceNode[];
  startedAt: number;
}

const FADE_SEC = 0.025;

export function HomeSwitch({ chordsShown = true }: { chordsShown?: boolean } = {}) {
  const [phase, setPhase] = useState<SwitchPhase>('idle');
  const [vocals, setVocals] = useState<Vocals>('on');
  const [chord, setChord] = useState(0);
  const engine = useRef<Engine | null>(null);
  // The context of a load still in flight. Held here from the tap on, so unmounting, an error or
  // a newer tap can close it even before `engine` exists.
  const pending = useRef<AudioContext | null>(null);
  const disposed = useRef(false);
  // The full demo player is open on this page (the "Open the full song" link leads to it).
  const demoOpen = useRef(false);
  const vocalsRef = useRef<Vocals>('on');
  const card = useRef<HTMLElement | null>(null);
  // The card is hidden by CSS (signed in, under 1040px: landing.css .signed-in-hint): an iPad
  // turned upright, a window made narrow. Nobody can see its Pause button then.
  const cardHidden = () => card.current !== null && getComputedStyle(card.current).display === 'none';
  const raf = useRef<number | null>(null);

  const stopClock = () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    raf.current = null;
  };

  const tick = useCallback(() => {
    const e = engine.current;
    if (!e) return;
    // Clamped at 0: the clips start 50 ms after the tap, and a negative time would wrap to the
    // loop's last chord and flash it amber.
    setChord(chordIndexAt(Math.max(0, e.ctx.currentTime - e.startedAt)));
    raf.current = requestAnimationFrame(tick);
  }, []);

  const startClock = useCallback(() => {
    stopClock();
    tick();
  }, [tick]);

  const applyGain = (g: Vocals, now = false) => {
    const e = engine.current;
    if (!e) return;
    const t = e.ctx.currentTime;
    const set = (node: GainNode, v: number) => {
      node.gain.cancelScheduledValues(t);
      if (now) node.gain.setValueAtTime(v, t);
      else {
        node.gain.setValueAtTime(node.gain.value, t);
        node.gain.linearRampToValueAtTime(v, t + FADE_SEC);
      }
    };
    set(e.gains.full, g === 'on' ? 1 : 0);
    set(e.gains.band, g === 'off' ? 1 : 0);
  };

  const flip = (g: Vocals) => {
    vocalsRef.current = g;
    setVocals(g);
    applyGain(g);
  };

  const pause = useCallback(async () => {
    stopClock();
    const e = engine.current;
    if (!e) return;
    await e.ctx.suspend().catch(() => undefined);
    if (!disposed.current) setPhase('paused');
  }, []);

  const play = useCallback(async () => {
    // Safari 16.4+: mark this as music playback, inside the tap, so an iPhone with the silent
    // switch on still plays (as the player does, lib/play/background-audio.ts).
    setPlaybackAudioSession(globalThis.navigator);
    const e = engine.current;
    if (e) {
      // Paused (the context is suspended): resume on the same clock, so the loop stays in sync.
      await e.ctx.resume().catch(() => undefined);
      if (disposed.current) return;
      setPhase('playing');
      startClock();
      return;
    }
    if (pending.current) return; // a load is already running: this tap is the same request
    setPhase('loading');
    let ctx: AudioContext | null = null;
    try {
      const AC: typeof AudioContext =
        window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AC();
      pending.current = ctx;
      // Created inside the tap: on an iPhone this is what lets the sound start later, once the
      // clips are decoded, without a second tap.
      void ctx.resume().catch(() => undefined);
      const c = ctx;
      const load = async (url: string) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`${res.status}`);
        return c.decodeAudioData(await res.arrayBuffer());
      };
      const [full, band] = await Promise.all([load(SWITCH_CLIPS.full), load(SWITCH_CLIPS.band)]);
      pending.current = null;
      // The card went away while the clips loaded: never start a loop nobody can stop.
      if (disposed.current) {
        void c.close().catch(() => undefined);
        return;
      }
      const gains = { full: c.createGain(), band: c.createGain() };
      const startAt = c.currentTime + 0.05;
      const sources = (
        [
          [full, gains.full],
          [band, gains.band],
        ] as const
      ).map(([buf, gain]) => {
        const s = c.createBufferSource();
        s.buffer = buf;
        s.loop = true;
        s.loopStart = SWITCH_PAD_SEC;
        s.loopEnd = Math.min(buf.duration, SWITCH_PAD_SEC + SWITCH_LOOP_SEC);
        s.connect(gain).connect(c.destination);
        s.start(startAt, SWITCH_PAD_SEC);
        return s;
      });
      engine.current = { ctx: c, gains, sources, startedAt: startAt };
      applyGain(vocalsRef.current, true);
      // The tab went to the background (or the full player opened) while loading: come up paused.
      if (document.visibilityState === 'hidden' || demoOpen.current || cardHidden()) {
        await pause();
        return;
      }
      setPhase('playing');
      startClock();
    } catch {
      pending.current = null;
      if (ctx) void ctx.close().catch(() => undefined);
      engine.current = null;
      if (!disposed.current) setPhase('error');
    }
  }, [startClock, pause]);

  /** "Open the full song": pause now, and if the clips are still loading, come up paused. */
  const leaveForDemo = useCallback(() => {
    demoOpen.current = true;
    void pause();
  }, [pause]);

  /** Play tapped: this is the visitor's choice again, even if the full player opened earlier. */
  const resume = useCallback(() => {
    demoOpen.current = false;
    void play();
  }, [play]);

  // Pause when the tab goes to the background or the full player opens: a loop must never play
  // where nobody can see the switch, or under another song. Unmounting closes everything,
  // a load in flight included.
  useEffect(() => {
    disposed.current = false;
    const onHide = () => {
      if (document.visibilityState === 'hidden') void pause();
    };
    const onDemo = () => {
      demoOpen.current = true;
      void pause();
    };
    // The width that hides the card for a signed-in visitor (landing.css): pause when it is crossed
    // and the card is gone, so the chorus never plays on with no Pause on screen.
    const narrow = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1039px)') : null;
    const onWidth = () => {
      if (cardHidden()) void pause();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener(DEMO_OPEN_EVENT, onDemo);
    narrow?.addEventListener('change', onWidth);
    return () => {
      narrow?.removeEventListener('change', onWidth);
      disposed.current = true;
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener(DEMO_OPEN_EVENT, onDemo);
      stopClock();
      pending.current?.close().catch(() => undefined);
      pending.current = null;
      engine.current?.ctx.close().catch(() => undefined);
      engine.current = null;
    };
  }, [pause]);

  const playing = phase === 'playing';
  const loading = phase === 'loading';
  const strip = stripFrom(chord);

  return (
    <section ref={card} className="home-switch" aria-labelledby="switch-h" data-testid="home-switch">
      <p className="switch-kicker mono">{SWITCH_KICKER}<span className="signed-out-only">{SWITCH_KICKER_SIGNED_OUT}</span></p>
      <h2 id="switch-h" className="switch-title">
        Lucky Ticket
      </h2>
      <p className="switch-facts">{SWITCH_FACTS}</p>
      {chordsShown ? (
        <ol className="switch-chords mono" aria-label="Chords" data-testid="home-switch-chords">
          {strip.map((c, k) => (
            <li key={k} aria-current={k === 0 && playing ? 'true' : undefined}>
              {c}
            </li>
          ))}
        </ol>
      ) : null}
      <div className="switch-controls">
        <button
          type="button"
          className="switch-play"
          data-testid="home-switch-play"
          aria-label={playing ? 'Pause' : 'Play the chorus'}
          aria-busy={loading || undefined}
          onClick={playing ? pause : loading ? undefined : resume}
        >
          {playing ? (
            <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M8 5.5v13M16 5.5v13" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" />
            </svg>
          ) : (
            <Ic name="play" />
          )}
        </button>
        <div className="switch-toggle" role="group" aria-label="Vocals">
          {(['on', 'off'] as const).map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={vocals === g}
              data-testid={`home-switch-vocals-${g}`}
              onClick={() => flip(g)}
            >
              Vocals {g}
            </button>
          ))}
        </div>
      </div>
      <p className="switch-line" data-testid="home-switch-line">
        <span aria-live="polite">
          {loading ? 'Getting the band ready…' : phase === 'error' ? SWITCH_ERROR : switchLine(phase, vocals)}
        </span>{' '}
        <a
          href="#demo"
          onClick={(e) => {
            leaveForDemo();
            openDemo(e);
          }}
        >
          Open the full song
        </a>
      </p>
    </section>
  );
}
