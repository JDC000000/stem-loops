// GET /api/users/me/pick-up against a REAL Postgres (all migrations applied): the home page's
// "Pick up where you left off" card (lib/pick-up.ts). What must hold:
//   * signed out -> 401 and no query; a cross-site fetch -> 403;
//   * OWNER ONLY: someone else's song answers exactly as a missing one (song: null);
//   * a song that is gone (expired past JOB_RETAINED_UNTIL_SQL, deleted) or not finished is
//     skipped; the newest owned, done, kept id in the browser's order wins;
//   * minutes_this_week counts only the caller's own play_minutes since the week start;
//     other users' minutes, other events and last week's rows do not count.
//
// Everything runs in ONE transaction that is rolled back. Skips locally without a LOCAL
// DATABASE_URL and FAILS under CI=true (a skipped gate is not a pass).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

const graph = buildModuleGraph({
  name: 'pick-up-pg',
  entries: ['app/api/users/me/pick-up/route.ts'],
  overrides: {
    'lib/db.ts': `export const db = { query: (t, p) => { (globalThis.__puQueries ??= []).push(String(t)); return globalThis.__puClient.query(t, p); } };`,
    'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__puUser ?? null;',
  },
  packages: {
    '@sentry/nextjs': 'export const captureException = (e) => { (globalThis.__puSentry ??= []).push(e); }; export const captureMessage = () => {};',
    'next/server': `export class NextResponse {
        constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.headers = init.headers ?? {}; }
        static json(body, init = {}) { return new NextResponse(body, init); }
      }
      export class NextRequest {}`,
  },
});
const route = await import(graph.url('app/api/users/me/pick-up/route.ts'));

let client;
const EMAIL_PREFIX = 'test-web-pick-up-';
const ME = randomUUID();
const OTHER = randomUUID();
const ids = {
  mine: randomUUID(),
  mineOlder: randomUUID(),
  expired: randomUUID(),
  running: randomUUID(),
  theirs: randomUUID(),
  untitled: randomUUID(),
};

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  await client.query('BEGIN');
  globalThis.__puClient = client;
  for (const id of [ME, OTHER]) {
    await client.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`]);
  }
  const job = (id, user, status, title, expiresSql = "now() + interval '1 day'") =>
    client.query(
      `INSERT INTO jobs (id, loop_length_bars, client_ip_hash, status, youtube_url, title, user_id, created_at, expires_at)
       VALUES ($1::uuid, 4, 'pg-test', $2, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', $3, $4::uuid, now() - interval '2 hours', ${expiresSql})`,
      [id, status, title, user],
    );
  await job(ids.mine, ME, 'done', 'Mine newest');
  await job(ids.mineOlder, ME, 'done', 'Mine older');
  await job(ids.expired, ME, 'done', 'Expired', "now() - interval '1 hour'");
  await job(ids.running, ME, 'separating', 'Still making');
  await job(ids.theirs, OTHER, 'done', 'Someone else');
  await job(ids.untitled, ME, 'done', null);
});

after(async () => {
  if (!client) return;
  await client.query('ROLLBACK').catch(() => {});
  await client.end();
});

const req = (params, headers = {}) => ({
  headers: new Headers(headers),
  nextUrl: new URL(`https://stem-loops.com/api/users/me/pick-up?${new URLSearchParams(params)}`),
});
const as = (user) => {
  globalThis.__puUser = user ? { user_id: user, email: 'x' } : null;
};
async function get(params, headers) {
  globalThis.__puQueries = [];
  const res = await route.GET(req(params, headers));
  return res;
}
const minutes = (user, n, ago = "interval '1 hour'", name = 'play_minutes') =>
  client.query(
    `INSERT INTO public.practice_events (user_id, name, prop, created_at)
     SELECT $1::uuid, $2, 'no', now() - ${ago} FROM generate_series(1, $3::int)`,
    [user, name, n],
  );
const weekAgo = () => String(Date.now() - 3 * 86_400_000);

test('signed out: 401 and no query', { skip }, async () => {
  as(null);
  const res = await get({ ids: ids.mine });
  assert.equal(res.status, 401);
  assert.equal(res.body.error_code, 'AUTH_REQUIRED');
  assert.deepEqual(globalThis.__puQueries, []);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
});

test('a cross-site fetch is refused before any read', { skip }, async () => {
  as(ME);
  const res = await get({ ids: ids.mine }, { 'sec-fetch-site': 'cross-site' });
  assert.equal(res.status, 403);
  assert.deepEqual(globalThis.__puQueries, []);
  const ok = await get({ ids: ids.mine }, { 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.status, 200);
});

test('owner only: someone else\'s song is answered as missing, for them and for me', { skip }, async () => {
  as(ME);
  let res = await get({ ids: ids.theirs });
  assert.deepEqual(res.body, { song: null, minutes_this_week: 0 });
  as(OTHER);
  res = await get({ ids: ids.mine });
  assert.deepEqual(res.body, { song: null, minutes_this_week: 0 });
});

test('the first owned, done, kept id in the browser\'s order wins; gone and unfinished are skipped', { skip }, async () => {
  as(ME);
  let res = await get({ ids: [ids.expired, ids.theirs, ids.running, ids.mineOlder, ids.mine].join(',') });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.song, { id: ids.mineOlder, label: 'Mine older' });
  res = await get({ ids: [ids.mine, ids.mineOlder].join(',') });
  assert.deepEqual(res.body.song, { id: ids.mine, label: 'Mine newest' });
  res = await get({ ids: [ids.expired, ids.running].join(',') });
  assert.equal(res.body.song, null, 'song gone or not finished: nothing to pick up');
  res = await get({ ids: randomUUID() });
  assert.equal(res.body.song, null, 'deleted (never existed here)');
  res = await get({ ids: 'not-a-uuid' });
  assert.equal(res.body.song, null);
});

test('a song with no title gets a neutral label, never a URL or an id', { skip }, async () => {
  as(ME);
  const res = await get({ ids: ids.untitled });
  assert.equal(res.body.song.id, ids.untitled);
  assert.equal(res.body.song.label, 'YouTube song');
});

test('minutes: only my play_minutes since the week start count', { skip }, async () => {
  as(ME);
  let res = await get({ ids: ids.mine, since: weekAgo() });
  assert.equal(res.body.minutes_this_week, 0);
  await minutes(ME, 3);
  await minutes(OTHER, 5);
  await minutes(ME, 4, "interval '1 hour'", 'play_start');
  await minutes(ME, 6, "interval '5 days'");
  res = await get({ ids: ids.mine, since: weekAgo() });
  assert.equal(res.body.minutes_this_week, 3, 'not other users, not other events, not before the week start');
  // A bogus `since` falls back to the last 7 days (it can only change my own number).
  res = await get({ ids: ids.mine, since: '0' });
  assert.equal(res.body.minutes_this_week, 9);
  as(OTHER);
  res = await get({ ids: ids.theirs, since: weekAgo() });
  assert.deepEqual(res.body, { song: { id: ids.theirs, label: 'Someone else' }, minutes_this_week: 5 });
});
