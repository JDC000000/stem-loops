'use client';

/**
 * The job page's client body. Lifted out of `page.tsx` unchanged except for the
 * play-along seam, because `page.tsx` had to become a Server Component to hold
 * the sign-in gate (Story 1.5) — `getUser()` reads cookies, and the only
 * authenticated-page pattern in this repo is a server `getUser()` + `redirect`
 * (see src/app/account/page.tsx, src/app/trial/page.tsx). A Server Component
 * cannot hold this component's polling loop, and `src/app/trial/` already sets
 * the precedent of a colocated client child beside a gated server page.
 *
 * What changed relative to the pre-seam version, and why:
 *   - Story 1.2: `<Player>` is the view for a `done` job.
 *   - Story 6.1 (2026-11-14): the job page does NOT show loops. `<LoopResults>`
 *     moved to /loops, the loop downloader's own page; this page links there
 *     with the job preselected (`/loops?job=<id>`).
 *   - The standalone `<section aria-label="Chords">` moved INTO `<Player>`, so
 *     the chord track can be given `positionSec` from the engine snapshot
 *     (Story 3.4). Mounting it here could not do that — the engine lives in
 *     Player, and that is exactly the wiring that was missing.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { Job } from '@stem-loops/types';
import { JobProgress } from '@/components/JobProgress';
import { WaitDemo, type WaitState } from '@/components/play/WaitDemo';
import { progressPct } from '@/lib/job-progress';
import Player, { type FinishingNote } from '@/components/play/Player';
import { isDemoRow } from '@/lib/retention';
import { requestManifestEarly } from '@/lib/play/early-manifest';
import { jobLabel, processingHeading } from '@/lib/job-label';
import { songName } from '@/lib/song-title';
import { loadRetryInfo } from '@/lib/job-retry-info';
import { ProcessingHeading } from '@/components/ProcessingHeading';
import {
  failedJobMessage,
  isFinalStartRefusal,
  RETRY_ALREADY_MSG,
  RETRY_BUTTON_LABEL,
  RETRY_COOLDOWN_MSG,
  RETRY_COST_CHARGED,
  RETRY_COST_FREE,
  RETRY_GO_TO_LABEL,
  RETRY_LIMIT_MSG,
  RETRY_OF_LABEL,
  RETRY_OF_LINK_TEXT,
  RETRY_TRIAL_USED_FALLBACK_MSG,
  SEE_PRO_LABEL,
  songsUsedUpMessage,
  trialLinksOnlyMessage,
  startRefusalMessage,
  UPLOAD_AGAIN_LABEL,
  linksOffStep,
  otherWaysActions,
  uploadCostNote,
  UPLOAD_ADDED_SENTENCE,
  WAIT_CLOSE_MSG,
  WAIT_MSG,
} from '@/lib/error-copy';
import { jobAutoRetryNote, jobTrimNote } from '@/lib/input-trim';
import { usePageTitle } from '@/lib/use-page-title';
import type { FailedSongOptions } from '@/lib/jobs/retry-policy';
import { DEMO_ARTIST, demoForJobId } from '@/lib/demo-catalog';
import {
  ACTIVE_STALL_MS,
  BACKOFF_POLL_MS,
  NOT_AVAILABLE_RECHECK_MS,
  POLL_MS,
  QUEUED_STALL_MS,
  SESSION_PROBE_URL,
  SLOW_POLL_MS,
  POLL_FETCH_TIMEOUT_MS,
  nextPollStep,
  readPoll,
  readSessionProbe,
  type PollOutcome,
  type SessionProbe,
  type Stall,
} from '@/lib/job-poll';

const TERMINAL = new Set(['done', 'failed']);

/** Said once, politely, when a job this page was watching finishes (design D13, R1). */
export const SONG_READY_ANNOUNCEMENT = 'Your song is ready.';

// ── "Play sooner" ──
// The song server says a song can be played before it is done (`playable`, lib/song-playable.ts). The
// player then opens at once, and one quiet line in it says what is still missing.
export const FINISHING_LINE = 'Tempo and song parts are on the way.';
/** Read aloud once when the player opens early; the line on screen is not a live region. */
export const FINISHING_ANNOUNCEMENT = `You can play your song now. ${FINISHING_LINE}`;
/** The same line when that may no longer be true, so it never says "on the way" for ever. */
export const FINISHING_SLOW_LINE = 'Tempo and song parts are taking longer than usual.';
export const FINISHING_NO_UPDATE_LINE = 'We can\'t get an update right now. You can keep playing.';
export const FINISHING_SIGNED_OUT_LINE = 'You\'ve been signed out.';
/** Gone, or not this account's: the page's heading, and the line of a song that opened early. */
export const NOT_AVAILABLE_LINE = 'This song isn\'t available.';
/** From the player of a song that failed to the page that says what can be done about it. */
export const FAILED_NEXT_LABEL = 'What you can do';
/** While a song plays early, a poll with no news keeps the job as it is, so the player does no work for it. */
const withNews = (next: Job) => (cur: Job | null): Job =>
  cur && (next as Job & { playable?: boolean }).playable === true && JSON.stringify(cur) === JSON.stringify(next) ? cur : next;
/** Visually hidden but read aloud; inline because landing.css (.sr-only) does not load here. */
const SR_ONLY = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
} as const;

/**
 * What the page SAYS about a job that is not done and not failed. Neither of
 * these stops the poll — see the effect below.
 * `unreachable`: the poll itself keeps failing (5xx, network, not-a-job body).
 *   `status` is the last response's status, or `null` when `fetch` itself
 *   rejected; the copy differs, because "check your connection" is false when
 *   our own server answered 500.
 * `stalled`: the poll works, and the job has gone quiet for longer than the
 * pipeline's own timeouts and the reaper's window explain (see lib/job-poll.ts).
 */
type Trouble =
  | { readonly kind: 'unreachable'; readonly status: number | null }
  | { readonly kind: 'stalled'; readonly stall: Stall };

const minutes = (ms: number) => Math.round(ms / 60000);

/**
 * GET /api/jobs/:id/retry (Phase B, B3, #321): what the failed box may offer for this job, and
 * the job it retries. Fetched only for a signed-in visitor's LINK job, so an upload (and the
 * poll tests' jobs) costs no extra request.
 */
export type RetryInfo = {
  action: 'eligible' | 'none' | 'upload_again' | 'already_retried' | 'cap_reached' | 'cooldown' | 'trial_used';
  message?: string;
  retry_of?: string | null;
  retries_left?: number;
  charge?: 'free' | 'charged';
  retried_by?: string | null;
  retry_after_s?: number;
  /** What this account can do besides retrying. Absent when it could not be read. */
  options?: FailedSongOptions;
};

/**
 * #778: the retry facts for the job's CURRENT phase are still being asked for. The failed box
 * shows no action until they arrive, so "Start a new song" is never the primary fill for a
 * moment and then replaced by "Try this song again" at the same place (a mis-tap on a phone).
 */
export const RETRY_PENDING = 'pending' as const;
type RetryState = RetryInfo | null | typeof RETRY_PENDING;
/**
 * If the read has not answered by then (a request that hangs), stop waiting and show "Start a
 * new song". Longer than lib/job-retry-info.ts's 1 + 2 + 4 s of waits, so its usual tries fit.
 */
export const RETRY_INFO_PENDING_CAP_MS = 15_000;
/**
 * Read aloud (visually hidden) while the box waits for the retry facts, so a screen reader
 * hears why the box has no action yet. role="status" so it is a polite live region.
 */
export const RETRY_PENDING_HINT = 'Checking whether this song can be retried…';

/**
 * The song's own name for a heading or the demo's bar: the title (else the upload's file name), song
 * first (lib/song-title.ts). Null while there is none, e.g. a link whose title is not known yet: then
 * the words say "your song", never "YouTube song" or a host.
 */
export function shownSongName(job: Job): string | null {
  const h = processingHeading(job as Parameters<typeof processingHeading>[0]);
  return h.isSource || h.text === 'Your song' ? null : songName(h.text).song;
}

/** The browser tab's name for the song; a demo song's stored title is its file's name, so its own is used. */
function tabName(job: Job | null): string | null {
  if (!job) return null;
  return isDemoRow(job) ? playerLabels(job).title : shownSongName(job);
}

/** Which song it was: with a full library, "Something went wrong" did not say which one. */
export function failedHeading(job: Job): string {
  const name = shownSongName(job);
  return name === null ? 'We couldn’t finish your song' : `We couldn’t finish “${name}”`;
}

/** The stalled page: the song by name when it has one. */
export function stalledHeading(job: Job | null | undefined): string {
  const name = job ? shownSongName(job) : null;
  return name === null ? 'This is taking too long' : `“${name}” is taking too long`;
}

/** Every small line on this page: 14 px, never less. */
const NOTE_SIZE = 'var(--text-md)';

/** A quiet way on still looks like a link: underlined, as home's "Or choose a file" is. */
const quietLink: React.CSSProperties = { fontSize: NOTE_SIZE, color: 'var(--text-secondary)', textDecoration: 'underline', textUnderlineOffset: 4 };

/** The demo layer's way back is a button (it closes the layer), drawn as the quiet link it replaces. */
const demoBackButton: React.CSSProperties = { font: 'inherit', ...quietLink, background: 'none', border: 0, paddingInline: 0, cursor: 'pointer' };

/** QA round 3 F1 (29C): a demo song that did not load, in the demo's words (as the home card's line). */
const DEMO_LOAD_FAILED = 'The demo song didn’t load.';
function demoLoadFailedReason(status: number | null): string {
  if (status === null) return 'Check your connection and try again.';
  if (status === 429) return 'Too many tries in a short time. This page tries again by itself in a moment.';
  if (status >= 500) return 'Something went wrong on our end. Please try again.';
  return 'Please try again.';
}

/** The failed page's quiet way back (29B, design jury round 1): beside its one next step, never instead. */
export const BACK_TO_SONGS_LABEL = 'Back to your songs';

/** A failed UPLOAD gets "Upload again", never a retry (Q-F: link songs only). */
export const isUploadJob = (job: Job): boolean =>
  (job as { input_kind?: string | null }).input_kind === 'upload' || (!job.youtube_url && !!job.original_filename);

// An <a class="jp-primary"> is sized by stem-color.css; a <button> is not, so it is sized here.
const actionButton: React.CSSProperties = {
  marginTop: 16,
  minHeight: 48,
  padding: '0 18px',
  border: 0,
  borderRadius: 'var(--radius-md)',
  fontWeight: 700,
};

/**
 * The back arrow on the player (coordinator note 6, 2026-11-17): "Back to
 * song library" (#316) when signed in, "Back to home" when signed out — never a compound
 * label. The Song library lives at /history.
 */
/**
 * Where the signed-out player's sign-up card sends a visitor (29C; 29G funnel check
 * 2026-12-18, item 1). Signed-out visitors only ever open the demo songs (page.tsx).
 * /signup (29B #1010) redirects to the Create account form, not the Sign in form.
 */
export const SIGN_UP_HREF = '/signup';

export function backLink(signedIn: boolean): { href: string; label: string } {
  return signedIn ? { href: '/history', label: 'Back to song library' } : { href: '/', label: 'Back to home' };
}

/**
 * The player's Song info lines (design D14, audit #5): at most ONE line from the job, the
 * trim note for a song over 5 minutes, and only when the song was trimmed. The sheet's other
 * line is the detected-facts caveat (PlayerScreen), so Song info is two short lines at most.
 * The plan sentence and the demo line are gone from here: the header names the song and its
 * band, and the Free 24-hour statement lives on the library and pricing pages. No per-song
 * deletion countdown either (Jon, 2026-11-30); `expires_at` still drives retention.
 */
export function songInfoLines(job: Job): string[] {
  const trim = jobTrimNote(job);
  return trim ? [trim] : [];
}

/**
 * What the player header says for this job. A demo song is titled from the catalog
 * (lib/demo-catalog.ts) — its row title is the uploaded file's name — and credited to
 * the band; every other job is exactly as before.
 */
export function playerLabels(job: Job): { title: string; artist: string | null } {
  const demo = isDemoRow(job) ? demoForJobId(String(job.id)) : null;
  if (isDemoRow(job)) return { title: demo?.title ?? jobLabel(job), artist: DEMO_ARTIST };
  return { title: jobLabel(job), artist: null };
}

/** 1183 follow-up, the demo panel's focus: after a focusout, forget the remembered control only
 *  when the person moved the focus off it while it is still on the page (a click on an empty part
 *  of the page). A control that was removed is kept, so the focus is put back; one that is still
 *  focused (another tab or window took the focus) is kept too. */
export function forgetsDemoFocus(from: Element | null, kept: Element | null, active: Element | null): boolean {
  return !!from && from === kept && from.isConnected && active !== from;
}

export default function JobView({
  id,
  signedIn = true,
  onBack,
  backLabel,
  demo = false,
  signInHref = `/login?return_to=${encodeURIComponent(`/jobs/${id}`)}`,
}: {
  id: string;
  /** "Sign in again": the page's own sign-in link (page.tsx keeps the set it was opened from). */
  signInHref?: string;
  /** The page already knows this is a demo song: ask for its stem list at once (early-manifest.ts). */
  demo?: boolean;
  signedIn?: boolean;
  /** The home page's demo layer closes in place (see PlayerViewProps.onBack). */
  onBack?: () => void;
  /** What the player's back arrow is called, when it does not go to the library or home. */
  backLabel?: string;
}) {
  const [job, setJob] = useState<Job | null>(null);
  const [missing, setMissing] = useState(false);
  // Appended AFTER the two above on purpose: test/job-page-render.test.mjs seeds
  // `useState` positionally as [job, missing].
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  // Bumped by "Try again" / "Check again": re-runs the polling effect.
  const [attempt, setAttempt] = useState(0);
  // Phase B, B3: the retry facts for this job and the last retry refusal. RETRY_PENDING until
  // the read for the job's current phase answers; null when it answered nothing (404, tries out).
  const [retryState, setRetryInfo] = useState<RetryState>(RETRY_PENDING);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  // Bumped when a RATE_LIMITED cooldown ends, so the box asks again instead of staying stale.
  const [retryCheck, setRetryCheck] = useState(0);
  // LAST on purpose (tests seed useState positionally).
  // A signed-in 404 and the session probe found no session (#800): offer sign-in.
  const [sessionLapsed, setSessionLapsed] = useState(false);
  // A signed-in 404 with a live session (#800): gone or not yours, never which.
  const [notAvailable, setNotAvailable] = useState(false);
  // The demo pages (and the demo over the home page) keep the titles they are found by.
  usePageTitle(demo || missing || sessionLapsed || notAvailable ? null : tabName(job));
  // 30C R1: a demo song is open over this page. The song's own player waits until it is closed.
  const [demoOpen, setDemoOpen] = useState(false);
  // The id of the song whose player opened before it was done. From then on the player stays, whatever the
  // song does next (goes back in the queue, fails, stops answering): never swap the screen under someone
  // who is playing. The line in the player says what happened.
  const [openedEarly, setOpenedEarly] = useState<string | null>(null);
  // QA round 3 F1 (29C): a demo song whose read failed. A demo is a finished song, so one failed read
  // says it did not load: say so at once in the demo's own words (not "where your song is" after the
  // few tries a song being made gets). The poll keeps going behind it; any answer clears this.
  const [demoFailed, setDemoFailed] = useState<{ status: number | null } | null>(null);
  // Try again keeps the panel (and the focus on its button) up until the next answer.
  const [demoRetrying, setDemoRetrying] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 1136 R1: closing the demo with no card to go back to ("Play it", "See why") must not drop the
  // focus to <body>: it goes to the heading of what is on the page now (the song's player, the failed
  // box, a panel). Closing it with the card there, WaitDemo gives the focus to "Play a demo song".
  const mainRef = useRef<HTMLElement | null>(null);
  // The same for "What you can do" in the player of a song that failed.
  const focusHeading = useRef(false);
  const onDemoOpenChange = useCallback((open: boolean) => {
    focusHeading.current = !open;
    setDemoOpen(open);
  }, []);
  useEffect(() => {
    if (demoOpen || !focusHeading.current) return;
    focusHeading.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && document.contains(active)) return;
    const main = mainRef.current;
    if (!main) return;
    const target = main.querySelector<HTMLElement>('h1') ?? main;
    // A heading is not focusable by itself; -1 keeps it out of the tab order.
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus();
  }, [demoOpen, openedEarly]);

  // R1/R2 (29C): Try again, a 429 answer to it, or the poll healing by itself, takes away the control that
  // had the focus (Try again, or the demo's Back row). A focus that fell to <body> goes to the heading of
  // what is there now (the panel's, or the player's), else to Back. A focus elsewhere is left alone.
  // 1183 follow-up: the control itself is kept, not a yes/no, so the focus is moved only when that
  // control has left the page. A click on an empty part of the page also drops the focus to <body>
  // (with no focusin), and must not have it pulled back on the next poll or when the panel goes.
  const demoFocusInside = useRef<Element | null>(null);
  useEffect(() => {
    if (!demo) return;
    const main = mainRef.current;
    const active = document.activeElement;
    const left = demoFocusInside.current;
    if (left && !left.isConnected && (!active || active === document.body || !document.contains(active))) {
      const target = main?.querySelector<HTMLElement>('h1') ?? main?.querySelector<HTMLElement>('[data-testid="demo-back"]') ?? null;
      if (target?.tagName === 'H1' && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target?.focus();
    }
    const noteFocus = () => {
      const a = document.activeElement;
      demoFocusInside.current = a && main?.contains(a) && a.closest('[data-testid="demo-load-failed"], [data-testid="demo-back"]') ? a : null;
    };
    // Focus that leaves the control while it is still on the page (a click on an empty part of the
    // page, which fires no focusin) was moved by the person: forget it. A control that was removed
    // is gone by the time this runs, so it is kept and the focus is put back on the next render.
    // A focusout that leaves the control focused (switching tab or window) changes nothing.
    const noteBlur = (e: FocusEvent) => {
      const from = e.target as Element | null;
      queueMicrotask(() => {
        if (forgetsDemoFocus(from, demoFocusInside.current, document.activeElement)) demoFocusInside.current = null;
      });
    };
    noteFocus();
    document.addEventListener('focusin', noteFocus);
    document.addEventListener('focusout', noteBlur);
    return () => {
      document.removeEventListener('focusin', noteFocus);
      document.removeEventListener('focusout', noteBlur);
    };
  }, [demo, demoFailed, demoRetrying, job]);

  useEffect(() => {
    if (demo) requestManifestEarly(id);
  }, [demo, id]);

  useEffect(() => {
    let stopped = false;
    let failures = 0;
    // #870 N1: the previous step was a re-check of a live-session 404 (or the panel itself).
    let rechecked = false;
    // #892: the panel now outlives failed polls, so a new id / Check again takes it down here.
    setNotAvailable(false);
    // 1183 follow-up: each read gives up after POLL_FETCH_TIMEOUT_MS, and a read still open when the
    // page closes (or the id / Try again starts a new run) is cancelled with its timer.
    let inflight: AbortController | null = null;
    let readCap: ReturnType<typeof setTimeout> | null = null;
    // The cap covers the whole read, body included (R1: a body that stalls after the headers).
    // An abort always throws (the race below settles on it first: its listener is added before the
    // fetch's own), so it lands in the caller's catch as an ordinary failed read, never as the
    // "bad body" readPoll makes of a failed json().
    async function timedRead<T>(url: string, read: (res: Response) => T | Promise<T>): Promise<T> {
      const ctrl = new AbortController();
      inflight = ctrl;
      const aborted = new Promise<never>((_, reject) => {
        ctrl.signal.addEventListener('abort', () => reject(new DOMException('The read gave up.', 'AbortError')), { once: true });
      });
      // Nobody may be racing it when the cap fires after the read finished: no unhandled rejection.
      aborted.catch(() => undefined);
      readCap = setTimeout(() => ctrl.abort(), POLL_FETCH_TIMEOUT_MS);
      try {
        const res = await Promise.race([fetch(url, { cache: 'no-store', signal: ctrl.signal }), aborted]);
        return await Promise.race([read(res), aborted]);
      } finally {
        if (readCap) clearTimeout(readCap);
        readCap = null;
        if (inflight === ctrl) inflight = null;
      }
    }

    async function poll() {
      let outcome: PollOutcome;
      try {
        // A timed-out read lands in the catch below: an ordinary failed poll, tried again.
        outcome = await timedRead(`/api/jobs/${id}`, (res) => readPoll(res));
      } catch {
        outcome = { kind: 'error', status: null };
      }
      if (stopped) return;
      // #800: a signed-in 404 is gone / not yours / signed out. Ask the existing session
      // endpoint which; a signed-out page (demo) has no session to ask about.
      let session: SessionProbe | undefined;
      if (outcome.kind === 'missing' && signedIn) {
        try {
          session = await timedRead(SESSION_PROBE_URL, readSessionProbe);
        } catch {
          session = { kind: 'unknown', status: null };
        }
        if (stopped) return;
      }
      const step = nextPollStep(outcome, failures, Date.now(), signedIn, session, rechecked);
      if (demo) {
        // Any answer but the song is a failed read: a 404 included, signed in or out (R1: a signed-in
        // 404 used to wait for the session probe's re-checks). The song clears every panel.
        setDemoFailed(outcome.kind === 'job' ? null : { status: outcome.kind === 'missing' ? 404 : outcome.status });
        setDemoRetrying(false);
        if (outcome.kind === 'job') setMissing(false);
      }
      failures = step.failures;
      rechecked = step.action === 'recheck' || step.action === 'notAvailable';
      // Any other answer (or a fresh run after a new id / Try again) takes the panel down.
      if (step.action !== 'sessionLapsed') setSessionLapsed(false);
      // #892: only an answer that says something about the job retracts "isn't available";
      // a failed poll or a re-check under the panel proves nothing either way.
      if (step.action !== 'notAvailable' && step.action !== 'recheck' && step.action !== 'retry' && step.action !== 'unreachable') {
        setNotAvailable(false);
      }
      if (step.action === 'sessionLapsed' || step.action === 'notAvailable') {
        // The server just ANSWERED (404), so an earlier "can't get an update" claim is stale.
        setTrouble((t) => (t?.kind === 'unreachable' ? null : t));
      }
      switch (step.action) {
        case 'missing':
          setMissing(true);
          return;
        case 'notAvailable':
          // Gone or not this user's: SAY SO, DO NOT STOP (#892). Two transient auth failures
          // look the same, so keep asking slowly; a job answer takes the panel down.
          setNotAvailable(true);
          timer.current = setTimeout(poll, SLOW_POLL_MS);
          return;
        case 'recheck':
          // Claim nothing yet: the 404 may be the route's own auth call failing for a moment.
          timer.current = setTimeout(poll, NOT_AVAILABLE_RECHECK_MS);
          return;
        case 'sessionLapsed':
          // SAY SO, DO NOT STOP: the job may still be running behind a lapsed session.
          setSessionLapsed(true);
          timer.current = setTimeout(poll, SLOW_POLL_MS);
          return;
        case 'retry':
          // NEVER store a failed poll as the job: a 5xx envelope has no `status`,
          // and used to render "Processing… 0%" for as long as the server stayed down.
          timer.current = setTimeout(poll, step.waitMs ?? BACKOFF_POLL_MS);
          return;
        case 'unreachable':
          // SAY SO, DO NOT STOP. Returning here is what made a five-minute
          // outage permanent: the panel stayed up until the user clicked, where
          // the version before this feature self-healed. The slow poll is the
          // path back that does not need a click.
          setTrouble({ kind: 'unreachable', status: step.status });
          timer.current = setTimeout(poll, step.waitMs ?? SLOW_POLL_MS);
          return;
        case 'terminal':
          setJob(step.job);
          setTrouble(null);
          return;
        case 'stalled':
          // SAY SO, DO NOT STOP. Returning here lost a legitimately slow job:
          // queued behind another and finishing later, the page said "nothing
          // has picked it up" and then never looked again, so the finished
          // track never appeared. `terminal` and `continue` below clear the
          // panel, so a late finish both renders AND retracts the claim.
          setJob(step.job);
          setTrouble({ kind: 'stalled', stall: step.stall });
          timer.current = setTimeout(poll, SLOW_POLL_MS);
          return;
        case 'continue':
          setJob(withNews(step.job));
          setTrouble(null);
          timer.current = setTimeout(poll, POLL_MS);
          return;
      }
    }

    poll();
    return () => {
      stopped = true;
      if (timer.current) clearTimeout(timer.current);
      if (readCap) clearTimeout(readCap);
      inflight?.abort();
    };
  }, [id, attempt, signedIn, demo]);

  // B3: ask once per (job, failed?) whether this LINK job may be retried and what it retries.
  const isLinkJob = !!job && !!job.youtube_url && signedIn;
  const isFailed = job?.status === 'failed';
  // #778: facts read while the job was processing (`none`) say nothing about the failed job,
  // and another id's facts say nothing about this one. When either changes, drop them in the
  // SAME render (before paint), not in an effect, so the stale `none` is never on screen.
  const retryKey = `${id}|${isFailed ? 'failed' : 'open'}`;
  const [retryKeySeen, setRetryKeySeen] = useState(retryKey);
  if (retryKeySeen !== retryKey) {
    setRetryKeySeen(retryKey);
    setRetryInfo(RETRY_PENDING);
  }
  // The key the page shows now: an answer for an older key (still in flight when the job
  // flipped) is dropped, even before the old effect's cleanup aborts it.
  const liveRetryKey = useRef(retryKey);
  liveRetryKey.current = retryKey;
  const retryInfo: RetryInfo | null = retryState === RETRY_PENDING ? null : retryState;
  // Only a signed-in link job asks; any other failed box never waits.
  const retryPending = isLinkJob && retryState === RETRY_PENDING;

  // Design D13 (R1): screen readers hear the song is ready when the job FLIPS to
  // done while this page watches it. JobProgress unmounts at done, so the live
  // region lives here, as the first child of <main> in BOTH returns below: React
  // keeps the same node across the switch to the player and only its text
  // changes, which is what a polite region announces. A page opened on an
  // already-finished song says nothing (nothing changed), and percents are never
  // announced (this text is empty until done).
  // #896: the flag is per job: it holds the id of the job seen unfinished, so a page given a
  // new id that is already done (or still showing the old job until the new one answers)
  // does not say the new song is ready.
  const sawUnfinished = useRef<string | null>(null);
  if (job && !TERMINAL.has(job.status)) sawUnfinished.current = String(job.id);
  // A finished job that is not the one seen unfinished clears the flag, so coming back to an
  // earlier watched song (A, then B, then A again, all finished) does not re-announce A.
  else if (job && sawUnfinished.current !== String(job.id)) sawUnfinished.current = null;
  const jobId = job ? String(job.id) : null;
  const unfinished = !!job && job.status !== 'done';
  const nothingWrong = !missing && !notAvailable && !sessionLapsed && trouble?.kind !== 'unreachable';
  const canOpenEarly = !!job && !TERMINAL.has(job.status) && signedIn && (job as Job & { playable?: boolean }).playable === true;
  const playingEarly = unfinished && !demoOpen && (openedEarly === jobId || (canOpenEarly && nothingWrong));
  useEffect(() => setOpenedEarly(null), [id]);
  useEffect(() => {
    if (playingEarly) setOpenedEarly(jobId);
  }, [playingEarly, jobId]);
  const leaveFailedPlayer = () => {
    focusHeading.current = true;
    setOpenedEarly(null);
  };
  const finishing: FinishingNote | null = !playingEarly
    ? null
    : job?.status === 'failed'
      ? { text: failedJobMessage(job), failed: { heading: failedHeading(job), action: FAILED_NEXT_LABEL, onAction: leaveFailedPlayer } }
      : sessionLapsed
        ? { text: FINISHING_SIGNED_OUT_LINE, link: { href: signInHref, label: 'Sign in again' } }
        : notAvailable || missing
          ? { text: NOT_AVAILABLE_LINE }
          : trouble
            ? { text: trouble.kind === 'stalled' ? FINISHING_SLOW_LINE : FINISHING_NO_UPDATE_LINE }
            : { text: FINISHING_LINE };
  const readyAnnouncer = (
    <p role="status" aria-live="polite" data-testid="job-ready-announce" style={SR_ONLY}>
      {job?.status === 'done' && sawUnfinished.current === String(job.id)
        ? SONG_READY_ANNOUNCEMENT
        : finishing && !finishing.failed
          ? finishing.text === FINISHING_LINE ? FINISHING_ANNOUNCEMENT : finishing.text
          : ''}
    </p>
  );
  useEffect(() => {
    if (!isLinkJob) return;
    const ctl = new AbortController();
    const key = `${id}|${isFailed ? 'failed' : 'open'}`;
    // A read that never answers (a hung request) must not hide every action for good.
    let capped = false;
    const cap = setTimeout(() => {
      capped = true;
      setRetryInfo((cur) => (cur === RETRY_PENDING ? null : cur));
    }, RETRY_INFO_PENDING_CAP_MS);
    loadRetryInfo(id, { signal: ctl.signal }).then((b) => {
      if (ctl.signal.aborted || liveRetryKey.current !== key) return;
      clearTimeout(cap);
      const next = b ? (b as RetryInfo) : null;
      // #912: once the cap has put "Start a new song" up as the primary, a late answer must not
      // swap "Try this song again" into its place. Any other state (a cooldown) takes the answer.
      // No per-try limit: a slow but healthy answer before the cap still offers the retry.
      if (capped) setRetryInfo((cur) => (cur === null ? cur : next));
      else setRetryInfo(next);
    });
    return () => {
      ctl.abort();
      clearTimeout(cap);
    };
  }, [id, isLinkJob, isFailed, retryCheck]);

  // B3: a cooldown says when it ends; ask again then (once per cooldown answer).
  const cooldownS = retryInfo?.action === 'cooldown' ? retryInfo.retry_after_s ?? 60 : null;
  useEffect(() => {
    if (cooldownS === null) return;
    const t = setTimeout(() => setRetryCheck((n) => n + 1), Math.max(1, cooldownS) * 1000 + 500);
    return () => clearTimeout(t);
  }, [cooldownS, retryInfo]);

  async function startRetry() {
    if (retryBusy) return;
    setRetryBusy(true);
    setRetryNote(null);
    try {
      const res = await fetch(`/api/jobs/${id}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const body = (await res.json().catch(() => null)) as { id?: string; message?: string; error_code?: string } | null;
      if ((res.status === 200 || res.status === 201) && body?.id) {
        window.location.assign(`/jobs/${body.id}`);
        return;
      }
      if (res.status === 429 && body?.error_code === 'RETRY_LIMIT') {
        setRetryInfo((cur) => ({ ...(cur && cur !== RETRY_PENDING ? cur : {}), action: 'cap_reached' }));
      }
      // Beta QA S1 (QW-1): a 402 (this month's songs are used up) cannot work by pressing again,
      // so the button goes and the reason stays. Any other refusal (C-1: a 429 from the rate
      // limit) keeps the button: it can work later.
      if (isFinalStartRefusal(res.status)) {
        setRetryInfo((cur) => {
          const c: Partial<RetryInfo> = cur && cur !== RETRY_PENDING ? cur : {};
          // The month ran out since the facts were read, so "Try another link" goes too. A used-up
          // trial says nothing about the month.
          return { ...c, action: 'none', ...(c.options && body?.error_code !== 'TRIAL_EXHAUSTED' ? { options: { ...c.options, links: 'used_up' as const } } : {}) };
        });
      }
      setRetryNote(startRefusalMessage(body, 'We couldn\'t start that just now. Wait a moment and try again.'));
    } catch {
      setRetryNote("We couldn't reach the server. Check your connection and try again.");
    } finally {
      setRetryBusy(false);
    }
  }

  // GUTTER: the token, never a literal. Found across #197 + #194 — neither PR
  // could see it alone. This was a hard-coded `24px`, and the mixer's entire
  // 360px layout budget is computed against the app's 16px gutter.
  //
  // ⚠️ SCOPE OF THE MEASUREMENT, stated precisely because an earlier draft of
  // this comment overstated it. On a tree that HAS #194's 5c3c181, its reviewer
  // measured the extra 8px per side eating the mixer's margin: channels at
  // exactly 46.00px (360 − 48 − 24 − 2 = 286 of usable width) and "VOCALS"
  // truncated to "VOCA…". That is NOT reproducible on THIS branch: 5c3c181 is
  // not an ancestor here (`git merge-base --is-ancestor` says so), and measured
  // on this tree channels land at 52.00px with no clipping at 320 / 360 / 390.
  // So the hard-coded 24px is a latent defect that lands the moment #194
  // merges, not a live one — which is reason to fix it now, not reason to
  // claim a truncation this branch does not show. An inline literal is what
  // made the drift invisible to both sides, so the number is gone.
  //
  // THE TOKEN IS IN SCOPE AND THE FALLBACK IS DEAD. What stood here claimed the
  // opposite — that `--sl-gutter` lived only in src/styles/landing.css, that
  // this route is outside the (landing) group so the token was "NOT in scope",
  // and that the `16px` was therefore "LOAD-BEARING". All three were false:
  //   • `--sl-gutter` is declared at `:root` in src/styles/design-tokens.css,
  //     which src/app/globals.css imports and src/app/layout.tsx imports — so
  //     it resolves on every route, this one included.
  //   • It is 16px at :root and 32px above the 760px breakpoint, so a desktop
  //     job page gets a 32px gutter, not 16px. The fallback value was not even
  //     the right number for the widths it was supposed to cover.
  //   • landing.css:28 says outright that the token lives in design-tokens.css.
  // Believing that comment is what put the wrong container widths (904/712
  // instead of the real 872/680) in #207's evidence table, twice.
  //
  // WHY THE FALLBACK STAYS ANYWAY, which is a different claim from the one
  // above. It is dead code — the token resolves, so nothing reads it — but it
  // is deliberate dead code: play-player.test.mjs's
  // "the gutter token is in scope on this route" gate pins all three links of
  // the import chain AND pins this fallback, on the reasoning that an
  // unresolvable `var()` is invalid at computed-value time and would take the
  // whole padding shorthand down with it, 48px top and 96px bottom included,
  // rather than degrade. That decision is recorded there, so it is not
  // re-litigated here.
  //
  // ONE THING THAT DECISION DID NOT HAVE, for whoever picks it up: the
  // fallback's VALUE is wrong for most of the widths it would cover. If the
  // chain ever broke, this page would render a 16px gutter at every width,
  // including the desktop widths where the token is 32px — so it is not a
  // faithful degradation, it is a different layout that happens not to crash.
  // The alternative reading is that there is no silent-failure mode to guard
  // at all: the only way the token stops resolving is globals.css dropping
  // design-tokens.css, which takes every colour, font and spacing token on the
  // page with it and is loud. Left as it is, and flagged.
  const wrap: React.CSSProperties = {
    maxWidth: 960,
    margin: '0 auto',
    padding: '48px var(--sl-gutter, 16px) 96px',
    fontFamily: 'var(--font-sans)',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 28,
  };

  // QA round 3 F2 (29C): a demo song's way out says where it goes, in every state, with the player
  // header's own words: in the demo layer it closes the layer (onBack), as the header's back arrow
  // does; on /demo/<slug> it is the header's back link. "Start a new song" is for the person's songs.
  const demoBack = backLabel ? { ...backLink(signedIn), label: backLabel } : backLink(signedIn);
  const back = (
    <div style={{ width: '100%', maxWidth: 560 }}>
      {demo && onBack ? (
        <button type="button" className="jp-back" data-testid="demo-back" onClick={onBack} style={demoBackButton}>
          <span aria-hidden="true">← </span>
          {demoBack.label}
        </button>
      ) : demo ? (
        <Link href={demoBack.href} className="jp-back" data-testid="demo-back" style={quietLink}>
          <span aria-hidden="true">← </span>
          {demoBack.label}
        </Link>
      ) : (
        <Link href="/" className="jp-back" style={quietLink}>
          Start a new song →
        </Link>
      )}
    </div>
  );

  // Story 1.2 — the player is the PRIMARY view, and (design v1.4, P1.1) it is
  // the whole screen: a fixed, non-scrolling surface whose own header replaces
  // the site nav. Nothing else renders around it, so nothing sits behind it in
  // the tab order: the "Start a new song" link, the trim note, the deletion
  // time and "Download loops" (Story 6.1: loops live on /loops) moved to its
  // back arrow, ⋯ menu and Song info.
  // An unfinished song (playingEarly) is the SAME player: when it is done, its props change and nothing remounts.
  if (job && (playingEarly || (job.status === 'done' && !demoOpen && !missing && !notAvailable))) {
    const labels = playerLabels(job);
    // What is still being worked out comes in one go, when the song is done.
    const known = playingEarly ? null : job;
    return (
      <main ref={mainRef}>
        {readyAnnouncer}
        <Player
          jobId={job.id}
          isDemo={isDemoRow(job)}
          loops={known?.loops}
          songParts={(known as (Job & { song_parts?: unknown }) | null)?.song_parts}
          partFixes={(known as (Job & { part_fixes?: unknown }) | null)?.part_fixes}
          finishing={finishing}
          enabled
          title={labels.title}
          bpm={known?.bpm ?? null}
          musicalKey={known?.musical_key ?? null}
          {...(labels.artist ? { artist: labels.artist } : {})}
          back={demoBack}
          songInfo={songInfoLines(job)}
          // Design P3.1: no "Download loops" for a demo song — loop cutting is denied
          // to everyone but the demo system account, so the link would only 404.
          loopsHref={playingEarly || isDemoRow(job) ? null : `/loops?job=${job.id}`}
          {...(onBack ? { onBack } : {})}
          {...(signedIn ? {} : { signUpHref: SIGN_UP_HREF })}
        />
      </main>
    );
  }

  // QA round 3 F1 (29C): a demo song with no job to show and any failed answer gets the demo's own
  // panel in place of the song panels (sign-in, not available, not found, can't get an update).
  const demoDown = demo && !job && demoFailed !== null;
  const demoDownStatus = demoFailed?.status ?? null;

  // Being made, as far as we know: the page below is the waiting page, with the demo on offer.
  const making = !!job && !TERMINAL.has(job.status) && !sessionLapsed && !notAvailable && !missing && !trouble;
  const waitState: WaitState =
    // A song that can be played is ready to someone playing the demo: "Play it" opens it.
    job?.status === 'done' || (canOpenEarly && nothingWrong)
      ? { kind: 'ready' }
      : job?.status === 'failed'
        ? { kind: 'failed' }
        : // The demo can only be open over a song that was being made: once a panel replaces its
          // progress (signed out, not found, stalled, unreachable), the bar must not still say "Getting
          // your song ready" (1136 R1). "See why" closes the demo onto that panel.
          !making && (job || missing || sessionLapsed || notAvailable || trouble)
          ? { kind: 'trouble' }
          : { kind: 'waiting', pct: job ? progressPct(job.status, job.events) : 0 };

  return (
    <main ref={mainRef} style={wrap}>
      {readyAnnouncer}
      {demoDown ? (
        <div
          role="alert"
          data-testid="demo-load-failed"
          style={{ width: '100%', maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}
        >
          <h1 style={{ margin: 0, fontSize: 'var(--text-xl)', color: 'var(--text-primary)' }}>{DEMO_LOAD_FAILED}</h1>
          <p style={{ margin: 0, color: 'var(--text-muted)' }}>{demoLoadFailedReason(demoDownStatus)}</p>
          {/* Not after a 429: asking again at once is what it was told not to do (as the panel below). */}
          {demoDownStatus !== 429 && (
            <button
              type="button"
              className="jp-primary"
              data-testid="demo-try-again"
              aria-busy={demoRetrying || undefined}
              aria-disabled={demoRetrying || undefined}
              style={{ ...actionButton, marginTop: 8, ...(demoRetrying ? { cursor: 'progress' } : {}) }}
              onClick={() => {
                if (demoRetrying) return;
                setDemoRetrying(true);
                setAttempt((n) => n + 1);
              }}
            >
              {demoRetrying ? 'Trying again…' : 'Try again'}
            </button>
          )}
        </div>
      ) : sessionLapsed ? (
        <div
          role="alert"
          data-testid="job-session-lapsed"
          style={{ width: '100%', maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <h1 style={{ margin: 0, fontSize: 'var(--text-xl)', color: 'var(--text-primary)' }}>You&apos;ve been signed out.</h1>
          <p style={{ margin: 0, color: 'var(--text-muted)' }}>
            Sign in again to see this song. If it&apos;s still processing, it keeps going while you&apos;re signed out.
          </p>
          <a href={signInHref}>Sign in again</a>
        </div>
      ) : notAvailable ? (
        <div
          role="alert"
          data-testid="job-not-available"
          style={{ width: '100%', maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <h1 style={{ margin: 0, fontSize: 'var(--text-xl)', color: 'var(--text-primary)' }}>{NOT_AVAILABLE_LINE}</h1>
          <p style={{ margin: 0, color: 'var(--text-muted)' }}>
            It may have been deleted, or the link may be wrong or for another account.
          </p>
          <Link href="/history">Go to your song library</Link>
        </div>
      ) : missing ? (
        <div style={{ width: '100%', maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <h1 style={{ margin: 0, fontSize: 'var(--text-xl)', color: 'var(--text-primary)' }}>We couldn&apos;t find that song.</h1>
          <p style={{ margin: 0, color: 'var(--text-muted)' }}>On Free, files are deleted after 7 days, so it may have expired.</p>
        </div>
      ) : trouble?.kind === 'unreachable' && !(job && TERMINAL.has(job.status)) ? (
        <div
          className="jp-failed"
          role="alert"
          data-testid="job-unreachable"
          style={{ width: '100%', maxWidth: 560, padding: '20px 24px', borderRadius: 'var(--radius-lg)', background: 'var(--status-failed-bg)' }}
        >
          <h1 style={{ margin: '0 0 8px', fontSize: 'var(--text-xl)' }}>We can&apos;t get an update right now</h1>
          <p style={{ margin: 0 }}>
            {trouble.status === null
              ? "This page couldn't reach the server for the last few tries, so we don't know where your song is. " +
                'It may well be fine. Check your connection and try again.'
              : trouble.status === 429
                ? 'Too many requests came from your account or network in a short time. Please wait a little: ' +
                  'this page then checks again by itself. Your song is not affected.'
                : `Our server answered the last few tries with an error (${trouble.status}), so we don't know where your ` +
                  `song is. It may well be fine${trouble.status >= 500 ? ', and this is our fault, not your connection' : ''}. ` +
                  'We are still checking in the background.'}
          </p>
          {/* Not after a 429: asking again at once is what it was told not to do. */}
          {trouble.status !== 429 && (
            <button
              type="button"
              className="jp-primary"
              style={actionButton}
              onClick={() => {
                setTrouble(null);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          )}
        </div>
      ) : !job ? (
        <p style={{ color: 'var(--text-muted)' }}>Loading…</p>
      ) : job.status === 'failed' ? (
        <div
          className="jp-failed"
          data-testid="job-failed"
          style={{
            width: '100%',
            maxWidth: 560,
            padding: '20px 24px',
            borderRadius: 'var(--radius-lg)',
            background: 'var(--status-failed-bg)',
          }}
        >
          {/* #896: the alert is the heading and reason only, so the retry facts arriving
              below (and a cooldown re-check) do not make a screen reader re-read it. */}
          <div role="alert" data-testid="job-failed-alert">
            <h1 style={{ margin: '0 0 8px', fontSize: 'var(--text-xl)' }}>{failedHeading(job)}</h1>
            <p style={{ margin: 0 }}>
              {failedJobMessage(job)}
              {linksOffStep(failedJobMessage(job), retryInfo?.options)}
            </p>
          </div>
          <RetryOfLine retryOf={retryInfo?.retry_of ?? null} />
          {isUploadJob(job) ? (
            <Link href="/" className="jp-primary" data-testid="job-upload-again" style={{ marginTop: 16 }}>
              {UPLOAD_AGAIN_LABEL}
            </Link>
          ) : retryPending ? (
            // #778: no action until the retry facts for the failed job answer.
            <p role="status" data-testid="job-retry-pending" style={SR_ONLY}>
              {RETRY_PENDING_HINT}
            </p>
          ) : (
            <RetryActions info={retryInfo} note={retryNote} freeUploadAdded={failedJobMessage(job).includes(UPLOAD_ADDED_SENTENCE)} busy={retryBusy} onRetry={startRetry} />
          )}
        </div>
      ) : trouble?.kind === 'stalled' ? (
        <div
          className="jp-failed"
          role="alert"
          data-testid="job-stalled"
          style={{ width: '100%', maxWidth: 560, padding: '20px 24px', borderRadius: 'var(--radius-lg)', background: 'var(--status-failed-bg)' }}
        >
          <h1 style={{ margin: '0 0 8px', fontSize: 'var(--text-xl)' }}>{stalledHeading(job)}</h1>
          <p style={{ margin: 0 }}>
            {trouble.stall === 'queued'
              ? `Your song has been waiting in line for more than ${minutes(QUEUED_STALL_MS)} minutes and nothing has picked it up.`
              : `Your song stopped making progress more than ${minutes(ACTIVE_STALL_MS)} minutes ago.`}{' '}
            It may still finish, so you can check again, or start over with the song.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginTop: 16 }}>
            <button
              type="button"
              className="jp-primary"
              style={{ ...actionButton, marginTop: 0 }}
              onClick={() => {
                setTrouble(null);
                setAttempt((n) => n + 1);
              }}
            >
              Check again
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* QA A-04: never the raw URL, and a long unbroken title wraps
              instead of running off both edges (lib/job-label.ts). */}
          <ProcessingHeading job={job} />
          <RetryOfLine retryOf={retryInfo?.retry_of ?? null} />
          <TrimNote job={job} />
          {jobAutoRetryNote(job as AutoRetryJob) ? (
            // Nothing is running until the retry, so no bar: it would sit at 0%.
            <AutoRetryNote job={job} />
          ) : (
            <JobProgress job={job} />
          )}
          {signedIn ? <WaitNote job={job} /> : null}
        </>
      )}
      {/* Always here, so an open demo survives whatever the job does meanwhile. */}
      {signedIn && !demo ? (
        <WaitDemo offer={making} state={waitState} songName={job ? shownSongName(job) : null} onOpenChange={onDemoOpenChange} />
      ) : null}
      {/* Last: leaving is not the first thing to offer. The failed box has its own next step; under it,
          a quiet way back to the library (someone who pasted a link may have no file to upload),
          unless that step already is the library. */}
      {job?.status === 'failed' ? (
        signedIn && !offersSongs(retryInfo, isUploadJob(job)) ? (
          <div style={{ width: '100%', maxWidth: 560 }}>
            <Link href="/history" className="jp-back" data-testid="job-failed-songs" style={quietLink}>
              {BACK_TO_SONGS_LABEL}
            </Link>
          </div>
        ) : null
      ) : (
        back
      )}
    </main>
  );
}

/**
 * One line telling the visitor their song was trimmed, e.g. "Using the first 5:00 of a 6:12
 * song." Renders nothing for a song that was not (lib/input-trim.ts; the worker records the
 * trim on the downloading/completed job event and GET /api/jobs/:id exposes it).
 */
function TrimNote({ job }: { job: Job }) {
  const note = jobTrimNote(job);
  if (!note) return null;
  return (
    <p data-testid="trim-note" style={{ margin: 0, color: 'var(--text-muted)', fontSize: NOTE_SIZE }}>
      {note}
    </p>
  );
}

type AutoRetryJob = Job & { auto_retry_in_sec?: number | null };

/** How long it takes and that the page can be closed (30B item 4). Not a live region. */
function WaitNote({ job }: { job: Job }) {
  const retrying = jobAutoRetryNote(job as AutoRetryJob) !== null;
  return (
    // Lined up with the bar, or centred under the retry line when there is no bar.
    <p data-testid="wait-note" style={{ width: retrying ? 'auto' : '100%', maxWidth: 560, margin: 0, color: 'var(--text-muted)', fontSize: NOTE_SIZE }}>
      {retrying ? WAIT_CLOSE_MSG : WAIT_MSG}
    </p>
  );
}

/**
 * "YouTube is busy, retrying in 15 minutes." while a blocked link song waits for its one
 * automatic retry (#1027). Without it the page showed 0% with no reason. The minutes come from
 * the server (auto_retry_in_sec) on every poll, so the line counts down; it goes away when the
 * worker picks the song up again.
 */
function AutoRetryNote({ job }: { job: Job }) {
  const note = jobAutoRetryNote(job as AutoRetryJob);
  if (!note) return null;
  return (
    <p data-testid="auto-retry-note" style={{ margin: 0, color: 'var(--text-muted)', fontSize: NOTE_SIZE }}>
      {note}
    </p>
  );
}

/** "Retry of your earlier try" on a retry's page, while the job it retries still exists. */
function RetryOfLine({ retryOf }: { retryOf: string | null }) {
  if (!retryOf) return null;
  return (
    <p data-testid="job-retry-of" style={{ margin: '8px 0 0', color: 'var(--text-muted)', fontSize: NOTE_SIZE }}>
      {RETRY_OF_LABEL}{' '}
      {/* ≥ 24 px tall tap target (brand: nothing under 24 px), though the text is 13 px. */}
      <Link
        href={`/jobs/${retryOf}`}
        data-testid="job-retry-of-link"
        style={{ color: 'inherit', display: 'inline-block', minHeight: 24, lineHeight: '24px', padding: '0 4px', margin: '0 -4px' }}
      >
        {RETRY_OF_LINK_TEXT}
      </Link>
    </p>
  );
}

/**
 * The failed LINK job's actions (B3). "Try this song again" (data-testid="job-retry", distinct
 * from the poll panel's "Try again") only when GET /api/jobs/:id/retry says eligible, with what
 * it costs; otherwise the reason, never a dead button. "Start a new song" is always there; it is
 * the primary fill only when there is no retry button (one primary fill per view).
 */
export function RetryActions({
  info,
  note,
  busy,
  freeUploadAdded,
  onRetry,
}: {
  info: RetryInfo | null;
  note: string | null;
  busy: boolean;
  /** The box's message already says that a free upload was added. */
  freeUploadAdded: boolean;
  onRetry: () => void;
}) {
  const eligible = info?.action === 'eligible';
  return (
    <>
      {eligible ? (
        <>
          <button
            type="button"
            className="jp-primary"
            data-testid="job-retry"
            style={actionButton}
            disabled={busy}
            onClick={onRetry}
          >
            {RETRY_BUTTON_LABEL}
          </button>
          <p data-testid="job-retry-cost" style={{ margin: '8px 0 0', fontSize: NOTE_SIZE }}>
            {info?.charge === 'charged' ? RETRY_COST_CHARGED : RETRY_COST_FREE}
          </p>
        </>
      ) : null}
      {info?.action === 'cap_reached' ? (
        <p data-testid="job-retry-limit" style={{ margin: '12px 0 0' }}>{RETRY_LIMIT_MSG}</p>
      ) : null}
      {info?.action === 'cooldown' ? (
        <p data-testid="job-retry-cooldown" style={{ margin: '12px 0 0' }}>{RETRY_COOLDOWN_MSG}</p>
      ) : null}
      {info?.action === 'trial_used' ? (
        <p data-testid="job-retry-trial-used" style={{ margin: '12px 0 0' }}>{info.message ?? RETRY_TRIAL_USED_FALLBACK_MSG}</p>
      ) : null}
      {info?.action === 'already_retried' ? (
        <p data-testid="job-retry-already" style={{ margin: '12px 0 0' }}>
          {RETRY_ALREADY_MSG}{' '}
          {info.retried_by ? <Link href={`/jobs/${info.retried_by}`}>{RETRY_GO_TO_LABEL}</Link> : null}
        </p>
      ) : null}
      {note && info?.action !== 'cap_reached' ? (
        <p role="status" data-testid="job-retry-note" style={{ margin: '8px 0 0' }}>{note}</p>
      ) : null}
      {info?.options ? (
        <OtherWays options={info.options} eligible={eligible} freeUploadAdded={freeUploadAdded} />
      ) : (
        <Link
          href="/"
          className={eligible ? 'jp-back' : 'jp-primary'}
          style={eligible ? secondaryAction : { marginTop: 16 }}
        >
          Start a new song
        </Link>
      )}
    </>
  );
}

const secondaryAction: React.CSSProperties = { marginTop: 16, display: 'inline-block', minHeight: 44, lineHeight: '44px' };

/**
 * What this account can do about a failed link besides retrying it: upload the file, try another
 * link, or, with neither, go to its songs. Says what an upload costs, and when songs come back.
 * Only actions that work are links; one of them is the primary fill when there is no retry.
 */
/** The failed box's own step is already "Go to your songs", so no second way to the library under it. */
export function offersSongs(info: RetryInfo | null, upload: boolean): boolean {
  if (upload || !info?.options) return false;
  return otherWaysActions(info.options, info.action === 'eligible').some((a) => a.href === '/history');
}

export function OtherWays({ options: o, eligible, freeUploadAdded }: { options: FailedSongOptions; eligible: boolean; freeUploadAdded: boolean }) {
  const actions = otherWaysActions(o, eligible);

  const notes: string[] = [];
  // Links off and no upload left on Free: say why there is nothing to start.
  const usedUp = o.links === 'used_up' || (!o.paid && o.links === 'off' && o.upload === 'none');
  if (usedUp) notes.push(songsUsedUpMessage(o.resets_at));
  // The month and credits are gone, yet a link still works: only a live trial does that.
  else if (o.upload_helps && !o.paid && o.upload === 'none') notes.push(trialLinksOnlyMessage(o.resets_at));
  const cost = uploadCostNote(o, freeUploadAdded);
  if (cost) notes.push(cost);
  const buy = o.can_buy && !o.paid && usedUp ? SEE_PRO_LABEL : null;

  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 20, rowGap: 4, alignItems: 'center', marginTop: eligible ? 8 : 16 }}>
        {actions.map((a, i) => {
          const primary = !eligible && i === 0;
          return (
            <Link
              key={a.testid}
              href={a.href}
              data-testid={a.testid}
              className={primary ? 'jp-primary' : 'jp-back'}
              style={primary ? undefined : { ...secondaryAction, margin: 0, padding: 0 }}
            >
              {a.label}
            </Link>
          );
        })}
      </div>
      {notes.length ? (
        <p data-testid="job-options-note" style={{ margin: '12px 0 0', fontSize: NOTE_SIZE }}>
          {notes.join(' ')}
          {buy ? (
            <>
              {' '}
              <Link href="/pricing" data-testid="job-see-plans" style={{ color: 'inherit', display: 'inline-block', minHeight: 24, lineHeight: '24px' }}>
                {buy}
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </>
  );
}
