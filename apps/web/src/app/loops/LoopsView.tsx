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
 * the route shape (gated server page + client body + one-line chrome layout),
 * the picker (this browser's songs plus a paste field, nothing auto-selected),
 * and the page-level CSS. Dropped: the whole browser cutter (lib/loops/cut.ts,
 * plan.ts, wav.ts), because it is a second loop implementation of lower
 * quality than the one that now exists.
 *
 * WHY THE SONG PICKER READS THIS BROWSER'S HISTORY AND THE NAV DOES NOT.
 * SignedInChrome sets out why the nav must never resolve a job from the
 * per-browser history store. None of that applies here: the nav links to
 * /loops with no id, and the viewer picks a song explicitly.
 *
 * THE WINDOW (Jon, 2026-11-14, amended 2026-11-15). Loops can be requested
 * only while the song is retained: 24 hours on Free (and for any song started
 * without an account); while subscribed plus 30 days on Pro and Studio
 * (lib/retention.ts). Older songs stay in the list, marked closed, and selecting
 * one shows a disabled Cut control with a plain explanation
 * (lib/loops/availability.ts).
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
 * opens straight into the song. Focus moves to the song heading; the page scrolls only when that
 * heading is off screen. A polite live region says when the loops have loaded.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Job } from '@stem-loops/types';
import { LoopResults } from '@/components/LoopResults';
import LoopPackPreview from '@/components/loops/LoopPackPreview';
import { getStoredHistoryEntries } from '@/lib/history';
import { jobLabel } from '@/lib/job-label';
import { loadRetryInfo } from '@/lib/job-retry-info';
import { spellKey } from '@/lib/play/notation';
import {
  LOOPS_CLOSED_SHORT,
  expiresAtMsOf,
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
  /** What GET /api/jobs/:id/retry offers a failed song (`action`), or null. Optional: absent offers nothing. */
  fetchRetryAction?(id: string, signal?: AbortSignal): Promise<string | null>;
}

/** How often a song that is still splitting is re-read, in ms (its row and its open view). */
export const PROCESSING_POLL_MS = 10 * 1000;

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
  subscribeUrl: (fn) => {
    const on = () => fn(jobIdFrom(new URLSearchParams(window.location.search).get('job') ?? ''));
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  },
  fetchRetryAction: async (id, signal) => {
    const info = await loadRetryInfo(id, { signal });
    return info ? info.action : null;
  },
  now: () => Date.now(),
};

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

/** "Nov 30, 3:40 PM" in the visitor's own zone: to the minute, so two songs that share a name
 *  ("YouTube song") are told apart by when they were added. No running "N hours ago" (design D9, audit #3). */
export const addedAtLabel = (ms: number): string =>
  new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** A song with nothing to name it by. Never a slice of its id (design audit #12). */
const UNNAMED_SONG = 'Your song';

/**
 * "Offline — The Royal Sundowners" → { title: 'Offline', artist: 'The Royal Sundowners' }.
 * Only the em-dash form the app writes is split; anything else is all title.
 */
export function splitSongName(label: string): { title: string; artist: string | null } {
  const i = label.indexOf(' — ');
  if (i <= 0) return { title: label, artist: null };
  const artist = label.slice(i + 3).trim();
  return { title: label.slice(0, i).trim(), artist: artist || null };
}

/** A list row's state, in plain words (inventory PA-2, CP-2, ST-1). */
export type RowState = 'ready' | 'make' | 'splitting' | 'failed' | 'expired';
export const ROW_STATE_COPY: Readonly<Record<RowState, string>> = {
  ready: 'Loops ready',
  make: 'Ready to make loops',
  splitting: 'Still splitting…',
  failed: 'Didn’t finish',
  expired: 'Expired',
};

function RowIcon({ state }: { state: RowState }) {
  if (state === 'splitting') {
    return (
      <svg className="lp-state-icon lp-spin" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.3" strokeWidth="2" />
        <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (state === 'ready') {
    return (
      <svg className="lp-state-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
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
  const [paste, setPaste] = useState('');
  const [pasteError, setPasteError] = useState(false);
  const [view, setView] = useState<View>(initialJobId ? { kind: 'loading' } : { kind: 'none' });
  const [attempt, setAttempt] = useState(0);
  // Songs a pick showed to have failed, so their rows say so too.
  const [failedIds, setFailedIds] = useState<readonly string[]>([]);
  // What opening a song taught us about its loops: true = every loop is cut ("Loops ready").
  const [cutKnown, setCutKnown] = useState<Readonly<Record<string, boolean>>>({});
  const [libraryKind, setLibraryKind] = useState<LibraryRead['kind']>('signed_out');
  const [listTick, setListTick] = useState(0);
  const [retryAction, setRetryAction] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');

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
    deps.listLibrary(ac.signal).then((lib) => {
      if (!live) return;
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
    return (deps.setTimer ?? scheduleTimer)(() => setListTick((t) => t + 1), PROCESSING_POLL_MS);
  }, [anySplitting, deps, songs]);

  // Bumped only by a user pick (song row, valid paste). The reveal effect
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

  // Browser Back/Forward: follow the address bar without pushing.
  useEffect(() => {
    if (!deps.subscribeUrl) return;
    return deps.subscribeUrl((id) => {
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
    setRetryAction(null);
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
    const silent = silentRef.current;
    silentRef.current = false;
    if (!silent) setView({ kind: 'loading' });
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
        if (!silent) setView({ kind: 'error' });
        return;
      }
      const job = r.job;
      if (job.status === 'failed') {
        setFailedIds((ids) => (ids.includes(jobId) ? ids : [...ids, jobId]));
        setView({ kind: 'failed', job });
        if (deps.fetchRetryAction) {
          const action = await deps.fetchRetryAction(jobId, ac.signal);
          if (live) setRetryAction(action);
        }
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
    }, PROCESSING_POLL_MS);
  }, [view, deps]);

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
  const list = songs ?? [];
  const knownSong = jobId ? list.find((s) => s.id === jobId) : undefined;

  const rowState = (s: SongEntry): RowState => {
    if (s.failed === true || failedIds.includes(s.id)) return 'failed';
    if (!loopsWindowOpen({ expiresAtMs: s.expiresAtMs, createdAtMs: s.at }, now)) return 'expired';
    if (s.processing === true) return 'splitting';
    const known = cutKnown[s.id] ?? s.loopsCut;
    return known ? 'ready' : 'make';
  };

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

  const onLoopsChange = useCallback(
    (rows: readonly { cut_at?: string | null }[]) => {
      if (!jobId || rows.length === 0) return;
      const all = rows.every((l) => l.cut_at != null);
      setCutKnown((m) => (m[jobId] === all ? m : { ...m, [jobId]: all }));
    },
    [jobId],
  );

  const metaParts: string[] = [];
  if (viewJob?.bpm) metaParts.push(`${Math.round(viewJob.bpm)} BPM`);
  if (viewJob?.musical_key) metaParts.push(spellKey(viewJob.musical_key)?.text ?? viewJob.musical_key);

  const hasSongs = songs !== null && list.length > 0;
  // The newest song whose loops can be got now (the list is newest first).
  const nextSong = list.find((s) => {
    const st = rowState(s);
    return st === 'ready' || st === 'make';
  });
  const empty = songs !== null && list.length === 0;

  return (
    <main className="lp-wrap" data-mode={jobId ? 'song' : 'list'} data-empty={empty ? 'true' : undefined}>
      <p className="lp-sr" role="status" aria-live="polite" data-testid="lp-announce">
        {announce}
      </p>
      <div className="lp-master">
        <header className="lp-head">
          <h1 className="lp-h1">Download loops</h1>
          {/* 29C (CP-1): a promise with the verb, not a spec line. The retention rule moved to one
              quiet line under the list. */}
          <p className="lp-lede">Pick a song, choose the parts you want, and get one-bar WAV loops for your DAW.</p>
        </header>

        <section className="lp-songs" aria-labelledby="lp-songs-h">
          <h2 id="lp-songs-h" className="lp-sr">
            Your songs
          </h2>
          {songs === null ? (
            <div className="lp-skeleton" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
          ) : empty ? (
            <div className="lp-empty" data-testid="lp-no-songs">
              <p className="lp-empty-line">No songs yet. Paste a song on the home page and its loops will be ready here.</p>
              <a href="/" className="jp-primary lp-primary lp-empty-cta" data-testid="lp-empty-cta">
                Paste a song
              </a>
              <LoopPackPreview />
            </div>
          ) : (
            <ul className="lp-song-list" data-testid="lp-song-list">
              {list.map((s) => {
                const st = rowState(s);
                const name = s.label || UNNAMED_SONG;
                const { title, artist } = splitSongName(name);
                const metaId = `lp-meta-${s.id}`;
                const selected = jobId === s.id;
                return (
                  <li key={s.id}>
                    <a
                      href={`/loops?job=${s.id}`}
                      className="lp-song"
                      data-testid="lp-song"
                      data-song-id={s.id}
                      data-state={st}
                      data-open={String(st !== 'failed' && st !== 'expired')}
                      aria-current={selected ? 'true' : undefined}
                      aria-label={`${name}, ${ROW_STATE_COPY[st]}`}
                      aria-describedby={metaId}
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
                      <span className="lp-song-text">
                        <span className="lp-song-id">{title}</span>
                        <span className="lp-song-when" id={metaId} data-testid="lp-song-when">
                          {artist ?? `Added ${addedAtLabel(s.at)}`}
                        </span>
                      </span>
                      <span className="lp-song-state" data-testid="lp-song-state">
                        <RowIcon state={st} />
                        {ROW_STATE_COPY[st]}
                      </span>
                      <span className="lp-chev" aria-hidden="true">
                        ›
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}

          {songs !== null && (
            <p className="lp-window" data-testid="lp-window-note">
              Loops stay while your song does: 24 hours on Free, while you subscribe plus 30 days on Pro and Studio.
            </p>
          )}

          <details className="lp-paste-box" open={pasteError || undefined}>
            <summary className="lp-paste-sum">Have a song link?</summary>
            <form
              className="lp-paste"
              onSubmit={(e) => {
                e.preventDefault();
                const id = jobIdFrom(paste);
                setPasteError(id === null);
                if (id) pick(id);
              }}
            >
              <label className="lp-paste-label" htmlFor="lp-paste-input">
                Paste the link to a song’s page
              </label>
              <div className="lp-paste-row">
                <input
                  id="lp-paste-input"
                  className="lp-input"
                  value={paste}
                  onChange={(e) => {
                    setPaste(e.target.value);
                    setPasteError(false);
                  }}
                  placeholder="https://stem-loops.com/jobs/…"
                  spellCheck={false}
                  aria-invalid={pasteError}
                  aria-describedby={pasteError ? 'lp-paste-error' : undefined}
                />
                <button type="submit" className="lp-secondary">
                  Open
                </button>
              </div>
              {pasteError && (
                <p id="lp-paste-error" className="lp-field-error" role="alert">
                  That does not look like a song link. Copy it from the address bar of the song&apos;s page.
                </p>
              )}
            </form>
          </details>
        </section>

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
            <button type="button" className="lp-back" onClick={backToList} data-testid="lp-back">
              <span aria-hidden="true">←</span> All songs
            </button>
            <h2 id="lp-job-h" className="lp-song-title" tabIndex={-1} ref={jobHeadingRef}>
              {songTitle}
            </h2>
            {(songArtist || metaParts.length > 0 || viewJob) && (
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
              <div className="lp-skeleton lp-skeleton-chips" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <div className="lp-skeleton lp-skeleton-cta" aria-hidden="true">
                <span />
              </div>
            </div>
          ) : view.kind === 'closed' ? (
            <div className="lp-state" data-testid="lp-closed" data-reason={view.reason}>
              <a href="/" className="jp-primary lp-primary" data-testid="remake-song">
                Make this song again
              </a>
              <p id="lp-closed-why" className="lp-quiet">
                {LOOPS_CLOSED_SHORT[view.reason]}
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
            <div className="lp-state" data-testid="lp-failed">
              {retryAction === 'eligible' ? (
                <a href={`/jobs/${jobId}`} className="jp-primary lp-primary" data-testid="lp-retry">
                  Try again
                </a>
              ) : (
                <a href="/" className="jp-primary lp-primary" data-testid="lp-new-song">
                  Paste a song
                </a>
              )}
              <p className="lp-quiet" role="status">
                {view.job.error_message_user?.trim() || 'This song didn’t finish splitting, so it has no loops.'}
                {retryAction === 'eligible' ? ' Try again opens the song, where you can start it once more.' : ''}
              </p>
            </div>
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
                {chordsShown ? 'The stems and chords are still in the player.' : 'The stems are still in the player.'}
              </p>
            ) : (
              <LoopResults
                key={view.job.id}
                job={{ ...view.job, title: view.job.title || view.job.original_filename || undefined }}
                closed={knownWindowClosed(list, jobId, libraryKind, now) ? 'expired' : view.closed}
                onLoopsChange={onLoopsChange}
              />
            )
          ) : null}
        </section>
      ) : hasSongs ? (
        <section className="lp-job lp-job-none" aria-label="No song open" data-testid="lp-pick-hint">
          {/* 29C (PA-1; Jon's delete rule): the example loop pack that sat here showed play buttons
              that did nothing, beside a list of the user's REAL songs. It is replaced by the one
              useful action: open the newest song that has loops to get. Desktop only (on a phone
              this pane is hidden while the list shows). */}
          {nextSong ? (
            <>
              <p className="lp-pick-line">Pick a song on the left, or start with your newest one.</p>
              <a
                href={`/loops?job=${nextSong.id}`}
                className="jp-primary lp-primary lp-next"
                data-testid="lp-next-song"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  pick(nextSong.id);
                }}
              >
                Open {splitSongName(nextSong.label || UNNAMED_SONG).title}
              </a>
            </>
          ) : (
            <>
              <p className="lp-pick-line">None of these songs has loops to get right now.</p>
              <a href="/" className="jp-primary lp-primary lp-next" data-testid="lp-next-song">
                Paste a song
              </a>
            </>
          )}
        </section>
      ) : null}
    </main>
  );
}
