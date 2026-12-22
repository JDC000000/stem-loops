'use client';

// S5: a shared set in the bandmate's own account. Same order as the owner's. Every song says what
// it has now: "Ready" (plays), "Ready in N min" / "Getting ready" (its audio is being made) or
// "Chords now" (a copied chart, readable at once). A progress line names the first song getting
// ready. One lime action at the bottom: play the first song, or open it.
//
// Opening a song that has no audio yet makes it (POST itemAudioApi, 30B's route): that counts as
// one of the bandmate's songs, so it happens only on a tap that says so ("Play along"), never on
// a look at the chords.
import { useCallback, useRef, useState } from 'react';
import { itemAudioApi, itemChordsApi, NO_LINK, NO_LINK_MSG, type MakeAudioResponse } from '@/lib/set-share-join';
import { playHref, type SetListDetail } from '@/lib/set-lists';
import type { Part } from '@/lib/play/presets';
import { SharedChart } from '@/components/share/SharedChart';
import setStyles from '@/components/setlists/SetLists.module.css';
import styles from './SetShare.module.css';
import {
  CHART_BACK,
  CHART_PLAY,
  CHART_PLAY_NOTE,
  firstGettingReady,
  gettingReadyLine,
  OPEN_FAILED,
  OPEN_NOTE,
  OPENING,
  primaryAction,
  songStatus,
  yourSetLine,
  type SetSong,
} from './set-share-ui';

export interface BandmateSetProps {
  readonly list: Omit<SetListDetail, 'items'> & { items: SetSong[] };
  /** The remembered part (readPart), for "You play bass". */
  readonly part: Part | null;
  readonly go?: (href: string) => void;
}

const navigate = (href: string) => window.location.assign(href);

export function BandmateSet({ list, part, go = navigate }: BandmateSetProps) {
  const [chartOf, setChartOf] = useState<SetSong | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<{ item: string; message: string } | null>(null);
  const busy = useRef(false);

  /** Make the song's audio in this account, then open the player. */
  const makeAndPlay = useCallback(
    async (song: SetSong) => {
      if (busy.current) return;
      busy.current = true;
      setOpening(song.item_id);
      setError(null);
      try {
        const res = await fetch(itemAudioApi(list.id, song.item_id), { method: 'POST', cache: 'no-store' });
        const body = (await res.json().catch(() => null)) as (MakeAudioResponse & { error_code?: string; message?: string }) | null;
        if (res.ok && body?.id) return go(playHref(body.id, list.id));
        const message = body?.error_code === NO_LINK ? NO_LINK_MSG : body?.message || OPEN_FAILED;
        setError({ item: song.item_id, message });
      } catch {
        setError({ item: song.item_id, message: OPEN_FAILED });
      } finally {
        busy.current = false;
        setOpening(null);
      }
    },
    [list.id, go],
  );

  const open = (song: SetSong) => {
    const st = songStatus(song);
    if ((st.kind === 'ready' || st.kind === 'getting-ready') && song.job_id) return go(playHref(song.job_id, list.id));
    if (st.kind === 'chords') return setChartOf(song);
    void makeAndPlay(song);
  };

  if (chartOf) {
    const song = chartOf;
    return (
      <main className={setStyles.page} data-testid="bandmate-chart">
        <button type="button" className={setStyles.textLink} onClick={() => setChartOf(null)} data-testid="bandmate-back">
          {CHART_BACK}
        </button>
        <h1 className={setStyles.title}>{song.title}</h1>
        <SharedChart token="" itemId={song.item_id} api={itemChordsApi(list.id, song.item_id)} />
        <div className={styles.bar}>
          <button
            type="button"
            className={styles.primary}
            onClick={() => void makeAndPlay(song)}
            disabled={opening !== null}
            aria-busy={opening !== null || undefined}
            data-testid="bandmate-chart-play"
          >
            {opening ? OPENING : CHART_PLAY}
          </button>
          {error ? (
            <p className={setStyles.error} role="alert">
              {error.message}
            </p>
          ) : (
            <p className={styles.note}>{CHART_PLAY_NOTE}</p>
          )}
        </div>
      </main>
    );
  }

  const waiting = firstGettingReady(list.items);
  const primary = primaryAction(list.items);
  return (
    <main className={setStyles.page} data-testid="bandmate-set">
      <p className={styles.kicker}>Your set</p>
      <h1 className={setStyles.title}>{list.name}</h1>
      <p className={styles.meta} data-testid="bandmate-meta">
        {yourSetLine(part, list.items.length)}
      </p>
      {waiting ? (
        <p className={styles.progress} role="status" data-testid="bandmate-progress">
          {gettingReadyLine(waiting)}
        </p>
      ) : null}
      <ol className={setStyles.list}>
        {list.items.map((song, i) => {
          const st = songStatus(song);
          return (
            <li key={song.item_id} className={setStyles.row} data-testid="bandmate-song" data-kind={st.kind}>
              <button type="button" className={`${setStyles.rowLink} ${styles.rowBtn}`} onClick={() => open(song)} disabled={opening !== null}>
                <span className={setStyles.pos} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={setStyles.rowText}>
                  <span className={setStyles.rowTitle}>{song.title}</span>
                  {opening === song.item_id ? <span className={setStyles.rowMeta}>{OPENING}</span> : null}
                </span>
                {st.chip ? (
                  <span className={`${styles.chip} ${st.kind === 'ready' ? styles.chipReady : ''}`} data-testid="bandmate-chip">
                    {st.chip}
                  </span>
                ) : null}
              </button>
              {error?.item === song.item_id ? (
                <p className={setStyles.error} role="alert" data-testid="bandmate-error">
                  {error.message}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      {primary ? (
        <div className={styles.bar}>
          <button type="button" className={styles.primary} onClick={() => open(primary.song)} disabled={opening !== null} data-testid="bandmate-primary">
            {primary.label}
          </button>
          <p className={styles.note}>{OPEN_NOTE}</p>
        </div>
      ) : null}
    </main>
  );
}
