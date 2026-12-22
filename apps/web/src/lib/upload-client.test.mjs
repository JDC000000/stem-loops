// putToR2 retry/status handling (#682; retry window and permissions, uploads recover). Fake XMLHttpRequest, injected zero-delay backoff; one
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
const { UPLOAD_CONNECTION_LOST_MSG, UPLOAD_STORAGE_REJECTED_MSG } = await import(ERR_URL);
const clientSrc = readFileSync(join(LIB, 'upload-client.ts'), 'utf8').replace(/from ['"]@\/lib\/error-copy['"]/, `from '${ERR_URL}'`);
const { putToR2 } = await import(toUrl(clientSrc));

// The whole schedule: 7 tries, 45.5 s of waiting.
const WAITS = [1500, 3000, 5000, 8000, 12000, 16000];
const TRIES = WAITS.length + 1;
const times = (n, x) => Array(n).fill(x);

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
const permission = (n) => ({ jobId: `job-${n}`, key: `job-${n}/_input.mp3`, uploadUrl: `https://x.invalid/put/${n}`, contentType: 'audio/mpeg' });
/** `refreshes`: what each refresh throws, in order (undefined or missing: it answers). `delay`: replaces the clock-advancing one; null injects nothing. */
function run(outcomes, { refreshes = [], delay } = {}) {
  script = outcomes;
  const progress = [];
  const delays = [];
  const clock = { t: 0 };
  const seen = { refreshes: 0, retrying: 0 };
  const refresh = async () => {
    const e = refreshes[seen.refreshes++];
    if (e) throw e;
    return permission(seen.refreshes + 1);
  };
  const injected = delay === null ? {} : {
    now: () => clock.t,
    delay: async (ms) => { delays.push(ms); if (delay) await delay(ms, clock); else clock.t += ms; },
  };
  const p = putToR2(permission(1), refresh, file, { onProgress: (n) => progress.push(n), onRetrying: () => { seen.retrying++; progress.push('retrying'); }, ...injected });
  return { p, progress, delays, clock, seen };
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

test('503 every time rejects with the friendly message after the whole retry window', async () => {
  const { p, delays } = run(times(9, 503));
  await assert.rejects(p, (e) => {
    assert.equal(e.message, UPLOAD_STORAGE_REJECTED_MSG);
    assert.doesNotMatch(e.message, /ad-blocker|503|<Error>|cloudflare|SlowDown/i);
    return true;
  });
  assert.equal(sends, TRIES);
  assert.deepEqual(delays, WAITS);
});

test('503, 502, 200 uses the third attempt', async () => {
  const { p } = run([503, 502, 200]);
  await p;
  assert.equal(sends, 3);
});

for (const status of [404, 401, 501, 301]) {
  test(`${status} is NOT retried: 1 attempt, friendly message, no backoff`, async () => {
    const { p, delays, progress } = run([status, 200]);
    await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG);
    assert.equal(sends, 1);
    assert.deepEqual(delays, []);
    assert.deepEqual(progress, [50]); // no reset
  });
}

test('status sweep 100..599 (excluding 2xx): 500/502/503/504 use the window, 400/403 get one fresh permission, else exactly 1 send', async () => {
  const RETRIED = new Set([500, 502, 503, 504]);
  const ONCE = new Set([400, 403]);
  for (let status = 100; status <= 599; status++) {
    if (status >= 200 && status < 300) continue;
    const waits = RETRIED.has(status) ? WAITS : ONCE.has(status) ? WAITS.slice(0, 1) : [];
    sends = 0;
    const { p, delays } = run(times(9, status));
    await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG, `status ${status}`);
    assert.equal(sends, waits.length + 1, `status ${status} send count`);
    assert.deepEqual(delays, waits, `status ${status} backoff`);
  }
});

test('synchronous send() throw: 1 send, no backoff, the fixed friendly line (never the raw exception text)', async () => {
  const { p, delays } = run(['throw', 200, 200]);
  // RETRO868 N1(b): this used to show "InvalidStateError: bad state" to the user (QW-3 says never).
  await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG);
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

test('network errors: retries go on for at least 45 s on the same young permission, then the connection message', async () => {
  const { p, delays, seen } = run(times(9, 'error'));
  await assert.rejects(p, (e) => e.message === UPLOAD_CONNECTION_LOST_MSG);
  assert.equal(sends, TRIES);
  assert.deepEqual(delays, WAITS);
  assert.ok(delays.reduce((a, b) => a + b) >= 45_000);
  assert.equal(seen.refreshes, 0, 'a failed run costs the shared address (lib/admission.ts) no extra permission');
  assert.deepEqual([...new Set(requests.map((q) => q.url))], [permission(1).uploadUrl]);
});

test('network error then 200 resolves', async () => {
  const { p } = run(['error', 200]);
  await p;
  assert.equal(sends, 2);
});

test('network error then 5xx to the end finishes with the friendly message', async () => {
  const { p } = run(['error', ...times(8, 503)]);
  await assert.rejects(p, (e) => e.message === UPLOAD_STORAGE_REJECTED_MSG);
  assert.equal(sends, TRIES);
});

test('every attempt is a PUT of the same file to the presigned URL with the presigned Content-Type', async () => {
  const { p } = run([503, 'error', 200]);
  await p;
  assert.equal(requests.length, 3);
  for (const r of requests) {
    assert.equal(r.method, 'PUT');
    assert.equal(r.url, permission(1).uploadUrl);
    assert.deepEqual(r.headers, { 'Content-Type': 'audio/mpeg' });
    assert.equal(r.nargs, 1);
    assert.strictEqual(r.body, file);
  }
});

// #794 (fable N3): the final message reflects the most informative failure across attempts.
// Any HTTP answer from storage means the network path to it worked, so the friendly storage line
// wins; the connection line only when every attempt failed at the network layer.
// Table: outcomes -> expected final message, send count and backoff.
const NET = 'connection line';
const STORAGE = 'storage friendly line';
for (const [outcomes, expected, nSends, backoff] of [
  [[...times(6, 503), 'error'], STORAGE, TRIES, WAITS], // 5xx -> net (the #794 case)
  [[500, ...times(6, 'error')], STORAGE, TRIES, WAITS], // one 5xx first, then net
  [['error', 502, ...times(5, 'error')], STORAGE, TRIES, WAITS], // 5xx in the middle
  [[...times(6, 'error'), 504], STORAGE, TRIES, WAITS], // net -> 5xx
  [times(7, 'error'), NET, TRIES, WAITS], // net only
  [times(7, 503), STORAGE, TRIES, WAITS], // 5xx only
  [[404, 'error', 'error'], STORAGE, 1, []], // definitive 4xx: not retried
  [['error', 404, 'error'], STORAGE, 2, [1500]], // net -> 4xx: stops at the 4xx
  [[503, 404, 'error'], STORAGE, 2, [1500]], // 5xx -> 4xx
  [[403, ...times(6, 'error')], STORAGE, TRIES, WAITS], // refused permission, then net
  [[403, 'error', 403], STORAGE, 3, [1500, 3000]], // a second refusal is final, also after a drop
  [[400, 403], STORAGE, 2, [1500]],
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
        assert.equal(e.message, UPLOAD_CONNECTION_LOST_MSG);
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

test('onRetrying is said after each failed try but the last, before the next progress', async () => {
  const { p, progress } = run(times(7, 503));
  await assert.rejects(p);
  assert.deepEqual(progress, [...times(6, [50, 'retrying']).flat(), 50]);
});

test('production default backoff (nothing injected) waits with setTimeout and Date.now for the whole window', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { p } = run(times(9, 'error'), { delay: null });
    const failed = assert.rejects(p, (e) => e.message === UPLOAD_CONNECTION_LOST_MSG);
    const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    await flush();
    assert.equal(sends, 1);
    for (const [i, ms] of WAITS.entries()) {
      mock.timers.tick(ms - 1);
      await flush();
      assert.equal(sends, i + 1);
      mock.timers.tick(1);
      await flush();
      assert.equal(sends, i + 2);
    }
    await failed;
  } finally {
    mock.timers.reset();
  }
});

test('the browser coming back online retries at once, and leaves no timer or listener behind', async () => {
  const target = new EventTarget();
  const listeners = new Set();
  globalThis.addEventListener = (t, f) => { listeners.add(f); target.addEventListener(t, f); };
  globalThis.removeEventListener = (t, f) => { listeners.delete(f); target.removeEventListener(t, f); };
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { p } = run(['error', 'error', 200], { delay: null });
    const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    await flush();
    mock.timers.tick(1500);
    await flush();
    assert.equal(sends, 2);
    assert.equal(listeners.size, 1, 'the listener of the wait that ran out is gone');
    const cleared = mock.method(globalThis, 'clearTimeout');
    target.dispatchEvent(new Event('online')); // no tick: 3 s have not passed
    assert.equal(cleared.mock.callCount(), 1);
    cleared.mock.restore();
    await flush();
    assert.equal(sends, 3);
    assert.equal((await p).jobId, 'job-1');
    assert.equal(listeners.size, 0);
  } finally {
    mock.timers.reset();
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
  }
});

test('waits cut short do not use up the 45 s: the tries go on until that much was waited', async () => {
  let n = 0;
  const { p, delays } = run(times(20, 'error'), { delay: async (ms, clock) => { clock.t += n++ < 6 ? 100 : ms; } });
  await assert.rejects(p);
  assert.deepEqual(delays, [...WAITS, 16000, 16000, 16000]); // 0.6 s, then 48 s
});

test('a laptop asleep through a wait, or a clock set back, does not use up or stretch the tries', async () => {
  const asleep = run(times(20, 'error'), { delay: async (ms, clock) => { clock.t += ms + (ms === 3000 ? 3_600_000 : 0); } });
  await assert.rejects(asleep.p);
  assert.deepEqual(asleep.delays, WAITS);
  sends = 0;
  const setBack = run(times(20, 'error'), { delay: async (ms, clock) => { clock.t += ms === 1500 ? -3_600_000 : ms; } });
  await assert.rejects(setBack.p);
  assert.deepEqual(setBack.delays, [...WAITS, 16000]);
});

test('resolves with the permission of the try that succeeded', async () => {
  assert.deepEqual(await run([200]).p, permission(1));
  sends = 0;
  assert.deepEqual(await run(['error', 'error', 200]).p, permission(1));
  sends = 0;
  assert.deepEqual(await run([403, 'error', 200]).p, permission(2), 'the new one is then kept too');
});

test('a permission is used again up to 10 minutes after it was given, then replaced', async () => {
  for (const [age, job] of [[600_000, 'job-1'], [600_001, 'job-2']]) {
    sends = 0;
    const { p, seen } = run(['error', 200], { delay: async (ms, clock) => { clock.t += age; } });
    assert.equal((await p).jobId, job, String(age));
    assert.equal(seen.refreshes, job === 'job-2' ? 1 : 0);
  }
  // Its age counts from when IT was given, not from the first one.
  sends = 0;
  const { p, seen } = run(['error', 'error', 'error', 200], { delay: async (ms, clock) => { clock.t += 400_000; } });
  assert.equal((await p).jobId, 'job-2');
  assert.equal(seen.refreshes, 1);
});

test('waits cut short for ever still end: 12 tries at most', async () => {
  const { p } = run(times(40, 'error'), { delay: async () => {} });
  await assert.rejects(p, (e) => e.message === UPLOAD_CONNECTION_LOST_MSG);
  assert.equal(sends, 12);
});

test('each try sends the Content-Type of its own permission', async () => {
  script = [403, 200];
  const refresh = async () => ({ ...permission(2), contentType: 'audio/wav' });
  await putToR2(permission(1), refresh, file, { onProgress() {}, onRetrying() {}, now: () => 0, delay: async () => {} });
  assert.deepEqual(requests.map((r) => r.headers['Content-Type']), ['audio/mpeg', 'audio/wav']);
});

test('a refused permission (403) is replaced once and the upload finishes', async () => {
  const { p } = run([403, 200]);
  assert.deepEqual(await p, permission(2));
});

const refusal = (status, message, retriable) => Object.assign(new Error(message), { status, retriable });

test('a refresh that fails for now is one more failed try: nothing is sent, and the next refresh is used', async () => {
  const { p, delays, seen } = run([403, 200], { refreshes: [refusal(0, 'offline', true), refusal(429, 'busy', true)] });
  assert.equal((await p).jobId, 'job-4');
  assert.equal(sends, 2);
  assert.equal(seen.retrying, 3);
  assert.deepEqual(delays, [1500, 3000, 5000]);
});

test('a refused refresh is final and is passed on as it is', async () => {
  const no = refusal(402, 'You have used your songs.', false);
  const { p, delays, seen } = run([403, 200], { refreshes: [no] });
  await assert.rejects(p, (e) => e === no);
  assert.equal(sends, 1);
  assert.equal(seen.refreshes, 1);
  assert.deepEqual(delays, [1500]);
  // Signed out: ToolForm throws SignInRequired, which carries neither status nor retriable.
  sends = 0;
  const signedOut = new Error('');
  await assert.rejects(run([403, 200], { refreshes: [signedOut] }).p, (e) => e === signedOut);
});

test('the last try refused by our own API shows that sentence; a refresh that got no answer shows the connection line', async () => {
  const busy = refusal(503, 'The site is full. Try again in a minute.', true);
  await assert.rejects(run([403], { refreshes: times(6, busy) }).p, (e) => e === busy);
  sends = 0;
  await assert.rejects(run(['error'], { refreshes: times(6, refusal(0, 'raw', true)), delay: async (ms, clock) => { clock.t += 11 * 60_000; } }).p, (e) => e.message === UPLOAD_CONNECTION_LOST_MSG);
});

// The two recoveries as time-true stories: storage that is out of reach for a while, and storage
// that refuses a URL older than the 900 s a presign lives (test/r2-presign.test.mjs).
function world({ downFrom = Infinity, downTo = Infinity, firstPutTakes = 0 }) {
  const clock = { t: 0 };
  const minted = new Map();
  const mint = () => { const n = minted.size + 1; minted.set(permission(n).uploadUrl, clock.t); return permission(n); };
  const down = () => clock.t >= downFrom && clock.t < downTo;
  const puts = [];
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; }
    open(_m, url) { this.url = url; }
    setRequestHeader() {}
    send() {
      const age = clock.t - minted.get(this.url);
      const first = puts.length === 0;
      puts.push({ at: clock.t, age });
      queueMicrotask(() => {
        if (first) { clock.t += firstPutTakes; return this.onerror(); }
        if (down()) return this.onerror();
        this.status = age > 900_000 ? 403 : 200;
        this.onload();
      });
    }
  };
  const refresh = async () => {
    if (down()) throw refusal(0, 'offline', true);
    return mint();
  };
  const p = putToR2(mint(), refresh, file, { onProgress() {}, onRetrying() {}, now: () => clock.t, delay: async (ms) => { clock.t += ms; } });
  return { p, puts, clock, minted };
}

test('a 30 second disconnect recovers and the upload finishes', async () => {
  const w = world({ downFrom: 0, downTo: 30_000 });
  await w.p;
  assert.ok(w.clock.t >= 30_000 && w.clock.t <= 46_000, String(w.clock.t));
  assert.equal(w.minted.size, 1, 'no second permission');
});

test('a retry that starts 16 minutes after the first try finishes, on a permission minted then', async () => {
  const w = world({ firstPutTakes: 16 * 60_000 });
  assert.equal((await w.p).jobId, 'job-2');
  assert.equal(w.puts.length, 2);
  assert.ok(w.puts[1].at >= 16 * 60_000);
  assert.equal(w.puts[1].age, 0);
});

test('the network line is true whether the connection dropped or only storage is out of reach', () => {
  assert.equal(UPLOAD_CONNECTION_LOST_MSG, 'The file could not be sent. Check your connection, then try again. If this keeps happening, try another network or browser.');
});

test('the final lines are plain words: no storage server, status or extension', () => {
  for (const m of [UPLOAD_CONNECTION_LOST_MSG, UPLOAD_STORAGE_REJECTED_MSG]) {
    assert.doesNotMatch(m, /r2|cloudflare|storage|http|cors|xhr|extension|blocker|\d|<|\u2014/i);
    assert.match(m, /^[A-Z].*\.$/);
  }
});

test('a young permission is used again on a real clock, one that does not start at zero', async () => {
  script = ['error', 200];
  let t = Date.UTC(2026, 0, 1);
  let refreshes = 0;
  const refresh = async () => { refreshes++; return permission(2); };
  const used = await putToR2(permission(1), refresh, file, { onProgress() {}, onRetrying() {}, now: () => t, delay: async (ms) => { t += ms; } });
  assert.equal(used.jobId, 'job-1');
  assert.equal(refreshes, 0);
});
