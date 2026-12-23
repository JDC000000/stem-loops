// POST /api/events (practice events, KPI board) loaded from the REAL module graph: the route,
// the closed list (lib/practice-allowlist.ts), the limiter (lib/events-rate-limit.ts), the IP
// hash and the INSERT (lib/practice-events-server.ts). Stubbed: the DB pool (a recorder that
// can fail with a given code), the Supabase client (@supabase/ssr + next/headers: the REAL
// lib/auth/supabase.ts lookupUser classifies what it returns, #799), Sentry and next/server.
// The real-Postgres half (the table, its CHECKs, RLS, idempotence) is practice-events-pg.test.mjs.
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withoutComments } from './helpers/code-only.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(WEB, '..', '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 'events-route',
  entries: ['app/api/events/route.ts', 'lib/play/types.ts'],
  overrides: {
    'lib/db.ts': `export const db = { query: async (t, p) => globalThis.__ev.query(t, p) };`,
  },
  packages: {
    // What supabase-js's auth.getUser() returns: signed out = AuthSessionMissingError (no
    // cookie / no access token); __ev.authError = any other error it RETURNS; userThrows = it throws.
    '@supabase/ssr': `export function createBrowserClient() { throw new Error('server only'); }
      export function createServerClient() {
        return { auth: { getUser: async () => {
          const s = globalThis.__ev;
          s.getUser += 1;
          if (s.userThrows) throw new Error('auth down');
          if (s.authError) return { data: { user: null }, error: s.authError };
          if (s.user) return { data: { user: { id: s.user.user_id, email: s.user.email, user_metadata: {} } }, error: null };
          return { data: { user: null }, error: s.noErrorWhenSignedOut ? null : { name: 'AuthSessionMissingError', message: 'Auth session missing!', status: 400 } };
        } } };
      }`,
    'next/headers': 'export function cookies() { return { getAll: () => [], set() {} }; }',
    '@sentry/nextjs': 'export const captureException = (e) => { globalThis.__ev.sentry.push(e); }; export const captureMessage = () => {};',
    'next/server': `export class NextResponse {
        constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.headers = new Map(Object.entries(init.headers ?? {})); }
        static json() { throw new Error('the events route never answers with a JSON body'); }
      }
      export class NextRequest {}`,
  },
});

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://example.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'test-anon-key';
const route = await import(graph.url('app/api/events/route.ts'));
const AL = await import(graph.url('lib/practice-allowlist.ts'));
const RL = await import(graph.url('lib/events-rate-limit.ts'));
const SV = await import(graph.url('lib/practice-events-server.ts'));
const CI = await import(graph.url('lib/client-ip.ts'));
const { PLAYABLE_STEMS } = await import(graph.url('lib/play/types.ts'));

const HOST = 'stem-loops.com';
const USER = { user_id: '6a0e7c52-1b2d-4c3e-8f40-5a6b7c8d9e0f', email: 'a@example.test' };
const OTHER = { user_id: '0b1c2d3e-4f50-4617-8899-aabbccddeeff', email: 'b@example.test' };

beforeEach(() => {
  RL._resetEventsWindows();
  globalThis.__ev = {
    user: null,
    userThrows: false,
    authError: null,
    noErrorWhenSignedOut: false,
    getUser: 0,
    sentry: [],
    queries: [],
    fail: null,
    query: async (text, params) => {
      globalThis.__ev.queries.push({ text: text.replace(/\s+/g, ' ').trim(), params });
      if (globalThis.__ev.fail) throw globalThis.__ev.fail;
      return { rows: [], rowCount: params[2].length };
    },
  };
});

let bodyReads = 0;
function req(body, { ip = '203.0.113.7', origin = `https://${HOST}`, raw = false } = {}) {
  const h = { host: HOST, 'x-forwarded-for': ip, 'content-type': 'text/plain;charset=UTF-8' };
  if (origin !== null) h.origin = origin;
  return {
    headers: new Headers(h),
    text: async () => { bodyReads += 1; return raw ? body : JSON.stringify(body); },
  };
}
const ev = (name, prop) => ({ name, prop });
const batch = (...events) => ({ events });
const post = (body, opts) => route.POST(req(body, opts));
const ev0 = () => globalThis.__ev;

// ─── happy path ─────────────────────────────────────────────────────────────

test('a valid batch: 204, an EMPTY body (no echo), private no-store, one INSERT of exactly those events', async () => {
  const r = await post(batch(ev('play_start', 'no'), ev('play_minutes', 'no'), ev('loop_set', null)));
  assert.equal(r.status, 204);
  assert.equal(r.body, null);
  assert.equal(r.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(ev0().queries.length, 1);
  const q = ev0().queries[0];
  assert.match(q.text, /^INSERT INTO public\.practice_events \(user_id, anon_hash, name, prop\) SELECT \$1::uuid, \$2::text, e\.name, e\.prop FROM unnest\(\$3::text\[\], \$4::text\[\]\) AS e\(name, prop\)$/);
  assert.deepEqual(q.params.slice(2), [['play_start', 'play_minutes', 'loop_set'], ['no', 'no', null]]);
});

test('every one of the 8 events, with each listed value, is accepted', async () => {
  for (const [name, values] of Object.entries(AL.PRACTICE_EVENT_PROPS)) {
    for (const prop of values ?? [null]) {
      const r = await post(batch(ev(name, prop)), { ip: `198.51.100.${(name.length * 7 + String(prop).length) % 250}` });
      assert.equal(r.status, 204, `${name} ${prop}`);
    }
  }
  assert.equal(ev0().queries.length, 2 + 2 + 12 + 1 + 3 + 6 + 2 + 1);
});

test('exactly 20 events is one batch; 21 is refused', async () => {
  const twenty = Array.from({ length: 20 }, () => ev('play_minutes', 'yes'));
  assert.equal((await post({ events: twenty })).status, 204);
  assert.equal(ev0().queries[0].params[2].length, 20);
  assert.equal((await post({ events: [...twenty, ev('loop_set', null)] })).status, 400);
  assert.equal(ev0().queries.length, 1);
});

// ─── user_id from the session only ──────────────────────────────────────────

test('signed in: user_id is the SESSION user and anon_hash is null', async () => {
  ev0().user = USER;
  assert.equal((await post(batch(ev('chords_view', 'detailed')))).status, 204);
  assert.deepEqual(ev0().queries[0].params.slice(0, 2), [USER.user_id, null]);
});

test('signed out, both ways supabase-js says so (AuthSessionMissingError, or no error and no user): stored as anonymous, as before (#799)', async () => {
  for (const noError of [false, true]) {
    ev0().noErrorWhenSignedOut = noError;
    const ip = noError ? '192.0.2.61' : '192.0.2.60';
    assert.equal((await post(batch(ev('loop_set', null)), { ip })).status, 204);
    assert.deepEqual(ev0().queries.at(-1).params.slice(0, 2), [null, SV.practiceAnonHash(ip)], `noError=${noError}`);
  }
  assert.equal(ev0().queries.length, 2);
});

test('an Auth ERROR (not "no session") drops the batch: 204, empty body, NO row (not anonymous), one session read (no retry), nothing to Sentry (#799)', async () => {
  const errors = [
    { name: 'AuthApiError', message: 'Internal Server Error', status: 500, code: 'unexpected_failure' },
    { name: 'AuthRetryableFetchError', message: 'fetch failed', status: 0 },
    { name: 'AuthApiError', message: 'invalid JWT', status: 403, code: 'bad_jwt' },
    { name: 'AuthApiError', message: 'Request rate limit reached', status: 429, code: 'over_request_rate_limit' },
    { name: 'AuthUnknownError', message: 'unexpected' },
    // RETRO877 note 1: a stale cookie. HTTP 400 like "no session", but another name: auth_error.
    { name: 'AuthApiError', message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400, code: 'refresh_token_not_found' },
  ];
  for (const [i, err] of errors.entries()) {
    ev0().authError = err;
    const before = ev0().getUser;
    const r = await post(batch(ev('play_start', 'no')), { ip: `192.0.2.${70 + i}` });
    assert.equal(r.status, 204, err.name);
    assert.equal(r.body, null, err.name);
    assert.equal(r.headers.get('Cache-Control'), 'private, no-store', err.name);
    assert.equal(ev0().getUser - before, 1, `${err.name}: read once, never retried`);
  }
  assert.equal(ev0().queries.length, 0, 'not one row, anonymous or otherwise');
  assert.equal(ev0().sentry.length, 0);
  // The same caller once Auth answers again: stored as who they are.
  ev0().authError = null;
  ev0().user = USER;
  assert.equal((await post(batch(ev('play_start', 'no')))).status, 204);
  assert.deepEqual(ev0().queries[0].params.slice(0, 2), [USER.user_id, null]);
});

test('an Auth error does not spend the per-user window (there is no user to charge)', async () => {
  ev0().authError = { name: 'AuthApiError', message: 'down', status: 503 };
  for (let i = 0; i < 20; i++) assert.equal((await post(batch(ev('loop_set', null)), { ip: `10.8.0.${i}` })).status, 204);
  ev0().authError = null;
  ev0().user = USER;
  assert.equal((await post(batch(ev('loop_set', null)), { ip: '10.8.1.1' })).status, 204);
  assert.equal(ev0().queries.length, 1);
});

test('a body that names a user (or anything else) is refused: the account never comes from the body', async () => {
  ev0().user = USER;
  for (const body of [
    { events: [ev('loop_set', null)], user_id: OTHER.user_id },
    { events: [{ name: 'loop_set', prop: null, user_id: OTHER.user_id }] },
    { events: [ev('loop_set', null)], anon_hash: 'x' },
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(ev0().queries.length, 0);
  assert.equal(ev0().getUser, 0, 'refused before the session is read');
});

test('signed out: user_id null, anon_hash = the one-week keyed hash of the caller IP (32 hex), never the jobs IP hash', async () => {
  const ip = '192.0.2.44';
  assert.equal((await post(batch(ev('set_list_add', null)), { ip })).status, 204);
  const [uid, anon] = ev0().queries[0].params;
  assert.equal(uid, null);
  assert.match(anon, /^[0-9a-f]{32}$/);
  assert.equal(anon, SV.practiceAnonHash(ip));
  assert.notEqual(anon, CI.hashIp(ip).slice(0, 32));
});

test('the anonymous hash rotates every Monday 00:00 UTC, and differs per IP', () => {
  const mon = Date.UTC(2026, 10, 30); // Monday 2026-11-30
  assert.equal(new Date(mon).getUTCDay(), 1);
  assert.equal(SV.practiceWeek(mon) - SV.practiceWeek(mon - 1), 1, 'Sunday 23:59:59.999 is the week before');
  assert.equal(SV.practiceWeek(mon + 7 * 86_400_000 - 1), SV.practiceWeek(mon), 'the whole week is one week');
  assert.equal(SV.practiceWeek(Date.UTC(1970, 0, 5)), 0);
  assert.equal(SV.practiceAnonHash('1.2.3.4', mon), SV.practiceAnonHash('1.2.3.4', mon + 6 * 86_400_000));
  assert.notEqual(SV.practiceAnonHash('1.2.3.4', mon), SV.practiceAnonHash('1.2.3.4', mon - 1));
  assert.notEqual(SV.practiceAnonHash('1.2.3.4', mon), SV.practiceAnonHash('1.2.3.5', mon));
  assert.equal(SV.practiceAnonHash('1.2.3.4', mon).length, 32);
});

test('the anonymous hash is keyed with IP_HASH_KEY (not a bare hash anyone can recompute)', async () => {
  const { createHash } = await import('node:crypto');
  const mon = Date.UTC(2026, 10, 30);
  const w = SV.practiceWeek(mon);
  const bare = createHash('sha256').update(`|practice-events|${w}|1.2.3.4`).digest('hex').slice(0, 32);
  const keyed = createHash('sha256').update(`dev-key|practice-events|${w}|1.2.3.4`).digest('hex').slice(0, 32);
  assert.notEqual(SV.practiceAnonHash('1.2.3.4', mon), bare);
  assert.equal(SV.practiceAnonHash('1.2.3.4', mon), keyed, 'dev/test key, as lib/secret-env.ts defaults it');
});

// ─── validation (all before the session and the database) ───────────────────

/** A listed word with something added before, after or around it, or re-cased: all OFF the list. */
const NEAR_MISS_PROPS = [
  ['play_start', 'no-3f2b9c1e'], ['play_start', 'yes1'], ['play_start', 'xno'], ['play_start', ''], ['play_start', 'Yes'],
  ['play_minutes', 'yes-0d5e6f7a'], ['play_minutes', 'nope'], ['play_minutes', 'ayes'],
  ['speed_change', '75x'], ['speed_change', '1000'], ['speed_change', '9'], ['speed_change', ' 90'],
  ['part_mute', 'drums/abc'], ['part_mute', 'kickdrums'], ['part_mute', 'drum'], ['part_mute', 'bass '],
  ['chords_view', 'simple!'], ['chords_view', 'nosimple'], ['chords_view', 'detail'],
];

test('bad bodies: 400, nothing stored, the session never read', async () => {
  const id = '3f2b9c1e-8a7d-4e2f-9b1c-0d5e6f7a8b9c';
  const cases = [
    ['not json', { raw: true, body: '{events:' }],
    ['empty batch', { body: { events: [] } }],
    ['array at the top', { body: [ev('loop_set', null)] }],
    ['null', { body: null }],
    ['events not an array', { body: { events: ev('loop_set', null) } }],
    ['unknown name', { body: batch(ev('signup', null)) }],
    ['inherited name', { body: batch(ev('toString', null)) }],
    ['inherited name with a word', { body: batch(ev('toString', 'yes')) }],
    ['inherited constructor', { body: batch(ev('constructor', 'no')) }],
    ['__proto__ as a name', { raw: true, body: '{"events":[{"name":"__proto__","prop":"yes"}]}' }],
    ['an id as a prop', { body: batch(ev('play_start', id)) }],
    ['a URL as a prop', { body: batch(ev('play_minutes', 'https://stem-loops.com/jobs/x')) }],
    ['a file name as a part', { body: batch(ev('part_mute', 'My Song.mp3')) }],
    ['an unoffered speed', { body: batch(ev('speed_change', '50')) }],
    ['a prop where none is allowed', { body: batch(ev('loop_set', 'yes')) }],
    ['no prop where one is required', { body: batch(ev('play_start', null)) }],
    ['a number prop', { body: batch(ev('speed_change', 100)) }],
    ['missing prop key', { body: { events: [{ name: 'loop_set' }] } }],
    ['event not an object', { body: { events: ['loop_set'] } }],
    ['event is null', { body: { events: [null] } }],
    ['event is an array', { body: { events: [['loop_set', null]] } }],
    ['one bad event spoils the batch', { body: batch(ev('loop_set', null), ev('play_start', id)) }],
    // R2 A1: a listed word with anything around it is off the list (EXACT match, not a prefix,
    // suffix or substring). Each still fits the DB's 16 characters, so only this check stops it.
    ...NEAR_MISS_PROPS.map(([name, prop]) => [`near miss ${name} ${JSON.stringify(prop)}`, { body: batch(ev(name, prop)) }]),
  ];
  for (const [label, c] of cases) {
    const r = await route.POST(req(c.body, { raw: !!c.raw }));
    assert.equal(r.status, 400, label);
    assert.equal(r.body, null, label);
  }
  assert.equal(ev0().queries.length, 0);
  assert.equal(ev0().getUser, 0);
});

test('the route file exports only a handler and route config (next build refuses any other export)', () => {
  // R2: `export const MAX_BODY_CHARS` here broke `next build` ("not a valid Route export field").
  assert.deepEqual(Object.keys(route).sort(), ['POST', 'dynamic', 'runtime']);
});

test('a body over 4096 characters is 413 before it is parsed; 4096 is read', async () => {
  assert.equal(AL.MAX_BODY_CHARS, 4096);
  const pad = (n) => JSON.stringify(batch(ev('loop_set', null))).replace('{', '{' + ' '.repeat(n));
  const base = pad(0).length;
  assert.equal((await route.POST(req(pad(4096 - base), { raw: true }))).status, 204);
  assert.equal((await route.POST(req(pad(4097 - base), { raw: true }))).status, 413);
  assert.equal(ev0().queries.length, 1);
});

test('a body that cannot be read is 400', async () => {
  const r = await route.POST({ headers: new Headers({ host: HOST, origin: `https://${HOST}` }), text: async () => { throw new Error('aborted'); } });
  assert.equal(r.status, 400);
});

test('cross-origin or no Origin: 403 before the body is read', async () => {
  const before = bodyReads;
  assert.equal((await post(batch(ev('loop_set', null)), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(batch(ev('loop_set', null)), { origin: null })).status, 403);
  assert.equal(bodyReads, before);
  assert.equal(ev0().queries.length, 0);
});

// ─── rate limits ────────────────────────────────────────────────────────────

test('limits are 30 per IP hash and 12 per user per 60 s', () => {
  assert.equal(RL.EVENTS_WINDOW_MS, 60_000);
  assert.equal(RL.EVENTS_IP_LIMIT, 30);
  assert.equal(RL.EVENTS_USER_LIMIT, 12);
});

test('per IP: the 31st POST in a minute is 429 and is not stored, and the session is not read; another IP is fine', async () => {
  for (let i = 0; i < 30; i++) assert.equal((await post(batch(ev('loop_set', null)))).status, 204, `#${i + 1}`);
  const reads = ev0().getUser;
  const r = await post(batch(ev('loop_set', null)));
  assert.equal(r.status, 429);
  assert.equal(r.body, null);
  assert.equal(ev0().getUser, reads, 'refused before the session read');
  assert.equal(ev0().queries.length, 30);
  assert.equal((await post(batch(ev('loop_set', null)), { ip: '203.0.113.8' })).status, 204);
});

test('per IP applies to signed-in callers too (a cookie is no exemption)', async () => {
  for (let i = 0; i < 30; i++) {
    ev0().user = { user_id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, email: 'x@example.test' };
    assert.equal((await post(batch(ev('loop_set', null)))).status, 204);
  }
  assert.equal((await post(batch(ev('loop_set', null)))).status, 429);
});

test('per user: the 13th POST in a minute from one account is 429 even from fresh IPs; another account is fine', async () => {
  ev0().user = USER;
  for (let i = 0; i < 12; i++) assert.equal((await post(batch(ev('loop_set', null)), { ip: `10.0.0.${i}` })).status, 204);
  assert.equal((await post(batch(ev('loop_set', null)), { ip: '10.0.1.1' })).status, 429);
  assert.equal(ev0().queries.length, 12);
  ev0().user = OTHER;
  assert.equal((await post(batch(ev('loop_set', null)), { ip: '10.0.1.2' })).status, 204);
  ev0().user = null;
  assert.equal((await post(batch(ev('loop_set', null)), { ip: '10.0.1.3' })).status, 204, 'signed out has no user window');
});

test('the window resets after exactly 60 s (fixed window, real Date.now default)', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    for (let i = 0; i < 30; i++) await post(batch(ev('loop_set', null)));
    assert.equal((await post(batch(ev('loop_set', null)))).status, 429);
    mock.timers.tick(59_999);
    assert.equal((await post(batch(ev('loop_set', null)))).status, 429);
    mock.timers.tick(1);
    assert.equal((await post(batch(ev('loop_set', null)))).status, 204);
  } finally {
    mock.timers.reset();
  }
});

test('the limiter is bounded: at 10 000 live keys a new key evicts the OLDEST window', () => {
  const t = 5_000_000;
  for (let i = 0; i < 10_000; i++) RL.admitEventsIp(`k${i}`, t);
  assert.equal(RL.admitEventsIp('k0', t), true, 'k0 now at 2 of 30');
  assert.equal(RL.admitEventsIp('k1', t), true, 'k1 now at 2 of 30');
  assert.equal(RL.admitEventsIp('fresh', t), true);
  // k0 was the oldest and went: it starts again at 0 and gets a full 30.
  for (let i = 0; i < 30; i++) assert.equal(RL.admitEventsIp('k0', t), true, `k0 #${i + 1}`);
  assert.equal(RL.admitEventsIp('k0', t), false);
  // Re-adding k0 evicted the next oldest, k1 (its count of 2 is gone): a full 30 again.
  for (let i = 0; i < 30; i++) assert.equal(RL.admitEventsIp('k1', t), true, `k1 #${i + 1}`);
  assert.equal(RL.admitEventsIp('k1', t), false);
  // A key that was never evicted keeps its count: k9999 was admitted once.
  for (let i = 0; i < 29; i++) assert.equal(RL.admitEventsIp('k9999', t), true, `k9999 #${i + 2}`);
  assert.equal(RL.admitEventsIp('k9999', t), false);
});

test('a key whose window RESTARTS moves to the newest end: eviction takes the truly oldest live window', () => {
  const t0 = 7_000_000;
  RL.admitEventsIp('k0', t0);
  for (let i = 1; i < 10_000; i++) RL.admitEventsIp(`k${i}`, t0 + 30_000);
  assert.equal(RL.admitEventsIp('k0', t0 + 60_000), true, 'k0 expired: a new window (count 1), now the newest');
  assert.equal(RL.admitEventsIp('fresh', t0 + 60_000), true, 'at capacity: evicts the oldest live window, k1');
  for (let i = 0; i < 29; i++) assert.equal(RL.admitEventsIp('k0', t0 + 60_000), true, `k0 #${i + 2}`);
  assert.equal(RL.admitEventsIp('k0', t0 + 60_000), false, 'k0 kept its restarted window (it was not evicted)');
});

// ─── no table, DB faults, auth faults: silent ───────────────────────────────

test('the table does not exist yet (42P01): 204, nothing to Sentry, nothing shown', async () => {
  ev0().fail = Object.assign(new Error('relation "public.practice_events" does not exist'), { code: '42P01' });
  const r = await post(batch(ev('play_minutes', 'no')));
  assert.equal(r.status, 204);
  assert.equal(r.body, null);
  assert.equal(ev0().sentry.length, 0);
  assert.equal(await SV.insertPracticeEvents(null, 'h', [ev('loop_set', null)]), 'no-table');
});

test('any other DB error: still 204 with an empty body, reported to Sentry once', async () => {
  ev0().fail = Object.assign(new Error('insert or update violates foreign key'), { code: '23503' });
  const r = await post(batch(ev('play_minutes', 'no')));
  assert.equal(r.status, 204);
  assert.equal(r.body, null);
  assert.equal(ev0().sentry.length, 1);
  await assert.rejects(SV.insertPracticeEvents(null, 'h', [ev('loop_set', null)]), { code: '23503' });
  ev0().fail = null;
  assert.equal(await SV.insertPracticeEvents(null, 'h', [ev('loop_set', null)]), 'stored');
});

test('a session read that fails stores nothing (fail closed) and answers 204', async () => {
  ev0().userThrows = true;
  const r = await post(batch(ev('loop_set', null)));
  assert.equal(r.status, 204);
  assert.equal(ev0().queries.length, 0);
  // RETRO877 note 3: a THROW reaches the route's catch (so Sentry sees a broken Auth client);
  // it is not folded into the silent auth_error drop.
  assert.equal(ev0().sentry.length, 1);
});

test('EVERY answer is private, no-store with an empty body: 400, 403, 413, 429, and the 204s of no-table / DB error / auth error (26C fable R11)', async () => {
  const check = (r, status, label) => {
    assert.equal(r.status, status, label);
    assert.equal(r.body, null, label);
    assert.equal(r.headers.get('Cache-Control'), 'private, no-store', label);
  };
  check(await post(batch(ev('signup', null))), 400, 'bad body');
  check(await route.POST(req('{events:', { raw: true })), 400, 'not json');
  check(await route.POST({ headers: new Headers({ host: HOST, origin: `https://${HOST}` }), text: async () => { throw new Error('aborted'); } }), 400, 'unreadable body');
  check(await post(batch(ev('loop_set', null)), { origin: 'https://evil.example' }), 403, 'cross-origin');
  check(await route.POST(req('x'.repeat(4097), { raw: true })), 413, 'too large');
  ev0().fail = Object.assign(new Error('no table'), { code: '42P01' });
  check(await post(batch(ev('loop_set', null))), 204, 'no table');
  ev0().fail = Object.assign(new Error('fk'), { code: '23503' });
  check(await post(batch(ev('loop_set', null))), 204, 'db error');
  ev0().fail = null;
  ev0().userThrows = true;
  check(await post(batch(ev('loop_set', null))), 204, 'auth error');
  ev0().userThrows = false;
  ev0().authError = { name: 'AuthApiError', message: 'down', status: 500 };
  check(await post(batch(ev('loop_set', null))), 204, 'auth error returned (#799)');
  ev0().authError = null;
  ev0().user = USER;
  for (let i = 0; i < 12; i++) check(await post(batch(ev('loop_set', null)), { ip: `10.9.0.${i}` }), 204, `user #${i + 1}`);
  check(await post(batch(ev('loop_set', null)), { ip: '10.9.1.1' }), 429, 'user window');
  ev0().user = null;
  RL._resetEventsWindows();
  for (let i = 0; i < 30; i++) await post(batch(ev('loop_set', null)));
  check(await post(batch(ev('loop_set', null))), 429, 'ip window');
});

// ─── the closed list ────────────────────────────────────────────────────────

test('the closed list: exactly the 8 events; each prop one short fixed word that cannot carry an id or a URL', () => {
  assert.deepEqual(AL.PRACTICE_EVENT_NAMES, ['play_start', 'play_minutes', 'play_reach', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add']);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.part_mute, [...PLAYABLE_STEMS]);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.speed_change, ['100', '90', '75']);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.chords_view, ['simple', 'detailed']);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.play_start, ['yes', 'no']);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.play_minutes, ['yes', 'no']);
  assert.deepEqual(AL.PRACTICE_EVENT_PROPS.play_reach, ['demo', 'own'].flatMap((k) => [1, 10, 20, 30, 45, 60].map((n) => `${k}${n}`)));
  assert.equal(AL.PRACTICE_EVENT_PROPS.loop_set, null);
  assert.equal(AL.PRACTICE_EVENT_PROPS.set_list_add, null);
  assert.equal(AL.MAX_PROP_LEN, 16);
  for (const values of Object.values(AL.PRACTICE_EVENT_PROPS)) {
    for (const v of values ?? []) {
      assert.match(v, /^[a-z0-9]{1,16}$/);
      assert.doesNotMatch(v, /[0-9a-f]{8}|\d{4}/i);
    }
  }
});

test('a prop longer than 16 is refused even if a future list allowed it', () => {
  const list = AL.PRACTICE_EVENT_PROPS.part_mute;
  list.push('a'.repeat(17)); // `as const` is a type, not a freeze: simulate a careless edit
  try {
    assert.equal(AL.isAllowedEvent('part_mute', 'a'.repeat(17)), true);
    assert.equal(AL.parseEventBatch(batch(ev('part_mute', 'a'.repeat(17)))), null);
    list.push('b'.repeat(16));
    assert.deepEqual(AL.parseEventBatch(batch(ev('part_mute', 'b'.repeat(16)))), [ev('part_mute', 'b'.repeat(16))]);
  } finally {
    list.length = 6;
  }
});

test('the database repeats the list: migration 054 CHECKs exactly these 8 names, 046 the prop length 16', () => {
  const sql = readFileSync(join(REPO, 'apps/worker/migrations/046_v3_practice_events.sql'), 'utf8');
  const wide = readFileSync(join(REPO, 'apps/worker/migrations/054_v3_practice_events_play_reach.sql'), 'utf8');
  const names = wide.match(/CHECK \(name IN \(([^)]*)\)\)/)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(names, AL.PRACTICE_EVENT_NAMES);
  assert.match(sql, /CHECK \(prop IS NULL OR char_length\(prop\) <= 16\)/);
});

test('isAllowedEvent: only OWN event names; an inherited one is never on the list (and never throws)', () => {
  for (const n of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
    for (const p of [null, 'yes', 'x']) assert.equal(AL.isAllowedEvent(n, p), false, `${n} ${p}`);
  }
  assert.equal(AL.isAllowedEvent(42, 'yes'), false);
  assert.equal(AL.isAllowedEvent('play_start', 'yes'), true);
});

test('isAllowedEvent: a prop must EQUAL a listed word (R2 A1: no prefix, suffix, substring or case match)', () => {
  for (const [name, prop] of NEAR_MISS_PROPS) {
    assert.ok(prop.length <= AL.MAX_PROP_LEN, 'each near miss fits the DB column, so only the list stops it');
    assert.equal(AL.isAllowedEvent(name, prop), false, `${name} ${JSON.stringify(prop)}`);
    assert.equal(AL.parseEventBatch(batch(ev(name, prop))), null, `${name} ${JSON.stringify(prop)}`);
  }
  for (const [name, values] of Object.entries(AL.PRACTICE_EVENT_PROPS)) {
    for (const v of values ?? [null]) assert.equal(AL.isAllowedEvent(name, v), true, `${name} ${v}`);
  }
});

test('parseEventBatch returns fresh {name, prop} objects (nothing else carried through)', () => {
  const input = batch(ev('loop_set', null));
  const out = AL.parseEventBatch(input);
  assert.deepEqual(out, [ev('loop_set', null)]);
  assert.notEqual(out[0], input.events[0]);
});

// ─── Vercel custom events dropped for the 7 ─────────────────────────────────

test('no source file sends a practice event to Vercel: analytics.ts does not list them, nobody calls trackEvent with them', () => {
  const SRC = join(WEB, 'src');
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(n)) files.push(p);
    }
  };
  walk(SRC);
  const an = withoutComments(read('src/lib/analytics.ts'));
  for (const n of AL.PRACTICE_EVENT_NAMES) {
    assert.ok(!an.includes(n), `analytics.ts names ${n}`);
    for (const f of files) {
      const c = withoutComments(readFileSync(f, 'utf8'));
      assert.doesNotMatch(c, new RegExp(`trackEvent\\(\\s*'${n}'`), relative(WEB, f));
    }
  }
  assert.doesNotMatch(withoutComments(read('src/lib/practice-events.ts')), /analytics|trackEvent/);
});
