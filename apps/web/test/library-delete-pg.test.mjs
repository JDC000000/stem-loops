// "Delete song" (JON 30B-DELETE) against a REAL Postgres: the REAL DELETE
// /api/library/songs/:jobId, GET /api/jobs/:id, POST /api/jobs/:id/loops and GET /api/library on the migrated database in DATABASE_URL. Stubbed: getUser, R2 signing, the
// lifecycle emails, Sentry and next/server. What the worker's sweep then does with the row is
// apps/worker/tests/test_library_entries_snapshot.py.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a pass).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(WEB, 'package.json'));

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

let pool, job, library, songs, loops, server;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 6 });
  globalThis.__ldPool = pool;
  const graph = buildModuleGraph({
    name: 'library-delete-pg',
    entries: ['app/api/jobs/[id]/route.ts', 'app/api/jobs/[id]/loops/route.ts', 'app/api/library/route.ts', 'app/api/library/songs/[jobId]/route.ts'],
    overrides: {
      'lib/jobs/stem-artifacts.ts': 'export const hasPlayableStems = async () => true;',
      'lib/r2.ts': "export const mintSignedUrl = async () => 'https://signed.test/x';",
      'lib/emails/lifecycle.ts': 'export const scheduleJobReadEmails = () => {};',
      'lib/client-ip.ts': 'export const clientIpHashOf = () => `ld-${Math.random()}`;',
      'lib/db.ts': `export const db = {
        query: (t, p) => globalThis.__ldPool.query(t, p),
        tx: async (fn) => { const c = await globalThis.__ldPool.connect();
          try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
          catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } } };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__ldUser ?? null;',
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = () => {}; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; } }
        export class NextRequest {}`,
    },
  });
  job = await import(graph.url('app/api/jobs/[id]/route.ts'));
  loops = await import(graph.url('app/api/jobs/[id]/loops/route.ts'));
  songs = await import(graph.url('app/api/library/songs/[jobId]/route.ts'));
  library = await import(graph.url('app/api/library/route.ts'));
  server = await import(graph.url('lib/library-server.ts'));
}

const EMAIL_PREFIX = 'test-web-delete-song-';
const PROBE = 'web-delete-song-probe';
const made = [];
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query('DELETE FROM public.jobs WHERE id = ANY($1::uuid[])', [made]);
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.end();
});

const HOST = 'stem-loops.com';
const req = (origin = `https://${HOST}`) => ({ headers: new Headers({ host: HOST, ...(origin ? { origin } : {}) }) });
const del = (u, id, origin) => {
  globalThis.__ldUser = u;
  return songs.DELETE(req(origin), { params: Promise.resolve({ jobId: id }) });
};
const open = async (u, id) => {
  globalThis.__ldUser = u;
  return (await job.GET(req(), { params: Promise.resolve({ id }) })).status;
};
const listOf = async (u) => {
  globalThis.__ldUser = u;
  return (await library.GET()).body;
};

async function user() {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`]);
  await pool.query(
    `INSERT INTO public.entitlements (user_id, plan_code, period_start, period_end, jobs_used)
     VALUES ($1, 'free', date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 3)
     ON CONFLICT (user_id) DO UPDATE SET jobs_used = 3`,
    [id],
  );
  return { user_id: id };
}
async function song(u, { url = null, status = 'done', demo = false, code = null, predicted = false } = {}) {
  const id = randomUUID();
  made.push(id);
  await pool.query(
    `INSERT INTO public.jobs (id, input_kind, youtube_url, upload_r2_key, original_filename, status, client_ip_hash, client_fingerprint, user_id, loop_length_bars, title, is_demo, error_code, replicate_prediction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'fp', $8, 4, 'My song', $9, $10, $11)`,
    [id, url ? 'youtube' : 'upload', url, url ? null : `${id}/_input.mp3`, url ? null : 'take.mp3', status, PROBE, u?.user_id ?? null, demo, code, predicted ? 'p' : null],
  );
  return id;
}
const rowOf = async (id) =>
  (await pool.query('SELECT user_id, expires_at = created_at AS ended, client_ip_hash AS ip, client_fingerprint AS fp, status FROM jobs WHERE id = $1', [id])).rows[0];
const KEPT = (u) => ({ user_id: u.user_id, ended: false, ip: PROBE, fp: 'fp', status: 'done' });

test('the owner deletes a playing upload: it is gone everywhere at once, and the monthly song is not given back', { skip }, async () => {
  const u = await user();
  const id = await song(u);
  const other = await song(u);
  assert.equal(await open(u, id), 200);
  assert.deepEqual((await listOf(u)).songs.map((s) => s.id).sort(), [id, other].sort());
  assert.equal((await del(u, id)).status, 200);
  assert.equal(await open(u, id), 404, 'the owner');
  assert.equal(await open(null, id), 404, 'and nobody signed out either: the row has no owner now');
  const after = await listOf(u);
  assert.deepEqual(after.songs.map((s) => s.id), [other]);
  assert.deepEqual(after.entries, [], 'no "Audio expired" row');
  // Past, off the 24 h default (so no plan keeps it), nobody's, and not the mark the sweep skips.
  assert.deepEqual(await rowOf(id), { user_id: null, ended: true, ip: 'deleted', fp: 'deleted', status: 'done' });
  assert.deepEqual(await rowOf(other), KEPT(u), 'the other song is untouched');
  assert.equal((await pool.query('SELECT jobs_used FROM entitlements WHERE user_id = $1', [u.user_id])).rows[0].jobs_used, 3);
  assert.equal((await del(u, id)).status, 404, 'a second delete finds nothing');
});

test('a Pro owner\'s song ends too, though the plan keeps songs for as long as it runs', { skip }, async () => {
  const u = await user();
  await pool.query(
    `INSERT INTO public.subscriptions (user_id, plan_code, provider, provider_subscription_id, status, current_period_start, current_period_end)
     VALUES ($1, 'pro', 'stripe', $2, 'active', now() - interval '1 day', now() + interval '29 days')`,
    [u.user_id, `sub_${randomUUID()}`],
  );
  const id = await song(u);
  assert.equal((await del(u, id)).status, 200);
  assert.equal(await open(u, id), 404);
});

test('a link song takes the library entry of its earlier copy with it, and only that one', { skip }, async () => {
  const u = await user();
  const friend = await user();
  const url = `https://www.youtube.com/watch?v=${randomUUID().slice(0, 11)}`;
  const entry = (who, link) => pool.query("INSERT INTO library_entries (user_id, input_kind, youtube_url, title) VALUES ($1, 'youtube', $2, 'Old')", [who.user_id, link]);
  await entry(u, url);
  await entry(u, `${url}-other`);
  await entry(friend, url);
  const id = await song(u, { url });
  assert.equal((await del(u, id)).status, 200);
  assert.deepEqual((await listOf(u)).entries.map((e) => e.youtube_url), [`${url}-other`]);
  assert.deepEqual((await listOf(friend)).entries.map((e) => e.youtube_url), [url]);
});

test('not the owner, signed out, another site, a demo, an unfinished song: refused, and the song stays', { skip }, async () => {
  const u = await user();
  const id = await song(u);
  assert.equal((await del(await user(), id)).status, 404, 'another account');
  assert.equal((await del(null, id)).status, 401, 'signed out');
  assert.equal((await del(u, id, 'https://evil.example')).status, 403, 'another site');
  assert.equal((await del(u, id, null)).status, 403, 'no Origin');
  assert.equal((await del(u, 'not-an-id')).status, 404);
  assert.deepEqual(await rowOf(id), KEPT(u));
  const nobodys = await song(null);
  assert.equal((await del(u, nobodys)).status, 404, 'a song made without an account');
  assert.equal((await rowOf(nobodys)).ended, false);
  for (const over of [{ demo: true }, { demo: true, status: 'failed' }, { status: 'queued' }, { status: 'separating' }]) {
    const s = await song(u, over);
    assert.equal((await del(u, s)).status, 404, JSON.stringify(over));
    assert.equal((await rowOf(s)).user_id, u.user_id, JSON.stringify(over));
  }
});

// JON 30V-DELETE: a song that didn't finish can be deleted too.
const LINK = () => `https://www.youtube.com/watch?v=${randomUUID().slice(0, 11)}`;
const used = async (u) => (await pool.query('SELECT jobs_used FROM entitlements WHERE user_id = $1', [u.user_id])).rows[0].jobs_used;
const debit = (u, id, restored = false) =>
  pool.query(
    `INSERT INTO job_allowance_debits (job_id, user_id, allowance_period_start, restored_at, allowance_restored, trial_restored)
     SELECT $1, $2, period_start, CASE WHEN $3 THEN now() END, CASE WHEN $3 THEN true END, CASE WHEN $3 THEN false END FROM entitlements WHERE user_id = $2`,
    [id, u.user_id, restored],
  );

test('a song that did not finish is deleted like any other, and the monthly count stays', { skip }, async () => {
  const u = await user();
  for (const over of [{ url: LINK(), code: 'DOWNLOAD_PRIVATE' }, { code: 'EXTRACTION_FAILED', predicted: true }, { code: null }]) {
    const id = await song(u, { status: 'failed', ...over });
    await debit(u, id);
    assert.equal((await listOf(u)).songs.length, 1, 'listed');
    assert.equal((await del(await user(), id)).status, 404, 'another account');
    assert.equal((await rowOf(id)).user_id, u.user_id);
    assert.equal((await del(u, id)).status, 200, JSON.stringify(over));
    assert.deepEqual((await listOf(u)).songs, []);
    assert.deepEqual(await rowOf(id), { user_id: null, ended: true, ip: 'deleted', fp: 'deleted', status: 'failed' });
    assert.equal(await open(u, id), 404);
    assert.equal(await used(u), 3);
  }
});

test('a failed link leaves the entry of its earlier copy in the library: that one is a song of its own', { skip }, async () => {
  const u = await user();
  const url = LINK();
  await pool.query("INSERT INTO library_entries (user_id, input_kind, youtube_url, title) VALUES ($1, 'youtube', $2, 'Old')", [u.user_id, url]);
  const id = await song(u, { url, status: 'failed', code: 'DOWNLOAD_PRIVATE' });
  assert.equal((await del(u, id)).status, 200);
  assert.deepEqual((await listOf(u)).entries.map((e) => e.youtube_url), [url]);
});

test('while its monthly song is still owed back, a failed song waits; once given back (or never owed) it goes', { skip }, async () => {
  const u = await user();
  const ago = (id, t) => pool.query('UPDATE jobs SET updated_at = now() - $2::interval WHERE id = $1', [id, t]);
  const link = { url: LINK() };
  for (const [over, age, waits] of [
    ...server.OUR_FAULT_CODES.flatMap((code) => [[{ ...link, code }, '6 days', true], [{ code, predicted: true }, '6 days', true]]),
    [{ ...link, code: 'INTERNAL_ERROR' }, '8 days', false],
    ...server.LINK_GIVEBACK_CODES.flatMap((code) => [[{ ...link, code }, '50 minutes', true], [{ ...link, code }, '70 minutes', false]]),
    [{ code: 'DOWNLOAD_BLOCKED', predicted: true }, '1 minute', false],
    [{ code: 'FILE_CORRUPT' }, '1 minute', true],
    [{ code: 'FILE_CORRUPT', predicted: true }, '1 minute', false],
    [{ code: 'UPLOAD_TOO_LONG' }, '1 minute', false],
    [{ ...link, code: 'DOWNLOAD_PRIVATE' }, '1 minute', false],
  ]) {
    const what = JSON.stringify([over, age]);
    const id = await song(u, { status: 'failed', ...over });
    await debit(u, id);
    await ago(id, age);
    const r = await del(u, id);
    assert.equal(r.status, waits ? 409 : 200, what);
    if (!waits) continue;
    assert.equal(r.body.error_code, 'GIVING_BACK');
    assert.match(r.body.message, /giving this song back to your monthly songs\. Try again in a few minutes\.$/);
    assert.equal((await rowOf(id)).user_id, u.user_id, what);
    await pool.query('UPDATE job_allowance_debits SET restored_at = now(), allowance_restored = true, trial_restored = false WHERE job_id = $1', [id]);
    assert.equal((await del(u, id)).status, 200, `${what} once given back`);
  }
  assert.equal(await used(u), 3);
  // No debit row (a credit paid, or nothing was spent): nothing to wait for.
  assert.equal((await del(u, await song(u, { status: 'failed', code: 'INTERNAL_ERROR' }))).status, 200);
});

test('the give-back codes and windows are the song server\'s own', { skip }, () => {
  const py = (f) => readFileSync(join(WEB, `../worker/src/worker/${f}.py`), 'utf8');
  const tuple = (name) => [...py('job_failure').match(new RegExp(`^${name} = \\(([^)]*)\\)`, 'm'))[1].matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
  for (const name of ['OUR_FAULT_CODES', 'LINK_GIVEBACK_CODES', 'NEVER_REFUNDED_CODES']) assert.deepEqual([...server[name]], tuple(name), name);
  for (const name of ['ALLOWANCE_RETRY_WINDOW', 'LINK_GIVEBACK_RETRY_WINDOW']) assert.equal(server[name], py('reaper').match(new RegExp(`^${name} = "([^"]+)"`, 'm'))[1], name);
});

test('while its loops are being cut the song waits; once they are done it goes', { skip }, async () => {
  const u = await user();
  const id = await song(u);
  for (const status of ['queued', 'running']) {
    await pool.query('DELETE FROM loop_requests WHERE job_id = $1', [id]);
    await pool.query('INSERT INTO loop_requests (job_id, requested_by, status) VALUES ($1, $2, $3)', [id, u.user_id, status]);
    const r = await del(u, id);
    assert.equal(r.status, 409, status);
    assert.equal(r.body.message, 'Loops are being made from this song. Try again in a few minutes.');
    assert.deepEqual(await rowOf(id), KEPT(u));
  }
  await pool.query("UPDATE loop_requests SET status = 'done' WHERE job_id = $1", [id]);
  assert.equal((await del(u, id)).status, 200);
});

test('a loops request under way is waited for and seen; one that comes after the delete queues nothing', { skip }, async (t) => {
  const u = await user();
  const id = await song(u);
  await pool.query("INSERT INTO loops (id, job_id, stem, section_label, energy_class, start_sec, end_sec, start_bar, bar_count, r2_key, filename) VALUES (gen_random_uuid(), $1, 'bass', 'verse', 'mid', 0, 8, 1, 4, 'k', 'f.wav')", [id]);
  // 1. A POST has inserted its row but not committed: the delete must wait and then answer 409.
  const c = await pool.connect();
  t.after(() => c.release(true)); // also when an assertion fails: an open lock would hang the clean-up
  await c.query('BEGIN');
  await c.query('INSERT INTO loop_requests (job_id, requested_by) VALUES ($1, $2)', [id, u.user_id]);
  const waiting = del(u, id);
  await new Promise((r) => setTimeout(r, 300));
  await c.query('COMMIT');
  assert.equal((await waiting).status, 409);
  await pool.query('DELETE FROM loop_requests WHERE job_id = $1', [id]);
  // 2. The delete has the row while the POST, past its own check, is at its INSERT.
  await c.query('BEGIN');
  await c.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
  globalThis.__ldUser = u;
  const post = loops.POST(req(), { params: Promise.resolve({ id }) });
  await new Promise((r) => setTimeout(r, 300));
  await c.query('UPDATE jobs SET user_id = NULL, expires_at = created_at WHERE id = $1', [id]);
  await c.query('COMMIT');
  assert.equal((await post).status, 404);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM loop_requests WHERE job_id = $1', [id])).rows[0].n, 0);
});

test('a song past its end is not there to delete: the sweep keeps its library entry', { skip }, async () => {
  const u = await user();
  const id = await song(u);
  await pool.query("UPDATE jobs SET created_at = now() - interval '8 days', expires_at = now() - interval '7 days' WHERE id = $1", [id]);
  assert.equal((await del(u, id)).status, 404);
  assert.equal((await rowOf(id)).user_id, u.user_id);
});

test('in a set of the owner and in a bandmate\'s copy the song no longer plays or shows chords', { skip }, async () => {
  const u = await user();
  const mate = await user();
  const id = await song(u);
  const set = async (who, cols, vals) => {
    const l = (await pool.query("INSERT INTO set_lists (user_id, name) VALUES ($1, 'Gig') RETURNING id", [who.user_id])).rows[0].id;
    await pool.query(`INSERT INTO set_list_songs (set_list_id, source, title, position, ${cols}) VALUES ($1, 'upload', 'My song', 0, $2)`, [l, vals]);
    return l;
  };
  const graph = buildModuleGraph({
    name: 'library-delete-sets-pg',
    entries: ['lib/set-lists-server.ts'],
    overrides: { 'lib/db.ts': 'export const db = { query: (t, p) => globalThis.__ldPool.query(t, p) };' },
    packages: { '@sentry/nextjs': 'export const captureException = () => {}; export const captureMessage = () => {};' },
  });
  const { getSetList } = await import(graph.url('lib/set-lists-server.ts'));
  const mine = await set(u, 'job_id', id);
  const theirs = await set(mate, 'shared_job_id', id);
  assert.equal((await getSetList(u.user_id, mine)).items[0].state, 'ready');
  assert.equal((await getSetList(mate.user_id, theirs)).items[0].chart, true);
  assert.equal((await del(u, id)).status, 200);
  assert.notEqual((await getSetList(u.user_id, mine)).items[0].state, 'ready');
  assert.equal((await getSetList(mate.user_id, theirs)).items[0].chart, undefined);
});
