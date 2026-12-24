'use client';

// S5: a shared set in the bandmate's own account. Same order as the owner's. Every song says what
// it has now: a play mark (plays; only in a set that also has chords-only songs) or "Getting ready"
// (its audio is being made). One line under the name says what a tap on the others does. A progress line names the first song getting ready. One lime action
// in the top row, once a song can play: Play the set.
//
// A song that has no audio yet opens its own view first: "Get the audio" and the chords if there are
// any. The button makes the audio (POST itemAudioApi, 30B's route); a song they don't already have
// uses one of their songs. An uploaded song (or a demo song with nothing to play) has no link, so
// its view says so and offers no button.
//
// /sets/<id>?song=<item> opens that song's view straight away (the player's "Next song ›"). That view
// is the page's own history entry, so Back goes to where the person came from.
//
// Songs the owner added since (list.new_from_owner) are offered in a card above the list: "Add 2 songs"
// puts them at the end, "Not now" holds the card back until the owner adds another.
import { useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { DEMO_PLAY_NOTE, isDemoSetSongTitle } from '@/lib/demo-sets';
import { catchUpApi, itemAudioApi, itemChordsApi, NO_LINK, NO_LINK_MSG, type CatchUpResponse, type MakeAudioResponse } from '@/lib/set-share-join';
import { playSetFrom } from '@/lib/play/set-start';
import { playHref, readSongParam, type SetListDetail } from '@/lib/set-lists';
import { songName } from '@/lib/song-title';
import type { Part } from '@/lib/play/presets';
import { useBackToClose } from '@/lib/ui/back-to-close';
import { SetNextRow } from '@/components/setlists/SetListNext';
import { SharedChart } from '@/components/share/SharedChart';
import songStyles from '@/components/share/SharedSong.module.css';
import setStyles from '@/components/setlists/SetLists.module.css';
import styles from './SetShare.module.css';
import { PlayIcon, kit } from '@/components/ui/PageKit';
import {
  ADD_NO_ANSWER,
  addedSongs,
  addedUnseen,
  ADDING,
  addSongs,
  CHART_BACK,
  CHART_GONE,
  CHART_PLAY,
  copyHint,
  UPLOAD_OWN,
  UPLOAD_OWN_HREF,
  DEMO_GONE,
  EDIT_SET,
  firstGettingReady,
  GET_AUDIO,
  GET_AUDIO_NOTE,
  goneLine,
  gettingReadyLine,
  NEW_LABEL,
  newSongsList,
  newSongsTitle,
  NOT_NOW,
  NOTHING_TO_ADD,
  OPEN_FAILED,
  OPENING,
  primaryAction,
  readNotNow,
  saveNotNow,
  SEE_PROGRESS,
  songStatus,
  yourSetLine,
  type SetSong,
} from './set-share-ui';

export interface BandmateSetProps {
  readonly list: Omit<SetListDetail, 'items'> & { items: SetSong[] };
  /** The remembered part (readPart), for "You play bass". */
  readonly part: Part | null;
  readonly go?: (href: string) => void;
  /** Go on without leaving this address in the history (a playable song opened by address). */
  readonly swap?: (href: string) => void;
  /** "Play the set": opens the player on this song and starts it (lib/play/set-start.ts). */
  readonly startSet?: (jobId: string, href: string) => void;
  /** Rename, reorder, remove or delete: SetListView's usual controls for this copy. */
  readonly onEdit?: () => void;
  /** Back from editing the copy: the set's name takes focus (not <body>). */
  readonly focusTitle?: boolean;
  /** Read the set again (after songs were added to it, or can't be). If that fails, this page stays, without the offer. */
  readonly onReload?: () => Promise<void>;
  /** Songs added in Edit that are still on their way, or did not get in. */
  readonly news?: string | null;
  /** Open the Share sheet (SetListView's, over this page). */
  readonly onShare?: () => void;
  readonly shareRef?: Ref<HTMLButtonElement>;
}

const navigate = (href: string) => window.location.assign(href);
const replacePage = (href: string) => window.location.replace(href);

/** Was this page loaded by the browser's Back or Forward? */
const cameBack = (): boolean =>
  (globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward';

/** Its own audio is on its way and its chart can be read meanwhile: a tap reads, it does not wait. */
const readsWhileMaking = (song: SetSong): boolean => songStatus(song).kind === 'getting-ready' && song.chart === true;

/** Why a song with no audio can't get any here, or null when it can be made. */
function cannotPlay(song: SetSong): string | null {
  if (song.job_id) return null;
  if (song.source === 'upload') return NO_LINK_MSG;
  if (song.source === 'demo') return DEMO_GONE;
  return null;
}

export function BandmateSet({ list, part, go = navigate, swap = replacePage, startSet = playSetFrom, onEdit, focusTitle = false, onReload, news, onShare, shareRef }: BandmateSetProps) {
  // The open song by id: looked up in the list on every render, so the parent's reloads show
  // here too (a song that became ready plays; one that left the set goes back to the list).
  const [openId, setOpenId] = useState<string | null>(() => readSongParam(globalThis.location?.search));
  // Opened by the page's address, not from the list: Back then leaves the page.
  const [byAddress, setByAddress] = useState(openId !== null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  // Which request for audio is current. Back or another song makes any request in flight stale:
  // its answer then opens nothing and leaves no busy state behind (30B testing, #1039 H33).
  const req = useRef(0);
  // Audio a stale request made anyway (they had gone back): opening that song again plays it,
  // instead of offering to make it as if nothing had happened.
  const made = useRef(new Map<string, string>());
  const song = openId ? (list.items.find((s) => s.item_id === openId) ?? null) : null;

  // Focus follows the view: the song's heading on open (at the top of the page), its row again
  // on the way back.
  const heading = useRef<HTMLHeadingElement | null>(null);
  const backTo = useRef<string | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const title = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (focusTitle) title.current?.focus();
  }, [focusTitle]);
  useEffect(() => {
    if (openId) {
      window.scrollTo?.(0, 0);
      heading.current?.focus({ preventScroll: true });
    } else if (backTo.current) {
      listRef.current?.querySelector<HTMLElement>(`[data-item="${backTo.current}"] button`)?.focus();
      backTo.current = null;
    }
  }, [openId]);
  useEffect(() => {
    if (openId && !song) {
      // Removed from the set meanwhile (a reload): a request in flight no longer counts either.
      close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- settle and close only touch refs, setters and the address
  }, [openId, song]);
  // An address that names a song with audio (kept from when it had only chords) opens the player, as
  // a tap on its row does. The address is replaced, so Back does not land here and go forward again.
  // Only on arrival: a song that gets its audio while its chords are being read stays put. And not when
  // the person came Back to this address: they would go forward again, to the player they just left.
  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current) return;
    arrived.current = true;
    if (byAddress && song?.job_id && !readsWhileMaking(song) && !cameBack()) swap(playHref(song.job_id, list.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page came with
  }, []);
  // Back from the player (bfcache): the button is live again.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      busy.current = false;
      setOpening(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  /** Make the song's audio in this account, then open the player. */
  const makeAndPlay = async (s: SetSong) => {
    if (busy.current) return; // one request per tap, however fast the taps
    busy.current = true;
    const mine = ++req.current;
    setOpening(true);
    setError(null);
    let leaving = false;
    try {
      const res = await fetch(itemAudioApi(list.id, s.item_id), { method: 'POST', cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as (MakeAudioResponse & { error_code?: string; message?: string }) | null;
      if (req.current !== mine) {
        // They went back or opened another song meanwhile: open nothing, but keep what was made.
        if (res.ok && body?.id) made.current.set(s.item_id, body.id);
        return;
      }
      if (res.ok && body?.id) {
        leaving = true; // navigation has started: stay busy until the page goes
        return go(playHref(body.id, list.id));
      }
      setError(body?.error_code === NO_LINK ? NO_LINK_MSG : body?.message || OPEN_FAILED);
    } catch {
      if (req.current === mine) setError(OPEN_FAILED);
    } finally {
      if (!leaving && req.current === mine) {
        busy.current = false;
        setOpening(false);
      }
    }
  };

  /** Leave the open song: a request still in flight no longer counts. */
  const settle = () => {
    req.current += 1;
    busy.current = false;
    setOpening(false);
    setError(null);
  };
  const open = (s: SetSong) => {
    const st = songStatus(s);
    if ((st.kind === 'ready' || (st.kind === 'getting-ready' && !readsWhileMaking(s))) && s.job_id) return go(playHref(s.job_id, list.id));
    // A kept job counts only until the list knows the song's job: from then on the server's status
    // decides (a job that failed or expired opens the chart, not a dead player).
    const already = made.current.get(s.item_id);
    if (already && !s.job_id) return go(playHref(already, list.id));
    made.current.delete(s.item_id);
    settle();
    setOpenId(s.item_id);
  };
  const close = () => {
    settle();
    setOpenId(null);
    if (!byAddress) return;
    // The list shows now: a reload, or "Edit" and Done, must not open the song again.
    setByAddress(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('song');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  };
  /** "Play the set": its first song starts by itself, as from the end of a set. */
  const playSet = (s: SetSong) => (s.job_id ? startSet(s.job_id, playHref(s.job_id, list.id)) : open(s));
  const back = () => {
    backTo.current = openId;
    close();
  };
  // The phone's Back closes a song opened from the list. Mounted all the time, so an entry left
  // behind (the player opened from an open song, a reload) is stepped over when this page shows again.
  useBackToClose(openId !== null && !byAddress, back);

  // The songs the owner added since.
  const [adding, setAdding] = useState(false);
  const addingNow = useRef(false);
  const [addError, setAddError] = useState<string | null>(null);
  /** What the last add did, for the status line, and the rows it made ("New" for this visit). */
  const [added, setAdded] = useState<readonly string[] | null>(null);
  const [notNow, setNotNow] = useState(() => readNotNow(list.id));
  const addButton = useRef<HTMLButtonElement | null>(null);
  const offer = list.new_from_owner && !(notNow && list.new_from_owner.latest <= notNow) ? list.new_from_owner : null;
  const addNewSongs = async () => {
    if (addingNow.current) return;
    addingNow.current = true;
    setAdding(true);
    setAddError(null);
    setAdded(null);
    let failed: string | null = ADD_NO_ANSWER;
    try {
      const res = await fetch(catchUpApi(list.id), { method: 'POST', cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as (Partial<CatchUpResponse> & { error_code?: string; message?: string }) | null;
      if (res.ok && body?.added) {
        failed = null;
        await onReload?.();
        setAdded(body.added);
      } else if (body?.message) {
        failed = body.message;
        // No retry can work, so the card goes. Its message stays.
        if (body.error_code === 'NOT_FOUND') await onReload?.();
      }
    } catch {
      /* no answer */
    }
    addingNow.current = false;
    setAdding(false);
    setAddError(failed);
  };
  // Focus goes to the first new song, back to Add after a failure, else to the set's name. Only from the
  // page itself, where it is when the card has gone or Safari did not focus the tapped button.
  useEffect(() => {
    if (!added && !addError) return;
    const at = document.activeElement;
    if (at && at !== document.body) return;
    const next = added ? listRef.current?.querySelector<HTMLElement>(`[data-item="${added[0]}"] button`) : addButton.current;
    (next ?? title.current)?.focus();
  }, [added, addError]);
  const later = () => {
    if (addingNow.current || !offer) return;
    saveNotNow(list.id, offer.latest);
    setNotNow(offer.latest);
    setAddError(null);
    title.current?.focus();
  };

  if (song) {
    const st = songStatus(song);
    const playable = (st.kind === 'ready' || st.kind === 'getting-ready') && !!song.job_id;
    const blocked = cannotPlay(song);
    return (
      <main className={`${setStyles.page} ${songStyles.songPage}`} data-testid="bandmate-chart">
        <button type="button" className={`${setStyles.textLink} ${styles.linkBtn}`} onClick={back} data-testid="bandmate-back">
          {CHART_BACK}
        </button>
        <h1 className={`${setStyles.title} ${styles.focusHead}`} ref={heading} tabIndex={-1}>
          {songName(song.title).song}
        </h1>
        {songName(song.title).artist ? <p className={setStyles.songArtist}>{songName(song.title).artist}</p> : null}
        {/* One line above the chords, so they start on the first screen. Green means play: getting the
            audio is a quieter step. */}
        {blocked ? (
          <>
            <p className={setStyles.status} data-testid="bandmate-no-link">
              {blocked}
            </p>
            {/* QA R3: the line says to upload their own copy, so give them the way there. */}
            {song.source === 'upload' ? (
              <a className={kit.secondary} href={UPLOAD_OWN_HREF} data-testid="bandmate-upload-own">
                {UPLOAD_OWN}
              </a>
            ) : null}
          </>
        ) : (
          <>
            <div className={styles.audioRow}>
              <button
                type="button"
                className={st.kind === 'ready' ? kit.primary : kit.secondary}
                // Became ready while this view was open: it plays, and spends nothing.
                onClick={() => (playable ? go(playHref(song.job_id as string, list.id)) : void makeAndPlay(song))}
                aria-disabled={opening || undefined}
                data-testid="bandmate-chart-play"
              >
                {st.kind === 'ready' ? <PlayIcon /> : null}
                {st.kind === 'ready' ? CHART_PLAY : playable ? SEE_PROGRESS : GET_AUDIO}
              </button>
              {playable ? (
                readsWhileMaking(song) && <p className={styles.note}>{gettingReadyLine(song)}</p>
              ) : opening ? null : (
                <p className={styles.note}>{isDemoSetSongTitle(song.title) ? DEMO_PLAY_NOTE : GET_AUDIO_NOTE}</p>
              )}
              <p className={styles.note} role="status" data-testid="bandmate-status">
                {opening ? OPENING : ''}
              </p>
            </div>
            {error ? (
              <p className={setStyles.error} role="alert" data-testid="bandmate-error">
                {error}
              </p>
            ) : null}
          </>
        )}
        {st.kind === 'chords' || readsWhileMaking(song) ? (
          <SharedChart token="" itemId={song.item_id} api={itemChordsApi(list.id, song.item_id)} goneText={CHART_GONE} />
        ) : playable || song.source === 'demo' ? null : (
          <p className={setStyles.status} data-testid="bandmate-no-chart">
            {goneLine(song)}
          </p>
        )}
        {/* Under the chords, as on the shared song page: read this one first, then go on. */}
        <SetNextRow list={list} at={list.items.indexOf(song)} chartPage />
      </main>
    );
  }

  const waiting = firstGettingReady(list.items);
  const primary = primaryAction(list.items);
  const kinds = new Set(list.items.map((s) => songStatus(s).kind));
  const mixed = kinds.has('ready') && kinds.has('chords');
  const hint = copyHint(list.items);
  let addedLine = '';
  if (added) {
    if (added.length === 0) addedLine = NOTHING_TO_ADD;
    else addedLine = list.items.some((s) => added.includes(s.item_id)) ? addedSongs(added.length) : addedUnseen(added.length);
  }
  return (
    <main className={setStyles.page} data-testid="bandmate-set">
      {/* UI audit 12-23 (Jon: "Play at the top"): the owner's header pattern (components/ui/PageKit):
          back, kicker, title, meta, then the action row with the one lime Play first. */}
      <a className={kit.back} href="/sets" data-testid="bandmate-sets-back">‹ Set lists</a>
      <h1 className={`${kit.title} ${styles.focusHead}`} ref={title} tabIndex={-1} data-testid="bandmate-title">
        {list.name}
      </h1>
      <p className={kit.meta} data-testid="bandmate-meta">
        Your copy · {yourSetLine(part, list.items.length)}
      </p>
      {hint ? (
        <p className={styles.hint} data-testid="bandmate-hint">
          {hint}
        </p>
      ) : null}
      {primary || onEdit || list.items.length > 0 ? (
        <div className={`${kit.actions} ${kit.oneRow}`}>
          {primary ? (
            <button type="button" className={kit.primary} onClick={() => playSet(primary.song)} data-testid="bandmate-primary">
              <PlayIcon />
              <span className={kit.label}>{primary.label}</span>
            </button>
          ) : null}
          {/* Nothing to play yet, nothing to pass on. A link that is on is turned off in Edit. */}
          {primary ? (
            <button ref={shareRef} type="button" className={kit.secondary} onClick={onShare} data-testid="bandmate-share">
              Share
            </button>
          ) : null}
          {onEdit ? (
            <button type="button" className={kit.secondary} onClick={onEdit} data-testid="bandmate-edit">
              {EDIT_SET}
            </button>
          ) : null}
        </div>
      ) : null}
      {offer ? (
        <div className={styles.catchUp} role="group" aria-labelledby="catch-up-title" data-testid="catch-up">
          <p className={styles.catchUpTitle} id="catch-up-title">
            {newSongsTitle(offer.count)}
          </p>
          <p className={styles.catchUpSongs}>{newSongsList(offer.titles, offer.count)}</p>
          <div className={styles.catchUpRow}>
            <button
              type="button"
              className={styles.catchUpAdd}
              ref={addButton}
              onClick={() => void addNewSongs()}
              aria-disabled={adding || undefined}
              aria-busy={adding || undefined}
              data-testid="catch-up-add"
            >
              {adding ? ADDING : addSongs(offer.count)}
            </button>
            <button
              type="button"
              className={`${setStyles.textLink} ${styles.linkBtn}`}
              onClick={later}
              aria-disabled={adding || undefined}
              data-testid="catch-up-later"
            >
              {NOT_NOW}
            </button>
          </div>
        </div>
      ) : null}
      {addError ? (
        <p className={setStyles.error} role="alert" data-testid="catch-up-error">
          {addError}
        </p>
      ) : null}
      <p className={styles.added} role="status" data-testid="bandmate-news">
        {news ?? ''}
      </p>
      <p className={styles.added} role="status" data-testid="catch-up-status">
        {addedLine}
      </p>
      {waiting ? (
        <p className={styles.progress} role="status" data-testid="bandmate-progress">
          {gettingReadyLine(waiting)}
        </p>
      ) : null}
      <ol className={`${setStyles.list} ${setStyles.surface}`} ref={listRef}>
        {list.items.map((s, i) => {
          const st = songStatus(s);
          const name = songName(s.title);
          return (
            <li key={s.item_id} className={setStyles.row} data-testid="bandmate-song" data-kind={st.kind} data-item={s.item_id}>
              <button type="button" className={`${setStyles.rowLink} ${styles.rowBtn}`} onClick={() => open(s)}>
                <span className={setStyles.pos} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={setStyles.rowText}>
                  <span className={`${setStyles.rowTitle} ${st.kind === 'none' ? setStyles.dim : ''}`}>
                    {name.song}
                    {added?.includes(s.item_id) ? <span className={styles.newLabel}> {NEW_LABEL}</span> : null}
                  </span>
                  {name.artist ? <span className={setStyles.rowMeta}>{name.artist}</span> : null}
                  {st.kind === 'getting-ready' ? (
                    <span className={setStyles.rowMeta} data-testid="bandmate-chip">
                      {st.chip}
                    </span>
                  ) : null}
                  {st.kind === 'none' ? (
                    <span className={setStyles.rowMeta} data-testid="bandmate-gone">
                      {goneLine(s)}
                    </span>
                  ) : null}
                </span>
                {st.kind === 'ready' ? (
                  <span className={`${styles.chip} ${styles.chipReady}`} data-testid="bandmate-chip">
                    {mixed ? <PlayIcon /> : <span aria-hidden="true">›</span>}
                    <span className={styles.srOnly}>{st.chip}</span>
                  </span>
                ) : (
                  <span className={setStyles.rowCount} aria-hidden="true">
                    ›
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </main>
  );
}
