// Practice events (migration 046) against a REAL Postgres: the migration re-applied raw is a
// no-op (idempotent), the table's CHECKs, RLS and grants (anon / authenticated can neither
// SELECT nor INSERT; no client policy exists), the server role can write, the route end to
// end (user_id from the session, ON DELETE SET NULL), and the route with the table missing.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a
// pass). Never point it at a shared database: it INSERTs into auth.users and renames the table
// for one test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = readFileSync(join(WEB, '..', 'worker', 'migrations', '046_v3_practice_events.sql'), 'utf8');
const require = createRequire(join(WEB, 'package.json'));

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

let pool, route, SV, RL;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 4 });
  globalThis.__pePool = pool;
  const graph = buildModuleGraph({
    name: 'practice-events-pg',
    entries: ['app/api/events/route.ts'],
    overrides: {
      'lib/db.ts': 'export const db = { query: (t, p) => globalThis.__pePool.query(t, p) };',
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__peUser ?? null;',
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = (e) => { (globalThis.__peSentry ??= []).push(e); }; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; } }
        export class NextRequest {}`,
    },
  });
  route = await import(graph.url('app/api/events/route.ts'));
  SV = await import(graph.url('lib/practice-events-server.ts'));
  RL = await import(graph.url('lib/events-rate-limit.ts'));
}

const EMAIL_PREFIX = 'test-web-practice-events-';
const IPS = ['192.0.2.201', '192.0.2.202'];
async function cleanup() {
  await pool.query(`DELETE FROM public.practice_events WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`);
  await pool.query('DELETE FROM public.practice_events WHERE anon_hash = ANY($1::text[])', [IPS.map((ip) => SV.practiceAnonHash(ip))]);
  await pool.query(`DELETE FROM public.practice_events WHERE anon_hash = 'pg-test'`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
}
after(async () => {
  if (pool) {
    await pool.query('ALTER TABLE IF EXISTS public.practice_events_hidden_by_test RENAME TO practice_events').catch(() => {});
    await cleanup();
    await pool.query(`DELETE FROM public.practice_events WHERE user_id IS NULL AND anon_hash IS NULL AND prop = 'pgtest'`).catch(() => {});
    await pool.end();
  }
});

const HOST = 'stem-loops.com';
const req = (body, ip) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': ip }),
  text: async () => JSON.stringify(body),
});
async function user() {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`]);
  return { user_id: id, email: 'x' };
}
/** Run `fn(client)` as `role` inside a transaction that is always rolled back. */
async function asRole(role, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

test('DB: migration 046 re-applied twice is a no-op (idempotent): same policies, indexes, constraints', { skip }, async () => {
  const shape = async () => ({
    policies: (await pool.query(`SELECT policyname, roles::text[] AS roles, cmd FROM pg_policies WHERE tablename = 'practice_events' ORDER BY 1`)).rows,
    indexes: (await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'practice_events' ORDER BY 1`)).rows.map((r) => r.indexname),
    checks: (await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.practice_events'::regclass ORDER BY 1`)).rows.map((r) => r.conname),
  });
  const before = await shape();
  await pool.query(MIGRATION);
  await pool.query(MIGRATION);
  assert.deepEqual(await shape(), before);
  assert.deepEqual(before.indexes, ['practice_events_created_at_idx', 'practice_events_name_created_at_idx', 'practice_events_pkey', 'practice_events_user_id_idx']);
  const idx = (await pool.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'practice_events'`)).rows;
  assert.match(idx.find((r) => r.indexname === 'practice_events_name_created_at_idx').indexdef, /\(name, created_at\)$/);
  assert.match(idx.find((r) => r.indexname === 'practice_events_created_at_idx').indexdef, /\(created_at\)$/);
  assert.ok(!/\bDROP\b/i.test(MIGRATION.replace(/^--.*$/gm, '')), 'no DROP statement of any kind');
});

test('DB: columns, CHECKs (7 names, prop <= 16), user_id FK ON DELETE SET NULL', { skip }, async () => {
  const cols = (await pool.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'practice_events' ORDER BY ordinal_position`)).rows;
  assert.deepEqual(cols.map((c) => [c.column_name, c.data_type, c.is_nullable]), [
    ['id', 'bigint', 'NO'], ['created_at', 'timestamp with time zone', 'NO'], ['user_id', 'uuid', 'YES'],
    ['anon_hash', 'text', 'YES'], ['name', 'text', 'NO'], ['prop', 'text', 'YES'],
  ]);
  assert.match(cols[0].column_default, /nextval/);
  assert.equal(cols[1].column_default, 'now()');
  const fk = (await pool.query(`SELECT confdeltype, confrelid::regclass::text AS ref FROM pg_constraint WHERE conrelid = 'public.practice_events'::regclass AND contype = 'f'`)).rows;
  assert.deepEqual(fk, [{ confdeltype: 'n', ref: 'users' }]);
  await assert.rejects(pool.query(`INSERT INTO public.practice_events (anon_hash, name) VALUES ('pg-test', 'signup')`), { code: '23514' });
  await assert.rejects(pool.query(`INSERT INTO public.practice_events (anon_hash, name, prop) VALUES ('pg-test', 'part_mute', $1)`, ['x'.repeat(17)]), { code: '23514' });
  await pool.query(`INSERT INTO public.practice_events (anon_hash, name, prop) VALUES ('pg-test', 'part_mute', $1)`, ['x'.repeat(16)]);
});

test('DB: RLS on; no client policy; anon and authenticated can neither SELECT nor INSERT (directly, as those roles)', { skip }, async () => {
  const rls = await pool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.practice_events'::regclass`);
  assert.equal(rls.rows[0].relrowsecurity, true);
  const pols = (await pool.query(`SELECT policyname, roles::text[] AS roles FROM pg_policies WHERE tablename = 'practice_events'`)).rows;
  for (const p of pols) {
    assert.ok(['stemloops_app_all', 'cowork_ro_read'].includes(p.policyname), p.policyname);
    for (const r of p.roles) assert.ok(!['anon', 'authenticated', 'public'].includes(r), `${p.policyname} admits ${r}`);
  }
  for (const role of ['anon', 'authenticated']) {
    const exists = (await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount > 0;
    assert.ok(exists, `${role} exists (migration 012 stubs it)`);
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const g = await pool.query('SELECT has_table_privilege($1, $2, $3) AS g', [role, 'public.practice_events', priv]);
      assert.equal(g.rows[0].g, false, `${role} ${priv}`);
    }
    // Even granted on purpose, RLS with no policy for the role would still return nothing.
    await assert.rejects(asRole(role, (c) => c.query('SELECT * FROM public.practice_events')), { code: '42501' }, `${role} SELECT`);
    await assert.rejects(
      asRole(role, (c) => c.query(`INSERT INTO public.practice_events (name, anon_hash) VALUES ('loop_set', 'pg-test')`)),
      { code: '42501' },
      `${role} INSERT`,
    );
  }
});

test('DB: the server role (stemloops_app) can INSERT (sequence included) and read back', { skip }, async () => {
  const n = await asRole('stemloops_app', async (c) => {
    await c.query(`INSERT INTO public.practice_events (name, prop) VALUES ('loop_set', NULL)`);
    return (await c.query('SELECT count(*)::int AS n FROM public.practice_events')).rows[0].n;
  });
  assert.ok(n >= 1);
});

test('route: signed in stores the SESSION user; signed out stores the week hash; deleting the account keeps the rows anonymous', { skip }, async () => {
  RL._resetEventsWindows();
  const u = await user();
  globalThis.__peUser = u;
  let r = await route.POST(req({ events: [{ name: 'play_start', prop: 'yes' }, { name: 'play_minutes', prop: 'yes' }] }, IPS[0]));
  assert.equal(r.status, 204);
  globalThis.__peUser = null;
  r = await route.POST(req({ events: [{ name: 'speed_change', prop: '75' }] }, IPS[1]));
  assert.equal(r.status, 204);

  const mine = (await pool.query('SELECT name, prop, anon_hash FROM public.practice_events WHERE user_id = $1 ORDER BY id', [u.user_id])).rows;
  assert.deepEqual(mine, [{ name: 'play_start', prop: 'yes', anon_hash: null }, { name: 'play_minutes', prop: 'yes', anon_hash: null }]);
  const anon = (await pool.query('SELECT name, prop, user_id FROM public.practice_events WHERE anon_hash = $1', [SV.practiceAnonHash(IPS[1])])).rows;
  assert.deepEqual(anon, [{ name: 'speed_change', prop: '75', user_id: null }]);

  const ids = (await pool.query('SELECT id FROM public.practice_events WHERE user_id = $1', [u.user_id])).rows.map((x) => x.id);
  await pool.query('DELETE FROM auth.users WHERE id = $1', [u.user_id]);
  const kept = (await pool.query('SELECT user_id FROM public.practice_events WHERE id = ANY($1::bigint[])', [ids])).rows;
  assert.deepEqual(kept, [{ user_id: null }, { user_id: null }], 'ON DELETE SET NULL: counts kept, anonymous');
  await pool.query('DELETE FROM public.practice_events WHERE id = ANY($1::bigint[])', [ids]);
});

test('route: with the table not there yet (Jon has not applied 046), 204, nothing to Sentry', { skip }, async () => {
  RL._resetEventsWindows();
  globalThis.__peSentry = [];
  globalThis.__peUser = null;
  await pool.query('ALTER TABLE public.practice_events RENAME TO practice_events_hidden_by_test');
  try {
    const r = await route.POST(req({ events: [{ name: 'loop_set', prop: null }] }, IPS[0]));
    assert.equal(r.status, 204);
    assert.equal(r.body, null);
    assert.deepEqual(globalThis.__peSentry, []);
    assert.equal(await SV.insertPracticeEvents(null, 'pg-test', [{ name: 'loop_set', prop: null }]), 'no-table');
  } finally {
    await pool.query('ALTER TABLE public.practice_events_hidden_by_test RENAME TO practice_events');
  }
});
