// Direct tests for lib/trial.ts (grantTrial, consumeTrialInTx, consumeTrial,
// readTrial). The real trial.ts runs; only '@/lib/db' is replaced. A scripted
// client records every statement (text + params) and answers from queued
// responses, so each branch (cap boundary, conflict path, vanished row,
// zero-row reason mapping, expiry boundary) is pinned. Date.now is faked: no
// wall clock, no sleeps.
//
// TRIAL_LIB_SRC (optional) points at an alternate copy of trial.ts; used only
// for mutation testing.

import { test, beforeEach, afterEach } from 'node:test';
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

const dbStub = dataUrl(`export const db = {
  query: (...a) => globalThis.__trialDb.query(...a),
  tx: (fn) => globalThis.__trialDb.tx(fn),
};`);
const srcPath = process.env.TRIAL_LIB_SRC || join(WEB, 'src', 'lib', 'trial.ts');
const trial = await import(
  dataUrl(toJs(readFileSync(srcPath, 'utf8')).replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`))
);

const USER = '33333333-3333-3333-3333-333333333333';
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const realNow = Date.now;
const iso = (ms) => new Date(ms).toISOString();
const norm = (s) => s.replace(/\s+/g, ' ').trim();

let log; // [{sql, params}]
let queue; // responses, consumed in order
let txCalls;

const row = (songsUsed, expiresAt = iso(NOW + 1000)) => ({
  user_id: USER,
  granted_at: iso(NOW - 1000),
  songs_used: songsUsed,
  expires_at: expiresAt,
});
const res = (rows, rowCount = rows.length) => ({ rows, rowCount });

const client = {
  async query(sql, params) {
    log.push({ sql: norm(sql), params });
    if (queue.length === 0) throw new Error('unexpected extra query: ' + norm(sql).slice(0, 80));
    return queue.shift();
  },
};

beforeEach(() => {
  log = [];
  queue = [];
  txCalls = 0;
  Date.now = () => NOW;
  globalThis.__trialDb = {
    query: (sql, params) => client.query(sql, params),
    async tx(fn) {
      txCalls++;
      return fn(client);
    },
  };
});
afterEach(() => {
  Date.now = realNow;
  delete globalThis.__trialDb;
});

test('TRIAL_SONG_CAP is 3', () => {
  assert.equal(trial.TRIAL_SONG_CAP, 3);
});

// ---------------------------------------------------------------- grantTrial

test('grantTrial: fresh INSERT -> granted true, 3 left, one statement in one tx', async () => {
  const r = row(0);
  queue.push(res([r], 1));
  const out = await trial.grantTrial(USER);
  assert.deepEqual(out, { granted: true, songs_remaining: 3, expires_at: r.expires_at, expired: false });
  assert.equal(txCalls, 1);
  assert.equal(log.length, 1, 'no follow-up SELECT when the INSERT returned the row');
  assert.match(log[0].sql, /^INSERT INTO public\.trial_grants \(user_id\) VALUES \(\$1::uuid\) ON CONFLICT \(user_id\) DO NOTHING RETURNING /);
  assert.deepEqual(log[0].params, [USER]);
});

test('grantTrial: conflict path -> SELECT existing row, granted false', async () => {
  const r = row(1);
  queue.push(res([], 0), res([r], 1));
  const out = await trial.grantTrial(USER);
  assert.deepEqual(out, { granted: false, songs_remaining: 2, expires_at: r.expires_at, expired: false });
  assert.equal(log.length, 2);
  assert.match(log[1].sql, /^SELECT user_id, granted_at, songs_used, expires_at FROM public\.trial_grants WHERE user_id = \$1::uuid$/);
  assert.deepEqual(log[1].params, [USER]);
});

test('grantTrial: granted is true only when rowCount is exactly 1 (not merely a row present)', async () => {
  // A returned row with rowCount 0 (or 2) must not report granted.
  queue.push(res([row(0)], 0));
  assert.equal((await trial.grantTrial(USER)).granted, false);
  queue.push(res([row(0)], 2));
  assert.equal((await trial.grantTrial(USER)).granted, false);
  queue.push(res([row(0)], null));
  assert.equal((await trial.grantTrial(USER)).granted, false);
});

test('grantTrial: INSERT returned a row -> SELECT is skipped even if rowCount is 0', async () => {
  queue.push(res([row(0)], 0));
  await trial.grantTrial(USER);
  assert.equal(log.length, 1);
});

test('grantTrial: vanished row -> not granted, 0 left, expired, epoch expires_at', async () => {
  queue.push(res([], 0), res([], 0));
  const out = await trial.grantTrial(USER);
  assert.deepEqual(out, {
    granted: false,
    songs_remaining: 0,
    expires_at: '1970-01-01T00:00:00.000Z',
    expired: true,
  });
  assert.equal(log.length, 2);
});

test('grantTrial: vanished row is never granted even if INSERT rowCount were 1 with no row', async () => {
  queue.push(res([], 1), res([], 0));
  assert.equal((await trial.grantTrial(USER)).granted, false);
});

test('grantTrial: songs_remaining = cap - songs_used at 2, 3 and clamps at 0 above the cap', async () => {
  for (const [used, left] of [[2, 1], [3, 0], [4, 0], [99, 0]]) {
    queue.push(res([row(used)], 1));
    assert.equal((await trial.grantTrial(USER)).songs_remaining, left, `songs_used=${used}`);
  }
});

test('grantTrial: expired iff expires_at <= now (equal is expired)', async () => {
  for (const [delta, expired] of [[-1, true], [0, true], [1, false]]) {
    queue.push(res([row(0, iso(NOW + delta))], 1));
    assert.equal((await trial.grantTrial(USER)).expired, expired, `delta=${delta}`);
  }
});

test('grantTrial: a pre-existing expired row re-reads as expired with granted false', async () => {
  const r = row(3, iso(NOW - 5000));
  queue.push(res([], 0), res([r], 1));
  assert.deepEqual(await trial.grantTrial(USER), {
    granted: false,
    songs_remaining: 0,
    expires_at: r.expires_at,
    expired: true,
  });
});

// ------------------------------------------------------------ consumeTrialInTx

test('consumeTrialInTx: advisory lock is the FIRST statement, tag trial_consume + userId', async () => {
  queue.push(res([{}], 1), res([row(1)], 1));
  await trial.consumeTrialInTx(client, USER);
  assert.equal(log[0].sql, "SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2::text))");
  assert.deepEqual(log[0].params, ['trial_consume', USER]);
  assert.match(log[1].sql, /^UPDATE public\.trial_grants /);
});

test('consumeTrialInTx: UPDATE guards and params', async () => {
  queue.push(res([{}], 1), res([row(1)], 1));
  await trial.consumeTrialInTx(client, USER);
  assert.equal(
    log[1].sql,
    'UPDATE public.trial_grants SET songs_used = songs_used + 1 WHERE user_id = $1::uuid ' +
      'AND songs_used < 3 AND expires_at > now() ' +
      'RETURNING user_id, granted_at, songs_used, expires_at',
  );
  assert.deepEqual(log[1].params, [USER]);
});

test('consumeTrialInTx: success returns ok with songs_remaining and expires_at (no SELECT)', async () => {
  const r = row(1);
  queue.push(res([{}], 1), res([r], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), {
    ok: true,
    songs_remaining: 2,
    expires_at: r.expires_at,
  });
  assert.equal(log.length, 2);
});

test('consumeTrialInTx: cap boundary on the returned row (songs_used 2 -> 1 left, 3 -> 0 left, >cap clamps to 0)', async () => {
  for (const [used, left] of [[2, 1], [3, 0], [5, 0]]) {
    queue.push(res([{}], 1), res([row(used)], 1));
    const out = await trial.consumeTrialInTx(client, USER);
    assert.equal(out.ok, true);
    assert.equal(out.songs_remaining, left, `songs_used=${used}`);
  }
});

test('consumeTrialInTx: update rowCount must be exactly 1 to count as ok', async () => {
  queue.push(res([{}], 1), res([row(1)], 0), res([row(3)], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'exhausted' });
  queue.push(res([{}], 1), res([row(1)], 2), res([row(3)], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'exhausted' });
  queue.push(res([{}], 1), res([row(1)], null), res([row(3)], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'exhausted' });
});

test('consumeTrialInTx: zero-row update + no row -> no_grant', async () => {
  queue.push(res([{}], 1), res([], 0), res([], 0));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'no_grant' });
  assert.equal(log.length, 3);
  assert.match(log[2].sql, /^SELECT user_id, granted_at, songs_used, expires_at FROM public\.trial_grants WHERE user_id = \$1::uuid$/);
  assert.deepEqual(log[2].params, [USER]);
});

test('consumeTrialInTx: zero-row update + expired row -> expired; equal-to-now is expired', async () => {
  for (const delta of [-1, 0]) {
    queue.push(res([{}], 1), res([], 0), res([row(1, iso(NOW + delta))], 1));
    assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'expired' }, `delta=${delta}`);
  }
});

test('consumeTrialInTx: zero-row update + live row -> exhausted (1ms before expiry)', async () => {
  queue.push(res([{}], 1), res([], 0), res([row(3, iso(NOW + 1))], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'exhausted' });
});

test('consumeTrialInTx: expired takes precedence over exhausted (used up AND past expiry)', async () => {
  queue.push(res([{}], 1), res([], 0), res([row(3, iso(NOW - 1))], 1));
  assert.deepEqual(await trial.consumeTrialInTx(client, USER), { ok: false, reason: 'expired' });
});

// ---------------------------------------------------------------- consumeTrial

test('consumeTrial: runs inside exactly one db.tx and returns the in-tx outcome', async () => {
  const r = row(2);
  queue.push(res([{}], 1), res([r], 1));
  const out = await trial.consumeTrial(USER);
  assert.equal(txCalls, 1);
  assert.deepEqual(out, { ok: true, songs_remaining: 1, expires_at: r.expires_at });
  assert.deepEqual(log[0].params, ['trial_consume', USER]);
});

test('consumeTrial: denial reason passes through from the tx', async () => {
  queue.push(res([{}], 1), res([], 0), res([], 0));
  assert.deepEqual(await trial.consumeTrial(USER), { ok: false, reason: 'no_grant' });
  assert.equal(txCalls, 1);
});

// ------------------------------------------------------------------- readTrial

test('readTrial: no row -> { present: false }', async () => {
  queue.push(res([], 0));
  assert.deepEqual(await trial.readTrial(USER), { present: false });
  assert.equal(txCalls, 0, 'read does not open a tx');
  assert.match(log[0].sql, /^SELECT user_id, granted_at, songs_used, expires_at FROM public\.trial_grants WHERE user_id = \$1::uuid$/);
  assert.deepEqual(log[0].params, [USER]);
});

test('readTrial: row -> present, songs_remaining, expires_at, expired false', async () => {
  const r = row(1);
  queue.push(res([r], 1));
  assert.deepEqual(await trial.readTrial(USER), {
    present: true,
    songs_remaining: 2,
    expires_at: r.expires_at,
    expired: false,
  });
});

test('readTrial: cap boundary and clamp (2 -> 1, 3 -> 0, 7 -> 0)', async () => {
  for (const [used, left] of [[0, 3], [2, 1], [3, 0], [7, 0]]) {
    queue.push(res([row(used)], 1));
    assert.equal((await trial.readTrial(USER)).songs_remaining, left, `songs_used=${used}`);
  }
});

test('readTrial: expired iff expires_at <= now (equal is expired)', async () => {
  for (const [delta, expired] of [[-1, true], [0, true], [1, false]]) {
    queue.push(res([row(0, iso(NOW + delta))], 1));
    assert.equal((await trial.readTrial(USER)).expired, expired, `delta=${delta}`);
  }
});
