'use client';

import { useEffect, useRef } from 'react';
import type { Loop } from '@stem-loops/types';
import { useAudition } from '@/hooks/useAudition';
import { onWaveTokensChange, resolveWaveColors } from '@/lib/wave-colors';
import '@/styles/loop-card.css';

type LoopWithUrl = Loop & { signed_url?: string | null };

/** The waveform's height: every loop is a compact ~72px row at every width (loop-card.css, 29C round 2). */
export const WAVE_PX = 24;

/** Where a loop is in the song. Rows without a bar (older data) have only their place in the part. */
type Bars = { readonly start_bar?: number | null; readonly bar_count?: number | null };

/**
 * "Bars 1-4": where the loop is, counted from 1. Not "Verse 4": the player names the song's parts
 * its own way (it joins neighbours, and the player's names can be the person's own), so a numbered
 * section here meant another place in the song than the same words there.
 */
export function barsTitle(loop: Bars, n: number): string {
  const from = Number(loop.start_bar ?? NaN) + 1;
  const count = Number(loop.bar_count ?? NaN);
  if (!(from >= 1) || !(count >= 1)) return `Loop ${n}`;
  return count === 1 ? `Bar ${from}` : `Bars ${from}-${from + count - 1}`;
}

/** The visible titles of ONE part's loops, in order: no two loops of a part start on the same bar. */
export function loopTitles(rows: readonly Bars[]): string[] {
  return rows.map((r, i) => barsTitle(r, i + 1));
}

/**
 * The loop's accessible name stem: "bass loop 3, Bars 9-12". `n` is its 1-based place within its
 * part, so 48 cards never share a name (inventory A-4). No glyphs: the icons are aria-hidden.
 */
export function loopName(loop: Pick<Loop, 'stem'> & Bars, n: number, title: string = barsTitle(loop, n)): string {
  return `${loop.stem} loop ${n}, ${title}`;
}

function PlayGlyph({ playing }: { playing: boolean }) {
  return (
    <svg className="lc-icon" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      {playing ? (
        <path d="M3.5 2h2.4v10H3.5zM8.1 2h2.4v10H8.1z" fill="currentColor" />
      ) : (
        <path d="M3 1.8v10.4a.6.6 0 0 0 .9.5l8.4-5.2a.6.6 0 0 0 0-1L3.9 1.3a.6.6 0 0 0-.9.5z" fill="currentColor" />
      )}
    </svg>
  );
}

function DownGlyph() {
  return (
    <svg className="lc-icon" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <path d="M7 1.5v8M3.5 6.5 7 10l3.5-3.5M2 12.5h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const PART_NAME: Readonly<Record<string, string>> = {
  drums: 'drums', bass: 'bass', guitar: 'guitar', keys: 'keys', vocals: 'vocals', other: 'other',
};

/** Round 3 (29C lane, R2 M2): the per-loop WAV icon button's name, "Download Bars 9-12 bass WAV".
 *  `title` is the loop's bars (loopTitles), so no two WAV names are the same. */
export function wavName(loop: Pick<Loop, 'stem'>, title: string): string {
  return `Download ${title} ${PART_NAME[loop.stem] ?? loop.stem} WAV`;
}

export function LoopCard({ loop, n = 1, title }: { loop: LoopWithUrl; n?: number; /** "Bars 9-12" (loopTitles). */ title?: string }) {
  const shown = title || barsTitle(loop, n);
  const waveRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<{ destroy: () => void } | null>(null);
  const { playing, loading, error, toggle } = useAudition(loop.signed_url);
  const name = loopName(loop, n, shown);
  const word = loading ? 'Loading' : playing ? 'Stop' : 'Play';

  // Render the waveform from precomputed peaks — never fetch the full WAV just to draw.
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    (async () => {
      if (!waveRef.current || !loop.waveform_peaks?.length) return;
      const WaveSurfer = (await import('wavesurfer.js')).default;
      if (cancelled || !waveRef.current) return;
      const el = waveRef.current;
      // the canvas cannot read var(): resolve the card's stem colours to rgb() first
      const ws = WaveSurfer.create({
        container: el,
        height: WAVE_PX,
        ...resolveWaveColors(el),
        cursorColor: 'transparent',
        interact: false,
        peaks: [loop.waveform_peaks as number[]],
        duration: (loop.duration_ms ?? 4000) / 1000,
      });
      wsRef.current = ws;
      unsubscribe = onWaveTokensChange(() => ws.setOptions(resolveWaveColors(el)));
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
      wsRef.current?.destroy();
      wsRef.current = null;
    };
  }, [loop.id, loop.waveform_peaks, loop.duration_ms]);

  function onDragStart(e: React.DragEvent) {
    if (!loop.signed_url) return;
    // Chrome DownloadURL drag → drop into a DAW / file manager imports the WAV.
    e.dataTransfer.setData('DownloadURL', `audio/wav:${loop.filename}:${loop.signed_url}`);
    e.dataTransfer.effectAllowed = 'copy';
  }

  return (
    <li className="loop-card" data-stem={loop.stem} draggable={Boolean(loop.signed_url)} onDragStart={onDragStart} data-testid="loop-card">
      <button
        type="button"
        className="play-btn"
        // While loading it stays focusable (aria-disabled, never disabled): a disabled button drops
        // the keyboard's place on the page. A press then does nothing.
        onClick={loading ? undefined : toggle}
        disabled={!loop.signed_url}
        aria-disabled={loading || undefined}
        data-playing={playing}
        // The name starts with the word on the button, so "click Stop" works (WCAG 2.5.3). It says the
        // state by itself, so there is no aria-pressed ("Stop, pressed" would read as stopped).
        aria-label={`${word} ${name}`}
      >
        <PlayGlyph playing={playing} />
        <span className="lc-btn-text">{word}</span>
      </button>

      <div className="lc-body">
        <p className="lc-title">
          {/* Its bars tell loops apart; the place in the part stays in the controls' names
              ("Play bass loop 4, Bars 13-16"). */}
          <span className="lc-section">{shown}</span>
        </p>
        <div ref={waveRef} className="loop-card-waveform" aria-hidden="true" />
      </div>

      {loop.signed_url ? (
        // Round 3 (R2 M2): a borderless 44px icon button; quiet until hover or focus.
        <a className="btn-download-wav" href={loop.signed_url} download={loop.filename} aria-label={wavName(loop, shown)}>
          <DownGlyph />
        </a>
      ) : (
        // No file to give (demo song for a non-owner, or signing failed): not a link, not focusable.
        <span className="btn-download-wav" role="link" aria-disabled="true" aria-label={`${wavName(loop, shown)}, not available`}>
          <DownGlyph />
        </span>
      )}
      {error && (
        <p className="lc-error" role="status">
          {error}
        </p>
      )}
    </li>
  );
}
