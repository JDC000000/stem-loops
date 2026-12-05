// Pins apps/web/src/lib/read-rate-limit.ts (per-IP job-read limiter, JOB_READ_RATE_LIMIT).
// Deterministic: explicit `now`, no wall clock, no sleeps.

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.env.RRL_SRC_OVERRIDE || join(WEB, 'src/lib/read-rate-limit.ts');
const js = ts.transpileModule(readFileSync(SRC, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const URL_ = 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

let lib;
let savedLimit;
let n = 0;
beforeEach(async () => {
  savedLimit = process.env.JOB_READ_RATE_LIMIT;
  delete process.env.JOB_READ_RATE_LIMIT;
  lib = await import(URL_ + '#' + n++); // fresh module state per test
});
afterEach(() => {
  if (savedLimit === undefined) delete process.env.JOB_READ_RATE_LIMIT;
  else process.env.JOB_READ_RATE_LIMIT = savedLimit;
});

const MAX_KEYS = 10_000;

test('constants: window is 60 s, default limit 180', () => {
  assert.equal(lib.JOB_READ_WINDOW_MS, 60_000);
  assert.equal(lib.DEFAULT_JOB_READ_RATE_LIMIT, 180);
});

test('window is [start, start+60000): same window at +59_999, resets at +60_000', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('k', 1000), true);
  assert.equal(lib.admitJobRead('k', 1000 + 59_999), false);
  assert.equal(lib.admitJobRead('k', 1000 + 60_000), true);
  // the new window starts at the reset time
  assert.equal(lib.admitJobRead('k', 1000 + 60_000 + 59_999), false);
  assert.equal(lib.admitJobRead('k', 1000 + 120_000), true);
});

test('exactly `limit` reads are admitted, then refused (>= not >)', () => {
  process.env.JOB_READ_RATE_LIMIT = '3';
  for (let i = 0; i < 3; i++) assert.equal(lib.admitJobRead('k', 0), true, `read ${i}`);
  assert.equal(lib.admitJobRead('k', 0), false);
  assert.equal(lib.admitJobRead('k', 5), false);
});

test('limit 1 admits exactly one read per window', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('k', 0), true);
  assert.equal(lib.admitJobRead('k', 0), false);
});

test('a refusal does not increment the count', () => {
  process.env.JOB_READ_RATE_LIMIT = '2';
  assert.equal(lib.admitJobRead('k', 0), true);
  assert.equal(lib.admitJobRead('k', 0), true);
  for (let i = 0; i < 5; i++) assert.equal(lib.admitJobRead('k', 0), false);
  process.env.JOB_READ_RATE_LIMIT = '3';
  assert.equal(lib.admitJobRead('k', 0), true, 'count is still 2, so one more fits');
  assert.equal(lib.admitJobRead('k', 0), false);
});

test('each admitted read counts exactly one', () => {
  process.env.JOB_READ_RATE_LIMIT = '5';
  for (let i = 0; i < 4; i++) lib.admitJobRead('k', 0);
  process.env.JOB_READ_RATE_LIMIT = '4';
  assert.equal(lib.admitJobRead('k', 0), false, 'count is 4');
  process.env.JOB_READ_RATE_LIMIT = '5';
  assert.equal(lib.admitJobRead('k', 0), true);
  assert.equal(lib.admitJobRead('k', 0), false);
});

test('keys are independent; a refused key does not affect another', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('a', 0), true);
  assert.equal(lib.admitJobRead('a', 0), false);
  assert.equal(lib.admitJobRead('b', 0), true);
  assert.equal(lib.admitJobRead('b', 0), false);
  assert.equal(lib.admitJobRead('a', 0), false);
  // a's reset does not reset b
  assert.equal(lib.admitJobRead('a', 60_000), true);
  assert.equal(lib.admitJobRead('b', 59_999), false);
});

test('the limit is re-read on every call', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('k', 0), true);
  assert.equal(lib.admitJobRead('k', 0), false);
  process.env.JOB_READ_RATE_LIMIT = '2';
  assert.equal(lib.admitJobRead('k', 0), true);
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('k', 0), false);
});

test('default limit is 180 when unset (180 admitted, 181st refused)', () => {
  for (let i = 0; i < 180; i++) assert.equal(lib.admitJobRead('k', 0), true, `read ${i}`);
  assert.equal(lib.admitJobRead('k', 0), false);
});

test('jobReadRateLimit: invalid values fall back to 180', () => {
  for (const v of [undefined, '', '   ', '0', '-5', 'abc', '1.5', '1e3', '0x10', '9007199254740993', '+5', '5 6', '7x', 'x7', '00']) {
    if (v === undefined) delete process.env.JOB_READ_RATE_LIMIT;
    else process.env.JOB_READ_RATE_LIMIT = v;
    // '00' is all digits but 0 -> not > 0
    assert.equal(lib.jobReadRateLimit(), 180, `value ${JSON.stringify(v)}`);
  }
});

test('jobReadRateLimit: valid values, trimmed', () => {
  const cases = [[' 7 ', 7], ['\t12\n', 12], ['1', 1], ['180', 180], ['5', 5], ['007', 7], ['9007199254740991', 9007199254740991]];
  for (const [v, want] of cases) {
    process.env.JOB_READ_RATE_LIMIT = v;
    assert.equal(lib.jobReadRateLimit(), want, JSON.stringify(v));
  }
});

test('jobReadRetryAfterSec: unknown key is 1', () => {
  assert.equal(lib.jobReadRetryAfterSec('nope', 0), 1);
  assert.equal(lib.jobReadRetryAfterSec('nope', 123_456), 1);
});

test('jobReadRetryAfterSec: ceil seconds mid-window, exact values', () => {
  lib.admitJobRead('k', 0);
  assert.equal(lib.jobReadRetryAfterSec('k', 0), 60);
  assert.equal(lib.jobReadRetryAfterSec('k', 1), 60);
  assert.equal(lib.jobReadRetryAfterSec('k', 999), 60);
  assert.equal(lib.jobReadRetryAfterSec('k', 1000), 59);
  assert.equal(lib.jobReadRetryAfterSec('k', 1001), 59);
  assert.equal(lib.jobReadRetryAfterSec('k', 30_000), 30);
  assert.equal(lib.jobReadRetryAfterSec('k', 59_000), 1);
  assert.equal(lib.jobReadRetryAfterSec('k', 59_001), 1);
  assert.equal(lib.jobReadRetryAfterSec('k', 59_999), 1);
});

test('jobReadRetryAfterSec: never below 1 at or after the window end', () => {
  lib.admitJobRead('k', 0);
  assert.equal(lib.jobReadRetryAfterSec('k', 60_000), 1);
  assert.equal(lib.jobReadRetryAfterSec('k', 61_000), 1);
  assert.equal(lib.jobReadRetryAfterSec('k', 200_000), 1);
});

test('jobReadRetryAfterSec: relative to the window start', () => {
  lib.admitJobRead('k', 10_000);
  assert.equal(lib.jobReadRetryAfterSec('k', 10_000), 60);
  assert.equal(lib.jobReadRetryAfterSec('k', 40_000), 30);
});

test('_resetJobReadWindows clears all state', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('a', 0);
  lib.admitJobRead('b', 0);
  assert.equal(lib.admitJobRead('a', 1), false);
  assert.equal(lib.jobReadRetryAfterSec('a', 1), 60);
  lib._resetJobReadWindows();
  assert.equal(lib.jobReadRetryAfterSec('a', 1), 1);
  assert.equal(lib.admitJobRead('a', 1), true);
  assert.equal(lib.admitJobRead('b', 1), true);
});

// ── eviction / memory ───────────────────────────────────────────────────────────────────
test('at capacity, a new key evicts the OLDEST entry (and only one)', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('victim', 0);
  for (let i = 0; i < MAX_KEYS - 1; i++) lib.admitJobRead('k' + i, 0); // size == MAX_KEYS
  assert.equal(lib.admitJobRead('new', 1), true);
  assert.equal(lib.admitJobRead('k0', 1), false, 'second-oldest survives (one eviction only)');
  assert.equal(lib.admitJobRead('k' + (MAX_KEYS - 2), 1), false, 'recent key still refused');
  assert.equal(lib.admitJobRead('new', 1), false);
  assert.equal(lib.admitJobRead('victim', 1), true, 'evicted oldest is admitted again');
});

test('below capacity nothing is evicted (MAX_KEYS - 1 entries + 1 new)', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('victim', 0);
  for (let i = 0; i < MAX_KEYS - 2; i++) lib.admitJobRead('k' + i, 0); // size == MAX_KEYS - 1
  assert.equal(lib.admitJobRead('new', 1), true); // size becomes MAX_KEYS, no eviction
  assert.equal(lib.admitJobRead('victim', 1), false, 'victim must still be tracked');
});

test('prune drops expired windows first, and keeps live ones', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('live', 1); // oldest in insertion order, but still live at t=60_000
  for (let i = 0; i < MAX_KEYS - 1; i++) lib.admitJobRead('e' + i, 0); // expire exactly at 60_000
  assert.equal(lib.admitJobRead('new', 60_000), true);
  assert.equal(lib.admitJobRead('live', 60_000), false, 'live window survives the prune');
  assert.equal(lib.jobReadRetryAfterSec('live', 60_000), 1);
  // expired entries were dropped: unknown-key retry-after
  assert.equal(lib.jobReadRetryAfterSec('e5', 60_000), 1);
  // and the freed space means further new keys evict nothing else
  for (let i = 0; i < 50; i++) lib.admitJobRead('x' + i, 60_000);
  assert.equal(lib.admitJobRead('live', 60_000), false);
  assert.equal(lib.admitJobRead('new', 60_000), false);
});

test('prune: an entry one ms short of expiry is NOT dropped as expired', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('young', 1); // expires at 60_001
  for (let i = 0; i < MAX_KEYS - 1; i++) lib.admitJobRead('e' + i, 0);
  assert.equal(lib.admitJobRead('new', 60_000), true);
  assert.equal(lib.admitJobRead('young', 60_000), false);
});

test('a reset key is re-inserted as newest, so it is not the next evicted', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('A', 0);
  lib.admitJobRead('B', 30_000);
  for (let i = 0; i < MAX_KEYS - 2; i++) lib.admitJobRead('f' + i, 30_000); // size == MAX_KEYS
  assert.equal(lib.admitJobRead('A', 60_000), true); // A expired -> reset, moves to newest
  assert.equal(lib.admitJobRead('N', 60_001), true); // full: evicts oldest, which is now B
  assert.equal(lib.admitJobRead('A', 60_001), false, 'A (reset) must survive');
  assert.equal(lib.admitJobRead('B', 60_001), true, 'B was the evicted oldest');
});

test('a reset at capacity does not evict other live keys', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('A', 0);
  for (let i = 0; i < MAX_KEYS - 1; i++) lib.admitJobRead('f' + i, 30_000);
  assert.equal(lib.admitJobRead('A', 60_000), true);
  assert.equal(lib.admitJobRead('f0', 60_000), false);
  assert.equal(lib.admitJobRead('f1', 60_000), false);
});

test('default clock: with no `now` argument the window is anchored to Date.now()', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  const clock = mock.method(Date, 'now', () => 5_000_000);
  try {
    assert.equal(lib.admitJobRead('d'), true);
    assert.equal(lib.admitJobRead('d'), false);
    assert.equal(lib.jobReadRetryAfterSec('d'), 60);
    clock.mock.mockImplementation(() => 5_000_000 + 59_999);
    assert.equal(lib.admitJobRead('d'), false, 'still the same window at +59_999');
    assert.equal(lib.jobReadRetryAfterSec('d'), 1);
    clock.mock.mockImplementation(() => 5_000_000 + 60_000);
    assert.equal(lib.admitJobRead('d'), true, 'new window at +60_000');
  } finally {
    clock.mock.restore();
  }
});

test('a window also resets when the next read arrives long after the window end', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  assert.equal(lib.admitJobRead('k', 0), true);
  assert.equal(lib.admitJobRead('k', 60_001), true);
  assert.equal(lib.admitJobRead('k', 60_001 + 500_000), true);
});

test('prune drops windows that expired long ago, not only at the exact boundary', () => {
  process.env.JOB_READ_RATE_LIMIT = '1';
  lib.admitJobRead('live', 30_000);
  for (let i = 0; i < MAX_KEYS - 1; i++) lib.admitJobRead('e' + i, 0);
  assert.equal(lib.admitJobRead('new', 70_000), true);
  assert.equal(lib.admitJobRead('live', 70_000), false, 'live window must survive');
});
