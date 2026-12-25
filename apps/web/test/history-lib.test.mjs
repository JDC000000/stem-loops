// Direct tests for lib/history.ts (anonymous song history in localStorage).
// Loaded through a data-URL transpile with '@/lib/retention' pointed at the real module.
// Fake localStorage / window / fetch on globalThis and a controllable Date.now; every global
// is restored after each test. No sleeps, no wall-clock bounds.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (rel) => readFileSync(join(WEB, rel), 'utf8');

const retentionUrl = dataUrl(toJs(read('src/lib/retention.ts')));
const { RETENTION_MS } = await import(retentionUrl);
const hist = await import(
  dataUrl(
    toJs(read('src/lib/history.ts')).replace(/from ['"]@\/lib\/retention['"]/, `from '${retentionUrl}'`),
  ),
);
const { getHistoryEntries, getStoredHistoryEntries, getHistory, addToHistory, clearHistory, removeFromHistory } = hist;

const KEY = 'stem-loops-history';
const NOW = 1_800_000_000_000;

const saved = {
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
  localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
  fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
  now: Date.now,
};
function restoreProp(name) {
  if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
  else delete globalThis[name];
}
afterEach(() => {
  restoreProp('window');
  restoreProp('localStorage');
  restoreProp('fetch');
  Date.now = saved.now;
});

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const calls = { set: [], remove: [] };
  return {
    data,
    calls,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => {
      calls.set.push([k, v]);
      data.set(k, String(v));
    },
    removeItem: (k) => {
      calls.remove.push(k);
      data.delete(k);
    },
  };
}
/** Install a browser-like env. Returns { ls, fetches }. */
function browser({ stored, raw, now = NOW, fetchImpl } = {}) {
  const init = {};
  if (stored !== undefined) init[KEY] = JSON.stringify(stored);
  if (raw !== undefined) init[KEY] = raw;
  const ls = fakeStorage(init);
  const fetches = [];
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: ls },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'fetch', {
    value: (url, init2) => {
      fetches.push([url, init2]);
      return fetchImpl ? fetchImpl(url, init2) : Promise.resolve({ ok: true });
    },
    configurable: true,
    writable: true,
  });
  Date.now = () => now;
  return { ls, fetches };
}
function ssr() {
  delete globalThis.window;
  const fetches = [];
  Object.defineProperty(globalThis, 'fetch', {
    value: (...a) => {
      fetches.push(a);
      return Promise.resolve({});
    },
    configurable: true,
    writable: true,
  });
  // A localStorage that would be visible if the code ignored the window guard.
  const ls = fakeStorage({ [KEY]: JSON.stringify([{ id: 'x', at: NOW }]) });
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true, writable: true });
  Date.now = () => NOW;
  return { ls, fetches };
}
const stored = (ls) => JSON.parse(ls.data.get(KEY));

// ---- getHistoryEntries ------------------------------------------------------------------

test('getHistoryEntries: age boundary is exclusive (N-1 ms kept, exactly N dropped)', () => {
  browser({
    stored: [
      { id: 'young', at: NOW - (RETENTION_MS - 1) },
      { id: 'exact', at: NOW - RETENTION_MS },
      { id: 'old', at: NOW - RETENTION_MS - 1 },
      { id: 'fresh', at: NOW },
    ],
  });
  assert.deepEqual(
    getHistoryEntries(NOW).map((e) => e.id),
    ['young', 'fresh'],
  );
});

test('getHistoryEntries: a future-dated entry is kept', () => {
  browser({ stored: [{ id: 'future', at: NOW + 5000 }] });
  assert.deepEqual(getHistoryEntries(NOW), [{ id: 'future', at: NOW + 5000 }]);
});

test('getHistoryEntries: far-future entries (clock skew, at >= now + retention) are kept, never treated as expired', () => {
  const far = [
    { id: 'f-1', at: NOW + RETENTION_MS - 1 },
    { id: 'f-exact', at: NOW + RETENTION_MS },
    { id: 'f-far', at: NOW + 10 * RETENTION_MS },
  ];
  browser({ stored: far });
  assert.deepEqual(getHistoryEntries(NOW), far);
  assert.deepEqual(getHistory(), far.map((e) => e.id));
});

test('getHistoryEntries: injected now is used; default now is Date.now()', () => {
  browser({ stored: [{ id: 'a', at: NOW }] });
  assert.equal(getHistoryEntries(NOW + RETENTION_MS - 1).length, 1);
  assert.equal(getHistoryEntries(NOW + RETENTION_MS).length, 0);
  // default: Date.now (stubbed) decides
  Date.now = () => NOW + RETENTION_MS - 1;
  assert.equal(getHistoryEntries().length, 1);
  Date.now = () => NOW + RETENTION_MS;
  assert.equal(getHistoryEntries().length, 0);
});

test('getHistoryEntries: keeps stored order, returns {id, at} objects', () => {
  browser({
    stored: [
      { id: 'b', at: NOW - 10 },
      { id: 'a', at: NOW - 5 },
    ],
  });
  assert.deepEqual(getHistoryEntries(NOW), [
    { id: 'b', at: NOW - 10 },
    { id: 'a', at: NOW - 5 },
  ]);
});

test('getHistoryEntries: SSR (no window) -> []', () => {
  ssr();
  assert.deepEqual(getHistoryEntries(NOW), []);
});

// ---- readRaw via the public functions ---------------------------------------------------

const BAD_RAWS = {
  'corrupt JSON': '{not json',
  'empty string': '',
  'JSON object': '{"id":"a","at":1}',
  'JSON number': '5',
  'JSON string': '"abc"',
  'JSON null': 'null',
  'JSON true': 'true',
};
for (const [label, raw] of Object.entries(BAD_RAWS)) {
  test(`readRaw: ${label} -> [] without throwing (all readers)`, () => {
    browser({ raw });
    assert.deepEqual(getHistoryEntries(NOW), []);
    assert.deepEqual(getStoredHistoryEntries(), []);
    assert.deepEqual(getHistory(), []);
  });
}

test('readRaw: absent key -> []', () => {
  browser();
  assert.deepEqual(getHistoryEntries(NOW), []);
  assert.deepEqual(getStoredHistoryEntries(), []);
});

test('readRaw: malformed items are dropped, good items survive (both readers)', () => {
  const good = { id: 'good', at: NOW - 1 };
  browser({
    stored: [
      null,
      0,
      7,
      'legacy-bare-id',
      '',
      true,
      [],
      {},
      { id: 'noat' },
      { at: NOW },
      { id: 'strat', at: String(NOW) },
      { id: 42, at: NOW },
      { id: null, at: NOW },
      { id: 'nullat', at: null },
      good,
    ],
  });
  assert.deepEqual(getHistoryEntries(NOW), [good]);
  assert.deepEqual(getStoredHistoryEntries(), [good]);
});

test('readRaw: extra fields on entries are kept as stored', () => {
  browser({ stored: [{ id: 'a', at: NOW, extra: 1 }] });
  assert.deepEqual(getHistoryEntries(NOW), [{ id: 'a', at: NOW, extra: 1 }]);
});

test('readRaw: localStorage.getItem throwing -> [] (all readers)', () => {
  const { ls } = browser();
  ls.getItem = () => {
    throw new Error('SecurityError');
  };
  assert.deepEqual(getHistoryEntries(NOW), []);
  assert.deepEqual(getStoredHistoryEntries(), []);
  assert.deepEqual(getHistory(), []);
});

test('readRaw: reads the key stem-loops-history only', () => {
  const { ls } = browser({ stored: [{ id: 'a', at: NOW }] });
  ls.data.set('other', JSON.stringify([{ id: 'zzz', at: NOW }]));
  const asked = [];
  const orig = ls.getItem;
  ls.getItem = (k) => (asked.push(k), orig(k));
  getHistoryEntries(NOW);
  assert.deepEqual(asked, [KEY]);
});

// ---- getStoredHistoryEntries ------------------------------------------------------------

test('getStoredHistoryEntries: includes expired, sorted newest first', () => {
  const e = (id, at) => ({ id, at });
  browser({
    stored: [e('mid', NOW - 100), e('expired', NOW - RETENTION_MS - 5), e('new', NOW), e('exact', NOW - RETENTION_MS)],
  });
  assert.deepEqual(
    getStoredHistoryEntries().map((x) => x.id),
    ['new', 'mid', 'exact', 'expired'],
  );
});

test('getStoredHistoryEntries: already-descending and ascending input both come out descending', () => {
  browser({ stored: [{ id: 'a', at: 1 }, { id: 'b', at: 2 }, { id: 'c', at: 3 }] });
  assert.deepEqual(getStoredHistoryEntries().map((x) => x.id), ['c', 'b', 'a']);
  browser({ stored: [{ id: 'c', at: 3 }, { id: 'b', at: 2 }, { id: 'a', at: 1 }] });
  assert.deepEqual(getStoredHistoryEntries().map((x) => x.id), ['c', 'b', 'a']);
});

test('getStoredHistoryEntries: does not rewrite storage', () => {
  const { ls } = browser({ stored: [{ id: 'a', at: 1 }, { id: 'b', at: 2 }] });
  getStoredHistoryEntries();
  assert.equal(ls.calls.set.length, 0);
  assert.deepEqual(stored(ls).map((x) => x.id), ['a', 'b']);
});

test('getStoredHistoryEntries: SSR -> []', () => {
  ssr();
  assert.deepEqual(getStoredHistoryEntries(), []);
});

// ---- getHistory -------------------------------------------------------------------------

test('getHistory: ids only, live only, order preserved', () => {
  browser({
    stored: [
      { id: 'c', at: NOW - 30 },
      { id: 'gone', at: NOW - RETENTION_MS },
      { id: 'a', at: NOW - 10 },
      { id: 'b', at: NOW - 20 },
    ],
  });
  assert.deepEqual(getHistory(), ['c', 'a', 'b']);
});

test('getHistory: SSR -> []', () => {
  ssr();
  assert.deepEqual(getHistory(), []);
});

// ---- addToHistory -----------------------------------------------------------------------

test('addToHistory: first entry is written under stem-loops-history with at=Date.now()', () => {
  const { ls } = browser();
  addToHistory('job-1');
  assert.equal(ls.calls.set.length, 1);
  assert.equal(ls.calls.set[0][0], 'stem-loops-history');
  assert.deepEqual(JSON.parse(ls.calls.set[0][1]), [{ id: 'job-1', at: NOW }]);
});

test('addToHistory: new id goes to the front, others keep order', () => {
  const { ls } = browser({
    stored: [
      { id: 'b', at: NOW - 20 },
      { id: 'a', at: NOW - 30 },
    ],
  });
  addToHistory('c');
  assert.deepEqual(stored(ls), [
    { id: 'c', at: NOW },
    { id: 'b', at: NOW - 20 },
    { id: 'a', at: NOW - 30 },
  ]);
});

test('addToHistory: existing id is deduped and moved to the front with a fresh at', () => {
  const { ls } = browser({
    stored: [
      { id: 'a', at: NOW - 30 },
      { id: 'b', at: NOW - 20 },
      { id: 'c', at: NOW - 10 },
    ],
  });
  addToHistory('b');
  assert.deepEqual(stored(ls), [
    { id: 'b', at: NOW },
    { id: 'a', at: NOW - 30 },
    { id: 'c', at: NOW - 10 },
  ]);
});

test('addToHistory: only the matching id is removed (different ids survive)', () => {
  const { ls } = browser({ stored: [{ id: 'a', at: NOW - 1 }, { id: 'ab', at: NOW - 2 }] });
  addToHistory('a');
  assert.deepEqual(stored(ls).map((e) => e.id), ['a', 'ab']);
});

test('addToHistory: cap is 20 — exactly 20 kept, 21st push drops the oldest', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ id: `j${i}`, at: NOW - 1000 - i }));
  // exactly 20 after adding to 19
  const { ls } = browser({ stored: twenty.slice(0, 19) });
  addToHistory('new1');
  assert.equal(stored(ls).length, 20);
  assert.equal(stored(ls)[0].id, 'new1');
  assert.equal(stored(ls)[19].id, 'j18');
  // now 21st
  addToHistory('new2');
  const after = stored(ls);
  assert.equal(after.length, 20);
  assert.equal(after[0].id, 'new2');
  assert.equal(after[1].id, 'new1');
  assert.equal(after[19].id, 'j17', 'oldest (j18) dropped');
  assert.ok(!after.some((e) => e.id === 'j18'));
});

test('addToHistory: re-adding an id at the cap does not drop anyone', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ id: `j${i}`, at: NOW - 1000 - i }));
  const { ls } = browser({ stored: twenty });
  addToHistory('j5');
  const after = stored(ls);
  assert.equal(after.length, 20);
  assert.equal(after[0].id, 'j5');
  assert.deepEqual(
    after.map((e) => e.id).sort(),
    twenty.map((e) => e.id).sort(),
  );
});

test('addToHistory: drops expired entries on write-back (boundary exact N dropped, N-1 kept)', () => {
  const { ls } = browser({
    stored: [
      { id: 'edge-kept', at: NOW - (RETENTION_MS - 1) },
      { id: 'edge-dropped', at: NOW - RETENTION_MS },
      { id: 'old', at: NOW - RETENTION_MS - 99 },
    ],
  });
  addToHistory('n');
  assert.deepEqual(stored(ls).map((e) => e.id), ['n', 'edge-kept']);
});

test('addToHistory: malformed stored data is replaced by a clean list', () => {
  const { ls } = browser({ raw: '{corrupt' });
  addToHistory('n');
  assert.deepEqual(stored(ls), [{ id: 'n', at: NOW }]);
});

test('addToHistory: mirrors the trimmed ids, in order, to /api/history/set-cookie', async () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ id: `j${i}`, at: NOW - 1000 - i }));
  const { fetches, ls } = browser({ stored: [...twenty, { id: 'stale', at: NOW - RETENTION_MS }] });
  addToHistory('new');
  assert.equal(fetches.length, 1);
  const [url, init] = fetches[0];
  assert.equal(url, '/api/history/set-cookie');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ['jobIds']);
  assert.deepEqual(body.jobIds, ['new', ...twenty.slice(0, 19).map((e) => e.id)]);
  assert.equal(body.jobIds.length, 20);
  assert.deepEqual(body.jobIds, stored(ls).map((e) => e.id));
});

test('addToHistory: a rejected fetch is swallowed (no unhandled rejection)', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { ls, fetches } = browser({ fetchImpl: () => Promise.reject(new Error('offline')) });
    assert.doesNotThrow(() => addToHistory('a'));
    assert.equal(fetches.length, 1);
    assert.deepEqual(stored(ls), [{ id: 'a', at: NOW }]);
    // let the microtask queue and the unhandledRejection check (process tick) run
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('addToHistory: SSR is a no-op (no write, no fetch, no throw)', () => {
  const { ls, fetches } = ssr();
  assert.doesNotThrow(() => addToHistory('a'));
  assert.equal(ls.calls.set.length, 0);
  assert.equal(fetches.length, 0);
});

// ---- clearHistory -----------------------------------------------------------------------

test('clearHistory: removes only stem-loops-history, other keys untouched', () => {
  const { ls } = browser({ stored: [{ id: 'a', at: NOW }] });
  ls.data.set('keep-me', 'v');
  ls.data.set('stem-loops-history-2', 'w');
  clearHistory();
  assert.deepEqual(ls.calls.remove, ['stem-loops-history']);
  assert.equal(ls.data.has(KEY), false);
  assert.equal(ls.data.get('keep-me'), 'v');
  assert.equal(ls.data.get('stem-loops-history-2'), 'w');
  assert.deepEqual(getHistory(), []);
});

test('clearHistory: SSR is a no-op', () => {
  const { ls } = ssr();
  assert.doesNotThrow(() => clearHistory());
  assert.equal(ls.calls.remove.length, 0);
  assert.equal(ls.data.has(KEY), true);
});

// ---- removeFromHistory (Delete song) ----------------------------------------------------

test('removeFromHistory: drops that song only, and tells the cookie mirror; an unknown id writes nothing', () => {
  const { ls, fetches } = browser({ stored: [{ id: 'a', at: NOW }, { id: 'b', at: NOW }] });
  removeFromHistory('zzz');
  assert.equal(ls.calls.set.length, 0);
  assert.equal(fetches.length, 0);
  removeFromHistory('a');
  assert.deepEqual(JSON.parse(ls.data.get(KEY)), [{ id: 'b', at: NOW }]);
  assert.equal(fetches.length, 1);
});

test('removeFromHistory: SSR is a no-op', () => {
  const { ls } = ssr();
  assert.doesNotThrow(() => removeFromHistory('a'));
  assert.equal(ls.calls.set.length, 0);
});
