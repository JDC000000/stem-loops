/**
 * "Next song starts by itself" in a set (JON THU-3): what one song's page hands to the next.
 *
 * The next song is another page (/jobs/<id>?set=<set>), reached by an in-app navigation, so this
 * module's state outlives the old page. It carries two things:
 *
 *  1. THE REQUEST. The next player starts by itself only for the job that was asked for, once,
 *     and only within REQUEST_MS: a reload, a Back or another song shows the start card. (Leave
 *     while it is opening, tap that same song within the minute, and it starts: it was asked for.)
 *  2. THE SOUND. Nobody taps between two songs, and a browser may refuse sound without a tap
 *     (iPhone always does). What a tap has already started may go on: the engine's AudioContext,
 *     the phone's <audio> route and the count-in's click context are kept and used again.
 *
 * If a page reload happens instead, or the browser still refuses, nothing is lost: the next song
 * shows its start card, or "Tap to resume sound".
 */
import type { BackgroundOutput } from './background-audio.ts';
import type { ClickSink } from './count-in.ts';

/** How long the row counts before the next song opens. */
export const NEXT_COUNT_SEC = 5;
/** A request older than this is dropped, and what it kept is closed. */
export const REQUEST_MS = 60_000;

export interface KeptAudio {
  readonly ctx: AudioContext;
  /** The phone route; null on a computer. */
  readonly output: BackgroundOutput | null;
}

interface Request {
  readonly jobId: string;
  /** The next player has not picked the request up yet. */
  waiting: boolean;
  audio: KeptAudio | null;
  clicks: ClickSink | null;
  readonly expiry: ReturnType<typeof setTimeout>;
}

let request: Request | null = null;

function closeAudio(a: KeptAudio | null): void {
  if (!a) return;
  a.output?.dispose();
  try {
    void Promise.resolve(a.ctx.close()).catch(() => {});
  } catch {
    /* already closed */
  }
}

/** Forget the request and close whatever was kept for it. */
export function dropNext(): void {
  const r = request;
  request = null;
  if (!r) return;
  clearTimeout(r.expiry);
  closeAudio(r.audio);
  r.clicks?.close?.();
}

/** The song of this job is to start by itself when its player opens. */
export function requestNext(jobId: string): void {
  dropNext();
  const expiry = setTimeout(dropNext, REQUEST_MS);
  (expiry as { unref?: () => void }).unref?.();
  request = { jobId, waiting: true, audio: null, clicks: null, expiry };
}

/** Is the player of `jobId` closing because another song was asked for? Then it keeps its sound. */
export const leavingForNext = (jobId: string): boolean => request !== null && request.waiting && request.jobId !== jobId;

export function keepAudio(audio: KeptAudio): void {
  if (!request) return closeAudio(audio);
  closeAudio(request.audio);
  request.audio = audio;
}

export function keepClicks(sink: ClickSink): void {
  if (!request) {
    sink.close?.();
    return;
  }
  request.clicks?.close?.();
  request.clicks = sink;
}

/** What was kept for this job, once. A player for any other job drops the request. */
export function takeAudio(jobId: string): KeptAudio | null {
  if (!request) return null;
  if (request.jobId !== jobId) {
    dropNext();
    return null;
  }
  const a = request.audio;
  request.audio = null;
  if (a && (a.ctx.state as string) === 'closed') {
    a.output?.dispose();
    return null;
  }
  return a;
}

export function takeClicks(jobId: string): ClickSink | null {
  if (request?.jobId !== jobId) return null;
  const c = request.clicks;
  request.clicks = null;
  return c;
}

/** Is this job about to start by itself? Asking does not use the request up. */
export const willStart = (jobId: string): boolean => request?.jobId === jobId && request.waiting;

/** True once for the job that was asked for. */
export function takeStart(jobId: string): boolean {
  if (request?.jobId !== jobId || !request.waiting) return false;
  request.waiting = false;
  return true;
}

// ── how the next page is opened ──────────────────────────────────────────────

type Go = (href: string) => void;
const load: Go = (href) => globalThis.location.assign(href);
let go: Go = load;

/** The app's own navigation (components/play/InAppNext.tsx). Without it the page loads anew. */
export function setInAppGo(fn: Go | null): () => void {
  const mine = fn ?? load;
  go = mine;
  // Two pages mount it: a page that closes late must not take away the next page's.
  return () => {
    if (go === mine) go = load;
  };
}

export function openNext(jobId: string, href: string): void {
  requestNext(jobId);
  go(href);
}
