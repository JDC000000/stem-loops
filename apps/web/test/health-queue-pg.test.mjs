// The queue read of GET /api/health on a REAL Postgres, on temporary copies of `jobs` and `job_events` (one
// connection), so other tests' rows in the same database are never seen.
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a pass).
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else if (!['localhost', '127.0.0.1', '::1', ''].includes(new URL(DB_URL).hostname)) skip = 'DATABASE_URL is not local';
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

let client, lib;
if (!skip) {
  const { Client } = require('pg');
  client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query('CREATE TEMP TABLE jobs (LIKE public.jobs INCLUDING ALL)');
  await client.query('CREATE TEMP TABLE job_events (LIKE public.job_events INCLUDING ALL)');
  globalThis.__hq = client;
  const graph = buildModuleGraph({
    name: 'health-queue-pg',
    entries: ['lib/service-health.ts'],
    overrides: { 'lib/db.ts': 'export const db = { query: (t, p) => globalThis.__hq.query(t, p) };' },
  });
  lib = await import(graph.url('lib/service-health.ts'));
}
after(() => client?.end());
beforeEach(async () => { if (client) await client.query('TRUNCATE pg_temp.jobs, pg_temp.job_events'); });

async function song(status, minutesAgo, { created = minutesAgo, retryIn } = {}) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO pg_temp.jobs (id, status, input_kind, youtube_url, client_ip_hash, loop_length_bars, created_at, updated_at)
     VALUES ($1, $2, 'youtube', 'https://www.youtube.com/watch?v=x', 'health-test', 4,
             now() - $3::float8 * interval '1 minute', now() - $4::float8 * interval '1 minute')`,
    [id, status, created, minutesAgo],
  );
  if (retryIn !== undefined)
    await client.query(
      `INSERT INTO pg_temp.job_events (job_id, stage, phase, detail)
       VALUES ($1, 'downloading', 'failed', jsonb_build_object('auto_retry_until', now() + $2::float8 * interval '1 minute'))`,
      [id, retryIn],
    );
}
const read = async () => {
  const { rows } = await client.query(lib.QUEUE_SQL, [['downloading', 'separating', 'extracting', 'uploading'], lib.HEARTBEAT_FRESH_S]);
  return { min: rows[0].waited_s === null ? null : Math.round(rows[0].waited_s / 60), running: rows[0].running };
};

test('no songs waiting: null, whatever finished or failed long ago', { skip }, async () => {
  await song('done', 500);
  await song('failed', 500);
  assert.deepEqual(await read(), { min: null, running: false });
});

test('the oldest waiting song counts, from when it was last queued', { skip }, async () => {
  await song('queued', 3);
  await song('queued', 12);
  assert.deepEqual(await read(), { min: 12, running: false });
  await client.query('TRUNCATE pg_temp.jobs');
  await song('queued', 2, { created: 300 }); // put back in the queue 2 minutes ago
  assert.deepEqual(await read(), { min: 2, running: false });
});

test('a song held for a later retry starts to wait when the hold ends', { skip }, async () => {
  await song('queued', 14, { retryIn: 1 });
  assert.equal((await read()).min, -1);
  await song('queued', 4);
  assert.equal((await read()).min, 4);
  await song('queued', 30, { retryIn: -15 });
  assert.equal((await read()).min, 15);
});

test('in progress = a heartbeat within the last 5 minutes', { skip }, async () => {
  for (const s of ['downloading', 'separating', 'extracting', 'uploading']) {
    await client.query('TRUNCATE pg_temp.jobs');
    await song(s, 6);
    assert.equal((await read()).running, false, s);
    await song(s, 4);
    assert.equal((await read()).running, true, s);
  }
});

test('the reads use the indexes, not a scan of every song', { skip }, async () => {
  await client.query('BEGIN');
  await client.query('SET LOCAL enable_seqscan = off');
  const { rows } = await client.query(`EXPLAIN ${lib.QUEUE_SQL.replace('$1', `'{uploading}'`).replace('$2', '300')}`);
  await client.query('ROLLBACK');
  assert.doesNotMatch(rows.map((r) => r['QUERY PLAN']).join('\n'), /Seq Scan/);
});
