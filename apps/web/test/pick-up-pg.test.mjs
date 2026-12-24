// GET /api/users/me/pick-up against a REAL Postgres (all migrations applied): the home page's
// "Pick up where you left off" card (lib/pick-up.ts). What must hold:
//   * signed out -> 401 and no query; a cross-site fetch -> 403;
//   * OWNER ONLY: someone else's song answers exactly as a missing one (song: null);
//   * a song that is gone (expired past JOB_RETAINED_UNTIL_SQL, deleted) or not finished is
//     skipped; the newest owned, done, kept id in the browser's order wins;
//   * minutes_this_week counts only the caller's own play_minutes since the week start;
//     other users' minutes, other events and last week's rows do not count;
//   * `making` (29B QA R2): the caller's NEWEST job still being made (queued or a working
//     stage), whatever ids are sent; never done, failed, a demo, expired or someone else's.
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
  // One lock shared with practice-events-pg.test.mjs: that file DROPs/ALTERs/RENAMEs practice_events while
  // this one holds row locks in a long transaction; run in parallel they deadlock (R2 B2).
  await client.query("SELECT pg_advisory_lock(hashtext('test:practice_events'))");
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
const RUNNING = { id: ids.running, label: 'Still making' };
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
  assert.deepEqual(res.body, { song: null, making: RUNNING, minutes_this_week: 0 });
  as(OTHER);
  res = await get({ ids: ids.mine });
  assert.deepEqual(res.body, { song: null, making: null, minutes_this_week: 0 }, 'my song being made is not theirs');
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
  assert.deepEqual(res.body, { song: { id: ids.theirs, label: 'Someone else' }, making: null, minutes_this_week: 5 });
});

// ---- R1 (PR #1056 review, Fable + Sonnet): origin, caching and DB-error rules. ----

test('R1: every non-same-origin Sec-Fetch-Site is refused; every answer is private, no-store', { skip }, async () => {
  as(ME);
  for (const site of ['cross-site', 'same-site', 'none']) {
    const res = await get({ ids: ids.mine }, { 'sec-fetch-site': site });
    assert.equal(res.status, 403, site);
    assert.equal(res.headers['Cache-Control'], 'private, no-store', site);
    assert.deepEqual(globalThis.__puQueries, [], site);
  }
  const ok = await get({ ids: ids.mine }, { 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['Cache-Control'], 'private, no-store');
  const old = await get({ ids: ids.mine });
  assert.equal(old.status, 200, 'no Sec-Fetch-Site (older browser): allowed');
  assert.equal(old.headers['Cache-Control'], 'private, no-store');
});

test('R1: no song to pick up -> no minutes read; practice_events missing (42P01) -> 0, not a 500', { skip }, async () => {
  as(ME);
  await minutes(ME, 2);
  let res = await get({ ids: ids.theirs, since: weekAgo() });
  assert.deepEqual(res.body, { song: null, making: RUNNING, minutes_this_week: 0 });
  assert.equal(globalThis.__puQueries.filter((t) => t.includes('practice_events')).length, 0, 'the minutes query is not run without a song');
  await client.query('SAVEPOINT pu_gone');
  await client.query('ALTER TABLE public.practice_events RENAME TO practice_events_gone');
  await client.query('SAVEPOINT pu_q');
  const realQuery = client.query.bind(client);
  globalThis.__puClient = {
    query: async (t, p) => {
      try {
        return await realQuery(t, p);
      } catch (e) {
        await realQuery('ROLLBACK TO SAVEPOINT pu_q');
        throw e;
      }
    },
  };
  try {
    res = await get({ ids: ids.mine, since: weekAgo() });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { song: { id: ids.mine, label: 'Mine newest' }, making: RUNNING, minutes_this_week: 0 });
  } finally {
    globalThis.__puClient = client;
    await client.query('ROLLBACK TO SAVEPOINT pu_gone');
  }
});

test('R1: minutes — a missing table reads 0; any other DB error is a 500, not a silent 0', { skip }, async () => {
  as(ME);
  const broken = (code) => ({
    query: (t, p) => (String(t).includes('practice_events') ? Promise.reject(Object.assign(new Error('x'), { code })) : client.query(t, p)),
  });
  const realError = console.error;
  console.error = () => {};
  try {
    globalThis.__puClient = broken('42P01');
    const res = await get({ ids: ids.mine });
    assert.equal(res.status, 200);
    assert.equal(res.body.minutes_this_week, 0);
    globalThis.__puClient = broken('57014');
    const bad = await get({ ids: ids.mine });
    assert.equal(bad.status, 500);
    assert.equal(bad.body.error_code, 'INTERNAL_ERROR');
    assert.equal(bad.headers['Cache-Control'], 'private, no-store');
  } finally {
    console.error = realError;
    globalThis.__puClient = client;
  }
});

test('R2: the route clamps `since` — rows older than the window never count, a future value falls back', { skip }, async () => {
  as(ME);
  await client.query('SAVEPOINT pu_r2');
  try {
    await client.query('DELETE FROM public.practice_events WHERE user_id = $1::uuid', [ME]);
    await minutes(ME, 2);
    await minutes(ME, 7, "interval '30 days'");
    for (const since of ['0', '1', String(Date.now() - 30 * 86_400_000), String(Date.now() + 86_400_000), 'abc']) {
      const res = await get({ ids: ids.mine, since });
      assert.equal(res.body.minutes_this_week, 2, since);
    }
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT pu_r2');
  }
});

// ---- 29B QA R2: a song still being made is answered, so Back from its waiting page shows it. ----

test('QA R2: making is my NEWEST queued/working song, ids or not; never done, failed, demo, expired or theirs', { skip }, async () => {
  as(ME);
  await client.query('SAVEPOINT pu_making');
  try {
    const add = (id, user, status, { title = null, ago = '1 minute', expires = "now() + interval '1 day'", demo = false, upload = null } = {}) =>
      client.query(
        `INSERT INTO jobs (id, loop_length_bars, client_ip_hash, status, input_kind, youtube_url, upload_r2_key, original_filename,
                           title, user_id, created_at, expires_at, is_demo)
         VALUES ($1::uuid, 4, 'pg-test', $2, $3, $4, $5, $6, $7, $8::uuid, now() - $9::interval, ${expires}, $10)`,
        [id, status, upload ? 'upload' : 'youtube', upload ? null : 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          upload ? `uploads/${id}` : null, upload, title, user, ago, demo],
      );
    // Each of these is NEWER than ids.running (2 hours old) and must still not be answered.
    await add(randomUUID(), ME, 'done', { title: 'Done newer' });
    await add(randomUUID(), ME, 'failed', { title: 'Failed newer' });
    await add(randomUUID(), ME, 'queued', { title: 'Demo', demo: true });
    await add(randomUUID(), ME, 'queued', { title: 'Expired', expires: "now() - interval '1 minute'" });
    await add(randomUUID(), OTHER, 'queued', { title: 'Theirs' });
    let res = await get({ ids: ids.mine });
    assert.deepEqual(res.body.making, RUNNING, 'only the real one in progress');
    assert.deepEqual(res.body.song, { id: ids.mine, label: 'Mine newest' }, 'the done song is answered as before');
    res = await get({});
    assert.deepEqual(res.body.making, RUNNING, 'no ids: still answered');
    assert.equal(res.body.song, null);

    // Every working stage counts; the newest wins; an upload is named by its file; no name -> null.
    for (const [i, status] of ['queued', 'downloading', 'extracting', 'uploading'].entries()) {
      const id = randomUUID();
      await add(id, ME, status, { ago: `${50 - i} minutes` });
      res = await get({ ids: ids.mine });
      assert.deepEqual(res.body.making, { id, label: null }, status);
    }
    const up = randomUUID();
    await add(up, ME, 'queued', { ago: '10 seconds', upload: 'my-song.mp3' });
    res = await get({ ids: ids.mine });
    assert.deepEqual(res.body.making, { id: up, label: 'my-song.mp3' });
    // Review R1: the title beats the file name; a blank title falls back to the file name.
    const both = randomUUID();
    await add(both, ME, 'queued', { ago: '5 seconds', title: 'Named song', upload: 'file.mp3' });
    res = await get({ ids: ids.mine });
    assert.deepEqual(res.body.making, { id: both, label: 'Named song' }, 'title wins over the file name');
    const blank = randomUUID();
    await add(blank, ME, 'queued', { ago: '2 seconds', title: '   ', upload: 'blank-title.mp3' });
    res = await get({ ids: ids.mine });
    assert.deepEqual(res.body.making, { id: blank, label: 'blank-title.mp3' }, 'a blank title falls back to the file name');
    as(OTHER);
    res = await get({ ids: ids.theirs });
    assert.equal(res.body.making.label, 'Theirs', 'theirs, for them');
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT pu_making');
  }
});
