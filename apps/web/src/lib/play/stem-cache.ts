/**
 * On-device copy of a song's playback stems (Q2, measured 2026-12-13: a repeat
 * open of the demo song re-downloaded ~20 MB because every visit mints new
 * signed URLs, so the HTTP cache can never hit).
 *
 * WHAT IS KEPT, AND WHERE
 *   Cache API, one cache: STEM_CACHE_NAME ('sl-stems-v1'). Entries are keyed by a
 *   SYNTHETIC same-origin path, `/__stem-cache/v1/<scope>/<jobId>/<stem>`, never by
 *   the signed URL (it changes every visit and is a bearer credential). Nothing
 *   ever fetches those paths; they are names. One JSON entry at INDEX_PATH holds,
 *   per `<scope>/<jobId>`, when it was last opened and (when known) when the job's
 *   retention ends. Everything lives in the one cache so `clearStemCache()` (a
 *   single `caches.delete`) wipes all of it.
 *
 * JON'S RULES (binding, 2026-12-13)
 *   - Keep the last STEM_CACHE_MAX_JOBS (10) songs, LRU by last opened. Eviction
 *     removes a WHOLE job (every key under its prefix), never part of one.
 *   - Wipe on sign-out and account deletion (`clearStemCache`, called from
 *     lib/forget-local-state.ts, which both paths run), and when a song has expired
 *     or been deleted (load-stems.ts purges a job whose manifest answers 403/404/410;
 *     `finishOpen` sweeps entries whose known retention end has passed; and a
 *     COMPLETE library load purges the viewer's cached jobs it no longer lists,
 *     `purgeStemCacheExcept`, called from app/history/page.tsx).
 *
 * SAFE BY CONSTRUCTION
 *   - This module never decides access. load-stems.ts always fetches the manifest
 *     first and reads a stem from here only when that manifest, for THIS caller,
 *     listed the stem. The cache only replaces the bytes of a GET that would have
 *     been allowed anyway.
 *   - Every failure (no `caches`, private mode, SecurityError, QuotaExceededError,
 *     a corrupt or short entry, a bad index) degrades to "no cache": every function
 *     here resolves, none rejects, and a bad entry is deleted. A Cache API promise
 *     that never settles is bounded too: opening the cache and each stem read give
 *     up after CACHE_OP_TIMEOUT_MS (a timed-out read is a miss and deletes nothing),
 *     and load-stems.ts caps its purges and its end-of-load step the same way.
 *   - Off switch: STEM_CACHE_ENABLED. When false, `openStemCache` returns null
 *     before touching `caches`, and the purge/notes are no-ops: zero reads, zero
 *     writes. (`clearStemCache` still deletes, so turning the flag off cannot strand
 *     bytes on a device.)
 *   - <scope> separates people on a shared device: 'anon' when signed out, else
 *     'u-' + 32 hex of SHA-256(user id), so the id itself never appears in a key.
 *     That is the VIEWER's scope. A demo song (public content) is keyed under the
 *     shared 'demo' scope (`StemCacheConfig.shared`), but the load still belongs to
 *     the viewer: it sweeps away every non-demo scope that is not the viewer's,
 *     which backs up a sign-out wipe that a page navigation cut short, and never
 *     the viewer's own songs. The LRU limit counts every scope together.
 */

export const STEM_CACHE_ENABLED = true;
export const STEM_CACHE_NAME = 'sl-stems-v1';
export const STEM_CACHE_MAX_JOBS = 10;
export const STEM_CACHE_PREFIX = '/__stem-cache/v1';
export const DEMO_SCOPE = 'demo';
export const ANON_SCOPE = 'anon';
/** Longest a load waits for the scope (it resolves in parallel with the manifest). */
export const SCOPE_TIMEOUT_MS = 2000;
/** Longest one Cache API step a load depends on may take (open, a stem read, a purge). */
export const CACHE_OP_TIMEOUT_MS = 2000;
/** Longest the end of a load waits for its stores and the open record / sweep (load-stems.ts). */
export const CACHE_TAIL_TIMEOUT_MS = 5000;

const INDEX_PATH = `${STEM_CACHE_PREFIX}/index`;
const SIZE_HEADER = 'x-sl-size';
const SCOPE_RE = /^[a-z0-9-]{1,64}$/;
const JOB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEM_RE = /^[a-z]{1,32}$/;

/** What load-stems.ts (and the wipe hooks) pass in. All optional but `scope`. */
export interface StemCacheConfig {
  /** The VIEWER's scope (see the header). null or a malformed value = do not cache. */
  readonly scope?: () => Promise<string | null> | string | null;
  /** A demo song: its stems are keyed under the shared DEMO_SCOPE, not the viewer's. */
  readonly shared?: boolean;
  /** Injected for tests; defaults to `globalThis.caches`. */
  readonly caches?: CacheStorage | null;
  /** Injected for tests; defaults to STEM_CACHE_ENABLED. */
  readonly enabled?: boolean;
  /** Injected for tests; defaults to Date.now. */
  readonly now?: () => number;
  /** Injected for tests; defaults to SCOPE_TIMEOUT_MS. */
  readonly scopeTimeoutMs?: number;
  /** Injected for tests; defaults to CACHE_OP_TIMEOUT_MS. */
  readonly opTimeoutMs?: number;
  /** Injected for tests; defaults to CACHE_TAIL_TIMEOUT_MS. */
  readonly tailTimeoutMs?: number;
}

interface IndexEntry {
  scope: string;
  jobId: string;
  lastOpened: number;
  /** Epoch ms when the job's retention ends, or null when not known. */
  retainedUntil: number | null;
}
type StemIndex = Record<string, IndexEntry>;

export interface FinishOpenInfo {
  /** Puts started during the load; awaited before the index is written. */
  readonly stores?: readonly Promise<boolean>[];
  /** At least one stem was served from this cache. */
  readonly hit?: boolean;
  /** The job's retention end, if the load learned it. */
  readonly retainedUntil?: number | null;
}

export interface StemCacheHandle {
  readonly scope: string;
  /** The stem's bytes, or null (miss, corrupt, short, or any error; a bad entry is deleted). */
  get(jobId: string, stem: string): Promise<ArrayBuffer | null>;
  /** Store a COMPLETE stem. Resolves false on any failure (quota included). */
  put(jobId: string, stem: string, bytes: ArrayBuffer): Promise<boolean>;
  /**
   * Remove ONE stem of a job (its bytes failed to decode on this device: a cached copy that
   * cannot be played must not be served again). Resolves true when an entry was removed,
   * false otherwise (absent, error, timed out). Never rejects.
   */
  delete(jobId: string, stem: string): Promise<boolean>;
  /** Mark the job opened, then sweep: expired, foreign scope, LRU past 10, orphan keys. */
  finishOpen(jobId: string, info?: FinishOpenInfo): Promise<void>;
}

function storageOf(cfg: StemCacheConfig | undefined): CacheStorage | null {
  if ((cfg?.enabled ?? STEM_CACHE_ENABLED) !== true) return null;
  try {
    const c = cfg && 'caches' in cfg ? cfg.caches : (globalThis as { caches?: CacheStorage }).caches;
    return c && typeof c.open === 'function' ? c : null;
  } catch {
    return null; // a sandboxed frame can throw on the `caches` getter
  }
}

async function openCache(cfg: StemCacheConfig | undefined): Promise<Cache | null> {
  const storage = storageOf(cfg);
  if (!storage) return null;
  try {
    // A stalled storage backend must not hold the load: give up after CACHE_OP_TIMEOUT_MS.
    return await withTimeout(storage.open(STEM_CACHE_NAME), cfg?.opTimeoutMs ?? CACHE_OP_TIMEOUT_MS, null);
  } catch {
    return null; // private mode, SecurityError, storage blocked
  }
}

const keyFor = (scope: string, jobId: string, stem: string) => `${STEM_CACHE_PREFIX}/${scope}/${jobId}/${stem}`;
const entryId = (scope: string, jobId: string) => `${scope}/${jobId}`;

function pathOf(req: Request | string): string {
  try {
    return new URL(typeof req === 'string' ? req : req.url, 'https://stem-cache.invalid').pathname;
  } catch {
    return '';
  }
}

async function readIndex(cache: Cache): Promise<StemIndex> {
  try {
    const res = await cache.match(INDEX_PATH);
    if (!res) return {};
    const raw: unknown = await res.json();
    const out: StemIndex = {};
    if (typeof raw !== 'object' || raw === null) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as Partial<IndexEntry> | null;
      if (!e || typeof e.scope !== 'string' || typeof e.jobId !== 'string') continue;
      if (typeof e.lastOpened !== 'number' || !Number.isFinite(e.lastOpened)) continue;
      if (k !== entryId(e.scope, e.jobId)) continue;
      const ru = typeof e.retainedUntil === 'number' && Number.isFinite(e.retainedUntil) ? e.retainedUntil : null;
      out[k] = { scope: e.scope, jobId: e.jobId, lastOpened: e.lastOpened, retainedUntil: ru };
    }
    return out;
  } catch {
    return {}; // a corrupt index: start over (the orphan sweep then clears the stray keys)
  }
}

async function writeIndex(cache: Cache, index: StemIndex): Promise<void> {
  try {
    await cache.put(INDEX_PATH, new Response(JSON.stringify(index), { headers: { 'content-type': 'application/json' } }));
  } catch {
    /* quota or blocked: the next load starts from whatever is there */
  }
}

/** Delete every stem key (never the index) whose path `match` accepts. */
async function deleteKeys(cache: Cache, match: (path: string) => boolean): Promise<void> {
  let keys: readonly (Request | string)[];
  try {
    keys = await cache.keys();
  } catch {
    return;
  }
  for (const k of keys) {
    const p = pathOf(k);
    if (!p.startsWith(`${STEM_CACHE_PREFIX}/`) || p === INDEX_PATH) continue;
    if (match(p)) {
      try {
        await cache.delete(k);
      } catch {
        /* best-effort */
      }
    }
  }
}

/** `<scope>/<jobId>` of a stem key path, or null. */
function entryOfPath(p: string): string | null {
  const rest = p.slice(STEM_CACHE_PREFIX.length + 1).split('/');
  return rest.length === 3 ? `${rest[0]}/${rest[1]}` : null;
}

/** `p`, or `fallback` once `ms` pass or `p` rejects. Never rejects; `p` runs on in the background. */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(fallback);
      },
    );
  });
}

/**
 * The scope for a user id: 'anon' for null, else 'u-' + 32 hex chars of
 * SHA-256(id). null when hashing is unavailable (then the load does not cache).
 */
export async function scopeForUser(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return ANON_SCOPE;
  try {
    const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
    if (!subtle) return null;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(userId));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `u-${hex.slice(0, 32)}`;
  } catch {
    return null;
  }
}

/** The viewer's scope from `cfg.scope`, or null (missing, malformed, threw, or timed out). */
async function resolveScope(cfg: StemCacheConfig): Promise<string | null> {
  let scope: string | null;
  try {
    scope = await withTimeout(Promise.resolve(cfg.scope ? cfg.scope() : null), cfg.scopeTimeoutMs ?? SCOPE_TIMEOUT_MS, null);
  } catch {
    scope = null;
  }
  if (typeof scope !== 'string' || !SCOPE_RE.test(scope)) return null;
  return scope;
}

/** What `get` saw when the entry is unusable (corrupt, short, unreadable): delete it. */
const BAD_ENTRY = Symbol('bad-entry');

/**
 * Open the cache for one load. Resolves null (never rejects) when the flag is
 * off, `caches` is missing or refuses, or the scope is unknown or malformed.
 */
export async function openStemCache(cfg: StemCacheConfig): Promise<StemCacheHandle | null> {
  if (!storageOf(cfg)) return null; // flag off / no Cache API: decided before any access
  const now = cfg.now ?? Date.now;
  const opMs = cfg.opTimeoutMs ?? CACHE_OP_TIMEOUT_MS;
  const scope = await resolveScope(cfg);
  if (scope === null) return null;
  const cache = await openCache(cfg);
  if (!cache) return null;
  const s = scope;
  // Where this load's stems and index entry live: the shared demo scope for a demo song,
  // else the viewer's. The sweep below always compares against the VIEWER (`s`).
  const keyScope = cfg.shared === true ? DEMO_SCOPE : s;

  return {
    scope: s,
    async get(jobId, stem) {
      if (!JOB_RE.test(jobId) || !STEM_RE.test(stem)) return null;
      const key = keyFor(keyScope, jobId, stem);
      const read = async (): Promise<ArrayBuffer | null | typeof BAD_ENTRY> => {
        try {
          const res = await cache.match(key);
          if (!res) return null;
          const want = Number(res.headers.get(SIZE_HEADER));
          const buf = await res.arrayBuffer();
          if (Number.isInteger(want) && want > 0 && buf.byteLength === want) return buf;
        } catch {
          /* unreadable entry: delete below */
        }
        return BAD_ENTRY;
      };
      // A read that does not settle in time is a miss, NOT a corrupt entry: keep it.
      const got = await withTimeout(read(), opMs, null);
      if (got !== BAD_ENTRY) return got;
      await withTimeout(cache.delete(key), opMs, false);
      return null;
    },
    async put(jobId, stem, bytes) {
      if (!JOB_RE.test(jobId) || !STEM_RE.test(stem) || !(bytes.byteLength > 0)) return false;
      try {
        // `new Response(ArrayBuffer)` copies the bytes (Fetch "extract a body"), so
        // the caller's buffer stays whole for decodeAudioData, which detaches it.
        await cache.put(
          keyFor(keyScope, jobId, stem),
          new Response(bytes, {
            headers: { 'content-type': 'audio/ogg', [SIZE_HEADER]: String(bytes.byteLength) },
          }),
        );
        return true;
      } catch {
        return false; // QuotaExceededError and friends: play from the network copy
      }
    },
    async delete(jobId, stem) {
      if (!JOB_RE.test(jobId) || !STEM_RE.test(stem)) return false;
      try {
        return (await withTimeout(cache.delete(keyFor(keyScope, jobId, stem)), opMs, false)) === true;
      } catch {
        return false;
      }
    },
    async finishOpen(jobId, info = {}) {
      const stored = (await Promise.all((info.stores ?? []).map((p) => p.catch(() => false)))).some(Boolean);
      if (!JOB_RE.test(jobId)) return;
      const t = now();
      const index = await readIndex(cache);
      const id = entryId(keyScope, jobId);
      if (stored || info.hit || index[id]) {
        const prev = index[id];
        const ru = typeof info.retainedUntil === 'number' ? info.retainedUntil : (prev?.retainedUntil ?? null);
        index[id] = { scope: keyScope, jobId, lastOpened: t, retainedUntil: ru };
      }
      // Sweep: retention passed, someone else's scope (the viewer's own songs and demo stay),
      // then LRU over every scope together (Jon: the last 10 songs on this device).
      for (const [k, e] of Object.entries(index)) {
        if ((e.retainedUntil !== null && e.retainedUntil <= t) || (e.scope !== s && e.scope !== DEMO_SCOPE)) delete index[k];
      }
      const kept = Object.values(index).sort((a, b) => b.lastOpened - a.lastOpened);
      for (const e of kept.slice(STEM_CACHE_MAX_JOBS)) delete index[entryId(e.scope, e.jobId)];
      await writeIndex(cache, index);
      // Every stem key not belonging to a kept job goes: the evicted, the expired,
      // the foreign, and orphans from an aborted load or another tab's race.
      await deleteKeys(cache, (p) => {
        const owner = entryOfPath(p);
        return owner === null || !(owner in index);
      });
    },
  };
}

/**
 * A COMPLETE library load (app/history/page.tsx) lists every job the viewer still has. Remove
 * the viewer's cached jobs it does not list (the song expired or was deleted), with their index
 * entries. Other scopes (demo included) are untouched. The caller must pass the full list: never
 * call this on an error, a truncated list or data whose shape is not the expected one. Never rejects.
 */
export async function purgeStemCacheExcept(keepJobIds: readonly string[], cfg: StemCacheConfig): Promise<void> {
  if (!storageOf(cfg)) return;
  const s = await resolveScope(cfg);
  if (s === null || s === DEMO_SCOPE) return;
  const cache = await openCache(cfg);
  if (!cache) return;
  const keep = new Set(keepJobIds);
  try {
    const index = await readIndex(cache);
    let changed = false;
    for (const [k, e] of Object.entries(index)) {
      if (e.scope === s && !keep.has(e.jobId)) {
        delete index[k];
        changed = true;
      }
    }
    if (changed) await writeIndex(cache, index);
    await deleteKeys(cache, (p) => {
      const owner = entryOfPath(p);
      if (owner === null) return false;
      const [scope, jobId] = owner.split('/');
      return scope === s && !keep.has(jobId);
    });
  } catch {
    /* best-effort */
  }
}

/** Remove one job's stems in every scope, and its index entries. Never rejects. */
export async function purgeStemCacheJob(jobId: string, cfg?: StemCacheConfig): Promise<void> {
  if (!JOB_RE.test(jobId)) return;
  const cache = await openCache(cfg);
  if (!cache) return;
  try {
    const index = await readIndex(cache);
    let changed = false;
    for (const [k, e] of Object.entries(index)) {
      if (e.jobId === jobId) {
        delete index[k];
        changed = true;
      }
    }
    if (changed) await writeIndex(cache, index);
    await deleteKeys(cache, (p) => entryOfPath(p)?.split('/')[1] === jobId);
  } catch {
    /* best-effort */
  }
}

/**
 * Record retention ends the client already knows (the library list's server
 * deadlines), so `finishOpen` can sweep a song once its audio is gone even if it
 * is never opened again. A deadline already past purges the job now. Never rejects.
 */
export async function noteStemRetention(
  entries: readonly { readonly jobId: string; readonly retainedUntil: number }[],
  cfg?: StemCacheConfig,
): Promise<void> {
  const cache = await openCache(cfg);
  if (!cache) return;
  try {
    const t = (cfg?.now ?? Date.now)();
    const index = await readIndex(cache);
    const expired: string[] = [];
    let changed = false;
    for (const { jobId, retainedUntil } of entries) {
      if (!Number.isFinite(retainedUntil)) continue;
      for (const e of Object.values(index)) {
        if (e.jobId !== jobId || e.retainedUntil === retainedUntil) continue;
        e.retainedUntil = retainedUntil;
        changed = true;
      }
      if (retainedUntil <= t) expired.push(jobId);
    }
    if (changed) await writeIndex(cache, index);
    for (const jobId of expired) await purgeStemCacheJob(jobId, cfg);
  } catch {
    /* best-effort */
  }
}

/**
 * Delete the whole stem cache (sign-out, account deletion). Runs whatever the
 * flag says, so turning the flag off never strands bytes. Never rejects.
 */
export async function clearStemCache(cfg?: Pick<StemCacheConfig, 'caches'>): Promise<void> {
  try {
    const c = cfg && 'caches' in cfg ? cfg.caches : (globalThis as { caches?: CacheStorage }).caches;
    if (!c || typeof c.delete !== 'function') return;
    await c.delete(STEM_CACHE_NAME);
  } catch {
    /* best-effort */
  }
}
