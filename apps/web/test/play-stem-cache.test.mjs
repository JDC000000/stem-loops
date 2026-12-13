// Run: pnpm test (from apps/web)
//
// Q2: the on-device stem cache (src/lib/play/stem-cache.ts) and its use by the loader
// (src/lib/play/load-stems.ts). `fetch` and the Cache API are fakes; no network, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStems, StemLoadError, MAX_STEM_BYTES } from '../src/lib/play/load-stems.ts';
import {
  STEM_CACHE_ENABLED,
  STEM_CACHE_NAME,
  STEM_CACHE_MAX_JOBS,
  STEM_CACHE_PREFIX,
  DEMO_SCOPE,
  ANON_SCOPE,
  openStemCache,
  purgeStemCacheJob,
  purgeStemCacheExcept,
  noteStemRetention,
  clearStemCache,
  scopeForUser,
} from '../src/lib/play/stem-cache.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const jobN = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JOB = jobN(1);

// ─── a fake Cache API ────────────────────────────────────────────────────────

/** A promise that never settles (a stalled storage backend). */
const NEVER = () => new Promise(() => {});

class FakeCache {
  constructor(storage) {
    this.storage = storage;
    this.entries = new Map(); // absolute url -> { body: Uint8Array, headers: [k, v][] }
  }
  abs(k) {
    return new URL(typeof k === 'string' ? k : k.url, 'https://app.test').href;
  }
  async match(k) {
    this.storage.ops.push(['match', this.abs(k)]);
    if (this.storage.hang.has('match')) return NEVER();
    if (this.storage.matchError) throw this.storage.matchError;
    const e = this.entries.get(this.abs(k));
    return e ? new Response(e.body.slice(), { headers: e.headers }) : undefined;
  }
  async put(k, res) {
    this.storage.ops.push(['put', this.abs(k)]);
    if (this.storage.hang.has('put')) return NEVER();
    const url = this.abs(k);
    if (this.storage.putError && !url.endsWith('/index')) throw this.storage.putError;
    const body = new Uint8Array(await res.arrayBuffer());
    if (this.storage.putDelayMs) await new Promise((r) => setTimeout(r, this.storage.putDelayMs));
    this.entries.set(url, { body, headers: [...res.headers] });
  }
  async delete(k) {
    this.storage.ops.push(['delete', this.abs(k)]);
    if (this.storage.hang.has('delete')) return NEVER();
    return this.entries.delete(this.abs(k));
  }
  async keys() {
    if (this.storage.hang.has('keys')) return NEVER();
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

class FakeCacheStorage {
  constructor(opts = {}) {
    this.caches = new Map();
    this.ops = [];
    this.openError = opts.openError ?? null;
    this.putError = opts.putError ?? null;
    this.matchError = opts.matchError ?? null;
    this.putDelayMs = opts.putDelayMs ?? 0;
    /** Cache API calls that never settle: any of 'open', 'match', 'put', 'keys', 'delete'. */
    this.hang = new Set(opts.hang ?? []);
  }
  async open(name) {
    this.ops.push(['open', name]);
    if (this.hang.has('open')) return NEVER();
    if (this.openError) throw this.openError;
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache(this));
    return this.caches.get(name);
  }
  async delete(name) {
    this.ops.push(['deleteCache', name]);
    return this.caches.delete(name);
  }
  get cache() {
    return this.caches.get(STEM_CACHE_NAME);
  }
  /** Stem keys present, as `<scope>/<job>/<stem>` paths. */
  stemKeys() {
    const c = this.cache;
    if (!c) return [];
    return [...c.entries.keys()]
      .map((u) => new URL(u).pathname)
      .filter((p) => p !== `${STEM_CACHE_PREFIX}/index`)
      .map((p) => p.slice(STEM_CACHE_PREFIX.length + 1))
      .sort();
  }
  async index() {
    const c = this.cache;
    const e = c?.entries.get(`https://app.test${STEM_CACHE_PREFIX}/index`);
    return e ? JSON.parse(new TextDecoder().decode(e.body)) : {};
  }
}

// ─── a fake fetch, same shape as test/play-load-stems.test.mjs ──────────────

const bytesFor = (s, job = JOB) => {
  const b = new Uint8Array(1000);
  b[0] = PLAYABLE_STEMS.indexOf(s) + 1;
  b[1] = Number(job.slice(-2));
  return b.buffer;
};
const manifest = (stems, extra = {}) => ({
  stems: stems.map((s) => ({ stem: s, signed_url: `https://r2.example/${s}.opus` })),
  expected: [...PLAYABLE_STEMS],
  complete: stems.length === 6,
  state: stems.length === 6 ? 'ready' : 'partial',
  expires_in_sec: 900,
  ...extra,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeFetch({ job = JOB, man = () => json(manifest(PLAYABLE_STEMS)), stem } = {}) {
  const calls = { manifest: 0, stems: [] };
  const fn = async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    url = String(url);
    if (url.endsWith('/stems')) {
      calls.manifest += 1;
      return man(calls.manifest);
    }
    const name = new URL(url).pathname.slice(1).replace('.opus', '');
    calls.stems.push(name);
    if (stem) return stem(name, init);
    const b = bytesFor(name, job);
    return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
  };
  return { fn, calls };
}

const cfg = (storage, scope = 'u-aaaa', extra = {}) => ({ caches: storage, scope: () => scope, ...extra });
const load = (job, f, storage, scope, extra = {}) =>
  loadStems(job, { fetch: f.fn, retryBaseMs: 1, cache: storage === null ? null : cfg(storage, scope, extra.cache), ...extra.opts });
const same = (a, b) => assert.deepEqual(new Uint8Array(a), new Uint8Array(b));

// ─── the rules ───────────────────────────────────────────────────────────────

test('stem cache: the flag ships on and the cache name/limits are Jon\'s', () => {
  assert.equal(STEM_CACHE_ENABLED, true);
  assert.equal(STEM_CACHE_NAME, 'sl-stems-v1');
  assert.equal(STEM_CACHE_MAX_JOBS, 10);
});

test('miss: downloads as today, stores a copy of each complete stem under a synthetic key (never the signed URL)', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch();
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.deepEqual(f.calls.stems.sort(), [...PLAYABLE_STEMS].sort());
  assert.deepEqual(storage.stemKeys(), PLAYABLE_STEMS.map((s) => `u-aaaa/${JOB}/${s}`).sort());
  for (const u of storage.cache.entries.keys()) assert.doesNotMatch(u, /r2\.example|signed|\?/);
  const idx = await storage.index();
  assert.deepEqual(Object.keys(idx), [`u-aaaa/${JOB}`]);
});

test('hit: a second open makes 0 stem downloads, still fetches the manifest, and gets the same bytes', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const f2 = makeFetch();
  const r = await load(JOB, f2, storage, 'u-aaaa');
  assert.equal(f2.calls.manifest, 1, 'the manifest is the access check and must always be fetched');
  assert.deepEqual(f2.calls.stems, []);
  assert.equal(r.sources.length, 6);
  for (const s of r.sources) same(s.bytes, bytesFor(s.name));
});

test('hit is only for stems the manifest lists now: an unlisted cached stem is not served', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const f2 = makeFetch({ man: () => json(manifest(['drums', 'bass'])) });
  const r = await load(JOB, f2, storage, 'u-aaaa');
  assert.deepEqual(r.sources.map((s) => s.name), ['drums', 'bass']);
  assert.deepEqual(r.missing, ['guitar', 'keys', 'vocals', 'other']);
});

test('a short body (Content-Length larger than what arrived) is played but never stored', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch({
    stem: (name) => {
      const b = bytesFor(name);
      // declares 2000, sends 1000: the loader hands back the 1000 it got (today's behaviour)
      return new Response(b, { status: 200, headers: { 'content-length': name === 'bass' ? '2000' : String(b.byteLength) } });
    },
  });
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6, 'today the short stem still plays');
  assert.ok(!storage.stemKeys().includes(`u-aaaa/${JOB}/bass`), 'a short body was cached');
  assert.equal(storage.stemKeys().length, 5);
});

test('a short body without a readable stream (arrayBuffer path) is not stored either', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch({
    stem: (name) => {
      const b = bytesFor(name);
      return { status: 200, ok: true, headers: new Headers({ 'content-length': name === 'keys' ? '5000' : '1000' }), body: null, arrayBuffer: async () => b };
    },
  });
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.ok(!storage.stemKeys().includes(`u-aaaa/${JOB}/keys`));
  assert.equal(storage.stemKeys().length, 5);
});

test('a non-200 OK (206 partial content) is never stored', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch({
    stem: (name) => {
      const b = bytesFor(name);
      return new Response(b, { status: name === 'vocals' ? 206 : 200, headers: { 'content-length': String(b.byteLength) } });
    },
  });
  await load(JOB, f, storage, 'u-aaaa');
  assert.ok(!storage.stemKeys().includes(`u-aaaa/${JOB}/vocals`));
  assert.equal(storage.stemKeys().length, 5);
});

test('an aborted load stores nothing for the stem in flight and throws ABORTED as today', async () => {
  const storage = new FakeCacheStorage();
  const ctl = new AbortController();
  const f = makeFetch({
    stem: (name) => {
      const b = bytesFor(name);
      if (name === 'drums') {
        // the body arrives, then the caller aborts before the read finishes
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(b));
            ctl.abort();
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-length': String(b.byteLength) } });
      }
      return new Promise(() => {}); // the rest never answer; abort ends the load
    },
  });
  await assert.rejects(load(JOB, f, storage, 'u-aaaa', { opts: { signal: ctl.signal } }), (e) => e instanceof StemLoadError && e.code === 'ABORTED');
  await new Promise((r) => setTimeout(r, 20)); // a store started in error would have landed by now
  assert.deepEqual(storage.stemKeys(), []);
});

test('a failed download (404) is not stored, and a 500 retried to success stores the good body only', async () => {
  const storage = new FakeCacheStorage();
  let n = 0;
  const f = makeFetch({
    stem: (name) => {
      if (name === 'keys') return new Response('nope', { status: 404 });
      if (name === 'other' && n++ === 0) return new Response('busy', { status: 503 });
      const b = bytesFor(name);
      return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
    },
  });
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.deepEqual(r.missing, ['keys']);
  assert.ok(!storage.stemKeys().includes(`u-aaaa/${JOB}/keys`));
  assert.ok(storage.stemKeys().includes(`u-aaaa/${JOB}/other`));
  const c = storage.cache.entries.get(`https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/other`);
  same(c.body.buffer, bytesFor('other'));
});

test('corrupt entry: a cached stem whose size does not match is deleted and re-downloaded (and re-stored)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const key = `https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/guitar`;
  const e = storage.cache.entries.get(key);
  storage.cache.entries.set(key, { body: e.body.slice(0, 10), headers: e.headers }); // truncated on disk
  const f2 = makeFetch();
  const r = await load(JOB, f2, storage, 'u-aaaa');
  assert.deepEqual(f2.calls.stems, ['guitar']);
  same(r.sources.find((s) => s.name === 'guitar').bytes, bytesFor('guitar'));
  assert.ok(storage.ops.some(([op, u]) => op === 'delete' && u === key));
  assert.equal(storage.cache.entries.get(key).body.byteLength, 1000, 'the fresh copy replaced the bad one');
});

test('corrupt entry: a cached stem with no size header is treated as a miss', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const key = `https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/drums`;
  const e = storage.cache.entries.get(key);
  storage.cache.entries.set(key, { body: e.body, headers: [['content-type', 'audio/ogg']] });
  const f2 = makeFetch();
  await load(JOB, f2, storage, 'u-aaaa');
  assert.deepEqual(f2.calls.stems, ['drums']);
});

test('a cache read that throws falls back to the network silently', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  storage.matchError = new Error('disk gone');
  const f2 = makeFetch();
  const r = await load(JOB, f2, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.equal(f2.calls.stems.length, 6);
});

test('QuotaExceededError on store: the load plays from the network copy, nothing stored, no throw', async () => {
  const storage = new FakeCacheStorage({ putError: new DOMException('full', 'QuotaExceededError') });
  const f = makeFetch();
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.equal(r.refreshFailure, null);
  assert.deepEqual(storage.stemKeys(), []);
  assert.deepEqual(await storage.index(), {}, 'a song with nothing stored was recorded (it would take an LRU slot)');
  const h = await openStemCache(cfg(storage));
  assert.equal(await h.put(JOB, 'drums', bytesFor('drums')), false, 'put must resolve false, never reject');
});

test('slow stores: the load resolves only after every copy is written (the byte copies are released before decode)', async () => {
  const storage = new FakeCacheStorage({ putDelayMs: 30 });
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  assert.equal(storage.stemKeys().length, 6);
  assert.deepEqual(Object.keys(await storage.index()), [`u-aaaa/${JOB}`]);
});

test('caches.open refusing (private mode) falls back to the network path', async () => {
  const storage = new FakeCacheStorage({ openError: new DOMException('no', 'SecurityError') });
  const f = makeFetch();
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.equal(f.calls.stems.length, 6);
  assert.equal(await openStemCache(cfg(storage)), null);
  await purgeStemCacheJob(JOB, cfg(storage));
  await noteStemRetention([{ jobId: JOB, retainedUntil: 1 }], cfg(storage));
});

test('no `caches` at all: the loader works exactly as without a cache', async () => {
  const f = makeFetch();
  const r = await loadStems(JOB, { fetch: f.fn, cache: { caches: undefined, scope: () => 'u-aaaa' } });
  assert.equal(r.sources.length, 6);
  // and the global default (node has no `caches`)
  assert.equal(globalThis.caches, undefined);
  const r2 = await loadStems(JOB, { fetch: makeFetch().fn, cache: { scope: () => 'u-aaaa' } });
  assert.equal(r2.sources.length, 6);
  assert.equal(await openStemCache({ scope: () => 'u-aaaa' }), null);
});

test('flag off: zero cache reads and writes (open, purge, retention notes)', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch();
  const r = await loadStems(JOB, { fetch: f.fn, cache: cfg(storage, 'u-aaaa', { enabled: false }) });
  assert.equal(r.sources.length, 6);
  const f404 = makeFetch({ man: () => json({ error_code: 'NOT_FOUND' }, 404) });
  await assert.rejects(loadStems(JOB, { fetch: f404.fn, cache: cfg(storage, 'u-aaaa', { enabled: false }) }));
  await purgeStemCacheJob(JOB, { caches: storage, enabled: false });
  await noteStemRetention([{ jobId: JOB, retainedUntil: 1 }], { caches: storage, enabled: false });
  assert.equal(await openStemCache(cfg(storage, 'u-aaaa', { enabled: false })), null);
  assert.deepEqual(storage.ops, [], 'the Cache API was touched with the flag off');
});

test('no cache option: the Cache API is never touched (existing callers unchanged)', async () => {
  const storage = new FakeCacheStorage();
  const prev = globalThis.caches;
  globalThis.caches = storage;
  try {
    await loadStems(JOB, { fetch: makeFetch().fn });
  } finally {
    if (prev === undefined) delete globalThis.caches; else globalThis.caches = prev;
  }
  assert.deepEqual(storage.ops, []);
});

test('LRU: opening an 11th song evicts the least recently opened WHOLE song, and only it', async () => {
  const storage = new FakeCacheStorage();
  let t = 1_000_000;
  const now = () => t;
  for (let i = 1; i <= 10; i += 1) {
    t += 1000;
    await load(jobN(i), makeFetch({ job: jobN(i) }), storage, 'u-aaaa', { cache: { now } });
  }
  // re-open song 1, so song 2 becomes the oldest
  t += 1000;
  const again = makeFetch({ job: jobN(1) });
  await load(jobN(1), again, storage, 'u-aaaa', { cache: { now } });
  assert.deepEqual(again.calls.stems, []);
  t += 1000;
  await load(jobN(11), makeFetch({ job: jobN(11) }), storage, 'u-aaaa', { cache: { now } });
  const jobs = new Set(storage.stemKeys().map((k) => k.split('/')[1]));
  assert.equal(jobs.size, 10);
  assert.ok(!jobs.has(jobN(2)), 'the oldest song survived');
  assert.ok(jobs.has(jobN(1)) && jobs.has(jobN(11)) && jobs.has(jobN(3)));
  for (const j of jobs) assert.equal(storage.stemKeys().filter((k) => k.split('/')[1] === j).length, 6, `song ${j} was cut partially`);
  assert.equal(Object.keys(await storage.index()).length, 10);
});

for (const [label, status] of [['404 (deleted / not yours)', 404], ['410 (gone)', 410], ['403 (forbidden)', 403]]) {
  test(`manifest ${label}: the job's cached stems are purged and the load throws exactly as without a cache`, async () => {
    const storage = new FakeCacheStorage();
    await load(JOB, makeFetch(), storage, 'u-aaaa');
    await load(jobN(2), makeFetch({ job: jobN(2) }), storage, 'u-aaaa');
    const f = makeFetch({ man: () => json({ error_code: 'NOT_FOUND' }, status) });
    let got;
    try {
      await load(JOB, f, storage, 'u-aaaa');
    } catch (e) {
      got = e;
    }
    let want;
    try {
      await loadStems(JOB, { fetch: makeFetch({ man: () => json({ error_code: 'NOT_FOUND' }, status) }).fn });
    } catch (e) {
      want = e;
    }
    assert.ok(got instanceof StemLoadError);
    assert.deepEqual([got.code, got.status, got.message], [want.code, want.status, want.message]);
    assert.deepEqual(f.calls.stems, []);
    assert.ok(!storage.stemKeys().some((k) => k.includes(JOB)), 'the gone job still has cached audio');
    assert.equal(storage.stemKeys().length, 6, 'another song was purged');
    assert.deepEqual(Object.keys(await storage.index()), [`u-aaaa/${jobN(2)}`]);
  });
}

test('manifest 429 / 5xx / network: nothing is purged (a transient fault is not a deletion)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  for (const man of [() => json({}, 429), () => json({}, 502), () => { throw new TypeError('offline'); }]) {
    await assert.rejects(load(JOB, makeFetch({ man }), storage, 'u-aaaa'));
  }
  assert.equal(storage.stemKeys().length, 6);
});

test('manifest listing no stems (unavailable / encode_failed) purges the job', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const r = await load(JOB, makeFetch({ man: () => json(manifest([], { state: 'unavailable' })) }), storage, 'u-aaaa');
  assert.equal(r.sources.length, 0);
  assert.deepEqual(storage.stemKeys(), []);
});

test('a refresh that answers 404 mid-load (job deleted while loading) purges the job instead of recording it', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch({
    man: (n) => (n === 1 ? json(manifest(PLAYABLE_STEMS)) : json({ error_code: 'NOT_FOUND' }, 404)),
    stem: (name) => {
      if (name === 'drums') return new Response('', { status: 403 });
      const b = bytesFor(name);
      return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
    },
  });
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.refreshFailure.code, 'NOT_FOUND');
  assert.deepEqual(storage.stemKeys(), []);
  assert.deepEqual(await storage.index(), {});
});

test('scope isolation: user B on the same device never reads user A\'s copies, and B\'s load sweeps A\'s scope', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  assert.equal(storage.stemKeys().length, 6);
  const fb = makeFetch();
  await load(JOB, fb, storage, 'u-bbbb');
  assert.equal(fb.calls.stems.length, 6, 'B was served A\'s cached audio');
  assert.ok(storage.stemKeys().every((k) => k.startsWith('u-bbbb/')), 'A\'s copies survived B\'s load');
  assert.deepEqual(Object.keys(await storage.index()), [`u-bbbb/${JOB}`]);
});

test('scope: demo copies are shared and survive another scope\'s load; a bad or unknown scope disables the cache', async () => {
  const storage = new FakeCacheStorage();
  await load(jobN(7), makeFetch({ job: jobN(7) }), storage, DEMO_SCOPE);
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  assert.equal(storage.stemKeys().filter((k) => k.startsWith('demo/')).length, 6);
  const fd = makeFetch({ job: jobN(7) });
  await load(jobN(7), fd, storage, DEMO_SCOPE);
  assert.deepEqual(fd.calls.stems, []);
  for (const bad of [null, '', '../x', 'U-CAPS', 'a/b']) {
    const s2 = new FakeCacheStorage();
    const f = makeFetch();
    await load(JOB, f, s2, bad);
    assert.deepEqual(s2.ops, [], `scope ${JSON.stringify(bad)} touched the cache`);
  }
});

test('scope: a scope that never resolves times out to no cache, without holding the load', async () => {
  const storage = new FakeCacheStorage();
  const f = makeFetch();
  const r = await loadStems(JOB, { fetch: f.fn, cache: { caches: storage, scope: () => new Promise(() => {}), scopeTimeoutMs: 20 } });
  assert.equal(r.sources.length, 6);
  assert.deepEqual(storage.ops, []);
});

test('scopeForUser: anon when signed out, a hash (not the id) when signed in, distinct per user', async () => {
  assert.equal(await scopeForUser(null), ANON_SCOPE);
  const a = await scopeForUser('11111111-aaaa-4aaa-8aaa-111111111111');
  const b = await scopeForUser('22222222-bbbb-4bbb-8bbb-222222222222');
  assert.match(a, /^u-[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.ok(!a.includes('1111'));
  assert.equal(a, await scopeForUser('11111111-aaaa-4aaa-8aaa-111111111111'));
});

test('retention: an entry whose known retention end has passed is swept at the next load', async () => {
  const storage = new FakeCacheStorage();
  let t = 5_000_000;
  const now = () => t;
  await load(jobN(3), makeFetch({ job: jobN(3) }), storage, 'u-aaaa', { cache: { now } });
  await noteStemRetention([{ jobId: jobN(3), retainedUntil: t + 60_000 }], { caches: storage, now });
  assert.equal(storage.stemKeys().length, 6, 'a future deadline must not purge');
  t += 61_000;
  await load(JOB, makeFetch(), storage, 'u-aaaa', { cache: { now } });
  assert.ok(!storage.stemKeys().some((k) => k.includes(jobN(3))), 'the expired song is still cached');
  assert.equal(storage.stemKeys().length, 6);
});

test('retention: a deadline already past purges at once; the route TTL below the presign cap records the end', async () => {
  const storage = new FakeCacheStorage();
  let t = 9_000_000;
  const now = () => t;
  await load(jobN(4), makeFetch({ job: jobN(4) }), storage, 'u-aaaa', { cache: { now } });
  await noteStemRetention([{ jobId: jobN(4), retainedUntil: t - 1 }], { caches: storage, now });
  assert.deepEqual(storage.stemKeys(), []);
  // expires_in_sec 120 < 900: the job is deleted in 120 s, so that is recorded
  const f = makeFetch({ man: () => json(manifest(PLAYABLE_STEMS, { expires_in_sec: 120 })) });
  await loadStems(JOB, { fetch: f.fn, now, cache: cfg(storage, 'u-aaaa', { now }) });
  const idx = await storage.index();
  assert.equal(idx[`u-aaaa/${JOB}`].retainedUntil, t + 120_000);
  const f900 = makeFetch();
  await loadStems(jobN(5), { fetch: makeFetch({ job: jobN(5) }).fn, now, cache: cfg(storage, 'u-aaaa', { now }) });
  assert.equal((await storage.index())[`u-aaaa/${jobN(5)}`].retainedUntil, null, 'a 900 s TTL says nothing about retention');
  void f900;
});

test('orphans: stem keys with no index entry (an aborted load, another tab) are swept at the next load', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const c = storage.cache;
  c.entries.set(`https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${jobN(9)}/drums`, { body: new Uint8Array(4), headers: [['x-sl-size', '4']] });
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  assert.ok(!storage.stemKeys().some((k) => k.includes(jobN(9))));
});

test('a corrupt index is ignored (treated as empty), never thrown', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  storage.cache.entries.set(`https://app.test${STEM_CACHE_PREFIX}/index`, { body: new TextEncoder().encode('{not json'), headers: [] });
  const r = await load(jobN(2), makeFetch({ job: jobN(2) }), storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.deepEqual(Object.keys(await storage.index()), [`u-aaaa/${jobN(2)}`]);
});

test('progress: 0 after the manifest, then 1..6 as bytes arrive (download), and again on a cache hit', async () => {
  for (const pass of ['download', 'hit']) {
    const storage = pass === 'hit' ? new FakeCacheStorage() : null;
    if (storage) await load(JOB, makeFetch(), storage, 'u-aaaa');
    const seen = [];
    await loadStems(JOB, { fetch: makeFetch().fn, cache: storage ? cfg(storage) : null, onProgress: (n, total) => seen.push([n, total]) });
    assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6].map((n) => [n, 6]), pass);
  }
});

test('progress: total is what the manifest lists; a missing stem is never counted; a throwing callback is ignored', async () => {
  const seen = [];
  const f = makeFetch({
    man: () => json(manifest(['drums', 'bass', 'vocals'])),
    stem: (name) => (name === 'bass' ? new Response('x', { status: 404 }) : new Response(bytesFor(name), { status: 200 })),
  });
  const r = await loadStems(JOB, { fetch: f.fn, onProgress: (n, t) => { seen.push([n, t]); throw new Error('ui bug'); } });
  assert.equal(r.sources.length, 2);
  assert.deepEqual(seen, [[0, 3], [1, 3], [2, 3]]);
});

test('a cached entry larger than the stem cap is never served', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const key = `https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/bass`;
  const big = new Uint8Array(MAX_STEM_BYTES + 1);
  storage.cache.entries.set(key, { body: big, headers: [['x-sl-size', String(big.byteLength)]] });
  const f2 = makeFetch();
  await load(JOB, f2, storage, 'u-aaaa');
  assert.deepEqual(f2.calls.stems, ['bass']);
});

test('purgeStemCacheJob removes one job in every scope and nothing else', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, DEMO_SCOPE);
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  await load(jobN(2), makeFetch({ job: jobN(2) }), storage, 'u-aaaa');
  await purgeStemCacheJob(JOB, { caches: storage });
  assert.ok(storage.stemKeys().every((k) => k.includes(jobN(2))));
  assert.equal(storage.stemKeys().length, 6);
});

// ─── the wipe hooks ──────────────────────────────────────────────────────────

test('clearStemCache deletes the whole cache, also with the flag off, and never rejects', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  await clearStemCache({ caches: storage });
  assert.equal(storage.caches.has(STEM_CACHE_NAME), false);
  await clearStemCache({ caches: undefined });
  await clearStemCache({ caches: { delete: async () => { throw new Error('blocked'); } } });
});

async function runForgetLocalUserState(storage) {
  const { buildModuleGraph } = await import('./helpers/module-graph.mjs');
  const graph = buildModuleGraph({ name: 'stem-cache-forget', entries: ['lib/forget-local-state.ts'] });
  const mod = await import(graph.url('lib/forget-local-state.ts'));
  const store = new Map();
  const localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const prevW = globalThis.window;
  const prevC = globalThis.caches;
  globalThis.window = { localStorage };
  globalThis.caches = storage;
  try {
    assert.equal(mod.forgetLocalUserState(), undefined, 'must stay synchronous: a return value could read as preventDefault');
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    if (prevW === undefined) delete globalThis.window; else globalThis.window = prevW;
    if (prevC === undefined) delete globalThis.caches; else globalThis.caches = prevC;
  }
}

test('sign-out wipe: forgetLocalUserState (the Sign out form\'s onSubmit) deletes the stem cache', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  await runForgetLocalUserState(storage);
  assert.equal(storage.caches.has(STEM_CACHE_NAME), false, 'cached audio survived sign-out');
  assert.match(read('src/components/AccountActions.tsx'), /onSubmit=\{forgetLocalUserState\}/);
});

test('account-delete wipe: DeleteAccountForm runs the same forgetLocalUserState after a 204, which deletes the stem cache', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  await runForgetLocalUserState(storage);
  assert.equal(storage.caches.has(STEM_CACHE_NAME), false);
  const form = read('src/components/DeleteAccountForm.tsx');
  assert.match(form, /res\.status !== 204[\s\S]*return;[\s\S]*forgetLocalUserState\(\);/, 'the success path no longer runs the shared clear');
  assert.match(read('src/lib/forget-local-state.ts'), /void clearStemCache\(\);/);
});

test('forgetLocalUserState with no Cache API (node, old Safari) does not throw', async () => {
  await runForgetLocalUserState(undefined);
});

// ─── the wiring ──────────────────────────────────────────────────────────────

test('Player passes a cache scope and a progress callback, and the loading phase carries loaded/total', () => {
  const src = read('src/components/play/Player.tsx');
  assert.match(src, /cache: \{ scope: \(\) => playerStemCacheScope\(\), shared: isDemo \}/);
  assert.match(src, /onProgress: \(n, total\) => \{\s*if \(!cancelled\) setPhase\(\{ kind: 'loading', loaded: n, total \}\);/);
  assert.match(src, /\{ readonly kind: 'loading'; readonly loaded: number; readonly total: number \}/);
});

test('LibraryList: retention notes come only from library rows with a server deadline', async () => {
  const { buildModuleGraph } = await import('./helpers/module-graph.mjs');
  const graph = buildModuleGraph({ name: 'stem-cache-library', entries: ['components/library/LibraryList.tsx'] });
  const mod = await import(graph.url('components/library/LibraryList.tsx'));
  const row = (o) => ({ key: 'k', id: JOB, entryId: null, label: 'x', meta: null, createdAtMs: 1, expiresAtMs: 99, source: 'library', isDemo: false, thumbUrl: null, state: 'ready', isUpload: false, ...o });
  assert.deepEqual(
    mod.retentionNotes([row({}), row({ id: jobN(2), source: 'browser' }), row({ id: null, entryId: 'e', expiresAtMs: null, source: 'entry' }), row({ id: jobN(3), expiresAtMs: null })]),
    [{ jobId: JOB, retainedUntil: 99 }],
  );
  assert.match(read('src/components/library/LibraryList.tsx'), /void noteStemRetention\(retentionNotes\(songs\)\);/);
});

// ─── R1 (review of #920): the scope module, stalled storage, demo vs viewer, rules ──────

const SCOPE_GRAPH = (await import('./helpers/module-graph.mjs')).buildModuleGraph({
  name: 'stem-cache-scope',
  entries: ['lib/play/stem-cache-scope.ts'],
  overrides: { 'lib/auth/supabase.ts': 'export const createBrowserClient = () => globalThis.__slScopeAuth();' },
});
const scopeMod = await import(SCOPE_GRAPH.url('lib/play/stem-cache-scope.ts'));

/** Run `fn` with createBrowserClient() answering through `client` (a function), counting getSession calls. */
async function withAuth(session, fn) {
  const calls = { client: 0, getSession: 0 };
  globalThis.__slScopeAuth = () => {
    calls.client += 1;
    if (session === 'client-throws') throw new Error('no env');
    return {
      auth: {
        getSession: async () => {
          calls.getSession += 1;
          if (session === 'rejects') throw new Error('storage blocked');
          return { data: { session: session ? { user: { id: session } } : null } };
        },
      },
    };
  };
  try {
    return await fn(calls);
  } finally {
    delete globalThis.__slScopeAuth;
  }
}

test('playerStemCacheScope (real module, auth stubbed): demo is "demo" without reading the session', async () => {
  await withAuth('11111111-aaaa-4aaa-8aaa-111111111111', async (calls) => {
    assert.equal(await scopeMod.playerStemCacheScope(true), DEMO_SCOPE);
    assert.deepEqual(calls, { client: 0, getSession: 0 });
  });
});

test('playerStemCacheScope: a session gives the hashed user scope; the default (Player) is the viewer, not demo', async () => {
  const id = '11111111-aaaa-4aaa-8aaa-111111111111';
  await withAuth(id, async (calls) => {
    const want = await scopeForUser(id);
    assert.match(want, /^u-[0-9a-f]{32}$/);
    assert.equal(await scopeMod.playerStemCacheScope(false), want);
    assert.equal(await scopeMod.playerStemCacheScope(), want);
    assert.equal(calls.getSession, 2);
  });
  await withAuth('22222222-bbbb-4bbb-8bbb-222222222222', async () => {
    assert.notEqual(await scopeMod.playerStemCacheScope(), await scopeForUser(id), 'two users share a scope');
  });
});

test('playerStemCacheScope: no session gives anon', async () => {
  await withAuth(null, async () => {
    assert.equal(await scopeMod.playerStemCacheScope(false), ANON_SCOPE);
  });
});

test('playerStemCacheScope: getSession rejecting, or createBrowserClient throwing, gives null (that load does not cache)', async () => {
  await withAuth('rejects', async (calls) => {
    assert.equal(await scopeMod.playerStemCacheScope(false), null);
    assert.equal(calls.getSession, 1);
  });
  await withAuth('client-throws', async (calls) => {
    assert.equal(await scopeMod.playerStemCacheScope(false), null);
    assert.equal(calls.client, 1);
  });
});

/** What a load produced, comparable across a cached and a cache-less run. */
async function outcome(run) {
  try {
    const r = await run();
    return {
      ok: true,
      sources: r.sources.map((x) => [x.name, [...new Uint8Array(x.bytes)].join(',')]),
      missing: [...r.missing],
      refreshFailure: r.refreshFailure ? [r.refreshFailure.code, r.refreshFailure.status] : null,
    };
  } catch (e) {
    return { ok: false, err: [e?.constructor?.name, e.code, e.status, e.message] };
  }
}
/** A load that has not settled within `ms` counts as HUNG. */
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r('HUNG'), ms))]);
const FAST = { opTimeoutMs: 30, tailTimeoutMs: 60, scopeTimeoutMs: 30 };

for (const op of ['open', 'match', 'put', 'keys']) {
  test(`stalled storage: a Cache API ${op}() that never settles still loads exactly like a cache-less load`, async () => {
    const storage = new FakeCacheStorage();
    await load(JOB, makeFetch(), storage, 'u-aaaa'); // warm: 6 stems + index
    storage.hang.add(op);
    const f = makeFetch();
    const got = await within(outcome(() => load(JOB, f, storage, 'u-aaaa', { cache: FAST })), 1500);
    const f0 = makeFetch();
    const want = await outcome(() => loadStems(JOB, { fetch: f0.fn, retryBaseMs: 1 }));
    assert.notEqual(got, 'HUNG', `${op} hung the load`);
    assert.deepEqual(got, want);
    if (op === 'match') {
      // a timed-out read is a miss, never a corrupt entry: nothing deleted
      assert.ok(!storage.ops.some(([o]) => o === 'delete'), 'a slow entry was deleted');
      assert.equal(storage.stemKeys().length, 6);
    }
  });
}

test('stalled storage: a corrupt entry whose delete() never settles is still a miss, and the load completes as today', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  storage.cache.entries.set(`https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/bass`, { body: new Uint8Array(3), headers: [['x-sl-size', '1000']] });
  storage.hang.add('delete');
  const f = makeFetch();
  const got = await within(outcome(() => load(JOB, f, storage, 'u-aaaa', { cache: FAST })), 1500);
  const want = await outcome(() => loadStems(JOB, { fetch: makeFetch().fn, retryBaseMs: 1 }));
  assert.notEqual(got, 'HUNG', 'a hung delete of a corrupt entry hung the load');
  assert.deepEqual(got, want);
  assert.deepEqual(f.calls.stems, ['bass']);
});

test('stalled storage on a cold cache: a put() that never settles does not hold the load', async () => {
  const storage = new FakeCacheStorage({ hang: ['put'] });
  const f = makeFetch();
  const got = await within(outcome(() => load(JOB, f, storage, 'u-aaaa', { cache: FAST })), 1500);
  const want = await outcome(() => loadStems(JOB, { fetch: makeFetch().fn, retryBaseMs: 1 }));
  assert.notEqual(got, 'HUNG');
  assert.deepEqual(got, want);
  assert.equal(f.calls.stems.length, 6);
});

test('stalled storage: manifest 404 with keys() never settling still throws NOT_FOUND exactly as today', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  storage.hang.add('keys');
  const man = () => json({ error_code: 'NOT_FOUND' }, 404);
  const got = await within(outcome(() => load(JOB, makeFetch({ man }), storage, 'u-aaaa', { cache: FAST })), 1500);
  const want = await outcome(() => loadStems(JOB, { fetch: makeFetch({ man }).fn, retryBaseMs: 1 }));
  assert.notEqual(got, 'HUNG');
  assert.equal(want.ok, false);
  assert.equal(want.err[1], 'NOT_FOUND');
  assert.deepEqual(got, want);
});

test('stalled storage: the timeouts default to 2 s per Cache API step and 5 s for the end of a load', async () => {
  const sc = await import('../src/lib/play/stem-cache.ts');
  assert.equal(sc.CACHE_OP_TIMEOUT_MS, 2000);
  assert.equal(sc.CACHE_TAIL_TIMEOUT_MS, 5000);
});

// B3: a demo song is keyed under the shared scope, but the viewer is still the viewer.
const demoCfg = (storage, viewer, extra = {}) => ({ caches: storage, scope: () => viewer, shared: true, ...extra });

test('demo open by a signed-in user keeps that user\'s cached songs (24 keys), and a re-open downloads 0', async () => {
  const storage = new FakeCacheStorage();
  for (const n of [1, 2, 3]) await load(jobN(n), makeFetch({ job: jobN(n) }), storage, 'u-aaaa');
  const DEMO = jobN(70);
  await loadStems(DEMO, { fetch: makeFetch({ job: DEMO }).fn, retryBaseMs: 1, cache: demoCfg(storage, 'u-aaaa') });
  assert.equal(storage.stemKeys().length, 24);
  assert.equal(storage.stemKeys().filter((k) => k.startsWith(`demo/${DEMO}/`)).length, 6, 'demo stems are not under the shared scope');
  const again = makeFetch({ job: jobN(1) });
  await load(jobN(1), again, storage, 'u-aaaa');
  assert.deepEqual(again.calls.stems, [], 'the user\'s own song was evicted by a demo open');
  const d2 = makeFetch({ job: DEMO });
  await loadStems(DEMO, { fetch: d2.fn, retryBaseMs: 1, cache: demoCfg(storage, ANON_SCOPE) });
  assert.deepEqual(d2.calls.stems, [], 'demo copies are shared across viewers');
});

test('demo open by another user (u-bbbb) still sweeps u-aaaa (the sign-out backstop holds on demo opens)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const DEMO = jobN(70);
  await loadStems(DEMO, { fetch: makeFetch({ job: DEMO }).fn, retryBaseMs: 1, cache: demoCfg(storage, 'u-bbbb') });
  assert.ok(!storage.stemKeys().some((k) => k.startsWith('u-aaaa/')), 'u-aaaa survived u-bbbb\'s demo open');
  assert.deepEqual(Object.keys(await storage.index()), [`demo/${DEMO}`]);
});

// B4: the cache rules each pinned.
test('retention: a noted deadline survives a re-open whose TTL says nothing, and the sweep fires after it (F15)', async () => {
  const storage = new FakeCacheStorage();
  let t = 7_000_000;
  const now = () => t;
  await load(jobN(3), makeFetch({ job: jobN(3) }), storage, 'u-aaaa', { cache: { now } });
  await noteStemRetention([{ jobId: jobN(3), retainedUntil: t + 60_000 }], { caches: storage, now });
  t += 1000;
  await load(jobN(3), makeFetch({ job: jobN(3) }), storage, 'u-aaaa', { cache: { now } }); // 900 s TTL
  assert.equal((await storage.index())[`u-aaaa/${jobN(3)}`].retainedUntil, 7_060_000);
  t += 60_000;
  await load(JOB, makeFetch(), storage, 'u-aaaa', { cache: { now } });
  assert.ok(!storage.stemKeys().some((k) => k.includes(jobN(3))), 'the expired song is still cached');
});

test('retention: noting one job\'s deadline leaves every other job\'s retainedUntil alone (F21)', async () => {
  const storage = new FakeCacheStorage();
  await load(jobN(1), makeFetch({ job: jobN(1) }), storage, 'u-aaaa');
  await load(jobN(2), makeFetch({ job: jobN(2) }), storage, 'u-aaaa');
  await noteStemRetention([{ jobId: jobN(1), retainedUntil: Date.now() + 3_600_000 }], { caches: storage });
  const idx = await storage.index();
  assert.equal(typeof idx[`u-aaaa/${jobN(1)}`].retainedUntil, 'number');
  assert.equal(idx[`u-aaaa/${jobN(2)}`].retainedUntil, null);
});

for (const status of [429, 503]) {
  test(`a refresh answering ${status} mid-load purges nothing (F5): the job's keys and index entry remain`, async () => {
    const storage = new FakeCacheStorage();
    const five = PLAYABLE_STEMS.filter((x) => x !== 'other');
    await load(JOB, makeFetch({ man: () => json(manifest(five)) }), storage, 'u-aaaa');
    assert.equal(storage.stemKeys().length, 5);
    const f = makeFetch({
      man: (n) => (n === 1 ? json(manifest(PLAYABLE_STEMS)) : json({}, status)),
      stem: (name) => (name === 'other' ? new Response('', { status: 403 }) : new Response(bytesFor(name), { status: 200 })),
    });
    const r = await load(JOB, f, storage, 'u-aaaa');
    assert.ok(r.refreshFailure, 'the refresh did not fail as set up');
    assert.deepEqual(f.calls.stems, ['other']);
    assert.equal(storage.stemKeys().filter((k) => k.includes(JOB)).length, 5, 'a transient refresh fault purged the job');
    assert.ok((await storage.index())[`u-aaaa/${JOB}`], 'the index entry was dropped');
  });
}

test('a full hit with no index entry (abort after the last store) records the entry, so a third open downloads 0 (F8)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  storage.cache.entries.delete(`https://app.test${STEM_CACHE_PREFIX}/index`);
  const second = makeFetch();
  await load(JOB, second, storage, 'u-aaaa');
  assert.deepEqual(second.calls.stems, []);
  assert.ok((await storage.index())[`u-aaaa/${JOB}`], 'a full-hit open was not recorded');
  const third = makeFetch();
  await load(JOB, third, storage, 'u-aaaa');
  assert.deepEqual(third.calls.stems, []);
});

test('sign-out wipe: caches.delete is issued synchronously, in the submit tick (F22)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const { buildModuleGraph } = await import('./helpers/module-graph.mjs');
  const graph = buildModuleGraph({ name: 'stem-cache-forget-sync', entries: ['lib/forget-local-state.ts'] });
  const mod = await import(graph.url('lib/forget-local-state.ts'));
  const prevW = globalThis.window;
  const prevC = globalThis.caches;
  globalThis.window = { localStorage: { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.caches = storage;
  let ops;
  try {
    storage.ops.length = 0;
    mod.forgetLocalUserState();
    ops = storage.ops.map((o) => [...o]); // read in the same tick, before any await
  } finally {
    if (prevW === undefined) delete globalThis.window; else globalThis.window = prevW;
    if (prevC === undefined) delete globalThis.caches; else globalThis.caches = prevC;
  }
  assert.deepEqual(ops, [['deleteCache', STEM_CACHE_NAME]]);
});

test('LRU: the 10-song limit is global across scopes: 10 user songs + 1 demo evicts the oldest (F31)', async () => {
  const storage = new FakeCacheStorage();
  let t = 2_000_000;
  const now = () => t;
  for (let i = 1; i <= 10; i += 1) {
    t += 1000;
    await load(jobN(i), makeFetch({ job: jobN(i) }), storage, 'u-aaaa', { cache: { now } });
  }
  t += 1000;
  const DEMO = jobN(70);
  await loadStems(DEMO, { fetch: makeFetch({ job: DEMO }).fn, retryBaseMs: 1, cache: demoCfg(storage, 'u-aaaa', { now }) });
  const jobs = new Set(storage.stemKeys().map((k) => k.split('/')[1]));
  assert.equal(jobs.size, 10, '11 songs kept on the device');
  assert.ok(!jobs.has(jobN(1)), 'the oldest song survived');
  assert.ok(jobs.has(DEMO));
  assert.equal(Object.keys(await storage.index()).length, 10);
});

test('a manifest 404 seen by a load whose caller has aborted still purges the job (gone is gone, F7)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const ac = new AbortController();
  const f = makeFetch({ man: () => { ac.abort(); return json({ error_code: 'NOT_FOUND' }, 404); } });
  await assert.rejects(loadStems(JOB, { fetch: f.fn, retryBaseMs: 1, signal: ac.signal, cache: cfg(storage) }));
  assert.deepEqual(storage.stemKeys(), [], 'a 404 seen after an abort left the audio cached');
});

test('corrupt entry: a cached body LONGER than its size header is deleted and re-downloaded (exact size, F11)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  const key = `https://app.test${STEM_CACHE_PREFIX}/u-aaaa/${JOB}/bass`;
  storage.cache.entries.set(key, { body: new Uint8Array(1001), headers: [['x-sl-size', '1000']] });
  const f2 = makeFetch();
  const r = await load(JOB, f2, storage, 'u-aaaa');
  assert.deepEqual(f2.calls.stems, ['bass']);
  same(r.sources.find((x) => x.name === 'bass').bytes, bytesFor('bass'));
  assert.equal(storage.cache.entries.get(key).body.byteLength, 1000, 'not re-stored whole');
});

// Jon: wipe when the song expires or is deleted. A complete library list names every job kept.
test('purgeStemCacheExcept: drops the viewer\'s cached jobs the library no longer lists, and nothing else', async () => {
  const storage = new FakeCacheStorage();
  await load(jobN(1), makeFetch({ job: jobN(1) }), storage, 'u-aaaa');
  await load(jobN(2), makeFetch({ job: jobN(2) }), storage, 'u-aaaa');
  const DEMO = jobN(70);
  await loadStems(DEMO, { fetch: makeFetch({ job: DEMO }).fn, retryBaseMs: 1, cache: demoCfg(storage, 'u-aaaa') });
  await purgeStemCacheExcept([jobN(1)], cfg(storage, 'u-aaaa'));
  assert.ok(!storage.stemKeys().some((k) => k.includes(jobN(2))), 'an unlisted (expired/deleted) song is still cached');
  assert.equal(storage.stemKeys().filter((k) => k.startsWith(`u-aaaa/${jobN(1)}/`)).length, 6, 'a listed song was purged');
  assert.equal(storage.stemKeys().filter((k) => k.startsWith('demo/')).length, 6, 'demo copies were purged');
  assert.deepEqual(Object.keys(await storage.index()).sort(), [`demo/${DEMO}`, `u-aaaa/${jobN(1)}`].sort());
});

test('purgeStemCacheExcept: another scope is untouched; no scope, flag off or no Cache API does nothing', async () => {
  const storage = new FakeCacheStorage();
  await load(jobN(1), makeFetch({ job: jobN(1) }), storage, 'u-aaaa');
  await loadStems(jobN(70), { fetch: makeFetch({ job: jobN(70) }).fn, retryBaseMs: 1, cache: demoCfg(storage, 'u-aaaa') });
  await purgeStemCacheExcept([], cfg(storage, 'u-bbbb'));
  assert.equal(storage.stemKeys().length, 12, 'another viewer\'s list purged u-aaaa or demo');
  for (const c of [cfg(storage, null), cfg(storage, DEMO_SCOPE), cfg(storage, 'u-aaaa', { enabled: false }), { caches: null, scope: () => 'u-aaaa' }]) {
    await purgeStemCacheExcept([], c);
  }
  assert.equal(storage.stemKeys().length, 12, 'a demo, missing or disabled scope purged something');
});

test('a refresh that answers 404 mid-load waits for slow stores before purging, so nothing lands after the purge (F6)', async () => {
  const storage = new FakeCacheStorage({ putDelayMs: 25 });
  const f = makeFetch({
    man: (n) => (n === 1 ? json(manifest(PLAYABLE_STEMS)) : json({ error_code: 'NOT_FOUND' }, 404)),
    stem: (name) => {
      if (name === 'drums') return new Response('', { status: 403 });
      const b = bytesFor(name);
      return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
    },
  });
  await load(JOB, f, storage, 'u-aaaa');
  await new Promise((r) => setTimeout(r, 60)); // any store still in flight has landed by now
  assert.deepEqual(storage.stemKeys(), [], 'a store landed after the purge');
});

test('a load whose viewer scope is "demo" still sweeps other users\' scopes (F17)', async () => {
  const storage = new FakeCacheStorage();
  await load(JOB, makeFetch(), storage, 'u-aaaa');
  await load(jobN(7), makeFetch({ job: jobN(7) }), storage, DEMO_SCOPE);
  assert.ok(!storage.stemKeys().some((k) => k.startsWith('u-aaaa/')), 'u-aaaa survived');
});

test('caches.open throwing synchronously (not a rejected promise) falls back to the network path (M15)', async () => {
  const storage = new FakeCacheStorage();
  storage.open = () => { throw new DOMException('blocked', 'SecurityError'); };
  const f = makeFetch();
  const r = await load(JOB, f, storage, 'u-aaaa');
  assert.equal(r.sources.length, 6);
  assert.equal(f.calls.stems.length, 6);
  await purgeStemCacheJob(JOB, { caches: storage });
  await noteStemRetention([{ jobId: JOB, retainedUntil: 1 }], { caches: storage });
});
