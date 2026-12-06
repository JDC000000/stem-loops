// verifyHcaptchaToken deadline tests (Refs #735). No real network, no real waits:
// injected fake timers, plus node:test mock timers for the production default seam.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const js = ts.transpileModule(readFileSync(join(WEB, 'src/lib/hcaptcha.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { verifyHcaptchaToken, HCAPTCHA_TIMEOUT_MS } = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
);

const realFetch = globalThis.fetch;
let seenSignal;
beforeEach(() => {
  process.env.HCAPTCHA_SECRET_KEY = 'test-secret';
  seenSignal = undefined;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.HCAPTCHA_SECRET_KEY;
});

// Fake timer seam: records scheduled timers; fire() runs the pending one.
function fakeTimers() {
  const t = { scheduled: [], cleared: [], fired: false };
  t.setTimer = (fn, ms) => {
    const h = { fn, ms };
    t.scheduled.push(h);
    return h;
  };
  t.clearTimer = (h) => t.cleared.push(h);
  t.fire = () => t.scheduled[0].fn();
  return t;
}
const tick = () => new Promise((r) => setImmediate(r));
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const TIMEOUT = { success: false, errorCodes: ['timeout'] };

test('exported deadline is 5000 ms and is the default scheduled delay', async () => {
  assert.equal(HCAPTCHA_TIMEOUT_MS, 5000);
  const t = fakeTimers();
  globalThis.fetch = async () => okJson({ success: true });
  await verifyHcaptchaToken('tok', undefined, t);
  assert.equal(t.scheduled.length, 1);
  assert.equal(t.scheduled[0].ms, HCAPTCHA_TIMEOUT_MS);
});

test('opts.timeoutMs overrides the delay', async () => {
  const t = fakeTimers();
  globalThis.fetch = async () => okJson({ success: true });
  await verifyHcaptchaToken('tok', undefined, { ...t, timeoutMs: 123 });
  assert.equal(t.scheduled[0].ms, 123);
});

test('opts.timeoutMs of 0 is honoured (requested delay is exactly 0, not the 5000 default)', async () => {
  const t = fakeTimers();
  globalThis.fetch = async () => okJson({ success: true });
  await verifyHcaptchaToken('tok', undefined, { ...t, timeoutMs: 0 });
  assert.equal(t.scheduled.length, 1);
  assert.equal(t.scheduled[0].ms, 0);
  assert.notEqual(t.scheduled[0].ms, HCAPTCHA_TIMEOUT_MS);
});

test('fetch never settles -> timeout', async () => {
  const t = fakeTimers();
  globalThis.fetch = () => new Promise(() => {});
  const p = verifyHcaptchaToken('tok', undefined, t);
  await tick();
  t.fire();
  assert.deepEqual(await p, TIMEOUT);
  assert.equal(t.cleared.length, 1);
});

test('fetch resolves but json() never settles -> timeout', async () => {
  const t = fakeTimers();
  globalThis.fetch = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) });
  const p = verifyHcaptchaToken('tok', undefined, t);
  await tick();
  t.fire();
  assert.deepEqual(await p, TIMEOUT);
});

test('signal is passed to fetch and aborted on timeout', async () => {
  const t = fakeTimers();
  globalThis.fetch = (url, init) => {
    seenSignal = init.signal;
    return new Promise(() => {});
  };
  const p = verifyHcaptchaToken('tok', undefined, t);
  await tick();
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
  t.fire();
  await p;
  assert.equal(seenSignal.aborted, true);
});

test('fetch honouring the signal (rejects on abort) still yields timeout, not network-error', async () => {
  const t = fakeTimers();
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
    );
  const p = verifyHcaptchaToken('tok', undefined, t);
  await tick();
  t.fire();
  assert.deepEqual(await p, TIMEOUT);
});

test('fetch that ignores the signal is still cut off by the deadline', async () => {
  const t = fakeTimers();
  let resolveLate;
  globalThis.fetch = () => new Promise((r) => (resolveLate = r));
  const p = verifyHcaptchaToken('tok', undefined, t);
  await tick();
  t.fire();
  assert.deepEqual(await p, TIMEOUT);
  resolveLate(okJson({ success: true })); // late success must have no effect
  await tick();
});

test('fast success: unchanged, timer cleared, signal not aborted', async () => {
  const t = fakeTimers();
  globalThis.fetch = async (url, init) => {
    seenSignal = init.signal;
    return okJson({ success: true });
  };
  assert.deepEqual(await verifyHcaptchaToken('tok', undefined, t), { success: true });
  assert.equal(t.cleared.length, 1);
  assert.equal(t.cleared[0], t.scheduled[0]);
  assert.equal(seenSignal.aborted, false);
});

test('fast failure paths keep their codes and clear the timer', async () => {
  const cases = [
    [async () => ({ ok: false, status: 503, json: async () => ({}) }), ['http-503']],
    [async () => okJson({ success: false, 'error-codes': ['invalid-input-response', 7] }), ['invalid-input-response']],
    [async () => okJson({ success: 'true' }), []],
    [async () => okJson({ success: 1 }), []],
    [async () => okJson({ success: false, 'error-codes': 'bad' }), []],
    [async () => { throw new Error('boom'); }, ['network-error']],
    [async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }), ['network-error']],
  ];
  for (const [impl, codes] of cases) {
    const t = fakeTimers();
    globalThis.fetch = impl;
    assert.deepEqual(await verifyHcaptchaToken('tok', undefined, t), { success: false, errorCodes: codes });
    assert.equal(t.cleared.length, 1);
  }
});

test('early-return error codes do not start a timer', async () => {
  const t = fakeTimers();
  globalThis.fetch = () => assert.fail('fetch must not be called');
  assert.deepEqual(await verifyHcaptchaToken('', undefined, t), { success: false, errorCodes: ['missing-input-response'] });
  delete process.env.HCAPTCHA_SECRET_KEY;
  assert.deepEqual(await verifyHcaptchaToken('tok', undefined, t), { success: false, errorCodes: ['missing-secret-env'] });
  assert.equal(t.scheduled.length, 0);
});

test('late rejection after timeout is swallowed (no unhandled rejection)', async () => {
  const t = fakeTimers();
  let rejectLate;
  globalThis.fetch = () => new Promise((_, rej) => (rejectLate = rej));
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const p = verifyHcaptchaToken('tok', undefined, t);
    await tick();
    t.fire();
    assert.deepEqual(await p, TIMEOUT);
    rejectLate(new Error('late'));
    await tick();
    await tick();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test('production default seam: does not fire before 5000 ms, fires at 5000 ms', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.fetch = () => new Promise(() => {});
  let done = false;
  const p = verifyHcaptchaToken('tok').then((r) => ((done = true), r));
  await tick();
  ctx.mock.timers.tick(HCAPTCHA_TIMEOUT_MS - 1);
  await tick();
  assert.equal(done, false);
  ctx.mock.timers.tick(1);
  assert.deepEqual(await p, TIMEOUT);
});

test('production default seam: fast success clears the real timer (no late abort)', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.fetch = async (url, init) => {
    seenSignal = init.signal;
    return okJson({ success: true });
  };
  assert.deepEqual(await verifyHcaptchaToken('tok'), { success: true });
  ctx.mock.timers.tick(HCAPTCHA_TIMEOUT_MS * 2);
  assert.equal(seenSignal.aborted, false);
});
