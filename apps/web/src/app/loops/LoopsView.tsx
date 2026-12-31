'use client';

/**
 * The /loops body (Story 6): pick a song you have already split, ask for its
 * loops, download them.
 *
 * WHAT THIS PAGE DOES NOT DO. It cuts nothing itself. The cut is the worker's
 * (migration 033, #211): the pipeline RECORDS every loop and encodes none, and
 * `POST /api/jobs/:id/loops` asks `worker/loop_cutter.py` to make the 24-bit
 * WAVs. That flow, its polling and its download controls all live in
 * <LoopResults>, which this page mounts unchanged in behaviour. So the loops a
 * user gets here are byte-for-byte the ones the job page used to offer: same
 * bar length, same 24-bit WAV, same per-stem files, same names.
 *
 * WHAT WAS REUSED FROM PR #208 (closed 2026-11-12). #208 built /loops with a
 * BROWSER cutter (Opus stems decoded and sliced in JS). Jon held it for the
 * server-side cut, which then landed as #211, and #208 was closed. Kept from it:
 * the route shape (gated server page + client body + one-line chrome layout)
 * and the page-level CSS. (The paste field it also had was deleted in 29C round 2:
 * every song a signed-in user can open is already in the list; ?job= still works.) Dropped: the whole browser cutter (lib/loops/cut.ts,
 * plan.ts, wav.ts), because it is a second loop implementation of lower
 * quality than the one that now exists.
 *
 * WHY THE SONG PICKER READS THIS BROWSER'S HISTORY AND THE NAV DOES NOT.
 * SignedInChrome sets out why the nav must never resolve a job from the
 * per-browser history store. None of that applies here: the nav links to
 * /loops with no id, and the viewer picks a song explicitly.
 *
 * THE WINDOW (Jon, 2026-11-14, amended 2026-11-15). Loops can be requested
 * only while the song is retained (lib/retention.ts: FREE_RETENTION_HOURS for a
 * song added under a free account, 24 hours for one started without an account,
 * while subscribed plus 30 days on Pro and Studio). Older songs stay in the list,
 * marked "Expired"; opening one says so (lib/loops/availability.ts). No song shows
 * its own deletion date (Jon, 2026-11-30); one general line states the rule.
 *
 * WHERE THE LIST COMES FROM. This browser's history (localStorage, last 20, 24 h)
 * MERGED with the signed-in user's library (GET /api/library, owner-scoped on the
 * server). A library entry carries the server's real deadline (`expiresAtMs`), so
 * a subscriber's song older than 24 hours is listed open. A browser-only entry
 * keeps the 24-hour clock: if the user is signed in and it is not in their
 * library, it is not theirs to keep (anonymous) or it is already deleted.
 *
 * THE LAYOUT (29C loops redesign, 2026-12-24; inventory IA-1, IA-2, IA-3, WF-1, MD-1, MD-2).
 * The song view opens IN PLACE, never below the list, so nothing ever jumps:
 *   - 1024px and wider: master/detail. The list (about 340px) scrolls on its own on the left;
 *     the song is on the right. Picking a song changes the right pane only.
 *   - Narrower: the list and the song are two states of one screen. Picking a song replaces the
 *     list with the song, which has "All songs" at its top.
 * history.pushState makes the browser Back button return to the list (WF-5). A ?job= deep link
 * opens straight into the song. Round 2: at 1024px and wider, with no ?job=, the newest song with
 * loops ready (else the newest whose loops can be made) opens by itself (replaceState, no focus
 * move), so the right pane is never an empty "pick a song" box. Focus moves to the song heading; the page scrolls only when that
 * heading is off screen. A polite live region says when the loops have loaded.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Job } from '@stem-loops/types';
import { LoopResults } from '@/components/LoopResults';
import {
  BinButton,
  PickRow,
  RemoveSongsSheet,
  SELECT_FROM_SONGS,
  SelectBar,
  SongSearch,
  deleteSong,
  removedLine,
  type DeleteResult,
  type Removal,
} from '@/components/library/SongRemoval';
import { getStoredHistoryEntries } from '@/lib/history';
import { layerMark } from '@/lib/ui/back-to-close';
import { jobLabel } from '@/lib/job-label';
import { DELETE_LABEL, SEARCH_FROM_SONGS, matchesSearch, searchFold } from '@/lib/library';
import { UPLOAD_AGAIN_LABEL, failedJobMessage, linksOffStep, otherWaysActions, uploadCostNote } from '@/lib/error-copy';
import { loadRetryInfo } from '@/lib/job-retry-info';
import type { FailedSongOptions } from '@/lib/jobs/retry-policy';
import { spellKey } from '@/lib/play/notation';
import { DID_NOT_FINISH } from '@/lib/song-state';
import { songName } from '@/lib/song-title';
import {
  LOOPS_CLOSED_SHORT,
  expiredOnLabel,
  songFailureLine,
  expiresAtMsOf,
  LOOPS_RETENTION_NOTE,
  jobIdFrom,
  loopsWindowEnd,
  loopsWindowOpen,
  type LoopsClosedReason,
} from '@/lib/loops/availability';

/** One song this browser knows about. `at` is when it was started (ms). */
export interface SongEntry {
  readonly id: string;
  readonly at: number;
  /** The server's end of retention (library entries only). Absent: `at` + 24 h. */
  readonly expiresAtMs?: number | null;
  /** A human name (library entries only). Absent: the short id. */
  readonly label?: string | null;
  /** The song did not finish splitting (library entries only; a browser-only one is known once picked). */
  readonly failed?: boolean;
  /** The song is still being split (library entries only). Its row says so and the list re-reads every 10 s. */
  readonly processing?: boolean;
  /** Every loop is already cut (library `loops_cut`, when the server sends it). Absent: unknown until opened. */
  readonly loopsCut?: boolean;
  /** The account's own song, done or failed: it can be deleted from here (library entries only). */
  readonly canDelete?: boolean;
}

/** What reading the signed-in library came back with. */
export type LibraryRead =
  | { readonly kind: 'ok'; readonly songs: SongEntry[] }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'error' };

/** Library entries first (they carry the real deadline), then browser-only ones; newest first. */
export function mergeSongs(local: SongEntry[], library: SongEntry[]): SongEntry[] {
  const byId = new Map<string, SongEntry>();
  for (const s of library) byId.set(s.id, s);
  for (const s of local) if (!byId.has(s.id)) byId.set(s.id, s);
  return Array.from(byId.values()).sort((a, b) => b.at - a.at);
}

type LoadedJob = Job & { original_filename?: string | null };

/** What fetching a job came back with. */
export type JobFetch =
  | { readonly kind: 'ok'; readonly job: LoadedJob }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'error' };

/** `state` from GET /api/jobs/:id/stems, or null when it could not be read. */
export type StemsState = 'ready' | 'partial' | 'unavailable' | 'encode_failed' | null;

/** Everything this page reaches outside itself, so a test can count the calls. */
export interface LoopsViewDeps {
  listSongs(): SongEntry[];
  /** The signed-in user's library. Optional: absent behaves as signed out. */
  listLibrary?(signal?: AbortSignal): Promise<LibraryRead>;
  fetchJob(id: string, signal?: AbortSignal): Promise<JobFetch>;
  fetchStemsState(id: string, signal?: AbortSignal): Promise<StemsState>;
  /** Keep the address bar on /loops?job=<id> so the view can be bookmarked. */
  setUrl(id: string | null): void;
  now(): number;
  /** Run `fn` once after `ms`; returns a cancel. Absent: setTimeout (scheduleTimer). */
  setTimer?(fn: () => void, ms: number): () => void;
  /**
   * After the USER picks a song: scroll the result heading into view and move
   * focus to it (#709). The result sits below the whole list, so on a phone the
   * tap otherwise looks like it did nothing. Optional: absent uses the real DOM.
   */
  revealJob?(heading: HTMLElement): void;
  /** Leave the song view the way the browser would (history.back). Optional: absent picks "no song". */
  back?(): void;
  /** Follow the browser's Back/Forward (popstate): `fn` gets the ?job= id. Returns an unsubscribe. */
  subscribeUrl?(fn: (id: string | null) => void): () => void;
  /** What GET /api/jobs/:id/retry offers a failed song, or null. Optional: absent offers nothing. */
  fetchRetryInfo?(id: string, signal?: AbortSignal): Promise<FailedInfo | null>;
  /** True at 1024px and wider (master/detail), where a song opens by itself. Optional: absent = never. */
  isWide?(): boolean;
  /** Set ?job= WITHOUT a history entry (the desktop auto-open; null once the open song is deleted). Optional: absent leaves the address bar. */
  replaceUrl?(id: string | null): void;
  /** Delete one of the account's songs, for good. Optional: absent offers no delete. */
  deleteSong?(id: string): Promise<DeleteResult>;
}

/** The width from which /loops is master/detail and opens a song by itself (loops-page.css). */
export const WIDE_MIN_PX = 1024;

/** How often a song that is still splitting is re-read, in ms (its row and its open view). */
export const PROCESSING_POLL_MS = 10 * 1000;

/** Round 4 (code review M1/M2): after a failed re-read the next one waits longer, up to this many doublings. */
export const POLL_BACKOFF_MAX_STEPS = 3;

/** The re-read delay after `fails` failed re-reads in a row: 10 s, 20 s, 40 s, then 80 s. */
export function pollDelayMs(fails: number): number {
  return PROCESSING_POLL_MS * 2 ** Math.min(Math.max(0, fails), POLL_BACKOFF_MAX_STEPS);
}

/** setTimeout's ceiling: a longer delay fires at once, so a later deadline is reached in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The production timer behind `deps.setTimer`. */
export function scheduleTimer(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
}

/**
 * Real DOM: focus without scrolling, and scroll only when the heading is off screen (29C: no
 * jump when the song opens in place). No `behavior` is passed, so the page's CSS
 * `scroll-behavior` decides; the scroll is `block: 'start'`, so the heading's scroll-margin-top
 * applies.
 */
export function revealJobHeading(heading: HTMLElement): void {
  heading.focus({ preventScroll: true });
  const r = heading.getBoundingClientRect();
  const h = typeof window !== 'undefined' ? window.innerHeight : 0;
  if (r.top < 0 || r.bottom > h) heading.scrollIntoView({ block: 'start' });
}

/**
 * #594 (same class as QA-04, #555): may this browser hold a Supabase session? False only when
 * the cookie is readable and has no `sb-<ref>-auth-token` (or `.0`/`.1` chunk) with a value. A
 * HINT, never an auth decision: GET /api/library checks the session itself, and a stale cookie
 * still gets its 401 and the signed-out list. Unreadable cookie: true, so the server decides.
 * TODO(#594): once #593 merges, replace this with `mayBeSignedIn` from `@/lib/session-hint`
 * (the same regex and the same unreadable = true rule); inline here so this PR does not stack
 * on #593.
 */
export function mayHaveSession(read: () => string = () => document.cookie): boolean {
  try {
    return /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=[^;]/.test(read());
  } catch {
    return true;
  }
}

export const productionDeps: LoopsViewDeps = {
  listSongs: () => getStoredHistoryEntries(),
  listLibrary: async (signal) => {
    // #594: signed out, the library can only answer 401, which the browser logs as a console
    // error. This browser's songs are still listed (listSongs, read separately).
    if (!mayHaveSession()) return { kind: 'signed_out' };
    try {
      const res = await fetch('/api/library', { cache: 'no-store', signal });
      if (res.status === 401) return { kind: 'signed_out' };
      if (!res.ok) return { kind: 'error' };
      const body = (await res.json()) as { songs?: LibrarySongWire[] };
      return { kind: 'ok', songs: (body.songs ?? []).map(songFromLibrary) };
    } catch {
      return { kind: 'error' };
    }
  },
  fetchJob: async (id, signal) => {
    try {
      const res = await fetch(`/api/jobs/${id}`, { cache: 'no-store', signal });
      if (res.status === 404) return { kind: 'not_found' };
      if (!res.ok) return { kind: 'error' };
      return { kind: 'ok', job: (await res.json()) as LoadedJob };
    } catch {
      return { kind: 'error' };
    }
  },
  fetchStemsState: async (id, signal) => {
    try {
      const res = await fetch(`/api/jobs/${id}/stems`, { cache: 'no-store', signal });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as { state?: unknown } | null;
      const s = body?.state;
      return s === 'ready' || s === 'partial' || s === 'unavailable' || s === 'encode_failed' ? s : null;
    } catch {
      return null;
    }
  },
  // pushState (29C, WF-5): the browser Back button returns from a song to the list.
  setUrl: (id) => {
    try {
      window.history.pushState({ lpJob: id }, '', id ? `/loops?job=${id}` : '/loops');
    } catch {
      /* the view still works without the address bar following it */
    }
  },
  back: () => window.history.back(),
  isWide: () => typeof window.matchMedia === 'function' && window.matchMedia(`(min-width: ${WIDE_MIN_PX}px)`).matches,
  replaceUrl: (id) => {
    try {
      window.history.replaceState({ lpJob: id, ...layerMark() }, '', id ? `/loops?job=${id}` : '/loops');
    } catch {
      /* the view still works without the address bar following it */
    }
  },
  subscribeUrl: (fn) => {
    const on = () => fn(jobIdFrom(new URLSearchParams(window.location.search).get('job') ?? ''));
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  },
  fetchRetryInfo: async (id, signal) => (await loadRetryInfo(id, { signal })) as FailedInfo | null,
  deleteSong,
  now: () => Date.now(),
};

/** What this page reads of GET /api/jobs/:id/retry. */
type FailedInfo = { readonly action: string; readonly options?: FailedSongOptions };

/** An upload can only be uploaded again: there is no link to try once more. */
const isUpload = (job: LoadedJob): boolean => !job.youtube_url && !!job.original_filename;

/** A song that did not finish: the button and the line of its own page (lib/error-copy.ts). */
function FailedSong({ job, info }: { job: LoadedJob; info: FailedInfo | null | undefined }) {
  const upload = isUpload(job);
  // The text of the song's own failed page, word for word but for "video" (songFailureLine).
  const why = (job.error_code || job.error_message_user ? songFailureLine(failedJobMessage(job)) : null) || 'This song didn’t finish splitting, so it has no loops.';
  const options = info?.options ?? null;
  const next = upload
    ? { href: '/', label: UPLOAD_AGAIN_LABEL, testid: 'lp-new-song' }
    : info === undefined
      ? null
      : info?.action === 'eligible'
        ? // Round 2 (reviews M7): the label says what it does. The retry itself is not started from here:
          // POST /api/jobs/:id/retry spends a song from the allowance, and the song page is where that is
          // shown before the press.
          { href: `/jobs/${job.id}`, label: 'Open song to retry', testid: 'lp-retry' }
        : options
          ? { ...otherWaysActions(options, false)[0], testid: 'lp-new-song' }
          : { href: '/', label: 'Start a new song', testid: 'lp-new-song' };
  const step = info?.action === 'eligible' ? '' : linksOffStep(why, options);
  const cost = options && info?.action !== 'eligible' ? uploadCostNote(options) : null;
  return (
    <div className="lp-state" data-testid="lp-failed">
      {next ? (
        <a href={next.href} className="jp-primary lp-primary" data-testid={next.testid} aria-describedby="lp-failed-why">
          {next.label}
        </a>
      ) : null}
      <p id="lp-failed-why" className="lp-quiet" role="status">
        {why}
        {step}
      </p>
      {cost ? (
        <p className="lp-quiet" data-testid="lp-failed-cost">
          {cost}
        </p>
      ) : null}
    </div>
  );
}

/** The fields of GET /api/library's rows this page reads. */
type LibrarySongWire = {
  id: string;
  title?: string | null;
  original_filename?: string | null;
  youtube_url?: string | null;
  created_at: string;
  expires_at: string;
  status?: string;
  /** True when every loop of the song is cut (GET /api/library, 29C). Older servers omit it. */
  loops_cut?: boolean | null;
  /** One of our demo songs: never the account's to delete. */
  is_demo?: boolean;
};

export function songFromLibrary(r: LibrarySongWire): SongEntry {
  return {
    id: r.id,
    at: new Date(r.created_at).getTime(),
    expiresAtMs: expiresAtMsOf(r.expires_at),
    label: jobLabel(r),
    failed: r.status === 'failed',
    processing: typeof r.status === 'string' && r.status !== 'done' && r.status !== 'failed',
    ...(typeof r.loops_cut === 'boolean' ? { loopsCut: r.loops_cut } : {}),
    ...((r.status === 'done' || r.status === 'failed') && r.is_demo !== true ? { canDelete: true } : {}),
  };
}

type View =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'closed'; readonly reason: LoopsClosedReason }
  | { readonly kind: 'error' }
  | { readonly kind: 'processing'; readonly job: LoadedJob }
  | { readonly kind: 'failed'; readonly job: LoadedJob }
  | { readonly kind: 'ready'; readonly job: LoadedJob; readonly closed: LoopsClosedReason | null };

/**
 * True when this browser KNOWS the song's loops window has closed at `nowMs`: the song is in the
 * list and its clock is authoritative. A browser-only entry's 24 h clock is not authoritative
 * when the library could not be read (it may be a subscriber's song), so then the server decides.
 * Read on load (no request for a closed song) and at render, so the open pane turns Make off at
 * the same moment the idle timer flips its row to "Expired" (#821).
 */
function knownWindowClosed(
  songs: readonly SongEntry[],
  jobId: string,
  libraryKind: LibraryRead['kind'],
  nowMs: number,
): boolean {
  const known = songs.find((s) => s.id === jobId);
  if (!known) return false;
  if (typeof known.expiresAtMs !== 'number' && libraryKind === 'error') return false;
  return !loopsWindowOpen({ expiresAtMs: known.expiresAtMs, createdAtMs: known.at }, nowMs);
}

/** "Nov 30" in the visitor's own zone. Round 2 (reviews): the date only, no clock time. Round 3: no
 *  longer shown on list rows (a song without an artist is a one-line row). No running "N hours ago" (design D9, audit #3). */
export const addedAtLabel = (ms: number): string => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** A song with nothing to name it by. Never a slice of its id (design audit #12). */
const UNNAMED_SONG = 'Your song';

/** The song first, the artist small, by the rule every other list uses (lib/song-title.ts). */
export function splitSongName(label: string): { title: string; artist: string | null } {
  const { song, artist } = songName(label);
  return { title: song, artist };
}

/**
 * A list row's state. Round 2 (reviews: show only exceptions): a song whose loops can be got
 * ('ready': all cut; 'make': not yet) carries no state words, only its own expiry. The exceptions
 * are said in plain words (inventory PA-2, CP-2, ST-1).
 */
export type RowState = 'ready' | 'make' | 'making' | 'splitting' | 'failed' | 'expired';
export const ROW_STATE_COPY: Readonly<Record<RowState, string>> = {
  ready: '',
  make: '',
  making: 'Making loops…',
  splitting: 'Still splitting…',
  failed: DID_NOT_FINISH,
  expired: 'Expired',
};

/** The open song's title: the page's h1 below 1024 px (the list column with the "Download loops" h1 is
 *  hidden there), an h2 beside the list on a wide screen. `wide` starts false (server render: h1). */
function SongHeading({
  wide,
  id,
  className,
  headingRef,
  children,
}: {
  wide: boolean;
  id: string;
  className: string;
  headingRef: React.Ref<HTMLHeadingElement>;
  children: React.ReactNode;
}) {
  const Tag = wide ? 'h2' : 'h1';
  return (
    <Tag id={id} className={className} tabIndex={-1} ref={headingRef} data-testid="lp-song-heading">
      {children}
    </Tag>
  );
}

function RowIcon({ state }: { state: RowState }) {
  if (state === 'splitting' || state === 'making') {
    return (
      <svg className="lp-state-icon lp-spin" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.3" strokeWidth="2" />
        <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  return null;
}

export default function LoopsView({
  initialJobId = null,
  deps = productionDeps,
  chordsShown = true,
}: {
  initialJobId?: string | null;
  deps?: LoopsViewDeps;
  /** DB-17 chord-claim switch, read on the server (lib/chords-claim.ts) and passed down: a client component cannot read it. */
  chordsShown?: boolean;
}) {
  const [songs, setSongs] = useState<SongEntry[] | null>(null);
  const [jobId, setJobId] = useState<string | null>(initialJobId);
  const [view, setView] = useState<View>(initialJobId ? { kind: 'loading' } : { kind: 'none' });
  const [attempt, setAttempt] = useState(0);
  // Songs a pick showed to have failed, so their rows say so too.
  const [failedIds, setFailedIds] = useState<readonly string[]>([]);
  // What opening a song taught us about its loops: true = every loop is cut ("Loops ready").
  const [cutKnown, setCutKnown] = useState<Readonly<Record<string, boolean>>>({});
  const [libraryKind, setLibraryKind] = useState<LibraryRead['kind']>('signed_out');
  const [listTick, setListTick] = useState(0);
  // Failed list re-reads in a row (round 4, M1): the list is kept and the next read waits longer.
  const [listFails, setListFails] = useState(0);
  // Failed quiet re-reads of the open splitting song in a row (round 4, M2).
  const [quietFails, setQuietFails] = useState(0);
  // Undefined until it is known: no button before that, or it would change under the finger.
  const [failedInfo, setFailedInfo] = useState<FailedInfo | null | undefined>(undefined);
  const [announce, setAnnounce] = useState('');
  // Songs whose loops are being made right now (told by the open song's LoopResults).
  const [makingIds, setMakingIds] = useState<readonly string[]>([]);
  // Search, and deleting one song or several (30V). `deletedIds` also keeps a list read that was
  // already on its way from bringing a deleted song back.
  const [query, setQuery] = useState('');
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<readonly Removal[] | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [removedNote, setRemovedNote] = useState('');
  const removeOpener = useRef<HTMLElement | null>(null);
  const noteRef = useRef<HTMLParagraphElement | null>(null);

  // localStorage only exists in the browser, so it is read in an effect, the
  // same shape as app/history/page.tsx. The library is merged in when it answers.
  useEffect(() => {
    const local = deps.listSongs();
    if (!deps.listLibrary) {
      setSongs(local);
      return;
    }
    const ac = new AbortController();
    let live = true;
    const polling = listTick > 0;
    deps.listLibrary(ac.signal).then((lib) => {
      if (!live) return;
      // Round 4 (code review M1): a failed RE-READ keeps the last good list, the open song and the
      // library's authority, and the poll tries again later. Only the first read can say "error".
      if (polling && lib.kind === 'error') {
        setListFails((n) => n + 1);
        return;
      }
      setListFails(0);
      setLibraryKind(lib.kind);
      setSongs(lib.kind === 'ok' ? mergeSongs(local, lib.songs) : local);
    });
    return () => {
      live = false;
      ac.abort();
    };
  }, [deps, listTick]);

  // A song still splitting: re-read the list every 10 s until none is (ST-1).
  const anySplitting = (songs ?? []).some((s) => s.processing === true && !failedIds.includes(s.id));
  useEffect(() => {
    if (!anySplitting || !deps.listLibrary) return;
    return (deps.setTimer ?? scheduleTimer)(() => setListTick((t) => t + 1), pollDelayMs(listFails));
  }, [anySplitting, deps, songs, listFails]);

  // Bumped only by a user pick (a song row). The reveal effect
  // below keys on it alone (not on songs, library, view or job id), so first
  // load from ?job=, "Try again", the library answering late and view changes
  // never move focus or scroll.
  const [revealTick, setRevealTick] = useState(0);
  const jobHeadingRef = useRef<HTMLHeadingElement>(null);
  // True while the current history entry is one this page pushed, so "All songs" can go Back.
  const pushedRef = useRef(false);
  // The row to give focus back to when the song view closes.
  const lastPickRef = useRef<string | null>(null);
  const [returnTick, setReturnTick] = useState(0);
  // A user pick announces its outcome once the song has loaded.
  const announceRef = useRef(false);

  const pick = useCallback(
    (id: string | null) => {
      setJobId(id);
      deps.setUrl(id);
      pushedRef.current = id !== null;
      if (id) {
        lastPickRef.current = id;
        announceRef.current = true;
        setRevealTick((n) => n + 1);
      }
    },
    [deps],
  );

  const backToList = useCallback(() => {
    if (pushedRef.current && deps.back) {
      deps.back();
      return;
    }
    pick(null);
    setReturnTick((n) => n + 1);
  }, [deps, pick]);

  const shownRef = useRef({ jobId, deletedIds });
  shownRef.current = { jobId, deletedIds };
  // Browser Back/Forward: follow the address bar without pushing.
  useEffect(() => {
    if (!deps.subscribeUrl) return;
    return deps.subscribeUrl((id) => {
      // A sheet closing steps back over its own entry: same song, nothing to follow.
      if (id === shownRef.current.jobId) return;
      // The entry of a song deleted here (the one under the confirm sheet, or an older one): there is
      // nothing to go back to, so the entry gets the address of what is open now.
      if (id && shownRef.current.deletedIds.has(id)) {
        deps.replaceUrl?.(shownRef.current.jobId);
        return;
      }
      pushedRef.current = false;
      setJobId(id);
      if (!id) setReturnTick((n) => n + 1);
    });
  }, [deps]);

  // The latest reveal function, kept in a ref (updated in an effect, not during
  // render) so the reveal effect does not re-run when `deps` changes.
  const revealRef = useRef<(heading: HTMLElement) => void>(revealJobHeading);
  useEffect(() => {
    revealRef.current = deps.revealJob ?? revealJobHeading;
  }, [deps]);
  useEffect(() => {
    if (revealTick === 0) return;
    const h = jobHeadingRef.current;
    if (h) revealRef.current(h);
  }, [revealTick]);
  // Back to the list (narrow screens): focus the row that was open, without a jump.
  useEffect(() => {
    if (returnTick === 0 || !lastPickRef.current) return;
    const row = document.querySelector<HTMLElement>(`[data-song-id="${lastPickRef.current}"]`);
    if (!row) return;
    row.focus({ preventScroll: true });
    const r = row.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) row.scrollIntoView({ block: 'center' });
  }, [returnTick]);

  // A poll re-reads the open song without blanking it to "Loading…".
  const silentRef = useRef(false);
  // The list is read through a ref so the 10 s list poll (a new array each time) does not re-fetch
  // and remount the open song, which would lose a running "Making loops…" state.
  const songsRef = useRef<SongEntry[] | null>(songs);
  songsRef.current = songs;
  const songsLoaded = songs !== null;

  useEffect(() => {
    // Read (and clear) the quiet flag first, before ANY early return, so it never leaks into the
    // next pick (round 5, Fable m6: it used to be read after the two returns below).
    const silent = silentRef.current;
    silentRef.current = false;
    if (!silent) setFailedInfo(undefined);
    if (!jobId) {
      setView({ kind: 'none' });
      return;
    }
    // Wait for the list: it is what tells an old song from a mistyped link.
    const songs = songsRef.current;
    if (songs === null) return;
    // A song this browser KNOWS is past the window is closed without a request:
    // the API would answer 404 and say less than we already know. Not when the
    // library could not be read: a browser-only entry's 24 h clock is then not
    // authoritative (it may be a subscriber's song), so the server decides.
    const known = songs.find((s) => s.id === jobId);
    if (knownWindowClosed(songs, jobId, libraryKind, deps.now())) {
      setView({ kind: 'closed', reason: 'expired' });
      return;
    }
    if (!silent) {
      setView({ kind: 'loading' });
      // A new pick starts its poll at 10 s, not at the last song's backed-off delay (round 5, m5).
      setQuietFails(0);
    }
    const ac = new AbortController();
    let live = true;
    (async () => {
      const r = await deps.fetchJob(jobId, ac.signal);
      if (!live) return;
      if (r.kind === 'not_found') {
        setView({ kind: 'closed', reason: known ? 'expired' : 'not_found' });
        return;
      }
      if (r.kind === 'error') {
        // Round 4 (code review M2): a failed QUIET re-read keeps the view and re-arms the poll.
        if (silent) setQuietFails((n) => n + 1);
        else setView({ kind: 'error' });
        return;
      }
      // Any good read ends the backoff (round 5, Fable m5 / Sonnet minor 2).
      setQuietFails(0);
      const job = r.job;
      if (job.status === 'failed') {
        setFailedIds((ids) => (ids.includes(jobId) ? ids : [...ids, jobId]));
        setView({ kind: 'failed', job });
        // An upload can only be uploaded again, so nothing is asked.
        const info = deps.fetchRetryInfo && !isUpload(job) ? await deps.fetchRetryInfo(jobId, ac.signal) : null;
        if (live) setFailedInfo(info);
        return;
      }
      if (job.status !== 'done') return setView({ kind: 'processing', job });
      // Story 6.7: a job that kept no stems (pre-V3-J2) cannot be cut on demand,
      // because the cutter slices the retained stem WAVs. Only asked when there
      // is something left to cut, so a fully cut job costs no extra request.
      const rows = job.loops ?? [];
      const uncut = rows.some((l) => l.cut_at == null);
      setCutKnown((m) => ({ ...m, [jobId]: rows.length > 0 && !uncut }));
      let closed: LoopsClosedReason | null = null;
      if (uncut) {
        const state = await deps.fetchStemsState(jobId, ac.signal);
        if (!live) return;
        if (state === 'unavailable') closed = 'no_stems';
      }
      setView({ kind: 'ready', job, closed });
    })();
    return () => {
      live = false;
      ac.abort();
    };
  }, [jobId, songsLoaded, deps, attempt, libraryKind]);

  // The open song is still splitting: re-read it every 10 s, quietly (ST-1).
  useEffect(() => {
    if (view.kind !== 'processing') return;
    return (deps.setTimer ?? scheduleTimer)(() => {
      silentRef.current = true;
      setAttempt((n) => n + 1);
    }, pollDelayMs(quietFails));
  }, [view, deps, quietFails]);

  // An idle page must not keep saying a song is open past its deadline: one timer, to the next
  // song's closing moment, re-renders the list then (and is cancelled on change or unmount).
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!songs) return;
    const nowMs = deps.now();
    let next: number | null = null;
    for (const s of songs) {
      const end = loopsWindowEnd({ expiresAtMs: s.expiresAtMs, createdAtMs: s.at });
      if (end !== null && end > nowMs && (next === null || end < next)) next = end;
    }
    if (next === null) return;
    return (deps.setTimer ?? scheduleTimer)(() => setTick((t) => t + 1), Math.min(next - nowMs, MAX_TIMER_MS));
  }, [songs, deps, tick]);

  // Re-read on every render, including the idle timer's `tick` at a song's closing moment, so the
  // open pane's Make is re-checked then too (#821) without a second timer.
  const now = deps.now();
  const list = (songs ?? []).filter((s) => !deletedIds.has(s.id));
  const knownSong = jobId ? list.find((s) => s.id === jobId) : undefined;

  const rowState = (s: SongEntry): RowState => {
    if (s.failed === true || failedIds.includes(s.id)) return 'failed';
    if (!loopsWindowOpen({ expiresAtMs: s.expiresAtMs, createdAtMs: s.at }, now)) return 'expired';
    if (s.processing === true) return 'splitting';
    const known = cutKnown[s.id] ?? s.loopsCut;
    // Round 4 (code review M3): what the server says wins. A song known to be all cut is never
    // "Making loops…", whatever an unmounted song view last reported.
    if (makingIds.includes(s.id) && known !== true) return 'making';
    return known ? 'ready' : 'make';
  };

  // Wide (master/detail) or not, for the song heading's level. Follows resizes.
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const read = () => setWide(Boolean(deps.isWide?.()));
    read();
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, [deps]);

  const viewJob = view.kind === 'ready' || view.kind === 'processing' || view.kind === 'failed' ? view.job : null;
  // ST-2: a closed song is named by the list, never "Your song" when the list knows better.
  const songLabel = viewJob ? jobLabel(viewJob) : knownSong?.label || UNNAMED_SONG;
  const { title: songTitle, artist: songArtist } = splitSongName(songLabel);

  // When the user's pick has loaded, say so (A-2).
  useEffect(() => {
    if (!announceRef.current || view.kind === 'loading' || view.kind === 'none') return;
    announceRef.current = false;
    const loops = view.kind === 'ready' ? view.job.loops ?? [] : [];
    const n = loops.length;
    setAnnounce(
      view.kind === 'ready'
        ? n === 0
          ? `${songTitle}: no loops in this song.`
          : `${songTitle}: ${n} ${n === 1 ? 'loop' : 'loops'} loaded.`
        : view.kind === 'processing'
          ? `${songTitle} is still splitting.`
          : view.kind === 'failed'
            ? `${songTitle} didn’t finish.`
            : view.kind === 'closed'
              ? `${songTitle} has expired.`
              : 'This song could not be loaded.',
    );
  }, [view, songTitle]);

  // Bound to the song the mounted LoopResults shows (view.job.id), never to `jobId`: in the render
  // where `jobId` is already the next song, the old view is still mounted and must report as itself
  // (round 4, code review M3).
  const shownId = view.kind === 'ready' ? view.job.id : null;
  const onMakingChange = useCallback(
    (on: boolean) => {
      if (!shownId) return;
      setMakingIds((ids) => (on ? (ids.includes(shownId) ? ids : [...ids, shownId]) : ids.includes(shownId) ? ids.filter((x) => x !== shownId) : ids));
    },
    [shownId],
  );

  const onLoopsChange = useCallback(
    (rows: readonly { cut_at?: string | null }[]) => {
      if (!shownId || rows.length === 0) return;
      const all = rows.every((l) => l.cut_at != null);
      setCutKnown((m) => (m[shownId] === all ? m : { ...m, [shownId]: all }));
    },
    [shownId],
  );

  // The open song's own deadline: the job's (server) expires_at, else the list's.
  const songEndMs = viewJob?.expires_at
    ? expiresAtMsOf(viewJob.expires_at)
    : knownSong
      ? loopsWindowEnd({ expiresAtMs: knownSong.expiresAtMs, createdAtMs: knownSong.at })
      : null;
  const notFound = view.kind === 'closed' && view.reason === 'not_found';

  const metaParts: string[] = [];
  if (viewJob?.bpm) metaParts.push(`${Math.round(viewJob.bpm)} BPM`);
  if (viewJob?.musical_key) metaParts.push(spellKey(viewJob.musical_key)?.text ?? viewJob.musical_key);

  const hasSongs = songs !== null && list.length > 0;
  // The song to open by itself on a wide screen (round 2, reviews M1/M5): the newest with its
  // loops ready, else the newest whose loops can be made (the list is newest first).
  const nextSong = list.find((s) => rowState(s) === 'ready') ?? list.find((s) => rowState(s) === 'make');
  const empty = songs !== null && list.length === 0;
  const nextId = nextSong?.id ?? null;

  // Desktop never shows an empty pane: with no ?job= it opens nextSong, without a history entry,
  // without moving focus or scrolling, and without an announcement.
  useEffect(() => {
    if (jobId || !nextId || !deps.isWide?.()) return;
    pushedRef.current = false;
    setJobId(nextId);
    deps.replaceUrl?.(nextId);
    // `wide` (round 5, Fable m2): a narrow window made wide re-runs this, so the pane fills then too.
  }, [jobId, nextId, deps, wide]);

  const canDelete = (s: SongEntry) => Boolean(deps.deleteSong) && s.canDelete === true;
  const removal = (s: SongEntry): Removal => ({
    key: s.id,
    label: s.label || UNNAMED_SONG,
    kind: 'delete',
    failed: s.failed === true,
    detail: s.failed ? ROW_STATE_COPY.failed : undefined,
    run: () => deps.deleteSong!(s.id),
  });
  const ask = (items: readonly Removal[], el: HTMLElement) => {
    removeOpener.current = el;
    setRemovedNote('');
    setConfirm(items);
  };
  const deletable = list.filter(canDelete).length;
  const pickedSongs = list.filter((s) => picked.has(s.id));
  const matching = list.filter((s) => matchesSearch(searchFold(s.label || UNNAMED_SONG), query));
  const togglePick = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const onRemoved = (item: Removal) => {
    setDeletedIds((prev) => new Set(prev).add(item.key));
  };
  const onConfirmClosed = (gone: readonly Removal[]) => {
    setConfirm(null);
    if (gone.length === 0) return;
    if (gone.some((g) => g.key === jobId)) {
      // The open song is gone: its pane closes, and on a wide screen the next song opens by itself.
      // Only now, not as each song goes, so that next song is never one of those still to be deleted.
      pushedRef.current = false;
      setJobId(null);
      deps.replaceUrl?.(null);
    }
    // Some songs may still be picked (they could not be deleted): stay in Select, so they are one press away.
    if (selecting && pickedSongs.some((s) => !gone.some((g) => g.key === s.id))) return;
    setSelecting(false);
    setPicked(new Set());
    setRemovedNote(removedLine(gone));
  };

  return (
    <main className="lp-wrap" data-mode={jobId ? 'song' : 'list'} data-empty={empty ? 'true' : undefined}>
      <p className="lp-sr" role="status" aria-live="polite" data-testid="lp-announce">
        {announce}
      </p>
      <div className="lp-master">
        <header className="lp-head">
          <h1 className="lp-h1">Download loops</h1>
          {/* One short sentence; none over the signed-in empty state, whose one line says what to do. */}
          {!(empty && libraryKind === 'ok') && <p className="lp-lede">Pick a song, then the parts you want.</p>}
        </header>

        <section className="lp-songs" aria-labelledby="lp-songs-h">
          <h2 id="lp-songs-h" className="lp-sr">
            Your songs
          </h2>
          {!empty && (songs ?? []).length >= SEARCH_FROM_SONGS && <SongSearch id="lp-search" value={query} onChange={setQuery} />}
          {/* Also over the empty state: after the last song is deleted it says so, and holds the focus. */}
          {(removedNote !== '' || selecting || deletable >= SELECT_FROM_SONGS) && (
            <SelectBar
              selecting={selecting}
              picked={pickedSongs.length}
              canSelect={deletable >= SELECT_FROM_SONGS}
              note={removedNote}
              noteRef={noteRef}
              onToggle={() => {
                setSelecting(!selecting);
                setPicked(new Set());
                setRemovedNote('');
              }}
              onDelete={(el) => ask(pickedSongs.map(removal), el)}
            />
          )}
          {songs === null ? (
            <div className="lp-skeleton" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
          ) : empty ? (
            <div className="lp-empty" data-testid="lp-no-songs">
              <p className="lp-empty-line">No songs yet. Paste a song in Play along and its loops will be ready here.</p>
              <a href="/" className="jp-primary lp-primary lp-empty-cta" data-testid="lp-empty-cta">
                Paste a song
              </a>
              {/* round 3 (29C lane, R2 Opus m14 / §2.4): no example pack for a signed-in user. Its one
                  row per part and bar waveform misrepresented the real list. */}
            </div>
          ) : (
            <>
              {matching.length === 0 && (
                <p className="lp-quiet" role="status" data-testid="library-no-match">
                  No songs match “{query.trim()}”.
                </p>
              )}
              <ul className="lp-song-list" data-testid="lp-song-list" hidden={matching.length === 0}>
                {matching.map((s) => {
                  const st = rowState(s);
                  const name = s.label || UNNAMED_SONG;
                  const { title, artist } = splitSongName(name);
                  // Round 4 (code review M4): no row shows its own deletion date (lib/retention.ts, Jon
                  // 2026-11-30). An open row carries no words; the exceptions are said.
                  const side = ROW_STATE_COPY[st] || null;
                  // Round 3 (R2 minor 1 / m8): line 2 is the artist or nothing; a song without one is a
                  // one-line row (data-lines="1"), never a blank second line.
                  const meta = artist;
                  const metaId = `lp-meta-${s.id}`;
                  const selected = jobId === s.id;
                  const face = (
                    <>
                      <span className="lp-song-text">
                        <span className="lp-song-id">{title}</span>
                        {meta && (
                          <span className="lp-song-when" id={metaId} data-testid="lp-song-when">
                            {meta}
                          </span>
                        )}
                      </span>
                      {side && (
                        <span className="lp-song-state" data-testid="lp-song-state" aria-hidden="true">
                          <RowIcon state={st} />
                          {side}
                        </span>
                      )}
                    </>
                  );
                  return (
                    <li key={s.id} className={!selecting && canDelete(s) ? 'jp-with-action' : undefined}>
                      {selecting ? (
                        <PickRow
                          name={side ? `${name}, ${side}` : name}
                          checked={picked.has(s.id)}
                          onToggle={canDelete(s) ? () => togglePick(s.id) : null}
                        >
                          <span className="lp-song" data-testid="lp-song-pick" data-song-id={s.id} data-state={st} data-lines={meta ? '2' : '1'}>
                            {face}
                          </span>
                        </PickRow>
                      ) : (
                        <a
                          href={`/loops?job=${s.id}`}
                          className="lp-song"
                          data-testid="lp-song"
                          data-song-id={s.id}
                          data-state={st}
                          data-open={String(st !== 'failed' && st !== 'expired')}
                          data-lines={meta ? '2' : '1'}
                          aria-current={selected ? 'true' : undefined}
                          aria-label={side ? `${name}, ${side}` : name}
                          aria-describedby={meta ? metaId : undefined}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                            e.preventDefault();
                            if (!selected) pick(s.id);
                            else {
                              const h = jobHeadingRef.current;
                              if (h) revealRef.current(h);
                            }
                          }}
                        >
                          {face}
                          <span className="lp-chev" aria-hidden="true">
                            ›
                          </span>
                        </a>
                      )}
                      {!selecting && canDelete(s) && (
                        <BinButton label={DELETE_LABEL} name={side ? `${name}, ${side}` : name} onPress={(el) => ask([removal(s)], el)} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}

        </section>
        {/* The one general retention line, under the list while the list is the screen. With a song open
            it sits at the end of the song pane instead (one element, so a phone, where this column is
            hidden then, still shows it). */}
        {!jobId && (
          <p className="lp-note" data-testid="lp-window-note">
            {LOOPS_RETENTION_NOTE}
          </p>
        )}

        <footer className="lp-foot">
          <p className="lp-muted">
            Splitting a song does not change who owns it; see the{' '}
            <a href="/terms" className="lp-link">
              terms
            </a>
            .
          </p>
        </footer>
      </div>

      {jobId ? (
        <section className="lp-job" aria-labelledby="lp-job-h" data-testid="lp-job" data-view={view.kind}>
          <div className="lp-job-head">
            {/* phone and tablet only (CSS); round 3: also on "not found", so its heading keeps the
                normal room under the nav and the way back stays quiet */}
            <button type="button" className="lp-back" onClick={backToList} data-testid="lp-back">
              <span aria-hidden="true">←</span> All songs
            </button>
            {/* Round 3 (R2 Fable minor 9 / Opus m12): below 1024 px the list column (and its h1) is
                hidden while a song is open, so the song title is the page's h1 there. */}
            <SongHeading wide={wide} id="lp-job-h" className="lp-song-title" headingRef={jobHeadingRef}>
              {notFound ? 'Song not found' : songTitle}
            </SongHeading>
            {!notFound && (songArtist || metaParts.length > 0 || viewJob) && (
              <p className="lp-song-meta" data-testid="lp-song-meta">
                {songArtist && <span className="lp-song-artist">{songArtist}</span>}
                {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
                {(view.kind === 'ready' || view.kind === 'processing') && (
                  <a href={`/jobs/${jobId}`} className="lp-link lp-to-player">
                    Open in the player
                  </a>
                )}
              </p>
            )}
          </div>

          {view.kind === 'loading' ? (
            <div className="lp-loading" data-testid="lp-loading">
              <span className="lp-sr">Loading…</span>
              <div className="lp-skeleton lp-skeleton-label" aria-hidden="true">
                <span />
              </div>
              <div className="lp-skeleton lp-skeleton-chips" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
                <span />
                <span />
              </div>
              <div className="lp-skeleton lp-skeleton-cta" aria-hidden="true">
                <span />
              </div>
            </div>
          ) : notFound ? (
            // Round 3 (29C lane, R2 minor 6 / m6): no lime here. On a wide screen the list is beside
            // this line; on phone and tablet "← All songs" above is the way back.
            <div className="lp-state" data-testid="lp-closed" data-reason="not_found">
              <p id="lp-closed-why" className="lp-quiet">
                This song isn’t in your list.
              </p>
            </div>
          ) : view.kind === 'closed' ? (
            <div className="lp-state" data-testid="lp-closed" data-reason={view.reason}>
              <a href="/" className="jp-primary lp-primary" data-testid="remake-song" aria-describedby="lp-closed-why">
                Add this song again
              </a>
              <p id="lp-closed-why" className="lp-quiet">
                {view.reason === 'expired' && expiredOnLabel(songEndMs)
                  ? `This song expired on ${expiredOnLabel(songEndMs)}, and its audio was deleted. Adding it again counts as a new song.`
                  : LOOPS_CLOSED_SHORT[view.reason]}
              </p>
            </div>
          ) : view.kind === 'error' ? (
            <div className="lp-state lp-error" role="alert">
              <button type="button" className="jp-primary lp-primary lp-cut" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
              <p className="lp-quiet">We could not load this song just now. This is on our end.</p>
            </div>
          ) : view.kind === 'failed' ? (
            <FailedSong job={view.job} info={failedInfo} />
          ) : view.kind === 'processing' ? (
            <div className="lp-state" data-testid="lp-processing">
              <div className="lp-progress lp-progress-indet" aria-hidden="true">
                <span className="lp-progress-fill" />
              </div>
              <p className="lp-quiet" role="status">
                Still splitting this song into parts. This page updates by itself; the loops will be ready in a few minutes.
              </p>
            </div>
          ) : view.kind === 'ready' ? (
            (view.job.loops ?? []).length === 0 ? (
              <p className="lp-quiet" role="status" data-testid="lp-no-loops">
                We found no steady beat in this song, so there are no bar-length loops to make.{' '}
                {/* DB-17 (lib/chords-claim.ts): no chord claim when the switch is off. */}
                {chordsShown ? 'The parts and chords are still in the player.' : 'The parts are still in the player.'}
              </p>
            ) : (
              <LoopResults
                key={view.job.id}
                job={{ ...view.job, title: view.job.title || view.job.original_filename || undefined }}
                closed={knownWindowClosed(list, jobId, libraryKind, now) ? 'expired' : view.closed}
                songName={songTitle}
                partHeading={wide ? 'h3' : 'h2'}
                onLoopsChange={onLoopsChange}
                onMakingChange={onMakingChange}
              />
            )
          ) : null}
          {!notFound && view.kind !== 'loading' && (
            <p className="lp-note lp-job-note" data-testid="lp-window-note">
              {LOOPS_RETENTION_NOTE}
            </p>
          )}
        </section>
      ) : hasSongs && !nextSong ? (
        <section className="lp-job lp-job-none" aria-label="No song open" data-testid="lp-pick-hint">
          {/* Round 2 (reviews M1/M5): a song with loops to get opens by itself on a wide screen, so this
              pane shows only when none can be opened. Desktop only (on a phone it is hidden while the
              list shows). */}
          <p className="lp-pick-line">None of these songs has loops to get right now.</p>
          <a href="/" className="jp-primary lp-primary lp-next" data-testid="lp-next-song">
            Paste a song
          </a>
        </section>
      ) : null}
      <RemoveSongsSheet
        items={confirm}
        onRemoved={onRemoved}
        onClose={onConfirmClosed}
        returnFocus={() => (removeOpener.current?.isConnected ? removeOpener.current : noteRef.current)}
        signInHref="/login?return_to=/loops"
      />
    </main>
  );
}
