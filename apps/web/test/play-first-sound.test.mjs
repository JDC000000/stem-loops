// Faster first sound for demo songs: the stems are decoded while the rest still download, and the
// stem list is asked for before the player is on screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadStems } from '../src/lib/play/load-stems.ts';
import { WebAudioPlayEngine } from '../src/lib/play/engine.ts';
import { createStemFeed } from '../src/lib/play/stem-feed.ts';
import { demoDecodeLanes } from '../src/lib/play/device-support.ts';
import { EARLY_MANIFEST_MAX_AGE_MS, requestManifestEarly, takeEarlyManifest } from '../src/lib/play/early-manifest.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const JOB = '11111111-2222-3333-4444-555555555555';
const bytesFor = (stem) => new Uint8Array([PLAYABLE_STEMS.indexOf(stem) + 1, 9, 9]).buffer;
const nameOf = (bytes) => PLAYABLE_STEMS[new Uint8Array(bytes)[0] - 1];
const tick = () => new Promise((r) => setTimeout(r, 0));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const manifest = (stems = PLAYABLE_STEMS) =>
  new Response(
    JSON.stringify({
      stems: stems.map((s) => ({ stem: s, signed_url: `https://r2.test/${s}.opus` })),
      state: 'ready',
      expires_in_sec: 900,
    }),
    { status: 200 },
  );
const early = (response) => ({ at: Date.now(), response });
const stemOf = (url) => String(url).split('/').pop().replace('.opus', '');

/** fetch: the manifest at once, each stem when `gates[stem]` resolves (at once when it has none). */
function fakeFetch({ stems = PLAYABLE_STEMS, gates = {}, status = {} } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/stems')) return manifest(stems);
    const stem = stemOf(url);
    await gates[stem]?.promise;
    return status[stem] ? new Response(null, { status: status[stem] }) : new Response(bytesFor(stem), { status: 200 });
  };
  return { f, calls };
}

/** An AudioContext whose decodes wait for `gate(stem)`; counts how many run at once. */
function fakeCtx({ gate = () => null, fail = () => false, durationSec = 1 } = {}) {
  const log = { started: [], live: 0, peak: 0 };
  const param = () => ({ value: 1, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} });
  const buffer = (length, sampleRate) => ({ numberOfChannels: 1, length, sampleRate, duration: length / sampleRate, getChannelData: () => new Float32Array(length) });
  return {
    log,
    sampleRate: 100,
    currentTime: 0,
    state: 'running',
    destination: {},
    addEventListener() {},
    removeEventListener() {},
    createGain: () => ({ gain: param(), connect() {}, disconnect() {} }),
    createBuffer: (_c, length, rate) => buffer(length, rate),
    async decodeAudioData(bytes) {
      const stem = nameOf(bytes);
      log.started.push(stem);
      log.peak = Math.max(log.peak, ++log.live);
      await gate(stem);
      await tick();
      log.live -= 1;
      if (fail(stem)) throw new DOMException('no', 'EncodingError');
      return { ...buffer(100, 100), duration: durationSec };
    },
    resume: async () => {},
    close: async () => {},
  };
}
const engineOn = (ctx) => new WebAudioPlayEngine({ createAudioContext: () => ctx, scheduleFrame: () => () => {} });
const states = (engine) => engine.getSnapshot().stems.map((s) => [s.name, s.availability]);

// ─── the queue ───────────────────────────────────────────────────────────────

test('stem feed: arrival order, waiting takers are served, and close ends every taker once it is empty', async () => {
  const feed = createStemFeed();
  const early = feed.next();
  const a = { name: 'bass', bytes: new ArrayBuffer(1) };
  const b = { name: 'drums', bytes: new ArrayBuffer(1) };
  feed.push(a);
  feed.push(b);
  assert.equal(await early, a);
  const waiting = [feed.next(), feed.next(), feed.next()];
  feed.close();
  assert.deepEqual(await Promise.all(waiting), [b, null, null]);
  feed.push(a);
  assert.equal(await feed.next(), null, 'a stem pushed after close is dropped');

  const full = createStemFeed();
  full.push(a);
  full.close();
  assert.equal(await full.next(), a, 'close does not lose what is queued');
  assert.equal(await full.next(), null);
});

// ─── the loader ──────────────────────────────────────────────────────────────

test('loadStems onStem: each stem is handed over as it arrives, before the others have finished', async () => {
  const [first, second] = PLAYABLE_STEMS;
  const gates = { [first]: deferred() };
  const got = [];
  const { f } = fakeFetch({ gates });
  const p = loadStems(JOB, { fetch: f, onStem: (s) => got.push(s) });
  while (got.length < PLAYABLE_STEMS.length - 1) await tick();
  assert.equal(got[0].name, second, 'arrival order, not contract order');
  assert.ok(!got.some((s) => s.name === first), 'the slow stem is still downloading');
  gates[first].resolve();
  const r = await p;
  assert.equal(got.at(-1).name, first);
  for (const s of got) assert.equal(nameOf(s.bytes), s.name);
  assert.deepEqual(r.sources, [], 'the loader keeps no bytes it has handed over');
  assert.deepEqual(r.missing, []);
});

test('loadStems onStem: a stem that never arrives is missing, not handed over; a throwing callback changes nothing', async () => {
  const gone = PLAYABLE_STEMS[2];
  const { f } = fakeFetch({ status: { [gone]: 404 } });
  const got = [];
  const r = await loadStems(JOB, {
    fetch: f,
    onStem: (s) => {
      got.push(s.name);
      throw new Error('caller bug');
    },
  });
  assert.deepEqual(got.sort(), PLAYABLE_STEMS.filter((s) => s !== gone).sort());
  assert.deepEqual(r.missing, [gone]);
});

test('loadStems onStem: a failed refresh with stems already handed over is a partial result, never a throw', async () => {
  const blocked = PLAYABLE_STEMS[0];
  let manifests = 0;
  const f = async (url) => {
    if (String(url).endsWith('/stems')) return ++manifests === 1 ? manifest() : new Response(null, { status: 503 });
    const stem = stemOf(url);
    return stem === blocked ? new Response(null, { status: 403 }) : new Response(bytesFor(stem), { status: 200 });
  };
  const r = await loadStems(JOB, { fetch: f, onStem: () => {} });
  assert.equal(r.refreshFailure?.status, 503);
  assert.deepEqual(r.missing, [blocked]);
  // With nothing handed over the same failure is still thrown (the zero-source rule).
  manifests = 0;
  const all403 = async (url) => (String(url).endsWith('/stems') ? f(url) : new Response(null, { status: 403 }));
  await assert.rejects(loadStems(JOB, { fetch: all403, onStem: () => {} }), { status: 503 });
});

test('loadStems onStem: healStem works while the load is still running', async () => {
  const slow = PLAYABLE_STEMS[1];
  const gates = { [slow]: deferred() };
  let healed;
  const { f } = fakeFetch({ gates });
  const p = loadStems(JOB, { fetch: f, onStem: (s, tools) => { healed ??= tools.healStem(s.name, s.bytes).then((b) => [s, b]); } });
  while (!healed) await tick();
  const [source, bytes] = await healed;
  assert.equal(bytes, source.bytes, 'network bytes are handed back for one more decode');
  gates[slow].resolve();
  const r = await p;
  assert.equal(r.healOutcome(source.name), 'redecode');
});

test('without onStem the loader returns the bytes, as before', async () => {
  const r = await loadStems(JOB, { fetch: fakeFetch().f });
  assert.deepEqual(r.sources.map((s) => s.name), [...PLAYABLE_STEMS]);
});

// ─── the early stem list ─────────────────────────────────────────────────────

test('firstManifest replaces the first stem-list request; a refresh asks for a new one', async () => {
  const { f, calls } = fakeFetch();
  await loadStems(JOB, { fetch: f, firstManifest: early(Promise.resolve(manifest())) });
  assert.equal(calls.filter((u) => u.endsWith('/stems')).length, 0);

  let once = true;
  const expired = async (url) => {
    if (!String(url).endsWith('/stems') && once) {
      once = false;
      return new Response(null, { status: 403 });
    }
    return f(url);
  };
  calls.length = 0;
  const r = await loadStems(JOB, { fetch: expired, firstManifest: early(Promise.resolve(manifest())) });
  assert.equal(calls.filter((u) => u.endsWith('/stems')).length, 1, 'the refresh is a real request');
  assert.deepEqual(r.missing, []);
});

test('firstManifest: a network failure falls back to asking; an HTTP refusal is the answer', async () => {
  const { f, calls } = fakeFetch();
  const r = await loadStems(JOB, { fetch: f, firstManifest: early(Promise.reject(new TypeError('offline'))) });
  assert.equal(r.sources.length, PLAYABLE_STEMS.length);
  assert.equal(calls.filter((u) => u.endsWith('/stems')).length, 1);
  await assert.rejects(loadStems(JOB, { fetch: f, firstManifest: early(Promise.resolve(new Response(null, { status: 429 }))) }), { code: 'RATE_LIMITED' });
});

test('early manifest: one request, taken once, only for its own job, and dropped when old, refused or failed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init?.cache]);
    return manifest();
  };
  try {
    const asked = Date.now();
    requestManifestEarly(JOB);
    requestManifestEarly(JOB);
    await flush();
    assert.deepEqual(calls, [[`/api/jobs/${JOB}/stems`, 'no-store']], 'a second ask joins the first');
    t.mock.timers.tick(500);
    const taken = takeEarlyManifest(JOB);
    assert.equal(taken.at, asked, 'the age of its links counts from the request');
    assert.equal((await taken.response).status, 200);
    assert.equal(takeEarlyManifest(JOB), null, 'taken once: "Try again" asks for real');

    requestManifestEarly(JOB);
    assert.equal(takeEarlyManifest('another-job'), null);

    requestManifestEarly(JOB);
    t.mock.timers.tick(EARLY_MANIFEST_MAX_AGE_MS);
    assert.equal(takeEarlyManifest(JOB), null, 'old signed links are not used');

    globalThis.fetch = async () => new Response(null, { status: 429 });
    requestManifestEarly(JOB);
    await flush();
    assert.equal(takeEarlyManifest(JOB), null, 'an old refusal is not shown to the next visitor of this page');

    globalThis.fetch = async () => { throw new TypeError('offline'); };
    requestManifestEarly(JOB);
    await flush(); // nobody takes it: must not become an unhandled rejection
    assert.equal(takeEarlyManifest(JOB), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('firstManifest still pending when the load is cancelled: the load ends at once', async () => {
  const ctl = new AbortController();
  const p = loadStems(JOB, { fetch: fakeFetch().f, signal: ctl.signal, firstManifest: early(new Promise(() => {})) });
  await tick();
  ctl.abort();
  await assert.rejects(p, { code: 'ABORTED' });
});

test('a load cancelled mid-download hands over nothing more', async () => {
  const slow = PLAYABLE_STEMS[0];
  const gates = { [slow]: deferred() };
  const ctl = new AbortController();
  const got = [];
  const p = loadStems(JOB, { fetch: fakeFetch({ gates }).f, signal: ctl.signal, onStem: (s) => got.push(s.name) });
  while (got.length < PLAYABLE_STEMS.length - 1) await tick();
  ctl.abort();
  gates[slow].resolve();
  await assert.rejects(p, { code: 'ABORTED' });
  assert.ok(!got.includes(slow));
});

// ─── the engine ──────────────────────────────────────────────────────────────

test('engine feed: a stem decodes while the others are still downloading', async () => {
  const ctx = fakeCtx();
  const engine = engineOn(ctx);
  const feed = createStemFeed();
  const done = engine.load([], { feed: feed.next });
  const [first, ...rest] = PLAYABLE_STEMS;
  feed.push({ name: first, bytes: bytesFor(first) });
  await tick();
  assert.deepEqual(ctx.log.started, [first]);
  assert.equal(engine.getSnapshot().status, 'loading');
  // Backwards on purpose: the result must not depend on arrival order.
  for (const name of rest.slice().reverse()) feed.push({ name, bytes: bytesFor(name) });
  feed.close();
  await done;
  assert.equal(engine.getSnapshot().status, 'ready');
  assert.deepEqual(states(engine), PLAYABLE_STEMS.map((n) => [n, 'ready']), 'contract order');
  assert.equal(ctx.log.peak, 1, 'one decode at a time unless asked');
});

test('engine lanes: 2 decodes two at once and never three; anything else is one', async () => {
  for (const [lanes, peak] of [[2, 2], [1, 1], [undefined, 1], [6, 1]]) {
    const ctx = fakeCtx();
    const engine = engineOn(ctx);
    await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), { lanes });
    assert.equal(ctx.log.peak, peak, `lanes ${lanes}`);
    assert.deepEqual(states(engine), PLAYABLE_STEMS.map((n) => [n, 'ready']));
  }
});

test('engine lanes: a song too long for two decodes at once keeps to one, whatever was asked', async () => {
  for (const [durationSec, peak] of [[262.5, 2], [262.6, 1], [300, 1]]) {
    const ctx = fakeCtx({ durationSec });
    const engine = engineOn(ctx);
    await engine.load(PLAYABLE_STEMS.map((name) => ({ name, bytes: bytesFor(name) })), { lanes: 2 });
    assert.equal(engine.getSnapshot().status, 'ready');
    assert.equal(ctx.log.peak, peak, `${durationSec} s`);
  }
});

test('engine feed: a stem that never came is unavailable, one that does not decode is encode_failed, repeats and strangers are skipped', async () => {
  const [absent, broken, ...ok] = PLAYABLE_STEMS;
  const ctx = fakeCtx({ fail: (s) => s === broken });
  const engine = engineOn(ctx);
  const feed = createStemFeed();
  for (const name of [broken, ...ok, ok[0]]) feed.push({ name, bytes: bytesFor(name) });
  feed.push({ name: 'kazoo', bytes: bytesFor(ok[0]) });
  feed.close();
  await engine.load([], { feed: feed.next, lanes: 2 });
  assert.equal(engine.getSnapshot().status, 'ready');
  assert.deepEqual(engine.getSnapshot().degraded.missing, [absent, broken]);
  assert.deepEqual(states(engine).slice(0, 2), [[absent, 'unavailable'], [broken, 'encode_failed']]);
  assert.equal(ctx.log.started.filter((s) => s === ok[0]).length, 1);
  const report = engine.getLoadReport().stems;
  assert.deepEqual([report[absent].outcome, report[broken].outcome, report[ok[0]].outcome], ['not_supplied', 'failed', 'ok']);
});

test('engine feed: a load that is disposed or replaced while it decodes publishes nothing', async () => {
  const gate = deferred();
  const ctx = fakeCtx({ gate: () => gate.promise });
  const engine = engineOn(ctx);
  const feed = createStemFeed();
  for (const name of PLAYABLE_STEMS) feed.push({ name, bytes: bytesFor(name) });
  const old = engine.load([], { feed: feed.next, lanes: 2 });
  await tick();
  engine.dispose();
  gate.resolve();
  await old;
  assert.equal(ctx.log.started.length, 1, 'no other stem is taken after dispose');
  assert.notEqual(engine.getSnapshot().status, 'ready');
});

// ─── who may decode two at once ──────────────────────────────────────────────

test('two decodes at once only on the desktop path of a Chromium browser', () => {
  const chromium = { userAgentData: { mobile: false } };
  assert.equal(demoDecodeLanes({ reason: null }, chromium), 2);
  for (const reason of ['mobile', 'touch-only', 'low-memory']) assert.equal(demoDecodeLanes({ reason }, chromium), 1, reason);
  assert.equal(demoDecodeLanes({ reason: null }, {}), 1, 'Safari (an iPad with a trackpad too) and Firefox');
  assert.equal(demoDecodeLanes({ reason: null }, undefined), 1);
});
