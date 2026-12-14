// #778: the job page's read of GET /api/jobs/:id/retry must ask again after a failed read.
// Part 1 runs the REAL src/lib/job-retry-info.ts (transpiled; injected fetch/wait, no sleeps).
// Part 2 runs the REAL JobView.tsx with effects captured and checks that its retry effect
// calls the loader, applies the answer, and aborts on cleanup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-retry-info-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};
const infoMod = put('job-retry-info.mjs', toJs(read('src/lib/job-retry-info.ts')));
const L = await import(pathToFileURL(join(dir, 'job-retry-info.mjs')).href);

const res = (status, body, { json } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  json: json ?? (async () => body),
});
const badJson = () => res(200, null, { json: async () => { throw new SyntaxError('x'); } });
const ELIGIBLE = { action: 'eligible', retries_left: 2 };

/** fetch stub that answers from a list (an Error entry is thrown) and records calls. */
function script(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  };
  return { fetchImpl, calls };
}
const waiter = () => {
  const waits = [];
  return { waits, wait: async (ms) => void waits.push(ms) };
};

test('constants: 4 tries, waits 1 s, 2 s, 4 s', () => {
  assert.equal(L.RETRY_INFO_MAX_TRIES, 4);
  assert.deepEqual([...L.RETRY_INFO_WAITS_MS], [1000, 2000, 4000]);
});

test('readRetryInfo: 2xx JSON object with a string action is info', async () => {
  assert.deepEqual(await L.readRetryInfo(res(200, ELIGIBLE)), { kind: 'info', info: ELIGIBLE });
  assert.deepEqual(await L.readRetryInfo(res(204, ELIGIBLE)), { kind: 'info', info: ELIGIBLE });
});

test('readRetryInfo: 404 is gone, whatever the body', async () => {
  assert.deepEqual(await L.readRetryInfo(res(404, ELIGIBLE)), { kind: 'gone' });
});

for (const [name, r] of [
  ['500', res(500, ELIGIBLE)],
  ['503', res(503, null)],
  ['429', res(429, ELIGIBLE)],
  ['401', res(401, ELIGIBLE)],
  ['3xx', res(304, ELIGIBLE)],
  ['non-JSON body', badJson()],
  ['no action', res(200, { retries_left: 1 })],
  ['numeric action', res(200, { action: 5 })],
  ['null action', res(200, { action: null })],
  ['array body', res(200, [{ action: 'eligible' }])],
  ['null body', res(200, null)],
  ['string body', res(200, 'eligible')],
]) {
  test(`readRetryInfo: ${name} is error`, async () => {
    assert.deepEqual(await L.readRetryInfo(r), { kind: 'error' });
  });
}

test('loadRetryInfo: info on the first try, one request, no wait', async () => {
  const s = script(res(200, ELIGIBLE));
  const w = waiter();
  assert.deepEqual(await L.loadRetryInfo('abc', { fetchImpl: s.fetchImpl, wait: w.wait }), ELIGIBLE);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(w.waits, []);
});

test('loadRetryInfo: URL and cache: no-store', async () => {
  const s = script(res(200, ELIGIBLE));
  await L.loadRetryInfo('job-42', { fetchImpl: s.fetchImpl, wait: waiter().wait });
  assert.equal(s.calls[0].url, '/api/jobs/job-42/retry');
  assert.equal(s.calls[0].init.cache, 'no-store');
});

test('loadRetryInfo: the signal goes to fetch too, so an unmount cancels the request', async () => {
  const s = script(res(200, ELIGIBLE));
  const ctl = new AbortController();
  await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl: s.fetchImpl, wait: waiter().wait });
  assert.equal(s.calls[0].init.signal, ctl.signal);
});

test('loadRetryInfo: error then info asks again after the first wait', async () => {
  const s = script(res(503, null), res(200, ELIGIBLE));
  const w = waiter();
  assert.deepEqual(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl, wait: w.wait }), ELIGIBLE);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(w.waits, [1000]);
});

test('loadRetryInfo: waits grow 1 s, 2 s, 4 s in order, and the last try can succeed', async () => {
  const s = script(res(500, null), new Error('net'), badJson(), res(200, ELIGIBLE));
  const w = waiter();
  assert.deepEqual(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl, wait: w.wait }), ELIGIBLE);
  assert.equal(s.calls.length, 4);
  assert.deepEqual(w.waits, [1000, 2000, 4000]);
});

for (const [name, a] of [
  ['5xx', res(502, null)],
  ['429', res(429, null)],
  ['thrown fetch', new Error('offline')],
  ['non-JSON', badJson()],
  ['no string action', res(200, { action: 1 })],
  ['array', res(200, [])],
  ['null', res(200, null)],
]) {
  test(`loadRetryInfo: ${name} every time exhausts to null with 4 requests and 3 waits`, async () => {
    const s = script(a);
    const w = waiter();
    assert.equal(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl, wait: w.wait }), null);
    assert.equal(s.calls.length, 4);
    assert.deepEqual(w.waits, [1000, 2000, 4000]);
  });
}

test('loadRetryInfo: 404 is final: one request, no wait, null', async () => {
  const s = script(res(404, null), res(200, ELIGIBLE));
  const w = waiter();
  assert.equal(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl, wait: w.wait }), null);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(w.waits, []);
});

test('loadRetryInfo: 404 after an error stops there', async () => {
  const s = script(res(500, null), res(404, null), res(200, ELIGIBLE));
  const w = waiter();
  assert.equal(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl, wait: w.wait }), null);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(w.waits, [1000]);
});

test('loadRetryInfo: aborted before the first request makes none', async () => {
  const s = script(res(200, ELIGIBLE));
  const ctl = new AbortController();
  ctl.abort();
  assert.equal(await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl: s.fetchImpl, wait: waiter().wait }), null);
  assert.equal(s.calls.length, 0);
});

test('loadRetryInfo: aborted during the wait makes no further request', async () => {
  const s = script(res(500, null), res(200, ELIGIBLE));
  const ctl = new AbortController();
  const waits = [];
  const wait = async (ms) => {
    waits.push(ms);
    ctl.abort();
  };
  assert.equal(await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl: s.fetchImpl, wait }), null);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(waits, [1000]);
});

test('loadRetryInfo: aborted while a request is in flight drops its answer, even a good one, and does not wait', async () => {
  const ctl = new AbortController();
  const calls = [];
  const fetchImpl = async (u) => {
    calls.push(u);
    ctl.abort();
    return res(200, ELIGIBLE);
  };
  const w = waiter();
  assert.equal(await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl, wait: w.wait }), null);
  assert.equal(calls.length, 1);
  assert.deepEqual(w.waits, []);
});

test('loadRetryInfo: aborted while a request fails does not wait or retry', async () => {
  const ctl = new AbortController();
  let n = 0;
  const fetchImpl = async () => {
    n++;
    ctl.abort();
    throw new Error('aborted');
  };
  const w = waiter();
  assert.equal(await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl, wait: w.wait }), null);
  assert.equal(n, 1);
  assert.deepEqual(w.waits, []);
});

test('loadRetryInfo: the signal is passed on to the wait', async () => {
  const s = script(res(500, null), res(200, ELIGIBLE));
  const ctl = new AbortController();
  let seen;
  await L.loadRetryInfo('a', { signal: ctl.signal, fetchImpl: s.fetchImpl, wait: async (_ms, sg) => void (seen = sg) });
  assert.equal(seen, ctl.signal);
});

// ── default seams: nothing injected ─────────────────────────────────────────
test('default fetch: uses global fetch with the URL and no-store', async () => {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u, i) => (calls.push([u, i]), res(200, ELIGIBLE));
  try {
    assert.deepEqual(await L.loadRetryInfo('zz'), ELIGIBLE);
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/jobs/zz/retry');
  assert.equal(calls[0][1].cache, 'no-store');
});

test('default fetch is looked up at call time (a later stub is honoured)', async () => {
  const orig = globalThis.fetch;
  let hit = 0;
  globalThis.fetch = async () => (hit++, res(404, null));
  try {
    assert.equal(await L.loadRetryInfo('zz'), null);
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(hit, 1);
});

test('default wait: real timers, the first wait is 1000 ms and the loader then asks again', async () => {
  const origT = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...a) => {
    delays.push(ms);
    return origT(fn, 0, ...a); // run at once: no real sleep
  };
  try {
    const s = script(res(500, null), res(200, ELIGIBLE));
    assert.deepEqual(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl }), ELIGIBLE);
    assert.equal(s.calls.length, 2);
  } finally {
    globalThis.setTimeout = origT;
  }
  assert.deepEqual(delays, [1000]);
});

test('default wait: exhausting with the default wait uses 1000, 2000, 4000', async () => {
  const origT = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...a) => (delays.push(ms), origT(fn, 0, ...a));
  try {
    const s = script(res(500, null));
    assert.equal(await L.loadRetryInfo('a', { fetchImpl: s.fetchImpl }), null);
  } finally {
    globalThis.setTimeout = origT;
  }
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

test('defaultWait: abort ends it early and clears the timer; already-aborted never sets one', { timeout: 3000 }, async () => {
  const origT = globalThis.setTimeout;
  const origC = globalThis.clearTimeout;
  let set = 0;
  const cleared = [];
  globalThis.setTimeout = (fn, ms) => ((set++), 'T');
  globalThis.clearTimeout = (t) => void cleared.push(t);
  try {
    const ctl = new AbortController();
    const p = L.defaultWait(5000, ctl.signal);
    ctl.abort();
    await p;
    assert.deepEqual(cleared, ['T']);
    const done = new AbortController();
    done.abort();
    const before = set;
    await L.defaultWait(5000, done.signal);
    assert.equal(set, before);
  } finally {
    globalThis.setTimeout = origT;
    globalThis.clearTimeout = origC;
  }
});

test('defaultWait: resolves after the timer fires and removes its abort listener', async () => {
  const origT = globalThis.setTimeout;
  let fire;
  globalThis.setTimeout = (fn) => ((fire = fn), 'T');
  try {
    const ctl = new AbortController();
    let removed = 0;
    const sig = {
      aborted: false,
      addEventListener() {},
      removeEventListener: () => void removed++,
    };
    const p = L.defaultWait(10, sig);
    fire();
    await p;
    assert.equal(removed, 1);
    void ctl;
  } finally {
    globalThis.setTimeout = origT;
  }
});

// ── #912: per-try limit ──────────────────────────────────────────────────────
const SUM_WAITS = L.RETRY_INFO_WAITS_MS.reduce((a, b) => a + b, 0);
test('#912 retryInfoTryTimeoutMs: (cap - waits) / (tries + 1), floored; 15 s cap gives 1600 ms', () => {
  assert.equal(L.retryInfoTryTimeoutMs(15_000), 1600);
  assert.equal(L.retryInfoTryTimeoutMs(15_004), 1600, 'floored');
  assert.equal(L.retryInfoTryTimeoutMs(15_005), 1601);
  assert.equal(L.retryInfoTryTimeoutMs(SUM_WAITS + 5 * 7), 7);
});
test('#912 retryInfoWorstCaseMs: every try runs out plus every wait', () => {
  assert.equal(L.retryInfoWorstCaseMs(1600), 4 * 1600 + 7000);
  assert.equal(L.retryInfoWorstCaseMs(0), SUM_WAITS);
});
test('#912: the worst case with the derived limit fits under the cap with a try to spare', () => {
  for (const cap of [8_000, 15_000, 30_000]) {
    const t = L.retryInfoTryTimeoutMs(cap);
    assert.ok(t > 0);
    assert.ok(L.retryInfoWorstCaseMs(t) + t <= cap, `cap ${cap}: worst ${L.retryInfoWorstCaseMs(t)} + ${t}`);
  }
});

/** fetch stub whose requests hang until their signal aborts (then reject like fetch). */
function hanging({ ignoreAbort = false } = {}) {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url, init, at: Date.now() });
    return new Promise((_, reject) => {
      if (!ignoreAbort) init.signal.addEventListener('abort', () => reject(new Error('AbortError')));
    });
  };
  return { fetchImpl, calls };
}

test('#912 loadRetryInfo: each hung try is aborted at its limit, and the loader ends with null', async () => {
  const { fetchImpl, calls } = hanging();
  const { waits, wait } = waiter();
  const t0 = Date.now();
  assert.equal(await L.loadRetryInfo('j1', { fetchImpl, wait, tryTimeoutMs: 30 }), null);
  assert.equal(calls.length, 4);
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.equal(new Set(calls.map((c) => c.init.signal)).size, 4, 'each try has its own signal');
  assert.ok(calls.every((c) => c.init.signal.aborted), 'every try was aborted');
  assert.ok(Date.now() - t0 >= 4 * 30 - 4, 'each try waited for its limit');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].url, '/api/jobs/j1/retry');
});

test('#912 loadRetryInfo: a request that ignores its abort still ends the try at the limit', async () => {
  const { fetchImpl, calls } = hanging({ ignoreAbort: true });
  const { wait } = waiter();
  assert.equal(await L.loadRetryInfo('j1', { fetchImpl, wait, tryTimeoutMs: 20 }), null);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.init.signal.aborted));
});

test('#912 loadRetryInfo: a hung try then a good answer gives the answer', async () => {
  let n = 0;
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push(init);
    n += 1;
    return n === 1 ? new Promise(() => {}) : Promise.resolve(res(200, ELIGIBLE));
  };
  const { waits, wait } = waiter();
  assert.deepEqual(await L.loadRetryInfo('j1', { fetchImpl, wait, tryTimeoutMs: 20 }), ELIGIBLE);
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [1000]);
  assert.equal(calls[0].signal.aborted, true);
});

test('#912 loadRetryInfo: a fast answer clears its limit timer and drops its abort listener', async () => {
  const outer = new AbortController();
  const { fetchImpl, calls } = script(res(200, ELIGIBLE));
  assert.deepEqual(await L.loadRetryInfo('j1', { fetchImpl, signal: outer.signal, tryTimeoutMs: 20 }), ELIGIBLE);
  const own = calls[0].init.signal;
  assert.notEqual(own, outer.signal, 'the try has its own signal');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(own.aborted, false, 'the limit timer fired after the answer (not cleared)');
  outer.abort();
  assert.equal(own.aborted, false, 'the outer abort still reaches a finished try (listener not removed)');
});

test('#912 loadRetryInfo: an outer abort aborts the request in flight and nothing more is asked', async () => {
  const outer = new AbortController();
  const { fetchImpl, calls } = hanging();
  const { waits, wait } = waiter();
  const p = L.loadRetryInfo('j1', { fetchImpl, wait, signal: outer.signal, tryTimeoutMs: 5_000 });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  outer.abort();
  assert.equal(calls[0].init.signal.aborted, true, 'the unmount reached the request');
  assert.equal(await p, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test('#912 loadRetryInfo: without tryTimeoutMs the caller\'s signal goes to fetch as is (no limit)', async () => {
  const outer = new AbortController();
  const { fetchImpl, calls } = script(res(200, ELIGIBLE));
  await L.loadRetryInfo('j1', { fetchImpl, signal: outer.signal });
  assert.equal(calls[0].init.signal, outer.signal);
});

test('#912 defaults: setTimeout is the limit timer, set to tryTimeoutMs and cleared after the answer', async () => {
  const origS = globalThis.setTimeout, origC = globalThis.clearTimeout;
  const made = [], cleared = [];
  globalThis.setTimeout = (fn, ms) => { made.push(ms); return 7000 + made.length; };
  globalThis.clearTimeout = (id) => { cleared.push(id); };
  try {
    const { fetchImpl } = script(res(200, ELIGIBLE));
    assert.deepEqual(await L.loadRetryInfo('j1', { fetchImpl, tryTimeoutMs: 1234 }), ELIGIBLE);
  } finally { globalThis.setTimeout = origS; globalThis.clearTimeout = origC; }
  assert.deepEqual(made, [1234]);
  assert.deepEqual(cleared, [7001]);
});

// ── wiring: the REAL JobView.tsx ─────────────────────────────────────────────
const reactShim = put(
  'react-shim.mjs',
  `export const log = { seeds: [], effects: [], sets: [] }; let cursor = 0; let refs = []; let refCursor = 0;
   // keepRefs: the next render is the SAME component instance re-rendering (its refs persist).
   export function __reset(seeds, keepRefs = false) { log.seeds = seeds; log.effects = []; log.sets = []; cursor = 0; refCursor = 0; if (!keepRefs) refs = []; }
   export function useState(initial) {
     const i = cursor++;
     const v = i < log.seeds.length && log.seeds[i] !== undefined ? log.seeds[i] : (typeof initial === 'function' ? initial() : initial);
     return [v, (x) => log.sets.push([i, x])];
   }
   export function useRef(initial) { const i = refCursor++; if (!refs[i]) refs[i] = { current: initial }; return refs[i]; }
   export function useEffect(fn, deps) { log.effects.push({ fn, deps }); }
   export function useMemo(fn) { return fn(); }
   export function useCallback(fn) { return fn; }`,
);
const stubLoader = put(
  'loader-stub.mjs',
  `export const calls = [];
   export function loadRetryInfo(id, opts) { return new Promise((resolve) => calls.push({ id, opts, resolve })); }
   export { retryInfoTryTimeoutMs } from './job-retry-info.mjs';`,
);
const el = (name) =>
  put(`${name}.mjs`, `import { createElement } from 'react';
   export function ${name}() { return createElement('div'); }
   export default ${name};`);
const stubs = {
  '@/components/play/Player': el('Player'),
  '@/components/JobProgress': el('JobProgress'),
  '@/components/ProcessingHeading': el('ProcessingHeading'),
  'next/link': put('next-link.mjs', `export default function Link() { return null; }`),
  '@/lib/retention': put('retention.mjs', `export const formatExpiresIn = () => ''; export const isDemoRow = () => false;`),
  '@/lib/job-poll': put('job-poll.mjs', toJs(read('src/lib/job-poll.ts'))),
  '@/lib/error-copy': put('error-copy.mjs', toJs(read('src/lib/error-copy.ts'))),
  '@/lib/input-trim': put('input-trim.mjs', toJs(read('src/lib/input-trim.ts'))),
  '@/lib/job-label': put('job-label.mjs', toJs(read('src/lib/job-label.ts'))),
  '@/lib/demo-catalog': put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts'))),
  '@/lib/job-retry-info': stubLoader,
  react: reactShim,
};
let jsx = toJs(read('src/app/jobs/[id]/JobView.tsx'));
for (const [k, v] of Object.entries(stubs)) {
  jsx = jsx.replace(new RegExp(`from ['"]${k.replace(/[/@.]/g, '\\$&')}['"]`, 'g'), `from '${v}'`);
}
writeFileSync(join(dir, 'JobView.mjs'), jsx);
const unresolved = [...jsx.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((s) => !s.startsWith('.') && s !== 'react/jsx-runtime');
const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const shim = await import(pathToFileURL(join(dir, 'react-shim.mjs')).href);
const stub = await import(pathToFileURL(join(dir, 'loader-stub.mjs')).href);
const JobViewMod = await import(pathToFileURL(join(dir, 'JobView.mjs')).href);
const JobView = JobViewMod.default;

const LINK_FAILED = {
  id: 'j1', status: 'failed', input_kind: 'youtube', youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  original_filename: null, title: 'A song', error_code: 'FETCH_PROXY_FAILED', error_message_user: 'x',
  expires_at: null, loops: [], events: [],
};
/** Render once, then run every captured effect with fetch inert; returns cleanups. */
function mount(job, props = {}) {
  stub.calls.length = 0;
  shim.__reset([job]);
  renderToStaticMarkup(React.createElement(JobView, { id: 'j1', ...props }));
  const orig = globalThis.fetch;
  const origT = globalThis.setTimeout;
  globalThis.fetch = () => new Promise(() => {});
  globalThis.setTimeout = () => 0;
  const cleanups = [];
  try {
    for (const e of shim.log.effects) {
      const c = e.fn();
      if (typeof c === 'function') cleanups.push(c);
    }
  } finally {
    globalThis.fetch = orig;
    globalThis.setTimeout = origT;
  }
  return { cleanups, sets: shim.log.sets };
}
const retrySets = () => shim.log.sets.filter(([i]) => i === 4);
const tick = () => new Promise((r) => setImmediate(r));

test('wiring: harness resolves every import', () => assert.deepEqual(unresolved, []));

test('wiring: a signed-in failed link job calls the loader once with its id and a live signal', async () => {
  mount(LINK_FAILED);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].id, 'j1');
  assert.equal(stub.calls[0].opts.signal.aborted, false);
});

test('wiring: the loader answer is applied as retryInfo', async () => {
  mount(LINK_FAILED);
  stub.calls[0].resolve(ELIGIBLE);
  await tick();
  assert.deepEqual(retrySets(), [[4, ELIGIBLE]]);
});

// #778: a null answer used to set nothing, which left the processing phase's stale `none` on
// screen. It now ends the wait with null, so the box shows "Start a new song" (and only that).
test('wiring: a null answer (tries ran out / 404) ends the wait with null', async () => {
  mount(LINK_FAILED);
  stub.calls[0].resolve(null);
  await tick();
  assert.deepEqual(retrySets(), [[4, null]]);
});

test('wiring: cleanup aborts the loader and a late answer is not applied', async () => {
  const { cleanups } = mount(LINK_FAILED);
  const sig = stub.calls[0].opts.signal;
  cleanups.forEach((c) => c());
  assert.equal(sig.aborted, true);
  stub.calls[0].resolve(ELIGIBLE);
  await tick();
  assert.deepEqual(retrySets(), []);
});

// Review round 1 (27B, fable B1): without the cleanup's clearTimeout(cap), the processing
// phase's cap outlives the flip and ends the FAILED phase's wait early (the #778 flash).
test('wiring: cleanup cancels the pending cap, so an old phase\'s cap cannot end the next phase\'s wait', () => {
  const origS = globalThis.setTimeout, origC = globalThis.clearTimeout;
  const made = [], cleared = [];
  stub.calls.length = 0;
  shim.__reset([{ ...LINK_FAILED, status: 'separating', error_code: null }]);
  renderToStaticMarkup(React.createElement(JobView, { id: 'j1' }));
  globalThis.setTimeout = (fn, ms) => { made.push({ id: 1000 + made.length, ms }); return 1000 + made.length - 1; };
  globalThis.clearTimeout = (id) => { cleared.push(id); };
  const origF = globalThis.fetch; globalThis.fetch = () => new Promise(() => {});
  try {
    const cleanups = shim.log.effects.map((e) => e.fn()).filter((c) => typeof c === 'function');
    const cap = made.find((t) => t.ms === 15_000);
    assert.ok(cap, 'the cap timer was set');
    cleanups.forEach((c) => c());
    assert.ok(cleared.includes(cap.id), 'cleanup did not cancel the cap');
  } finally { globalThis.setTimeout = origS; globalThis.clearTimeout = origC; globalThis.fetch = origF; }
});

// #778: the processing phase's read can answer AFTER the job flipped to failed but BEFORE the
// old effect's cleanup aborts it (React runs passive cleanups after paint). That stale answer
// (`none` while processing) must not land on the failed box.
test('wiring: an answer for the processing phase that lands after the flip to failed is dropped', async () => {
  mount({ ...LINK_FAILED, status: 'separating', error_code: null });
  const first = stub.calls[0];
  assert.equal(first.opts.signal.aborted, false);
  // Same component re-renders with the job failed; the old effect has NOT been cleaned up yet.
  shim.__reset([LINK_FAILED], true);
  renderToStaticMarkup(React.createElement(JobView, { id: 'j1' }));
  first.resolve({ action: 'none' });
  await tick();
  assert.deepEqual(retrySets(), [], 'the stale processing-phase answer was applied to the failed box');
});

test('wiring: no loader call for an upload job or a signed-out viewer', () => {
  mount({ ...LINK_FAILED, youtube_url: null, input_kind: 'upload' });
  assert.equal(stub.calls.length, 0);
  mount(LINK_FAILED, { signedIn: false });
  assert.equal(stub.calls.length, 0);
});

test('wiring: the effect re-runs on [id, isLinkJob, isFailed, retryCheck] (deps unchanged)', () => {
  mount(LINK_FAILED);
  const deps = shim.log.effects.map((e) => e.deps).find((d) => Array.isArray(d) && d.length === 4 && d[0] === 'j1');
  assert.deepEqual(deps, ['j1', true, true, 0]);
});

test('wiring: JobView no longer has the bare one-shot fetch of /retry', () => {
  const src = read('src/app/jobs/[id]/JobView.tsx');
  assert.doesNotMatch(src, /\/retry`, \{ cache: 'no-store' \}\)/);
  assert.doesNotMatch(src, /\.catch\(\(\) => \{\}\)/);
  assert.match(src, /loadRetryInfo\(id,/);
});

// Review R1 (opus): every stub wait above resolves at once, so `void wait(...)` in place of
// `await wait(...)` passed. Here the test holds the wait open: no second request until it ends.
test('loadRetryInfo: the next request is not sent until the wait has finished', async () => {
  const { fetchImpl, calls } = script(res(500, {}), res(200, ELIGIBLE));
  const waits = [];
  let release;
  const wait = (ms) => new Promise((resolve) => { waits.push(ms); release = resolve; });
  const p = L.loadRetryInfo('j1', { fetchImpl, wait });
  for (let i = 0; i < 20; i++) await Promise.resolve(); // let the first answer and the wait call land
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(waits, [1000]);
  assert.equal(calls.length, 1, 'still waiting: only the first request so far');
  release();
  assert.deepEqual(await p, ELIGIBLE);
  assert.equal(calls.length, 2);
});

// ── #912 wiring ──────────────────────────────────────────────────────────────
test('#912 wiring: RETRY_INFO_TRY_TIMEOUT_MS is derived from the cap, and the loader gets it', () => {
  assert.equal(JobViewMod.RETRY_INFO_PENDING_CAP_MS, 15_000);
  assert.equal(JobViewMod.RETRY_INFO_TRY_TIMEOUT_MS, L.retryInfoTryTimeoutMs(JobViewMod.RETRY_INFO_PENDING_CAP_MS));
  assert.ok(L.retryInfoWorstCaseMs(JobViewMod.RETRY_INFO_TRY_TIMEOUT_MS) < JobViewMod.RETRY_INFO_PENDING_CAP_MS);
  mount(LINK_FAILED);
  assert.equal(stub.calls[0].opts.tryTimeoutMs, JobViewMod.RETRY_INFO_TRY_TIMEOUT_MS);
});

/** Like mount, but keeps the timers the effect sets so a test can fire the cap. */
function mountTimers(job) {
  stub.calls.length = 0;
  shim.__reset([job]);
  renderToStaticMarkup(React.createElement(JobView, { id: 'j1' }));
  const origS = globalThis.setTimeout, origC = globalThis.clearTimeout, origF = globalThis.fetch;
  const timers = [], cleared = [];
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, id: 500 + timers.length }); return 500 + timers.length - 1; };
  globalThis.clearTimeout = (id) => { cleared.push(id); };
  globalThis.fetch = () => new Promise(() => {});
  try {
    for (const e of shim.log.effects) e.fn();
  } finally { globalThis.setTimeout = origS; globalThis.clearTimeout = origC; globalThis.fetch = origF; }
  const cap = timers.find((t) => t.ms === JobViewMod.RETRY_INFO_PENDING_CAP_MS);
  return { cap, cleared };
}
const COOLDOWN = { action: 'cooldown', retry_after_s: 5 };

test('#912 wiring: the cap ends only a pending wait (pending -> null; a cooldown stays)', () => {
  const { cap } = mountTimers(LINK_FAILED);
  assert.ok(cap, 'the cap timer was set');
  cap.fn();
  const sets = retrySets();
  assert.equal(sets.length, 1);
  const upd = sets[0][1];
  assert.equal(typeof upd, 'function');
  assert.equal(upd(JobViewMod.RETRY_PENDING), null);
  assert.deepEqual(upd(COOLDOWN), COOLDOWN);
});

test('#912 wiring: an answer after the cap keeps "Start a new song" (null stays null)', async () => {
  const { cap } = mountTimers(LINK_FAILED);
  cap.fn();
  stub.calls[0].resolve(ELIGIBLE);
  await tick();
  const sets = retrySets();
  assert.equal(sets.length, 2, 'the cap, then the late answer');
  const late = sets[1][1];
  assert.equal(typeof late, 'function', 'a late answer is applied against the current state');
  assert.equal(late(null), null, 'a late eligible answer swapped out "Start a new song"');
  assert.deepEqual(late(COOLDOWN), ELIGIBLE, 'a cooldown re-check still takes its late answer');
});

test('#912 wiring: a late null answer after the cap also keeps null; a cooldown then ends', async () => {
  const { cap } = mountTimers(LINK_FAILED);
  cap.fn();
  stub.calls[0].resolve(null);
  await tick();
  const late = retrySets()[1][1];
  assert.equal(late(null), null);
  assert.equal(late(COOLDOWN), null);
});

test('#912 wiring: an answer before the cap is set as is and clears the cap', async () => {
  const { cap } = mountTimers(LINK_FAILED);
  const origC = globalThis.clearTimeout;
  const cleared = [];
  globalThis.clearTimeout = (id) => { cleared.push(id); };
  try {
    stub.calls[0].resolve(ELIGIBLE);
    await tick();
  } finally { globalThis.clearTimeout = origC; }
  assert.deepEqual(retrySets(), [[4, ELIGIBLE]]);
  assert.ok(cleared.includes(cap.id), 'the answer cleared the cap');
});
