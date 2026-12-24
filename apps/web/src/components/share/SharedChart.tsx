'use client';

// All the chords of one shared song: the player's own chord sheet (ChordOverlay view="chart",
// which needs no audio engine) with chords read through the share link, plus the player's
// capo / transpose and Simple / Detailed controls, folded into one line. Both are display choices kept on this device.
import { useCallback, useEffect, useState } from 'react';
import { ChordOverlay } from '@/components/ChordOverlay';
import { TransposeMenuItem } from '@/components/play/TransposeMenuItem';
import playerStyles from '@/components/play/Player.module.css';
import setStyles from '@/components/setlists/SetLists.module.css';
import styles from './SharedSong.module.css';
import { toObservations, type PlayChordsResult } from '@/chord/play-chords-loader';
import { DEFAULT_CHORD_MODE, readChordMode, writeChordMode, type ChordMode } from '@/lib/play/chord-mode';
import type { BeatGrid } from '@/lib/play/sections';
import { type CapoAdvice, capoSuits } from '@/lib/play/easiest-capo';
import { readPart } from '@/lib/play/presets';
import { readTranspose, transposeBadge, writeTranspose } from '@/lib/play/transpose';
import type { LoopRegion } from '@/lib/play/types';
import { CHORDS_UNAVAILABLE, sharedChordsApi } from '@/lib/set-share';

type Song = { chords: PlayChordsResult; musicalKey: string | null; beatGrid: BeatGrid | null; sections: LoopRegion[] };
type State = { kind: 'loading' } | { kind: 'ready'; song: Song } | { kind: 'unavailable' } | { kind: 'gone' } | { kind: 'error'; message: string };

const CHORD_OPTIONS = 'Chord options';
const LOAD_FAILED = 'We could not load these chords just now.';

/**
 * `goneText`: what a 404 means there (the public route's sentence is about a link).
 * `api` reads the chart from somewhere else with the same answer: a bandmate's own copy of the
 * song (itemChordsApi, lib/set-share-join.ts; 29C S5). Default: the public share route.
 */
export function SharedChart({ token, itemId, api, goneText }: { token: string; itemId: string; api?: string; goneText?: string }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [transpose, setTranspose] = useState(0);
  const [easiest, setEasiest] = useState<CapoAdvice | null>(null);
  const [suits, setSuits] = useState(false);
  const [mode, setMode] = useState<ChordMode>(DEFAULT_CHORD_MODE);
  useEffect(() => {
    setTranspose(readTranspose(itemId));
    setMode(readChordMode());
    setSuits(capoSuits(readPart()));
  }, [itemId]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setState({ kind: 'loading' });
      try {
        const res = await fetch(api ?? sharedChordsApi(token, itemId), { cache: 'no-store', signal });
        if (res.status === 404) return setState({ kind: 'gone' });
        const b = await res.json();
        if (!res.ok) return setState({ kind: 'error', message: res.status === 429 ? b.message : LOAD_FAILED });
        if (!b.available) return setState({ kind: 'unavailable' });
        setState({
          kind: 'ready',
          song: {
            chords: { status: 'ready', observations: toObservations(b) },
            musicalKey: b.musical_key,
            beatGrid: b.beat_grid,
            sections: b.sections,
          },
        });
      } catch {
        if (!signal?.aborted) setState({ kind: 'error', message: LOAD_FAILED });
      }
    },
    [token, itemId, api],
  );
  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  if (state.kind === 'error') {
    return (
      <div>
        <p className={setStyles.error} role="alert">
          {state.message}
        </p>
        <button type="button" className={setStyles.secondary} onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (state.kind !== 'ready') {
    return (
      <p className={setStyles.status} role="status" data-testid="shared-chart-message">
        {state.kind === 'loading' ? 'Loading chords…' : state.kind === 'gone' ? (goneText ?? 'This link doesn’t open this song any more.') : CHORDS_UNAVAILABLE}
      </p>
    );
  }
  const { song } = state;
  return (
    <div data-testid="shared-chart">
      {/* One line until someone wants it: the chords are what this page is for. */}
      <details className={styles.options} data-testid="chord-options">
        <summary>
          <span className={styles.optionsName}>{CHORD_OPTIONS}</span>
          <span className={styles.optionsNow}>{[mode === 'simple' ? 'Simple' : 'Detailed', transposeBadge(transpose)].filter(Boolean).join(' \u00b7 ')}</span>
        </summary>
        <div className={styles.optionsBody}>
          <TransposeMenuItem
            value={transpose}
            easiest={suits ? easiest : null}
            onChange={(n) => {
              setTranspose(n);
              writeTranspose(itemId, n);
            }}
          />
          <div className={playerStyles.menuGroup} role="group" aria-labelledby="shared-chord-mode">
            <span id="shared-chord-mode" className={playerStyles.menuLabel}>
              Chords
            </span>
            <div className={playerStyles.segmented}>
              {(['simple', 'detailed'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={playerStyles.segment}
                  aria-pressed={mode === m}
                  onClick={() => {
                    setMode(m);
                    writeChordMode(m);
                  }}
                >
                  {m === 'simple' ? 'Simple' : 'Detailed'}
                </button>
              ))}
            </div>
          </div>
        </div>
      </details>
      <div className={styles.sheet}>
        <ChordOverlay
          chords={song.chords}
          view="chart"
          beatGrid={song.beatGrid}
          sections={song.sections}
          simplify={mode === 'simple'}
          transpose={transpose}
          musicalKey={song.musicalKey}
          onEasiestCapo={setEasiest}
        />
      </div>
    </div>
  );
}
