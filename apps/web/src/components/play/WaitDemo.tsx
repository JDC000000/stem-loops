'use client';

// The wait is playable (30C R1). A new song takes about 5 minutes; until it is ready the waiting page
// offers a demo song, played right there in the layer the home page uses.
//
// THE RULE: never swap the screen under someone who is playing. While the demo is open JobView keeps
// this component mounted whatever the job does (`onOpenChange`), and the bar above the demo player says
// how the song is doing: "Getting your song ready · 40%" with a quiet "Back", then "Your song is ready"
// with "Play it". The bar covers the demo player's own back arrow, and an installed app has no browser
// Back, so the bar always has a way out (1136 R1).
//
// ONE SOUND AT A TIME: the waiting page has no sound of its own, and JobView mounts the song's player
// only after the demo's is gone, so "Play it" (or Back) stops the demo before the song can start.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEMO_SONGS } from '@/lib/demo-catalog';
import { trackEvent } from '@/lib/analytics';
import { DEMO_ERROR, pickDemoJob, warmUp, type DemoLayerComponent, type Warm } from '@/components/landing/demo-loader';
import { useBackToClose } from '@/lib/ui/back-to-close';
import styles from './WaitDemo.module.css';

export const WAIT_DEMO_TITLE = 'Play something while you wait';
export const WAIT_DEMO_BUTTON = 'Play a demo song';
export const WAIT_DEMO_BACK = 'Back to your song';
export const SONG_READY = 'Your song is ready';
export const SONG_READY_ACTION = 'Play it';
export const SONG_FAILED = 'Your song didn’t finish';
export const SONG_FAILED_ACTION = 'See why';
/** The waiting bar's way out of the demo, back to the waiting page and its "Play a demo song". */
export const WAIT_BAR_BACK = 'Back';
export const WAIT_BAR_BACK_LABEL = 'Back to the waiting page';
/** Signed out, not found, stalled or unreachable under the demo: not "getting ready" any more. */
export const SONG_TROUBLE = 'Your song needs a look';

/** How the person's own song is doing. `trouble`: the page under the demo shows a panel instead of progress. */
export type WaitState =
  | { readonly kind: 'waiting'; readonly pct: number }
  | { readonly kind: 'ready' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'trouble' };

export function WaitBar({ state, songName, onGo }: { state: WaitState; songName: string | null; onGo: () => void }) {
  const waiting = state.kind === 'waiting';
  const ready = state.kind === 'ready';
  return (
    <div className={styles.bar} data-testid="wait-bar" data-state={state.kind}>
      {/* Heard when the words change, never on every percent. The song's name is its own line, so a
          phone shows it too (29B, design jury round 1); with no name yet the words alone are enough. */}
      <span className={styles.words} role="status">
        {waiting ? (
          'Getting your song ready'
        ) : (
          <strong className={styles.line}>{ready ? SONG_READY : state.kind === 'failed' ? SONG_FAILED : SONG_TROUBLE}</strong>
        )}
        {!waiting && songName ? (
          <span className={styles.name} data-testid="wait-bar-name">
            {songName}
          </span>
        ) : null}
      </span>
      {waiting ? (
        <>
          <span className={styles.pct} aria-hidden="true">{state.pct}%</span>
          <span className={styles.fill} aria-hidden="true" style={{ width: `${state.pct}%` }} />
          {/* Quiet: the demo is what they came for, and the song is not ready to leave for. */}
          <button
            type="button"
            className={`${styles.go} ${styles.quiet}`}
            onClick={onGo}
            aria-label={WAIT_BAR_BACK_LABEL}
            data-testid="wait-bar-back"
          >
            <span>{WAIT_BAR_BACK}</span>
          </button>
        </>
      ) : (
        // Ready: "Play it" is the screen's green button now (the demo is what you leave for it).
        <button type="button" className={ready ? `${styles.go} ${styles.primary}` : styles.go} onClick={onGo} data-testid="wait-bar-go">
          <span>{ready ? SONG_READY_ACTION : SONG_FAILED_ACTION}</span>
        </button>
      )}
    </div>
  );
}

export function WaitDemo({
  offer,
  state,
  songName,
  onOpenChange,
}: {
  /** Show the card: the song is being made. An open demo stays open without it. */
  offer: boolean;
  state: WaitState;
  /** The song's own name, or null while it has none (shownSongName in JobView). */
  songName: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  // The next demo song each time one is closed, so a long wait is not the same three minutes twice.
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState<{ jobId: string; Layer: DemoLayerComponent } | null>(null);
  const warm = useRef<Warm | null>(null);
  // Counts opens and closes: an answer that arrives after Back has cancelled its open is dropped.
  const attempt = useRef(0);
  const played = useRef(false);
  const playRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const song = DEMO_SONGS[index % DEMO_SONGS.length];

  const close = useCallback(() => {
    attempt.current += 1;
    restoreFocus.current = true;
    setBusy(false);
    setOpen(null);
    if (played.current) setIndex((i) => i + 1);
    played.current = false;
    onOpenChange(false);
  }, [onOpenChange]);
  useBackToClose(busy || open !== null, close);

  useEffect(() => {
    if (open || !restoreFocus.current) return;
    restoreFocus.current = false;
    playRef.current?.focus();
  }, [open]);

  async function play() {
    if (busy) return;
    const mine = ++attempt.current;
    setBusy(true);
    setError(false);
    // From the tap on: a song that finishes while the demo loads must not take the screen either.
    onOpenChange(true);
    try {
      const { mod, demos } = warmUp(warm);
      warm.current = null; // one use: a later tap asks again
      const [{ default: Layer }, list] = await Promise.all([mod, demos]);
      if (mine !== attempt.current) return;
      const jobId = list ? pickDemoJob(list, song.slug) : null;
      if (!jobId) throw new Error('no demo');
      played.current = true;
      setOpen({ jobId, Layer });
      trackEvent('demo_play', { song: song.slug });
    } catch {
      if (mine !== attempt.current) return;
      setError(true);
      playRef.current?.focus();
      onOpenChange(false);
    }
    setBusy(false);
  }

  return (
    <>
      {offer ? (
        <section className={styles.card} aria-labelledby="wait-demo-h" data-testid="wait-demo">
          <h2 id="wait-demo-h" className={styles.title}>{WAIT_DEMO_TITLE}</h2>
          <p className={styles.text}>
            {song.title} by {song.artist}. It doesn’t use up one of your songs, and we’ll tell you when yours is ready.
          </p>
          {/* aria-disabled, not disabled: the button keeps the focus while the player opens. */}
          <button
            ref={playRef}
            type="button"
            className={`jp-primary ${styles.play}`}
            data-testid="wait-demo-play"
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onPointerEnter={() => void warmUp(warm)}
            onClick={() => void play()}
          >
            {busy ? 'Opening the player…' : WAIT_DEMO_BUTTON}
          </button>
          {error ? <p className={styles.error} role="alert">{DEMO_ERROR}</p> : null}
        </section>
      ) : null}
      {open ? (
        <open.Layer
          jobId={open.jobId}
          onClose={close}
          signedIn
          backLabel={WAIT_DEMO_BACK}
          bar={<WaitBar state={state} songName={songName} onGo={close} />}
        />
      ) : null}
    </>
  );
}
