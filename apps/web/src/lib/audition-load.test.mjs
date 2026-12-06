// Run: pnpm --filter web test
// Audition load: non-ok / decode failure -> typed error (#634); one shared context (#633).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadLoopBuffer, makeContextProvider, AuditionLoadError, AUDITION_LOAD_ERROR, shouldShowLoadError } from './audition-load.ts';

const okResp = { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
const ctxWith = (over = {}) => ({ state: 'running', resume: async () => {}, decodeAudioData: async () => 'BUF', ...over });

test('403 response throws http AuditionLoadError and never decodes', async () => {
  let decoded = false;
  const ctx = ctxWith({ decodeAudioData: async () => { decoded = true; return 'x'; } });
  const fetch = async () => ({ ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(loadLoopBuffer('u', { fetch, getContext: () => ctx }), (e) => {
    assert.ok(e instanceof AuditionLoadError);
    assert.equal(e.kind, 'http');
    assert.equal(e.status, 403);
    assert.equal(e.message, AUDITION_LOAD_ERROR);
    return true;
  });
  assert.equal(decoded, false);
});

test('200 + decode rejection throws decode AuditionLoadError', async () => {
  const ctx = ctxWith({ decodeAudioData: async () => { throw new Error('bad'); } });
  await assert.rejects(loadLoopBuffer('u', { fetch: async () => okResp, getContext: () => ctx }), (e) => {
    assert.ok(e instanceof AuditionLoadError);
    assert.equal(e.kind, 'decode');
    assert.equal(e.status, undefined);
    return true;
  });
});

test('success returns ctx and buffer; passes url and signal to fetch', async () => {
  const ctx = ctxWith();
  const sig = new AbortController().signal;
  let seen;
  const fetch = async (u, init) => { seen = [u, init.signal]; return okResp; };
  const out = await loadLoopBuffer('http://x/y.wav', { fetch, getContext: () => ctx }, sig);
  assert.equal(out.buffer, 'BUF');
  assert.equal(out.ctx, ctx);
  assert.deepEqual(seen, ['http://x/y.wav', sig]);
});

test('suspended context is resumed before fetch; running is not', async () => {
  const order = [];
  const sus = ctxWith({ state: 'suspended', resume: async () => { order.push('resume'); } });
  await loadLoopBuffer('u', { fetch: async () => { order.push('fetch'); return okResp; }, getContext: () => sus });
  assert.deepEqual(order, ['resume', 'fetch']);
  let resumed = false;
  const run = ctxWith({ resume: async () => { resumed = true; } });
  await loadLoopBuffer('u', { fetch: async () => okResp, getContext: () => run });
  assert.equal(resumed, false);
});

test('network/abort rejection from fetch is rethrown untouched, not a load error', async () => {
  const boom = new Error('aborted');
  await assert.rejects(
    loadLoopBuffer('u', { fetch: async () => { throw boom; }, getContext: () => ctxWith() }),
    (e) => e === boom,
  );
});

test('two calls construct the context once', () => {
  let n = 0;
  const get = makeContextProvider(() => { n++; return { state: 'running' }; });
  const a = get();
  const b = get();
  assert.equal(n, 1);
  assert.equal(a, b);
});

test('closed context is recreated; suspended is kept', () => {
  let n = 0;
  const made = [];
  const get = makeContextProvider(() => { n++; const c = { state: 'running' }; made.push(c); return c; });
  const first = get();
  first.state = 'suspended';
  assert.equal(get(), first);
  first.state = 'closed';
  const second = get();
  assert.equal(n, 2);
  assert.notEqual(second, first);
  assert.equal(get(), second);
});

const tick = () => new Promise((r) => setTimeout(r, 5));

test('resume is awaited before fetch starts (async resume)', async () => {
  const order = [];
  const sus = ctxWith({ state: 'suspended', resume: async () => { await tick(); order.push('resumed'); } });
  await loadLoopBuffer('u', { fetch: async () => { order.push('fetch'); return okResp; }, getContext: () => sus });
  assert.deepEqual(order, ['resumed', 'fetch']);
});

for (const state of ['suspended', 'interrupted', 'closed']) {
  test(`${state} context is resumed before use`, async () => {
    let resumed = 0;
    await loadLoopBuffer('u', { fetch: async () => okResp, getContext: () => ctxWith({ state, resume: async () => { resumed++; } }) });
    assert.equal(resumed, 1);
  });
}

test('resume rejection propagates raw and fetch is never called', async () => {
  const boom = new Error('resume failed');
  let fetched = false;
  await assert.rejects(
    loadLoopBuffer('u', { fetch: async () => { fetched = true; return okResp; }, getContext: () => ctxWith({ state: 'interrupted', resume: async () => { throw boom; } }) }),
    (e) => e === boom,
  );
  assert.equal(fetched, false);
});

test('getContext throwing propagates raw', async () => {
  const boom = new Error('ctx cap');
  await assert.rejects(loadLoopBuffer('u', { fetch: async () => okResp, getContext: () => { throw boom; } }), (e) => e === boom);
});

for (const status of [404, 500, 401]) {
  test(`status ${status} is an http error carrying that status, and never reads or decodes the body`, async () => {
    let decoded = false;
    let read = false;
    const fetch = async () => ({ ok: false, status, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } });
    const ctx = ctxWith({ decodeAudioData: async () => { decoded = true; return 'x'; } });
    await assert.rejects(loadLoopBuffer('u', { fetch, getContext: () => ctx }), (e) => {
      assert.ok(e instanceof AuditionLoadError);
      assert.equal(e.kind, 'http');
      assert.equal(e.status, status);
      return true;
    });
    assert.equal(decoded, false, `${status}: no decode`);
    assert.equal(read, false, `${status}: body not read`);
  });
}

test('error name is AuditionLoadError for http and decode', () => {
  assert.equal(new AuditionLoadError('http', 403).name, 'AuditionLoadError');
  assert.equal(new AuditionLoadError('decode').name, 'AuditionLoadError');
  assert.equal(new AuditionLoadError('decode').message, AUDITION_LOAD_ERROR);
});

test('arrayBuffer body failure is rethrown raw, not a decode error', async () => {
  const boom = new TypeError('body dropped');
  const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => { throw boom; } });
  await assert.rejects(loadLoopBuffer('u', { fetch, getContext: () => ctxWith() }), (e) => e === boom);
});

test('decode is given the fetched body', async () => {
  const body = new ArrayBuffer(3);
  let got;
  const ctx = ctxWith({ decodeAudioData: async (d) => { got = d; return 'B'; } });
  await loadLoopBuffer('u', { fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => body }), getContext: () => ctx });
  assert.equal(got, body);
});

test('interrupted context is kept, not recreated', () => {
  let n = 0;
  const get = makeContextProvider(() => { n++; return { state: 'running' }; });
  const first = get();
  first.state = 'interrupted';
  assert.equal(get(), first);
  assert.equal(n, 1);
});

test('shouldShowLoadError: every failure shown unless our abort', () => {
  const live = new AbortController().signal;
  const dead = new AbortController();
  dead.abort();
  assert.equal(shouldShowLoadError(new TypeError('Failed to fetch'), live), true);
  assert.equal(shouldShowLoadError(new Error('resume'), live), true);
  assert.equal(shouldShowLoadError(new AuditionLoadError('http', 403), live), true);
  assert.equal(shouldShowLoadError(new AuditionLoadError('decode'), live), true);
  assert.equal(shouldShowLoadError(new TypeError('x')), true);
  for (const name of ['NotAllowedError', 'InvalidStateError', 'AbortError']) {
    assert.equal(shouldShowLoadError(new DOMException('x', name), live), true, `${name} with live signal`);
  }
  assert.equal(shouldShowLoadError(new DOMException('a', 'AbortError'), dead.signal), false);
  assert.equal(shouldShowLoadError(new AuditionLoadError('http', 403), dead.signal), false);
});

test('the load error copy is exact, and every AuditionLoadError carries it', () => {
  assert.equal(AUDITION_LOAD_ERROR, "Couldn't load this loop. Refresh the page.");
  assert.equal(new AuditionLoadError('http', 403).message, AUDITION_LOAD_ERROR);
  assert.equal(new AuditionLoadError('decode').message, AUDITION_LOAD_ERROR);
});

test('getContext is called once; the resumed context decodes and is returned', async () => {
  const made = [];
  const getContext = () => {
    const c = { state: 'suspended', resumed: 0, decoded: 0,
      resume: async () => { c.resumed++; }, decodeAudioData: async () => { c.decoded++; return 'B'; } };
    made.push(c);
    return c;
  };
  const out = await loadLoopBuffer('u', { fetch: async () => okResp, getContext });
  assert.equal(made.length, 1);
  assert.equal(out.ctx, made[0]);
  assert.equal(made[0].resumed, 1);
  assert.equal(made[0].decoded, 1);
});
