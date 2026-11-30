// Run: pnpm test (from apps/web)
//
// Stem loader tests (Track 2B). `fetch` is stubbed; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadStems,
  zeroSourceReason,
  StemLoadError,
  MAX_MANIFEST_REFRESHES,
  MAX_STEM_BYTES,
  MAX_IDLE_READS,
  STEM_FETCH_CONCURRENCY,
  MAX_STEM_ATTEMPTS,
  PRESIGN_SAFETY_SEC,
  RETRY_BASE_MS,
} from '../src/lib/play/load-stems.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const JOB = '11111111-2222-3333-4444-555555555555';
const MANIFEST_PATH = `/api/jobs/${JOB}/stems`;

const bytesFor = (s) => new Uint8Array([PLAYABLE_STEMS.indexOf(s) + 1, 9, 9, 9]).buffer;
const manifest = (stems, extra = {}, gen = 0) => ({
  stems: stems.map((s) => ({ stem: s, signed_url: `https://r2.example/${s}.opus?g=${gen}` })),
  expected: [...PLAYABLE_STEMS],
  complete: stems.length === 6,
  state: stems.length === 6 ? 'ready' : 'partial',
  expires_in_sec: 900,
  ...extra,
});
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * Stub fetch. `manifests` is a list of responders, one per manifest call (last one repeats).
 * `stem(name, gen, callIndex)` returns a Response for a stem download.
 */
function makeFetch({ manifests, stem = (n) => new Response(bytesFor(n), { status: 200 }) }) {
  const calls = { manifest: 0, stems: [] };
  const fn = async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    url = String(url);
    if (url.endsWith(MANIFEST_PATH)) {
      const m = manifests[Math.min(calls.manifest, manifests.length - 1)];
      calls.manifest += 1;
      return typeof m === 'function' ? m() : m;
    }
    const u = new URL(url);
    const name = u.pathname.slice(1).replace('.opus', '');
    const gen = Number(u.searchParams.get('g'));
    calls.stems.push({ name, gen });
    return stem(name, gen, calls.stems.length - 1, init);
  };
  return { fn, calls };
}

const names = (xs) => xs.map((x) => x.name ?? x);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` with every timer of > 0 ms it arms RECORDED (the requested delay)
 * and fired at once. The backoff tests assert the exact delays the loader asks
 * for instead of measuring wall time, so they cannot flake on a loaded box.
 */
async function captureDelays(fn) {
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (cb, ms, ...a) => {
    if (ms > 0) delays.push(ms);
    return real(cb, 0, ...a);
  };
  try {
    return { value: await fn(), delays };
  } finally {
    globalThis.setTimeout = real;
  }
}
/** Counts timers of >= 1 s that get armed (real timers, real delays). */
function longTimers() {
  const real = globalThis.setTimeout;
  let n = 0;
  globalThis.setTimeout = (cb, ms, ...a) => {
    if (ms >= 1000) n += 1;
    return real(cb, ms, ...a);
  };
  return { count: () => n, restore: () => (globalThis.setTimeout = real) };
}
/** Event-driven wait: spin on the check queue (no wall-clock deadline) until `pred()` holds. */
const until = async (pred) => {
  for (let i = 0; !pred(); i++) {
    if (i > 1e6) throw new Error('until(): condition never held');
    await new Promise((r) => setImmediate(r));
  }
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const near = (a, b) => Math.abs(a - b) < 1e-9;
/** Wraps a makeFetch double so EVERY call is counted, including ones made on an aborted signal. */
const counting = (fn) => {
  const raw = { manifest: 0, stems: 0 };
  const wrapped = async (url, init) => {
    if (String(url).endsWith(MANIFEST_PATH)) raw.manifest += 1;
    else raw.stems += 1;
    return fn(url, init);
  };
  return { wrapped, raw };
};

test('happy path: 6/6 loaded, nothing missing, bytes match per stem', async () => {
  const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 6);
  assert.deepEqual(out.missing, []);
  assert.equal(calls.manifest, 1);
  // #551: the retry machinery costs a clean load nothing — one GET per stem.
  assert.equal(calls.stems.length, 6, 'a happy path makes no extra requests');
  assert.equal(out.stemFailures.retries, 0);
  for (const s of out.sources) {
    assert.deepEqual(new Uint8Array(s.bytes), new Uint8Array(bytesFor(s.name)));
  }
});

test('downloads run concurrently, but never more than STEM_FETCH_CONCURRENCY at once (#551)', async () => {
  let inFlight = 0;
  let peak = 0;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  await loadStems(JOB, { fetch: fn });
  assert.equal(STEM_FETCH_CONCURRENCY, 3);
  assert.equal(peak, STEM_FETCH_CONCURRENCY, 'parallel up to the limit, not serial and not all six');
});

test('complete:false with one stem absent: present returned, absent in missing, no throw', async () => {
  const present = PLAYABLE_STEMS.filter((s) => s !== 'drums');
  const { fn, calls } = makeFetch({ manifests: [json(manifest(present))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(names(out.sources), present);
  assert.deepEqual(out.missing, ['drums']);
  assert.equal(calls.stems.length, 5);
});

test('complete:true but a stem absent from the list is still reported missing (do not trust the flag)', async () => {
  const present = PLAYABLE_STEMS.filter((s) => s !== 'vocals');
  const { fn } = makeFetch({ manifests: [json(manifest(present, { complete: true }))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['vocals']);
});

test('one stem download 404s: goes to missing, others load, no throw, no refresh', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => (n === 'bass' ? new Response('nope', { status: 404 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['bass']);
  assert.equal(out.sources.length, 5);
  assert.equal(calls.manifest, 1);
});

test('one stem download throws a network error EVERY time: goes to missing after the retries', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n === 'keys') throw new TypeError('network down');
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(calls.stems.filter((c) => c.name === 'keys').length, MAX_STEM_ATTEMPTS);
  assert.equal(out.stemFailures.network, 1, 'counted once, as a final outcome, not once per attempt');
});

test('403 (expired URL): manifest re-fetched once, stem retried with the FRESH url, succeeds', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: (n, gen) =>
      n === 'guitar' && gen === 0 ? new Response('expired', { status: 403 }) : new Response(bytesFor(n), { status: 200 }),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, []);
  assert.equal(out.sources.length, 6);
  assert.equal(calls.manifest, 2);
  assert.deepEqual(calls.stems.filter((c) => c.name === 'guitar').map((c) => c.gen), [0, 1]);
});

test('all six 403 together: ONE shared refresh (single-flight), all recover', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: (n, gen) => (gen === 0 ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 6);
  assert.equal(calls.manifest, 2, 'initial + exactly one refresh');
});

test('retry is BOUNDED: perpetual 403 stops at 3 manifest calls (1 + 2 refreshes), stem goes missing', async () => {
  assert.equal(MAX_MANIFEST_REFRESHES, 2);
  // A responder, not a single Response: a Response body is single-use, so
  // reusing one object makes every refresh after the first fail with
  // MANIFEST_INVALID. That used to be swallowed, and this test passed for the
  // wrong reason — it was exercising a failing refresh, not a spent budget.
  const { fn, calls } = makeFetch({
    manifests: [() => json(manifest(PLAYABLE_STEMS))],
    stem: (n) => (n === 'drums' ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums']);
  assert.equal(calls.manifest, 3);
  assert.equal(calls.stems.filter((c) => c.name === "drums").length, 3);
});

// NB: bounded PER CALL only. There is no cross-call memory, so this is not a
// retry-storm bound — 30 sequential all-403 loads make 90 manifest requests
// against a 60/min/IP route. Honouring retryAfterSec is the caller's job.
test('bounded within one call even when ALL stems 403 forever', async () => {
  const { fn, calls } = makeFetch({
    manifests: [() => json(manifest(PLAYABLE_STEMS))], // fresh body per refresh
    stem: () => new Response('x', { status: 403 }),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 0);
  assert.equal(out.missing.length, 6);
  assert.equal(calls.manifest, 3);
  assert.ok(calls.stems.length <= 18);
  // Every refresh SUCCEEDED here; the URLs simply stayed dead. So there is no
  // nameable failure, and per the zero-source rule this returns rather than
  // throws. Contrast the next test.
  assert.equal(out.refreshFailure, null);
});

test('manifest 429 is distinguishable (RATE_LIMITED) and carries Retry-After; no stem fetched', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json({ error_code: 'RATE_LIMITED', message: 'slow down' }, 429, { 'retry-after': '30' })],
  });
  await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => {
    assert.ok(e instanceof StemLoadError);
    assert.equal(e.code, 'RATE_LIMITED');
    assert.equal(e.status, 429);
    assert.equal(e.retryAfterSec, 30);
    return true;
  });
  assert.equal(calls.stems.length, 0);
});

test('429 on a REFRESH with no stem loaded throws RATE_LIMITED, not a silent "stem missing"', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error_code: 'RATE_LIMITED' }, 429)],
    stem: () => new Response('x', { status: 403 }),
  });
  await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => e.code === 'RATE_LIMITED');
});

test('manifest 404 -> NOT_FOUND; manifest 502 -> MANIFEST_FAILED; bad JSON/shape -> MANIFEST_INVALID', async () => {
  for (const [res, code] of [
    [json({ error_code: 'NOT_FOUND' }, 404), 'NOT_FOUND'],
    [json({ error_code: 'STEM_LIST_FAILED' }, 502), 'MANIFEST_FAILED'],
    [new Response('<html>', { status: 200 }), 'MANIFEST_INVALID'],
    [json({ nope: true }), 'MANIFEST_INVALID'],
    [json(null), 'MANIFEST_INVALID'],
  ]) {
    const { fn } = makeFetch({ manifests: [res] });
    await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => e.code === code, code);
  }
});

test('abort mid-flight: rejects ABORTED, in-flight downloads receive the abort, nothing resolves as a partial success', async () => {
  const ac = new AbortController();
  let sawAbort = 0;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n, _g, _i, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          sawAbort += 1;
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
  });
  // Count EVERY call, including ones made with an already-aborted signal: an
  // injected fetch need not honour that, so the loader must not make them.
  let fetchCalls = 0;
  const counted = (url, init) => {
    fetchCalls += 1;
    return fn(url, init);
  };
  const p = loadStems(JOB, { fetch: counted, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await assert.rejects(p, (e) => e instanceof StemLoadError && e.code === 'ABORTED');
  // #551: only STEM_FETCH_CONCURRENCY were in flight; the rest never started.
  assert.equal(sawAbort, STEM_FETCH_CONCURRENCY);
  assert.equal(calls.stems.length, STEM_FETCH_CONCURRENCY, 'no queued stem starts after the abort');
  assert.equal(fetchCalls, 1 + STEM_FETCH_CONCURRENCY, 'manifest + the first wave, and no call at all after the abort');
});

test('already-aborted signal: rejects ABORTED without touching the network', async () => {
  const ac = new AbortController();
  ac.abort();
  const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))] });
  await assert.rejects(loadStems(JOB, { fetch: fn, signal: ac.signal }), (e) => e.code === 'ABORTED');
  assert.equal(calls.manifest, 0);
});

test('sources follow PLAYABLE_STEMS order even when manifest and completion order are scrambled', async () => {
  const scrambled = ['other', 'vocals', 'keys', 'guitar', 'bass', 'drums'];
  const delay = { other: 1, vocals: 5, keys: 10, guitar: 15, bass: 20, drums: 25 };
  const { fn } = makeFetch({
    manifests: [json(manifest(scrambled))],
    stem: async (n) => {
      await new Promise((r) => setTimeout(r, 30 - delay[n]));
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(names(out.sources), [...PLAYABLE_STEMS]);
});

test('missing is also in PLAYABLE_STEMS order', async () => {
  const { fn } = makeFetch({ manifests: [json(manifest(['guitar', 'bass']))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums', 'keys', 'vocals', 'other']);
});

// ── adversarial ──────────────────────────────────────────────────────────────

test('zero stems in manifest: returns all six missing, no throw, no stem fetch', async () => {
  const { fn, calls } = makeFetch({ manifests: [json(manifest([], { state: 'encode_failed' }))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.sources, []);
  assert.deepEqual(out.missing, [...PLAYABLE_STEMS]);
  assert.equal(calls.stems.length, 0);
});

test('stem name not in PLAYABLE_STEMS is ignored (never fetched, never returned)', async () => {
  const m = manifest(PLAYABLE_STEMS);
  m.stems.push({ stem: 'kazoo', signed_url: 'https://r2.example/kazoo.opus?g=0' });
  m.stems.push({ stem: '__proto__', signed_url: 'https://r2.example/p.opus?g=0' });
  const { fn, calls } = makeFetch({ manifests: [json(m)] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(names(out.sources), [...PLAYABLE_STEMS]);
  assert.ok(!calls.stems.some((c) => c.name === 'kazoo' || c.name === 'p'));
});

test('duplicate stem entries: first wins, one source, one fetch', async () => {
  const m = manifest(PLAYABLE_STEMS);
  m.stems.push({ stem: 'drums', signed_url: 'https://r2.example/drums.opus?g=7' });
  const { fn, calls } = makeFetch({ manifests: [json(m)] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.filter((s) => s.name === 'drums').length, 1);
  assert.deepEqual(calls.stems.filter((c) => c.name === 'drums'), [{ name: 'drums', gen: 0 }]);
});

test('URL that 200s with an empty body is missing, not a zero-length source', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => (n === 'other' ? new Response(new ArrayBuffer(0), { status: 200 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['other']);
  assert.ok(out.sources.every((s) => s.bytes.byteLength > 0));
});

test('expires_in_sec of 0 / negative / NaN-ish is not trusted and does not cause a refresh loop', async () => {
  for (const v of [0, -5, null, 'soon']) {
    const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS, { expires_in_sec: v }))] });
    const out = await loadStems(JOB, { fetch: fn });
    assert.equal(out.sources.length, 6, String(v));
    assert.equal(calls.manifest, 1, String(v));
  }
});

test('bad signed_url entries (non-string, javascript:, empty) are treated as absent', async () => {
  const m = manifest(PLAYABLE_STEMS);
  m.stems[0].signed_url = 'javascript:alert(1)';
  m.stems[1].signed_url = '';
  m.stems[2].signed_url = 42;
  const { fn } = makeFetch({ manifests: [json(m)] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums', 'bass', 'guitar']);
});

test('a refreshed manifest that DROPS a stem makes it missing rather than looping', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS.filter((s) => s !== 'keys'), {}, 1))],
    stem: (n, gen) => (n === 'keys' && gen === 0 ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(calls.manifest, 2);
});

test('jobId is URL-encoded into the manifest path', async () => {
  let seen;
  const fn = async (url) => {
    seen = String(url);
    return json(manifest([]));
  };
  await loadStems('a/b?c', { fetch: fn });
  assert.equal(seen, '/api/jobs/a%2Fb%3Fc/stems');
});

// ── single-flight: the generation counter, specifically ───────────────────────
// The `inflight` guard alone passes a test where all six stems 403 in the same
// instant. These pin the OTHER guard: `generation`, which exists for the 403
// that lands AFTER a refresh has already finished.

test('generation counter: a 403 after the refresh completes reuses it — exactly 2 manifest calls', async () => {
  // drums 403s at t=0 and starts the refresh; the refresh itself takes 60 ms.
  //   bass 403s at t=30, DURING the refresh  -> joins the in-flight one.
  // guitar 403s at t=120, AFTER it finished  -> must notice the generation has
  //   moved past what it saw and retry on the fresh URL, NOT start a second
  //   refresh. Deleting either `if (generation > seen) return` or
  //   `generation += 1` makes this a 3rd manifest call.
  const first403AtMs = { drums: 0, bass: 30, guitar: 120 };
  let manifestIndex = 0;
  let manifestsDone = 0;
  const downloadedOn = [];
  const { fn, calls } = makeFetch({
    manifests: [
      async () => {
        const i = manifestIndex++;
        if (i > 0) await sleep(60);
        manifestsDone += 1;
        return json(manifest(PLAYABLE_STEMS, {}, i));
      },
    ],
    stem: async (n, gen) => {
      if (gen === 0 && n in first403AtMs) {
        await sleep(first403AtMs[n]);
        return new Response('x', { status: 403 });
      }
      downloadedOn.push({ name: n, gen, manifestsDone });
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 6);
  assert.deepEqual(out.missing, []);
  assert.equal(calls.manifest, 2, 'the late 403 must reuse the finished refresh, not start another');
  assert.deepEqual(calls.stems.filter((c) => c.name === 'guitar').map((c) => c.gen), [0, 1]);
  for (const d of downloadedOn) {
    if (d.manifestsDone >= 2) assert.equal(d.gen, 1, `${d.name} downloaded on a stale generation`);
  }
});

// ── a failed REFRESH must not throw away stems that already downloaded ───────

test('refresh 429 after 5 stems downloaded: 5/6 returned, 403 stem missing, rate limit surfaced', async () => {
  // Story 5: the job expiring mid-load is exactly when a partial is worth most.
  // The five good stems are still in flight when the 429 lands, so this also
  // pins that we no longer abort siblings holding valid URLs.
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error_code: 'RATE_LIMITED' }, 429, { 'retry-after': '20' })],
    stem: async (n) => {
      if (n === 'other') return new Response('x', { status: 403 });
      await sleep(20);
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(names(out.sources), PLAYABLE_STEMS.filter((s) => s !== 'other'));
  assert.deepEqual(out.missing, ['other']);
  assert.equal(out.refreshFailure?.code, 'RATE_LIMITED');
  assert.equal(out.refreshFailure?.status, 429);
  assert.equal(out.refreshFailure?.retryAfterSec, 20);
  assert.equal(calls.manifest, 2, 'a route that just refused us is not asked again');
  assert.deepEqual(
    calls.stems.filter((c) => c.name === 'other').map((c) => c.gen),
    [0],
    'once the refresh is refused the dead URL must not be re-tried',
  );
});

test('refresh 404 (job expired mid-load) also degrades rather than discarding good stems', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error_code: 'NOT_FOUND' }, 404)],
    stem: (n) => (n === 'keys' ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 5);
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(out.refreshFailure?.code, 'NOT_FOUND');
  assert.equal(out.refreshFailure?.status, 404);
});

test('refresh 429 with NOTHING downloaded still throws RATE_LIMITED and carries Retry-After', async () => {
  // Zero sources is a failed load, not a degraded player: the caller needs the
  // code to decide when to come back. Removing the throw makes this pass as an
  // empty "success".
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error_code: 'RATE_LIMITED' }, 429, { 'retry-after': '45' })],
    stem: () => new Response('x', { status: 403 }),
  });
  await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => {
    assert.ok(e instanceof StemLoadError);
    assert.equal(e.code, 'RATE_LIMITED');
    assert.equal(e.retryAfterSec, 45);
    return true;
  });
});

test('refreshFailure is null on a clean load and on an ordinarily degraded one', async () => {
  const clean = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))] });
  assert.equal((await loadStems(JOB, { fetch: clean.fn })).refreshFailure, null);
  const degraded = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS.filter((s) => s !== 'bass')))] });
  const out = await loadStems(JOB, { fetch: degraded.fn });
  assert.deepEqual(out.missing, ['bass']);
  assert.equal(out.refreshFailure, null, 'a plain missing stem is not a refresh failure');
});

// ── byte bound ───────────────────────────────────────────────────────────────

test('a stem declaring a Content-Length over MAX_STEM_BYTES is refused without draining the body', async () => {
  // The stream is infinite: were the declared length ignored, the running count
  // would have to pull ~16 MiB of it before bailing. undici pre-pulls exactly
  // one chunk when it wraps a ReadableStream into a Response, before `loadStems`
  // sees it at all, so 1 is the floor here — not 0.
  const CHUNK = 1024 * 1024;
  let chunksPulled = 0;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          chunksPulled += 1;
          c.enqueue(new Uint8Array(CHUNK));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': String(MAX_STEM_BYTES + 1) } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums']);
  assert.equal(out.sources.length, 5);
  assert.ok(chunksPulled <= 1, `read ${chunksPulled} MiB; the declared length alone must refuse it`);
});

test('a stem that lies about (or omits) Content-Length is cut off by the running byte count', async () => {
  // 64 MB with no Content-Length at all: the only defence is counting as we read.
  const CHUNK = 1024 * 1024;
  let chunksPulled = 0;
  let cancelled = false;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'vocals') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          chunksPulled += 1;
          if (chunksPulled > 64) return c.close();
          c.enqueue(new Uint8Array(CHUNK).fill(7));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 }); // no content-length
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['vocals']);
  assert.ok(out.sources.every((s) => s.bytes.byteLength <= MAX_STEM_BYTES));
  // 16 MiB accumulate, the 17th crosses the cap and we cancel, plus undici's
  // one-chunk prefetch = 18. The point is that it is ~17, not 64.
  assert.ok(
    chunksPulled <= MAX_STEM_BYTES / CHUNK + 4,
    `stopped after ${chunksPulled} MiB; must bail at the cap, not read all 64`,
  );
  assert.ok(cancelled, 'the oversize transfer must be cancelled, not just ignored');
});

test('abort while a refresh is in flight: rejects ABORTED and starts no further manifest call', async () => {
  const ac = new AbortController();
  let manifestIndex = 0;
  const { fn, calls } = makeFetch({
    manifests: [
      async () => {
        const i = manifestIndex++;
        if (i > 0) await sleep(200);
        return json(manifest(PLAYABLE_STEMS, {}, i));
      },
    ],
    stem: (n, gen) => (gen === 0 ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const p = loadStems(JOB, { fetch: fn, signal: ac.signal });
  await sleep(30);
  assert.equal(calls.manifest, 2, 'the refresh is in flight by now');
  const stemsBefore = calls.stems.length;
  ac.abort();
  await assert.rejects(p, (e) => e instanceof StemLoadError && e.code === 'ABORTED');
  await sleep(30);
  assert.equal(calls.manifest, 2);
  assert.equal(calls.stems.length, stemsBefore, 'no download starts after the abort');
});

test('a stem exactly at MAX_STEM_BYTES is accepted; one byte over is missing', async () => {
  // Declared AND actual length are both at the boundary, so this pins `>` (not
  // `>=`) on both gates.
  for (const [size, expectOk] of [
    [MAX_STEM_BYTES, true],
    [MAX_STEM_BYTES + 1, false],
  ]) {
    const { fn } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS))],
      stem: (n) =>
        n === 'bass'
          ? new Response(new Uint8Array(size).fill(3), {
              status: 200,
              headers: { 'content-length': String(size) },
            })
          : new Response(bytesFor(n), { status: 200 }),
    });
    const out = await loadStems(JOB, { fetch: fn });
    const bass = out.sources.find((s) => s.name === 'bass');
    if (expectOk) {
      assert.equal(bass?.bytes.byteLength, MAX_STEM_BYTES, 'the cap is inclusive');
      assert.deepEqual(out.missing, []);
    } else {
      assert.equal(bass, undefined);
      assert.deepEqual(out.missing, ['bass'], String(size));
    }
  }
});

test('a real-sized stem streamed in many chunks is reassembled byte-for-byte', async () => {
  // The bounded reader rebuilds the body itself, so prove it does not corrupt or
  // reorder it across chunk boundaries.
  const payload = new Uint8Array(300_000).map((_, i) => (i * 31 + 7) & 0xff);
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'guitar') return new Response(bytesFor(n), { status: 200 });
      let at = 0;
      const body = new ReadableStream({
        pull(c) {
          if (at >= payload.length) return c.close();
          c.enqueue(payload.slice(at, at + 7919));
          at += 7919;
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  const guitar = out.sources.find((s) => s.name === 'guitar');
  assert.deepEqual(new Uint8Array(guitar.bytes), payload);
});

test('a fetch double with no readable body still gets the cap applied after the fact', async () => {
  // jsdom shims and hand-rolled doubles return objects without `.body`.
  const fn = async (url) => {
    if (String(url).endsWith(MANIFEST_PATH)) return json(manifest(PLAYABLE_STEMS));
    const big = String(url).includes('drums');
    return { status: 200, ok: true, arrayBuffer: async () => new ArrayBuffer(big ? MAX_STEM_BYTES + 1 : 4) };
  };
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums']);
  assert.equal(out.sources.length, 5);
});

// ── a refresh failure of ANY kind is recorded, never swallowed ────────────────
// Previously only 429/404 were. A refresh that 5xx'd, failed the network or
// returned junk left `refreshFailure` null AND let the known-dead URL be
// re-fetched for the rest of the budget.

for (const [label, responder, code] of [
  ['502', () => json({ error_code: 'STEM_LIST_FAILED' }, 502), 'MANIFEST_FAILED'],
  ['network error', () => { throw new TypeError('network down'); }, 'MANIFEST_FAILED'],
  ['invalid JSON', () => new Response('<html>', { status: 200 }), 'MANIFEST_INVALID'],
  ['valid JSON, wrong shape', () => json({ nope: true }), 'MANIFEST_INVALID'],
]) {
  test(`refresh ${label}: 5/6 kept, cause named as ${code}, dead URL not re-fetched`, async () => {
    let i = 0;
    const { fn, calls } = makeFetch({
      manifests: [
        () => {
          i += 1;
          return i === 1 ? json(manifest(PLAYABLE_STEMS)) : responder();
        },
      ],
      stem: (n) => (n === 'vocals' ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
    });
    const out = await loadStems(JOB, { fetch: fn });
    assert.equal(out.sources.length, 5, label);
    assert.deepEqual(out.missing, ['vocals']);
    assert.equal(out.refreshFailure?.code, code, label);
    assert.equal(calls.manifest, 2, 'the failing route is not asked a second time');
    assert.deepEqual(
      calls.stems.filter((c) => c.name === 'vocals').map((c) => c.gen),
      [0],
      'the dead URL must not be re-fetched once the refresh has failed',
    );
  });
}

test('refresh 502 with NOTHING loaded throws MANIFEST_FAILED rather than returning an empty success', async () => {
  let i = 0;
  const { fn } = makeFetch({
    manifests: [
      () => {
        i += 1;
        return i === 1 ? json(manifest(PLAYABLE_STEMS)) : json({ error_code: 'STEM_LIST_FAILED' }, 502);
      },
    ],
    stem: () => new Response('x', { status: 403 }),
  });
  await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => {
    assert.ok(e instanceof StemLoadError);
    assert.equal(e.code, 'MANIFEST_FAILED');
    return true;
  });
});

// ── a stem-level 429 is a rate limit too, and must not report null ───────────

test('a stem object answering 429: stem missing, but the rate limit is named with its Retry-After', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) =>
      n === 'keys'
        ? new Response('slow down', { status: 429, headers: { 'retry-after': '12' } })
        : new Response(bytesFor(n), { status: 200 }),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 5);
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(out.refreshFailure?.code, 'RATE_LIMITED');
  assert.equal(out.refreshFailure?.status, 429);
  assert.equal(out.refreshFailure?.retryAfterSec, 12);
  assert.equal(calls.manifest, 1, 'a stem 429 is not an expiry; it must not trigger a refresh');
});

test('all six stems 429: nothing loaded, so RATE_LIMITED is thrown', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: () => new Response('x', { status: 429, headers: { 'retry-after': '7' } }),
  });
  await assert.rejects(loadStems(JOB, { fetch: fn }), (e) => {
    assert.equal(e.code, 'RATE_LIMITED');
    assert.equal(e.retryAfterSec, 7);
    return true;
  });
});

// ── the zero-source rule, both halves side by side ───────────────────────────

test('zero sources with no nameable failure is a RETURNED result, not a throw', async () => {
  // The manifest lists nothing: the encode produced no stems. A job state, not
  // a load error. Pinned next to the throwing case so the rule cannot drift.
  const { fn } = makeFetch({ manifests: [json(manifest([], { state: 'encode_failed' }))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.sources, []);
  assert.deepEqual(out.missing, [...PLAYABLE_STEMS]);
  assert.equal(out.refreshFailure, null);
});

test('zero sources because every stem 404s is also a RETURNED result', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: () => new Response('gone', { status: 404 }),
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.sources, []);
  assert.equal(out.missing.length, 6);
  assert.equal(out.refreshFailure, null);
});

// ── byte bound: the branches the first sweep missed ──────────────────────────

test('a bodyless fetch double returning 0 bytes is missing, not a zero-length source', async () => {
  // The empty-body test above uses a real Response, which HAS a .body, so it
  // only ever exercises the streaming path. This reaches the fallback branch.
  const fn = async (url) => {
    if (String(url).endsWith(MANIFEST_PATH)) return json(manifest(PLAYABLE_STEMS));
    const empty = String(url).includes('other');
    return { status: 200, ok: true, arrayBuffer: async () => new ArrayBuffer(empty ? 0 : 4) };
  };
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['other']);
  assert.equal(out.sources.length, 5);
});

test('the over-cap Content-Length gate cancels the body rather than abandoning it', async () => {
  let cancelled = false;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(1024));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': String(MAX_STEM_BYTES + 1) } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['drums']);
  assert.ok(cancelled, 'the cheap gate must terminate the response, not just drop it');
});

test('a body LONGER than its Content-Length is refused rather than overrunning the buffer', async () => {
  // The pre-sized path trusts Content-Length for sizing only. A sender that
  // declares 1 KiB and then streams more is non-conformant; it must not be able
  // to write past the buffer or smuggle bytes in.
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'bass') return new Response(bytesFor(n), { status: 200 });
      let sent = 0;
      const body = new ReadableStream({
        pull(c) {
          sent += 1;
          if (sent > 40) return c.close();
          c.enqueue(new Uint8Array(1024 * 1024).fill(5)); // 40 MiB behind a 1 KiB CL
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '1024' } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['bass']);
  assert.ok(out.sources.every((s) => s.bytes.byteLength <= MAX_STEM_BYTES));
});

test('a body SHORTER than its Content-Length yields exactly the bytes received', async () => {
  const payload = new Uint8Array(5000).map((_, i) => (i * 13 + 1) & 0xff);
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'guitar') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        start(c) {
          c.enqueue(payload);
          c.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '999999' } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  const guitar = out.sources.find((s) => s.name === 'guitar');
  assert.equal(guitar.bytes.byteLength, 5000, 'not the 999999 the header claimed');
  assert.deepEqual(new Uint8Array(guitar.bytes), payload);
});

test('malformed Content-Length headers never widen the cap', async () => {
  // Each is paired with a 40 MiB body: whatever the header parses to, the
  // running count is what must stop it.
  for (const cl of ['-1', 'abc', '0', '1e99', '  16777216  ', '100, 100', '0x1000000', '']) {
    const { fn } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS))],
      stem: (n) => {
        if (n !== 'vocals') return new Response(bytesFor(n), { status: 200 });
        let sent = 0;
        const body = new ReadableStream({
          pull(c) {
            sent += 1;
            if (sent > 40) return c.close();
            c.enqueue(new Uint8Array(1024 * 1024).fill(9));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-length': cl } });
      },
    });
    const out = await loadStems(JOB, { fetch: fn });
    assert.deepEqual(out.missing, ['vocals'], `content-length: ${JSON.stringify(cl)}`);
    assert.ok(
      out.sources.every((s) => s.bytes.byteLength <= MAX_STEM_BYTES),
      `content-length: ${JSON.stringify(cl)}`,
    );
  }
});

test('an endless stream of EMPTY chunks is abandoned instead of spinning forever', async () => {
  // `total` never grows, so the byte cap cannot bound this; MAX_IDLE_READS does.
  // Without the bound the read loop never yields and the whole test times out.
  let reads = 0;
  let cancelled = false;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'keys') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          reads += 1;
          c.enqueue(new Uint8Array(0));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(out.sources.length, 5);
  assert.ok(cancelled, 'the stalled transfer must be cancelled');
  assert.ok(reads >= MAX_IDLE_READS, `only ${reads} reads; the bound should have been reached`);
  assert.ok(reads < MAX_IDLE_READS * 4, `${reads} reads; must stop promptly at the bound`);
});

test('a timer still fires while a stem body is streaming (the read loop yields)', async () => {
  // Guards the premise behind documenting AbortSignal.timeout as the caller's
  // lever: if the read loop starved the event loop, no timeout could ever fire.
  let ticked = false;
  const t = setTimeout(() => {
    ticked = true;
  }, 5);
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      let sent = 0;
      const body = new ReadableStream({
        pull(c) {
          sent += 1;
          if (sent > 2000) return c.close();
          c.enqueue(new Uint8Array(0)); // no progress, but bounded
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  await loadStems(JOB, { fetch: fn });
  clearTimeout(t);
  assert.ok(ticked, 'the event loop was starved by the body read');
});

test('AbortSignal.timeout actually fires while a stem body is stalled on empty chunks', async () => {
  // The whole point of yielding on the no-progress path: this is the mitigation
  // the header documents, so it has to be real rather than aspirational.
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'bass') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(0)); // endless, no progress
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const started = Date.now();
  await assert.rejects(
    loadStems(JOB, { fetch: fn, signal: AbortSignal.timeout(40) }),
    (e) => e instanceof StemLoadError && e.code === 'ABORTED',
  );
  assert.ok(Date.now() - started < 4000, 'the timeout must interrupt the stall, not wait it out');
});

test('an over-declared body is refused CLEANLY — cancelled, not left to throw a RangeError', async () => {
  // Without the explicit guard the oversized write throws RangeError and the
  // stem still ends up missing, so the outcome alone cannot tell the two apart.
  // The difference that matters is whether the transfer is terminated.
  let cancelled = false;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'bass') return new Response(bytesFor(n), { status: 200 });
      const body = new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(4096).fill(5)); // endless, behind a 1 KiB CL
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '1024' } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, ['bass']);
  assert.ok(cancelled, 'an over-declared body must be cancelled, not abandoned mid-write');
});

test('a fractional Content-Length is treated as absent, not used for pre-sizing', async () => {
  // `new Uint8Array(3.5)` does not throw — it silently truncates to 3. So a
  // fractional length that got trusted would size the buffer short, the
  // over-declared guard would then fire, and a perfectly good 10-byte stem
  // would be dropped. A Content-Length we cannot use is treated as absent, and
  // the body is bounded by MAX_STEM_BYTES alone.
  const payload = new Uint8Array([11, 22, 33, 44, 55, 66, 77, 88, 99, 10]);
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'keys') return new Response(bytesFor(n), { status: 200 });
      return new Response(payload, { status: 200, headers: { 'content-length': '3.5' } });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(out.missing, []);
  const keys = out.sources.find((s) => s.name === 'keys');
  assert.deepEqual(new Uint8Array(keys.bytes), payload);
});

test('a timer fires during a body of many small NON-empty chunks', async () => {
  // The no-progress yield cannot cover this: these reads all make progress, so
  // only the periodic yield keeps the event loop alive.
  let ticked = false;
  const t = setTimeout(() => {
    ticked = true;
  }, 5);
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'vocals') return new Response(bytesFor(n), { status: 200 });
      let sent = 0;
      const body = new ReadableStream({
        pull(c) {
          sent += 1;
          if (sent > 8000) return c.close();
          c.enqueue(new Uint8Array(1).fill(3)); // 1 byte at a time, from memory
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  clearTimeout(t);
  assert.equal(out.sources.find((s) => s.name === 'vocals').bytes.byteLength, 8000);
  assert.ok(ticked, 'a progress-making read loop must still yield to the event loop');
});

test('empty chunks interspersed with real data do not abandon a body that is progressing', async () => {
  // The idle counter has to reset on every real chunk, or a sender that emits
  // more than MAX_IDLE_READS empty chunks IN TOTAL would be dropped despite
  // delivering the whole stem.
  const realChunks = 40;
  const emptiesEach = Math.ceil((MAX_IDLE_READS * 2) / realChunks);
  let sent = 0;
  let emptied = 0;
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      if (n !== 'other') return new Response(bytesFor(n), { status: 200 });
      let pending = 0;
      const body = new ReadableStream({
        pull(c) {
          if (pending > 0) {
            pending -= 1;
            emptied += 1;
            return c.enqueue(new Uint8Array(0));
          }
          if (sent >= realChunks) return c.close();
          sent += 1;
          pending = emptiesEach;
          c.enqueue(new Uint8Array(10).fill(1));
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.ok(emptied > MAX_IDLE_READS, `only ${emptied} empty chunks; the test must exceed the bound`);
  assert.deepEqual(out.missing, [], 'a progressing body must not be dropped for interspersed empties');
  assert.equal(out.sources.find((s) => s.name === 'other').bytes.byteLength, realChunks * 10);
});

test('a refresh that throws a non-StemLoadError is still recorded as MANIFEST_FAILED', async () => {
  // Defensive branch: every throw inside fetchManifest builds a StemLoadError
  // today, so this needs a response double that throws on property access.
  let i = 0;
  const fn = async (url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    url = String(url);
    if (url.endsWith(MANIFEST_PATH)) {
      i += 1;
      if (i === 1) return json(manifest(PLAYABLE_STEMS));
      return {
        get status() {
          throw new RangeError('exploding response double');
        },
      };
    }
    return url.includes('drums') ? new Response('x', { status: 403 }) : new Response(new Uint8Array([1, 2]), { status: 200 });
  };
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(out.sources.length, 5);
  assert.deepEqual(out.missing, ['drums']);
  assert.equal(out.refreshFailure?.code, 'MANIFEST_FAILED');
  assert.equal(i, 2, 'the exploding route is not asked again');
});

// ── first-run honesty: WHY did nothing play? ─────────────────────────────────
// Before this, `parseManifest` dropped the route's `state` and every failed
// stem download was a bare `return null`, so an encoder failure, a legacy job and
// a browser that could not reach storage (a missing R2 CORS rule) all came back
// as the same `{ sources: [], refreshFailure: null }` and the UI told all three
// "processed before play-along audio was kept".

const ZERO = { sources: [], manifestState: null, stemFailures: { listed: 0, network: 0, http: 0, body: 0 } };

test('manifestState carries the route\'s own state through, and an unknown one is null', async () => {
  for (const state of ['ready', 'partial', 'unavailable', 'encode_failed']) {
    const { fn } = makeFetch({ manifests: [json(manifest([], { state }))] });
    assert.equal((await loadStems(JOB, { fetch: fn })).manifestState, state);
  }
  for (const state of ['exploded', 7, null, undefined, '__proto__']) {
    const { fn } = makeFetch({ manifests: [json(manifest([], { state }))] });
    assert.equal((await loadStems(JOB, { fetch: fn })).manifestState, null, `state ${String(state)}`);
  }
});

test('manifestState is the REFRESHED manifest\'s, not the first one\'s', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, { state: 'ready' })), json(manifest(PLAYABLE_STEMS, { state: 'partial' }, 1))],
    stem: (n, gen) => (gen === 0 ? new Response('x', { status: 403 }) : new Response(bytesFor(n), { status: 200 })),
  });
  assert.equal((await loadStems(JOB, { fetch: fn })).manifestState, 'partial');
});

test('encode_failed manifest -> ENCODE_FAILED, not the legacy "no stems"', async () => {
  const { fn } = makeFetch({ manifests: [json(manifest([], { state: 'encode_failed' }))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(zeroSourceReason(out), 'ENCODE_FAILED');
  const legacy = makeFetch({ manifests: [json(manifest([], { state: 'unavailable' }))] });
  assert.equal(zeroSourceReason(await loadStems(JOB, { fetch: legacy.fn })), 'NO_STEMS');
});

test('every stem GET rejecting at the network level (what a missing R2 CORS rule looks like) -> FETCH_NETWORK', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: () => {
      throw new TypeError('Failed to fetch');
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.sources, []);
  assert.equal(out.refreshFailure, null, 'still a returned result: the zero-source rule is unchanged');
  assert.equal(out.stemFailures.listed, 6);
  assert.equal(out.stemFailures.network, 6);
  assert.equal(out.stemFailures.http, 0);
  assert.equal(zeroSourceReason(out), 'FETCH_NETWORK');
  // manifest said `ready`: delivery outranks the job state.
  assert.equal(out.manifestState, 'ready');
});

test('stemFailures carries origins and counts, never a path, query or signature', async () => {
  const signed = PLAYABLE_STEMS.map((s) => ({
    stem: s,
    signed_url: `https://acct.r2.example/bucket/job/${s}.opus?X-Amz-Signature=SECRET&X-Amz-Credential=AKIA`,
  }));
  const { fn } = makeFetch({ manifests: [json({ stems: signed, state: 'ready' })] });
  const out = await loadStems(JOB, {
    fetch: async (url, init) => {
      if (String(url).endsWith(MANIFEST_PATH)) return fn(url, init);
      throw new TypeError('Failed to fetch');
    },
    retryBaseMs: 0,
  });
  assert.deepEqual(out.stemFailures.storageOrigins, ['https://acct.r2.example']);
  const dump = JSON.stringify(out.stemFailures);
  for (const leak of ['SECRET', 'AKIA', 'X-Amz', '.opus', '?', '/bucket']) {
    assert.ok(!dump.includes(leak), `stemFailures leaked ${leak}`);
  }
});

test('storage answering 404 for every stem -> FETCH_HTTP with the status; 403 past the refresh budget too', async () => {
  const a = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))], stem: () => new Response('gone', { status: 404 }) });
  const o = await loadStems(JOB, { fetch: a.fn });
  assert.equal(zeroSourceReason(o), 'FETCH_HTTP');
  assert.deepEqual(o.stemFailures.httpStatuses, [404]);
  assert.equal(o.stemFailures.http, 6);

  // a function responder: a Response body can be read once, and a 403 refreshes the manifest
  const b = makeFetch({ manifests: [() => json(manifest(PLAYABLE_STEMS))], stem: () => new Response('no', { status: 403 }) });
  const o2 = await loadStems(JOB, { fetch: b.fn });
  assert.equal(zeroSourceReason(o2), 'FETCH_HTTP');
  assert.deepEqual(o2.stemFailures.httpStatuses, [403]);
});

test('200 with an empty body for every stem -> FETCH_BODY', async () => {
  const { fn } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))], stem: () => new Response(new Uint8Array(0), { status: 200 }) });
  const out = await loadStems(JOB, { fetch: fn });
  assert.equal(zeroSourceReason(out), 'FETCH_BODY');
  assert.equal(out.stemFailures.body, 6);
});

test('a clean load has zero failures and reads PLAYABLE', async () => {
  const { fn } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))] });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual([out.stemFailures.network, out.stemFailures.http, out.stemFailures.body], [0, 0, 0]);
  assert.equal(zeroSourceReason(out), 'PLAYABLE');
});

test('zeroSourceReason: precedence table', () => {
  const f = (o) => ({ ...ZERO.stemFailures, ...o });
  const r = (o) => zeroSourceReason({ ...ZERO, ...o });
  assert.equal(r({}), 'NO_STEMS');
  assert.equal(r({ manifestState: 'unavailable' }), 'NO_STEMS');
  assert.equal(r({ manifestState: 'encode_failed' }), 'ENCODE_FAILED');
  assert.equal(r({ manifestState: 'ready', stemFailures: f({ listed: 6, network: 6 }) }), 'FETCH_NETWORK');
  assert.equal(r({ stemFailures: f({ listed: 6, http: 6 }) }), 'FETCH_HTTP');
  assert.equal(r({ stemFailures: f({ listed: 6, body: 6 }) }), 'FETCH_BODY');
  // mixed: the browser-level failure is the one an owner must act on
  assert.equal(r({ stemFailures: f({ listed: 6, network: 3, http: 3 }) }), 'FETCH_NETWORK');
  // failures with NOTHING offered cannot be a delivery fault
  assert.equal(r({ stemFailures: f({ listed: 0, network: 2 }) }), 'NO_STEMS');
  // anything playable wins over everything
  assert.equal(r({ sources: [{ name: 'drums', bytes: new ArrayBuffer(1) }], manifestState: 'encode_failed' }), 'PLAYABLE');
});

// ═══ #551: transient retries, backoff, limited concurrency, presign refresh ═══
//
// Sentry G / F: on iOS Safari and Chrome iOS, 4-6 of the 6 stem GETs failed at
// the network layer or mid-body and the song would not play. These pin the cure:
// a transient failure is retried (with backoff) up to MAX_STEM_ATTEMPTS, at most
// STEM_FETCH_CONCURRENCY GETs are in flight, a probably-expired presign is
// refreshed before a retry, and nothing else changes.

/** A 200 whose body stream errors after one chunk: what a reset mid-body looks like. */
const brokenBody = () =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1, 2]));
        c.error(new TypeError('network connection was lost'));
      },
    }),
    { status: 200 },
  );

test('#551 a transient TypeError on fetch recovers on retry: 6/6 loaded, one extra GET per stem', async () => {
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (tries.get(n) === 1) throw new TypeError('Load failed'); // Safari's wording
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(names(out.sources), [...PLAYABLE_STEMS]);
  assert.deepEqual(out.missing, []);
  assert.equal(calls.stems.length, 12);
  assert.equal(calls.manifest, 1, 'a fresh presign is not refreshed on a transient retry');
  assert.equal(out.stemFailures.retries, 6);
  assert.deepEqual([out.stemFailures.network, out.stemFailures.http, out.stemFailures.body], [0, 0, 0], 'a recovered stem is not a failure');
  for (const s of out.sources) assert.deepEqual(new Uint8Array(s.bytes), new Uint8Array(bytesFor(s.name)));
});

test('#551 a body read that throws mid-transfer recovers on retry', async () => {
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      return tries.get(n) <= 2 ? brokenBody() : new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.equal(out.sources.length, 6, 'the third (last allowed) attempt succeeded');
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
  assert.equal(out.stemFailures.body, 0);
  for (const s of out.sources) assert.deepEqual(new Uint8Array(s.bytes), new Uint8Array(bytesFor(s.name)));
});

test('#551 a 503 from storage is transient and retried; the retry succeeds', async () => {
  const tries = new Map();
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      return n === 'bass' && tries.get(n) === 1 ? new Response('busy', { status: 503 }) : new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, []);
  assert.equal(tries.get('bass'), 2);
});

test('#551 other 4xx are NEVER retried: one GET each, straight to missing', async () => {
  for (const status of [400, 401, 404, 410]) {
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS))],
      stem: (n) => (n === 'drums' ? new Response('no', { status }) : new Response(bytesFor(n), { status: 200 })),
    });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
    assert.deepEqual(out.missing, ['drums'], `status ${status}`);
    assert.equal(calls.stems.filter((c) => c.name === 'drums').length, 1, `${status} must not be retried`);
    assert.equal(calls.manifest, 1, `${status} must not refresh the manifest`);
    assert.equal(out.stemFailures.retries, 0);
    assert.deepEqual(out.stemFailures.httpStatuses, [status]);
  }
  // 429 is the store asking us to stop: one GET, no retry.
  const r = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => (n === 'drums' ? new Response('slow down', { status: 429 }) : new Response(bytesFor(n), { status: 200 })),
  });
  await loadStems(JOB, { fetch: r.fn, retryBaseMs: 0 });
  assert.equal(r.calls.stems.filter((c) => c.name === 'drums').length, 1);
});

test('#551 an empty or over-cap 200 body is a fact, not retried', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => (n === 'keys' ? new Response(new Uint8Array(0), { status: 200 }) : new Response(bytesFor(n), { status: 200 })),
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, ['keys']);
  assert.equal(calls.stems.filter((c) => c.name === 'keys').length, 1);
});

test('#551 concurrency never exceeds the limit, through retries, backoff and a 403 refresh', async () => {
  let inFlight = 0;
  let peak = 0;
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: async (n, gen) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        tries.set(n, (tries.get(n) ?? 0) + 1);
        await sleep(3 + PLAYABLE_STEMS.indexOf(n));
        if (n === 'guitar' && gen === 0) return new Response('expired', { status: 403 });
        if (tries.get(n) === 1 && n !== 'guitar') throw new TypeError('Load failed');
        if (n === 'vocals' && tries.get(n) === 2) return brokenBody();
        return new Response(bytesFor(n), { status: 200 });
      } finally {
        inFlight -= 1;
      }
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 4 });
  assert.equal(out.sources.length, 6);
  assert.ok(calls.stems.length > 6, 'the scenario really retried');
  assert.ok(peak <= STEM_FETCH_CONCURRENCY, `peak ${peak} in flight`);
  assert.equal(peak, STEM_FETCH_CONCURRENCY, 'and the limit is used, not serialised');
});

test('#551 a transient failure on a probably-expired presign refreshes the URL list ONCE, then retries on the fresh URLs', async () => {
  let clock = 1_000_000;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: (n, gen) => {
      if (gen === 0) {
        // The phone slept past the TTL; iOS hides the R2 403 as a network error.
        clock += 900_000;
        throw new TypeError('Load failed');
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.equal(out.sources.length, 6);
  assert.equal(calls.manifest, 2, 'initial + exactly one refresh, shared by every stem');
  const gens = (name) => calls.stems.filter((c) => c.name === name).map((c) => c.gen);
  for (const s of PLAYABLE_STEMS.slice(0, STEM_FETCH_CONCURRENCY)) assert.deepEqual(gens(s), [0, 1], s);
  // The second wave started after the refresh, so it never saw a dead URL.
  for (const s of PLAYABLE_STEMS.slice(STEM_FETCH_CONCURRENCY)) assert.deepEqual(gens(s), [1], s);
  assert.equal(out.refreshFailure, null);
});

test('#551 presign age is judged against expires_in_sec minus the safety margin', async () => {
  const run = async (elapsedSec) => {
    let clock = 0;
    const tries = new Map();
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
      stem: (n) => {
        tries.set(n, (tries.get(n) ?? 0) + 1);
        if (n === 'drums' && tries.get(n) === 1) {
          clock = elapsedSec * 1000;
          throw new TypeError('Load failed');
        }
        return new Response(bytesFor(n), { status: 200 });
      },
    });
    await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
    return calls.manifest;
  };
  assert.equal(PRESIGN_SAFETY_SEC, 60);
  assert.equal(await run(900 - PRESIGN_SAFETY_SEC - 1), 1, 'still comfortably valid: retry the same URL');
  assert.equal(await run(900 - PRESIGN_SAFETY_SEC), 2, 'at the margin: refresh first');
});

test('#551 a refresh that fails before a transient retry is recorded, and the old URL still gets its retry', async () => {
  let clock = 0;
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error: 'boom' }, 502)],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (n === 'drums' && tries.get(n) === 1) {
        clock = 10_000_000;
        throw new TypeError('Load failed');
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.equal(out.sources.length, 6, 'the clock was a guess: the old URL worked');
  assert.equal(calls.manifest, 2);
  assert.equal(out.refreshFailure?.code, 'MANIFEST_FAILED', 'never swallowed (note 5)');
});

test('#551 a 403 in the SECOND wave does not re-ask a manifest route that already refused us', async () => {
  // Under the concurrency limit a later stem samples `generation` AFTER a failed
  // refresh, so `generation > seen` no longer shadows the `refreshFail` guard.
  const { fn, calls } = makeFetch({
    manifests: [() => json(manifest(PLAYABLE_STEMS)), () => json({ error: 'boom' }, 502)],
    stem: async (n) => {
      if (n === 'drums' || n === 'other') return new Response('expired', { status: 403 });
      await sleep(5);
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, ['drums', 'other']);
  assert.equal(calls.manifest, 2, 'one refused refresh, never a second');
});

test('#551 a persistent network failure ends at the existing FETCH_NETWORK outcome after MAX_STEM_ATTEMPTS, counted once per stem', async () => {
  assert.equal(MAX_STEM_ATTEMPTS, 3);
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: () => {
      throw new TypeError('Load failed');
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.sources, []);
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
  assert.equal(calls.manifest, 1);
  assert.equal(out.stemFailures.network, 6, 'six stems failed, not eighteen attempts');
  assert.equal(out.stemFailures.retries, 6 * (MAX_STEM_ATTEMPTS - 1));
  assert.equal(zeroSourceReason(out), 'FETCH_NETWORK');
  assert.equal(out.refreshFailure, null);
});

test('#551 a persistent 5xx ends as FETCH_HTTP with the status, after the retries', async () => {
  const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))], stem: () => new Response('x', { status: 502 }) });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.equal(zeroSourceReason(out), 'FETCH_HTTP');
  assert.deepEqual(out.stemFailures.httpStatuses, [502]);
  assert.equal(out.stemFailures.http, 6);
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
});

test('#551 backoff is exponential and jittered within [0.5, 1) of the step (exact requested delays)', async () => {
  const run = async (rnd) => {
    const { fn } = makeFetch({
      manifests: [json(manifest(['drums']))],
      stem: () => {
        throw new TypeError('Load failed');
      },
    });
    return (await captureDelays(() => loadStems(JOB, { fetch: fn, retryBaseMs: 40, random: () => rnd }))).delays;
  };
  // step n = 40 * 2^(n-1) * (0.5 + 0.5 * random)
  const lo = await run(0);
  assert.equal(lo.length, MAX_STEM_ATTEMPTS - 1, `two sleeps: ${lo}`);
  assert.ok(near(lo[0], 20) && near(lo[1], 40), `bottom of the jitter: ${lo}`);
  const hi = await run(0.999);
  assert.ok(near(hi[0], 40 * 0.9995) && near(hi[1], 80 * 0.9995), `top of the jitter stays below 1x the step: ${hi}`);
  const mid = await run(0.5);
  assert.ok(near(mid[0], 30) && near(mid[1], 60), `middle: ${mid}`);
});

test('#551 an abort during backoff ends the load at once: ABORTED, and no further GET', async () => {
  const ac = new AbortController();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: () => {
      throw new TypeError('Load failed');
    },
  });
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const long = longTimers();
  try {
    const t0 = performance.now();
    const p = loadStems(JOB, { fetch: fn, signal: ac.signal, retryBaseMs: 10_000 });
    await until(() => long.count() >= STEM_FETCH_CONCURRENCY); // all three are sleeping 5-10 s
    ac.abort();
    await assert.rejects(p, (e) => e instanceof StemLoadError && e.code === 'ABORTED');
    // Not a timing bound: an uncut backoff takes at least 5 s, so 4 s of slack.
    assert.ok(performance.now() - t0 < 4000, 'the 5-10 s backoff was cut short');
  } finally {
    long.restore();
  }
  assert.equal(timers(), before, 'the aborted backoff timers were cleared, not left to fire 5-10 s later');
  assert.equal(calls.stems.length, STEM_FETCH_CONCURRENCY, 'nothing retried or started after the abort');
});

// ── #551 R1 review: pins for the mutants that survived the first round ─────────

test('#551 sources are emitted in PLAYABLE_STEMS order, not completion order (first stem finishes LAST)', async () => {
  // drums is first in the queue and the slowest; the others finish in reverse.
  const delay = { drums: 40, bass: 12, guitar: 2, keys: 8, vocals: 4, other: 1 };
  const finished = [];
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: async (n) => {
      await sleep(delay[n]);
      finished.push(n);
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.notDeepEqual(finished, [...PLAYABLE_STEMS], 'the scenario really finished out of order');
  assert.deepEqual(names(out.sources), [...PLAYABLE_STEMS]);
  for (const s of out.sources) assert.deepEqual(new Uint8Array(s.bytes), new Uint8Array(bytesFor(s.name)));
});

test('#551 missing keeps PLAYABLE_STEMS order when a failing stem finishes first', async () => {
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: async (n) => {
      if (n === 'other' || n === 'bass') return new Response('no', { status: 404 });
      await sleep(n === 'drums' ? 30 : 2);
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn });
  assert.deepEqual(names(out.sources), ['drums', 'guitar', 'keys', 'vocals']);
  assert.deepEqual(out.missing, ['bass', 'other']);
});

test('#551 a body that breaks mid-transfer on EVERY attempt ends as FETCH_BODY, counted once per stem', async () => {
  const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))], stem: () => brokenBody() });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.sources, []);
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
  assert.equal(out.stemFailures.body, 6, 'six stems failed, not eighteen attempts');
  assert.deepEqual([out.stemFailures.network, out.stemFailures.http], [0, 0]);
  assert.equal(out.stemFailures.retries, 6 * (MAX_STEM_ATTEMPTS - 1));
  assert.equal(zeroSourceReason(out), 'FETCH_BODY');
  assert.equal(out.refreshFailure, null);
});

test('#551 the retry set is exactly 500/502/503/504: each is retried once and recovers', async () => {
  for (const status of [500, 502, 503, 504]) {
    const tries = new Map();
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS))],
      stem: (n) => {
        tries.set(n, (tries.get(n) ?? 0) + 1);
        return n === 'keys' && tries.get(n) === 1 ? new Response('x', { status }) : new Response(bytesFor(n), { status: 200 });
      },
    });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
    assert.deepEqual(out.missing, [], `status ${status}`);
    assert.equal(calls.stems.filter((c) => c.name === 'keys').length, 2, `${status} is retried`);
    assert.equal(out.stemFailures.retries, 1, `status ${status}`);
    assert.equal(out.stemFailures.http, 0, `${status} recovered, so not a failure`);
  }
});

test('#551 a persistent 500 and a persistent 504 are retried to the cap and end as FETCH_HTTP', async () => {
  for (const status of [500, 504]) {
    const { fn, calls } = makeFetch({ manifests: [json(manifest(PLAYABLE_STEMS))], stem: () => new Response('x', { status }) });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
    assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS, `status ${status}`);
    assert.equal(out.stemFailures.retries, 6 * (MAX_STEM_ATTEMPTS - 1), `status ${status}`);
    assert.deepEqual(out.stemFailures.httpStatuses, [status]);
    assert.equal(zeroSourceReason(out), 'FETCH_HTTP');
  }
});

test('#551 statuses just outside the retry set (499, 501, 505, 429, 418) are final: one GET, no retry', async () => {
  for (const status of [499, 501, 505, 429, 418]) {
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS))],
      stem: (n) => (n === 'vocals' ? new Response('x', { status }) : new Response(bytesFor(n), { status: 200 })),
    });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
    assert.deepEqual(out.missing, ['vocals'], `status ${status}`);
    assert.equal(calls.stems.filter((c) => c.name === 'vocals').length, 1, `${status} must not be retried`);
    assert.equal(out.stemFailures.retries, 0, `status ${status}`);
    assert.equal(calls.manifest, 1, `status ${status}`);
  }
});

test('#551 a retryable 5xx body is cancelled before the retry (the connection is released)', async () => {
  let cancelled = 0;
  const tries = new Map();
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (n === 'guitar' && tries.get(n) === 1) {
        return new Response(
          new ReadableStream({
            pull(c) {
              c.enqueue(new Uint8Array(1024));
            },
            cancel() {
              cancelled += 1;
            },
          }),
          { status: 503 },
        );
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, []);
  assert.equal(cancelled, 1);
});

test('#551 after a clock-triggered refresh the presign clock restarts: no second refresh on the next retry', async () => {
  let clock = 0;
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1)), json(manifest(PLAYABLE_STEMS, {}, 2))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      if (tries.get(n) === 1) clock = 900_000; // slept past the TTL
      if (tries.get(n) <= 2) throw new TypeError('Load failed'); // fresh URL also drops once
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.deepEqual(out.missing, []);
  assert.equal(calls.manifest, 2, 'one refresh: the refreshed URLs are brand new');
  assert.deepEqual(calls.stems.filter((c) => c.name === 'drums').map((c) => c.gen), [0, 1, 1]);
});

test('#551 the refreshed manifest\'s expires_in_sec replaces the old one for the presign clock', async () => {
  let clock = 0;
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [
      json(manifest(PLAYABLE_STEMS, { expires_in_sec: 900 }, 0)),
      json(manifest(PLAYABLE_STEMS, { expires_in_sec: 3600 }, 1)),
      json(manifest(PLAYABLE_STEMS, {}, 2)),
    ],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      const t = tries.get(n);
      if (t === 1) clock = 900_000; // past the 900 s TTL -> refresh
      if (t === 2) clock = 900_000 + 1_000_000; // 1000 s later: past 900, well inside 3600
      if (t <= 2) throw new TypeError('Load failed');
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.deepEqual(out.missing, []);
  assert.equal(calls.manifest, 2, 'judged against the NEW 3600 s TTL, so no second refresh');
});

test('#551 expires_in_sec of 0 or negative is ignored by the presign clock: a transient retry never refreshes on it', async () => {
  for (const v of [0, -5, -0.5]) {
    const tries = new Map();
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS, { expires_in_sec: v }, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
      stem: (n) => {
        tries.set(n, (tries.get(n) ?? 0) + 1);
        if (tries.get(n) === 1) throw new TypeError('Load failed');
        return new Response(bytesFor(n), { status: 200 });
      },
    });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => 0 });
    assert.deepEqual(out.missing, [], String(v));
    assert.equal(calls.manifest, 1, `expires_in_sec ${v} must not trigger a refresh`);
    assert.ok(calls.stems.every((c) => c.gen === 0), String(v));
  }
});

test('#551 a 403 after a clock-triggered refresh gets its OWN refresh (seen advances on the retry path)', async () => {
  let clock = 0;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1)), json(manifest(PLAYABLE_STEMS, {}, 2))],
    stem: (n, gen) => {
      if (n !== 'drums') return new Response(bytesFor(n), { status: 200 });
      if (gen === 0) {
        clock = 900_000;
        throw new TypeError('Load failed');
      }
      if (gen === 1) return new Response('expired', { status: 403 });
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.deepEqual(out.missing, []);
  assert.equal(calls.manifest, 3);
  assert.deepEqual(calls.stems.filter((c) => c.name === 'drums').map((c) => c.gen), [0, 1, 2], 'never re-GETs the dead gen-1 URL');
});

test('#551 403s and transient failures share ONE budget: no mix exceeds MAX_STEM_ATTEMPTS GETs per stem', async () => {
  // [sequence for `bass`, expected final status]. Before R1 the 403 and the
  // transient counters were separate, so 403/503/403/503/403 made 5 GETs.
  const cases = [
    [[403, 503, 403, 503, 403], 403],
    [[503, 403, 503, 403, 503], 503],
    [[503, 503, 403, 503, 503], 403],
    [[403, 403, 503, 503, 503], 503],
  ];
  for (const [seq, last] of cases) {
    let i = 0;
    const { fn, calls } = makeFetch({
      manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1)), json(manifest(PLAYABLE_STEMS, {}, 2))],
      stem: (n) => (n === 'bass' ? new Response('x', { status: seq[i++] }) : new Response(bytesFor(n), { status: 200 })),
    });
    const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
    const tag = seq.join('/');
    assert.deepEqual(out.missing, ['bass'], tag);
    assert.equal(calls.stems.filter((c) => c.name === 'bass').length, MAX_STEM_ATTEMPTS, tag);
    assert.deepEqual(out.stemFailures.httpStatuses, [last], `${tag}: the FINAL outcome is what is counted`);
    assert.equal(out.stemFailures.http, 1, tag);
    assert.equal(out.stemFailures.retries, seq.slice(0, MAX_STEM_ATTEMPTS - 1).filter((x) => x !== 403).length, tag);
    assert.equal(calls.manifest, 1 + seq.slice(0, MAX_STEM_ATTEMPTS - 1).filter((x) => x === 403).length, tag);
  }
});

test('#551 a whole load of interleaved 403/5xx is capped at 6 x MAX_STEM_ATTEMPTS GETs', async () => {
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1)), json(manifest(PLAYABLE_STEMS, {}, 2))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      return new Response('x', { status: tries.get(n) % 2 ? 403 : 503 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.sources, []);
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
  assert.ok(calls.manifest <= 1 + MAX_MANIFEST_REFRESHES);
});

test('#551 a 403, then a 503, then success: the mixed path still recovers inside the budget', async () => {
  const seq = [403, 503];
  let i = 0;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: (n) => {
      if (n !== 'keys') return new Response(bytesFor(n), { status: 200 });
      const st = seq[i++];
      return st ? new Response('x', { status: st }) : new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, []);
  assert.deepEqual(calls.stems.filter((c) => c.name === 'keys').map((c) => c.gen), [0, 1, 1]);
});

test('#551 stale presign + every stem offline + the refresh offline too: RETURNS FETCH_NETWORK (reportable), not a throw', async () => {
  // A phone back from a long background: the clock says the URLs are stale, the
  // retry-path refresh fails, and every stem fails on its own. The refresh was a
  // guess, so it blames no stem; the stems' own failure is the outcome, as on the base.
  let clock = 0;
  const { fn, calls } = makeFetch({
    manifests: [
      () => json(manifest(PLAYABLE_STEMS)),
      () => {
        throw new TypeError('Load failed');
      },
    ],
    stem: () => {
      clock = 10_000_000;
      throw new TypeError('Load failed');
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.deepEqual(out.sources, []);
  assert.equal(zeroSourceReason(out), 'FETCH_NETWORK');
  assert.equal(out.stemFailures.network, 6);
  assert.equal(out.refreshFailure?.code, 'MANIFEST_FAILED', 'still named, never swallowed');
  assert.equal(calls.manifest, 2, 'one failed refresh, never retried');
  assert.equal(calls.stems.length, 6 * MAX_STEM_ATTEMPTS);
});

test('#551 but a 403 whose refresh fails IS blamed: zero sources then throws the refresh failure', async () => {
  let clock = 0;
  const { fn } = makeFetch({
    manifests: [() => json(manifest(PLAYABLE_STEMS)), () => json({ error: 'boom' }, 502)],
    stem: (n) => {
      if (n === 'drums') return new Response('expired', { status: 403 });
      clock = 10_000_000;
      throw new TypeError('Load failed');
    },
  });
  await assert.rejects(loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock }), (e) => e.code === 'MANIFEST_FAILED');
});

test('#551 the shipped backoff base is 500 ms (retryBaseMs not passed; random injected)', async () => {
  assert.equal(RETRY_BASE_MS, 500);
  for (const [rnd, want] of [
    [0, 250],
    [0.999, 500 * 0.9995],
  ]) {
    let n = 0;
    const { fn } = makeFetch({
      manifests: [json(manifest(['drums']))],
      stem: (s) => {
        if (n++ === 0) throw new TypeError('Load failed');
        return new Response(bytesFor(s), { status: 200 });
      },
    });
    const { value: out, delays } = await captureDelays(() => loadStems(JOB, { fetch: fn, random: () => rnd }));
    assert.equal(out.sources.length, 1);
    assert.equal(delays.length, 1);
    assert.ok(near(delays[0], want), `random ${rnd}: slept ${delays[0]} ms, want ${want}`);
  }
});

test('#551 an abort during backoff on a probably-expired presign starts no manifest refresh', async () => {
  const ac = new AbortController();
  let clock = 0;
  const base = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1))],
    stem: () => {
      clock = 900_000;
      throw new TypeError('Load failed');
    },
  });
  const { wrapped, raw } = counting(base.fn);
  const long = longTimers();
  try {
    const p = loadStems(JOB, { fetch: wrapped, signal: ac.signal, retryBaseMs: 10_000, now: () => clock });
    await until(() => long.count() >= STEM_FETCH_CONCURRENCY);
    ac.abort();
    await assert.rejects(p, (e) => e instanceof StemLoadError && e.code === 'ABORTED');
  } finally {
    long.restore();
  }
  assert.equal(raw.manifest, 1, 'no refresh request was even attempted after the abort');
  assert.equal(raw.stems, STEM_FETCH_CONCURRENCY);
});

test('#551 an abort while a retry-path refresh is in flight makes no further stem request', async () => {
  const ac = new AbortController();
  let clock = 0;
  const refreshEntered = deferred();
  const refreshGate = deferred();
  const othersGate = deferred();
  const base = makeFetch({
    manifests: [
      json(manifest(PLAYABLE_STEMS, {}, 0)),
      async () => {
        refreshEntered.resolve();
        await refreshGate.promise;
        return json(manifest(PLAYABLE_STEMS, {}, 1));
      },
    ],
    stem: async (n) => {
      if (n !== 'drums') {
        await othersGate.promise;
        return new Response(bytesFor(n), { status: 200 });
      }
      clock = 900_000;
      throw new TypeError('Load failed');
    },
  });
  const { wrapped, raw } = counting(base.fn);
  const p = loadStems(JOB, { fetch: wrapped, signal: ac.signal, retryBaseMs: 0, now: () => clock });
  await refreshEntered.promise; // drums failed, backed off, and its refresh is in flight
  assert.equal(raw.manifest, 2);
  ac.abort();
  refreshGate.resolve(); // the refresh now SUCCEEDS, after the abort
  othersGate.resolve();
  await assert.rejects(p, (e) => e instanceof StemLoadError && e.code === 'ABORTED');
  assert.equal(raw.stems, STEM_FETCH_CONCURRENCY, 'drums is not re-requested after the abort');
});

test('#551 an abort raised while a 5xx body is being cancelled skips the backoff entirely', async () => {
  const ac = new AbortController();
  const base = makeFetch({
    manifests: [json(manifest(['drums']))],
    stem: () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(8));
          },
          cancel() {
            ac.abort();
          },
        }),
        { status: 503 },
      ),
  });
  const { wrapped, raw } = counting(base.fn);
  const long = longTimers();
  try {
    await assert.rejects(
      loadStems(JOB, { fetch: wrapped, signal: ac.signal, retryBaseMs: 10_000 }),
      (e) => e instanceof StemLoadError && e.code === 'ABORTED',
    );
  } finally {
    long.restore();
  }
  assert.equal(long.count(), 0, 'the 5-10 s backoff timer was never armed');
  assert.equal(raw.stems, 1);
});


// ── #551 R2 review: pins for the remaining survivors ──────────────────────────

test('#551 a budget-spent 403 after an unblamed refresh failure is FETCH_HTTP (reportable), not a throw', async () => {
  // Stale clock, the retry-path refresh offline, every stem: TypeError, TypeError, 403.
  // The 403 arrives with the attempt budget spent, so it never asks for a refresh:
  // the refresh failure blames nothing and the stems' own outcome stands.
  let clock = 0;
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [
      () => json(manifest(PLAYABLE_STEMS)),
      () => {
        throw new TypeError('Load failed');
      },
    ],
    stem: (n) => {
      clock = 10_000_000;
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (tries.get(n) <= 2) throw new TypeError('Load failed');
      return new Response('expired', { status: 403 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => clock });
  assert.deepEqual(out.sources, []);
  assert.equal(zeroSourceReason(out), 'FETCH_HTTP');
  assert.equal(out.stemFailures.http, 6);
  assert.deepEqual(out.stemFailures.httpStatuses, [403]);
  assert.equal(out.refreshFailure?.code, 'MANIFEST_FAILED');
  assert.equal(calls.manifest, 2);
});

test('#551 a transient retry after a 403 waits the SECOND step: the backoff exponent counts every attempt', async () => {
  // One shared budget (R1): attempt 1 was a 403, attempt 2 a TypeError, so the
  // sleep before attempt 3 is step 2 = base * 2 * jitter.
  let n = 0;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(['drums'], {}, 0)), json(manifest(['drums'], {}, 1))],
    stem: (s) => {
      n += 1;
      if (n === 1) return new Response('expired', { status: 403 });
      if (n === 2) throw new TypeError('Load failed');
      return new Response(bytesFor(s), { status: 200 });
    },
  });
  const { value: out, delays } = await captureDelays(() => loadStems(JOB, { fetch: fn, retryBaseMs: 200, random: () => 0 }));
  assert.equal(out.sources.length, 1);
  assert.equal(calls.manifest, 2);
  assert.deepEqual(delays, [200], 'one sleep, of 200 * 2^(2-1) * 0.5');
});

test('#551 concurrent stems on a short TTL share the retry-path refresh: a stem that sampled the OLD generation does not refresh again', async () => {
  // expires_in_sec 30 is inside the 60 s margin, so every manifest looks stale.
  // drums fails, refreshes (gen 1) and retries; only THEN does bass fail. bass
  // sampled generation 0 at its start, so refresh(seen=0) is already satisfied.
  const drumsOnGen1 = deferred();
  const tries = new Map();
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(['drums', 'bass'], { expires_in_sec: 30 }, 0)), json(manifest(['drums', 'bass'], { expires_in_sec: 30 }, 1)), json(manifest(['drums', 'bass'], { expires_in_sec: 30 }, 2))],
    stem: async (n, gen) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (n === 'drums' && gen === 1) drumsOnGen1.resolve();
      if (tries.get(n) === 1) {
        if (n === 'bass') await drumsOnGen1.promise;
        throw new TypeError('Load failed');
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0, now: () => 0 });
  assert.deepEqual(names(out.sources), ['drums', 'bass']);
  assert.equal(calls.manifest, 2, 'one refresh for both stems');
  assert.deepEqual(calls.stems.filter((c) => c.name === 'bass').map((c) => c.gen), [0, 1]);
});

test('#551 a 5xx body whose cancel() rejects is still retried: the load neither throws nor loses the stem', async () => {
  const tries = new Map();
  const { fn } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS))],
    stem: (n) => {
      tries.set(n, (tries.get(n) ?? 0) + 1);
      if (tries.get(n) === 1) {
        return new Response(
          new ReadableStream({
            pull(c) {
              c.enqueue(new Uint8Array(8));
            },
            cancel() {
              throw new TypeError('stream already errored');
            },
          }),
          { status: 503 },
        );
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(names(out.sources), [...PLAYABLE_STEMS]);
  assert.equal(out.stemFailures.retries, 6);
});

test('#551 the zero-source boundary: ONE loaded stem plus a failed 403 refresh returns that stem', async () => {
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS)), json({ error: 'boom' }, 502)],
    stem: (n) => (n === 'drums' ? new Response(bytesFor(n), { status: 200 }) : new Response('expired', { status: 403 })),
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(names(out.sources), ['drums'], 'one stem is a playable result, not a throw');
  assert.deepEqual(out.missing, ['bass', 'guitar', 'keys', 'vocals', 'other']);
  assert.equal(out.refreshFailure?.code, 'MANIFEST_FAILED');
  assert.equal(calls.manifest, 2);
  // Each 403 stem that the failed refresh left missing is counted once, as a 403.
  assert.equal(out.stemFailures.http, 5);
  assert.deepEqual(out.stemFailures.httpStatuses, [403]);
});

test('#551 a stem that STARTS after a refresh samples the new generation: its own 403 gets its own refresh', async () => {
  // drums (wave 1) 403s on gen 0 and refreshes to gen 1. bass and guitar are held,
  // so drums' worker goes on to keys, vocals, other on gen-1 URLs. other 403s on
  // gen 1: it must refresh straight away (gen 2), never re-GET the dead gen-1 URL.
  const held = deferred();
  let otherCalls = 0;
  const { fn, calls } = makeFetch({
    manifests: [json(manifest(PLAYABLE_STEMS, {}, 0)), json(manifest(PLAYABLE_STEMS, {}, 1)), json(manifest(PLAYABLE_STEMS, {}, 2))],
    stem: async (n, gen) => {
      if (n === 'bass' || n === 'guitar') await held.promise;
      if (n === 'drums' && gen === 0) return new Response('expired', { status: 403 });
      if (n === 'other') {
        otherCalls += 1;
        if (otherCalls === 2) held.resolve();
        if (gen === 1) return new Response('expired', { status: 403 });
      }
      return new Response(bytesFor(n), { status: 200 });
    },
  });
  const out = await loadStems(JOB, { fetch: fn, retryBaseMs: 0 });
  assert.deepEqual(out.missing, []);
  assert.deepEqual(calls.stems.filter((c) => c.name === 'other').map((c) => c.gen), [1, 2]);
  assert.equal(calls.manifest, 3);
});

test('#551 production defaults: no opts.random uses Math.random, no opts.now uses Date.now (ms)', async () => {
  const realRandom = Math.random;
  const realNow = Date.now;
  try {
    Math.random = () => 0.5;
    let n = 0;
    const a = makeFetch({
      manifests: [json(manifest(['drums']))],
      stem: (s) => (n++ === 0 ? Promise.reject(new TypeError('Load failed')) : new Response(bytesFor(s), { status: 200 })),
    });
    const { delays } = await captureDelays(() => loadStems(JOB, { fetch: a.fn }));
    assert.deepEqual(delays, [500 * 0.75], 'jitter comes from Math.random');
    const seq = [0.37, 0.999];
    Math.random = () => seq.shift() ?? 0.5;
    n = 0;
    const a2 = makeFetch({
      manifests: [json(manifest(['drums']))],
      stem: (s) => (n++ < 2 ? Promise.reject(new TypeError('Load failed')) : new Response(bytesFor(s), { status: 200 })),
    });
    const d2 = (await captureDelays(() => loadStems(JOB, { fetch: a2.fn }))).delays;
    assert.ok(d2.length === 2 && near(d2[0], 342.5) && near(d2[1], 999.5), `Math.random read on every retry: ${d2}`);
    let t = 1_700_000_000_000;
    Date.now = () => t;
    let m = 0;
    const b = makeFetch({
      manifests: [json(manifest(['drums'], {}, 0)), json(manifest(['drums'], {}, 1))],
      stem: (s, gen) => (gen === 0 && m++ === 0 ? ((t += 840_000), Promise.reject(new TypeError('Load failed'))) : new Response(bytesFor(s), { status: 200 })),
    });
    const out = await loadStems(JOB, { fetch: b.fn, retryBaseMs: 0 });
    assert.equal(out.sources.length, 1);
    assert.equal(b.calls.manifest, 2, 'Date.now (ms) drove the retry-path presign refresh');
    // 839.999 s on a 900 s TTL (threshold 840 s) is still fresh in ms: no refresh.
    m = 0;
    const c = makeFetch({
      manifests: [json(manifest(['drums'], {}, 0)), json(manifest(['drums'], {}, 1))],
      stem: (s) => (m++ === 0 ? ((t += 839_999), Promise.reject(new TypeError('Load failed'))) : new Response(bytesFor(s), { status: 200 })),
    });
    await loadStems(JOB, { fetch: c.fn, retryBaseMs: 0 });
    assert.equal(c.calls.manifest, 1, 'a fresh manifest is left alone under the default clock');
  } finally {
    Math.random = realRandom;
    Date.now = realNow;
  }
});
