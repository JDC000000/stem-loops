// Set share links (migration 051) against a REAL Postgres: the owner routes, the public chord
// route and the set a visitor sees, plus the migration's own guarantees. Real module graph and
// real SQL; stubbed: getUser, Sentry, next/server, and the one R2 read (lib/r2.ts).
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true, as set-lists-pg does.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { DEMO_SETS, demoSetSongTitle, demoSetSongUrl } from '../src/lib/demo-sets.ts';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(WEB, '..', 'worker', 'migrations');
const require = createRequire(join(WEB, 'package.json'));

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

let pool, lists, songs, share, chords, server, rate;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 8 });
  globalThis.__sharePool = pool;
  const graph = buildModuleGraph({
    name: 'set-share-pg',
    entries: [
      'app/api/set-lists/route.ts', 'app/api/set-lists/[id]/songs/route.ts', 'app/api/set-lists/[id]/share/route.ts',
      'app/api/s/[token]/songs/[item]/chords/route.ts', 'lib/set-share-server.ts', 'lib/read-rate-limit.ts',
    ],
    overrides: {
      'lib/db.ts': `export const db = {
        query: (t, p) => { globalThis.__shareQueries = (globalThis.__shareQueries ?? 0) + 1; return globalThis.__sharePool.query(t, p); },
        tx: async (fn) => { const c = await globalThis.__sharePool.connect();
          try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
          catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } },
      };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__shareUser ?? null;',
      'lib/r2.ts': `export const readPlayChords = async (id) => { globalThis.__shareReads.push(id); return globalThis.__shareR2(id); };
        export const PLAY_CHORDS_MAX_BYTES = 2_000_000; export const r2 = { send: async () => ({}) };`,
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = () => {}; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body, headers: new Headers(init.headers ?? {}) }; } }
        export class NextRequest {}`,
    },
  });
  lists = await import(graph.url('app/api/set-lists/route.ts'));
  songs = await import(graph.url('app/api/set-lists/[id]/songs/route.ts'));
  share = await import(graph.url('app/api/set-lists/[id]/share/route.ts'));
  chords = await import(graph.url('app/api/s/[token]/songs/[item]/chords/route.ts'));
  server = await import(graph.url('lib/set-share-server.ts'));
  rate = await import(graph.url('lib/read-rate-limit.ts'));
}

const EMAIL_PREFIX = 'test-web-set-share-';
const made = [];
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.set_lists WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like} OR id = ANY($1::uuid[])`, [made]);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.end();
});

const CHORD_FILE = {
  segments: [
    { start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9, secret_extra: 'drop-me' },
    { start_sec: 2, end_sec: 4, label: 'F:maj', confidence: 1 },
    { start_sec: 'x', end_sec: 5, label: 'G:maj' },
    { start_sec: 4, end_sec: 5, label: '' },
    { start_sec: 5, end_sec: 6, label: 'x'.repeat(41) },
  ],
  provider: 'klangio', provider_version: 'v9', source_key: 'jobs/secret/x',
};
beforeEach(() => {
  globalThis.__shareUser = null;
  globalThis.__shareReads = [];
  globalThis.__shareR2 = async () => CHORD_FILE;
  rate?._resetJobReadWindows();
});

const HOST = 'stem-loops.com';
const req = (body, headers = {}) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '203.0.113.7', ...headers }),
  json: async () => body,
});
const as = (u) => { globalThis.__shareUser = u; };
const ctx = (id) => ({ params: Promise.resolve({ id }) });

async function user() {
  const id = randomUUID();
  const email = `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`;
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  return { user_id: id, email };
}
async function job(owner, { url = null, status = 'done', title = 'A song' } = {}) {
  const id = randomUUID();
  made.push(id);
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status,
                       client_ip_hash, client_fingerprint, user_id, title, musical_key)
     VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, $5, 'set-share', '', $6, $7, 'A minor')`,
    [id, url, url ? 'youtube' : 'upload', url ? null : `uploads/${id}`, status, owner.user_id, title],
  );
  return id;
}
async function set(u, name, jobs) {
  as(u);
  const id = (await lists.POST(req({ name }))).body.list.id;
  const itemIds = [];
  for (const j of jobs) itemIds.push((await songs.POST(req({ job_id: j }), ctx(id))).body.item_id);
  return { id, items: itemIds };
}
async function turnOn(u, id) {
  as(u);
  const r = await share.POST(req(), ctx(id));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  as(null);
  return r.body.share.path.slice('/s/'.length);
}
/** The public route, signed out. */
const read = (token, item, headers) => chords.GET(req(undefined, headers), { params: Promise.resolve({ token, item }) });
const NOT_FOUND = { error_code: 'NOT_FOUND', message: 'Not found.' };

// ── owner routes ───────────────────────────────────────────────────────────

test('owner: off at first; on gives one link however often it is asked; off then on gives a NEW one', { skip }, async () => {
  const a = await user();
  const s = await set(a, 'JAMS', [await job(a)]);
  as(a);
  assert.deepEqual((await share.GET(req(), ctx(s.id))).body, { share: null });
  const [x, y] = await Promise.all([share.POST(req(), ctx(s.id)), share.POST(req(), ctx(s.id))]);
  assert.deepEqual([x.status, y.status], [200, 200]);
  assert.match(x.body.share.path, /^\/s\/[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(y.body, x.body, 'two taps at once get the same link');
  assert.deepEqual((await share.GET(req(), ctx(s.id))).body, x.body);
  assert.equal(x.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await share.DELETE(req(), ctx(s.id))).body, { share: null });
  assert.deepEqual((await share.GET(req(), ctx(s.id))).body, { share: null });
  assert.equal((await share.DELETE(req(), ctx(s.id))).status, 200, 'turning it off twice is fine');
  const again = await turnOn(a, s.id);
  assert.notEqual(`/s/${again}`, x.body.share.path);
  assert.equal(await server.getSharedSet(x.body.share.path.slice(3)), null, 'the old link stays dead');
  assert.ok(await server.getSharedSet(again));
});

test('owner routes: signed out 401, another account 404, the Demo set 404, cross-origin writes 403; nothing changes', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'JAMS', [await job(a)]);
  const token = await turnOn(a, s.id);
  const all = async (id) => [(await share.GET(req(), ctx(id))).status, (await share.POST(req(), ctx(id))).status, (await share.DELETE(req(), ctx(id))).status];
  as(null);
  assert.deepEqual(await all(s.id), [401, 401, 401]);
  as(b);
  assert.deepEqual(await all(s.id), [404, 404, 404]);
  assert.deepEqual(await all('demo'), [404, 404, 404]);
  assert.deepEqual(await all(randomUUID()), [404, 404, 404]);
  as(a);
  const evil = { origin: 'https://evil.example' };
  assert.equal((await share.POST(req(undefined, evil), ctx(s.id))).status, 403);
  assert.equal((await share.DELETE(req(undefined, evil), ctx(s.id))).status, 403);
  assert.ok(await server.getSharedSet(token), 'still live');
});

// ── the public side ────────────────────────────────────────────────────────

test('visitor: the set name, songs in order and chords, signed out; no secret in any response', { skip }, async () => {
  const a = await user();
  const URL_ = 'https://www.youtube.com/watch?v=ddddddddddd';
  const link = await job(a, { url: URL_, title: 'Wonderwall' });
  const upload = await job(a, { title: 'my take' });
  const s = await set(a, 'Friday gig', [link, upload]);
  await pool.query(
    `INSERT INTO loops (id, job_id, stem, section_label, energy_class, start_sec, end_sec, start_bar, bar_count, bpm, r2_key, filename)
     VALUES (gen_random_uuid(), $1, 'drums', 'verse', 'mid', 0, 8, 0, 4, 120, 'jobs/secret/loop.wav', 'loop.wav')`,
    [link],
  );
  const token = await turnOn(a, s.id);
  const shared = await server.getSharedSet(token);
  assert.deepEqual(shared, {
    name: 'Friday gig',
    full: false,
    songs: [
      { item_id: s.items[0], title: 'Wonderwall', available: true },
      { item_id: s.items[1], title: 'my take', available: true },
    ],
  });
  const r = await read(token, s.items[0]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['available', 'beat_grid', 'musical_key', 'sections', 'segments']);
  assert.deepEqual(r.body.segments, [
    { start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9 },
    { start_sec: 2, end_sec: 4, label: 'F:maj', confidence: 1 },
  ]);
  assert.equal(r.body.musical_key, 'A minor');
  assert.equal(r.body.beat_grid.beatSec, 0.5);
  const up = await read(token, s.items[1].toUpperCase());
  assert.equal(up.body.available, true, 'an uploaded song too');
  assert.deepEqual(globalThis.__shareReads, [link, upload], 'only these two chord files were read');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  const text = JSON.stringify([shared, r.body, up.body]);
  for (const secret of [link, upload, a.user_id, a.email, s.id, URL_, 'ddddddddddd', 'jobs/', 'uploads/', 'http', 'loop.wav', 'klangio', 'drop-me']) {
    assert.ok(!text.includes(secret), `a public response contains ${secret}`);
  }
});

test("the chart has the player's part names; without any it falls back to the loops; nothing else of the event leaves", { skip }, async () => {
  const a = await user();
  const song = await job(a, { title: 'Parts' });
  const s = await set(a, 'Named', [song]);
  await pool.query(
    `INSERT INTO loops (id, job_id, stem, section_label, energy_class, start_sec, end_sec, start_bar, bar_count, bpm, r2_key, filename)
     VALUES (gen_random_uuid(), $1, 'drums', 'verse', 'mid', 0, 8, 0, 4, 120, 'k', 'f')`,
    [song],
  );
  const token = await turnOn(a, s.id);
  const sections = async () => (await read(token, s.items[0])).body.sections.map((x) => [x.startSec, x.endSec, x.label, x.confidence]);
  const loopsOnly = await sections();
  const event = (stage, detail, ago) => pool.query(
    `INSERT INTO job_events (job_id, stage, phase, detail, created_at) VALUES ($1, $2, 'completed', $3, now() - $4 * interval '1 minute')`,
    [song, stage, detail, ago],
  );
  const parts = (label) => [{ start_sec: 0, end_sec: 10, label: 'intro', confidence: 0.9 }, { start_sec: 10, end_sec: 30, label, confidence: 0.4 }];
  await event('separating', { cost_usd: 9.87 }, 9);
  await event('extracting', { cost_usd: 9.87, song_parts: parts('bridge') }, 8);
  assert.deepEqual(await sections(), [[0, 10, 'intro', 0.9], [10, 30, 'bridge', 0.4]]);
  assert.ok(!JSON.stringify((await read(token, s.items[0])).body).includes('cost'));
  await event('extracting', { song_parts: parts('solo') }, 7);
  assert.deepEqual((await sections())[1], [10, 30, 'solo', 0.4], 'a re-run replaces them');
  await event('extracting', { song_parts: 'junk' }, 6);
  assert.deepEqual(await sections(), loopsOnly);
});

test('revoked, unknown and malformed tokens, and an item of another set, are all the same 404', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'One', [await job(a)]);
  const other = await set(a, 'Two', [await job(a)]);
  const theirs = await set(b, 'Theirs', [await job(b)]);
  const token = await turnOn(a, s.id);
  await turnOn(b, theirs.id);
  assert.equal((await read(token, s.items[0])).status, 200);
  globalThis.__shareReads = [];
  const bad = [
    [token, other.items[0]], [token, theirs.items[0]], [token, randomUUID()], [token, 'nope'],
    ['A'.repeat(32), s.items[0]], ['short', s.items[0]], [`${token}\n`, s.items[0]], [`${token}'`, s.items[0]], [undefined, s.items[0]],
  ];
  // A job id is not an item id.
  bad.push([token, (await pool.query('SELECT job_id FROM set_list_songs WHERE item_id = $1', [s.items[0]])).rows[0].job_id]);
  for (const [t, i] of bad) {
    const r = await read(t, i);
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND], `${t} ${i}`);
  }
  as(a);
  await share.DELETE(req(), ctx(s.id));
  const r = await read(token, s.items[0]);
  assert.deepEqual([r.status, r.body], [404, NOT_FOUND]);
  assert.equal(await server.getSharedSet(token), null);
  assert.deepEqual(globalThis.__shareReads, [], 'no chord file was read for any of them');
});

test('a purged, failed or chordless song says unavailable; an R2 fault is a 500, not "unavailable"', { skip }, async () => {
  const a = await user();
  const purged = await job(a, { title: 'Purged' });
  const failed = await job(a, { title: 'Failed' });
  const ok = await job(a, { title: 'Fine' });
  const s = await set(a, 'Mixed', [purged, failed, ok]);
  await pool.query('DELETE FROM jobs WHERE id = $1', [purged]);
  await pool.query(`UPDATE jobs SET status = 'failed', error_code = 'INTERNAL_ERROR' WHERE id = $1`, [failed]);
  const token = await turnOn(a, s.id);
  assert.deepEqual((await server.getSharedSet(token)).songs.map((x) => [x.title, x.available]), [['Purged', false], ['Failed', false], ['Fine', true]]);
  for (const i of [0, 1]) assert.deepEqual((await read(token, s.items[i])).body, { available: false });
  assert.deepEqual(globalThis.__shareReads, []);
  for (const file of [null, { status: 'unavailable', reason: 'too_long' }, { segments: [] }, 'junk']) {
    globalThis.__shareR2 = async () => file;
    const r = await read(token, s.items[2]);
    assert.deepEqual([r.status, r.body], [200, { available: false }], JSON.stringify(file));
  }
  globalThis.__shareR2 = async () => { throw new Error('r2 down'); };
  const r = await read(token, s.items[2]);
  assert.deepEqual([r.status, r.body.error_code], [500, 'INTERNAL_ERROR']);
});

test('a link item never resolves to another account’s song of the same URL', { skip }, async () => {
  const a = await user();
  const b = await user();
  const url = 'https://www.youtube.com/watch?v=eeeeeeeeeee';
  const mine = await job(a, { url });
  const s = await set(a, 'Mine', [mine]);
  await job(b, { url });
  await pool.query('DELETE FROM jobs WHERE id = $1', [mine]);
  const token = await turnOn(a, s.id);
  assert.deepEqual((await read(token, s.items[0])).body, { available: false });
});

test('chords are read only from a song that is the sharer’s own or a demo song, asked again right before the read', { skip }, async () => {
  const a = await user();
  const b = await user();
  const id = await job(a, { title: 'Mine' });
  const s = await set(a, 'Whose song', [id]);
  const token = await turnOn(a, s.id);
  // The song changes hands after the set was read and before its chords are.
  const real = globalThis.__sharePool;
  const change = async (owner, demo) => {
    await pool.query('UPDATE jobs SET user_id = $2, is_demo = false WHERE id = $1', [id, a.user_id]);
    globalThis.__shareReads = [];
    let seen = 0;
    globalThis.__sharePool = { query: async (t, p) => {
      if (/SELECT musical_key FROM jobs/.test(t)) {
        seen += 1;
        await pool.query('UPDATE jobs SET user_id = $2, is_demo = $3 WHERE id = $1', [id, owner.user_id, demo]);
      }
      return real.query(t, p);
    } };
    try {
      const r = await read(token, s.items[0]);
      assert.deepEqual([r.status, seen], [200, 1]);
      return [r.body.available, globalThis.__shareReads];
    } finally {
      globalThis.__sharePool = real;
    }
  };
  assert.deepEqual(await change(a, false), [true, [id]], 'their own');
  assert.deepEqual(await change(b, false), [false, []], 'another account’s: nothing is read');
  assert.deepEqual(await change(b, true), [true, [id]], 'a demo song is everyone’s');
});

test('too many reads from one address: 429 with Retry-After, before any database work', { skip }, async () => {
  for (let i = 0; i < rate.DEFAULT_JOB_READ_RATE_LIMIT; i += 1) await read('bad', 'bad');
  globalThis.__shareQueries = 0;
  const r = await read('A'.repeat(32), randomUUID());
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal(globalThis.__shareQueries, 0);
  assert.equal((await read('bad', 'bad', { 'x-forwarded-for': '203.0.113.8' })).status, 404, 'another address is not held up');
});

// ── the migration ──────────────────────────────────────────────────────────

test('DB: RLS on, anon/authenticated hold nothing, token shape and one-live-link are enforced', { skip }, async () => {
  for (const t of ['set_list_shares', 'set_list_share_members']) {
    assert.equal((await pool.query('SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass', [`public.${t}`])).rows[0].relrowsecurity, true, t);
    for (const role of ['anon', 'authenticated']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        assert.equal((await pool.query('SELECT has_table_privilege($1, $2, $3) AS g', [role, `public.${t}`, priv])).rows[0].g, false, `${role} ${priv} ${t}`);
      }
      assert.equal((await pool.query(`SELECT has_function_privilege($1, 'public.delete_share_members_for_tombstoned_user()', 'EXECUTE') AS g`, [role])).rows[0].g, false);
    }
    assert.equal((await pool.query(`SELECT has_table_privilege('stemloops_app', $1, 'SELECT, INSERT, UPDATE, DELETE') AS g`, [`public.${t}`])).rows[0].g, true);
  }
  const a = await user();
  const s = await set(a, 'Shape', []);
  const ins = (token) => pool.query('INSERT INTO set_list_shares (set_list_id, token) VALUES ($1, $2)', [s.id, token]);
  for (const bad of ['', 'a'.repeat(31), 'a'.repeat(33), `${'a'.repeat(31)}/`, `${'a'.repeat(32)}\n`]) await assert.rejects(ins(bad), { code: '23514' }, JSON.stringify(bad));
  const mk = () => randomUUID().replaceAll('-', '');
  await ins(mk());
  await assert.rejects(ins(mk()), { code: '23505', constraint: 'set_list_shares_one_live' });
});

test('DB: a tombstoned account loses its links (via 044) and its memberships; a deleted copy leaves the membership', { skip }, async () => {
  const owner = await user();
  const mate = await user();
  const s = await set(owner, 'Band', [await job(owner)]);
  const copy = await set(mate, 'Band copy', []);
  const token = await turnOn(owner, s.id);
  const shareId = (await pool.query('SELECT id FROM set_list_shares WHERE token = $1', [token])).rows[0].id;
  const join_ = (u, c) => pool.query('INSERT INTO set_list_share_members (share_id, user_id, copied_set_list_id) VALUES ($1, $2, $3)', [shareId, u.user_id, c]);
  await join_(mate, copy.id);
  await assert.rejects(join_(mate, null), { code: '23505' });
  const members = async () => (await pool.query('SELECT copied_set_list_id FROM set_list_share_members WHERE share_id = $1', [shareId])).rows;
  await pool.query('DELETE FROM set_lists WHERE id = $1', [copy.id]);
  assert.deepEqual(await members(), [{ copied_set_list_id: null }]);
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [mate.user_id]);
  assert.deepEqual(await members(), []);
  assert.ok(await server.getSharedSet(token), 'the owner’s link is untouched by a bandmate leaving');
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [owner.user_id]);
  assert.equal(await server.getSharedSet(token), null);
  assert.equal((await pool.query('SELECT 1 FROM set_list_shares WHERE id = $1', [shareId])).rowCount, 0);
});

test('a deleted owner\u2019s link is dead even if their set is still there', { skip }, async () => {
  const a = await user();
  // 044's trigger deletes a person's sets when the account is deleted; a set written after that
  // moment survives it. This pins the read's own guard, with the trigger left on: switching it off
  // is database-wide and other test files run at the same time.
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [a.user_id]);
  const s = await set(a, 'Left behind', [await job(a)]);
  const token = await turnOn(a, s.id);
  assert.equal((await pool.query('SELECT 1 FROM set_lists WHERE id = $1', [s.id])).rowCount, 1, 'the test needs the set to survive');
  assert.equal(await server.getSharedSet(token), null);
  assert.deepEqual((await read(token, s.items[0])).body, NOT_FOUND);
});

test('DB: a copied item can point at the owner\u2019s song, and lets go when that song is deleted', { skip }, async () => {
  const owner = await user();
  const mate = await user();
  const j = await job(owner);
  const copy = await set(mate, 'Copy', []);
  const item = (await pool.query(
    `INSERT INTO set_list_songs (set_list_id, source, title, position, shared_job_id) VALUES ($1, 'upload', 'Theirs', 0, $2) RETURNING item_id`, [copy.id, j],
  )).rows[0].item_id;
  await pool.query('DELETE FROM jobs WHERE id = $1', [j]);
  assert.deepEqual((await pool.query('SELECT shared_job_id FROM set_list_songs WHERE item_id = $1', [item])).rows, [{ shared_job_id: null }]);
});

test('migration 051: up, up again, down, up again, in a throwaway database', { skip }, async () => {
  const name = `set_share_${randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE DATABASE ${name}`);
  const { Client } = require('pg');
  const u = new URL(DB_URL);
  u.pathname = `/${name}`;
  const c = new Client({ connectionString: u.href });
  await c.connect();
  try {
    await c.query(`CREATE TABLE users (id uuid PRIMARY KEY, deleted_at timestamptz);
                   CREATE TABLE set_lists (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id));
                   CREATE TABLE jobs (id uuid PRIMARY KEY);
                   CREATE TABLE set_list_songs (item_id uuid PRIMARY KEY);
                   CREATE TABLE _migrations (filename text PRIMARY KEY);`);
    const up = readFileSync(join(MIG, '051_v3_set_list_shares.sql'), 'utf8');
    const down = readFileSync(join(MIG, 'down/051_v3_set_list_shares_down.sql'), 'utf8');
    const state = async () => (await c.query(
      `SELECT (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'set_list_share%') AS tables,
              (SELECT count(*)::int FROM pg_policies WHERE tablename LIKE 'set_list_share%' AND policyname = 'stemloops_app_all') AS policies,
              (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'users_tombstone_delete_share_members') AS triggers,
              (SELECT count(*)::int FROM pg_proc WHERE proname = 'delete_share_members_for_tombstoned_user') AS functions,
              (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'set_list_songs' AND column_name = 'shared_job_id') AS columns,
              (SELECT count(*)::int FROM _migrations) AS ledger`)).rows[0];
    const on = { tables: 2, policies: 2, triggers: 1, functions: 1, columns: 1, ledger: 1 };
    await c.query(up);
    await c.query(`INSERT INTO _migrations VALUES ('051_v3_set_list_shares.sql')`);
    assert.deepEqual(await state(), on);
    await c.query(up);
    assert.deepEqual(await state(), on);
    await c.query(down);
    assert.deepEqual(await state(), { tables: 0, policies: 0, triggers: 0, functions: 0, columns: 0, ledger: 0 });
    await c.query(up);
    assert.deepEqual(await state(), { ...on, ledger: 0 });
  } finally {
    await c.end();
    await pool.query(`DROP DATABASE ${name}`);
  }
});

test('a shared set is "demo" only when every song has a demo song’s link AND name; no link leaves (#1039)', { skip }, async () => {
  const [one, two] = DEMO_SETS[0].songs;
  const real = (song) => ({ url: demoSetSongUrl(song), title: demoSetSongTitle(song) });
  const ask = async (...items) => {
    const a = await user();
    const jobs = [];
    for (const it of items) jobs.push(await job(a, it));
    const shared = await server.getSharedSet(await turnOn(a, (await set(a, 'Jazz set', jobs)).id));
    assert.equal(shared.songs.length, items.length);
    assert.doesNotMatch(JSON.stringify(shared), /youtube|KJEzFvXx3Xw/);
    return shared.demo;
  };
  assert.equal(await ask(real(one), real(two)), true);
  assert.equal(await ask(real(one), { url: 'https://www.youtube.com/watch?v=ddddddddddd', title: 'Mine' }), undefined, 'one song of their own');
  assert.equal(await ask({ ...real(one), title: 'So What' }), undefined, 'the link under another name counts');
  assert.equal(await ask({ ...real(one), url: demoSetSongUrl(two) }), undefined, 'the name of one, the link of another');
  assert.equal(await ask({ ...real(one), url: null }), undefined, 'an upload with the name');
  assert.equal(await ask(real(one), { ...real(two), url: null }), undefined, 'one demo song and an upload with a demo name');
  assert.equal(await ask(), undefined, 'no songs');
  // The links cannot be read: the set still opens, without the word "demo".
  const query = pool.query;
  let refused = 0;
  pool.query = function (text, ...rest) {
    if (/youtube_url AS url FROM public\.set_list_songs/.test(text)) {
      refused += 1;
      return Promise.reject(new Error('no answer'));
    }
    return query.call(this, text, ...rest);
  };
  try {
    assert.equal(await ask(real(one), real(two)), undefined);
    assert.equal(refused, 1);
  } finally {
    pool.query = query;
  }
});
