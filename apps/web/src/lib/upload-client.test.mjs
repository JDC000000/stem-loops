// putToR2 retry/status handling (#682). Fake XMLHttpRequest, injected zero-delay backoff; one
// test injects nothing and drives the production setTimeout default with node's mock timers.
// upload-client.ts imports '@/lib/error-copy' (itself import-free), so both are transpiled
// into data: URLs like the other loader-based tests.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const LIB = dirname(fileURLToPath(import.meta.url));
const toUrl = (src) =>
  'data:text/javascript;base64,' +
  Buffer.from(
    ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText,
  ).toString('base64');
const ERR_URL = toUrl(readFileSync(join(LIB, 'error-copy.ts'), 'utf8'));
const { UPLOAD_STORAGE_REJECTED_MSG } = await import(ERR_URL);
const clientSrc = readFileSync(join(LIB, 'upload-client.ts'), 'utf8').replace(/from ['"]@\/lib\/error-copy['"]/, `from '${ERR_URL}'`);
const { putToR2 } = await import(toUrl(clientSrc));

const NETWORK_MSG_RE = /^Upload failed after 3 tries\. This is usually a browser extension\/ad-blocker/;

// Scripted outcomes, one per XHR send: a number is an HTTP status, 'error' fires onerror, 'throw' makes send() throw synchronously.
let script;
let sends;
let requests; // one entry per send(): { method, url, headers, body }, so the request itself is pinned (fable N1)
class FakeXHR {
  constructor() { this.upload = {}; this.readyState = 4; this.status = 0; this.statusText = ''; this.responseText = ''; this.req = { headers: {} }; }
  open(method, url) { this.req.method = method; this.req.url = url; }
  setRequestHeader(name, value) { this.req.headers[name] = value; }
  send(body) {
    requests.push({ ...this.req, body, nargs: arguments.length });
    const outcome = script[sends++];
    if (outcome === 'throw') throw new Error('InvalidStateError: bad state');
    queueMicrotask(() => {
      if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 });
      if (outcome === 'error') return this.onerror();
      this.status = outcome;
      this.responseText = '<Error><Code>SlowDown</Code></Error>';
      this.onload();
    });
  }
}
const realXHR = globalThis.XMLHttpRequest;
const realErr = console.error;
const realInfo = console.info;
beforeEach(() => {
  sends = 0;
  requests = [];
  globalThis.XMLHttpRequest = FakeXHR;
  console.error = () => {};
  console.info = () => {};
});
afterEach(() => {
  globalThis.XMLHttpRequest = realXHR;
  console.error = realErr;
  console.info = realInfo;
});

const file = { size: 10 };
function run(outcomes, withDelay = true) {
  script = outcomes;
  const progress = [];
  const delays = [];
  const delay = async (ms) => { delays.push(ms); };
  const p = putToR2('https://x.invalid/put', file, 'audio/mpeg', (n) => progress.push(n), withDelay ? delay : undefined);
  return { p, progress, delays };
}

test('success on first attempt: one send, no backoff, no reset', async () => {
  const { p, progress, delays } = run([200]);
  await p;
  assert.equal(sends, 1);
  assert.deepEqual(delays, []);
  assert.deepEqual(progress, [50]);
});

test('503 then 200 resolves after exactly 2 attempts with 1.5s backoff', async () => {
  const { p, delays } = run([503, 200]);
  await p;
  assert.equal(sends, 2);
  assert.deepEqual(delays, [1500]);
});

for (const status of [500, 502, 504]) {
  test(`${status} is retried then resolves`, async () => {
    const { p } = run([status, 200]);
    await p;
    assert.equal(sends, 2);
  });
}

test('503 x3 rejects with the friendly message after exactly 3 attempts, backoff 1.5s then 3s', async () => {
  const { p, delays } = run([503, 503, 503]);
  await assert.rejects(p, (e) => {
    assert.equal(e.message, UPLOAD_STORAGE_REJECTED_MSG);
    assert.doesNotMatch(e.message, /ad-blocker|503|<Error>|cloudflare|SlowDown/i);
    return true;
  });
  assert.equal(sends, 3);
  assert.deepEqual(delays, [1500, 3000]);
});

test('503, 502, 200 uses the third attempt', async () => {
  const { p } = run([503, 502, 200]);
  await p;
  assert.equal(sends, 3);
});

for (const status of [403, 404, 400, 501, 301]) {
  test(`${status} is NOT retried: 1 attempt, friendly message, no backoff`, async () => {
    const { p, delays, progress } = run([status, 200]);
    await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG);
    assert.equal(sends, 1);
    assert.deepEqual(delays, []);
    assert.deepEqual(progress, [50]); // no reset
  });
}

test('status sweep 100..599 (excluding 2xx): retried iff 500/502/503/504, else exactly 1 send', async () => {
  const RETRIED = new Set([500, 502, 503, 504]);
  for (let status = 100; status <= 599; status++) {
    if (status >= 200 && status < 300) continue;
    const retried = RETRIED.has(status);
    sends = 0;
    const { p, delays } = run([status, status, status, 200]);
    await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG, `status ${status}`);
    assert.equal(sends, retried ? 3 : 1, `status ${status} send count`);
    assert.deepEqual(delays, retried ? [1500, 3000] : [], `status ${status} backoff`);
  }
});

test('synchronous send() throw: 1 send, no backoff, the fixed friendly line (never the raw exception text)', async () => {
  const { p, delays } = run(['throw', 200, 200]);
  // RETRO868 N1(b): this used to show "InvalidStateError: bad state" to the user (QW-3 says never).
  await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG && !/InvalidStateError/.test(e.message) && !NETWORK_MSG_RE.test(e.message));
  assert.equal(sends, 1);
  assert.deepEqual(delays, []);
});

test('synchronous send() throw: the raw exception still reaches the console for diagnosis', async () => {
  const logged = [];
  console.error = (...a) => logged.push(a);
  const { p } = run(['throw']);
  await assert.rejects(p);
  const entry = logged.find((a) => a[0] === '[upload] PUT failed');
  assert.ok(entry, 'the raw failure is logged');
  assert.match(entry[1].error.message, /InvalidStateError: bad state/);
});

test('network error is retried 3 times, then the network/ad-blocker message', async () => {
  const { p, delays } = run(['error', 'error', 'error']);
  await assert.rejects(p, (e) => NETWORK_MSG_RE.test(e.message) && e.message !== UPLOAD_STORAGE_REJECTED_MSG);
  assert.equal(sends, 3);
  assert.deepEqual(delays, [1500, 3000]);
});

test('network error then 200 resolves', async () => {
  const { p } = run(['error', 200]);
  await p;
  assert.equal(sends, 2);
});

test('network error then a 5xx x2 ends with the friendly message', async () => {
  const { p } = run(['error', 503, 503]);
  await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG);
  assert.equal(sends, 3);
});

test('every attempt is a PUT of the same file to the presigned URL with the presigned Content-Type', async () => {
  const { p } = run([503, 'error', 200]);
  await p;
  assert.equal(requests.length, 3);
  for (const r of requests) {
    assert.equal(r.method, 'PUT');
    assert.equal(r.url, 'https://x.invalid/put');
    assert.deepEqual(r.headers, { 'Content-Type': 'audio/mpeg' });
    assert.equal(r.nargs, 1);
    assert.strictEqual(r.body, file);
  }
});

// #794 (fable N3): the final message reflects the most informative failure across attempts.
// Any HTTP answer from storage (a retried 5xx) means the network path to R2 worked, so the
// friendly storage line wins; the ad-blocker hint only when every attempt failed at the network
// layer. Table: outcomes -> expected final message, send count and backoff.
const NET = 'network/ad-blocker';
const STORAGE = 'storage friendly line';
for (const [outcomes, expected, nSends, backoff] of [
  [[503, 503, 'error'], STORAGE, 3, [1500, 3000]], // 5xx -> net (the #794 case; was the ad-blocker text)
  [[500, 'error', 'error'], STORAGE, 3, [1500, 3000]], // one 5xx first, then net x2
  [['error', 502, 'error'], STORAGE, 3, [1500, 3000]], // 5xx in the middle
  [['error', 503, 503], STORAGE, 3, [1500, 3000]], // net -> 5xx
  [['error', 'error', 504], STORAGE, 3, [1500, 3000]], // net x2 -> 5xx
  [['error', 'error', 'error'], NET, 3, [1500, 3000]], // net only
  [[503, 503, 503], STORAGE, 3, [1500, 3000]], // 5xx only
  [[403, 'error', 'error'], STORAGE, 1, []], // 4xx: not retried
  [['error', 403, 'error'], STORAGE, 2, [1500]], // net -> 4xx: stops at the 4xx
  [[503, 403, 'error'], STORAGE, 2, [1500]], // 5xx -> 4xx
  // RETRO868 F11: a retried attempt, then send() throws synchronously. The fixed line either way,
  // never the raw exception text; the raw error is logged once (asserted below).
  [[503, 'throw'], STORAGE, 2, [1500]],
  [['error', 'throw'], STORAGE, 2, [1500]],
  [[503, 'error', 'throw'], STORAGE, 3, [1500, 3000]],
]) {
  test(`#794 ${outcomes.join(', ')}: ${nSends} send(s), ends with the ${expected} message`, async () => {
    const logged = [];
    console.error = (...a) => logged.push(a);
    const { p, delays } = run(outcomes);
    await assert.rejects(p, (e) => {
      if (expected === NET) {
        assert.match(e.message, NETWORK_MSG_RE);
        assert.notEqual(e.message, UPLOAD_STORAGE_REJECTED_MSG);
      } else {
        assert.equal(e.message, UPLOAD_STORAGE_REJECTED_MSG);
        assert.doesNotMatch(e.message, /ad-blocker|network|CORS|cloudflare|503|<Error>|InvalidStateError/i);
      }
      return true;
    });
    assert.equal(sends, nSends);
    assert.deepEqual(delays, backoff);
    // The raw-error line: once when the final failure is a synchronous throw (also after a retried attempt), never otherwise.
    const raw = logged.filter((a) => a[0] === '[upload] PUT failed');
    if (outcomes.at(-1) === 'throw') {
      assert.equal(raw.length, 1);
      assert.match(raw[0][1].error.message, /InvalidStateError: bad state/);
    } else {
      assert.deepEqual(raw, []);
    }
  });
}

test('progress resets to 0 between attempts (not after the last)', async () => {
  const { p, progress } = run([503, 503, 503]);
  await assert.rejects(p);
  assert.deepEqual(progress, [50, 0, 50, 0, 50]);
});

test('production default backoff (nothing injected) uses setTimeout 1500 then 3000', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    script = [503, 503, 200];
    let done = false;
    const p = putToR2('https://x.invalid/put', file, 'audio/mpeg', () => {}).then(() => { done = true; });
    const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    await flush();
    assert.equal(sends, 1);
    mock.timers.tick(1499);
    await flush();
    assert.equal(sends, 1);
    mock.timers.tick(1);
    await flush();
    assert.equal(sends, 2);
    mock.timers.tick(2999);
    await flush();
    assert.equal(sends, 2);
    mock.timers.tick(1);
    await flush();
    await p;
    assert.equal(sends, 3);
    assert.ok(done);
  } finally {
    mock.timers.reset();
  }
});
