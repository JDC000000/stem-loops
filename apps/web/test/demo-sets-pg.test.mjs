// The four demo sets (lib/demo-sets.ts) against a REAL Postgres: POST /api/demo-sets/:slug and what
// the copy then does through the set-list routes, with the real module graph and real SQL. The
// routes' pool runs as stemloops_app, the web's role on production. Stubbed: getUser, Sentry,
// next/server, R2. Job creation runs its real gates.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true, as set-lists-pg does.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { DEMO_SETS, DEMO_SET_COPY, DEMO_SONG_LIMIT_MSG, demoSetSongTitle, demoSetSongUrl } from '../src/lib/demo-sets.ts';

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

let pool, appPool, m;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 4 });
  appPool = new Pool({ connectionString: DB_URL, max: 8, options: '-c role=stemloops_app' });
  globalThis.__demoSetPool = appPool;
  process.env.ALLOW_YOUTUBE_INPUT = 'true';
  process.env.ADMISSION_MAX_IN_FLIGHT = '100000'; // other suites' queued jobs share this database
  const entries = {
    open: 'app/api/demo-sets/[slug]/route.ts', lists: 'app/api/set-lists/route.ts', list: 'app/api/set-lists/[id]/route.ts',
    chords: 'app/api/set-lists/[id]/items/[item]/chords/route.ts', audio: 'app/api/set-lists/[id]/items/[item]/audio/route.ts',
    share: 'app/api/set-lists/[id]/share/route.ts', join: 'app/api/s/[token]/join/route.ts', retry: 'app/api/jobs/[id]/retry/route.ts', rate: 'lib/read-rate-limit.ts', ent: 'lib/billing/entitlements.ts',
  };
  const graph = buildModuleGraph({
    name: 'demo-sets-pg',
    entries: Object.values(entries),
    overrides: {
      'lib/db.ts': `
        export const db = {
          query: async (t, p) => { globalThis.__demoSetSql.push(String(t)); return globalThis.__demoSetPool.query(t, p); },
          tx: async (fn) => { const c = await globalThis.__demoSetPool.connect();
            const client = { query: async (t, p) => { globalThis.__demoSetSql.push(String(t)); return c.query(t, p); } };
            try { await c.query('BEGIN'); const r = await fn(client); await c.query('COMMIT'); return r; }
            catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } },
        };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__demoSetUser ?? null; export const deleteAuthUser = async () => {};',
      'lib/r2.ts': `const signed = async () => 'https://r2.example/signed';
        export const readPlayChords = async () => ({ segments: [{ start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9 }], provider: 'klangio' });
        export const mintSignedUrl = signed; export const mintPlayChordsSignedUrl = signed; export const PLAY_CHORDS_SIGNED_URL_TTL_SEC = 300;
        export const PLAY_CHORDS_MAX_BYTES = 2_000_000; // no kept chords here: kept-chords-pg.test.mjs
        export const r2 = { send: async (c) => { if (c.input.Key?.startsWith('set-chords/')) throw Object.assign(new Error('none'), { name: 'NoSuchKey' }); return { Contents: [] }; } };`,
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = (e) => { globalThis.__demoSetErrors.push(e); }; export const captureMessage = (...a) => { globalThis.__demoSetMessages.push(a); };',
      'next/server': `export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body, headers: new Headers(init.headers ?? {}) }; } }
        export class NextRequest {}`,
    },
  });
  m = {};
  for (const [k, rel] of Object.entries(entries)) m[k] = await import(graph.url(rel));
}

const EMAIL_PREFIX = 'test-web-demo-sets-';
const wipe = async () => {
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.set_lists WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
};
after(async () => {
  if (!pool) return;
  await wipe();
  await appPool.end();
  await pool.end();
});

const HOST = 'stem-loops.com';
let ip = 0;
const req = (body, headers = {}) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.20.${(ip >> 8) & 255}.${ip++ & 255}`, ...headers }),
  json: async () => body,
  nextUrl: new URL(`https://${HOST}/api/x`),
  url: `https://${HOST}/api/x`,
});
const ctx = (params) => ({ params: Promise.resolve(params) });
const as = (u) => { globalThis.__demoSetUser = u; };
const [JAZZ, ROCK] = DEMO_SETS;
const rows = async (sql, p) => (await pool.query(sql, p)).rows;

async function user() {
  const id = randomUUID();
  const email = `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`;
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  return { user_id: id, email };
}
async function job(owner, url, { status = 'done', age = 0, chords = 'ok' } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status,
                       client_ip_hash, client_fingerprint, user_id, title, musical_key, created_at, expires_at)
     VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, $5, 'demo-sets', '', $6, 'A song', 'A minor',
             now() - make_interval(hours => $7), now() - make_interval(hours => $7) + interval '24 hours')`,
    [id, url, url ? 'youtube' : 'upload', url ? null : `uploads/${id}`, status, owner.user_id, age],
  );
  // A later stage, as every finished song has: its event says nothing of chords.
  if (status === 'done') await pool.query(`INSERT INTO job_events (job_id, stage, phase, detail, created_at) VALUES ($1, 'uploading', 'completed', '{"stems":{}}', now() + interval '1 second')`, [id]);
  if (status === 'done' && chords) {
    await pool.query(`INSERT INTO job_events (job_id, stage, phase, detail) VALUES ($1, 'extracting', 'completed', jsonb_build_object('chords', $2::text))`, [id, chords]);
  }
  return id;
}
/** The account in DEMO_SET_OWNER_ID, with a song made from each of the set's links. */
let host;
async function hosted(set, skipAt = []) {
  const ids = [];
  for (const [i, s] of set.songs.entries()) ids.push(skipAt.includes(i) ? null : await job(host, demoSetSongUrl(s)));
  return ids;
}
const open = (u, slug) => { as(u); return m.open.POST(req(), ctx({ slug })); };
const view = async (u, id) => { as(u); return (await m.list.GET(req(), ctx({ id }))).body.list; };
const charts = async (id) => (await rows('SELECT shared_job_id::text AS j FROM set_list_songs WHERE set_list_id = $1 ORDER BY position', [id])).map((r) => r.j);

const made = async (u) => (await rows('SELECT youtube_url AS u FROM jobs WHERE user_id = $1 ORDER BY created_at', [u.user_id])).map((r) => r.u);
/** Everything a song can cost: monthly songs, trial songs, the record a give-back reads, a "too fast" mark. */
const spent = async (u) => (await rows(
  `SELECT (SELECT COALESCE(max(jobs_used), 0)::int FROM entitlements WHERE user_id = $1) AS used,
          (SELECT COALESCE(max(songs_used), 0)::int FROM trial_grants WHERE user_id = $1) AS trial,
          (SELECT count(*)::int FROM job_allowance_debits WHERE user_id = $1) AS debits,
          (SELECT count(*)::int FROM usage_events WHERE user_id = $1 AND kind = 'job_start_attempt') AS starts`, [u.user_id]))[0];
const NOTHING = { used: 0, trial: 0, debits: 0, starts: 0 };
const play = async (u, id, n) => { const { item_id: item } = (await view(u, id)).items[n]; return m.audio.POST(req(), ctx({ id, item })); };
const end = (u, status = 'failed') => pool.query('UPDATE jobs SET status = $2 WHERE user_id = $1', [u.user_id, status]);

beforeEach(async () => {
  globalThis.__demoSetUser = null;
  globalThis.__demoSetSql = [];
  globalThis.__demoSetErrors = [];
  globalThis.__demoSetMessages = [];
  m?.rate._resetJobReadWindows();
  m?.ent._resetEntitlementCacheForTests();
  if (!pool) return;
  await wipe();
  host = await user();
  process.env.DEMO_SET_OWNER_ID = `${host.user_id}\n`; // as it can be pasted
});

test('opening a set makes the caller’s own copy: three songs in order, chords now, song 1 on its way', { skip }, async () => {
  const ids = await hosted(JAZZ);
  const u = await user();
  const r = await open(u, 'jazz');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['added', 'set']);
  assert.deepEqual([r.body.added, r.body.set.name], [true, 'Jazz set']);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  const list = await view(u, r.body.set.id);
  assert.equal(list.from_share, true, 'it opens in the view that shows chords first');
  assert.deepEqual(list.items.map((it) => [it.position, it.title, it.source, it.state, it.job_id, it.chart]),
    JAZZ.songs.map((s, i) => [i, demoSetSongTitle(s), 'link', i ? 'expired' : 'processing', i ? null : list.items[0].job_id, true]), 'chords on all three, the one being made too');
  assert.deepEqual(await charts(list.id), ids);
  assert.deepEqual(await rows('SELECT youtube_url AS u, video_id AS v FROM set_list_songs WHERE set_list_id = $1 ORDER BY position', [list.id]),
    JAZZ.songs.map((s) => ({ u: demoSetSongUrl(s), v: s.videoId })));
  assert.deepEqual(await made(u), [demoSetSongUrl(JAZZ.songs[0])]);
  assert.deepEqual(await spent(u), NOTHING);
  const c = await m.chords.GET(req(), ctx({ id: list.id, item: list.items[0].item_id }));
  assert.deepEqual([c.status, c.body.available, c.body.segments[0].label], [200, true, 'A:min']);
});

test('Play along makes the song in the caller’s account, and only that one, and it counts toward nothing', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  const item = (await view(u, id)).items[1];
  const r = await m.audio.POST(req(), ctx({ id, item: item.item_id }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(await made(u), [demoSetSongUrl(JAZZ.songs[0]), demoSetSongUrl(JAZZ.songs[1])]);
  assert.deepEqual((await view(u, id)).items.map((it) => [it.state, it.job_id === r.body.id]), [['processing', false], ['processing', true], ['expired', false]]);
  assert.deepEqual(await spent(u), NOTHING);
});

test('a second tap opens the same copy, renamed or not; two at once make one', { skip }, async () => {
  await hosted(JAZZ);
  await hosted(ROCK);
  const u = await user();
  as(u);
  const both = await Promise.all([m.open.POST(req(), ctx({ slug: 'jazz' })), m.open.POST(req(), ctx({ slug: 'jazz' }))]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
  assert.equal(both[0].body.set.id, both[1].body.set.id);
  const { id } = both[0].body.set;
  await pool.query(`UPDATE set_lists SET name = 'Tuesday' WHERE id = $1`, [id]);
  const again = await open(u, 'jazz');
  assert.deepEqual([again.status, again.body], [200, { set: { id, name: 'Tuesday' }, added: false }]);
  // Another set, and another person, get their own.
  assert.equal((await open(u, 'rock')).status, 201);
  const other = await open(await user(), 'jazz');
  assert.equal(other.status, 201);
  assert.notEqual(other.body.set.id, id);
});

test('a copy with a song taken out is not "the set": the card makes a whole one, under a free name', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const first = (await open(u, 'jazz')).body.set;
  await pool.query('DELETE FROM set_list_songs WHERE set_list_id = $1 AND position = 2', [first.id]);
  const r = await open(u, 'jazz');
  assert.deepEqual([r.status, r.body.set.name], [201, 'Jazz set (2)']);
  assert.equal((await view(u, r.body.set.id)).items.length, 3);
});

test('a list the caller made from the same three links is opened as it is, not turned into a copy', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Mine') RETURNING id::text AS id`, [u.user_id]))[0];
  for (const [i, s] of JAZZ.songs.entries()) {
    await pool.query(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, job_id, title, position) VALUES ($1, 'link', $2, $3, $4, $5)`,
      [id, demoSetSongUrl(s), await job(u, demoSetSongUrl(s)), demoSetSongTitle(s), i]); // even under the same names
  }
  assert.deepEqual((await open(u, 'jazz')).body, { set: { id, name: 'Mine' }, added: false });
  assert.deepEqual(await charts(id), [null, null, null]);
  assert.equal((await view(u, id)).from_share, undefined);
});

test('a list the caller made from the same three links stays an ordinary list after its songs are swept or made again', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Mine') RETURNING id::text AS id`, [u.user_id]))[0];
  for (const [i, s] of JAZZ.songs.entries()) {
    const j = await job(u, demoSetSongUrl(s));
    await pool.query(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, job_id, title, position) VALUES ($1, 'link', $2, $3, 'A song', $4)`,
      [id, demoSetSongUrl(s), j, i]);
    await pool.query('DELETE FROM jobs WHERE id = $1', [j]); // the retention sweep: job_id turns NULL
    if (i === 0) await job(u, demoSetSongUrl(s)); // pasted again: the item plays it by its link, job_id stays NULL
  }
  assert.deepEqual((await open(u, 'jazz')).body, { set: { id, name: 'Mine' }, added: false });
  assert.deepEqual(await charts(id), [null, null, null]);
  assert.equal((await view(u, id)).from_share, undefined);
});

test('a bandmate copy holding the three links keeps the chords it came with', { skip }, async () => {
  await hosted(JAZZ);
  const mate = await user();
  const u = await user();
  const { id } = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Band') RETURNING id::text AS id`, [u.user_id]))[0];
  const theirs = [];
  for (const [i, s] of JAZZ.songs.entries()) {
    theirs.push(await job(mate, demoSetSongUrl(s)));
    await pool.query(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position, shared_job_id) VALUES ($1, 'link', $2, 'A song', $3, $4)`,
      [id, demoSetSongUrl(s), i, theirs[i]]);
  }
  await open(u, 'jazz');
  assert.deepEqual(await charts(id), theirs);
});

test('a bandmate’s copy of a shared demo set keeps the sharer’s chords; the card gives the bandmate a set of their own', { skip }, async () => {
  const ours = await hosted(JAZZ);
  const sharer = await user();
  const { id } = (await open(sharer, 'jazz')).body.set;
  const theirs = [];
  for (const s of JAZZ.songs) theirs.push(await job(sharer, demoSetSongUrl(s))); // Ready in the sharer's set
  as(sharer);
  assert.equal((await m.share.POST(req({}), ctx({ id }))).status, 200);
  const { token } = (await rows('SELECT token FROM set_list_shares WHERE set_list_id = $1 AND revoked_at IS NULL', [id]))[0];
  const mate = await user();
  as(mate);
  const copy = (await m.join.POST(req({}), ctx({ token }))).body.set.id;
  assert.deepEqual(await charts(copy), theirs);
  const r = await open(mate, 'jazz');
  assert.deepEqual(await charts(copy), theirs, 'the bandmate copy is left as it came');
  assert.equal(r.status, 201);
  assert.notEqual(r.body.set.id, copy);
  assert.deepEqual(await charts(r.body.set.id), ours);
  // The shared set and its membership gone, the copy may be found again: chords that still work stay.
  await pool.query('DELETE FROM set_list_share_members WHERE copied_set_list_id = $1', [copy]);
  await pool.query('DELETE FROM set_lists WHERE id = $1', [r.body.set.id]);
  assert.equal((await open(mate, 'jazz')).body.set.id, copy);
  assert.deepEqual(await charts(copy), theirs);
});

test('a finished song without chords, or with no word on them, opens no set and replaces no chords', { skip }, async () => {
  const first = demoSetSongUrl(JAZZ.songs[0]);
  await hosted(JAZZ, [0]);
  const u = await user();
  for (const chords of ['unavailable', null]) {
    await job(host, first, { chords, age: 2 });
    assert.equal((await open(u, 'jazz')).status, 503, `marker ${chords}`);
  }
  const good = await job(host, first, { age: 1 });
  const { id } = (await open(u, 'jazz')).body.set;
  await job(host, first, { chords: 'unavailable' });
  await open(u, 'jazz');
  assert.equal((await charts(id))[0], good, 'an open copy');
  assert.equal((await charts((await open(await user(), 'jazz')).body.set.id))[0], good, 'a new one');
  // The last word counts: a second run of the same song that lost its chords.
  await pool.query(`INSERT INTO job_events (job_id, stage, phase, detail, created_at) VALUES ($1, 'extracting', 'completed', '{"chords":"unavailable"}', now() + interval '1 second')`, [good]);
  assert.equal((await open(await user(), 'jazz')).status, 503);
});

test('songs that ran out (the row stays, emptied): an open copy still opens, we are told, and new songs reconnect it', { skip }, async () => {
  const old = await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  assert.deepEqual(globalThis.__demoSetMessages, []);
  await pool.query(`UPDATE jobs SET client_ip_hash = 'purged', expires_at = created_at WHERE id = ANY($1::uuid[])`, [old]);
  const r = await open(u, 'jazz');
  assert.deepEqual([r.status, r.body], [200, { set: { id, name: 'Jazz set' }, added: false }]);
  assert.deepEqual(globalThis.__demoSetMessages, [['demo set not ready: jazz', 'warning']]);
  assert.deepEqual(await charts(id), old);
  const again = await hosted(JAZZ);
  await open(u, 'jazz');
  assert.deepEqual(await charts(id), again);
});

test('one template song gone: an open copy still opens and we are told', { skip }, async () => {
  const [a] = await hosted(JAZZ);
  const u = await user();
  await open(u, 'jazz');
  await pool.query(`UPDATE jobs SET client_ip_hash = 'purged', expires_at = created_at WHERE id = $1::uuid`, [a]);
  assert.equal((await open(u, 'jazz')).status, 200);
  assert.deepEqual(globalThis.__demoSetMessages, [['demo set not ready: jazz', 'warning']]);
});

test('reconnecting one person’s copy leaves everyone else’s alone', { skip }, async () => {
  const [a] = await hosted(JAZZ);
  const u = await user();
  const other = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  const theirs = (await open(other, 'jazz')).body.set.id;
  await pool.query('DELETE FROM jobs WHERE id = $1', [a]);
  const a2 = await job(host, demoSetSongUrl(JAZZ.songs[0]));
  assert.equal((await open(u, 'jazz')).status, 200);
  assert.equal((await charts(id))[0], a2);
  assert.equal((await charts(theirs))[0], null, 'only the copy that was tapped');
});

test('the chords come only from the account in DEMO_SET_OWNER_ID, and only from this link', { skip }, async () => {
  const stranger = await user();
  for (const s of JAZZ.songs) await job(stranger, demoSetSongUrl(s));
  const u = await user();
  const none = await open(u, 'jazz');
  assert.deepEqual([none.status, none.body], [503, { error_code: 'NOT_READY', message: DEMO_SET_COPY.NOT_READY }]);
  assert.equal((await rows('SELECT 1 FROM set_lists WHERE user_id = $1', [u.user_id])).length, 0, 'no empty copy is left behind');
  assert.deepEqual(globalThis.__demoSetMessages, [['demo set not ready: jazz', 'warning']], 'we are told');
  const [a, b] = await hosted(JAZZ, [2]);
  await job(host, demoSetSongUrl(ROCK.songs[0]));
  assert.equal((await open(u, 'jazz')).status, 503, 'one song without chords is enough to refuse');
  const c = await job(host, demoSetSongUrl(JAZZ.songs[2]));
  const r = await open(u, 'jazz');
  assert.equal(r.status, 201);
  assert.deepEqual(await charts(r.body.set.id), [a, b, c]);
  for (const bad of [undefined, '', 'me', stranger.user_id.slice(1)]) {
    if (bad === undefined) delete process.env.DEMO_SET_OWNER_ID;
    else process.env.DEMO_SET_OWNER_ID = bad;
    assert.equal((await open(await user(), 'jazz')).status, 503, `no set opens when the setting is ${bad}`);
  }
  assert.deepEqual(globalThis.__demoSetErrors, []);
});

test('the newest finished, kept song of a link is used: not a failed, unfinished or expired one', { skip }, async () => {
  const url = demoSetSongUrl(JAZZ.songs[0]);
  await job(host, url, { age: 5 });
  const newest = await job(host, url, { age: 3 });
  await job(host, url, { status: 'failed', age: 1 });
  await job(host, url, { status: 'separating' });
  const last = await job(host, demoSetSongUrl(JAZZ.songs[2]));
  await job(host, demoSetSongUrl(JAZZ.songs[1]), { age: 24 * 30 });
  const u = await user();
  assert.equal((await open(u, 'jazz')).status, 503, 'the only song of link 2 has expired');
  const second = await job(host, demoSetSongUrl(JAZZ.songs[1]));
  assert.deepEqual(await charts((await open(u, 'jazz')).body.set.id), [newest, second, last]);
});

test('a song that goes takes its chords with it, and a tap on the card reconnects one made again', { skip }, async () => {
  const [a, b, c] = await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  await pool.query('DELETE FROM jobs WHERE id = $1', [a]);
  assert.deepEqual(await charts(id), [null, b, c]);
  const gone = await view(u, id);
  assert.deepEqual([gone.from_share, gone.items[0].state, gone.items[0].chart], [true, 'processing', undefined]);
  const a2 = await job(host, demoSetSongUrl(JAZZ.songs[0]));
  assert.equal((await open(u, 'jazz')).status, 200);
  assert.deepEqual(await charts(id), [a2, b, c]);
  // Nothing to reconnect to: what is there stays.
  await pool.query('UPDATE jobs SET status = $2 WHERE id = $1', [b, 'failed']);
  await open(u, 'jazz');
  assert.deepEqual(await charts(id), [a2, b, c]);
});

test('no membership row and no share link: nothing that follows an owner’s set can find these', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  assert.equal((await rows('SELECT 1 FROM set_list_share_members WHERE copied_set_list_id = $1 OR user_id = $2', [id, u.user_id])).length, 0);
  assert.equal((await rows('SELECT 1 FROM set_list_shares WHERE set_list_id = $1', [id])).length, 0);
});

test('refusals, in order: another site, too many taps, signed out, unknown set, deleted account, 50 lists', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  as(u);
  const cross = await m.open.POST(req(undefined, { origin: 'https://evil.example' }), ctx({ slug: 'jazz' }));
  assert.deepEqual([cross.status, cross.body.error_code], [403, 'BAD_ORIGIN']);
  const same = { 'x-forwarded-for': '198.20.99.99' };
  let last;
  for (let i = 0; i < 2000 && last?.status !== 429; i += 1) last = await m.open.POST(req(undefined, same), ctx({ slug: 'nope' }));
  assert.deepEqual([last.status, last.body.error_code], [429, 'RATE_LIMITED']);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
  globalThis.__demoSetSql = [];
  const out = await open(null, 'jazz');
  assert.deepEqual([out.status, out.body], [401, { error_code: 'AUTH_REQUIRED', message: DEMO_SET_COPY.AUTH_REQUIRED }]);
  assert.equal((await open(u, 'JAZZ')).status, 404);
  assert.deepEqual(globalThis.__demoSetSql, [], 'none of these reads the database');
  await pool.query(`INSERT INTO set_lists (user_id, name) SELECT $1, 'L' || g FROM generate_series(1, 50) g`, [u.user_id]);
  const full = await open(u, 'jazz');
  assert.deepEqual([full.status, full.body.error_code], [409, 'SET_LIST_LIMIT']);
  const gone = await user();
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [gone.user_id]);
  assert.equal((await open(gone, 'jazz')).status, 401);
  assert.deepEqual(globalThis.__demoSetErrors, []);
});

test('29B row 4: a set-list song that starts drops the caller\'s 30 s snapshot (lib/jobs/link-job-deps.ts)', { skip }, async () => {
  const u = await user(); const used = async () => (await m.ent.getEntitlementSnapshot(u.user_id)).jobs_used;
  await pool.query(`INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used) VALUES ($1, 'free', date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 1)
    ON CONFLICT (user_id) DO UPDATE SET jobs_used = 1`, [u.user_id]);
  const own = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Mine') RETURNING id::text AS id`, [u.user_id]))[0].id;
  await pool.query(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position) VALUES ($1, 'link', 'https://www.youtube.com/watch?v=bbbbbbbbbbb', 'My song', 0)`, [own]);
  m.ent._resetEntitlementCacheForTests(); assert.equal(await used(), 1);
  assert.equal((await play(u, own, 0)).status, 201);
  assert.deepEqual([await used(), (await spent(u)).used], [2, 2], 'read from the database again, not the snapshot taken before the song');
});

test('with no monthly songs left, on Free, on a live trial and on Pro, a demo song is made and nothing changes; another link is refused', { skip }, async () => {
  await hosted(JAZZ);
  for (const plan of ['free', 'trial', 'pro']) {
    const u = await user();
    const quota = (await rows('SELECT monthly_job_quota AS q FROM plans WHERE code = $1', [plan === 'pro' ? 'pro' : 'free']))[0].q;
    await pool.query(
      `INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used) VALUES ($1, $2, date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', $3)
       ON CONFLICT (user_id) DO UPDATE SET plan_code = $2, jobs_used = $3, period_start = date_trunc('month', now()), period_end = date_trunc('month', now()) + interval '1 month'`,
      [u.user_id, plan === 'pro' ? 'pro' : 'free', quota]);
    if (plan === 'pro') {
      await pool.query(`INSERT INTO subscriptions (user_id, plan_code, provider, provider_subscription_id, status, current_period_start, current_period_end)
        VALUES ($1, 'pro', 'stripe', $2, 'active', now(), now() + interval '20 days')`, [u.user_id, `sub_${u.user_id}`]);
    }
    if (plan === 'trial') await pool.query(`INSERT INTO trial_grants (user_id, songs_used, expires_at) VALUES ($1, 0, now() + interval '5 days') ON CONFLICT (user_id) DO UPDATE SET songs_used = 0, expires_at = now() + interval '5 days'`, [u.user_id]);
    const before = await spent(u);
    assert.equal(before.used, quota);
    const { id } = (await open(u, 'jazz')).body.set;
    assert.equal((await play(u, id, 1)).status, 201, plan);
    assert.equal((await made(u)).length, 2, plan);
    assert.deepEqual(await spent(u), before, plan);
    if (plan === 'trial') continue; // a trial song would pay for it
    // The same video in a list of their own, under its own name, is not a demo song.
    const own = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Mine') RETURNING id::text AS id`, [u.user_id]))[0].id;
    for (const [i, [url, title]] of [[demoSetSongUrl(JAZZ.songs[2]), 'Four on Six (Official Audio)'], ['https://www.youtube.com/watch?v=aaaaaaaaaaa', demoSetSongTitle(JAZZ.songs[2])]].entries()) {
      await pool.query(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position) VALUES ($1, 'link', $2, $3, $4)`, [own, url, title, i]);
      m.ent._resetEntitlementCacheForTests();
      assert.equal((await play(u, own, i)).status, 402, `${plan}: ${title}`);
    }
    assert.equal((await made(u)).length, 2, plan);
  }
});

test('repeated opens and plays: one job while it lives; an open makes song 1 once in 30 days, Play along up to three in all', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  for (let i = 0; i < 4; i += 1) await open(u, 'jazz');
  await end(u, 'done');
  await open(u, 'jazz');
  assert.equal((await play(u, id, 0)).status, 200);
  assert.equal((await made(u)).length, 1, 'live: reused');
  await pool.query('DELETE FROM jobs WHERE user_id = $1', [u.user_id]); // removed: the count remembers
  for (let i = 0; i < 4; i += 1) assert.equal((await open(u, 'jazz')).status, 200);
  assert.deepEqual(await made(u), [], 'opening again makes nothing and uses nothing up');
  for (const status of [201, 201]) {
    assert.equal((await play(u, id, 0)).status, status);
    await end(u);
  }
  const r = await play(u, id, 0);
  assert.deepEqual([r.status, r.body], [429, { error_code: 'DEMO_SONG_LIMIT', message: DEMO_SONG_LIMIT_MSG }]);
  assert.equal((await open(u, 'jazz')).status, 200);
  assert.equal((await made(u)).length, 2, 'no fourth');
  assert.equal((await play(u, id, 1)).status, 201, 'another song has its own count');
  const other = await user();
  await open(other, 'jazz');
  assert.equal((await made(other)).length, 1, 'and so has another person');
  assert.deepEqual(await spent(u), NOTHING);
});

test('the count starts afresh after 30 days, for an open and for Play along', { skip }, async () => {
  await hosted(JAZZ);
  const seed = (u, n, hours) => pool.query(`INSERT INTO usage_events (user_id, kind, detail, created_at)
    SELECT $1, 'demo_song_made', jsonb_build_object('url', $2::text), now() - make_interval(hours => $3) FROM generate_series(1, $4::int)`, [u.user_id, demoSetSongUrl(JAZZ.songs[0]), hours, n]);
  const u = await user();
  await seed(u, 3, 30 * 24 + 1);
  const { id } = (await open(u, 'jazz')).body.set;
  assert.equal((await made(u)).length, 1);
  await end(u);
  await seed(u, 2, 30 * 24 - 1);
  assert.equal((await play(u, id, 0)).status, 429);
  const late = await user();
  await seed(late, 1, 30 * 24 - 1);
  await open(late, 'jazz');
  assert.deepEqual(await made(late), []);
});

test('a set that does not open starts no song', { skip }, async () => {
  const u = await user();
  assert.equal((await open(u, 'jazz')).status, 503);
  await hosted(JAZZ);
  await pool.query(`INSERT INTO set_lists (user_id, name) SELECT $1, 'L' || g FROM generate_series(1, 50) g`, [u.user_id]);
  assert.equal((await open(u, 'jazz')).status, 409);
  assert.deepEqual(await made(u), []);
});

test('a demo song in a bandmate’s copy of a shared demo set does not count either', { skip }, async () => {
  await hosted(JAZZ);
  const sharer = await user();
  const { id } = (await open(sharer, 'jazz')).body.set;
  as(sharer);
  await m.share.POST(req({}), ctx({ id }));
  const { token } = (await rows('SELECT token FROM set_list_shares WHERE set_list_id = $1 AND revoked_at IS NULL', [id]))[0];
  const mate = await user();
  as(mate);
  const copy = (await m.join.POST(req({}), ctx({ token }))).body.set.id;
  assert.equal((await play(mate, copy, 2)).status, 201);
  assert.deepEqual([await made(mate), await spent(mate)], [[demoSetSongUrl(JAZZ.songs[2])], NOTHING]);
});

test('two at once make one song, counted once', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await open(u, 'jazz')).body.set;
  const { item_id: item } = (await view(u, id)).items[1];
  const both = await Promise.all([1, 2, 3].map(() => m.audio.POST(req(), ctx({ id, item }))));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(both.map((r) => r.body.id)).size, 1);
  assert.equal((await rows(`SELECT 1 FROM usage_events WHERE user_id = $1 AND kind = 'demo_song_made'`, [u.user_id])).length, 2);
});

test('all four sets opened at once: all open, three songs start (the Free plan’s most in progress), and the fourth starts once one is done', { skip }, async () => {
  for (const s of DEMO_SETS) await hosted(s);
  const u = await user();
  for (const s of DEMO_SETS) assert.equal((await open(u, s.slug)).status, 201);
  const firsts = DEMO_SETS.map((s) => demoSetSongUrl(s.songs[0]));
  assert.deepEqual(await made(u), firsts.slice(0, 3));
  assert.deepEqual(await spent(u), NOTHING);
  await pool.query(`UPDATE jobs SET status = 'done' WHERE user_id = $1 AND youtube_url = $2`, [u.user_id, firsts[0]]);
  assert.equal((await open(u, DEMO_SETS[3].slug)).status, 200, 'the refused start was not counted, so opening it again starts it');
  assert.deepEqual(await made(u), firsts);
  assert.deepEqual(await spent(u), NOTHING);
});

test('song 1 cannot be started (links paused, the queue full, one address too often, a failure): the set opens all the same', { skip }, async () => {
  await hosted(JAZZ);
  const same = { 'x-forwarded-for': '198.20.77.77' };
  const from = (u) => { as(u); return m.open.POST(req(undefined, same), ctx({ slug: 'jazz' })); };
  for (const [key, value] of [['ALLOW_YOUTUBE_INPUT', 'false'], ['ADMISSION_MAX_IN_FLIGHT', '1']]) {
    const was = process.env[key];
    process.env[key] = value;
    try {
      const u = await user();
      if (key.startsWith('ADM')) await job(host, demoSetSongUrl(ROCK.songs[0]), { status: 'queued' });
      assert.equal((await open(u, 'jazz')).status, 201, key);
      assert.deepEqual(await made(u), [], key);
      assert.equal((await rows(`SELECT 1 FROM usage_events WHERE user_id = $1`, [u.user_id])).length, 0, 'a start that did not happen is not counted');
    } finally { process.env[key] = was; }
  }
  let last;
  for (let i = 0; i < 6; i += 1) { last = await user(); assert.equal((await from(last)).status, 201); }
  assert.deepEqual(await made(last), [], 'the per-address limit still holds');
  assert.equal((await rows(`SELECT 1 FROM usage_events WHERE user_id = $1`, [last.user_id])).length, 0);
  assert.deepEqual(globalThis.__demoSetErrors, []);
  const real = globalThis.__demoSetPool;
  globalThis.__demoSetPool = { query: (t, p) => (/FROM jobs\s+WHERE jobs\.user_id/.test(t) ? Promise.reject(new Error('down')) : real.query(t, p)), connect: () => real.connect() };
  try {
    assert.equal((await open(await user(), 'jazz')).status, 201);
  } finally { globalThis.__demoSetPool = real; }
  assert.deepEqual(globalThis.__demoSetErrors.map((e) => e.message), ['down']);
});

test('a demo song that fails gives nothing back, and its "Try again" is free too', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  await pool.query(`INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used) VALUES ($1, 'free', date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 2)
    ON CONFLICT (user_id) DO UPDATE SET jobs_used = 2`, [u.user_id]);
  await open(u, 'jazz');
  const [{ id }] = await rows('SELECT id::text AS id FROM jobs WHERE user_id = $1', [u.user_id]);
  await pool.query(`UPDATE jobs SET status = 'failed', error_code = 'DOWNLOAD_BLOCKED', updated_at = now() - interval '1 hour' WHERE id = $1`, [id]);
  await rows(`SELECT * FROM public.restore_job_allowance($1::uuid, ARRAY['DOWNLOAD_BLOCKED'])`, [id]); // what the worker runs
  assert.equal((await spent(u)).used, 2, 'none was spent, so none comes back');
  as(u);
  const r = await m.retry.POST(req(), ctx({ id }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([(await spent(u)).used, (await spent(u)).debits], [2, 0]);
});

test('the request cannot ask for a free song: the same link in the user’s own list counts, whatever the body says', { skip }, async () => {
  await hosted(JAZZ);
  const u = await user();
  const { id } = (await rows(`INSERT INTO set_lists (user_id, name) VALUES ($1, 'Mine') RETURNING id::text AS id`, [u.user_id]))[0];
  const { item } = (await rows(`INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position) VALUES ($1, 'link', $2, 'So What (Official Audio)', 0) RETURNING item_id::text AS item`, [id, demoSetSongUrl(JAZZ.songs[0])]))[0];
  as(u);
  const r = await m.audio.POST(req({ demoFree: { limitMessage: '' }, title: demoSetSongTitle(JAZZ.songs[0]) }), ctx({ id, item }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const cost = await spent(u);
  assert.deepEqual([cost.used, cost.debits], [1, 1]);
});
