'use client';

// "Next song ›" (#322; Phase B, B2; AC 7): the player opened from a set list (?set=<id>) shows
// one slim row under its header — where you are in the set, and a ≥ 44 px "Next song ›" that
// opens the next song that can play, in ONE tap. A song without audio whose chart can be read (in
// a bandmate's copy) opens its chart instead, and the row says so first. Songs with neither
// (expired, unavailable, still processing) are skipped and the row says so in one line. At the
// last song there is no Next: it never runs past the end and never wraps.
//
// The row also hands the set's name up, so the header's back link reads "Back to <set name>".
import { useEffect, useState } from 'react';
import {
  DEMO_SET_ID,
  chartOnly,
  nextAfter,
  nextHref,
  skippedNotice,
  type SetListDetail,
} from '@/lib/set-lists';
import styles from './SetLists.module.css';

export interface SetListNextProps {
  readonly setId: string;
  readonly jobId: string;
  /** Called once the set is read, with its name (for "Back to <set name>"). */
  readonly onSet?: (set: { id: string; name: string }) => void;
}

export function SetListNext({ setId, jobId, onSet }: SetListNextProps) {
  const [list, setList] = useState<SetListDetail | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    const url = setId === DEMO_SET_ID ? '/api/set-lists/demo' : `/api/set-lists/${encodeURIComponent(setId)}`;
    (async () => {
      try {
        const res = await fetch(url, { cache: 'no-store', signal: ac.signal });
        if (!res.ok) return;
        const body = (await res.json()) as { list?: SetListDetail };
        if (body.list) setList(body.list);
      } catch {
        /* no set, no row: the player works exactly as without ?set= */
      }
    })();
    return () => ac.abort();
  }, [setId]);

  useEffect(() => {
    if (list) onSet?.({ id: list.id, name: list.name });
  }, [list, onSet]);

  if (!list) return null;
  const at = list.items.findIndex((it) => it.job_id === jobId);
  return at < 0 ? null : <SetNextRow list={list} at={at} />; // not in that list: show nothing rather than guess
}

/** The row itself, for the song at `at`: under the player's header, and above an open chart (BandmateSet). */
export function SetNextRow({ list, at }: { readonly list: SetListDetail; readonly at: number }) {
  const { next, skipped } = nextAfter(list.items, at);
  const onlyChart = next !== null && chartOnly(next);
  const notice = skippedNotice(skipped);
  const where = `${at + 1} of ${list.items.length} · ${list.name}`;

  return (
    <div className={styles.nextRow} data-testid="set-next-row">
      <p className={styles.nextText} role="status" data-testid="set-next-text">
        {onlyChart ? (
          <>
            {notice ? <span className={styles.nextNotice}>{notice} </span> : null}
            <span className={styles.nextChart}>
              <span className={styles.nextTitle}>Next: {next.title}</span>
              <span> (chords only)</span>
            </span>
          </>
        ) : (
          notice || (next ? where : `Last song in ${list.name}.`)
        )}
      </p>
      {next ? (
        <a
          className={styles.nextBtn}
          href={nextHref(next, list.id)}
          aria-label={`Next song: ${next.title}${onlyChart ? ' (chords only)' : ''}`}
          data-testid="set-next"
        >
          Next song ›
        </a>
      ) : null}
    </div>
  );
}

export default SetListNext;
