// Set sharing step 2 (join and copy) against a REAL Postgres: POST /api/s/:token/join, the copied
// items, GET .../chords and POST .../audio, with the real module graph and real SQL. The routes'
// pool runs as stemloops_app, the web's role on production. Stubbed: getUser, Sentry, next/server,
// R2, and nothing else: job creation runs its real gates.
//
// RACES are made certain, not likely: `hold(re, n)` stops every transaction at a named statement
// until n of them are there (or 700 ms pass, which is what happens when a lock keeps one out).
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true, as set-lists-pg does.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { MAX_SET_LIST_SONGS } from '../src/lib/set-lists.ts';
import { CATCH_UP_COPY, JOIN_COPY, NO_LINK_MSG, SHARE_MEMBER_LIMIT, catchUpApi, itemAudioApi, itemChordsApi, joinApi } from '../src/lib/set-share-join.ts';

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
  pool = new Pool({ connectionString: DB_URL, max: 6 });
  appPool = new Pool({ connectionString: DB_URL, max: 12, options: '-c role=stemloops_app' });
  globalThis.__joinPool = appPool;
  process.env.ALLOW_YOUTUBE_INPUT = 'true';
  process.env.ADMISSION_MAX_IN_FLIGHT = '100000'; // other suites' queued jobs share this database
  const entries = {
    lists: 'app/api/set-lists/route.ts', list: 'app/api/set-lists/[id]/route.ts', songs: 'app/api/set-lists/[id]/songs/route.ts',
    share: 'app/api/set-lists/[id]/share/route.ts', join: 'app/api/s/[token]/join/route.ts',
    itemChords: 'app/api/set-lists/[id]/items/[item]/chords/route.ts', audio: 'app/api/set-lists/[id]/items/[item]/audio/route.ts',
    catchUp: 'app/api/set-lists/[id]/catch-up/route.ts',
    publicChords: 'app/api/s/[token]/songs/[item]/chords/route.ts',
    job: 'app/api/jobs/[id]/route.ts', stems: 'app/api/jobs/[id]/stems/route.ts', download: 'app/api/jobs/[id]/download/route.ts',
    loops: 'app/api/jobs/[id]/loops/route.ts', playChords: 'app/api/jobs/[id]/play-chords/route.ts',
    setPage: 'app/s/[token]/page.tsx', songPage: 'app/s/[token]/[item]/page.tsx',
    joinServer: 'lib/set-share-join-server.ts', shareServer: 'lib/set-share-server.ts', rate: 'lib/read-rate-limit.ts', ent: 'lib/billing/entitlements.ts',
  };
  const graph = buildModuleGraph({
    name: 'set-share-join-pg',
    entries: Object.values(entries),
    overrides: {
      'lib/db.ts': `
        const before = async (t) => { globalThis.__joinSql.push(String(t)); await globalThis.__joinBefore?.(String(t)); };
        export const db = {
          query: async (t, p) => { globalThis.__joinSql.push(String(t)); return globalThis.__joinPool.query(t, p); },
          tx: async (fn) => { const c = await globalThis.__joinPool.connect();
            const client = { query: async (t, p) => { await before(t); return c.query(t, p); } };
            try { await c.query('BEGIN'); const r = await fn(client); await c.query('COMMIT'); return r; }
            catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } },
        };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__joinUser ?? null; export const deleteAuthUser = async () => {};',
      'lib/r2.ts': `const signed = async () => { globalThis.__joinSigned += 1; return 'https://r2.example/signed'; };
        export const readPlayChords = async (id) => { globalThis.__joinReads.push(id); return globalThis.__joinR2(id); };
        export const mintSignedUrl = signed; export const mintPlayChordsSignedUrl = signed; export const PLAY_CHORDS_SIGNED_URL_TTL_SEC = 300;
        export const PLAY_CHORDS_MAX_BYTES = 2_000_000; // no kept chords here: kept-chords-pg.test.mjs
        export const r2 = { send: async (c) => { if (c.input.Key?.startsWith('set-chords/')) throw Object.assign(new Error('none'), { name: 'NoSuchKey' }); globalThis.__joinSigned += 1; return { Contents: [] }; } };`,
    },
    packages: {
      'next/headers': 'export const headers = async () => new Headers({ "x-forwarded-for": `198.19.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });',
      'next/navigation': 'export const notFound = () => { throw new Error("404"); };',
      '@sentry/nextjs': 'export const captureException = (e) => { globalThis.__joinErrors.push(e); }; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { constructor(body, init = {}) { this.status = init.status ?? 200; this.body = body; this.headers = new Headers(init.headers ?? {}); } static json(body, init = {}) { return { status: init.status ?? 200, body, headers: new Headers(init.headers ?? {}) }; } }
        export class NextRequest {}
        export const after = () => {};`, // lib/emails/lifecycle.ts (PR 1062) imports after(); never runs here
    },
  });
  m = {};
  for (const [k, rel] of Object.entries(entries)) m[k] = await import(graph.url(rel));
}

const EMAIL_PREFIX = 'test-web-set-join-';
const made = [];
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.set_lists WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like} OR id = ANY($1::uuid[])`, [made]);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await appPool.end();
  await pool.end();
});

beforeEach(() => {
  globalThis.__joinUser = null;
  globalThis.__joinSql = [];
  globalThis.__joinReads = [];
  globalThis.__joinErrors = [];
  globalThis.__joinSigned = 0;
  globalThis.__joinBefore = null;
  globalThis.__joinR2 = async () => ({ segments: [{ start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9, secret_extra: 'drop-me' }], provider: 'klangio' });
  m?.rate._resetJobReadWindows();
  m?.ent._resetEntitlementCacheForTests();
});

const HOST = 'stem-loops.com';
let ip = 0;
const req = (body, headers = {}) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.18.${(ip >> 8) & 255}.${ip++ & 255}`, ...headers }),
  json: async () => body,
  nextUrl: new URL(`https://${HOST}/api/x?stem=drums`),
  url: `https://${HOST}/api/x?stem=drums`,
});
const as = (u) => { globalThis.__joinUser = u; };
const ctx = (params) => ({ params: Promise.resolve(params) });
const vid = () => randomUUID().replace(/-/g, '').slice(0, 11);
const yt = (v = vid()) => `https://www.youtube.com/watch?v=${v}`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function user() {
  const id = randomUUID();
  const email = `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`;
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  return { user_id: id, email };
}
async function job(owner, { url = null, status = 'done', title = 'A song', demo = false } = {}) {
  const id = randomUUID();
  made.push(id);
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status,
                       client_ip_hash, client_fingerprint, user_id, title, musical_key, is_demo)
     VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, $5, 'set-join', '', $6, $7, 'A minor', $8)`,
    [id, url, url ? 'youtube' : 'upload', url ? null : `uploads/${id}`, status, owner.user_id, title, demo],
  );
  return id;
}
async function set(u, name, jobs = []) {
  as(u);
  const r = await m.lists.POST(req({ name }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.list.id;
  const items = [];
  for (const j of jobs) items.push((await m.songs.POST(req({ job_id: j }), ctx({ id }))).body.item_id);
  return { id, items };
}
async function turnOn(u, id) {
  as(u);
  const r = await m.share.POST(req(), ctx({ id }));
  assert.equal(r.status, 200);
  return r.body.share.path.slice('/s/'.length);
}
const turnOff = async (u, id) => { as(u); assert.equal((await m.share.DELETE(req(), ctx({ id }))).status, 200); };
/** Not async on purpose: getUser() must read this user, also when two joins run at once. */
const joinAs = (u, token, headers) => {
  globalThis.__joinUser = u;
  return m.join.POST(req(undefined, headers), ctx({ token }));
};
/** Joins by different people at once: each request must see its own user. */
async function joinTogether(pairs) {
  const byCall = pairs.map(([u]) => u);
  Object.defineProperty(globalThis, '__joinUser', { configurable: true, get: () => byCall.shift() ?? null });
  try {
    return await Promise.all(pairs.map(([, token]) => m.join.POST(req(), ctx({ token }))));
  } finally {
    Object.defineProperty(globalThis, '__joinUser', { configurable: true, writable: true, enumerable: true, value: null });
  }
}
const detail = async (u, id) => { as(u); const r = await m.list.GET(req(), ctx({ id })); assert.equal(r.status, 200); return r.body.list; };
const readChords = (u, id, item) => { as(u); return m.itemChords.GET(req(), ctx({ id, item })); };
const rowsOf = async (id) => (await pool.query('SELECT * FROM set_list_songs WHERE set_list_id = $1 ORDER BY position', [id])).rows;
const membersOf = async (listId) => (await pool.query(
  `SELECT m.user_id::text, m.copied_set_list_id::text AS copy FROM set_list_share_members m JOIN set_list_shares s ON s.id = m.share_id
    WHERE s.set_list_id = $1 ORDER BY m.joined_at`, [listId])).rows;
const listsOf = async (u) => (await one('SELECT count(*)::int AS n FROM set_lists WHERE user_id = $1', [u.user_id])).n;
const refused = (r, status, code) => assert.deepEqual([r.status, r.body], [status, { error_code: code, message: JOIN_COPY[code] }]);

function hold(re, n) {
  let arrived = 0;
  let open;
  const opened = new Promise((r) => { open = r; });
  globalThis.__joinBefore = async (t) => {
    if (!re.test(t)) return;
    arrived += 1;
    if (arrived >= n) open();
    await Promise.race([opened, new Promise((r) => setTimeout(r, 700))]);
  };
  return () => arrived;
}
const MEMBER_LOOKUP = /LEFT JOIN public\.set_lists l ON l\.id = m\.copied_set_list_id/;
const MEMBER_COUNT = /count\(DISTINCT m\.user_id\)/;
const LIST_COUNT = /count\(\*\)::int AS n FROM public\.set_lists WHERE user_id/;
const LIST_LOCK = /pg_advisory_xact_lock\(hashtextextended\('set_lists:'/;
const OWNER_ROW_LOCK = /SELECT 1 FROM public\.set_lists WHERE id = \$1::uuid FOR UPDATE/;

// ── the copy ───────────────────────────────────────────────────────────────

test('join: the whole set is copied in order, with new ids, and every chart is readable at once', { skip }, async () => {
  const a = await user();
  const b = await user();
  const url = yt();
  const link = await job(a, { url, title: 'Wonderwall' });
  const upload = await job(a, { title: 'my take' });
  const demo = await job(a, { title: 'Demo tune', demo: true });
  const gone = await job(a, { url: yt(), title: 'Long gone' });
  const s = await set(a, 'Friday gig', [link, upload, demo, gone]);
  await pool.query('DELETE FROM jobs WHERE id = $1', [gone]);
  as(a);
  await m.songs.PUT(req({ order: [s.items[1], s.items[0], s.items[2], s.items[3]] }), ctx({ id: s.id }));
  const token = await turnOn(a, s.id);
  const jobCount = async () => (await one('SELECT count(*)::int AS n FROM jobs WHERE user_id = ANY($1::uuid[])', [[a.user_id, b.user_id]])).n;
  const jobsBefore = await jobCount();

  const r = await joinAs(b, token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body, { set: { id: r.body.set.id, name: 'Friday gig' }, joined: true, own: false });
  assert.notEqual(r.body.set.id, s.id);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(await jobCount(), jobsBefore, 'joining starts no job');

  const rows = await rowsOf(r.body.set.id);
  assert.deepEqual(rows.map((x) => [x.position, x.title, x.source, x.youtube_url, x.job_id, x.shared_job_id]), [
    [0, 'my take', 'upload', null, null, upload],
    [1, 'Wonderwall', 'link', url, null, link],
    [2, 'Demo tune', 'demo', null, demo, null],
    [3, 'Long gone', 'link', rows[3].youtube_url, null, null],
  ]);
  assert.equal(rows[1].video_id, url.slice(-11));
  assert.ok(rows[3].youtube_url);
  for (const x of rows) assert.ok(!s.items.includes(x.item_id), 'item ids are new');
  assert.deepEqual(await membersOf(s.id), [{ user_id: b.user_id, copy: r.body.set.id }]);

  const mine = await detail(b, r.body.set.id);
  assert.deepEqual(mine.items.map((it) => [it.title, it.state, it.job_id, it.chart]), [
    ['my take', 'unavailable', null, true],
    ['Wonderwall', 'expired', null, true],
    ['Demo tune', 'ready', demo, undefined],
    ['Long gone', 'expired', null, undefined],
  ]);
  for (const i of [0, 1]) {
    const c = await readChords(b, mine.id, mine.items[i].item_id);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    as(null);
    const pub = await m.publicChords.GET(req(), ctx({ token, item: [s.items[1], s.items[0]][i] }));
    assert.deepEqual(c.body, pub.body, 'the same chart the public page shows');
    assert.equal(c.body.available, true);
    assert.deepEqual(c.body.segments, [{ start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9 }]);
    assert.equal(c.headers.get('cache-control'), 'private, no-store');
  }
  assert.deepEqual((await readChords(b, mine.id, mine.items[3].item_id)).body, { available: false });
  assert.ok((await detail(a, s.id)).items.every((it) => !('chart' in it)), 'the owner’s own set has no chart field');
  assert.equal(mine.from_share, true);
  assert.ok(!('from_share' in (await detail(a, s.id))), 'the owner’s set is not a copy');
});

test('no response to a member holds the owner’s job id, user id, email, set id or link', { skip }, async () => {
  const a = await user();
  const b = await user();
  const url = yt();
  const jobs = [await job(a, { url, title: 'One' }), await job(a, { title: 'Two' })];
  const s = await set(a, 'Scan me', jobs);
  const token = await turnOn(a, s.id);
  const bodies = [(await joinAs(b, token)).body, (await joinAs(b, token)).body];
  const id = bodies[0].set.id;
  const mine = await detail(b, id);
  bodies.push(mine, (await m.lists.GET({ ...req(), nextUrl: new URL(`https://${HOST}/api/set-lists`) })).body);
  for (const it of mine.items) bodies.push((await readChords(b, id, it.item_id)).body);
  as(b);
  bodies.push((await m.audio.POST(req(), ctx({ id, item: mine.items[0].item_id }))).body, (await m.audio.POST(req(), ctx({ id, item: mine.items[1].item_id }))).body);
  assert.equal(bodies.length, 8);
  assert.ok(bodies.every((x) => x && typeof x === 'object'));
  const text = JSON.stringify(bodies);
  for (const secret of [...jobs, a.user_id, a.email, s.id, ...s.items, token, url, url.slice(-11), 'shared_job', 'youtube', 'uploads/', 'http', 'klangio', 'drop-me']) {
    assert.ok(!text.includes(secret), `a member response contains ${secret}`);
  }
});

test('the name: the same, then " (2)", " (3)", whatever the case, and never over 60 characters', { skip }, async () => {
  const b = await user();
  await set(b, 'jams');
  const names = [];
  for (let i = 0; i < 2; i += 1) {
    const a = await user();
    names.push((await joinAs(b, await turnOn(a, (await set(a, 'JAMS')).id))).body.set.name);
  }
  assert.deepEqual(names, ['JAMS (2)', 'JAMS (3)']);
  const long = `${'é'.repeat(55)} 🎸🎸🎸🎸`;
  assert.equal(Array.from(long).length, 60);
  await set(b, long);
  const a = await user();
  const r = await joinAs(b, await turnOn(a, (await set(a, long)).id));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.set.name, `${'é'.repeat(55)} (2)`);
});

test('a full set of 200 songs is copied whole', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Everything');
  await pool.query(
    `INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position)
     SELECT $1, 'link', 'https://www.youtube.com/watch?v=' || lpad(n::text, 11, 'x'), 'Song ' || n, n FROM generate_series(0, 199) n`, [s.id]);
  const r = await joinAs(b, await turnOn(a, s.id));
  const rows = await rowsOf(r.body.set.id);
  assert.deepEqual(rows.map((x) => x.title), Array.from({ length: 200 }, (_, n) => `Song ${n}`));
  assert.deepEqual(rows.map((x) => x.position), Array.from({ length: 200 }, (_, n) => n));
});

test('an owner’s song still processing: the chart appears when it is done', { skip }, async () => {
  const a = await user();
  const b = await user();
  const j = await job(a, { url: yt(), status: 'separating', title: null });
  const r = await joinAs(b, await turnOn(a, (await set(a, 'Soon', [j])).id));
  const id = r.body.set.id;
  let it = (await detail(b, id)).items[0];
  assert.deepEqual([it.title, it.state, it.job_id, it.chart], ['Untitled song', 'expired', null, undefined]);
  assert.equal((await rowsOf(id))[0].title, null, 'the placeholder is not stored');
  assert.deepEqual((await readChords(b, id, it.item_id)).body, { available: false });
  await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [j]);
  it = (await detail(b, id)).items[0];
  assert.equal(it.chart, true);
  assert.equal((await readChords(b, id, it.item_id)).body.available, true);
});

// ── who may join, and how often ────────────────────────────────────────────

test('signed out 401, cross-origin 403, bad and revoked links one 404: nothing is written', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Closed', [await job(a)]);
  const token = await turnOn(a, s.id);
  globalThis.__joinSql = [];
  refused(await joinAs(null, token), 401, 'AUTH_REQUIRED');
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }]) {
    const r = await joinAs(b, token, headers);
    assert.deepEqual([r.status, r.body.error_code], [403, 'BAD_ORIGIN']);
  }
  for (const bad of ['short', `${token}\n`, `${token}'`, undefined, s.id]) refused(await joinAs(b, bad), 404, 'NOT_FOUND');
  assert.deepEqual(globalThis.__joinSql, [], 'no database work for any of these');
  refused(await joinAs(b, 'A'.repeat(32)), 404, 'NOT_FOUND');
  await turnOff(a, s.id);
  refused(await joinAs(b, token), 404, 'NOT_FOUND');
  refused(await joinAs(a, token), 404, 'NOT_FOUND');
  assert.deepEqual(await membersOf(s.id), []);
  assert.equal(await listsOf(b), 0);
});

test('a deleted owner’s link is 404 even if their set is still there', { skip }, async () => {
  const a = await user();
  const b = await user();
  // A set written after the deletion survives 044's trigger (never switch it off: it is
  // database-wide, and other test files run at the same time).
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [a.user_id]);
  const token = await turnOn(a, (await set(a, 'Left behind')).id);
  refused(await joinAs(b, token), 404, 'NOT_FOUND');
});

test('a person whose account is being deleted cannot join: no copy, no seat', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Friday gig', [await job(a, { url: yt() })]);
  const token = await turnOn(a, s.id);
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [b.user_id]);
  refused(await joinAs(b, token), 401, 'AUTH_REQUIRED');
  assert.deepEqual(await membersOf(s.id), []);
  assert.equal((await one('SELECT count(*)::int AS n FROM set_lists WHERE user_id = $1', [b.user_id])).n, 0);
});

test('RACE: the account is deleted while the join runs: the copy and the seat go with it', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Friday gig', [await job(a, { url: yt() })]);
  const token = await turnOn(a, s.id);
  let gone;
  globalThis.__joinBefore = async (sql) => {
    if (gone || !/INSERT INTO public\.set_list_share_members/.test(sql)) return;
    gone = pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [b.user_id]);
    await new Promise((r) => setTimeout(r, 200));
  };
  assert.equal((await joinAs(b, token)).status, 201);
  await gone;
  assert.deepEqual(await membersOf(s.id), []);
  assert.equal((await one('SELECT count(*)::int AS n FROM set_lists WHERE user_id = $1', [b.user_id])).n, 0);
});

test('from_share: also a copy with no songs, and a copy of only demo songs; never a set of your own', { skip }, async () => {
  const a = await user();
  const b = await user();
  const demo = await job(a, { title: 'Demo tune', demo: true });
  for (const [name, jobs] of [['Empty', []], ['Demos', [demo]]]) {
    const s = await set(a, name, jobs);
    const copy = (await joinAs(b, await turnOn(a, s.id))).body.set.id;
    assert.equal((await detail(b, copy)).from_share, true, name);
    assert.ok(!('from_share' in (await detail(a, s.id))), name);
  }
  const own = await set(b, 'My own', [demo]);
  assert.ok(!('from_share' in (await detail(b, own.id))));
});

test('too many taps from one address: 429 with Retry-After, before any database work', { skip }, async () => {
  const b = await user();
  const from = { 'x-forwarded-for': '203.0.113.99' };
  for (let i = 0; i < m.rate.DEFAULT_JOB_READ_RATE_LIMIT; i += 1) await joinAs(b, 'bad', from);
  globalThis.__joinSql = [];
  const r = await joinAs(b, 'A'.repeat(32), from);
  refused(r, 429, 'RATE_LIMITED');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  as(b);
  assert.equal((await m.itemChords.GET(req(undefined, from), ctx({ id: randomUUID(), item: randomUUID() }))).status, 429);
  assert.deepEqual(globalThis.__joinSql, []);
});

test('the owner opening their own link gets their own set; nothing is copied', { skip }, async () => {
  const a = await user();
  const s = await set(a, 'Mine', [await job(a)]);
  const r = await joinAs(a, await turnOn(a, s.id));
  assert.deepEqual([r.status, r.body], [200, { set: { id: s.id, name: 'Mine' }, joined: false, own: true }]);
  assert.equal(await listsOf(a), 1);
  assert.deepEqual(await membersOf(s.id), []);
});

test('joining again, also through a newer link, gives the same copy; a deleted copy is made again on the same seat', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Again', [await job(a)]);
  const t1 = await turnOn(a, s.id);
  const first = (await joinAs(b, t1)).body.set;
  as(b);
  await m.list.PATCH(req({ name: 'My name for it' }), ctx({ id: first.id }));
  const same = { set: { id: first.id, name: 'My name for it' }, joined: false, own: false };
  let r = await joinAs(b, t1);
  assert.deepEqual([r.status, r.body], [200, same]);
  await turnOff(a, s.id);
  const t2 = await turnOn(a, s.id);
  r = await joinAs(b, t2);
  assert.deepEqual([r.status, r.body], [200, same], 'the newer link knows them too');
  assert.equal(await listsOf(b), 1);
  as(b);
  assert.equal((await m.list.DELETE(req(), ctx({ id: first.id }))).status, 204);
  r = await joinAs(b, t2);
  assert.equal(r.status, 201);
  assert.notEqual(r.body.set.id, first.id);
  assert.deepEqual(await membersOf(s.id), [{ user_id: b.user_id, copy: r.body.set.id }], 'one member row, reused');
  assert.equal((await joinAs(b, t2)).body.set.id, r.body.set.id);
});

test('the limit: 6 different people over every link; a 7th is refused, a member never is', { skip }, async () => {
  assert.equal(SHARE_MEMBER_LIMIT, 6);
  const a = await user();
  const s = await set(a, 'Full band');
  let token = await turnOn(a, s.id);
  const mates = [];
  for (let i = 0; i < 6; i += 1) {
    if (i === 3) { await turnOff(a, s.id); token = await turnOn(a, s.id); }
    mates.push(await user());
    assert.equal((await joinAs(mates[i], token)).status, 201, `member ${i + 1}`);
  }
  const late = await user();
  refused(await joinAs(late, token), 409, 'SHARE_FULL');
  await turnOff(a, s.id);
  token = await turnOn(a, s.id);
  refused(await joinAs(late, token), 409, 'SHARE_FULL');
  assert.equal(await listsOf(late), 0);
  // A member who deleted their copy still has their seat.
  await pool.query('DELETE FROM set_lists WHERE user_id = $1', [mates[0].user_id]);
  assert.equal((await joinAs(mates[0], token)).status, 201);
  assert.equal((await membersOf(s.id)).length, 6);
  // Another set of the same owner has its own six.
  assert.equal((await joinAs(late, await turnOn(a, (await set(a, 'Other set')).id))).status, 201);
  // An account that is deleted gives its seat back (051's trigger).
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [mates[1].user_id]);
  assert.equal((await membersOf(s.id)).length, 5);
  assert.equal((await joinAs(late, token)).status, 201);
});

test('the owner’s share box knows when the set is full, through any link, and only then', { skip }, async () => {
  const a = await user();
  const s = await set(a, 'Six', [await job(a)]);
  const token = await turnOn(a, s.id);
  const asked = async (verb) => { as(a); return (await m.share[verb](req(), ctx({ id: s.id }))).body; };
  for (let i = 0; i < SHARE_MEMBER_LIMIT; i += 1) {
    assert.deepEqual([await asked('GET'), await asked('POST')], [{ share: { path: `/s/${token}` } }, { share: { path: `/s/${token}` } }], `${i} joined`);
    assert.equal((await joinAs(await user(), token)).status, 201);
  }
  assert.deepEqual([await asked('GET'), await asked('POST')], [{ share: { path: `/s/${token}` }, full: true }, { share: { path: `/s/${token}` }, full: true }]);
  assert.deepEqual(await asked('DELETE'), { share: null, full: true }, 'turning the link off frees no seat');
  assert.deepEqual(await asked('GET'), { share: null, full: true }, 'and the owner still reads that it is full');
  assert.equal((await asked('POST')).full, true, 'a new link does not make more room');
});

test('the joiner’s own 50 lists: refused with a clear message, and no seat is taken', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'One more');
  const token = await turnOn(a, s.id);
  await pool.query(`INSERT INTO set_lists (user_id, name) SELECT $1, 'L' || n FROM generate_series(1, 50) n`, [b.user_id]);
  refused(await joinAs(b, token), 409, 'SET_LIST_LIMIT');
  assert.deepEqual(await membersOf(s.id), []);
  await pool.query(`DELETE FROM set_lists WHERE user_id = $1 AND name = 'L50'`, [b.user_id]);
  assert.equal((await joinAs(b, token)).status, 201);
  assert.equal(await listsOf(b), 50);
});

// ── who is looking at the page ─────────────────────────────────────────────

/** Both pages as `u` gets them: the HTML and every prop that goes to the browser, and the SQL. */
async function look(u, token, item) {
  as(u);
  const out = [];
  const sql = [];
  for (const [page, params] of [[m.setPage, { token }], [m.songPage, { token, item }]]) {
    globalThis.__joinSql = [];
    const el = await page.default(ctx(params));
    sql.push(globalThis.__joinSql.slice());
    out.push(renderToStaticMarkup(el) + JSON.stringify(el));
  }
  return { out, sql, text: out.join('') };
}
const SHOWS = ['open-own-set', 'open-copy', 'set-full', 'join-cta'];
const shows = (v) => { const got = v.out.map((h) => SHOWS.filter((id) => h.includes(`data-testid="${id}"`))); assert.deepEqual(got[0], got[1], 'both pages agree'); return got[0]; };

test('the shared pages, real SQL: owner, earlier joiner (any link), deleted copy, stranger and signed out, before and after the set is full', { skip }, async () => {
  const a = await user();
  const s = await set(a, 'Who looks', [await job(a)]);
  let token = await turnOn(a, s.id);
  const item = s.items[0];
  const stranger = await user();
  const empty = { out: await look(null, token, item), stranger: await look(stranger, token, item) };
  assert.deepEqual([shows(empty.out), shows(empty.stranger)], [['join-cta'], ['join-cta']]);

  const mates = [];
  const copies = [];
  for (let i = 0; i < 5; i += 1) {
    mates.push(await user());
    copies.push((await joinAs(mates[i], token)).body.set.id);
  }
  // Five people in: nobody else can tell.
  assert.deepEqual((await look(null, token, item)).out, empty.out.out, 'signed out: byte for byte the same');
  assert.deepEqual((await look(stranger, token, item)).out, empty.stranger.out, 'another account: the same');

  mates.push(await user());
  copies.push((await joinAs(mates[5], token)).body.set.id);
  await turnOff(a, s.id);
  token = await turnOn(a, s.id); // the seats and the copies are the set's, not the link's
  const owner = await look(a, token, item);
  assert.deepEqual(shows(owner), ['open-own-set']);
  assert.ok(owner.out.every((h) => h.includes(`href="/sets/${s.id}"`)));
  const mate = await look(mates[0], token, item);
  assert.deepEqual(shows(mate), ['open-copy']);
  assert.ok(mate.out.every((h) => h.includes(`href="/sets/${copies[0]}"`)));
  await pool.query('DELETE FROM set_lists WHERE id = $1', [copies[1]]);
  assert.deepEqual(shows(await look(mates[1], token, item)), ['join-cta'], 'their seat is still theirs');
  assert.equal((await joinAs(mates[1], token)).status, 201, 'and the route agrees');

  const out = await look(null, token, item);
  const other = await look(stranger, token, item);
  assert.deepEqual([shows(out), shows(other)], [['set-full'], ['set-full']]);
  refused(await joinAs(stranger, token), 409, 'SHARE_FULL');
  const people = [a, ...mates];
  const secrets = [s.id, ...copies, ...people.flatMap((p) => [p.user_id, p.email])];
  for (const v of [out, other]) for (const x of secrets) assert.ok(!v.text.includes(x), `the page gives away ${x}`);
  for (const x of secrets.filter((x) => x !== copies[0])) assert.ok(!mate.text.includes(x), `a member's page gives away ${x}`);

  // What it costs: one more read for a signed-in person, none for anyone else.
  assert.deepEqual(out.sql.map((q) => q.length), empty.out.sql.map((q) => q.length));
  for (const v of [owner, mate, other]) assert.deepEqual(v.sql.map((q) => q.length), out.sql.map((q) => q.length + 1));
  console.log(`# page statements, signed out: ${out.sql.map((q) => q.length)}; signed in: ${mate.sql.map((q) => q.length)}`);
  // A link that is off tells even the owner nothing.
  await turnOff(a, s.id);
  assert.deepEqual(await m.joinServer.getSharedViewer(a.user_id, token), { mine: null, seat: false });
});

// ── races ──────────────────────────────────────────────────────────────────

test('an earlier joiner is told which songs their copy does not have, of every kind, and nothing when it has them all', { skip }, async () => {
  const a = await user();
  const b = await user();
  const gone = await job(a, { title: 'my take' });
  const s = await set(a, 'Friday gig', [await job(a, { url: yt(), title: 'Wonderwall' }), gone, await job(a, { title: 'Demo tune', demo: true })]);
  const token = await turnOn(a, s.id);
  const copy = (await joinAs(b, token)).body.set.id;
  const mine = async () => (await m.joinServer.getSharedViewer(b.user_id, token)).mine;
  assert.deepEqual(await mine(), { id: copy, own: false }, 'just joined: nothing is missing');
  await pool.query('DELETE FROM jobs WHERE id = $1', [gone]);
  assert.deepEqual(await mine(), { id: copy, own: false }, 'an upload whose audio is gone is still in the copy, by its title');
  as(a);
  const added = [];
  for (const j of [await job(a, { url: yt(), title: 'Wonderwall' }), await job(a, { title: 'Blackbird' }), await job(a, { title: 'Demo two', demo: true })]) {
    const r = await m.songs.POST(req({ job_id: j }), ctx({ id: s.id }));
    assert.equal(r.status < 300, true);
    added.push(r.body.item_id);
  }
  assert.deepEqual(await mine(), { id: copy, own: false, missing: added }, 'exactly those three, in the set’s order');
  as(b);
  const html = renderToStaticMarkup(await m.setPage.default({ params: Promise.resolve({ token }) }));
  assert.match(html, /This set has 3 songs we can’t find in your copy:<\/p><p[^>]*>Wonderwall, Blackbird, Demo two<\/p>/, 'and the page names them');
  assert.deepEqual((await m.joinServer.getSharedViewer(a.user_id, token)).mine, { id: s.id, own: true }, 'never for the owner');
});

test('a song the copy has in another form is never counted as missing', { skip }, async () => {
  const a = await user();
  const b = await user();
  const mine = async (token) => (await m.joinServer.getSharedViewer(b.user_id, token)).mine;
  const addTo = async (u, id, j) => { as(u); const r = await m.songs.POST(req({ job_id: j }), ctx({ id })); assert.ok(r.status < 300); return r.body.item_id; };
  const share = async (name, jobs) => {
    const s = await set(a, name, jobs);
    const token = await turnOn(a, s.id);
    return { s, token, join: async () => (await joinAs(b, token)).body.set.id };
  };

  // The owner's row saved no title (added while processing), the copy kept the late one, then the audio goes.
  const late = await job(a, { title: 'Blackbird' });
  const lateDemo = await job(a, { title: 'Late demo', demo: true });
  const one = await share('Late title', [late, lateDemo]);
  await pool.query('UPDATE set_list_songs SET title = NULL WHERE set_list_id = $1', [one.s.id]);
  const oneCopy = await one.join();
  await pool.query('DELETE FROM jobs WHERE id = ANY($1::uuid[])', [[late, lateDemo]]);
  assert.deepEqual(await mine(one.token), { id: oneCopy, own: false }, 'no link, job or title left to go by');

  // A demo song that was not there when they joined, and one that goes away afterwards.
  const demos = [await job(a, { title: 'Demo gone', demo: true }), await job(a, { title: 'Demo going', demo: true })];
  const two = await share('Demos', demos);
  await pool.query("UPDATE jobs SET status = 'failed' WHERE id = $1", [demos[0]]);
  const twoCopy = await two.join();
  assert.deepEqual(await mine(two.token), { id: twoCopy, own: false });
  await pool.query('DELETE FROM jobs WHERE id = $1', [demos[1]]);
  assert.deepEqual(await mine(two.token), { id: twoCopy, own: false });

  // What NO_LINK_MSG asks for: their own upload, under its file's name, and the old row taken out.
  const three = await share('Own upload', [await job(a, { title: 'Blackbird (band mix)' }), await job(a, { url: yt(), title: 'Creep' })]);
  const threeCopy = await three.join();
  await addTo(b, threeCopy, await job(b, { title: 'blackbird.mp3' }));
  await pool.query("DELETE FROM set_list_songs WHERE set_list_id = $1 AND title = 'Blackbird (band mix)'", [threeCopy]);
  assert.deepEqual(await mine(three.token), { id: threeCopy, own: false });
  const fresh = await addTo(a, three.s.id, await job(a, { url: yt(), title: 'New link song' }));
  assert.deepEqual(await mine(three.token), { id: threeCopy, own: false, missing: [fresh] }, 'a new link song still counts');
});

test('RACE: two people join at once when 5 are in: one gets the last seat', { skip }, async () => {
  const a = await user();
  const s = await set(a, 'Last seat');
  const token = await turnOn(a, s.id);
  for (let i = 0; i < 5; i += 1) assert.equal((await joinAs(await user(), token)).status, 201);
  const [x, y] = [await user(), await user()];
  const arrived = hold(MEMBER_COUNT, 2);
  const r = await joinTogether([[x, token], [y, token]]);
  assert.equal(arrived(), 2, 'both reached the count');
  assert.deepEqual(r.map((q) => q.status).sort(), [201, 409], JSON.stringify(r.map((q) => q.body)));
  assert.equal(r.find((q) => q.status === 409).body.error_code, 'SHARE_FULL');
  assert.equal((await membersOf(s.id)).length, 6);
});

test('RACE: a double tap makes one copy and both taps get it', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Tap tap', [await job(a)]);
  const token = await turnOn(a, s.id);
  const arrived = hold(MEMBER_LOOKUP, 2);
  const r = await joinTogether([[b, token], [b, token]]);
  assert.equal(arrived(), 2);
  assert.deepEqual(r.map((q) => q.status).sort(), [200, 201], JSON.stringify(r.map((q) => q.body)));
  assert.equal(r[0].body.set.id, r[1].body.set.id);
  assert.equal(await listsOf(b), 1);
});

test('RACE: at 49 lists, two joins, or a join and a new list, end at 50', { skip }, async () => {
  for (const other of ['join', 'create']) {
    const a = await user();
    const b = await user();
    const t1 = await turnOn(a, (await set(a, 'S1')).id);
    const t2 = await turnOn(a, (await set(a, 'S2')).id);
    await pool.query(`INSERT INTO set_lists (user_id, name) SELECT $1, 'L' || n FROM generate_series(1, 49) n`, [b.user_id]);
    const arrived = hold(LIST_COUNT, 2);
    let r;
    if (other === 'join') r = await joinTogether([[b, t1], [b, t2]]);
    else { as(b); r = await Promise.all([joinAs(b, t1), m.lists.POST(req({ name: 'New' }))]); }
    globalThis.__joinBefore = null;
    assert.equal(arrived(), 2, other);
    assert.deepEqual(r.map((q) => q.status).sort(), [201, 409], other);
    assert.equal(r.find((q) => q.status === 409).body.error_code, 'SET_LIST_LIMIT');
    assert.equal(await listsOf(b), 50, other);
  }
});

test('RACE: the link is turned off while a join waits for the set: 404, nothing copied', { skip }, async () => {
  const a = await user();
  const b = await user();
  const s = await set(a, 'Too late');
  const token = await turnOn(a, s.id);
  let hit = 0;
  globalThis.__joinBefore = async (t) => {
    if (!OWNER_ROW_LOCK.test(t)) return;
    hit += 1;
    await pool.query('UPDATE set_list_shares SET revoked_at = now() WHERE set_list_id = $1', [s.id]);
  };
  refused(await joinAs(b, token), 404, 'NOT_FOUND');
  assert.equal(hit, 1);
  assert.equal(await listsOf(b), 0);
});

test('NO DEADLOCK: two people joining each other’s sets while both also make lists and links', { skip }, async () => {
  const a = await user();
  const b = await user();
  const sa = await set(a, 'A set', [await job(a, { url: yt() })]);
  const sb = await set(b, 'B set', [await job(b, { url: yt() })]);
  const [ta, tb] = [await turnOn(a, sa.id), await turnOn(b, sb.id)];
  // Each join holds the other person's set row before either asks for its own list lock.
  const arrived = hold(LIST_LOCK, 2);
  const users = [a, b, a, b, a, b];
  Object.defineProperty(globalThis, '__joinUser', { configurable: true, get: () => users.shift() ?? null });
  let r;
  try {
    r = await Promise.all([
      m.join.POST(req(), ctx({ token: tb })), m.join.POST(req(), ctx({ token: ta })),
      m.lists.POST(req({ name: 'A new' })), m.lists.POST(req({ name: 'B new' })),
      m.share.POST(req(), ctx({ id: sa.id })), m.share.POST(req(), ctx({ id: sb.id })),
    ]);
  } finally {
    Object.defineProperty(globalThis, '__joinUser', { configurable: true, writable: true, enumerable: true, value: null });
  }
  assert.ok(arrived() >= 2);
  assert.deepEqual(r.map((q) => q.status), [201, 201, 201, 201, 200, 200], JSON.stringify(r.map((q) => q.body)));
  assert.deepEqual(globalThis.__joinErrors, []);
  assert.deepEqual([await listsOf(a), await listsOf(b)], [3, 3]);
});

test('RACE: the owner’s song is deleted while the set is being copied: the copy is made without its chart', { skip }, async () => {
  const a = await user();
  const b = await user();
  const j = await job(a, { url: yt(), title: 'Swept' });
  const token = await turnOn(a, (await set(a, 'Sweep', [j])).id);
  globalThis.__joinBefore = async (t) => { if (/FOR KEY SHARE/.test(t)) await pool.query('DELETE FROM jobs WHERE id = $1', [j]); };
  const r = await joinAs(b, token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual((await rowsOf(r.body.set.id)).map((x) => [x.title, x.shared_job_id]), [['Swept', null]]);
});

test('RACE: the song is deleted between being held and being copied: the delete waits, the join succeeds', { skip }, async () => {
  const a = await user();
  const b = await user();
  const j = await job(a, { url: yt() });
  const token = await turnOn(a, (await set(a, 'Sweep 2', [j])).id);
  let deleting;
  globalThis.__joinBefore = async (t) => {
    if (!/INSERT INTO public\.set_list_songs/.test(t)) return;
    deleting = pool.query('DELETE FROM jobs WHERE id = $1', [j]);
    await Promise.race([deleting, new Promise((r) => setTimeout(r, 400))]);
  };
  const r = await joinAs(b, token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await deleting).rowCount, 1);
  assert.deepEqual((await rowsOf(r.body.set.id)).map((x) => x.shared_job_id), [null], 'and then takes its chart away');
});

// ── reading chords, and nothing more ───────────────────────────────────────

/** b joined a's set of one link song. */
async function joined(opts = {}) {
  const a = await user();
  const b = await user();
  const j = await job(a, { url: yt(), ...opts });
  const s = await set(a, 'Band', [j]);
  const token = await turnOn(a, s.id);
  const id = (await joinAs(b, token)).body.set.id;
  const item = (await rowsOf(id))[0].item_id;
  return { a, b, j, s, token, id, item, chart: async () => [(await detail(b, id)).items[0]?.chart === true, (await readChords(b, id, item)).body] };
}

test('chords route: only the caller’s own item; signed out 401; a job id is never an address', { skip }, async () => {
  const x = await joined();
  const stranger = await user();
  const other = await set(x.b, 'Another of b');
  const own = await set(stranger, 'Stranger’s own');
  assert.equal((await readChords(x.b, x.id, x.item)).body.available, true);
  globalThis.__joinReads = [];
  const no = [
    [stranger, x.id, x.item], [stranger, own.id, x.item], [x.a, x.id, x.item], [x.b, other.id, x.item], [x.b, x.s.id, x.s.items[0]],
    [x.b, x.id, x.j], [x.b, x.id, 'nope'], [x.b, 'demo', x.item], [x.b, x.id, randomUUID()],
  ];
  for (const [u, id, item] of no) {
    const r = await readChords(u, id, item);
    assert.deepEqual([r.status, r.body], [404, { error_code: 'NOT_FOUND', message: 'Song not found.' }], `${id} ${item}`);
  }
  assert.equal((await readChords(null, x.id, x.item)).status, 401);
  assert.deepEqual(globalThis.__joinReads, [], 'no chord file was read for any of them');
  globalThis.__joinR2 = async () => { throw new Error('r2 down'); };
  assert.equal((await readChords(x.b, x.id, x.item)).status, 500);
});

test('the copy never opens the owner’s song: job, stems, download, loops and play-chords all refuse', { skip }, async () => {
  const x = await joined();
  const calls = [
    ['job', () => m.job.GET(req(), ctx({ id: x.j }))],
    ['stems', () => m.stems.GET(req(), ctx({ id: x.j }))],
    ['download', () => m.download.GET(req(), ctx({ id: x.j }))],
    ['loops GET', () => m.loops.GET(req(), ctx({ id: x.j }))],
    ['loops POST', () => m.loops.POST(req({ start_sec: 0, end_sec: 4, stems: ['drums'] }), ctx({ id: x.j }))],
    ['play-chords', () => m.playChords.GET(req(), ctx({ id: x.j }))],
  ];
  for (const [name, call] of calls) {
    as(x.b);
    const r = await call();
    assert.equal(r.status, 404, `${name}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  // Nor can the member put it in a list as a song of their own.
  as(x.b);
  assert.equal((await m.songs.POST(req({ job_id: x.j }), ctx({ id: x.id }))).status, 404);
  assert.equal(globalThis.__joinSigned, 0, 'nothing was signed or listed in storage');
  // The same calls do answer the owner, so the 404s above are about who asked.
  as(x.a);
  assert.equal((await calls[0][1]()).status, 200);
  as(x.a);
  assert.equal((await calls[5][1]()).status, 200);
});

test('a chart is readable only while the song is done, kept, and its owner’s account is there', { skip }, async () => {
  const off = [false, { available: false }];
  const cases = {
    failed: `UPDATE jobs SET status = 'failed', error_code = 'INTERNAL_ERROR' WHERE id = $1`,
    'past its time': `UPDATE jobs SET created_at = now() - interval '30 days', expires_at = now() - interval '29 days' WHERE id = $1`,
    'an anonymised shell': `UPDATE jobs SET client_ip_hash = 'purged' WHERE id = $1`,
    'no owner': `UPDATE jobs SET user_id = NULL WHERE id = $1`,
    'owner tombstoned': `UPDATE users SET deleted_at = now() WHERE id = (SELECT user_id FROM jobs WHERE id = $1)`,
    deleted: `DELETE FROM jobs WHERE id = $1`,
  };
  for (const [name, sql] of Object.entries(cases)) {
    const x = await joined();
    assert.equal((await x.chart())[0], true, name);
    assert.equal((await x.chart())[1].available, true, name);
    await pool.query(sql, [x.j]);
    globalThis.__joinReads = [];
    assert.deepEqual(await x.chart(), off, name);
    assert.deepEqual(globalThis.__joinReads, [], name);
    assert.equal((await rowsOf(x.id)).length, 1, `${name}: the copy keeps its song`);
  }
});

test('the owner turns the link off, takes the song out or deletes the set: the copy and its chart stay', { skip }, async () => {
  const x = await joined();
  await turnOff(x.a, x.s.id);
  assert.equal((await x.chart())[1].available, true);
  as(x.a);
  await m.songs.DELETE(req({ item_id: x.s.items[0] }), ctx({ id: x.s.id }));
  assert.equal((await x.chart())[1].available, true);
  as(x.a);
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.s.id }))).status, 204);
  assert.deepEqual([(await x.chart())[0], (await x.chart())[1].available], [true, true]);
  assert.equal((await one('SELECT count(*)::int AS n FROM set_list_share_members WHERE user_id = $1', [x.b.user_id])).n, 0);
  assert.equal((await detail(x.b, x.id)).from_share, true, 'still a bandmate’s set');
});

test('an uploaded song whose chords went away: the member’s own upload goes in at the end as a second song, as the page says', { skip }, async () => {
  const a = await user();
  const b = await user();
  const theirs = await job(a, { title: 'Blackbird' });
  const s = await set(a, 'Expired', [theirs, await job(a, { url: yt(), title: 'Creep' })]);
  const id = (await joinAs(b, await turnOn(a, s.id))).body.set.id;
  await pool.query('DELETE FROM jobs WHERE id = $1', [theirs]);
  const mine = await job(b, { title: 'Blackbird' });
  as(b);
  assert.ok((await m.songs.POST(req({ job_id: mine }), ctx({ id }))).status < 300);
  assert.deepEqual((await detail(b, id)).items.map((it) => [it.title, it.state, it.chart]), [
    ['Blackbird', 'unavailable', undefined], ['Creep', 'expired', true], ['Blackbird', 'ready', undefined],
  ]);
  assert.match(NO_LINK_MSG, /upload the song yourself and add it to this set\. It goes in as a new song at the end/);
});

test('a deleted member account keeps no copy and no membership; the owner’s set is untouched', { skip }, async () => {
  const x = await joined();
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [x.b.user_id]);
  assert.deepEqual(await membersOf(x.s.id), []);
  assert.equal(await listsOf(x.b), 0);
  assert.equal((await rowsOf(x.s.id)).length, 1);
});

test('sharing a copy on: the next person gets the link song but no chart of someone else’s', { skip }, async () => {
  const x = await joined();
  const token = await turnOn(x.b, x.id);
  assert.deepEqual((await m.shareServer.getSharedSet(token)).songs.map((q) => q.available), [false]);
  const c = await user();
  const id = (await joinAs(c, token)).body.set.id;
  const [row] = await rowsOf(id);
  assert.deepEqual([row.source, row.shared_job_id, !!row.youtube_url], ['link', null, true]);
});

// ── the audio, on first open ───────────────────────────────────────────────

const counts = (u) => one(
  `SELECT (SELECT count(*)::int FROM jobs WHERE user_id = $1) AS jobs,
          (SELECT count(*)::int FROM job_allowance_debits WHERE user_id = $1) AS debits,
          (SELECT COALESCE(max(jobs_used), 0)::int FROM entitlements WHERE user_id = $1) AS used`, [u.user_id]);
const make = (u, id, item, headers) => { as(u); return m.audio.POST(req(undefined, headers), ctx({ id, item })); };

test('audio: one song in the member’s own account, charged once; then the set plays it', { skip }, async () => {
  const x = await joined();
  assert.deepEqual(await counts(x.b), { jobs: 0, debits: 0, used: 0 });
  const r = await make(x.b, x.id, x.item);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.notEqual(r.body.id, x.j);
  assert.deepEqual(await counts(x.b), { jobs: 1, debits: 1, used: 1 });
  let it = (await detail(x.b, x.id)).items[0];
  assert.deepEqual([it.state, it.job_id, it.chart], ['processing', r.body.id, true], 'the chords stay readable while it is made');
  const again = await make(x.b, x.id, x.item);
  assert.deepEqual([again.status, again.body], [200, { id: r.body.id }]);
  await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [r.body.id]);
  it = (await detail(x.b, x.id)).items[0];
  assert.deepEqual([it.state, it.job_id, it.chart], ['ready', r.body.id, undefined]);
  assert.equal((await make(x.b, x.id, x.item)).body.id, r.body.id);
  assert.deepEqual(await counts(x.b), { jobs: 1, debits: 1, used: 1 }, 'nothing more was spent');
});

test('audio: a double tap makes one job and one charge', { skip }, async () => {
  const x = await joined();
  as(x.b);
  const arrived = hold(/link-dedupe:/, 2);
  const r = await Promise.all([m.audio.POST(req(), ctx({ id: x.id, item: x.item })), m.audio.POST(req(), ctx({ id: x.id, item: x.item }))]);
  assert.equal(arrived(), 2, 'both passed the first lookup');
  assert.deepEqual(r.map((q) => q.status).sort(), [200, 201], JSON.stringify(r.map((q) => q.body)));
  assert.equal(r[0].body.id, r[1].body.id);
  assert.deepEqual(await counts(x.b), { jobs: 1, debits: 1, used: 1 });
});

test('audio: the monthly limit and the burst limit hold, and nothing is written past them', { skip }, async () => {
  const x = await joined();
  await pool.query(
    `INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used)
     VALUES ($1, 'free', date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 5)
     ON CONFLICT (user_id) DO UPDATE SET jobs_used = 5, plan_code = 'free', period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end`, [x.b.user_id]);
  m.ent._resetEntitlementCacheForTests();
  const r = await make(x.b, x.id, x.item);
  assert.equal(r.status, 402, JSON.stringify(r.body));
  assert.deepEqual(await counts(x.b), { jobs: 0, debits: 0, used: 5 });

  const a = await user();
  const b = await user();
  const jobs = [];
  for (let i = 0; i < 4; i += 1) jobs.push(await job(a, { url: yt() }));
  const id = (await joinAs(b, await turnOn(a, (await set(a, 'Four', jobs)).id))).body.set.id;
  const statuses = [];
  for (const row of await rowsOf(id)) statuses.push((await make(b, id, row.item_id)).status);
  assert.deepEqual(statuses, [201, 201, 201, 429]);
  assert.equal((await counts(b)).jobs, 3);
});

test('audio: signed out, cross-origin, someone else’s item, an uploaded song, links paused', { skip }, async () => {
  const x = await joined();
  const stranger = await user();
  const up = await joined({ url: null });
  assert.equal((await make(null, x.id, x.item)).status, 401);
  assert.equal((await make(x.b, x.id, x.item, { origin: 'https://evil.example' })).status, 403);
  for (const [u, id, item] of [[stranger, x.id, x.item], [x.a, x.id, x.item], [x.b, up.id, x.item], [x.b, x.id, x.j], [x.b, x.id, 'nope']]) {
    assert.equal((await make(u, id, item)).status, 404);
  }
  const r = await make(up.b, up.id, up.item);
  assert.deepEqual([r.status, r.body], [409, { error_code: 'NO_LINK', message: NO_LINK_MSG }]);
  process.env.ALLOW_YOUTUBE_INPUT = 'false';
  try {
    assert.equal((await make(x.b, x.id, x.item)).status, 403);
  } finally {
    process.env.ALLOW_YOUTUBE_INPUT = 'true';
  }
  for (const u of [x.b, up.b, stranger]) assert.equal((await counts(u)).jobs, 0);
});

// ── songs the owner adds later (catch-up) ──────────────────────────────────

const addTo = async (u, id, j) => {
  as(u);
  const r = await m.songs.POST(req({ job_id: j }), ctx({ id }));
  assert.ok(r.status < 300, JSON.stringify(r.body));
  return r.body.item_id;
};
const takeOut = async (u, id, item) => { as(u); assert.ok((await m.songs.DELETE(req({ item_id: item }), ctx({ id }))).status < 300); };
/** Not async, as joinAs: getUser() must read this user, also when two taps run at once. */
const catchUp = (u, id, headers) => { globalThis.__joinUser = u; return m.catchUp.POST(req(undefined, headers), ctx({ id })); };
const offered = async (u, id) => (await detail(u, id)).new_from_owner ?? null;
const titlesOf = async (id) => (await rowsOf(id)).map((x) => x.title);
const noCatchUp = (r, status, code) => assert.deepEqual([r.status, r.body], [status, { error_code: code, message: CATCH_UP_COPY[code] }]);
const COPY_ROW_LOCK = /SELECT 1 FROM public\.set_lists WHERE id = \$1::uuid AND user_id = \$2::uuid FOR UPDATE/;
const seconds = (n) => new Promise((r) => setTimeout(r, n * 1000));

test('catch-up: every kind of new song is offered, then added at the end in the owner’s order; a second tap adds nothing', { skip }, async () => {
  const x = await joined({ title: 'First' });
  const own = await job(x.b, { url: yt(), title: 'Theirs' });
  await addTo(x.b, x.id, own);
  assert.equal(await offered(x.b, x.id), null, 'just joined: no card');
  noCatchUp(await catchUp(x.b, randomUUID()), 404, 'NOT_FOUND');
  assert.deepEqual((await catchUp(x.b, x.id)).body, { added: [] });

  const url = yt();
  const link = await job(x.a, { url, title: 'Link song' });
  const upload = await job(x.a, { title: 'Upload song' });
  const demo = await job(x.a, { title: 'Demo song', demo: true });
  const goneLink = await job(x.a, { url: yt(), title: 'Gone link' });
  const goneUpload = await job(x.a, { title: 'Gone upload' });
  const items = [];
  for (const j of [link, upload, demo, goneLink, goneUpload]) items.push(await addTo(x.a, x.s.id, j));
  await pool.query('DELETE FROM jobs WHERE id = ANY($1::uuid[])', [[goneLink, goneUpload]]);
  as(x.a);
  await m.songs.PUT(req({ order: [items[2], x.s.items[0], items[0], items[1], items[3], items[4]] }), ctx({ id: x.s.id }));

  const card = await offered(x.b, x.id);
  assert.deepEqual(card, { count: 5, titles: ['Demo song', 'Link song', 'Upload song'], latest: card.latest });
  assert.equal(new Date(card.latest).toISOString(), card.latest);
  assert.equal(await offered(x.a, x.s.id), null, 'never for the owner');
  const spent = async () => [await counts(x.b), await counts(x.a)];
  const before = await spent();
  const r = await catchUp(x.b, x.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  const rows = await rowsOf(x.id);
  assert.deepEqual(rows.map((q) => [q.position, q.title, q.source, q.job_id, q.shared_job_id]), [
    [0, 'First', 'link', null, x.j],
    [1, 'Theirs', 'link', own, null],
    [2, 'Demo song', 'demo', demo, null],
    [3, 'Link song', 'link', null, link],
    [4, 'Upload song', 'upload', null, upload],
    [5, 'Gone link', 'link', null, null],
    [6, 'Gone upload', 'upload', null, null],
  ]);
  assert.equal(rows[3].youtube_url, url);
  assert.deepEqual(r.body, { added: rows.slice(2).map((q) => q.item_id) });
  assert.deepEqual(await spent(), before, 'no job, no charge');
  assert.equal((await readChords(x.b, x.id, rows[3].item_id)).body.available, true, 'its chords show at once');
  assert.equal(await offered(x.b, x.id), null);
  assert.deepEqual((await catchUp(x.b, x.id)).body, { added: [] });
  assert.equal((await rowsOf(x.id)).length, 7);
  assert.equal((await rowsOf(x.s.id)).length, 6, 'the owner’s set is untouched');
});

test('catch-up: nothing in the read or the answer says whose the songs are, and opening a set costs one query more', { skip }, async () => {
  const x = await joined();
  const url = yt();
  const j = await job(x.a, { url, title: 'New one' });
  const item = await addTo(x.a, x.s.id, j);
  const queries = async (u, id) => { globalThis.__joinSql = []; await detail(u, id); return globalThis.__joinSql.length; };
  assert.deepEqual([await queries(x.b, x.id), await queries(x.a, x.s.id)], [3, 2]);
  const said = JSON.stringify([await detail(x.b, x.id), (await catchUp(x.b, x.id)).body, await detail(x.b, x.id)]);
  assert.match(said, /New one/);
  for (const secret of [j, x.j, item, url, url.slice(-11), x.a.user_id, x.a.email, x.s.id, x.token]) assert.ok(!said.includes(secret), secret);
});

test('catch-up: an untitled new song uses its audio’s title, else "Untitled song"', { skip }, async () => {
  const x = await joined();
  const late = await job(x.a, { url: yt(), title: 'Late title' });
  await addTo(x.a, x.s.id, late);
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: null }));
  await pool.query('UPDATE set_list_songs SET title = NULL WHERE job_id = $1', [late]);
  assert.deepEqual((await offered(x.b, x.id)).titles, ['Late title', 'Untitled song']);
});

test('catch-up: a song the member took out never comes back, whether it came with the join, a catch-up or a second join', { skip }, async () => {
  const x = await joined({ title: 'First' });
  await takeOut(x.b, x.id, x.item);
  assert.equal(await offered(x.b, x.id), null);
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'Second' }));
  assert.deepEqual((await offered(x.b, x.id)).titles, ['Second']);
  const [second] = (await catchUp(x.b, x.id)).body.added;
  assert.deepEqual(await titlesOf(x.id), ['Second']);
  await takeOut(x.b, x.id, second); // the copy is empty: only joined_at remembers
  assert.equal(await offered(x.b, x.id), null);
  assert.deepEqual((await catchUp(x.b, x.id)).body, { added: [] });

  as(x.b);
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.id }))).status, 204);
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'Third' }));
  const again = (await joinAs(x.b, x.token)).body.set.id;
  const rows = await rowsOf(again);
  assert.deepEqual(rows.map((q) => q.title), ['First', 'Second', 'Third']);
  await takeOut(x.b, again, rows[2].item_id);
  assert.equal(await offered(x.b, again), null);
});

test('catch-up: a song the copy already has is not offered: their own link, a demo song, or an upload the owner put back', { skip }, async () => {
  const x = await joined();
  const url = yt();
  await addTo(x.b, x.id, await job(x.b, { url, title: 'Same link' }));
  const demo = await job(x.a, { title: 'Demo', demo: true });
  await addTo(x.b, x.id, demo);
  const upload = await job(x.a, { title: 'Upload' });
  const item = await addTo(x.a, x.s.id, upload);
  assert.equal((await catchUp(x.b, x.id)).body.added.length, 1);
  await takeOut(x.a, x.s.id, item);
  for (const j of [upload, demo, await job(x.a, { url, title: 'Same link' })]) await addTo(x.a, x.s.id, j);
  assert.equal(await offered(x.b, x.id), null);
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'Really new' }));
  assert.deepEqual([(await offered(x.b, x.id)).count, (await catchUp(x.b, x.id)).body.added.length], [1, 1]);
  assert.equal((await rowsOf(x.id)).length, 5);
});

test('catch-up: no card and a refusal once the link is off, the set is deleted, the owner is gone, or the copy is not theirs', { skip }, async () => {
  const grown = async () => {
    const x = await joined();
    await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
    assert.equal((await offered(x.b, x.id)).count, 1);
    return x;
  };
  const nothing = async (x, why) => {
    assert.equal(await offered(x.b, x.id), null, why);
    noCatchUp(await catchUp(x.b, x.id), 404, 'NOT_FOUND');
    assert.equal((await rowsOf(x.id)).length, 1, why);
  };
  let x = await grown();
  await turnOff(x.a, x.s.id);
  await nothing(x, 'link off');
  const newer = await turnOn(x.a, x.s.id);
  await nothing(x, 'a newer link is not the one they joined through');
  as(x.b);
  await m.list.DELETE(req(), ctx({ id: x.id }));
  x.id = (await joinAs(x.b, newer)).body.set.id;
  await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
  assert.equal((await offered(x.b, x.id)).count, 1, 'joined again through the newer link: offered again');

  x = await grown();
  as(x.a);
  await m.list.DELETE(req(), ctx({ id: x.s.id }));
  await nothing(x, 'set deleted');

  // A set written after the deletion survives 044's trigger, so only the check on the owner refuses it.
  x = await grown();
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [x.a.user_id]);
  const left = await set(x.a, 'Left behind', [await job(x.a, { url: yt() })]);
  await turnOn(x.a, left.id);
  await pool.query(
    `INSERT INTO set_list_share_members (share_id, user_id, copied_set_list_id, joined_at)
     SELECT id, $2, $3, now() - interval '1 day' FROM set_list_shares WHERE set_list_id = $1`, [left.id, x.b.user_id, x.id]);
  await nothing(x, 'owner’s account deleted');

  x = await grown();
  const stranger = await user();
  noCatchUp(await catchUp(stranger, x.id), 404, 'NOT_FOUND');
  noCatchUp(await catchUp(x.a, x.id), 404, 'NOT_FOUND');
  noCatchUp(await catchUp(x.a, x.s.id), 404, 'NOT_FOUND');
  noCatchUp(await catchUp(x.b, 'nope'), 404, 'NOT_FOUND');
  noCatchUp(await catchUp(null, x.id), 401, 'AUTH_REQUIRED');
  assert.equal((await rowsOf(x.id)).length, 1);
  // A copy nobody joined for (no member row), its songs still carrying shared charts.
  await pool.query('DELETE FROM set_list_share_members WHERE copied_set_list_id = $1', [x.id]);
  assert.equal((await detail(x.b, x.id)).from_share, true);
  await nothing(x, 'no membership');
});

test('catch-up: over 200 songs it adds none and says so; with room again it adds them all', { skip }, async () => {
  const x = await joined();
  await pool.query(
    `INSERT INTO set_list_songs (set_list_id, source, title, position) SELECT $1, 'upload', 'S' || n, n FROM generate_series(1, 198) n`, [x.id]);
  for (const title of ['New 1', 'New 2']) await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title }));
  noCatchUp(await catchUp(x.b, x.id), 409, 'SET_LIST_FULL');
  assert.match(CATCH_UP_COPY.SET_LIST_FULL, new RegExp(`up to ${MAX_SET_LIST_SONGS} songs`));
  assert.equal((await rowsOf(x.id)).length, 199);
  assert.equal((await offered(x.b, x.id)).count, 2, 'still offered');
  await takeOut(x.b, x.id, (await rowsOf(x.id))[5].item_id);
  assert.equal((await catchUp(x.b, x.id)).body.added.length, 2, 'exactly 200 fit');
  assert.deepEqual((await titlesOf(x.id)).slice(-2), ['New 1', 'New 2']);
});

test('catch-up: too many taps from one address: 429 with Retry-After, before any database work', { skip }, async () => {
  const b = await user();
  const from = { 'x-forwarded-for': '203.0.113.77' };
  for (let i = 0; i < m.rate.DEFAULT_JOB_READ_RATE_LIMIT; i += 1) await catchUp(b, 'bad', from);
  globalThis.__joinSql = [];
  const r = await catchUp(b, randomUUID(), from);
  noCatchUp(r, 429, 'RATE_LIMITED');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.deepEqual(globalThis.__joinSql, []);
});

test('catch-up: a failed write answers 500 and leaves the copy and the offer as they were', { skip }, async () => {
  const x = await joined();
  await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
  globalThis.__joinBefore = async (t) => { if (/SET joined_at/.test(t)) throw new Error('boom'); };
  noCatchUp(await catchUp(x.b, x.id), 500, 'INTERNAL_ERROR');
  globalThis.__joinBefore = null;
  assert.equal((await rowsOf(x.id)).length, 1);
  assert.equal((await offered(x.b, x.id)).count, 1);
});

test('RACE: two taps at once add the songs once', { skip }, async () => {
  const x = await joined();
  for (let i = 0; i < 2; i += 1) await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
  const arrived = hold(OWNER_ROW_LOCK, 2);
  const r = await Promise.all([catchUp(x.b, x.id), catchUp(x.b, x.id)]);
  assert.equal(arrived(), 2);
  assert.deepEqual(r.map((q) => [q.status, q.body.added?.length]).sort(), [[200, 0], [200, 2]], JSON.stringify(r.map((q) => q.body)));
  assert.equal((await rowsOf(x.id)).length, 3);
});

test('RACE: the member adds a song of their own while a catch-up runs: both land, and positions stay whole', { skip }, async () => {
  const x = await joined();
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'New' }));
  const own = await job(x.b, { url: yt(), title: 'Own' });
  const arrived = hold(/count\(\*\)::int AS n FROM public\.set_list_songs/, 2);
  const tap = catchUp(x.b, x.id);
  const add = m.songs.POST(req({ job_id: own }), ctx({ id: x.id }));
  assert.deepEqual((await Promise.all([tap, add])).map((q) => q.status < 300), [true, true]);
  assert.equal(arrived(), 2);
  const rows = await rowsOf(x.id);
  assert.deepEqual([rows.map((q) => q.position), rows.map((q) => q.title).sort()], [[0, 1, 2], ['A song', 'New', 'Own']]);
});

test('RACE: the link goes off, or the copy is deleted, while a catch-up waits: refused, nothing added', { skip }, async () => {
  for (const sql of ['UPDATE set_list_shares SET revoked_at = now() WHERE set_list_id = $1', 'DELETE FROM set_lists WHERE id = $2']) {
    const x = await joined();
    await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
    let hit = 0;
    globalThis.__joinBefore = async (t) => {
      if (!COPY_ROW_LOCK.test(t)) return;
      hit += 1;
      await pool.query(`WITH ids AS (SELECT $1::uuid, $2::uuid) ${sql}`, [x.s.id, x.id]);
    };
    noCatchUp(await catchUp(x.b, x.id), 404, 'NOT_FOUND');
    globalThis.__joinBefore = null;
    assert.equal(hit, 1);
    assert.ok((await rowsOf(x.id)).length <= 1);
  }
});

// Each transaction below begins first and gets the row last: now() would date it before the other one.
/** Stop the first transaction to reach `re`, run `meanwhile`, then let it go on. */
async function overtake(re, start, meanwhile) {
  let reached;
  const there = new Promise((r) => { reached = r; });
  let go;
  const on = new Promise((r) => { go = r; });
  let first = true;
  globalThis.__joinBefore = async (t) => { if (first && re.test(t)) { first = false; reached(); await on; } };
  const running = start();
  await there;
  await seconds(0.02);
  const got = await meanwhile();
  await seconds(0.02);
  go();
  const r = await running;
  globalThis.__joinBefore = null;
  return [r, got];
}

test('ORDER: a song whose add began before the join or the catch-up but landed after it is still offered', { skip }, async () => {
  const x = await joined();
  const c = await user();
  const late = async (title, meanwhile) => {
    const j = await job(x.a, { url: yt(), title });
    as(x.a);
    return overtake(COPY_ROW_LOCK, () => m.songs.POST(req({ job_id: j }), ctx({ id: x.s.id })), meanwhile);
  };
  const [, r] = await late('Late 1', () => joinAs(c, x.token));
  assert.deepEqual((await offered(c, r.body.set.id)).titles, ['Late 1']);
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'Late 2' }));
  await late('Late 3', () => catchUp(c, r.body.set.id));
  assert.deepEqual((await offered(c, r.body.set.id)).titles, ['Late 3']);
});

test('ORDER: a song added while a join, a second join or a catch-up waits comes with it, and once taken out stays out', { skip }, async () => {
  const x = await joined();
  const c = await user();
  const during = async (title, start) => overtake(OWNER_ROW_LOCK, start, async () => {
    const j = await job(x.a, { url: yt(), title });
    await addTo(x.a, x.s.id, j);
  });
  const goneFor = async (id, title) => {
    const row = (await rowsOf(id)).find((q) => q.title === title);
    assert.ok(row, title);
    await takeOut(c, id, row.item_id);
    assert.equal(await offered(c, id), null, title);
  };
  let [r] = await during('In the join', () => joinAs(c, x.token));
  await goneFor(r.body.set.id, 'In the join');
  await addTo(x.a, x.s.id, await job(x.a, { url: yt() }));
  await during('In the catch-up', () => catchUp(c, r.body.set.id));
  await goneFor(r.body.set.id, 'In the catch-up');
  as(c);
  await m.list.DELETE(req(), ctx({ id: r.body.set.id }));
  [r] = await during('In the second join', () => joinAs(c, x.token));
  await goneFor(r.body.set.id, 'In the second join');
});

test('ORDER: a copy shared on offers its own catch-up to the next person', { skip }, async () => {
  const x = await joined();
  await addTo(x.a, x.s.id, await job(x.a, { url: yt(), title: 'Passed on' }));
  const token = await turnOn(x.b, x.id);
  const c = await user();
  as(x.b);
  const [, r] = await overtake(OWNER_ROW_LOCK, () => catchUp(x.b, x.id), () => joinAs(c, token));
  assert.deepEqual((await offered(c, r.body.set.id)).titles, ['Passed on']);
});

test('the paths the page calls, and no em-dash in what it says', () => {
  assert.deepEqual([joinApi('T'), catchUpApi('S'), itemChordsApi('S', 'I'), itemAudioApi('S', 'I')], ['/api/s/T/join', '/api/set-lists/S/catch-up', '/api/set-lists/S/items/I/chords', '/api/set-lists/S/items/I/audio']);
  for (const s of [...Object.values(JOIN_COPY), ...Object.values(CATCH_UP_COPY), NO_LINK_MSG]) assert.doesNotMatch(s, /—|\bfree\b/i);
});
