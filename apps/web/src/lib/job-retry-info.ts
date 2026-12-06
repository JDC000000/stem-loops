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
};

/**
 * Resolves the info, or null when the route says 404, tries run out, or `signal`
 * aborts (no request is made after an abort).
 */
export async function loadRetryInfo(id: string, opts: LoadRetryInfoOpts = {}): Promise<RetryInfoBody | null> {
  const { signal } = opts;
  const doFetch = opts.fetchImpl ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const wait = opts.wait ?? defaultWait;
  for (let i = 0; i < RETRY_INFO_MAX_TRIES; i++) {
    if (signal?.aborted) return null;
    let r: RetryRead;
    try {
      r = await readRetryInfo(await doFetch(`/api/jobs/${id}/retry`, { cache: 'no-store', signal }));
    } catch {
      r = { kind: 'error' };
    }
    if (signal?.aborted) return null;
    if (r.kind === 'info') return r.info;
    if (r.kind === 'gone') return null;
    if (i < RETRY_INFO_MAX_TRIES - 1) await wait(RETRY_INFO_WAITS_MS[i], signal);
  }
  return null;
}
