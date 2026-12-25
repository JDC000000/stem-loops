'use client';

// "Next song ›" (#322; Phase B, B2; AC 7): the player opened from a set list (?set=<id>) shows
// one slim row under its header — where you are in the set, and a ≥ 44 px "Next song ›" that
// opens the next song that can play, in ONE tap. A song without audio whose chart can be read (in
// a bandmate's copy) opens its chart instead, and the row says so first. Songs with neither
// (expired, unavailable, still processing) are skipped and the row says so in one line. At the
// last song there is no Next: it never runs past the end and never wraps.
//
// When the song ends, the next one starts by itself (JON THU-3): the row counts down 5 seconds with
// a Stop button, then opens it (lib/play/auto-next.ts). The set is read again first, because a song
// that was still being made when this one began is often ready by now. Nothing starts by itself at
// the last song, when only a chart comes next, or when the next song is still being made: then the
// row says so, and "Next song ›" appears once it is ready.
//
// The row also hands the set's name up, so the header's back link reads "Back to <set name>".
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  DEMO_SET_ID,
  beingMadeNext,
  chartOnly,
  nextAfter,
  nextHref,
  playHref,
  skippedNotice,
  type SetListDetail,
} from '@/lib/set-lists';
import { NEXT_COUNT_SEC, REQUEST_MS, dropNext, openNext } from '@/lib/play/auto-next';
import { songName } from '@/lib/song-title';
import type { NextCardProps } from '@/components/play/EndCard';
import { leaveInApp } from '@/lib/ui/back-to-close';
import styles from './SetLists.module.css';

/** The set is read again when the song ends; a slow answer does not hold the next song up. */
export const REREAD_MAX_MS = 3000;
/** While the next song is still being made, ask this often, this many times. */
export const MADE_POLL_MS = 10_000;
export const MADE_POLL_MAX = 60;
/** A second tap on "Next song ›" this soon after the first is the same wish; later it is a plain link. */
export const SAME_WISH_MS = 5000;
/** A tick this late means the page slept through the countdown. A hidden page's timers may run once a minute. */
const SLEPT_MS = 2000;
const SLEPT_HIDDEN_MS = 90_000;

/** No signal: the next page cannot open, and trying would swap a playing song for the browser's error page. */
export const NO_SIGNAL = 'No connection. Try again.';

/** `lost()` says whether the browser knows it is offline, and shows the line until the signal is back. */
function useNoSignal(): readonly [shown: boolean, lost: () => boolean] {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!shown) return undefined;
    const back = () => setShown(false);
    window.addEventListener('online', back);
    return () => window.removeEventListener('online', back);
  }, [shown]);
  const lost = useCallback(() => {
    const off = globalThis.navigator?.onLine === false; // unknown counts as online
    setShown(off);
    return off;
  }, []);
  return [shown, lost];
}

/** What the player needs to know about the set it is in. */
export interface SetPlace {
  readonly id: string;
  readonly name: string;
  /** Nothing follows this song, now or once it is made. */
  readonly last: boolean;
  /** The first song that plays, to play the set again. */
  readonly first: { readonly jobId: string; readonly href: string } | null;
}

export interface SetListNextProps {
  readonly setId: string;
  readonly jobId: string;
  /** Called once the set is read, with its name (for "Back to <set name>"). */
  readonly onSet?: (set: SetPlace) => void;
  /** The song has played to its end. */
  readonly ended?: boolean;
  /** A menu or dialog is open over the player: no countdown behind it. */
  readonly hold?: boolean;
  /** True from the song's end until it is clear that nothing starts by itself. */
  readonly onComing?: (coming: boolean) => void;
  /** The song that is about to start by itself, for the player's card (EndCard.tsx NextCard); null: none. */
  readonly onNext?: (next: NextCardProps | null) => void;
  /** The card is on the screen: the row only says where you are. */
  readonly cardShown?: boolean;
}

async function readSet(setId: string, signal: AbortSignal): Promise<SetListDetail | null> {
  const url = setId === DEMO_SET_ID ? '/api/set-lists/demo' : `/api/set-lists/${encodeURIComponent(setId)}`;
  try {
    const res = await fetch(url, { cache: 'no-store', signal });
    if (!res.ok) return null;
    return ((await res.json()) as { list?: SetListDetail }).list ?? null;
  } catch {
    return null; // no set, no row: the player works exactly as without ?set=
  }
}

export function SetListNext({ setId, jobId, onSet, ended = false, hold = false, onComing, onNext, cardShown = false }: SetListNextProps) {
  const [list, setList] = useState<SetListDetail | null | undefined>(undefined); // undefined: not read yet
  // What follows the song's end: 'read' the set again, then 'count', then 'open' until the next page is here; or 'stay'.
  const [after, setAfter] = useState<'read' | 'count' | 'open' | 'stay' | null>(null);
  const [left, setLeft] = useState(NEXT_COUNT_SEC);
  const [noSignal, lost] = useNoSignal();
  // When the next page was asked for, until it opens or the wish is taken back.
  const askedAt = useRef<number | null>(null);
  const leave = useRef<(() => void) | null>(null);
  /** The page may be opening already and cannot be called back: then it opens without starting. */
  const takeBack = useCallback(() => {
    leave.current?.();
    leave.current = null;
    if (askedAt.current !== null) dropNext();
    askedAt.current = null;
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void readSet(setId, ac.signal).then((l) => {
      if (!ac.signal.aborted) setList(l);
    });
    return () => ac.abort();
  }, [setId]);

  const at = list ? list.items.findIndex((it) => it.job_id === jobId) : -1;
  useEffect(() => {
    if (!list) return;
    const first = list.items.find((it) => it.job_id && it.state === 'ready');
    onSet?.({
      id: list.id,
      name: list.name,
      last: at >= 0 && !nextAfter(list.items, at).next && !beingMadeNext(list.items, at),
      first: first?.job_id ? { jobId: first.job_id, href: playHref(first.job_id, list.id) } : null,
    });
  }, [list, at, onSet]);

  const next = list && at >= 0 ? nextAfter(list.items, at).next : null;
  const inSet = at >= 0;

  // The end of the song. A replay, a seek or a new song takes it back.
  useEffect(() => {
    if (!ended || !inSet) {
      takeBack();
      setAfter(null);
      return undefined;
    }
    setAfter('read');
    const ac = new AbortController();
    let done = false;
    const settle = (l: SetListDetail | null) => {
      if (done) return;
      done = true;
      clearTimeout(slow);
      if (l) setList(l);
      setAfter('count');
    };
    const slow = setTimeout(() => settle(null), REREAD_MAX_MS);
    void readSet(setId, ac.signal).then(settle);
    return () => {
      done = true;
      clearTimeout(slow);
      ac.abort();
    };
  }, [ended, inSet, setId, takeBack]);

  const nextJob = next && !chartOnly(next) ? next.job_id : null;
  const href = next && list ? nextHref(next, list.id) : null;
  // Nothing to count to: said once, so a song that gets ready later does not start by itself.
  useEffect(() => {
    if (after === 'count' && !nextJob) setAfter('stay');
  }, [after, nextJob]);

  const counting = after === 'count' && nextJob !== null && !hold;
  /** False: too long ago to be the same tap, so the link may load the page itself. */
  const go = useCallback(() => {
    if (!nextJob || !href) return false;
    if (lost()) {
      // Handled: the caller must not load the page either. The row says why, and offers it again.
      takeBack();
      setAfter('stay');
      return true;
    }
    if (askedAt.current !== null) return Date.now() - askedAt.current < SAME_WISH_MS;
    askedAt.current = Date.now();
    setAfter('open');
    // A sheet or menu may close with this very tap: its step back must not undo the navigation.
    leave.current = leaveInApp(() => openNext(nextJob, href));
    return true;
  }, [nextJob, href, lost, takeBack]);
  // It never opened: the request is over (lib/play/auto-next.ts), so the row stops saying "Starting…".
  useEffect(() => {
    if (after !== 'open') return undefined;
    const t = setTimeout(() => {
      askedAt.current = null;
      setAfter('stay');
    }, REQUEST_MS);
    return () => {
      clearTimeout(t);
      leave.current?.();
      leave.current = null;
    };
  }, [after]);
  useEffect(() => {
    if (!counting) return undefined;
    let end = Date.now() + NEXT_COUNT_SEC * 1000;
    setLeft(NEXT_COUNT_SEC);
    // By the clock: a page in the background gets its timers late.
    const t = setInterval(() => {
      const ms = end - Date.now();
      if (ms > 0) {
        setLeft(Math.ceil(ms / 1000));
        return;
      }
      if (ms < -(globalThis.document?.hidden ? SLEPT_HIDDEN_MS : SLEPT_MS)) {
        // A phone locked or a lid closed in between: count again where it can be seen and stopped.
        end = Date.now() + NEXT_COUNT_SEC * 1000;
        setLeft(NEXT_COUNT_SEC);
        return;
      }
      clearInterval(t);
      go();
    }, 200);
    return () => clearInterval(t);
  }, [counting, go]);

  const stop = useCallback(() => {
    takeBack();
    setAfter('stay');
  }, [takeBack]);

  const coming = after === 'read' || after === 'open' || (after === 'count' && nextJob !== null);
  useEffect(() => {
    onComing?.(coming);
  }, [coming, onComing]);

  const onCard = nextJob !== null && (after === 'count' || after === 'open');
  const cardLeft = after === 'open' ? 0 : counting ? left : null;
  const nextSong = next ? songName(next.title).song : '';
  const notice = list && at >= 0 ? skippedNotice(nextAfter(list.items, at).skipped) : '';
  useEffect(() => {
    onNext?.(onCard && href ? { song: nextSong, left: cardLeft, notice, href, onStop: stop, onNow: go } : null);
  }, [onNext, onCard, href, nextSong, cardLeft, notice, stop, go]);
  useEffect(() => () => onNext?.(null), [onNext]);

  // The next song is still being made: look again until it can open.
  const waiting = after === 'stay' && !!list && !!beingMadeNext(list.items, at);
  useEffect(() => {
    if (!waiting) return undefined;
    const ac = new AbortController();
    let n = 0;
    const t = setInterval(() => {
      n += 1;
      if (n >= MADE_POLL_MAX) clearInterval(t);
      void readSet(setId, ac.signal).then((l) => {
        if (l && !ac.signal.aborted) setList(l);
      });
    }, MADE_POLL_MS);
    return () => {
      clearInterval(t);
      ac.abort();
    };
  }, [waiting, setId]);

  // Room for the row from the start, so the chords do not move when the set has been read.
  if (list === undefined) return <div className={styles.nextRow} aria-hidden="true" />;
  if (!list || !inSet) return null; // not in that list: show nothing rather than guess
  return (
    <SetNextRow
      list={list}
      at={at}
      songEnded={ended}
      bare={cardShown}
      noSignal={noSignal}
      countdown={counting || after === 'open' ? { left: after === 'open' ? 0 : left, onStop: stop, onNow: go } : null}
    />
  );
}

/** The row itself, for the song at `at`: under the player's header, and below an open chart (BandmateSet). */
export function SetNextRow({
  list,
  at,
  songEnded = false,
  bare = false,
  noSignal = false,
  countdown: counting = null,
  chartPage = false,
}: {
  readonly list: SetListDetail;
  readonly at: number;
  readonly songEnded?: boolean;
  /** Only where you are in the set. */
  readonly bare?: boolean;
  /** The next song was to start by itself, and there was no connection. */
  readonly noSignal?: boolean;
  /** The next song is about to start by itself; `left` 0: its page is opening. */
  readonly countdown?: { readonly left: number; readonly onStop: () => void; readonly onNow: () => boolean } | null;
  /** Under the chords of a copied song: every song there opens on its chords, so "(chords only)" says nothing. */
  readonly chartPage?: boolean;
}) {
  const { next, skipped } = nextAfter(list.items, at);
  const countdown = bare ? null : counting;
  const onlyChart = next !== null && chartOnly(next);
  const making = songEnded ? beingMadeNext(list.items, at) : null;
  const notice = skippedNotice(skipped);
  const where = `${at + 1} of ${list.items.length} · ${list.name}`;
  const link = useRef<HTMLAnchorElement | null>(null);
  const [tapLost, lost] = useNoSignal();
  // The set is over: the end of the song says so (EndCard).
  if (songEnded && !next && !making && !notice) return null;

  return (
    <div className={chartPage ? `${styles.nextRow} ${styles.nextRowPage}` : styles.nextRow} data-testid="set-next-row">
      <p className={countdown ? `${styles.nextText} ${styles.nextSoon}` : styles.nextText} role="status" data-testid="set-next-text">
        {(noSignal || tapLost) && next && !countdown ? (
          NO_SIGNAL
        ) : countdown && next ? (
          <>
            <span className={styles.nextNotice}>Next: {songName(next.title).song}</span>
            {/* Heard once, not every second. */}
            <span className={styles.srOnly}>{` starts in ${NEXT_COUNT_SEC} seconds. ${notice}`}</span>
            <span className={styles.nextCount} aria-hidden="true" data-testid="set-next-count">
              {`${countdown.left > 0 ? `Starts in ${countdown.left}` : 'Starting…'}${skipped > 0 ? ` · skipped ${skipped}` : ''}`}
            </span>
          </>
        ) : bare ? (
          where
        ) : onlyChart ? (
          <>
            {notice ? <span className={styles.nextNotice}>{notice} </span> : null}
            <span className={styles.nextChart}>
              <span className={styles.nextTitle}>Next: {songName(next.title).song}</span>
              {chartPage ? null : <span> (chords only)</span>}
            </span>
          </>
        ) : making ? (
          `Still being made: ${songName(making.title).song}`
        ) : (
          notice || where
        )}
      </p>
      {countdown ? (
        <button
          type="button"
          className={styles.nextBtn}
          onClick={() => {
            // This button goes away: the focus stays in the row.
            link.current?.focus({ preventScroll: true });
            countdown.onStop();
          }}
          aria-label="Stay here: do not start the next song"
          data-testid="set-next-stop"
        >
          Stay here
        </button>
      ) : null}
      {next && !bare ? (
        <a
          ref={link}
          className={styles.nextBtn}
          href={nextHref(next, list.id)}
          aria-label={`Next song: ${next.title}${onlyChart && !chartPage ? ' (chords only)' : ''}`}
          data-testid="set-next"
          onClick={(e: MouseEvent) => {
            // A new tab stays a new tab.
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            // Counting down, the song was starting anyway: start it now.
            if (countdown ? countdown.onNow() : lost()) e.preventDefault();
          }}
        >
          Next song ›
        </a>
      ) : null}
    </div>
  );
}

export default SetListNext;
