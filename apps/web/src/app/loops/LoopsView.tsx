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
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Job } from '@stem-loops/types';
import { LoopResults } from '@/components/LoopResults';
import { getStoredHistoryEntries } from '@/lib/history';
import { jobLabel } from '@/lib/job-label';
import {
  LOOPS_CLOSED_COPY,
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
}

/** setTimeout's ceiling: a longer delay fires at once, so a later deadline is reached in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The production timer behind `deps.setTimer`. */
export function scheduleTimer(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
}

/**
 * Real DOM: focus without scrolling, then scroll the heading to the top. No
 * `behavior` is passed, so the page's CSS `scroll-behavior` decides (instant
 * on /loops; smooth only if a global sheet such as landing.css is still in the
 * document, and that sheet turns smooth off under reduced motion).
 */
export function revealJobHeading(heading: HTMLElement): void {
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: 'start' });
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
  setUrl: (id) => {
    try {
      window.history.replaceState(null, '', id ? `/loops?job=${id}` : '/loops');
    } catch {
      /* the view still works without the address bar following it */
    }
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
};

export function songFromLibrary(r: LibrarySongWire): SongEntry {
  return {
    id: r.id,
    at: new Date(r.created_at).getTime(),
    expiresAtMs: expiresAtMsOf(r.expires_at),
    label: jobLabel(r),
    failed: r.status === 'failed',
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
 * Read on load (no request for a closed song) and at render, so the open pane turns Cut off at the
 * same moment the idle timer flips its row to "loops closed" (#821).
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
  const [libraryKind, setLibraryKind] = useState<LibraryRead['kind']>('signed_out');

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
  }, [deps]);

  // Bumped only by a user pick (song button, valid paste). The reveal effect
  // below keys on it alone (not on songs, library, view or job id), so first
  // load from ?job=, "Try again", the library answering late and view changes
  // never move focus or scroll.
  const [revealTick, setRevealTick] = useState(0);
  const jobHeadingRef = useRef<HTMLHeadingElement>(null);

  const pick = useCallback(
    (id: string | null) => {
      setJobId(id);
      deps.setUrl(id);
      if (id) setRevealTick((n) => n + 1);
    },
    [deps],
  );

  // The latest reveal function, kept in a ref (updated in an effect, not during
  // render) so the reveal effect does not re-run when `deps` changes.
  // Set from `deps` by the first effect below on mount, before the reveal effect runs.
  const revealRef = useRef<(heading: HTMLElement) => void>(revealJobHeading);
  useEffect(() => {
    revealRef.current = deps.revealJob ?? revealJobHeading;
  }, [deps]);
  useEffect(() => {
    if (revealTick === 0) return;
    const h = jobHeadingRef.current;
    if (h) revealRef.current(h);
  }, [revealTick]);

  useEffect(() => {
    if (!jobId) {
      setView({ kind: 'none' });
      return;
    }
    // Wait for the list: it is what tells an old song from a mistyped link.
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
    setView({ kind: 'loading' });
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
        setView({ kind: 'error' });
        return;
      }
      const job = r.job;
      if (job.status === 'failed') {
        setFailedIds((ids) => (ids.includes(jobId) ? ids : [...ids, jobId]));
        return setView({ kind: 'failed', job });
      }
      if (job.status !== 'done') return setView({ kind: 'processing', job });
      // Story 6.7: a job that kept no stems (pre-V3-J2) cannot be cut on demand,
      // because the cutter slices the retained stem WAVs. Only asked when there
      // is something left to cut, so a fully cut job costs no extra request.
      const uncut = (job.loops ?? []).some((l) => l.cut_at == null);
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
  }, [jobId, songs, deps, attempt, libraryKind]);

  // An idle page must not keep saying "loops open" past the deadline: one timer, to the next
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
  // open pane's Cut is re-checked then too (#821) without a second timer.
  const now = deps.now();
  const list = songs ?? [];

  return (
    <main className="lp-wrap">
      <header className="lp-head">
        <h1 className="lp-h1">Download loops</h1>
        {/* Design audit 2026-11-30, #15: ~200 words to ~40. The retention rule is stated once,
            here, with the "Download what you want to keep" data-safety line; the full policy is
            on /help and /pricing. */}
        <p className="lp-lede">Bar-length loops from each stem, as 24-bit WAV files.</p>
        <p className="lp-note" data-testid="lp-window-note">
          <strong>Loops are cut only when you ask, while the song is kept:</strong> on Free, 24 hours after you
          split it; on Pro and Studio, while you subscribe plus 30 days. Download what you want to keep.
        </p>
      </header>

      <section className="lp-songs" aria-labelledby="lp-songs-h">
        <h2 id="lp-songs-h" className="lp-h2">
          Pick a song
        </h2>
        {songs === null ? null : list.length === 0 ? (
          <p className="lp-muted" data-testid="lp-no-songs">
            No songs on this browser yet.{' '}
            <a href="/" className="lp-link">
              Start a new song →
            </a>
          </p>
        ) : (
          <ul className="lp-song-list" data-testid="lp-song-list">
            {list.map((s) => {
              const failed = s.failed === true || failedIds.includes(s.id);
              const open = !failed && loopsWindowOpen({ expiresAtMs: s.expiresAtMs, createdAtMs: s.at }, now);
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className="lp-song"
                    data-testid="lp-song"
                    data-open={String(open)}
                    aria-pressed={jobId === s.id}
                    onClick={() => pick(s.id)}
                  >
                    <span className="lp-song-id">{s.label || UNNAMED_SONG}</span>
                    <span className="lp-song-when" data-testid="lp-song-when">
                      Added {addedAtLabel(s.at)}
                    </span>
                    <span className={`lp-song-clock${open ? '' : ' lp-song-closed'}`}>
                      {/* No countdown to the song's deletion (Jon, 2026-11-30): open or closed only. */}
                      {failed ? 'did not finish' : open ? 'loops open' : 'loops closed'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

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
            Or paste a song link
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
      </section>

      {jobId && (
        <section className="lp-job" aria-labelledby="lp-job-h" data-testid="lp-job" data-view={view.kind}>
          <div className="lp-job-head">
            <h2 id="lp-job-h" className="lp-h2" tabIndex={-1} ref={jobHeadingRef}>
              {view.kind === 'ready' || view.kind === 'processing' || view.kind === 'failed'
                ? jobLabel(view.job)
                : UNNAMED_SONG}
            </h2>
            {(view.kind === 'ready' || view.kind === 'processing') && (
              <a href={`/jobs/${jobId}`} className="lp-link lp-to-player">
                Open in the player →
              </a>
            )}
          </div>

          {view.kind === 'loading' ? (
            <p className="lp-muted" role="status">
              Loading…
            </p>
          ) : view.kind === 'closed' ? (
            <div className="lp-closed" data-testid="lp-closed" data-reason={view.reason}>
              <button
                type="button"
                className="jp-primary lp-cut"
                disabled
                aria-describedby="lp-closed-why"
                data-testid="cut-loops"
              >
                Cut loops
              </button>
              <p id="lp-closed-why" className="lp-closed-why">
                {LOOPS_CLOSED_COPY[view.reason]}
              </p>
              <a href="/" className="lp-link">
                Start a new song →
              </a>
            </div>
          ) : view.kind === 'error' ? (
            <div className="lp-error" role="alert">
              <p>We could not load that song just now. This is on our end. Try again in a moment.</p>
              <button type="button" className="lp-secondary" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            </div>
          ) : view.kind === 'failed' ? (
            <p className="lp-muted" role="status">
              This song did not finish splitting, so it has no loops.{' '}
              <a href="/" className="lp-link">
                Start a new song →
              </a>
            </p>
          ) : view.kind === 'processing' ? (
            <p className="lp-muted" role="status">
              This song is still being split. Its loops can be cut once it is ready.
            </p>
          ) : view.kind === 'ready' ? (
            (view.job.loops ?? []).length === 0 ? (
              <p className="lp-muted" role="status" data-testid="lp-no-loops">
                We found no steady beat in this song, so there are no bar-length loops to cut.{' '}
                {/* DB-17 (lib/chords-claim.ts): no chord claim when the switch is off. */}
                {chordsShown ? 'The stems and chords are still in the player.' : 'The stems are still in the player.'}
              </p>
            ) : (
              <LoopResults
                job={{ ...view.job, title: view.job.original_filename ?? undefined }}
                closed={knownWindowClosed(list, jobId, libraryKind, now) ? 'expired' : view.closed}
              />
            )
          ) : null}
        </section>
      )}

      <footer className="lp-foot">
        {/* #15: the retention rule is in the intro note; the footer keeps only the rights line. It
            makes no song-library promise, so #344 (no library row for an anonymous song) holds. */}
        <p className="lp-muted">
          Splitting a song does not change who owns it; see the{' '}
          <a href="/terms" className="lp-link">
            terms
          </a>
          .
        </p>
      </footer>
    </main>
  );
}
