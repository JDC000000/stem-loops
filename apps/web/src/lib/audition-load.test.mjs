// Run: pnpm --filter web test
// Audition load: non-ok / decode failure -> typed error (#634); one shared context (#633).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadLoopBuffer, makeContextProvider, AuditionLoadError, AUDITION_LOAD_ERROR } from './audition-load.ts';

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
