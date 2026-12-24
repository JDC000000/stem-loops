'use client';

// The "hear it with one switch" half of the home page's demo card (29C, Jon approved the mockup
// 2026-12-22: /mnt/project-files/29C/what-do-you-play-2026-12-22/, frames B0 and B1). HomeDemo.tsx
// is the card around it and has the button for the full song.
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
// Play is the secondary style, as the demo card's Play is.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SWITCH_CLIPS,
  SWITCH_KICKER,
  SWITCH_KICKER_SIGNED_IN,
  SWITCH_LOOP_SEC,
  SWITCH_PAD_SEC,
  DEMO_OPEN_EVENT,
  SWITCH_EARLY_TAP_CLASS,
  switchLine,
  type Vocals,
  type SwitchPhase,
} from '@/lib/home-switch';
import { setPlaybackAudioSession } from '@/lib/play/background-audio';
import { Ic } from './Icons';

interface Engine {
  ctx: AudioContext;
  gains: Record<'full' | 'band', GainNode>;
  sources: AudioBufferSourceNode[];
}

const FADE_SEC = 0.025;

export function HomeSwitch() {
  const [phase, setPhase] = useState<SwitchPhase>('idle');
  const [vocals, setVocals] = useState<Vocals>('on');
  const engine = useRef<Engine | null>(null);
  // The context of a load still in flight. Held here from the tap on, so unmounting, an error or
  // a newer tap can close it even before `engine` exists.
  const pending = useRef<AudioContext | null>(null);
  const disposed = useRef(false);
  // The full demo player is open on this page (HomeDemo.tsx, DEMO_OPEN_EVENT).
  const demoOpen = useRef(false);
  const vocalsRef = useRef<Vocals>('on');
  // 29B R11: false in the server markup; the boot script treats a tap on a Play without data-ready as early.
  const [ready, setReady] = useState(false);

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
      // The full player opened while the sound was coming back: stay paused.
      if (demoOpen.current) return pause();
      setPhase('playing');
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
      engine.current = { ctx: c, gains, sources };
      applyGain(vocalsRef.current, true);
      // 29B R11: started from a tap made before the page was ready, a browser may still hold the
      // sound back (an iPhone wants a tap of its own). Then come up paused: the clips are loaded,
      // so the next tap plays at once, instead of a loop that says "playing" in silence.
      // A new context stays 'suspended' until the audio device opens, even inside a real tap, and
      // cached clips can arrive first: give the device up to 400 ms before deciding.
      if (c.state !== 'running') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          c.resume().catch(() => undefined),
          new Promise<void>((r) => { timer = setTimeout(r, 400); }),
        ]);
        clearTimeout(timer);
        if (disposed.current) return;
      }
      if (c.state !== 'running') {
        await pause();
        return;
      }
      // The tab went to the background (or the full player opened) while loading: come up paused.
      if (document.visibilityState === 'hidden' || demoOpen.current) {
        await pause();
        return;
      }
      setPhase('playing');
    } catch {
      pending.current = null;
      if (ctx) void ctx.close().catch(() => undefined);
      engine.current = null;
      if (!disposed.current) setPhase('error');
    }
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
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener(DEMO_OPEN_EVENT, onDemo);
    return () => {
      disposed.current = true;
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener(DEMO_OPEN_EVENT, onDemo);
      pending.current?.close().catch(() => undefined);
      pending.current = null;
      engine.current?.ctx.close().catch(() => undefined);
      engine.current = null;
    };
  }, [pause]);

  // 29B R11: the tap made before hydration (lib/home-switch.ts SWITCH_EARLY_TAP_BOOT) counts as Play.
  useEffect(() => {
    setReady(true);
    const html = document.documentElement;
    if (!html.classList.contains(SWITCH_EARLY_TAP_CLASS)) return;
    html.classList.remove(SWITCH_EARLY_TAP_CLASS);
    resume();
  }, [resume]);

  const playing = phase === 'playing';
  const loading = phase === 'loading';

  return (
    <div className="home-switch" data-testid="home-switch">
      <p className="switch-kicker mono">
        <span className="signed-out-only">{SWITCH_KICKER}</span>
        <span className="signed-in-only">{SWITCH_KICKER_SIGNED_IN}</span>
      </p>
      <h2 className="switch-title">
        Lucky Ticket
      </h2>
      <p className="switch-facts" data-testid="home-switch-line" aria-live="polite">
        {switchLine(phase, vocals)}
      </p>
      <div className="switch-controls">
        <button
          type="button"
          className="switch-play"
          data-testid="home-switch-play"
          data-ready={ready || undefined}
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
    </div>
  );
}
