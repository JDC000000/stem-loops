'use client';

import { useEffect, useRef } from 'react';
import type { Loop } from '@stem-loops/types';
import { useAudition } from '@/hooks/useAudition';
import { onWaveTokensChange, resolveWaveColors } from '@/lib/wave-colors';
import '@/styles/loop-card.css';

type LoopWithUrl = Loop & { signed_url?: string | null };

/** Below this width a card is a compact ~72px row (loop-card.css uses the same breakpoint). */
export const COMPACT_MAX_PX = 639;

/** "Intro", "Verse 1": the section name as the loop's visible title. */
const sectionOf = (loop: Pick<Loop, 'section_label'>): string => (loop.section_label || '').trim() || 'Loop';

/**
 * The loop's accessible name stem: "bass loop 3, Intro". `n` is its 1-based place within its
 * part, so 48 cards never share a name (inventory A-4). No glyphs: the icons are aria-hidden.
 */
export function loopName(loop: Pick<Loop, 'stem' | 'section_label'>, n: number): string {
  return `${loop.stem} loop ${n}, ${sectionOf(loop)}`;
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

export function LoopCard({ loop, n = 1 }: { loop: LoopWithUrl; n?: number }) {
  const waveRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<{ destroy: () => void } | null>(null);
  const { playing, loading, error, toggle } = useAudition(loop.signed_url);
  const name = loopName(loop, n);

  // Render the waveform from precomputed peaks — never fetch the full WAV just to draw.
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    (async () => {
      if (!waveRef.current || !loop.waveform_peaks?.length) return;
      const WaveSurfer = (await import('wavesurfer.js')).default;
      if (cancelled || !waveRef.current) return;
      const el = waveRef.current;
      const compact = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia(`(max-width: ${COMPACT_MAX_PX}px)`).matches;
      // the canvas cannot read var(): resolve the card's stem colours to rgb() first
      const ws = WaveSurfer.create({
        container: el,
        height: compact ? 24 : 48,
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
        onClick={toggle}
        disabled={loading || !loop.signed_url}
        aria-pressed={playing}
        aria-label={loading ? `Loading ${name}` : `Play ${name}`}
      >
        <PlayGlyph playing={playing} />
        <span className="lc-btn-text">{loading ? 'Loading' : playing ? 'Stop' : 'Play'}</span>
      </button>

      <div className="lc-body">
        <p className="lc-title">
          <span className="lc-n">{n}</span>
          <span className="lc-section">{sectionOf(loop)}</span>
          {loop.energy_class ? <span className="lc-energy">{loop.energy_class}</span> : null}
        </p>
        <div ref={waveRef} className="loop-card-waveform" aria-hidden="true" />
      </div>

      {loop.signed_url ? (
        <a className="btn-download-wav" href={loop.signed_url} download={loop.filename} aria-label={`Download ${name} (WAV)`}>
          <DownGlyph />
          <span className="lc-btn-text">WAV</span>
        </a>
      ) : (
        // No file to give (demo song for a non-owner, or signing failed): not a link, not focusable.
        <span className="btn-download-wav" role="link" aria-disabled="true" aria-label={`Download ${name} (WAV), not available`}>
          <DownGlyph />
          <span className="lc-btn-text">WAV</span>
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
