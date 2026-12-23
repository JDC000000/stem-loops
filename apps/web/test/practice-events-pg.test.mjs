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
const M054 = readFileSync(join(WEB, '..', 'worker', 'migrations', '054_v3_practice_events_play_reach.sql'), 'utf8');
const DOWN054 = readFileSync(join(WEB, '..', 'worker', 'migrations', 'down', '054_v3_practice_events_play_reach_down.sql'), 'utf8');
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
  // Shared with pick-up-pg.test.mjs (R2 B2): this file DROPs/ALTERs/RENAMEs practice_events, so it must not
  // run while that file holds practice_events row locks. Session lock on a dedicated connection.
  globalThis.__peLock = await pool.connect();
  await globalThis.__peLock.query("SELECT pg_advisory_lock(hashtext('test:practice_events'))");
  globalThis.__pePool = pool;
  const graph = buildModuleGraph({
    name: 'practice-events-pg',
    entries: ['app/api/events/route.ts'],
    overrides: {
      'lib/db.ts': 'export const db = { query: (t, p) => globalThis.__pePool.query(t, p) };',
      'lib/auth/supabase.ts': "export const lookupUser = async () => (globalThis.__peUser ? { status: 'signed_in', user: globalThis.__peUser } : { status: 'signed_out' });",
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

// Every privilege PostgreSQL knows on a table, and on a sequence. anon and authenticated must hold none.
const TABLE_PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const SEQ_PRIVS = ['USAGE', 'SELECT', 'UPDATE'];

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
    globalThis.__peLock?.release(true);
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

/** Everything 046 sets, read through `c` (a client, so it sees the transaction's own state). */
async function shapeOf(c) {
  const rows = async (q, p) => (await c.query(q, p)).rows;
  const priv = async (role, obj, kind, p) =>
    (await c.query(`SELECT has_${kind}_privilege($1, $2, $3) AS g`, [role, obj, p])).rows[0].g;
  const grants = {};
  for (const role of ['anon', 'authenticated', 'stemloops_app']) {
    grants[role] = {};
    for (const p of TABLE_PRIVS) grants[role][p] = await priv(role, 'public.practice_events', 'table', p);
    grants[role].seq = await priv(role, 'public.practice_events_id_seq', 'sequence', 'USAGE');
    for (const p of SEQ_PRIVS.slice(1)) grants[role]['seq' + p] = await priv(role, 'public.practice_events_id_seq', 'sequence', p);
  }
  return {
    columns: await rows(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'practice_events' ORDER BY ordinal_position`),
    constraints: await rows(`SELECT conname, contype, confdeltype, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.practice_events'::regclass ORDER BY conname`),
    indexes: await rows(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'practice_events' ORDER BY indexname`),
    rls: (await rows(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.practice_events'::regclass`))[0].relrowsecurity,
    policies: await rows(`SELECT policyname, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'practice_events' ORDER BY policyname`),
    grants,
  };
}

test('DB: 046 on a FRESH table (Supabase-style default ALL grants), then re-applied: the exact shape, unchanged', { skip }, async () => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Everything below is rolled back: the real table comes back untouched.
    await c.query('DROP TABLE public.practice_events');
    await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated');
    await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated');
    await c.query(MIGRATION);
    const first = await shapeOf(c);
    await c.query(MIGRATION);
    await c.query(MIGRATION);
    assert.deepEqual(await shapeOf(c), first, 'idempotent: a re-apply changes nothing');

    assert.deepEqual(first.columns.map((x) => [x.column_name, x.data_type, x.is_nullable]), [
      ['id', 'bigint', 'NO'], ['created_at', 'timestamp with time zone', 'NO'], ['user_id', 'uuid', 'YES'],
      ['anon_hash', 'text', 'YES'], ['name', 'text', 'NO'], ['prop', 'text', 'YES'],
    ]);
    assert.match(first.columns[0].column_default, /^nextval\('practice_events_id_seq'::regclass\)$/);
    assert.equal(first.columns[1].column_default, 'now()');
    const con = Object.fromEntries(first.constraints.map((x) => [x.conname, x]));
    assert.equal(con.practice_events_pkey.def, 'PRIMARY KEY (id)');
    assert.equal(con.practice_events_prop_len.def, 'CHECK (((prop IS NULL) OR (char_length(prop) <= 16)))');
    assert.match(con.practice_events_name_check.def, /^CHECK \(\(name = ANY \(ARRAY\['play_start'::text, 'play_minutes'::text, 'loop_set'::text, 'speed_change'::text, 'part_mute'::text, 'chords_view'::text, 'set_list_add'::text\]\)\)\)$/);
    const fk = first.constraints.filter((x) => x.contype === 'f');
    assert.deepEqual(fk.map((x) => [x.confdeltype, x.def]), [['n', 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL']]);
    assert.deepEqual(first.constraints.length, 4);
    assert.deepEqual(first.indexes.map((x) => x.indexdef.replace(/^.* USING /, '')), [
      'btree (created_at)', 'btree (name, created_at)', 'btree (id)', 'btree (user_id) WHERE (user_id IS NOT NULL)',
    ]);
    assert.equal(first.rls, true);
    assert.deepEqual(first.policies.filter((x) => x.policyname !== 'cowork_ro_read'), [
      { policyname: 'stemloops_app_all', roles: ['stemloops_app'], cmd: 'ALL', qual: 'true', with_check: 'true' },
    ]);
    const none = Object.fromEntries([...TABLE_PRIVS, 'seq', 'seqSELECT', 'seqUPDATE'].map((k) => [k, false]));
    assert.deepEqual(first.grants.anon, none, 'the REVOKE takes away Supabase\'s default ALL');
    assert.deepEqual(first.grants.authenticated, none);
    // The server role writes and reads (UPDATE / DELETE may come from its default privileges, 011).
    for (const k of ['SELECT', 'INSERT', 'seq']) assert.equal(first.grants.stemloops_app[k], true, `stemloops_app ${k}`);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
  assert.ok((await pool.query(`SELECT to_regclass('public.practice_events') AS t`)).rows[0].t, 'the real table is back');
});

test('DB: re-applying 046 over drift restores it: Supabase-style ALL grants to anon/authenticated, RLS off, policy or server grant gone', { skip }, async () => {
  // Supabase grants anon and authenticated ALL on every new public table by default; the
  // REVOKE in 046 is what takes that away. Simulate it, and the other drift, then re-apply.
  await pool.query('GRANT ALL ON public.practice_events TO anon, authenticated');
  await pool.query('GRANT ALL ON SEQUENCE public.practice_events_id_seq TO anon, authenticated');
  await pool.query('ALTER TABLE public.practice_events DISABLE ROW LEVEL SECURITY');
  await pool.query('DROP POLICY stemloops_app_all ON public.practice_events');
  await pool.query('REVOKE ALL ON public.practice_events FROM stemloops_app');
  await pool.query('REVOKE ALL ON SEQUENCE public.practice_events_id_seq FROM stemloops_app');
  await pool.query(MIGRATION);
  for (const role of ['anon', 'authenticated']) {
    for (const priv of TABLE_PRIVS) {
      const g = await pool.query('SELECT has_table_privilege($1, $2, $3) AS g', [role, 'public.practice_events', priv]);
      assert.equal(g.rows[0].g, false, `${role} ${priv}`);
    }
    for (const priv of SEQ_PRIVS) {
      const q = await pool.query(`SELECT has_sequence_privilege($1, 'public.practice_events_id_seq', $2) AS g`, [role, priv]);
      assert.equal(q.rows[0].g, false, `${role} sequence ${priv}`);
    }
  }
  const rls = await pool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.practice_events'::regclass`);
  assert.equal(rls.rows[0].relrowsecurity, true);
  const pol = (await pool.query(`SELECT roles::text[] AS roles, cmd, qual, with_check FROM pg_policies WHERE tablename = 'practice_events' AND policyname = 'stemloops_app_all'`)).rows;
  assert.deepEqual(pol, [{ roles: ['stemloops_app'], cmd: 'ALL', qual: 'true', with_check: 'true' }]);
  for (const priv of ['SELECT', 'INSERT']) {
    const g = await pool.query(`SELECT has_table_privilege('stemloops_app', 'public.practice_events', $1) AS g`, [priv]);
    assert.equal(g.rows[0].g, true, `stemloops_app ${priv}`);
  }
  const q = await pool.query(`SELECT has_sequence_privilege('stemloops_app', 'public.practice_events_id_seq', 'USAGE') AS g`);
  assert.equal(q.rows[0].g, true);
});

test('DB: columns, CHECKs (closed names, prop <= 16), user_id FK ON DELETE SET NULL', { skip }, async () => {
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

test('DB: 054 from the 046 CHECK: play_reach is accepted, every old name still is, nothing else is; a second run changes nothing; down goes back', { skip }, async () => {
  const c = await pool.connect();
  const NAMES = ['play_start', 'play_minutes', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add'];
  const def = async () => (await c.query(`SELECT oid::text, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'public.practice_events'::regclass AND conname = 'practice_events_name_check'`)).rows;
  const accepts = async (name) => {
    await c.query('SAVEPOINT s');
    try {
      await c.query(`INSERT INTO public.practice_events (anon_hash, name) VALUES ('pg-test-054', $1)`, [name]);
      return true;
    } catch (e) {
      assert.equal(e.code, '23514');
      return false;
    } finally {
      await c.query('ROLLBACK TO SAVEPOINT s');
    }
  };
  try {
    await c.query('BEGIN'); // rolled back at the end: the shared table keeps its CHECK
    await c.query('CREATE TABLE IF NOT EXISTS public._migrations (filename text PRIMARY KEY)');
    await c.query(DOWN054);
    assert.equal(await accepts('play_reach'), false, '046 alone refuses it');
    await c.query(`INSERT INTO public.practice_events (anon_hash, name) SELECT 'pg-test-054', n FROM unnest($1::text[]) n`, [NAMES]);
    await c.query(M054);
    const first = await def();
    assert.equal(first.length, 1);
    for (const n of [...NAMES, 'play_reach']) assert.equal(await accepts(n), true, n);
    for (const n of ['play_reached', 'signup', '']) assert.equal(await accepts(n), false, n);
    await c.query(M054);
    assert.deepEqual(await def(), first, 'the second run left the same constraint (same oid)');
    await c.query(`INSERT INTO public.practice_events (anon_hash, name, prop) VALUES ('pg-test-054', 'play_reach', 'own10')`);
    await c.query(`INSERT INTO public._migrations (filename) VALUES ('054_v3_practice_events_play_reach.sql') ON CONFLICT DO NOTHING`);
    await c.query(DOWN054);
    assert.equal(await accepts('play_reach'), false);
    assert.equal((await c.query(`SELECT 1 FROM public._migrations WHERE filename LIKE '054%'`)).rowCount, 0, 'down removes the ledger row, or 054 could not be applied again');
    const left = (await c.query(`SELECT name FROM public.practice_events WHERE anon_hash = 'pg-test-054' ORDER BY id`)).rows.map((r) => r.name);
    assert.deepEqual(left, NAMES, 'down takes only the play_reach rows');
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
});

test('route: a play_reach batch is stored (054 applied), and the query in 054 runs as written and can leave an account out', { skip }, async () => {
  RL._resetEventsWindows();
  const u = await user();
  globalThis.__peUser = u;
  const reach = (...p) => req({ events: p.map((prop) => ({ name: 'play_reach', prop })) }, IPS[0]);
  assert.equal((await route.POST(reach('own1', 'own10'))).status, 204);
  assert.equal((await route.POST(reach('demo1'))).status, 204);
  globalThis.__peUser = null;
  const sql = M054.match(/^(--   SELECT [\s\S]*?;)$/m)[1].replace(/^--/gm, '');
  const at = async (q) => Object.fromEntries((await pool.query(q)).rows.map((r) => [r.seconds, [r.plays_demo, r.plays_own, r.visitors].map(Number)]));
  const all = await at(sql); // exactly as the file has it
  const without = await at(sql.replace('ARRAY[]', `ARRAY['${u.user_id}']`));
  const mine = (s) => all[s].map((n, i) => n - (without[s]?.[i] ?? 0));
  assert.deepEqual(mine(1), [1, 1, 1]);
  assert.deepEqual(mine(10), [0, 1, 1]);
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
    for (const priv of TABLE_PRIVS) {
      const g = await pool.query('SELECT has_table_privilege($1, $2, $3) AS g', [role, 'public.practice_events', priv]);
      assert.equal(g.rows[0].g, false, `${role} ${priv}`);
    }
    for (const priv of SEQ_PRIVS) {
      const q = await pool.query(`SELECT has_sequence_privilege($1, 'public.practice_events_id_seq', $2) AS g`, [role, priv]);
      assert.equal(q.rows[0].g, false, `${role} sequence ${priv}`);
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
