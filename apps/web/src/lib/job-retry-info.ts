/**
 * The job page's read of `GET /api/jobs/:id/retry` (what the failed box may offer),
 * pulled out of `JobView` so node:test can run it without a DOM.
 *
 * WHAT WAS WRONG (#778). The effect asked once and swallowed every failure, and its
 * deps never change once a job is terminal, so one network error, 5xx, 429 or
 * non-JSON body meant the page never asked again: a signed-in user's failed link
 * song showed only "Start a new song" until a full reload.
 *
 * `readRetryInfo` classifies one response; `loadRetryInfo` asks again after an
 * `error`, a few times, with a growing wait. A 404 is final (not the owner, or the
 * job is gone): asking again cannot change it.
 */

/** The shape the route returns. `action` is the only field the loader checks. */
export type RetryInfoBody = { action: string; [k: string]: unknown };

export type RetryRead =
  | { kind: 'info'; info: RetryInfoBody }
  | { kind: 'gone' }
  | { kind: 'error' };

/** Requests in total, the first included. */
export const RETRY_INFO_MAX_TRIES = 4;
/** Wait before try 2, 3, 4: 1 s, 2 s, 4 s. */
export const RETRY_INFO_WAITS_MS: readonly number[] = [1000, 2000, 4000];

/**
 * #912: the time limit for ONE try that keeps the loader's worst case (every try runs out its
 * limit, plus every wait) under `capMs`, the job page's pending cap, with one try's length to
 * spare: floor((capMs - sum of waits) / (tries + 1)). With the page's 15 s cap: 1600 ms.
 */
export function retryInfoTryTimeoutMs(capMs: number): number {
  const waits = RETRY_INFO_WAITS_MS.reduce((a, b) => a + b, 0);
  return Math.floor((capMs - waits) / (RETRY_INFO_MAX_TRIES + 1));
}

/** #912: the longest `loadRetryInfo` can take with this per-try limit (timers only). */
export function retryInfoWorstCaseMs(tryTimeoutMs: number): number {
  return RETRY_INFO_MAX_TRIES * tryTimeoutMs + RETRY_INFO_WAITS_MS.reduce((a, b) => a + b, 0);
}

export async function readRetryInfo(res: Response): Promise<RetryRead> {
  if (res.status === 404) return { kind: 'gone' };
  if (!res.ok) return { kind: 'error' };
  try {
    const b: unknown = await res.json();
    if (b && typeof b === 'object' && typeof (b as { action?: unknown }).action === 'string') {
      return { kind: 'info', info: b as RetryInfoBody };
    }
  } catch {
    // unparseable body
  }
  return { kind: 'error' };
}

/** setTimeout-based wait that ends early (and clears its timer) when `signal` aborts. */
export function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type LoadRetryInfoOpts = {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** #912: each try's limit (see `retryInfoTryTimeoutMs`). Unset: a try may take as long as its request. */
  tryTimeoutMs?: number;
};

type DoFetch = (u: string, i?: RequestInit) => Promise<Response>;

async function askOnce(url: string, doFetch: DoFetch, signal?: AbortSignal): Promise<RetryRead> {
  try {
    return await readRetryInfo(await doFetch(url, { cache: 'no-store', signal }));
  } catch {
    return { kind: 'error' };
  }
}

/**
 * #912: one try, given at most `ms`. Its request gets its own signal, aborted when `ms` runs out
 * or when `signal` aborts; at `ms` the try is an `error` even if the request ignores the abort.
 */
async function askWithin(url: string, doFetch: DoFetch, ms: number, signal?: AbortSignal): Promise<RetryRead> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<RetryRead>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve({ kind: 'error' });
    }, ms);
  });
  try {
    return await Promise.race([askOnce(url, doFetch, ctl.signal), timedOut]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Resolves the info, or null when the route says 404, tries run out, or `signal`
 * aborts (no request is made after an abort). With `tryTimeoutMs`, it settles within
 * `retryInfoWorstCaseMs(tryTimeoutMs)` even when every request hangs (#912).
 */
export async function loadRetryInfo(id: string, opts: LoadRetryInfoOpts = {}): Promise<RetryInfoBody | null> {
  const { signal, tryTimeoutMs } = opts;
  const doFetch: DoFetch = opts.fetchImpl ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const wait = opts.wait ?? defaultWait;
  const url = `/api/jobs/${id}/retry`;
  for (let i = 0; i < RETRY_INFO_MAX_TRIES; i++) {
    if (signal?.aborted) return null;
    const r =
      tryTimeoutMs === undefined ? await askOnce(url, doFetch, signal) : await askWithin(url, doFetch, tryTimeoutMs, signal);
    if (signal?.aborted) return null;
    if (r.kind === 'info') return r.info;
    if (r.kind === 'gone') return null;
    if (i < RETRY_INFO_MAX_TRIES - 1) await wait(RETRY_INFO_WAITS_MS[i], signal);
  }
  return null;
}
