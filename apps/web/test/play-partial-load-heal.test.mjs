// Run: pnpm test (from apps/web)
//
// #partial-load (Jon, 2026-12-13, iPhone / Chrome app = WebKit): re-opening done six-stem
// songs played drums only (5 faders greyed) or nothing, silently. The engine decodes the
// stems one at a time, drums first, and a decode failure marked a stem `encode_failed` with
// no second chance and no report. This file pins the fix:
//   - a stem whose CACHED bytes fail to decode: cache entry deleted, one network download,
//     one more decode (healStem + engine `heal`);
//   - a stem whose NETWORK bytes fail to decode: one more decode after a yield;
//   - a second failure: the stem stays missing, nothing loops, ONE report with the reason;
//   - the cold path holds no store copy at decode time (deferStore + onDecoded + release),
//     and a stem that does not decode is never cached.
// `fetch`, the Cache API and the AudioContext are fakes; no network, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { loadStems, HEAL_YIELD_MS } from '../src/lib/play/load-stems.ts';
import { STEM_CACHE_NAME, STEM_CACHE_PREFIX, openStemCache } from '../src/lib/play/stem-cache.ts';
import { WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { degradedLoadEvent, uaFamily, deviceMemoryTag, jobRef } from '../src/lib/play/degraded-report.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const JOB = '00000000-0000-4000-8000-000000000001';
const SCOPE = 'u-aaaa';
const CORRUPT = 99; // first byte of a payload the fake decoder rejects

// ─── fakes: Cache API, fetch, AudioContext ───────────────────────────────────

class FakeCache {
  constructor(log) {
    this.log = log;
    this.entries = new Map();
  }
  abs(k) {
    return new URL(typeof k === 'string' ? k : k.url, 'https://app.test').href;
  }
  async match(k) {
    const e = this.entries.get(this.abs(k));
    return e ? new Response(e.body.slice(), { headers: e.headers }) : undefined;
  }
  async put(k, res) {
    const url = this.abs(k);
    this.log.push(`put:${url.split('/').pop()}`);
    const body = new Uint8Array(await res.arrayBuffer());
    this.entries.set(url, { body, headers: [...res.headers] });
  }
  async delete(k) {
    this.log.push(`delete:${this.abs(k).split('/').pop()}`);
    return this.entries.delete(this.abs(k));
  }
  async keys() {
    return [...this.entries.keys()].map((u) => new Request(u));
  }
}
class FakeStorage {
  constructor() {
    this.log = [];
    this.c = new FakeCache(this.log);
  }
  async open() {
    return this.c;
  }
  async delete() {
    return true;
  }
  stems() {
    return [...this.c.entries.keys()].map((u) => new URL(u).pathname).filter((p) => !p.endsWith('/index')).map((p) => p.split('/').pop()).sort();
  }
  body(stem, scope = SCOPE) {
    return this.c.entries.get(`https://app.test${STEM_CACHE_PREFIX}/${scope}/${JOB}/${stem}`)?.body ?? null;
  }
  /** Overwrite a cached stem with a same-size payload the decoder rejects (size header still matches). */
  corrupt(stem, scope = SCOPE) {
    const e = this.c.entries.get(`https://app.test${STEM_CACHE_PREFIX}/${scope}/${JOB}/${stem}`);
    e.body = e.body.slice();
    e.body[0] = CORRUPT;
  }
}

const bytesFor = (s) => {
  const b = new Uint8Array(1000);
  b[0] = PLAYABLE_STEMS.indexOf(s) + 1;
  return b.buffer;
};
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const manifest = (stems = PLAYABLE_STEMS) => ({
  stems: stems.map((s) => ({ stem: s, signed_url: `https://r2.example/${JOB}/_stems/play/${s}.opus?X-Amz-Signature=secret` })),
  state: stems.length === 6 ? 'ready' : 'partial',
  expires_in_sec: 900,
});

function makeFetch({ stem, man } = {}) {
  const calls = { manifest: 0, stems: [] };
  const fn = async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    url = String(url);
    if (url.endsWith('/stems')) {
      calls.manifest += 1;
      return json(man ? man() : manifest());
    }
    const name = new URL(url).pathname.split('/').pop().replace('.opus', '');
    calls.stems.push(name);
    if (stem) {
      const r = stem(name);
      if (r) return r;
    }
    const b = bytesFor(name);
    return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
  };
  return { fn, calls };
}

const load = (f, storage, { cacheMore = {}, ...extra } = {}) =>
  loadStems(JOB, { fetch: f.fn, retryBaseMs: 1, cache: storage ? { caches: storage, scope: () => SCOPE, ...cacheMore } : null, ...extra });

const NAME_BY_BYTE = new Map(PLAYABLE_STEMS.map((s, i) => [i + 1, s]));

/**
 * A fake AudioContext whose decode rejects (EncodingError) for a CORRUPT payload and for
 * `failFirst` stems on their first N attempts (the iOS shape: a later stem fails after the
 * first one decoded). Logs decode / store events in order, and at each decode records which
 * compressed buffers the caller still holds (`probe`).
 */
class FakeCtx {
  constructor(opts = {}) {
    this.sampleRate = 48000;
    this.currentTime = 1;
    this.state = 'running';
    this.destination = { kind: 'destination' };
    this.events = opts.events ?? [];
    this.failFirst = opts.failFirst ?? {}; // stem -> number of attempts that fail
    this.failAlways = new Set(opts.failAlways ?? []);
    this.attempts = {};
    this.probe = opts.probe ?? null;
  }
  createGain() {
    return { gain: { value: 1, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} };
  }
  async decodeAudioData(bytes) {
    await Promise.resolve();
    const b0 = new Uint8Array(bytes)[0];
    const name = NAME_BY_BYTE.get(b0) ?? 'corrupt';
    this.probe?.(name);
    this.attempts[name] = (this.attempts[name] ?? 0) + 1;
    this.events.push(`decode:${name}`);
    structuredClone(bytes, { transfer: [bytes] }); // the real one detaches
    if (b0 === CORRUPT || this.failAlways.has(name) || this.attempts[name] <= (this.failFirst[name] ?? 0)) {
      throw new DOMException('Decoding failed', 'EncodingError');
    }
    const ch = new Float32Array(480);
    return { length: 480, duration: 0.01, numberOfChannels: 1, sampleRate: 48000, getChannelData: () => ch };
  }
}

const engineWith = (ctx) =>
  new WebAudioPlayEngine({ createAudioContext: () => ctx, scheduleFrame: () => () => {} });
const live = (engine) => engine.getSnapshot().stems.filter((s) => s.availability === 'ready').length;

/** The Player's wiring (Player.tsx), minus React: load, decode with heal/commit/release, finish. */
async function playerLoad(f, storage, ctx, cacheMore = {}) {
  const loaded = await load(f, storage, { deferStore: true, cacheMore });
  const engine = engineWith(ctx);
  const heals = [];
  await engine.load(loaded.sources, {
    heal: (n, b) => {
      heals.push(n);
      return loaded.healStem(n, b);
    },
    onDecoded: async (n, b) => {
      ctx.events.push(`store:${n}`);
      return loaded.commitStem(n, b);
    },
    release: true,
  });
  await loaded.finish();
  return { loaded, engine, heals };
}

/** Fill the cache with all six good stems (one clean cold open). */
async function warm(storage) {
  await playerLoad(makeFetch(), storage, new FakeCtx());
  assert.deepEqual(storage.stems(), [...PLAYABLE_STEMS].sort());
}

// ─── (a) self-heal ───────────────────────────────────────────────────────────

test('heal: cached bytes that fail to decode -> entry deleted -> ONE network GET -> decodes -> 6 live, fresh bytes cached', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  storage.log.length = 0;
  const f = makeFetch();
  const ctx = new FakeCtx();
  const { loaded, engine, heals } = await playerLoad(f, storage, ctx);
  assert.equal(live(engine), 6, 'all six faders live after the heal');
  assert.equal(engine.getSnapshot().degraded, null);
  assert.deepEqual(heals, ['bass']);
  assert.deepEqual(f.calls.stems, ['bass'], 'only the bad stem is re-downloaded, once');
  assert.ok(storage.log.indexOf('delete:bass') >= 0, 'the bad cache entry is deleted');
  assert.ok(storage.log.indexOf('delete:bass') < storage.log.indexOf('put:bass'), 'deleted before the fresh copy is stored');
  assert.equal(storage.body('bass')[0], PLAYABLE_STEMS.indexOf('bass') + 1, 'the cache now holds the good bytes');
  assert.equal(loaded.stemOutcome.bass, 'cache');
  assert.equal(loaded.healOutcome('bass'), 'network');
  assert.equal(loaded.healOutcome('drums'), null);
  const r = engine.getLoadReport();
  assert.deepEqual(r.stems.bass, { outcome: 'ok', error: 'EncodingError', retried: true, healed: true });
  assert.deepEqual(r.stems.drums, { outcome: 'ok', error: null, retried: false, healed: false });
});

test('heal: a network stem that fails its first decode (the iOS "drums only" shape) is re-decoded once after a yield, no re-download', async () => {
  const f = makeFetch();
  const ctx = new FakeCtx({ failFirst: { bass: 1, guitar: 1, keys: 1, vocals: 1, other: 1 } });
  const { loaded, engine, heals } = await playerLoad(f, new FakeStorage(), ctx);
  assert.equal(live(engine), 6);
  assert.deepEqual(heals, ['bass', 'guitar', 'keys', 'vocals', 'other']);
  assert.equal(f.calls.stems.length, 6, 'one GET per stem, none repeated');
  for (const s of ['bass', 'guitar', 'keys', 'vocals', 'other']) {
    assert.equal(ctx.attempts[s], 2, `${s}: exactly one retry`);
    assert.equal(loaded.healOutcome(s), 'redecode');
  }
  assert.equal(ctx.attempts.drums, 1);
});

test('heal: network re-decode waits HEAL_YIELD_MS (a macrotask, so the failed attempt can be collected)', async () => {
  const loaded = await load(makeFetch(), null, { deferStore: true });
  const t0 = Date.now();
  const b = loaded.sources[1].bytes;
  const back = await loaded.healStem('bass', b);
  assert.equal(back, b, 'the same bytes, no copy');
  assert.ok(Date.now() - t0 >= HEAL_YIELD_MS - 5, 'it yielded');
});

test('heal: double failure -> stem missing, heal called ONCE, no loop, report names the cause', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const f = makeFetch();
  const ctx = new FakeCtx({ failAlways: ['bass'] });
  const { loaded, engine, heals } = await playerLoad(f, storage, ctx);
  assert.equal(live(engine), 5);
  assert.deepEqual(engine.getSnapshot().degraded.missing, ['bass']);
  assert.deepEqual(heals, ['bass'], 'heal is offered once');
  assert.equal(ctx.attempts.corrupt, 1, 'the cached copy decoded once');
  assert.equal(ctx.attempts.bass, 1, 'the fresh copy decoded once');
  assert.deepEqual(f.calls.stems, ['bass'], 'one network GET, never a second');
  assert.equal(await loaded.healStem('bass', new ArrayBuffer(4)), null, 'a second heal of the same stem does nothing');
  assert.deepEqual(f.calls.stems, ['bass']);
  assert.ok(!storage.stems().includes('bass'), 'neither undecodable copy is kept on the device');
  const ev = degradedLoadEvent({
    stemOutcome: loaded.stemOutcome,
    healOutcome: (s) => loaded.healOutcome(s),
    engine: engine.getLoadReport(),
    engineError: null,
    manifestState: loaded.manifestState,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5,
    deviceMemory: undefined,
  });
  assert.equal(ev.stemsLive, 5);
  assert.deepEqual(ev.missing, ['bass']);
  assert.equal(ev.tags['stem.bass'], 'cache|EncodingError>EncodingError|heal:network');
  assert.equal(ev.tags['stem.drums'], 'cache|ok');
  assert.equal(ev.tags.stems_live, '5');
  assert.equal(ev.tags.manifest_state, 'ready');
  assert.equal(ev.tags.ctx_state, 'running');
  assert.equal(ev.tags.ua_family, 'ios-chrome');
  assert.equal(ev.tags.device_memory, 'n/a');
  assert.equal(ev.tags.engine_error, 'none');
  for (const v of Object.values(ev.tags)) {
    assert.doesNotMatch(v, /https?:|r2\.example|Signature|secret|_stems/, 'no URL or token in any tag');
    assert.ok(!v.includes(JOB), 'no raw job id in any tag');
  }
});

test('heal: network decode failing twice -> missing, retried once, error names both attempts', async () => {
  const f = makeFetch();
  const ctx = new FakeCtx({ failAlways: ['vocals'] });
  const { loaded, engine, heals } = await playerLoad(f, new FakeStorage(), ctx);
  assert.equal(live(engine), 5);
  assert.deepEqual(heals, ['vocals']);
  assert.equal(ctx.attempts.vocals, 2);
  assert.deepEqual(engine.getLoadReport().stems.vocals, { outcome: 'failed', error: 'EncodingError>EncodingError', retried: true, healed: false });
  assert.equal(loaded.healOutcome('vocals'), 'redecode');
  assert.equal(f.calls.stems.filter((s) => s === 'vocals').length, 1, 'network bytes are never re-downloaded');
});

test('heal: every stem failing twice -> PLAY_DECODE_FAILED, each healed once, report says 0 live', async () => {
  const f = makeFetch();
  const ctx = new FakeCtx({ failAlways: [...PLAYABLE_STEMS] });
  const { loaded, engine, heals } = await playerLoad(f, new FakeStorage(), ctx);
  const snap = engine.getSnapshot();
  assert.equal(snap.error?.code, 'PLAY_DECODE_FAILED');
  assert.deepEqual(heals, [...PLAYABLE_STEMS]);
  for (const s of PLAYABLE_STEMS) assert.equal(ctx.attempts[s], 2);
  const ev = degradedLoadEvent({ stemOutcome: loaded.stemOutcome, engine: engine.getLoadReport(), engineError: snap.error.code, manifestState: 'ready' });
  assert.equal(ev.stemsLive, 0);
  assert.equal(ev.tags.engine_error, 'PLAY_DECODE_FAILED');
  assert.equal(ev.tags['stem.drums'], 'network|EncodingError>EncodingError');
});

test('heal: a heal that throws or returns empty bytes counts as no bytes, once', async () => {
  for (const heal of [async () => { throw new Error('boom'); }, async () => new ArrayBuffer(0)]) {
    const ctx = new FakeCtx({ failAlways: ['keys'] });
    const engine = engineWith(ctx);
    let calls = 0;
    await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), {
      heal: (...a) => {
        calls += 1;
        return heal(...a);
      },
    });
    assert.equal(calls, 1);
    assert.equal(ctx.attempts.keys, 1, 'nothing to re-decode');
    assert.deepEqual(engine.getLoadReport().stems.keys, { outcome: 'failed', error: 'EncodingError>no_bytes', retried: true, healed: false });
    assert.equal(live(engine), 5);
  }
});

test('heal: without the heal option the engine behaves as before (one attempt, no report of a retry)', async () => {
  const ctx = new FakeCtx({ failAlways: ['bass'] });
  const engine = engineWith(ctx);
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })));
  assert.equal(ctx.attempts.bass, 1);
  assert.deepEqual(engine.getLoadReport().stems.bass, { outcome: 'failed', error: 'EncodingError', retried: false, healed: false });
  assert.deepEqual(engine.getSnapshot().degraded.missing, ['bass']);
});

test('heal: the #541 fallback still runs before the heal, and its failure name is recorded', async () => {
  const ctx = new FakeCtx({ failAlways: ['bass'] });
  let fb = 0;
  const engine = new WebAudioPlayEngine({
    createAudioContext: () => ctx,
    scheduleFrame: () => () => {},
    fallbackDecode: async () => {
      fb += 1;
      throw new TypeError('wasm');
    },
  });
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), { heal: async (_n, b) => b });
  assert.equal(fb, 2, 'fallback tried on the first decode and on the retry');
  assert.equal(engine.getLoadReport().stems.bass.error, 'EncodingError/fb:TypeError>EncodingError/fb:TypeError');
});

test('heal: an aborted load hands nothing back', async () => {
  const ac = new AbortController();
  const loaded = await load(makeFetch(), null, { deferStore: true, signal: ac.signal });
  ac.abort();
  assert.equal(await loaded.healStem('bass', loaded.sources[1].bytes), null);
});

test('heal: without deferStore a healed download is NOT stored (only decoded bytes may be cached)', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const loaded = await load(makeFetch(), storage); // Q2 default: no deferStore
  storage.log.length = 0;
  const fresh = await loaded.healStem('bass', loaded.sources[1].bytes);
  assert.equal(new Uint8Array(fresh)[0], PLAYABLE_STEMS.indexOf('bass') + 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(storage.log, ['delete:bass'], 'deleted, never re-stored before a decode proved it');
  assert.equal(await loaded.commitStem('bass', fresh), false);
});

test('heal: an abort during the network re-decode yield hands nothing back', async () => {
  const ac = new AbortController();
  const loaded = await load(makeFetch(), null, { deferStore: true, signal: ac.signal });
  const p = loaded.healStem('bass', loaded.sources[1].bytes);
  setTimeout(() => ac.abort(), 5);
  assert.equal(await p, null);
});

test('report: a healed stem beside a missing one reads "<first error>>ok" with what the heal did', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const { loaded, engine } = await playerLoad(makeFetch(), storage, new FakeCtx({ failAlways: ['keys'] }));
  const ev = degradedLoadEvent({ stemOutcome: loaded.stemOutcome, healOutcome: (s) => loaded.healOutcome(s), engine: engine.getLoadReport(), manifestState: 'ready' });
  assert.equal(ev.tags['stem.bass'], 'cache|EncodingError>ok|heal:network');
  assert.equal(ev.tags['stem.keys'], 'cache|EncodingError>EncodingError|heal:network');
  assert.equal(ev.tags.stems_live, '5');
});

// ─── (b) memory: no store copy at decode time; undecodable bytes never cached ──

test('deferStore: nothing is put while the stems download; each stem is stored only AFTER it decoded, between decodes', async () => {
  const storage = new FakeStorage();
  const f = makeFetch();
  const loaded = await load(f, storage, { deferStore: true });
  assert.deepEqual(storage.log.filter((l) => l.startsWith('put:')), [], 'no cache write at all (stem or index) until finish()');
  const events = [];
  const ctx = new FakeCtx({ events });
  const engine = engineWith(ctx);
  await engine.load(loaded.sources, { onDecoded: async (n, b) => { events.push(`store:${n}`); await loaded.commitStem(n, b); events.push(`stored:${n}`); } });
  const order = PLAYABLE_STEMS.flatMap((s) => [`decode:${s}`, `store:${s}`, `stored:${s}`]);
  assert.deepEqual(events, order, 'a store finishes before the next decode starts');
  await loaded.finish();
  assert.deepEqual(storage.stems(), [...PLAYABLE_STEMS].sort());
});

test('deferStore: a stem that never decodes is never cached; the ones that did are, and indexed', async () => {
  const storage = new FakeStorage();
  const ctx = new FakeCtx({ failAlways: ['guitar'] });
  await playerLoad(makeFetch(), storage, ctx);
  assert.deepEqual(storage.stems(), PLAYABLE_STEMS.filter((s) => s !== 'guitar').sort());
  const idx = JSON.parse(new TextDecoder().decode(storage.c.entries.get(`https://app.test${STEM_CACHE_PREFIX}/index`).body));
  assert.deepEqual(Object.keys(idx), [`${SCOPE}/${JOB}`]);
});

test('deferStore: commitStem is a no-op for a cache hit, a short body, a repeat, and without deferStore', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  const hit = await load(makeFetch(), storage, { deferStore: true });
  assert.equal(await hit.commitStem('drums', hit.sources[0].bytes), false, 'cache hit: already stored');
  const s2 = new FakeStorage();
  const short = await load(
    makeFetch({ stem: (n) => (n === 'bass' ? new Response(bytesFor(n), { status: 200, headers: { 'content-length': '5000' } }) : null) }),
    s2,
    { deferStore: true },
  );
  assert.equal(await short.commitStem('bass', short.sources[1].bytes), false, 'short body');
  assert.equal(await short.commitStem('drums', short.sources[0].bytes), true);
  assert.equal(await short.commitStem('drums', short.sources[0].bytes), false, 'second commit of the same stem');
  const s3 = new FakeStorage();
  const eager = await load(makeFetch(), s3);
  assert.equal(await eager.commitStem('drums', eager.sources[0].bytes), false, 'Q2 default path stored during the load');
  assert.deepEqual(s3.stems(), [...PLAYABLE_STEMS].sort());
  await eager.finish(); // a no-op, never throws
});

test('release: at each decode the caller no longer holds the compressed bytes of stems already decoded', async () => {
  const loaded = await load(makeFetch(), null, { deferStore: true });
  const input = loaded.sources;
  const held = [];
  const ctx = new FakeCtx({ probe: (name) => held.push(`${name}:${input.map((s) => s.name).join(',')}`) });
  await engineWith(ctx).load(input, { release: true });
  assert.deepEqual(held, [
    'drums:drums,bass,guitar,keys,vocals,other',
    'bass:bass,guitar,keys,vocals,other',
    'guitar:guitar,keys,vocals,other',
    'keys:keys,vocals,other',
    'vocals:vocals,other',
    'other:other',
  ]);
  assert.equal(input.length, 0, 'every decoded stem was released');
});

test('release: a stem that failed stays in the input (nothing to give back), and release is opt-in', async () => {
  const input = PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) }));
  await engineWith(new FakeCtx({ failAlways: ['keys'] })).load(input, { release: true });
  assert.deepEqual(input.map((s) => s.name), ['keys']);
  const kept = PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) }));
  await engineWith(new FakeCtx()).load(kept);
  assert.equal(kept.length, 6, 'load() stays re-runnable for callers that do not opt in');
});

// ─── stem outcomes (the report's fetch column) ──────────────────────────────

test('stemOutcome: cache / network / http_<status> / absent, one per stem, never a URL', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  const c = await openStemCache({ caches: storage, scope: () => SCOPE });
  await c.delete(JOB, 'keys');
  await c.delete(JOB, 'vocals');
  const r = await load(
    makeFetch({ man: () => manifest(['drums', 'bass', 'guitar', 'keys', 'vocals']), stem: (n) => (n === 'vocals' ? new Response('', { status: 404 }) : null) }),
    storage,
    { deferStore: true },
  );
  assert.deepEqual(r.stemOutcome, { drums: 'cache', bass: 'cache', guitar: 'cache', keys: 'network', vocals: 'http_404', other: 'absent' });
  assert.equal(r.manifestState, 'partial');
});

test('S6: a stem a REFRESH adds (never queued, never fetched) reads "aborted", not "absent", so the report is not suppressed', async () => {
  // The first manifest lists five stems; drums answers 403 once, and the refresh lists all
  // six. The worker queue was built from the first manifest, so `other` is never fetched and
  // has no outcome: the default is what the report sees. `absent` would let N1 call this a
  // clean load although the current manifest lists a stem that never played.
  let man = 0;
  let drums403 = true;
  const f = makeFetch({
    man: () => (++man === 1 ? manifest(PLAYABLE_STEMS.filter((s) => s !== 'other')) : manifest()),
    stem: (n) => {
      if (n === 'drums' && drums403) {
        drums403 = false;
        return new Response('', { status: 403 });
      }
      return null;
    },
  });
  const { loaded, engine } = await playerLoad(f, new FakeStorage(), new FakeCtx());
  assert.equal(f.calls.manifest, 2, 'one refresh');
  assert.ok(!f.calls.stems.includes('other'), 'the added stem was never fetched');
  assert.equal(live(engine), 5);
  assert.equal(loaded.stemOutcome.other, 'aborted');
  const ev = degradedLoadEvent({ stemOutcome: loaded.stemOutcome, engine: engine.getLoadReport(), manifestState: loaded.manifestState });
  assert.ok(ev, 'a listed stem that never loaded is reported');
  assert.deepEqual(ev.missing, ['other']);
  assert.equal(ev.tags['stem.other'], 'aborted|-');
});

test('stem-cache delete(): removes one stem only, rejects bad ids, never rejects', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  const c = await openStemCache({ caches: storage, scope: () => SCOPE });
  assert.equal(await c.delete(JOB, 'bass'), true);
  assert.equal(await c.delete(JOB, 'bass'), false, 'already gone');
  assert.equal(await c.delete('not-a-uuid', 'drums'), false);
  assert.equal(await c.delete(JOB, '../x'), false);
  assert.equal(await c.delete('..', 'index'), false, 'a crafted id cannot reach the index key');
  assert.ok(storage.c.entries.has(`https://app.test${STEM_CACHE_PREFIX}/index`), 'the index survives');
  assert.deepEqual(storage.stems(), PLAYABLE_STEMS.filter((s) => s !== 'bass').sort());
  const broken = await openStemCache({
    caches: { open: async () => ({ ...storage.c, delete: async () => { throw new Error('x'); }, match: storage.c.match.bind(storage.c) }) },
    scope: () => SCOPE,
  });
  assert.equal(await broken.delete(JOB, 'drums'), false);
  assert.equal(STEM_CACHE_NAME, 'sl-stems-v1');
});

// ─── (c) the report ──────────────────────────────────────────────────────────

test('degradedLoadEvent: null on a clean load; tags only for a degraded one', async () => {
  const { loaded, engine } = await playerLoad(makeFetch(), new FakeStorage(), new FakeCtx());
  assert.equal(degradedLoadEvent({ stemOutcome: loaded.stemOutcome, engine: engine.getLoadReport(), manifestState: 'ready' }), null);
  const ev = degradedLoadEvent({ stemOutcome: loaded.stemOutcome, engine: null, manifestState: null });
  assert.equal(ev.stemsLive, 0, 'no engine report: nothing counts as live');
  assert.equal(ev.tags['stem.drums'], 'network|-');
  assert.equal(ev.tags.manifest_state, 'unknown');
  assert.equal(ev.tags.ctx_state, 'unknown');
});

test('degradedLoadEvent: a stem the loader never handed over shows its fetch outcome and "-" for decode', () => {
  const report = {
    ctxState: 'interrupted',
    stems: Object.fromEntries(PLAYABLE_STEMS.map((s) => [s, s === 'drums' ? { outcome: 'ok', error: null, retried: false, healed: false } : { outcome: 'not_supplied', error: null, retried: false, healed: false }])),
  };
  const ev = degradedLoadEvent({
    stemOutcome: { drums: 'network', bass: 'http_404', guitar: 'fetch_network', keys: 'body', vocals: 'absent', other: 'refresh_failed' },
    engine: report,
    manifestState: 'encode_failed',
    deviceMemory: 4,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36',
  });
  assert.deepEqual(ev.missing, ['bass', 'guitar', 'keys', 'vocals', 'other']);
  assert.equal(ev.tags['stem.drums'], 'network|ok');
  assert.equal(ev.tags['stem.bass'], 'http_404|-');
  assert.equal(ev.tags['stem.other'], 'refresh_failed|-');
  assert.equal(ev.tags.stems_live, '1');
  assert.equal(ev.tags.ctx_state, 'interrupted');
  assert.equal(ev.tags.manifest_state, 'encode_failed');
  assert.equal(ev.tags.device_memory, '4');
  assert.equal(ev.tags.ua_family, 'android-chromium');
});

test('uaFamily / deviceMemoryTag: coarse families, iPad in desktop mode is iOS', () => {
  const iPhoneSafari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  assert.equal(uaFamily(iPhoneSafari), 'ios-safari');
  assert.equal(uaFamily(iPhoneSafari.replace('Version/18.1', 'CriOS/131.0')), 'ios-chrome');
  assert.equal(uaFamily(iPhoneSafari.replace('Version/18.1', 'FxiOS/131.0')), 'ios-firefox');
  assert.equal(uaFamily(iPhoneSafari.replace('Version/18.1', 'EdgiOS/131.0')), 'ios-edge');
  assert.equal(uaFamily(mac, 5), 'ios-safari');
  assert.equal(uaFamily(mac, 0), 'safari');
  assert.equal(uaFamily('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'chrome');
  assert.equal(uaFamily('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0'), 'edge');
  assert.equal(uaFamily('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'firefox');
  assert.equal(uaFamily('Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0'), 'android-firefox');
  assert.equal(uaFamily(null), 'other');
  assert.equal(deviceMemoryTag(8), '8');
  assert.equal(deviceMemoryTag(0), 'n/a');
  assert.equal(deviceMemoryTag('8'), 'n/a');
  assert.equal(deviceMemoryTag(NaN), 'n/a');
});

test('jobRef: 16 hex chars of SHA-256(job id), not the id', async () => {
  const r = await jobRef(JOB);
  assert.match(r, /^[0-9a-f]{16}$/);
  const { createHash } = await import('node:crypto');
  assert.equal(r, createHash('sha256').update(JOB).digest('hex').slice(0, 16));
  assert.ok(!JOB.includes(r));
});

// reportDegradedLoad: Sentry mocked the way test/play-report-failure.test.mjs does it.
const toJs = (src) => ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
async function freshReporter() {
  const calls = [];
  globalThis.__sentryMock = { captureMessage: (msg, ctx) => calls.push({ msg, ctx }) };
  const src = readFileSync(join(WEB, 'src/lib/play/report-failure.ts'), 'utf8');
  const js = toJs(src).replace(/import \* as Sentry from ['"]@sentry\/nextjs['"];?/, 'const Sentry = globalThis.__sentryMock;');
  const realError = console.error;
  console.error = () => {};
  const mod = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64') + '#' + Math.random());
  return { mod, calls, restore: () => (console.error = realError) };
}

test('reportDegradedLoad: ONE event per job per page load, tags + job_ref, fingerprint per UA family', async () => {
  const { mod, calls, restore } = await freshReporter();
  try {
    const ev = { stemsLive: 1, missing: ['bass'], tags: { 'stem.bass': 'network|EncodingError>EncodingError|heal:redecode', stems_live: '1', ua_family: 'ios-chrome' } };
    mod.reportDegradedLoad(JOB, ev, 'abcdef0123456789');
    mod.reportDegradedLoad(JOB, ev, 'abcdef0123456789'); // a retry of the same song
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ctx.level, 'error');
    assert.deepEqual(calls[0].ctx.fingerprint, ['play-along', 'DEGRADED_LOAD', 'ios-chrome']);
    assert.equal(calls[0].ctx.tags.job_ref, 'abcdef0123456789');
    assert.equal(calls[0].ctx.tags['stem.bass'], 'network|EncodingError>EncodingError|heal:redecode');
    assert.match(calls[0].msg, /1 of 6 stems live/);
    assert.ok(!JSON.stringify(calls[0]).includes(JOB), 'the raw job id is never sent');
    mod.reportDegradedLoad('00000000-0000-4000-8000-000000000002', ev, null);
    assert.equal(calls.length, 2, 'another song reports on its own');
    assert.equal(calls[1].ctx.tags.job_ref, 'n/a');
  } finally {
    restore();
  }
});

test('reportDegradedLoad: a throwing Sentry never breaks the page', async () => {
  const { mod, restore } = await freshReporter();
  let captures = 0;
  globalThis.__sentryMock.captureMessage = () => {
    captures += 1;
    throw new Error('sdk');
  };
  try {
    assert.doesNotThrow(() => mod.reportDegradedLoad(JOB, { stemsLive: 0, missing: [], tags: {} }, null));
    // the job is marked BEFORE the capture: a throwing SDK is not retried for the same job (S7)
    assert.doesNotThrow(() => mod.reportDegradedLoad(JOB, { stemsLive: 0, missing: [], tags: {} }, null));
    assert.equal(captures, 1);
  } finally {
    restore();
  }
});

// ─── the Player wiring (source pins: the harness tests drive the real component) ──

test('Player: loads with deferStore, decodes with heal/onDecoded/release on the loader\'s own array, then finish + report', () => {
  const src = readFileSync(join(WEB, 'src/components/play/Player.tsx'), 'utf8');
  assert.match(src, /deferStore: true,/);
  assert.match(src, /const input = loaded\.sources as StemSource\[\];/);
  assert.match(src, /heal: \(name, bytes\) => loaded\.healStem\(name, bytes\),/);
  assert.match(src, /onDecoded: \(name, bytes\) => loaded\.commitStem\(name, bytes\),/);
  assert.match(src, /release: true,/);
  assert.match(src, /void loaded\.finish\(\);\n\s+reportIfDegraded\(jobId, loaded, engine\);/);
});

// ─── R1 (fable) B1: a GONE job is purged under deferStore exactly as without it ──

/** Resolve `p`, or fail (never hang) after `ms`: a cache promise that never settles must not hold a load. */
const within = (p, ms, what) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: still pending after ${ms} ms`)), ms))]);

/** Keep only `keep` of a warmed job's stems in the cache. */
async function keepOnly(storage, keep) {
  const c = await openStemCache({ caches: storage, scope: () => SCOPE });
  for (const s of PLAYABLE_STEMS) if (!keep.includes(s)) await c.delete(JOB, s);
  assert.deepEqual(storage.stems(), [...keep].sort());
}

/** First manifest 200 (six stems); every refresh 404 (the job is gone for this caller). */
function goneFetch(stem) {
  const calls = { manifest: 0, stems: [] };
  const fn = async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    url = String(url);
    if (url.endsWith('/stems')) {
      calls.manifest += 1;
      return calls.manifest === 1 ? json(manifest()) : new Response('{}', { status: 404 });
    }
    const name = new URL(url).pathname.split('/').pop().replace('.opus', '');
    calls.stems.push(name);
    const r = stem(name);
    if (r) return r;
    const b = bytesFor(name);
    return new Response(b, { status: 200, headers: { 'content-length': String(b.byteLength) } });
  };
  return { fn, calls };
}

test('B1 E1 old/new: drums cached, bass 200, others 403, refresh 404 -> cache EMPTY when loadStems returns, with and without deferStore', async () => {
  for (const deferStore of [false, true]) {
    const storage = new FakeStorage();
    await warm(storage);
    await keepOnly(storage, ['drums']);
    storage.log.length = 0;
    const f = goneFetch((n) => (n === 'bass' ? null : new Response('', { status: 403 })));
    const loaded = await load(f, storage, { deferStore });
    assert.equal(f.calls.manifest, 2, 'one refresh, which said 404');
    assert.deepEqual(loaded.sources.map((s) => s.name), ['drums', 'bass']);
    assert.deepEqual(storage.stems(), [], `deferStore=${deferStore}: a gone job is purged before the load returns`);
    storage.log.length = 0;
    assert.equal(await loaded.commitStem('bass', loaded.sources[1].bytes), false, 'nothing is written back for a gone job');
    assert.deepEqual(storage.log.filter((l) => l.startsWith('put:')), [], 'no put after gone');
    await loaded.finish();
    assert.deepEqual(storage.stems(), []);
  }
});

test('B1 E3 old/new: zero sources (cached read timed out), every stem 403, refresh 404 -> NOT_FOUND thrown and cache EMPTY, with and without deferStore', async () => {
  for (const deferStore of [false, true]) {
    const storage = new FakeStorage();
    await warm(storage);
    await keepOnly(storage, ['drums']);
    const realMatch = storage.c.match.bind(storage.c);
    storage.c.match = (k) => (storage.c.abs(k).endsWith('/drums') ? new Promise(() => {}) : realMatch(k));
    const f = goneFetch(() => new Response('', { status: 403 }));
    await assert.rejects(load(f, storage, { deferStore, cacheMore: { opTimeoutMs: 30 } }), (e) => e.code === 'NOT_FOUND');
    assert.deepEqual(storage.stems(), [], `deferStore=${deferStore}: a gone job is purged before the load throws`);
  }
});

test('B1: commitStem after the caller aborted (loadStems already returned) is false and writes nothing', async () => {
  const storage = new FakeStorage();
  const ac = new AbortController();
  const loaded = await load(makeFetch(), storage, { deferStore: true, signal: ac.signal });
  ac.abort();
  storage.log.length = 0;
  assert.equal(await loaded.commitStem('drums', loaded.sources[0].bytes), false);
  assert.deepEqual(storage.log, [], 'no put after abort');
  assert.deepEqual(storage.stems(), []);
});

test('B1 (c): a heal download whose refresh says the job is gone purges the job at once', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const f = goneFetch((n) => (n === 'bass' ? new Response('', { status: 403 }) : null));
  const loaded = await load(f, storage, { deferStore: true });
  assert.deepEqual(f.calls.stems, [], 'all six served from the cache');
  assert.equal(await loaded.healStem('bass', loaded.sources[1].bytes), null, 'the fresh copy never arrived');
  assert.equal(loaded.healOutcome('bass'), 'refresh_failed');
  assert.deepEqual(storage.stems(), [], 'purged before healStem resolves, not only in finish()');
  assert.equal(await loaded.commitStem('drums', loaded.sources[0].bytes), false);
});

test('G13: that gone-purge is bounded: a Cache keys() that never settles cannot hold healStem', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const f = goneFetch((n) => (n === 'bass' ? new Response('', { status: 403 }) : null));
  const loaded = await load(f, storage, { deferStore: true, cacheMore: { opTimeoutMs: 30 } });
  assert.deepEqual(f.calls.stems, [], 'all six served from the cache');
  storage.c.keys = () => new Promise(() => {});
  const t0 = Date.now();
  assert.equal(await within(loaded.healStem('bass', loaded.sources[1].bytes), 1500, 'healStem'), null);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(loaded.healOutcome('bass'), 'refresh_failed');
});

// ─── R1 B3: abort paths of a CACHE-origin heal ───────────────────────────────

test('B3: abort, then healStem on a cache-origin stem -> null, no storage op, no GET', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const ac = new AbortController();
  const f = makeFetch();
  const loaded = await load(f, storage, { deferStore: true, signal: ac.signal });
  ac.abort();
  storage.log.length = 0;
  assert.equal(await loaded.healStem('bass', loaded.sources[1].bytes), null);
  assert.deepEqual(storage.log, [], 'nothing deleted or stored');
  assert.deepEqual(f.calls.stems, [], 'no stem GET');
  assert.equal(loaded.healOutcome('bass'), null);
});

/** A fetch whose GET for `hang` stems waits for an abort (or gives up after 300 ms); records each GET's signal. */
function hangingFetch(hang) {
  const signals = {};
  const base = makeFetch();
  const fn = async (url, init) => {
    const name = String(url).endsWith('/stems') ? null : new URL(String(url)).pathname.split('/').pop().replace('.opus', '');
    if (name && hang.includes(name)) {
      signals[name] = init?.signal;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(new Response(bytesFor(name), { status: 200 })), 300);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return base.fn(url, init);
  };
  return { fn, calls: base.calls, signals };
}

test('B3: an abort DURING the heal download aborts that GET and healStem resolves null', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const ac = new AbortController();
  const f = hangingFetch(['bass']);
  const loaded = await load(f, storage, { deferStore: true, signal: ac.signal });
  const p = loaded.healStem('bass', loaded.sources[1].bytes);
  while (!f.signals.bass) await new Promise((r) => setTimeout(r, 1));
  ac.abort();
  assert.equal(f.signals.bass.aborted, true, 'the heal GET is cancelled with the page');
  assert.equal(await p, null);
});

test('B3: two concurrent heals: the first finishing does not detach the second one\'s abort', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  storage.corrupt('keys');
  const ac = new AbortController();
  const f = hangingFetch(['keys']);
  const loaded = await load(f, storage, { deferStore: true, signal: ac.signal });
  const pKeys = loaded.healStem('keys', loaded.sources[3].bytes);
  const bass = await loaded.healStem('bass', loaded.sources[1].bytes);
  assert.equal(new Uint8Array(bass)[0], PLAYABLE_STEMS.indexOf('bass') + 1);
  while (!f.signals.keys) await new Promise((r) => setTimeout(r, 1));
  ac.abort();
  assert.equal(f.signals.keys.aborted, true);
  assert.equal(await pKeys, null);
});

// ─── R1 B4: bounds and guards ────────────────────────────────────────────────

test('B4: a cache put that never settles: commitStem resolves false after opTimeoutMs and the next decode starts', async () => {
  const storage = new FakeStorage();
  storage.c.put = () => new Promise(() => {});
  const loaded = await load(makeFetch(), storage, { deferStore: true, cacheMore: { opTimeoutMs: 30, tailTimeoutMs: 50 } });
  const events = [];
  const ctx = new FakeCtx({ events });
  const engine = engineWith(ctx);
  const commits = [];
  await within(
    engine.load(loaded.sources, { onDecoded: async (n, b) => commits.push(await loaded.commitStem(n, b)) }),
    3000,
    'engine.load',
  );
  assert.deepEqual(events, PLAYABLE_STEMS.map((s) => `decode:${s}`), 'every decode ran, one after another');
  assert.deepEqual(commits, PLAYABLE_STEMS.map(() => false));
  assert.equal(live(engine), 6);
  await within(loaded.finish(), 3000, 'finish');
});

test('B4: a cache delete that never settles: the heal still downloads once (never from the cache) and 6 are live', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  storage.c.delete = () => new Promise(() => {});
  const f = makeFetch();
  const { engine } = await within(playerLoad(f, storage, new FakeCtx(), { opTimeoutMs: 30, tailTimeoutMs: 50 }), 3000, 'load');
  assert.deepEqual(f.calls.stems, ['bass'], 'one GET');
  assert.equal(live(engine), 6, 'the corrupt cached copy (not deleted) was not served again');
});

test('B4: an onDecoded that throws never costs the stem', async () => {
  const engine = engineWith(new FakeCtx());
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), {
    onDecoded: () => {
      throw new Error('store blew up');
    },
  });
  assert.equal(live(engine), 6);
  assert.equal(engine.getLoadReport().stems.drums.outcome, 'ok');
});

/** A context whose native decode and fallback reject for `stem` with the given error names, in order. */
function namedFailCtx(stem, names) {
  const ctx = new FakeCtx();
  const real = ctx.decodeAudioData.bind(ctx);
  const queue = [...names];
  ctx.decodeAudioData = async (bytes) => {
    if (NAME_BY_BYTE.get(new Uint8Array(bytes)[0]) === stem) throw { name: queue.shift() };
    return real(bytes);
  };
  return { ctx };
}

test('B4: a decode error NAMED like a URL is reported as "unknown", never the name', async () => {
  const { ctx } = namedFailCtx('bass', ['https://x/y?sig=1', 'https://x/y?sig=1']);
  const engine = engineWith(ctx);
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })));
  assert.equal(engine.getLoadReport().stems.bass.error, 'unknown');
  const ev = degradedLoadEvent({ stemOutcome: { drums: 'network', bass: 'network', guitar: 'network', keys: 'network', vocals: 'network', other: 'network' }, engine: engine.getLoadReport(), manifestState: 'ready' });
  assert.equal(ev.tags['stem.bass'], 'network|unknown');
});

test('B4: four 40-character error names keep the stem tag within 190 characters', async () => {
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((x) => x.repeat(40));
  const { ctx } = namedFailCtx('bass', [a, b]);
  const fbNames = [c, d];
  const engine = new WebAudioPlayEngine({
    createAudioContext: () => ctx,
    scheduleFrame: () => () => {},
    fallbackDecode: async () => {
      throw { name: fbNames.shift() };
    },
  });
  const loaded = await load(makeFetch(), null, { deferStore: true });
  await engine.load(loaded.sources, { heal: (n, bytes) => loaded.healStem(n, bytes) });
  assert.equal(engine.getLoadReport().stems.bass.error, `${a}/fb:${c}>${b}/fb:${d}`);
  const ev = degradedLoadEvent({ stemOutcome: loaded.stemOutcome, healOutcome: (s) => loaded.healOutcome(s), engine: engine.getLoadReport(), manifestState: 'ready' });
  assert.ok(ev.tags['stem.bass'].length <= 190, `tag is ${ev.tags['stem.bass'].length} chars`);
  assert.ok(ev.tags['stem.bass'].startsWith(`network|${a}/fb:${c}>`));
});

test('B4: a DEMO song (shared: true) whose cached stem is corrupt and whose re-download fails: the demo key is deleted', async () => {
  const storage = new FakeStorage();
  await playerLoad(makeFetch(), storage, new FakeCtx(), { shared: true });
  assert.ok(storage.body('bass', 'demo'), 'warmed under the demo scope');
  storage.corrupt('bass', 'demo');
  const f = makeFetch({ stem: (n) => (n === 'bass' ? new Response('', { status: 404 }) : null) });
  const { engine, heals } = await playerLoad(f, storage, new FakeCtx(), { shared: true });
  assert.deepEqual(heals, ['bass']);
  assert.equal(live(engine), 5);
  assert.equal(storage.body('bass', 'demo'), null, 'the undecodable demo copy is gone, not left to fail again');
});

// ─── R1 N1 / N3 ──────────────────────────────────────────────────────────────

test('N1: no event when every missing stem is one the manifest never listed (absent)', async () => {
  const f = makeFetch({ man: () => manifest(['drums', 'bass', 'guitar', 'keys']) });
  const { loaded, engine } = await playerLoad(f, new FakeStorage(), new FakeCtx());
  assert.equal(live(engine), 4);
  assert.equal(degradedLoadEvent({ stemOutcome: loaded.stemOutcome, engine: engine.getLoadReport(), manifestState: loaded.manifestState }), null);
  // an absent stem beside a real fault still reports, and names both
  const { loaded: l2, engine: e2 } = await playerLoad(f, new FakeStorage(), new FakeCtx({ failAlways: ['bass'] }));
  const ev = degradedLoadEvent({ stemOutcome: l2.stemOutcome, engine: e2.getLoadReport(), manifestState: l2.manifestState });
  assert.deepEqual(ev.missing, ['bass', 'vocals', 'other']);
  assert.equal(ev.tags['stem.vocals'], 'absent|-');
  // a stem marked absent that nevertheless reached the decoder and failed is a fault
  const report = { ctxState: 'running', stems: Object.fromEntries(PLAYABLE_STEMS.map((s) => [s, s === 'other' ? { outcome: 'failed', error: 'EncodingError', retried: false, healed: false } : { outcome: 'ok', error: null, retried: false, healed: false }])) };
  const allNet = Object.fromEntries(PLAYABLE_STEMS.map((s) => [s, s === 'other' ? 'absent' : 'network']));
  assert.equal(degradedLoadEvent({ stemOutcome: allNet, engine: report, manifestState: 'partial' }).tags['stem.other'], 'absent|EncodingError');
});

test('N3: release on a FROZEN or SEALED input never costs a decoded stem', async () => {
  for (const lock of [Object.freeze, Object.seal]) {
    const input = lock(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })));
    const engine = engineWith(new FakeCtx());
    await engine.load(input, { release: true });
    assert.equal(live(engine), 6, `${lock.name}: every stem live`);
    assert.equal(input.length, 6);
  }
});

// ─── R1 mutants F3 / F5 / F6 / F18 (fable's weak survivors), pinned ──────────

test('F3: an abort after the heal GET answered (body still arriving) hands nothing back', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const ac = new AbortController();
  let answered = false;
  const base = makeFetch();
  const fn = async (url, init) => {
    if (!String(url).endsWith('/bass.opus?X-Amz-Signature=secret')) return base.fn(url, init);
    answered = true;
    const body = new ReadableStream({
      async pull(c) {
        await new Promise((r) => setTimeout(r, 40));
        c.enqueue(new Uint8Array(bytesFor('bass')));
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-length': '1000' } });
  };
  const loaded = await load({ fn, calls: base.calls }, storage, { deferStore: true, signal: ac.signal });
  const p = loaded.healStem('bass', loaded.sources[1].bytes);
  while (!answered) await new Promise((r) => setTimeout(r, 1));
  ac.abort();
  assert.equal(await p, null, 'bytes that finished arriving after the abort are not handed back');
});

test('F5: an engine disposed while its heal ran does not decode again', async () => {
  const ctx = new FakeCtx({ failAlways: ['bass'] });
  const engine = engineWith(ctx);
  await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), {
    heal: async (_n, b) => {
      engine.dispose();
      return b;
    },
  });
  assert.equal(ctx.attempts.bass, 1, 'no decode on a disposed engine');
  assert.equal(ctx.attempts.guitar, undefined);
});

test('F6: an engine disposed while onDecoded ran releases nothing more', async () => {
  const input = PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) }));
  const engine = engineWith(new FakeCtx());
  await engine.load(input, {
    release: true,
    onDecoded: async () => {
      engine.dispose();
    },
  });
  assert.deepEqual(input.map((s) => s.name), [...PLAYABLE_STEMS], 'the load stopped before touching the input');
});

test('F18: an engine error means no stem counts as live, whatever the per-stem report says', () => {
  const report = { ctxState: 'running', stems: Object.fromEntries(PLAYABLE_STEMS.map((s) => [s, { outcome: 'ok', error: null, retried: false, healed: false }])) };
  const net = Object.fromEntries(PLAYABLE_STEMS.map((s) => [s, 'network']));
  assert.equal(degradedLoadEvent({ stemOutcome: net, engine: report, manifestState: 'ready' }), null);
  const ev = degradedLoadEvent({ stemOutcome: net, engine: report, engineError: 'PLAY_CONTEXT_FAILED', manifestState: 'ready' });
  assert.equal(ev.stemsLive, 0);
  assert.equal(ev.tags.stems_live, '0');
  assert.equal(ev.tags.engine_error, 'PLAY_CONTEXT_FAILED');
});

test('F23: finish() runs the end-of-load cache step once; a second call touches nothing', async () => {
  const storage = new FakeStorage();
  const loaded = await load(makeFetch(), storage, { deferStore: true });
  for (const s of loaded.sources) await loaded.commitStem(s.name, s.bytes);
  await loaded.finish();
  assert.ok(storage.log.includes(`put:index`), 'the open was recorded');
  storage.log.length = 0;
  await loaded.finish();
  assert.deepEqual(storage.log, [], 'no second index write or sweep');
});

test('B3: an abort that lands while the heal deletes the cached copy: no GET follows, null', async () => {
  const storage = new FakeStorage();
  await warm(storage);
  storage.corrupt('bass');
  const ac = new AbortController();
  const f = makeFetch();
  const loaded = await load(f, storage, { deferStore: true, signal: ac.signal });
  const realDelete = storage.c.delete.bind(storage.c);
  storage.c.delete = async (k) => {
    ac.abort();
    return realDelete(k);
  };
  assert.equal(await loaded.healStem('bass', loaded.sources[1].bytes), null);
  assert.deepEqual(f.calls.stems, [], 'no stem GET after the abort');
});
