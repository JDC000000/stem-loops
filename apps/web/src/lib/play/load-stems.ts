/**
 * Stem loader: fetch a job's playback stems and return `LoadedStems`.
 *
 * Contract: `./types.ts` (`LoadedStems`, `StemSource`, `PLAYABLE_STEMS`).
 * Server shape: `GET /api/jobs/:id/stems` (PR #176) ->
 *   { stems: [{ stem, signed_url }], expected, complete, state, expires_in_sec }
 *
 * URL-EXPIRY STRATEGY (the decision, and why)
 * -------------------------------------------
 * Signed URLs live min(900 s, time-to-job-expiry). A play-along session can
 * outlive that, but bytes are only fetched ONCE, at load time, so expiry bites
 * in exactly two places: a slow/retried download, and a re-load of the same
 * page later. Strategy:
 *
 *  1. REACTIVE, not timer-driven. We do not schedule refreshes off
 *     `expires_in_sec` (it is advisory, and a client timer cannot know the
 *     server clock). A download answering 403 (what R2 returns for an expired
 *     signature) is the trigger. A pre-emptive timer would save little: at
 *     most STEM_FETCH_CONCURRENCY downloads start together (#551), R2 checks the
 *     signature at request start, and the whole load normally finishes in
 *     seconds against a 900 s TTL.
 *     ONE clock-based exception, and only on the RETRY path (#551, note 6): a
 *     transient failure retried after the URLs are probably past their TTL
 *     refreshes the manifest first. On iOS an R2 403 without CORS headers
 *     surfaces as a bare network TypeError, so a 403 cannot be relied on to
 *     announce an expiry there.
 *  2. On 403, re-fetch the MANIFEST (never reuse a dead URL) and retry that stem
 *     with its fresh URL. Single-flight: if all six stems 403 together, ONE
 *     manifest request serves them all. TWO guards do that and both are
 *     load-bearing: `inflight` joins the stems that 403 *during* a refresh, and
 *     the `generation` counter stops a stem that 403s *after* a refresh has
 *     already completed from kicking off a redundant second one.
 *  3. BOUNDED PER CALL. At most MAX_MANIFEST_REFRESHES (2) refreshes per
 *     `loadStems` call, so the worst case is 1 + 2 = 3 manifest requests per
 *     call. A stem still 403 after the budget goes to `missing`; we never loop.
 *     In practice the budget is only ever spent on refreshes that SUCCEED and
 *     still hand back a URL that 403s, because the first refresh failure stops
 *     the retrying outright (note 5).
 *
 *     That bound is PER CALL and nothing more — there is deliberately no
 *     cross-call memory, so it is NOT a storm bound. 30 sequential all-403 loads
 *     make 90 manifest requests and would blow the route's 60/min/IP limit.
 *     Back-off is therefore a CALLER OBLIGATION: on a thrown `RATE_LIMITED`
 *     honour `retryAfterSec`, and on a partial result honour
 *     `refreshFailure.retryAfterSec`, before calling `loadStems` again.
 *  4. `expires_in_sec` <= 0 / non-finite is NOT trusted or acted on up front: we
 *     still try the URLs, and the bounded 403 path handles reality. A hostile or
 *     buggy value therefore cannot cause a refresh loop.
 *  5. A FAILED REFRESH DOES NOT THROW AWAY STEMS THAT ALREADY DOWNLOADED, and
 *     is never swallowed. The job expiring mid-load is exactly when a partial
 *     result is most valuable. So, for ANY refresh failure — 429, 404, 5xx,
 *     network, invalid JSON alike: record it in `refreshFail`, leave siblings
 *     holding valid URLs alone, send the stems that needed the refresh to
 *     `missing`, and return the partial result with `refreshFailure` set so the
 *     UI can name the cause instead of silently degrading. Story 5 — the player
 *     works with a stem missing and SAYS which, rather than failing whole.
 *     (Story 5 in the contract: `types.ts:64` `StemAvailability`, `:121`
 *     `EngineSnapshot.degraded`, `:170-179` `LoadedStems`.)
 *
 *     Recording EVERY failure, not just 429/404, is what makes the field
 *     trustworthy: a swallowed refresh 5xx left `refreshFailure` null and the UI
 *     saying "the encoder never made vocals" when the truth was "the URL expired
 *     and the refresh route was down". It also ends the retry loop at the first
 *     failure, so a known-dead URL is not re-fetched for the rest of the budget.
 *
 *     The cost, accepted: a TRANSIENT refresh 5xx is no longer retried, even
 *     though the second refresh might have worked. Re-fetching a URL that is
 *     already known dead, twice, against a route that is already failing, is
 *     the worse trade.
 *
 *  6. TRANSIENT FAILURES ARE RETRIED, WITH BACKOFF, AT LIMITED CONCURRENCY
 *     (#551; Sentry G and F: iOS Safari and Chrome iOS, 4-6 of 6 stems failing
 *     at the network layer or mid-body). A `fetch` rejection (TypeError), a body
 *     read that throws, and a 500/502/503/504 are retried up to
 *     MAX_STEM_ATTEMPTS fetches per stem (one budget shared with the 403 path,
 *     so no mix of 403s and transient failures exceeds it), sleeping
 *     RETRY_BASE_MS * 2^(n-1) * U[0.5, 1) between them (exponential, jittered,
 *     and cut short by an abort). No other 4xx is retried: 404 and an empty or
 *     over-cap body are facts, 429 is the store asking us to stop. 403 keeps
 *     its own bounded path (notes 2-3). Before a transient retry, if the
 *     manifest is older than `expires_in_sec - PRESIGN_SAFETY_SEC` by the
 *     client clock, the URL list is refreshed through the same single-flight,
 *     budgeted `refresh` as the 403 path, so it can never loop. A failed
 *     refresh there is recorded (note 5) and the retry still goes ahead on the
 *     old URL, because the clock is a guess and the URL may be fine.
 *     A failure is counted in `stemFailures` ONCE per stem, as its FINAL
 *     outcome; `retries` counts the extra attempts. Nothing here reports to
 *     Sentry: the caller reports one zero-source outcome per page load
 *     (report-failure.ts), after every retry has run.
 *     At most STEM_FETCH_CONCURRENCY (3) stem GETs are in flight. Six parallel
 *     ~2.5 MB GETs is the pattern that failed on iOS; three keeps two waves
 *     (~2x one stem's time on a fast link, about the same on a link that the
 *     six were already saturating) and halves the bodies being buffered at
 *     once. It is a judgement, not a device measurement: no iOS was available.
 *
 * Failure model: a stem that is absent, 404s, 429s, errors, exceeds
 * MAX_STEM_BYTES or returns an empty body is `missing`, never an exception. Only
 * manifest-level problems, abort, and a nameable failure with zero stems loaded
 * throw. See THE ZERO-SOURCE RULE at the bottom of `loadStems` for exactly when
 * a zero-source load is a thrown error and when it is a returned result.
 *
 * KNOWN RESIDUES (accepted, not oversights)
 * -----------------------------------------
 *  - Retries do not wait for `navigator.onLine` or for the page to become
 *    visible again; a phone that stays offline through ~1.5 s of backoff still
 *    ends at `missing` and the player's "Try again" button.
 *  - No per-request timeout. A stem download that hangs forever hangs the load.
 *    `AbortSignal` is the lever and composing a deadline into it is a caller
 *    obligation (`AbortSignal.any([signal, AbortSignal.timeout(ms)])`).
 *  - The unknown-stem guard in `parseManifest` is defence in depth: because
 *    `PLAYABLE_STEMS` drives the download loop, deleting it is an equivalent
 *    mutant. It stays so that a future caller iterating the manifest itself
 *    cannot be handed `kazoo` or `__proto__`.
 *  - MAX_IDLE_READS and the two yields in the reader are DEFENSIVE. The
 *    empty-chunk stall they close reproduces against an in-process stream but
 *    NOT over real HTTP — undici coalesces, and HTTP/1.1 chunked encoding cannot
 *    express a zero-length chunk without ending the body. They are kept because
 *    the loader accepts an injected `fetch`, so an in-process source is a
 *    supported input, and because without the yields the documented
 *    `AbortSignal.timeout` mitigation provably could not fire (there is a test
 *    for exactly that).
 *  - Equivalent mutants, measured and listed so nobody re-derives them. Each is
 *    unobservable, and that is a property of the code, not a gap in the tests:
 *      * (No longer equivalent, #551.) `if (refreshFail.current) return` inside
 *        `refresh` used to be shadowed by `generation > seen`, because all six
 *        downloads sampled `seen` in the same tick. Under the concurrency limit
 *        a later stem samples `seen` AFTER a failed refresh, so this guard is
 *        what stops it re-hammering a route that has already refused us. It
 *        has a test now.
 *      * `refreshFail.current ??= e` vs `=` inside `note`: unreachable, because
 *        the first recorded failure stops every later refresh and every later
 *        403 retry, so a second record cannot happen.
 *      * recording an ABORTED refresh into `refreshFail` instead of skipping
 *        it: the final `throwIfAborted()` runs before the zero-source rule, so
 *        the recorded value could never be read. Skipped anyway, because
 *        `refreshFailure` describes a DEGRADED load and an aborted one is not.
 *      * dropping the `current.has(name)` filter that builds the worker `queue`:
 *        `download` re-reads `current.get(stem)` and returns null for a miss,
 *        so the filter only avoids entering the loop.
 *    Two more were removed rather than documented, because they were dead
 *    machinery rather than defence: the `fatal`/`fail()` pair and its
 *    `if (fatal) throw fatal` sites. With note 5 in place `fail()` was reachable
 *    only from the ABORTED refresh branch, which `throwIfAborted()` already
 *    covers, so the whole mechanism went. `ctl` itself stays — it is the shared
 *    signal that carries the caller's abort into every in-flight request.
 */
import { PLAYABLE_STEMS } from './types.ts';
import type { LoadedStems, StemName, StemSource } from './types.ts';
import { STEM_SIGNED_URL_TTL_SEC } from '../stem-keys.ts';
import { CACHE_OP_TIMEOUT_MS, CACHE_TAIL_TIMEOUT_MS, openStemCache, purgeStemCacheJob, withTimeout } from './stem-cache.ts';
import type { StemCacheConfig, StemCacheHandle } from './stem-cache.ts';
import { stemManifestUrl, type EarlyManifest } from './early-manifest.ts';

export const MAX_MANIFEST_REFRESHES = 2;

/** Stem GETs in flight at once (strategy note 6). */
export const STEM_FETCH_CONCURRENCY = 3;
/**
 * GETs per stem, for ANY mix of 403s and transient failures: the first try plus
 * two more (note 6). Equal to 1 + MAX_MANIFEST_REFRESHES, so an all-403 stem
 * still gets exactly one GET per manifest generation.
 */
export const MAX_STEM_ATTEMPTS = 3;
/** Backoff base. Retry n sleeps RETRY_BASE_MS * 2^(n-1) * U[0.5, 1): ~250-500 ms, then ~500-1000 ms. */
export const RETRY_BASE_MS = 500;
/** A manifest this close to its `expires_in_sec` (by the client clock) is treated as expired before a retry. */
export const PRESIGN_SAFETY_SEC = 60;
/** Stem statuses that are worth a retry. Every other non-OK status is final (403 has its own path). */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);

/**
 * Hard per-stem byte cap, enforced on `Content-Length` AND on bytes actually
 * read.
 *
 * Why 16 MiB: a real stem is a 48 kHz mono Opus of a <=300 s track (types.ts
 * MAX_TRACK_SEC), which measures ~2-2.5 MB. 16 MiB is ~6x the largest real stem,
 * so nothing legitimate trips it. Without a cap a single bad encode, a wrong
 * object key, or a slow body we keep accumulating hands us an unbounded
 * ArrayBuffer and OOMs the tab before `decodeAudioData` is even reached.
 *
 * What the cap bounds, stated precisely, because the loose version of this
 * sentence was wrong. Six stems at the cap RETAIN 96 MiB of compressed bytes.
 * The transient PEAK is higher, and the peak is what matters against the
 * ~576 MB RSS the types.ts note records as SHIPPING against a 600 MB bar — only
 * ~4% of headroom, with `decodeAudioData` PCM landing on top of it.
 *
 * MEASURED here, six stems at exactly the cap, 64 KiB chunks over loopback HTTP,
 * node 22.23.4, whole-process peak RSS sampled every 2 ms against a 35.8 MiB
 * empty-process baseline, 4 runs each:
 *   Content-Length present (pre-sized)   96.0 MiB retained / 229.6-230.2 MiB peak
 *   Content-Length absent (accumulate)   96.0 MiB retained / 269.6-289.9 MiB peak
 * The second is worse because the reader holds every chunk AND the assembled
 * copy at the same time. That is why the Content-Length path reads straight into
 * one pre-sized buffer — 40-60 MiB off the peak in the normal case, since R2
 * always sends Content-Length on a GET. Peak is ~2.4x retained either way, so
 * size the cap against the peak, not the 96 MiB.
 *
 * Content-Length alone is not enough to bound anything: it is absent on a
 * chunked response and a server is free to lie about it, so the streaming read
 * counts too and bails the moment the running total crosses the cap, keeping
 * nothing. The pre-sized buffer is an allocation hint, never the bound.
 */
export const MAX_STEM_BYTES = 16 * 1024 * 1024;

/**
 * Consecutive zero-length reads tolerated before a stem body is abandoned.
 * Guards the one shape the byte cap cannot see: an endless stream of empty
 * chunks, which never grows the running total. 1024 is far more than any real
 * transfer produces (a conformant sender emits none) and small enough to end
 * the spin promptly — the reader yields on each such read, so reaching the bound
 * costs on the order of a second of wall time, during which a caller's
 * AbortSignal can and does fire.
 */
export const MAX_IDLE_READS = 1024;

export type StemLoadErrorCode =
  | 'RATE_LIMITED' // manifest 429: "too many requests, try again shortly"
  | 'NOT_FOUND' // manifest 404: job missing, expired or not done
  | 'MANIFEST_FAILED' // manifest other non-2xx or network failure
  | 'MANIFEST_INVALID' // 2xx but not the documented shape
  | 'ABORTED'; // caller's AbortSignal fired

export class StemLoadError extends Error {
  readonly code: StemLoadErrorCode;
  readonly status?: number;
  /** Seconds, from a parseable Retry-After header on a 429. */
  readonly retryAfterSec?: number;
  constructor(code: StemLoadErrorCode, message: string, extra: { status?: number; retryAfterSec?: number } = {}) {
    super(message);
    this.name = 'StemLoadError';
    this.code = code;
    this.status = extra.status;
    this.retryAfterSec = extra.retryAfterSec;
  }
}

/**
 * A nameable failure that degraded a load which still produced something: a
 * manifest refresh that failed for any reason, or a stem object that answered
 * 429. Same fields as `StemLoadError`, as plain data, because it is a reportable
 * condition rather than a thrown one. Carries `retryAfterSec` because honouring
 * it is the caller's obligation (see strategy note 3).
 */
export interface StemRefreshFailure {
  readonly code: StemLoadErrorCode;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterSec?: number;
}

/**
 * `LoadedStems` plus WHY the result is degraded, when we know.
 *
 * Declared here instead of in `types.ts` so the contract file stays the shared
 * seam it was built to be. It is assignable to `LoadedStems` and `missing` still
 * feeds `EngineSnapshot.degraded` untouched, so it is a widening, not a break —
 * though note there are currently NO production callers of `loadStems` (the
 * engine takes `StemSource[]` directly, per the contract), so that is a design
 * property and not evidence gathered from real consumers.
 *
 * A UI that wants to distinguish "the encoder never made vocals" from "the
 * signed-URL route was down mid-load" reads `refreshFailure`; one that does not,
 * ignores it. `null` on every clean load, and on a load degraded for ordinary
 * reasons (a stem absent from the manifest, a 404, an empty body).
 */
export interface LoadStemsResult extends LoadedStems {
  readonly refreshFailure: StemRefreshFailure | null;
  /**
   * The route's own `state` (stems/route.ts, computed from what is in R2), or
   * `null` when the manifest carried none / one this build does not know. It used
   * to be DROPPED by `parseManifest`, so a job whose encoder failed (`encode_failed`)
   * and a job that predates play-along (`unavailable`) both arrived at the UI as
   * "no stems" and got the same, for the first of them false, sentence.
   */
  readonly manifestState: StemManifestState | null;
  /**
   * #494 item 1: the route's `free_repaste` (stems/route.ts): true only when a re-paste of this
   * job (same stems and loop length) would not be charged. Anything but an explicit `true` is
   * false, so the UI never promises a free retry it cannot honour.
   */
  readonly freeRepaste: boolean;
  /**
   * How the per-stem downloads failed, as counts. Never a URL: a stem URL carries
   * a presigned signature. `network` is the browser-level rejection (`fetch`
   * throwing a TypeError) and is what a missing R2 CORS rule, a CSP `connect-src`
   * block and being offline all look like from here; the three cannot be told
   * apart in JS, which is why it is reported rather than guessed at.
   */
  readonly stemFailures: StemFailureSummary;
  /**
   * #partial-load (2026-12-13): how each stem's FETCH ended, one value per PLAYABLE_STEMS
   * name, for the degraded-load report. Never a URL. See `StemFetchOutcome`.
   */
  readonly stemOutcome: Readonly<Record<StemName, StemFetchOutcome>>;
  /**
   * Second chance for a stem whose bytes the engine could not DECODE (engine.ts `load`,
   * `EngineLoadOptions.heal`). At most ONE call per stem does anything; a second call for
   * the same stem resolves null, so a caller cannot loop.
   *  - bytes from the on-device cache: the cache entry is deleted, then the stem is
   *    downloaded from the network once (the normal bounded download path, never the
   *    cache) and those bytes are returned (null when that download fails).
   *  - bytes from the network: nothing is re-downloaded (the bytes were a complete
   *    response); after a macrotask yield, so the failed attempt's references can be
   *    collected, the SAME bytes are handed back for one more decode.
   * Never rejects.
   */
  healStem(stem: StemName, bytes: ArrayBuffer): Promise<ArrayBuffer | null>;
  /**
   * What `healStem` did for a stem, for the report: `redecode` (network bytes handed back
   * for one more decode), the fetch outcome of the fresh download of a purged cached stem
   * (`network` when it arrived), or null when it was never called.
   */
  healOutcome(stem: StemName): StemFetchOutcome | 'redecode' | null;
  /**
   * `deferStore` only: store a stem the engine has just DECODED (so the cache only ever
   * holds bytes this device can play). A no-op (false) for a cache hit, a short body, an
   * aborted load (before or after it returned), a job a refresh said is gone, or without
   * `deferStore`. Bounded by CACHE_OP_TIMEOUT_MS; never rejects.
   */
  commitStem(stem: StemName, bytes: ArrayBuffer): Promise<boolean>;
  /**
   * `deferStore` only: the end-of-load cache step (record the open, sweep; or purge a job a
   * refresh said is gone), after every `commitStem`. Bounded by CACHE_TAIL_TIMEOUT_MS; never
   * rejects; a no-op without `deferStore` (the loader already ran it) and on a second call.
   */
  finish(): Promise<void>;
}

/**
 * How one stem's fetch ended: `cache` (served from the device), `network` (downloaded),
 * `absent` (the manifest did not list it), `http_<status>` (storage answered an error; 403
 * after the refresh budget included), `fetch_network` (no HTTP response: CORS / CSP /
 * offline), `body` (empty, over the cap or broken transfer), `rate_limited` (stem 429),
 * `refresh_failed` (its URL expired and the manifest refresh failed), `aborted`.
 */
export type StemFetchOutcome =
  | 'cache'
  | 'network'
  | 'absent'
  | `http_${number}`
  | 'fetch_network'
  | 'body'
  | 'rate_limited'
  | 'refresh_failed'
  | 'aborted';

export type StemManifestState = 'ready' | 'partial' | 'unavailable' | 'encode_failed';
const MANIFEST_STATES: ReadonlySet<string> = new Set(['ready', 'partial', 'unavailable', 'encode_failed']);

export interface StemFailureSummary {
  /** Stems the manifest offered a URL for. */
  readonly listed: number;
  /** `fetch` rejected: CORS / CSP / offline / DNS. No HTTP response existed. */
  readonly network: number;
  /** Stems whose download answered a non-OK status (403 after the refresh budget, 404, 5xx...). */
  readonly http: number;
  /** Distinct statuses seen, sorted. */
  readonly httpStatuses: readonly number[];
  /** Answered 200 but the body was empty, over the cap, or the transfer broke. */
  readonly body: number;
  /** Origins only (scheme + host) of the URLs that were offered: no path, no query, no signature. */
  readonly storageOrigins: readonly string[];
  /**
   * Extra stem fetches made after a transient failure (#551), across all stems,
   * whether or not they then succeeded. The counts above are FINAL outcomes, one
   * per failed stem, never one per attempt.
   */
  readonly retries: number;
}

export interface LoadStemsOptions {
  readonly signal?: AbortSignal;
  /** Injected for tests; defaults to global fetch. */
  readonly fetch?: typeof fetch;
  /** Prefix for the manifest route, e.g. an origin. Default: same-origin. */
  readonly baseUrl?: string;
  /** Injected for tests; defaults to RETRY_BASE_MS. */
  readonly retryBaseMs?: number;
  /** Injected for tests (jitter source); defaults to Math.random. */
  readonly random?: () => number;
  /** Injected for tests (presign age); defaults to Date.now. */
  readonly now?: () => number;
  /**
   * The on-device stem copy (Q2, lib/play/stem-cache.ts). Absent or null: no cache,
   * exactly the network-only loader. See ON-DEVICE CACHE in `loadStems`.
   */
  readonly cache?: StemCacheConfig | null;
  /**
   * Called with (stems whose bytes are in hand, stems the manifest listed): once
   * with 0 after the manifest, then each time a stem's bytes arrive (cache hit or
   * download). Never called for a stem that ends missing. A throw is ignored.
   */
  readonly onProgress?: (loaded: number, total: number) => void;
  /**
   * #partial-load: do not store downloaded stems during the load. The caller stores each
   * one with `commitStem` once it has DECODED, then calls `finish`. So no Response copy of
   * a stem's bytes is alive while the six stems download or while the engine decodes, and a
   * stem that does not decode on this device is never cached. Default false (store during
   * the load, as Q2 shipped). The Player passes true. (With `onStem`, a decoded stem is stored
   * while others still download: one compressed copy at a time per decode lane.)
   */
  readonly deferStore?: boolean;
  /**
   * Faster first sound: called with each stem as soon as its bytes are in hand, so the caller
   * can decode it while the others still download. The bytes are then the caller's alone: the
   * result's `sources` is empty, and `missing` still names only the stems that never arrived.
   * `tools` are the result's own `healStem` and `commitStem`, usable from the first call. A throw
   * is ignored.
   */
  readonly onStem?: (source: StemSource, tools: Pick<LoadStemsResult, 'healStem' | 'commitStem'>) => void;
  /**
   * An answer to the stem-list request that the page already asked for (early-manifest.ts). Used
   * for the FIRST read only; if that request failed at the network, the loader asks itself.
   */
  readonly firstManifest?: EarlyManifest | null;
}

/** Macrotask yield before a network stem's one re-decode (healStem): lets the failed attempt's garbage go. */
export const HEAL_YIELD_MS = 50;

/** Manifest statuses that mean "this caller may not have this job any more": purge its cached stems. */
const GONE_STATUSES: ReadonlySet<number> = new Set([403, 404, 410]);

const STEM_SET: ReadonlySet<string> = new Set(PLAYABLE_STEMS);

/**
 * Manifest -> stem/url map plus the route's `state`. Unknown names, duplicates
 * (first wins) and bad URLs are dropped; an unknown or absent `state` is `null`,
 * never a guess.
 */
type ParsedManifest = {
  urls: Map<StemName, string>;
  state: StemManifestState | null;
  freeRepaste: boolean;
  /** `expires_in_sec` when it is a finite positive number, else null (never trusted up front: note 4). */
  expiresInSec: number | null;
};

function parseManifest(body: unknown): ParsedManifest {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as { stems?: unknown }).stems)) {
    throw new StemLoadError('MANIFEST_INVALID', 'Stems manifest has an unexpected shape');
  }
  const urls = new Map<StemName, string>();
  for (const e of (body as { stems: unknown[] }).stems) {
    if (typeof e !== 'object' || e === null) continue;
    const { stem, signed_url } = e as { stem?: unknown; signed_url?: unknown };
    if (typeof stem !== 'string' || !STEM_SET.has(stem)) continue;
    if (typeof signed_url !== 'string' || !/^https?:\/\/\S+$/i.test(signed_url)) continue;
    if (!urls.has(stem as StemName)) urls.set(stem as StemName, signed_url);
  }
  const rawState = (body as { state?: unknown }).state;
  const state =
    typeof rawState === 'string' && MANIFEST_STATES.has(rawState) ? (rawState as StemManifestState) : null;
  const freeRepaste = (body as { free_repaste?: unknown }).free_repaste === true;
  const rawExp = (body as { expires_in_sec?: unknown }).expires_in_sec;
  const expiresInSec = typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0 ? rawExp : null;
  return { urls, state, freeRepaste, expiresInSec };
}

/**
 * Read one stem body, refusing anything over MAX_STEM_BYTES.
 *
 * Returns `null` for "treat as missing": over the cap, or empty. Two gates,
 * because either one alone is bypassable — a declared Content-Length can be
 * absent or a lie, and a body read without a running total is unbounded.
 */
async function readBoundedBody(res: Response, info?: { short: boolean }): Promise<ArrayBuffer | null> {
  const declared = Number(res.headers?.get?.('content-length'));
  const body = (res as { body?: ReadableStream<Uint8Array> | null }).body;

  // Cheap gate: refuse before a single byte is read, and TERMINATE the response
  // rather than abandoning it — backpressure means nothing accumulates, but an
  // un-cancelled body holds the connection until the GC gets to it.
  if (Number.isFinite(declared) && declared > MAX_STEM_BYTES) {
    await body?.cancel?.().catch(() => {});
    return null;
  }

  if (!body || typeof body.getReader !== 'function') {
    // No readable stream (a shim or a test double). Nothing to count as we go,
    // so the after-the-fact check is the best available.
    const buf = await res.arrayBuffer();
    if (info && Number.isInteger(declared) && declared > 0 && buf.byteLength !== declared) info.short = true;
    return buf.byteLength > 0 && buf.byteLength <= MAX_STEM_BYTES ? buf : null;
  }

  // A usable Content-Length lets us read straight into ONE correctly-sized
  // buffer. Without it we must accumulate chunks and then assemble, which holds
  // the chunks AND the copy at the same time — so the transient peak is about
  // twice what we end up retaining. Pre-sizing removes that doubling for the
  // normal case (R2 always sends Content-Length on a GET).
  const presized = Number.isInteger(declared) && declared > 0 && declared <= MAX_STEM_BYTES;
  const out = presized ? new Uint8Array(declared) : null;
  const chunks: Uint8Array[] = [];

  const reader = body.getReader();
  let total = 0;
  let idleReads = 0;
  let reads = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // `await reader.read()` settles as a MICROTASK when a value is already
      // queued, so a loop fed by an in-memory stream never reaches the macrotask
      // queue: timers do not fire, and the caller's AbortSignal.timeout — the
      // mitigation this module documents — could never run. Over real HTTP each
      // read waits on the socket and this is moot, but a non-conformant or
      // in-process source must not be able to starve the event loop. Yield
      // periodically so it always can.
      if ((++reads & 0x3ff) === 0) await new Promise((r) => setTimeout(r, 0));
      if (!value || value.byteLength === 0) {
        // Empty chunks never grow `total`, so the byte cap cannot bound them.
        // Bound the no-progress reads instead, and yield on every one of them:
        // this path is already abnormal, so fairness beats throughput here.
        if (++idleReads > MAX_IDLE_READS) {
          await reader.cancel().catch(() => {});
          return null;
        }
        await new Promise((r) => setTimeout(r, 0));
        continue;
      }
      idleReads = 0;
      total += value.byteLength;
      // Truthful gate: stop the transfer and keep nothing.
      if (total > MAX_STEM_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      if (out) {
        // Content-Length said `declared`; a body longer than that is a
        // non-conformant response, and trusting it would overrun the buffer.
        if (total > declared) {
          await reader.cancel().catch(() => {});
          return null;
        }
        out.set(value, total - value.byteLength);
      } else {
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  if (total === 0) return null; // an empty 200 is not a stem
  if (out) {
    // A body SHORTER than Content-Length is also non-conformant, but here the
    // bytes we did get are intact, so hand back exactly those. Never cached (Q2).
    if (total !== declared) {
      if (info) info.short = true;
      return out.buffer.slice(0, total);
    }
    return out.buffer;
  }
  const assembled = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    assembled.set(c, at);
    at += c.byteLength;
  }
  return assembled.buffer;
}

export async function loadStems(jobId: string, opts: LoadStemsOptions = {}): Promise<LoadStemsResult> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const outer = opts.signal;
  const throwIfAborted = () => {
    if (outer?.aborted) throw new StemLoadError('ABORTED', 'Stem loading was cancelled');
  };
  throwIfAborted();

  // Internal controller: the single signal every request in this load shares,
  // so the caller's abort reaches all of them. Nothing else aborts it — a
  // failure now degrades the load instead of cancelling its siblings.
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  outer?.addEventListener('abort', onAbort, { once: true });

  const manifestUrl = stemManifestUrl(jobId, opts.baseUrl);

  // ON-DEVICE CACHE (Q2, lib/play/stem-cache.ts). The manifest is STILL fetched
  // first, every time: it is the access and retention check, and a stem is read
  // from the cache only when this caller's manifest listed it. A manifest that
  // says the job is gone for this caller (403/404/410, or no stems listed)
  // purges the job's copies and the load then behaves exactly as without a
  // cache. Only a complete 200 body is stored; a hit, a store and every cache
  // failure are invisible to the rest of the loader (a failure is a miss).
  // The scope resolves in parallel with the manifest request. A Cache API call
  // that never settles cannot hold the load: opening and each read give up after
  // CACHE_OP_TIMEOUT_MS (stem-cache.ts), a purge is waited for at most that long,
  // and the end-of-load step at most CACHE_TAIL_TIMEOUT_MS; the work runs on in
  // the background.
  const cacheCfg = opts.cache ?? null;
  const cacheP: Promise<StemCacheHandle | null> = cacheCfg
    ? openStemCache(cacheCfg).catch(() => null)
    : Promise.resolve(null);
  // A gone job is gone even if the caller has since aborted, so this purges regardless.
  const purgeCached = async () => {
    if (cacheCfg) await withTimeout(purgeStemCacheJob(jobId, cacheCfg), cacheCfg.opTimeoutMs ?? CACHE_OP_TIMEOUT_MS, undefined);
  };
  const progress = (loaded: number, total: number) => {
    try {
      opts.onProgress?.(loaded, total);
    } catch {
      /* a UI callback must not break the load */
    }
  };

  let early = opts.firstManifest ?? null;
  /** Settles (null) when the load is cancelled: the early request has its own life. */
  const aborted = new Promise<null>((resolve) => ctl.signal.addEventListener('abort', () => resolve(null), { once: true }));
  async function fetchManifest(): Promise<ParsedManifest> {
    let res: Response;
    try {
      const first = early && (await Promise.race([early.response.catch(() => null), aborted]));
      early = null;
      throwIfAborted();
      res = first ?? (await doFetch(manifestUrl, { signal: ctl.signal, cache: 'no-store' }));
    } catch {
      throwIfAborted();
      throw new StemLoadError('MANIFEST_FAILED', 'Could not reach the stems service');
    }
    if (res.status === 429) {
      const ra = Number(res.headers?.get?.('retry-after'));
      throw new StemLoadError('RATE_LIMITED', 'Too many requests, try again shortly', {
        status: 429,
        retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : undefined,
      });
    }
    if (res.status === 404) throw new StemLoadError('NOT_FOUND', 'Job not found or not ready', { status: 404 });
    if (!res.ok) throw new StemLoadError('MANIFEST_FAILED', `Stems service returned ${res.status}`, { status: res.status });
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throwIfAborted();
      throw new StemLoadError('MANIFEST_INVALID', 'Stems manifest was not valid JSON');
    }
    return parseManifest(json);
  }

  try {
    let first: ParsedManifest;
    try {
      first = await fetchManifest();
    } catch (e) {
      if (e instanceof StemLoadError && e.status !== undefined && GONE_STATUSES.has(e.status)) await purgeCached();
      throw e;
    }
    if (first.urls.size === 0) await purgeCached();
    const cache = first.urls.size > 0 ? await cacheP : null;
    /** A REFRESH said the job is gone (403/404/410): purge instead of recording the open. */
    let gone = false;
    let cacheHit = false;
    const stores: Promise<boolean>[] = [];
    let current = first.urls;
    // When the URLs in `current` were handed to us, and for how long the route
    // said they live. Only read on the transient-retry path (note 6).
    let issuedAt = opts.firstManifest?.at ?? now();
    let expiresInSec = first.expiresInSec;
    let manifestState = first.state;
    let freeRepaste = first.freeRepaste;
    let generation = 0;
    let refreshes = 0;
    let inflight: Promise<void> | null = null;
    /**
     * The first nameable, non-abort failure that degraded this load: a manifest
     * refresh that failed for ANY reason, or a stem object that answered 429.
     * Recorded, never fatal — it must not cancel siblings that are already
     * downloading on URLs that still work. Boxed so that the assignments, which
     * happen inside nested closures, are visible to narrowing out here.
     */
    const refreshFail: { current: StemLoadError | null } = { current: null };
    const note = (e: StemLoadError) => {
      refreshFail.current ??= e;
    };
    /**
     * True once a stem ended `missing` BECAUSE of the recorded failure: its 403
     * refresh failed, or the store answered it 429. A refresh that failed on the
     * transient-retry path (note 6) is recorded but blames nothing: that stem
     * still got its retry, so its own final outcome is the truth. Only a blamed
     * failure may turn a zero-source load into a throw (THE ZERO-SOURCE RULE),
     * so "offline phone, stale presign, refresh also offline" still returns
     * FETCH_NETWORK and is reported once, as it was before #551.
     */
    let blamed = false;

    // Single-flight refresh. Returns once `generation` has advanced past `seen`
    // or the budget is spent (the caller's stem then becomes missing).
    const refresh = async (seen: number): Promise<void> => {
      if (generation > seen) return;
      if (inflight) return inflight;
      // The manifest route has already refused us; do not hammer it again.
      if (refreshFail.current) return;
      if (refreshes >= MAX_MANIFEST_REFRESHES) return;
      refreshes += 1;
      inflight = (async () => {
        try {
          const next = await fetchManifest();
          current = next.urls;
          issuedAt = now();
          expiresInSec = next.expiresInSec;
          manifestState = next.state;
          freeRepaste = next.freeRepaste;
        } catch (e) {
          // EVERY refresh failure is recorded, not just 429/404. A refresh that
          // 5xxs, fails the network or returns junk leaves the old URLs in
          // place, and those URLs are known-dead — the 403 is what sent us
          // here. Swallowing it meant `refreshFailure` stayed null and the UI
          // said "the encoder never made vocals" when the truth was "the URL
          // expired and the refresh route was down", which is exactly the
          // ambiguity this field exists to remove. Recording it also stops
          // `download` from re-fetching the dead URL for the rest of its
          // budget, since its guard now fires on the first 403.
          if (e instanceof StemLoadError) {
            if (e.status !== undefined && GONE_STATUSES.has(e.status)) gone = true;
            // ABORTED needs no record: the caller already knows, and the final
            // throwIfAborted() turns it into the thrown ABORTED.
            if (e.code !== 'ABORTED') note(e);
          } else {
            note(new StemLoadError('MANIFEST_FAILED', 'Stems manifest refresh failed unexpectedly'));
          }
        } finally {
          generation += 1;
          inflight = null;
        }
      })();
      return inflight;
    }

    // Counts only, and never a URL (presigned signature). Feeds `stemFailures`.
    // Each failed stem is counted ONCE, by its final outcome (note 6).
    const fail = { network: 0, http: 0, body: 0, retries: 0, statuses: new Set<number>() };
    const failHttp = (status: number) => {
      fail.http += 1;
      fail.statuses.add(status);
    };

    // Abortable sleep: an abort ends the wait at once, and the caller re-checks.
    const backoff = (n: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (ctl.signal.aborted) return resolve();
        const ms = retryBaseMs * 2 ** (n - 1) * (0.5 + 0.5 * random());
        const done = () => {
          clearTimeout(timer);
          ctl.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        ctl.signal.addEventListener('abort', done, { once: true });
      });

    // By the client clock, the URLs in `current` are at or near their TTL.
    const presignMayHaveExpired = () =>
      expiresInSec !== null && now() - issuedAt >= (expiresInSec - PRESIGN_SAFETY_SEC) * 1000;

    /**
     * One GET of one stem, classified. `done` is final (bytes, or null = missing,
     * already counted); `forbidden` is a 403; `transient` is worth a retry. Neither
     * is counted yet, because only a stem's final attempt is (note 6).
     */
    type Attempt =
      | { kind: 'done'; bytes: ArrayBuffer | null; cacheable?: boolean; why?: StemFetchOutcome }
      | { kind: 'forbidden' }
      | { kind: 'transient'; cause: 'network' | 'body' | 'http'; status?: number };

    const attemptOnce = async (url: string): Promise<Attempt> => {
      let res: Response;
      try {
        res = await doFetch(url, { signal: ctl.signal });
      } catch {
        // Network-level rejection: no HTTP response existed. A browser reports a
        // CORS or CSP block exactly like this, and so does iOS dropping the
        // connection. An abort is not a failure (the caller re-checks it).
        if (ctl.signal.aborted) return { kind: 'done', bytes: null, why: 'aborted' };
        return { kind: 'transient', cause: 'network' };
      }
      if (res.status === 403) return { kind: 'forbidden' };
      if (res.status === 429) {
        // The object store itself rate-limited us. The stem is still
        // `missing`, but a load where a rate limit demonstrably happened must
        // not report `refreshFailure: null` — that was a constructible case of
        // "too many requests" degrading silently. Never retried: it is the store
        // asking us to stop.
        const ra = Number(res.headers?.get?.('retry-after'));
        note(
          new StemLoadError('RATE_LIMITED', 'Too many requests, try again shortly', {
            status: 429,
            retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : undefined,
          }),
        );
        blamed = true;
        return { kind: 'done', bytes: null, why: 'rate_limited' };
      }
      if (!res.ok) {
        if (RETRYABLE_STATUSES.has(res.status)) {
          await res.body?.cancel?.().catch(() => {});
          return { kind: 'transient', cause: 'http', status: res.status };
        }
        failHttp(res.status); // 404 etc: same as a missing stem, never retried
        return { kind: 'done', bytes: null, why: `http_${res.status}` };
      }
      try {
        const info = { short: false };
        const bytes = await readBoundedBody(res, info);
        if (bytes === null) fail.body += 1; // empty or over the cap: a fact, not retried
        // Q2: only a whole 200 body may be cached, never a short or aborted one.
        return { kind: 'done', bytes, cacheable: res.status === 200 && !info.short && !ctl.signal.aborted };
      } catch {
        if (ctl.signal.aborted) return { kind: 'done', bytes: null, why: 'aborted' };
        return { kind: 'transient', cause: 'body' }; // truncated transfer, reset mid-body, etc.
      }
    };

    // #partial-load: per-stem fetch outcome (the degraded-load report), where each
    // served stem's bytes came from (healStem's policy), and, under `deferStore`, which
    // network stems are whole 200 bodies that `commitStem` may store once decoded.
    const outcome = new Map<StemName, StemFetchOutcome>();
    const origin = new Map<StemName, 'cache' | 'network'>();
    const storable = new Set<StemName>();
    const deferStore = opts.deferStore === true;

    const download = async (stem: StemName, skipCache = false): Promise<ArrayBuffer | null> => {
      if (cache && !skipCache) {
        const hit = await cache.get(jobId, stem);
        if (hit && hit.byteLength <= MAX_STEM_BYTES) {
          cacheHit = true;
          outcome.set(stem, 'cache');
          origin.set(stem, 'cache');
          return hit;
        }
      }
      let seen = generation;
      // ONE budget for every reason a GET did not finish the stem: a 403 and a
      // transient failure spend the same counter, so no interleaving of the two
      // can make more than MAX_STEM_ATTEMPTS GETs for a stem (R1: it used to be 5).
      let attempts = 0;
      for (;;) {
        const url = current.get(stem);
        if (!url) {
          outcome.set(stem, 'absent');
          return null; // absent from the (refreshed) manifest
        }
        const r = await attemptOnce(url);
        if (r.kind === 'done') {
          if (r.bytes) {
            outcome.set(stem, 'network');
            origin.set(stem, 'network');
            if (cache && r.cacheable) {
              if (deferStore || skipCache) storable.add(stem); // a heal download is stored only once it decodes
              else stores.push(cache.put(jobId, stem, r.bytes));
            }
          } else {
            outcome.set(stem, r.why ?? (ctl.signal.aborted ? 'aborted' : 'body'));
          }
          return r.bytes;
        }
        attempts += 1;
        if (r.kind === 'forbidden') {
          if (attempts >= MAX_STEM_ATTEMPTS) {
            failHttp(403); // attempt budget spent while still 403
            outcome.set(stem, 'http_403');
            return null;
          }
          await refresh(seen);
          if (refreshFail.current || ctl.signal.aborted) {
            if (!ctl.signal.aborted) {
              failHttp(403);
              blamed = true; // this stem is missing BECAUSE the refresh failed
              outcome.set(stem, 'refresh_failed');
            } else outcome.set(stem, 'aborted');
            return null;
          }
          seen = generation;
          continue;
        }
        if (attempts >= MAX_STEM_ATTEMPTS) {
          if (r.cause === 'network') fail.network += 1;
          else if (r.cause === 'body') fail.body += 1;
          else failHttp(r.status ?? 0);
          outcome.set(stem, r.cause === 'network' ? 'fetch_network' : r.cause === 'body' ? 'body' : `http_${r.status ?? 0}`);
          return null;
        }
        fail.retries += 1;
        // `attempts` counts every GET, 403s included, so a transient retry that
        // follows a 403 sleeps the second step, not the first.
        await backoff(attempts);
        if (ctl.signal.aborted) {
          outcome.set(stem, 'aborted');
          return null;
        }
        // On iOS an expired-signature 403 can arrive as a bare TypeError, so
        // before retrying a URL that is probably past its TTL, get a fresh one.
        // Same single-flight, budgeted refresh as the 403 path: it cannot loop.
        // Unlike that path, a failed refresh does not end this stem: the clock
        // was a guess, so the old URL still gets its retry.
        if (presignMayHaveExpired()) await refresh(seen);
        if (ctl.signal.aborted) {
          outcome.set(stem, 'aborted');
          return null;
        }
        seen = generation;
      }
    };

    // #partial-load: the decode-failure second chance (see `LoadStemsResult.healStem`).
    const healed = new Set<StemName>();
    const healRes = new Map<StemName, StemFetchOutcome | 'redecode'>();
    const healStem = async (stem: StemName, bytes: ArrayBuffer): Promise<ArrayBuffer | null> => {
      try {
        if (!STEM_SET.has(stem) || healed.has(stem) || outer?.aborted) return null;
        healed.add(stem);
        if (origin.get(stem) !== 'cache') {
          // Network bytes were a complete response: re-downloading them would not change
          // them. Yield a macrotask so the failed attempt's buffers can go, then retry.
          healRes.set(stem, 'redecode');
          await new Promise((r) => setTimeout(r, HEAL_YIELD_MS));
          return outer?.aborted ? null : bytes;
        }
        // Cached bytes that do not decode: never serve them again, fetch a fresh copy once.
        if (cache) await cache.delete(jobId, stem);
        // loadStems' own abort listener is removed when it returns: attach one more (per
        // call, so a concurrent heal's cleanup cannot detach it) for this download, and
        // honour an abort that landed while the delete ran (R1 B3).
        const stop = () => ctl.abort();
        outer?.addEventListener('abort', stop, { once: true });
        try {
          if (outer?.aborted) return null;
          const fresh = await download(stem, true);
          healRes.set(stem, outcome.get(stem) ?? 'aborted');
          // A refresh during the heal download said the job is gone: purge (R1 B1).
          if (gone) await purgeCached();
          return outer?.aborted ? null : fresh;
        } finally {
          outer?.removeEventListener('abort', stop);
        }
      } catch {
        return null;
      }
    };
    const committed = new Set<StemName>();
    const commitStem = async (stem: StemName, bytes: ArrayBuffer): Promise<boolean> => {
      // `outer?.aborted`, not only `ctl`: loadStems' listener feeding `ctl` is gone once it
      // returned, so an abort after that is seen only on the caller's signal (R1 B1).
      if (!deferStore || !cache || !storable.has(stem) || committed.has(stem) || ctl.signal.aborted || gone || outer?.aborted)
        return false;
      committed.add(stem);
      const p = cache.put(jobId, stem, bytes);
      stores.push(p);
      return withTimeout(p, cacheCfg?.opTimeoutMs ?? CACHE_OP_TIMEOUT_MS, false);
    };

    // At most STEM_FETCH_CONCURRENCY at a time (note 6), and emitted in
    // PLAYABLE_STEMS order whatever order they finish in. Workers stop taking
    // new stems once the load is aborted.
    const queue = PLAYABLE_STEMS.filter((name) => current.has(name));
    const bytesByStem = new Map<StemName, ArrayBuffer>();
    const arrived = new Set<StemName>();
    let nextIndex = 0;
    let loadedCount = 0;
    progress(0, queue.length);
    const worker = async () => {
      while (nextIndex < queue.length && !ctl.signal.aborted) {
        const name = queue[nextIndex++];
        const bytes = await download(name);
        if (!bytes) continue;
        arrived.add(name);
        progress(++loadedCount, queue.length);
        if (!opts.onStem) {
          bytesByStem.set(name, bytes);
        } else if (!ctl.signal.aborted) {
          try {
            opts.onStem({ name, bytes }, { healStem, commitStem });
          } catch {
            /* a caller's bug must not break the load */
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(STEM_FETCH_CONCURRENCY, queue.length) }, worker));

    throwIfAborted();

    // Q2: the stores finish (their byte copies are released) before the caller
    // decodes, then the open is recorded and the cache swept. A refresh that said
    // the job is gone purges it instead. Never throws, never changes the result.
    // The wait is capped (CACHE_TAIL_TIMEOUT_MS): past it the load resolves and this runs on.
    // #partial-load: under `deferStore` nothing was stored yet; the caller runs this same
    // step through `finish()` after its `commitStem` calls. A job a refresh said is GONE is
    // purged here regardless (R1 B1): before the load returns or throws, exactly as Q2 did,
    // and `commitStem` then refuses to write it back.
    const tail = async () => {
      if (!cache) return;
      if (gone) {
        await Promise.all(stores.map((p) => p.catch(() => false)));
        await purgeCached();
      } else {
        // A route TTL below the presign cap means the job's retention ends then.
        const retainedUntil =
          expiresInSec !== null && expiresInSec < STEM_SIGNED_URL_TTL_SEC ? issuedAt + expiresInSec * 1000 : null;
        await cache.finishOpen(jobId, { stores, hit: cacheHit, retainedUntil });
      }
    };
    const tailMs = cacheCfg?.tailTimeoutMs ?? CACHE_TAIL_TIMEOUT_MS;
    if (cache && (!deferStore || gone)) await withTimeout(tail(), tailMs, undefined);

    const sources: StemSource[] = [];
    for (const name of PLAYABLE_STEMS) {
      const bytes = bytesByStem.get(name);
      if (bytes) sources.push({ name, bytes });
    }
    const missing = PLAYABLE_STEMS.filter((name) => !arrived.has(name));
    // THE ZERO-SOURCE RULE, stated once so the code, this comment and the tests
    // agree:
    //   nothing loaded AND a nameable failure that made a stem missing (a
    //     failed 403 refresh, a stem 429: `blamed`) -> throw it. Something broke that
    //     we can put a code on, and the caller needs that code plus
    //     `retryAfterSec` to decide when to come back.
    //   nothing loaded AND no nameable failure -> RETURN `{ sources: [],
    //     missing: all six, refreshFailure: null }`. The job legitimately has no
    //     playable stems (an encode produced none, every object 404s, or the
    //     bounded 403 retries ran out against a healthy manifest route). That is
    //     a job state, not a load error, so it stays a successful result —
    //     `engine.ts` maps it to PLAY_NO_STEMS.
    //   nothing loaded AND only an UNBLAMED failure (a clock-guessed refresh
    //     on the retry path failed, and every stem then failed on its own) ->
    //     RETURN with `refreshFailure` set, so `zeroSourceReason` names the
    //     stems' own failure (FETCH_NETWORK on an offline phone) and the
    //     player reports it once, exactly as before #551.
    const failed = refreshFail.current;
    if (failed && blamed && arrived.size === 0) throw failed;
    const origins = new Set<string>();
    current.forEach((u) => {
      try {
        origins.add(new URL(u).origin);
      } catch {
        /* parseManifest already required http(s); nothing to record */
      }
    });
    const stemOutcome = {} as Record<StemName, StemFetchOutcome>;
    for (const name of PLAYABLE_STEMS) stemOutcome[name] = outcome.get(name) ?? (current.has(name) ? 'aborted' : 'absent');

    let finished = false;
    const finish = async (): Promise<void> => {
      if (!deferStore || !cache || finished) return;
      finished = true;
      await withTimeout(tail(), tailMs, undefined);
    };

    return {
      sources,
      missing,
      refreshFailure: failed
        ? { code: failed.code, message: failed.message, status: failed.status, retryAfterSec: failed.retryAfterSec }
        : null,
      manifestState,
      freeRepaste,
      stemFailures: {
        listed: current.size,
        network: fail.network,
        http: fail.http,
        httpStatuses: Array.from(fail.statuses).sort((a, b) => a - b),
        body: fail.body,
        storageOrigins: Array.from(origins).sort(),
        retries: fail.retries,
      },
      stemOutcome: Object.freeze(stemOutcome),
      healStem,
      healOutcome: (stem: StemName) => healRes.get(stem) ?? null,
      commitStem,
      finish,
    };
  } catch (e) {
    throwIfAborted();
    throw e;
  } finally {
    outer?.removeEventListener('abort', onAbort);
  }
}

/**
 * WHY a load that produced no playable stem produced none. Pure, so the UI copy
 * and the reporting decision are driven from one answer and can be tested without
 * a DOM. Only meaningful when `sources.length === 0` (it is exported for the
 * caller that has already checked that); a result with sources is `'PLAYABLE'`.
 *
 *  - `ENCODE_FAILED`  the route saw WAVs but no Opus: the encoder failed. The
 *                     worker has already reported it once per job.
 *  - `FETCH_NETWORK`  the manifest listed stems and the browser could not even
 *                     reach storage (no HTTP response for any of them). The
 *                     signature of a missing R2 CORS rule, a CSP block, or being
 *                     offline. This is an ENVIRONMENT fault and nothing server
 *                     side has seen it, so it is the one worth reporting.
 *  - `FETCH_HTTP`     stems were offered and storage answered with an error.
 *  - `FETCH_BODY`     stems were offered, storage answered 200, the body was
 *                     unusable.
 *  - `NO_STEMS`       nothing was stored for this job (`unavailable`), or the
 *                     server gave no state this build understands.
 */
export type ZeroSourceReason =
  | 'PLAYABLE'
  | 'ENCODE_FAILED'
  | 'FETCH_NETWORK'
  | 'FETCH_HTTP'
  | 'FETCH_BODY'
  | 'NO_STEMS';

export function zeroSourceReason(
  r: Pick<LoadStemsResult, 'sources' | 'manifestState' | 'stemFailures'>,
): ZeroSourceReason {
  if (r.sources.length > 0) return 'PLAYABLE';
  if (r.manifestState === 'encode_failed') return 'ENCODE_FAILED';
  const f = r.stemFailures;
  // Offered stems that could not be fetched outrank the manifest's own `state`:
  // `ready` + six failed downloads is a delivery fault, not a job state.
  if (f.listed > 0) {
    // Mixed failures name the browser-level one: it is the one an owner must act on.
    if (f.network > 0) return 'FETCH_NETWORK';
    if (f.http > 0) return 'FETCH_HTTP';
    if (f.body > 0) return 'FETCH_BODY';
  }
  return 'NO_STEMS';
}
