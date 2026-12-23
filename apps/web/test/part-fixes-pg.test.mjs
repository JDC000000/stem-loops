// Saved part names (migration 053) against a REAL Postgres: the migration (idempotent, checks, RLS
// and grants, cascades, the two backstop triggers, down) and the routes end to end — PUT / DELETE
// /api/jobs/:id/part-fixes and the `part_fixes` list of GET /api/jobs/:id — with the real module
// graph and SQL (only getUser, Sentry, R2, the demo limiter and next/server are stubbed).
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a
// pass). Never point it at a shared database: it INSERTs into auth.users and jobs. Other test files
// use the same database at the same time and 053 puts triggers on jobs and users, so nothing here
// renames the table or changes the shared schema: down / up runs in a database of its own.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { CLOCK_SLACK_MS, MAX_PART_FIXES } from '../src/lib/play/part-names.ts';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = join(WEB, '..', 'worker', 'migrations');
const MIGRATION = readFileSync(join(MIGRATIONS, '053_v3_song_part_fixes.sql'), 'utf8');
const DOWN = readFileSync(join(MIGRATIONS, 'down', '053_v3_song_part_fixes_down.sql'), 'utf8');
const require = createRequire(join(WEB, 'package.json'));

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

let pool, fixes, jobRoute, limiter;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 12 });
  globalThis.__pfPool = pool;
  const graph = buildModuleGraph({
    name: 'part-fixes-pg',
    entries: ['app/api/jobs/[id]/part-fixes/route.ts', 'app/api/jobs/[id]/route.ts'],
    overrides: {
      // __pfNoTable: the statements name a table that does not exist, so Postgres itself answers 42P01.
      // __pfFail: a statement on the table throws this. __pfBeforeInsert: runs just before the INSERT.
      'lib/db.ts': `const sql = (t) => { if (globalThis.__pfFail && t.includes('public.song_part_fixes')) throw globalThis.__pfFail; globalThis.__pfQueries?.push(t); return globalThis.__pfNoTable ? t.replaceAll('public.song_part_fixes', 'public.song_part_fixes_absent') : t; };
        export const db = { query: (t, p) => globalThis.__pfPool.query(sql(t), p),
        tx: async (fn) => { const c = await globalThis.__pfPool.connect();
          try { await c.query('BEGIN'); const r = await fn({ query: async (t, p) => { if (t.includes('INSERT INTO public.song_part_fixes')) await globalThis.__pfBeforeInsert?.(); return c.query(sql(t), p); } }); await c.query('COMMIT'); return r; }
          catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } } };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__pfUser ?? null;',
      'lib/r2.ts': "export const mintSignedUrl = async () => 'https://signed';",
      'lib/demo-rate.ts': "export const DEMO_RATE_LIMIT_MSG = 'x'; export async function demoReadAllowed() { return true; }",
      'lib/client-ip.ts': "export const clientIpHashOf = () => 'pf-test';",
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = (e) => { globalThis.__pfSentry.push(e); }; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body: JSON.parse(JSON.stringify(body)), headers: init.headers ?? {} }; } }
        export class NextRequest {}
        export const after = () => {};`,
    },
  });
  fixes = await import(graph.url('app/api/jobs/[id]/part-fixes/route.ts'));
  jobRoute = await import(graph.url('app/api/jobs/[id]/route.ts'));
  limiter = await import(graph.url('lib/part-fixes-rate-limit.ts'));
}

const EMAIL_PREFIX = 'test-web-part-fixes-';
const jobs = [];
after(async () => {
  if (!pool) return;
  await pool.query('DELETE FROM public.jobs WHERE id = ANY($1::uuid[])', [jobs]);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.end();
});
beforeEach(() => {
  globalThis.__pfSentry = [];
  globalThis.__pfUser = null;
  globalThis.__pfFail = null;
  globalThis.__pfBeforeInsert = null;
  limiter?._resetPartFixWindows();
});

const HOST = 'stem-loops.com';
const req = (body, origin = `https://${HOST}`) => ({
  headers: new Headers({ ...(origin ? { origin } : {}), host: HOST }),
  json: async () => (body === undefined ? JSON.parse('') : body),
});
const ctx = (id) => ({ params: Promise.resolve({ id }) });
const as = (u) => { globalThis.__pfUser = u; };
const put = (id, body, origin) => fixes.PUT(req(body, origin), ctx(id));
const del = (id, body, origin) => fixes.DELETE(req(body, origin), ctx(id));
const read = (id) => jobRoute.GET(req(), ctx(id));
const rows = async (id) => (await pool.query('SELECT start_ms, name, model_label, model_confidence, user_id::text FROM public.song_part_fixes WHERE job_id = $1 ORDER BY start_ms', [id])).rows;

async function user() {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`]);
  return { user_id: id, email: 'x' };
}
async function job(owner, { status = 'done', isDemo = false, expired = false } = {}) {
  const id = randomUUID();
  jobs.push(id);
  await pool.query(
    `INSERT INTO jobs (id, input_kind, upload_r2_key, requested_stems, loop_length_bars, status, client_ip_hash, client_fingerprint, user_id, is_demo, expires_at)
     VALUES ($1, 'upload', $2, ARRAY['drums'], 4, $3, 'part-fixes', '', $4, $5, now() + $6::interval)`,
    [id, `uploads/${id}`, status, owner?.user_id ?? null, isDemo, expired ? '-1 hour' : '1 day'],
  );
  return id;
}

// ── the routes ─────────────────────────────────────────────────────────────

test('owner: PUT saves, the same part again replaces it, GET returns it, DELETE takes it away', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  assert.deepEqual((await read(id)).body.part_fixes, []);
  const r = await put(id, { start_ms: 23400, name: '  Big   chorus ', model_label: 'verse', model_confidence: 0.41 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.start_ms, r.body.name], [23400, 'Big chorus']);
  assert.equal(r.headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(await rows(id), [{ start_ms: 23400, name: 'Big chorus', model_label: 'verse', model_confidence: 0.41, user_id: a.user_id }]);
  assert.equal((await put(id, { start_ms: 23400, name: 'Chorus' })).status, 200);
  assert.equal((await put(id, { start_ms: 0, name: 'Intro' })).status, 200);
  const got = (await read(id)).body.part_fixes;
  assert.deepEqual(got.map((f) => [f.start_ms, f.name]), [[0, 'Intro'], [23400, 'Chorus']]);
  assert.ok(Date.now() - Date.parse(got[1].updated_at) < 60_000);
  assert.deepEqual(Object.keys(got[0]).sort(), ['name', 'start_ms', 'updated_at'], 'nothing else is sent');
  assert.deepEqual((await del(id, { start_ms: 23400 })).body, { removed: true });
  assert.deepEqual((await del(id, { start_ms: 23400 })).body, { removed: false });
  assert.deepEqual((await rows(id)).map((x) => x.start_ms), [0]);
});

const T0 = Date.now() - 3_600_000;
const names = async (id) => (await pool.query('SELECT start_ms, name, round(extract(epoch FROM updated_at) * 1000)::float8 AS at FROM public.song_part_fixes WHERE job_id = $1 ORDER BY start_ms', [id])).rows.map((r) => [r.start_ms, r.name, r.at]);

test('the newest change wins, whenever it arrives: an older PUT or DELETE changes nothing and gets the saved name', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  assert.equal((await put(id, { start_ms: 0, name: 'Chorus', changed_at: T0 })).body.name, 'Chorus');
  assert.deepEqual(await names(id), [[0, 'Chorus', T0]], 'stored with the time of the change');
  const older = T0 - CLOCK_SLACK_MS - 1;
  for (const [call, body] of [[put, { start_ms: 0, name: 'Hook', changed_at: older }], [del, { start_ms: 0, changed_at: older }], [put, { start_ms: 0, name: 'Hook', changed_at: 0 }], [del, { start_ms: 0, changed_at: 0 }]]) {
    const r = await call(id, body);
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.kept.start_ms, r.body.kept.name, Date.parse(r.body.kept.updated_at)], [0, 'Chorus', T0]);
    assert.deepEqual(Object.keys(r.body.kept).sort(), ['name', 'start_ms', 'updated_at']);
    assert.deepEqual(await names(id), [[0, 'Chorus', T0]]);
  }
  const close = T0 - CLOCK_SLACK_MS;
  const r = await put(id, { start_ms: 0, name: 'Hook', changed_at: close });
  assert.deepEqual([r.body.name, r.body.kept], ['Hook', undefined], 'clocks a little apart');
  assert.deepEqual((await del(id, { start_ms: 0, changed_at: close - CLOCK_SLACK_MS })).body, { removed: true });
  assert.deepEqual((await del(id, { start_ms: 0, changed_at: close })).body, { removed: false }, 'nothing there: nothing kept');
});

test('the time of a change: the future and none at all count as now, 0 is older than any name, nonsense is a 400', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  for (const changed_at of [Date.now() + 86_400_000, 1e300, null, undefined]) {
    const before = Date.now();
    assert.equal((await put(id, { start_ms: 0, name: 'A', changed_at })).body.name, 'A', String(changed_at));
    const at = (await names(id))[0][2];
    assert.ok(at >= before - 1 && at <= Date.now() + 1, `${changed_at}: ${at}`);
  }
  await put(id, { start_ms: 5000, name: 'Old', changed_at: 0 });
  assert.deepEqual((await names(id))[1], [5000, 'Old', 0]);
  assert.equal((await put(id, { start_ms: 5000, name: 'Older', changed_at: 0 })).body.kept.name, 'Old', 'two names without a date: the first stays');
  assert.equal((await put(id, { start_ms: 5000, name: 'New', changed_at: 1 })).body.name, 'New');
  for (const changed_at of [-1, '5', NaN, {}, true]) for (const call of [put, del]) assert.equal((await call(id, { start_ms: 0, name: 'B', changed_at })).status, 400, String(changed_at));
  assert.equal((await names(id))[0][1], 'A');
});

test('GET: a failed read of the names never takes the song down; it is reported', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  await put(id, { start_ms: 0, name: 'Intro' });
  for (const code of ['42501', '57014', '55P03', undefined]) {
    globalThis.__pfSentry = [];
    globalThis.__pfFail = Object.assign(new Error('read failed'), { code });
    const r = await read(id);
    assert.deepEqual([r.status, r.body.id, r.body.part_fixes], [200, id, 'unavailable'], String(code));
    assert.deepEqual(globalThis.__pfSentry, [globalThis.__pfFail]);
  }
});

test("GET: another account's rows on the same song are never returned", { skip }, async () => {
  const [a, b] = [await user(), await user()];
  const id = await job(a);
  await pool.query("INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name) VALUES ($1, $2, 1000, 'Theirs')", [id, b.user_id]);
  as(a);
  assert.deepEqual((await read(id)).body.part_fixes, []);
});

test('PUT: a song deleted between the check and the write is a 404, not a 500', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  globalThis.__pfBeforeInsert = () => pool.query('DELETE FROM public.jobs WHERE id = $1', [id]);
  const r = await put(id, { start_ms: 0, name: 'Verse' });
  assert.deepEqual([r.status, r.body.error_code], [404, 'NOT_FOUND']);
  assert.deepEqual(globalThis.__pfSentry, []);
});

test('everyone else gets the same 404 as for a song that does not exist, and changes nothing', { skip }, async () => {
  const a = await user();
  const b = await user();
  const id = await job(a);
  as(a);
  await put(id, { start_ms: 0, name: 'Intro' });
  as(b);
  const missing = await put(randomUUID(), { start_ms: 0, name: 'X' });
  assert.equal(missing.status, 404);
  const cases = { "someone else's": id, malformed: 'nope', 'own expired': await job(b, { expired: true }), anonymous: await job(null), 'own demo': await job(b, { isDemo: true }), "someone else's demo": await job(a, { isDemo: true }) };
  for (const [what, target] of Object.entries(cases)) {
    for (const call of [put, del]) {
      const r = await call(target, { start_ms: 0, name: 'X' });
      assert.deepEqual([r.status, r.body], [404, missing.body], what);
    }
  }
  assert.deepEqual((await rows(id)).map((x) => x.name), ['Intro']);
  as(null);
  for (const call of [put, del]) assert.deepEqual([(await call(id, { start_ms: 0, name: 'X' })).status], [401]);
  as(a);
  for (const origin of ['https://evil.example', null]) {
    for (const call of [put, del]) assert.equal((await call(id, { start_ms: 0, name: 'X' }, origin)).status, 403);
  }
  assert.deepEqual((await rows(id)).map((x) => x.name), ['Intro']);
});

test('GET: the list is only for the owner of an ordinary, finished song; everyone else gets null', { skip }, async () => {
  const a = await user();
  const demo = await job(a, { isDemo: true });
  await pool.query("INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name) VALUES ($1, $2, 0, 'Secret')", [demo, a.user_id]);
  as(a);
  assert.equal((await read(demo)).body.part_fixes, null, 'the demo owner too');
  assert.equal((await read(await job(a, { status: 'extracting' }))).body.part_fixes, null);
  as(null);
  assert.equal((await read(demo)).body.part_fixes, null);
  assert.equal((await read(await job(null))).body.part_fixes, null);
  as(await user());
  assert.equal((await read(await job(a))).status, 404);
});

test('bad input is a 400 and stores nothing', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  const ok = { start_ms: 0, name: 'A' };
  const bad = [
    undefined, null, [], 'x', {},
    ...[-1, 1.5, '0', null, 86_400_001, 1e12, NaN].map((start_ms) => ({ ...ok, start_ms })),
    ...['', '   ', 7, null, undefined, 'x'.repeat(25), 'a\u0000b', '\u0007'].map((name) => ({ ...ok, name })),
    ...['', 'x'.repeat(41), 7, 'a\u0000'].map((model_label) => ({ ...ok, model_label })),
    ...[-0.1, 1.1, '0.5', NaN].map((model_confidence) => ({ ...ok, model_confidence })),
  ];
  for (const body of bad) {
    limiter._resetPartFixWindows();
    const r = await put(id, body);
    assert.deepEqual([r.status, r.body.error_code], [400, 'INVALID_BODY'], JSON.stringify(body));
  }
  assert.equal((await del(id, { start_ms: -1 })).status, 400);
  assert.deepEqual(await rows(id), []);
  assert.equal((await put(id, { ...ok, name: '\u{1F3B8}'.repeat(24) })).status, 200, '24 characters, not 24 UTF-16 units');
  assert.equal((await put(id, { ...ok, model_label: null, model_confidence: null })).status, 200);
  assert.deepEqual(globalThis.__pfSentry, []);
});

test('at most MAX_PART_FIXES names per song, also when requests arrive together', { skip }, async () => {
  assert.equal(MAX_PART_FIXES, 100);
  const a = await user();
  const id = await job(a);
  as(a);
  await pool.query(`INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name) SELECT $1, $2, g, 'n' FROM generate_series(1, ${MAX_PART_FIXES - 3}) g`, [id, a.user_id]);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => put(id, { start_ms: 1000 + i, name: 'New' })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, ...Array(9).fill(409)]);
  assert.equal(results.find((r) => r.status === 409).body.error_code, 'PART_FIX_LIMIT');
  assert.equal((await rows(id)).length, MAX_PART_FIXES);
  assert.equal((await put(id, { start_ms: 1, name: 'Again' })).status, 200, 'renaming at the limit still works');
  const other = await job(a);
  assert.equal((await put(other, { start_ms: 1, name: 'A' })).status, 200, 'the limit is per song');
});

test('rate limit: per user, before the database', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  for (let i = 0; i < limiter.PART_FIX_WRITE_LIMIT; i++) assert.equal(limiter.admitPartFixWrite(a.user_id), true);
  globalThis.__pfQueries = [];
  const r = await put(id, { start_ms: 0, name: 'A' });
  assert.deepEqual([r.status, r.body.error_code, r.headers['Retry-After']], [429, 'RATE_LIMITED', '60']);
  assert.equal((await del(id, { start_ms: 0 })).status, 429);
  assert.deepEqual(globalThis.__pfQueries, []);
  globalThis.__pfQueries = undefined;
  assert.equal(limiter.admitPartFixWrite(randomUUID()), true, 'another user is not affected');
  assert.equal(limiter.admitPartFixWrite(a.user_id, Date.now() + limiter.PART_FIX_WINDOW_MS), true, 'the window ends');
});

test('rate limit: a flood of users cannot grow its memory without end; the oldest is forgotten first', { skip }, () => {
  const now = 1_000_000;
  const { admitPartFixWrite: admit, PART_FIX_MAX_KEYS: max, PART_FIX_WRITE_LIMIT: limit } = limiter;
  for (let i = 0; i < limit; i++) admit('first', now);
  assert.equal(admit('first', now), false);
  for (let i = 0; i < max; i++) admit(`u${i}`, now);
  assert.equal(limiter._partFixWindowCount(), max);
  assert.equal(admit('first', now), true);
  assert.equal(limiter._partFixWindowCount(), max);
});

test('before migration 053: the song still loads with no saved names, and a save says "not ready", quietly', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  as(a);
  globalThis.__pfNoTable = true;
  try {
    const r = await read(id);
    assert.deepEqual([r.status, r.body.id, r.body.part_fixes], [200, id, null]);
    for (const call of [put, del]) {
      const w = await call(id, { start_ms: 0, name: 'A' });
      assert.deepEqual([w.status, w.body.error_code], [503, 'NOT_READY']);
    }
    assert.deepEqual(globalThis.__pfSentry, []);
  } finally {
    globalThis.__pfNoTable = false;
  }
});

// ── the schema ─────────────────────────────────────────────────────────────

const shape = async (c) => {
  const q = async (sql) => (await c.query(sql)).rows;
  return {
    columns: await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'song_part_fixes' ORDER BY ordinal_position`),
    constraints: await q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.song_part_fixes'::regclass ORDER BY 1`),
    indexes: await q(`SELECT indexdef FROM pg_indexes WHERE tablename = 'song_part_fixes' ORDER BY 1`),
    policies: await q(`SELECT policyname, roles::text[] AS roles, cmd FROM pg_policies WHERE tablename = 'song_part_fixes' ORDER BY 1`),
    triggers: await q(`SELECT tgname FROM pg_trigger WHERE tgname LIKE '%song_part_fixes' ORDER BY 1`),
    rls: await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.song_part_fixes'::regclass`),
  };
};
/** Run `fn` against an empty database that holds only what 053 refers to. */
async function inScratch(fn) {
  const { Client } = require('pg');
  const name = `part_fixes_${randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE DATABASE ${name}`);
  const url = new URL(DB_URL);
  url.pathname = `/${name}`;
  const c = new Client({ connectionString: url.href });
  try {
    await c.connect();
    await c.query(`CREATE TABLE public.jobs (id uuid PRIMARY KEY, client_ip_hash text);
      CREATE TABLE public.users (id uuid PRIMARY KEY, deleted_at timestamptz);
      CREATE TABLE public._migrations (filename text)`);
    return await fn(c, url.href);
  } finally {
    await c.end();
    await pool.query(`DROP DATABASE IF EXISTS ${name}`);
  }
}

test('DB: 053 applied twice changes nothing; down removes all of it; up again gives the same table', { skip }, async () => {
  const live = await shape(pool);
  assert.equal(live.rls[0].relrowsecurity, true);
  assert.equal(live.triggers.length, 2);
  assert.ok(live.policies.some((p) => p.policyname === 'stemloops_app_all' && p.cmd === 'ALL'));
  assert.ok(live.indexes.some((i) => /\(user_id\)$/.test(i.indexdef)));
  await inScratch(async (c) => {
    await c.query(MIGRATION);
    assert.deepEqual(await shape(c), live, 'the file is what the migrated database has');
    await c.query(MIGRATION);
    assert.deepEqual(await shape(c), live);
    await c.query("INSERT INTO public._migrations VALUES ('053_v3_song_part_fixes.sql')");
    await c.query(DOWN);
    assert.equal((await c.query(`SELECT to_regclass('public.song_part_fixes') AS t`)).rows[0].t, null);
    assert.equal((await c.query(`SELECT 1 FROM pg_proc WHERE proname LIKE 'delete_song_part_fixes%'`)).rowCount, 0);
    assert.equal((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname LIKE '%song_part_fixes'`)).rowCount, 0);
    assert.equal((await c.query('SELECT 1 FROM public._migrations')).rowCount, 0);
    await c.query(MIGRATION);
    assert.deepEqual(await shape(c), live);
  });
});

test('DB: 053 and its down file give up after 5 s behind a lock instead of holding up every new job', { skip }, async () => {
  const { Client } = require('pg');
  const LINE = "SET LOCAL lock_timeout = '5s';";
  await inScratch(async (c, url) => {
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      for (const [sql, done] of [[MIGRATION, 't'], [DOWN, null]]) {
        const first = sql.split('\n').find((l) => l.trim() && !l.startsWith('--'));
        assert.equal(first, LINE, 'the first statement');
        await holder.query('BEGIN; LOCK TABLE public.jobs IN ROW EXCLUSIVE MODE');
        await assert.rejects(c.query(sql.replace(LINE, "SET LOCAL lock_timeout = '50ms';")), { code: '55P03' });
        await holder.query('ROLLBACK');
        assert.equal(!!(await c.query("SELECT to_regclass('public.song_part_fixes') AS t")).rows[0].t, done === null, 'nothing changed');
        await c.query(sql);
      }
    } finally {
      await holder.end();
    }
  });
});

test('DB: on Supabase, where new tables and functions are granted to everyone, 053 takes those rights away', { skip }, async () => {
  await inScratch(async (c) => {
    await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated');
    await c.query('CREATE TABLE public.probe (x int)');
    assert.equal((await c.query("SELECT has_table_privilege('anon', 'public.probe', 'SELECT') AS g")).rows[0].g, true, 'the scratch database grants like Supabase');
    await c.query(MIGRATION);
    for (const role of ['anon', 'authenticated']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) assert.equal((await c.query('SELECT has_table_privilege($1, $2, $3) AS g', [role, 'public.song_part_fixes', priv])).rows[0].g, false, `${role} ${priv}`);
    }
    // PUBLIC, anon and authenticated: only the owner is left in either function's list.
    const { rows: acl } = await c.query(`SELECT p.proname, array_agg(DISTINCT x.grantee = p.proowner) AS owner_only
      FROM pg_proc p, aclexplode(p.proacl) x WHERE p.proname LIKE 'delete_song_part_fixes%' GROUP BY 1 ORDER BY 1`);
    assert.deepEqual(acl.map((r) => r.owner_only), [[true], [true]]);
  });
});

test('DB: the backstops fire only for a tombstone and a purge, not for other changes of the same columns', { skip }, async () => {
  await inScratch(async (c) => {
    await c.query(MIGRATION);
    const [j, u] = [randomUUID(), randomUUID()];
    await c.query("INSERT INTO public.jobs VALUES ($1, 'a')", [j]);
    await c.query('INSERT INTO public.users VALUES ($1, NULL)', [u]);
    await c.query("INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name) VALUES ($1, $2, 0, 'Intro')", [j, u]);
    const count = async () => Number((await c.query('SELECT count(*) AS n FROM public.song_part_fixes')).rows[0].n);
    await c.query("UPDATE public.jobs SET client_ip_hash = 'b'");
    await c.query('UPDATE public.jobs SET client_ip_hash = NULL');
    assert.equal(await count(), 1, 'a new address hash is not a purge');
    await c.query('UPDATE public.users SET deleted_at = NULL');
    assert.equal(await count(), 1, 'an account that is not deleted keeps its names');
  });
});

test('DB: cowork_ro gets a read policy where that role exists', { skip }, async () => {
  await inScratch(async (c) => {
    // Roles belong to the whole server: created in a transaction that is rolled back.
    await c.query('BEGIN');
    if ((await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'cowork_ro'`)).rowCount === 0) await c.query('CREATE ROLE cowork_ro');
    await c.query(MIGRATION);
    const p = (await shape(c)).policies.find((x) => x.policyname === 'cowork_ro_read');
    assert.deepEqual(p, { policyname: 'cowork_ro_read', roles: ['cowork_ro'], cmd: 'SELECT' });
    await c.query('ROLLBACK');
  });
});

test('DB: anon and authenticated hold no right on the table or its functions; the web role can read and write', { skip }, async () => {
  const has = async (kind, role, obj, priv) => (await pool.query(`SELECT has_${kind}_privilege($1, $2, $3) AS g`, [role, obj, priv])).rows[0].g;
  for (const role of ['anon', 'authenticated']) {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) assert.equal(await has('table', role, 'public.song_part_fixes', priv), false, `${role} ${priv}`);
    for (const f of ['tombstoned_user', 'purged_job']) assert.equal(await has('function', role, `public.delete_song_part_fixes_for_${f}()`, 'EXECUTE'), false, `${role} ${f}`);
  }
  for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal(await has('table', 'stemloops_app', 'public.song_part_fixes', priv), true, priv);
});

test('DB: the checks refuse what the route would', { skip }, async () => {
  const a = await user();
  const id = await job(a);
  const insert = (start, name, label, conf) => pool.query('INSERT INTO public.song_part_fixes (job_id, user_id, start_ms, name, model_label, model_confidence) VALUES ($1, $2, $3, $4, $5, $6)', [id, a.user_id, start, name, label, conf]);
  for (const bad of [[-1, 'A', null, null], [86_400_001, 'A', null, null], [0, '', null, null], [0, 'x'.repeat(25), null, null], [0, 'A', '', null], [0, 'A', 'x'.repeat(41), null], [0, 'A', null, 1.5], [0, 'A', null, -0.5]]) {
    await assert.rejects(insert(...bad), { code: '23514' }, JSON.stringify(bad));
  }
  await insert(86_400_000, 'x'.repeat(24), 'x'.repeat(40), 1);
  await assert.rejects(insert(86_400_000, 'B', null, null), { code: '23505' });
});

test('DB: names go with the song, with the account, with a tombstoned account, and with a blanked song', { skip }, async () => {
  const give = async (u) => {
    const id = await job(u);
    as(u);
    assert.equal((await put(id, { start_ms: 0, name: 'Intro' })).status, 200);
    return id;
  };
  const [a, b] = [await user(), await user()];
  const kept = await give(b);

  const deleted = await give(a);
  await pool.query('DELETE FROM public.jobs WHERE id = $1', [deleted]);
  assert.deepEqual(await rows(deleted), []);

  // Worker cleanup.py _anonymise_job: the row stays, its content goes.
  const purged = await give(a);
  await pool.query("UPDATE public.jobs SET title = 'x' WHERE id = $1", [purged]);
  assert.equal((await rows(purged)).length, 1, 'an ordinary update keeps them');
  await pool.query("UPDATE public.jobs SET client_ip_hash = 'purged', client_fingerprint = 'purged' WHERE id = $1", [purged]);
  assert.deepEqual(await rows(purged), []);
  assert.match(readFileSync(join(MIGRATIONS, '..', 'src/worker/cleanup.py'), 'utf8'), /^PURGED_MARKER = "purged"$/m, 'the marker the trigger looks for');

  // DELETE /api/users/me, step 4: the tombstone.
  const stamped = await give(a);
  await pool.query('UPDATE public.users SET deleted_at = now() WHERE id = $1', [a.user_id]);
  assert.deepEqual(await rows(stamped), []);
  as(a);
  assert.equal((await put(stamped, { start_ms: 0, name: 'Intro' })).status, 404, 'a tab still signed in cannot write them again');
  assert.deepEqual(await rows(stamped), []);

  // ... and step 6: the auth user goes, the rows cascade.
  const c = await user();
  const gone = await give(c);
  await pool.query('DELETE FROM auth.users WHERE id = $1', [c.user_id]);
  assert.deepEqual(await rows(gone), []);
  assert.equal((await rows(kept)).length, 1, 'another account is untouched');
});
