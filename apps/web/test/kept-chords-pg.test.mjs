// The chords a bandmate keeps after the owner's audio expires (lib/kept-chords-server.ts), against a
// REAL Postgres: the real routes, SQL and triggers, as stemloops_app. Storage is a Map of the files
// the worker would have written; `expire` does what its retention sweep does, in the same order.
// Stubbed: getUser, Sentry, next/server, R2.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true, as set-lists-pg does.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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

/** Storage: key -> file text, or a function that answers the request itself. */
const files = new Map();
const sent = [];
let inFlight = 0;
let most = 0;
let onDelete = null;
globalThis.__keptSend = async (cmd, opts) => {
  const op = cmd.constructor.name === 'DeleteObjectCommand' ? 'DELETE' : 'GET';
  const key = cmd.input.Key;
  sent.push(`${op} ${key}`);
  most = Math.max(most, (inFlight += 1));
  try {
    await new Promise((r) => setTimeout(r, 2));
    if (op === 'DELETE') {
      await onDelete?.(key);
      files.delete(key);
      return {};
    }
    const f = files.get(key);
    if (f === undefined) throw Object.assign(new Error('none'), { name: 'NoSuchKey' });
    if (typeof f === 'function') return await f(opts);
    return { Body: { transformToString: async () => f }, ContentLength: Buffer.byteLength(f) };
  } finally {
    inFlight -= 1;
  }
};

let pool, appPool, m;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 4 });
  appPool = new Pool({ connectionString: DB_URL, max: 4, options: '-c role=stemloops_app' });
  globalThis.__keptPool = appPool;
  const entries = {
    lists: 'app/api/set-lists/route.ts', list: 'app/api/set-lists/[id]/route.ts', songs: 'app/api/set-lists/[id]/songs/route.ts',
    share: 'app/api/set-lists/[id]/share/route.ts', join: 'app/api/s/[token]/join/route.ts',
    itemChords: 'app/api/set-lists/[id]/items/[item]/chords/route.ts', publicChords: 'app/api/s/[token]/songs/[item]/chords/route.ts',
    rate: 'lib/read-rate-limit.ts',
  };
  const graph = buildModuleGraph({
    name: 'kept-chords-pg',
    entries: Object.values(entries),
    overrides: {
      'lib/db.ts': `export const db = {
        query: async (t, p) => { globalThis.__keptSql?.(String(t)); return globalThis.__keptPool.query(t, p); },
        tx: async (fn) => { const c = await globalThis.__keptPool.connect();
          try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
          catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } },
      };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__keptUser ?? null; export const deleteAuthUser = async () => {};',
      'lib/r2.ts': `export const PLAY_CHORDS_MAX_BYTES = 2_000_000; export const readPlayChords = async () => globalThis.__keptLive;
        export const r2 = { send: (c, o) => globalThis.__keptSend(c, o) };`,
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = (e) => { globalThis.__keptErrors.push(e); }; export const captureMessage = () => {};',
      'next/server': `export class NextResponse { constructor(body, init = {}) { this.status = init.status ?? 200; this.body = body; } static json(body, init = {}) { return { status: init.status ?? 200, body }; } }
        export class NextRequest {}`,
    },
  });
  m = {};
  for (const [k, rel] of Object.entries(entries)) m[k] = await import(graph.url(rel));
}

const EMAIL_PREFIX = 'test-web-kept-chords-';
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.set_lists WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like} OR client_fingerprint = 'kept-chords'`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await appPool.end();
  await pool.end();
});

const LIVE = { segments: [{ start_sec: 0, end_sec: 2, label: 'A:min', confidence: 0.9, extra: 'drop-me' }, { start_sec: 2, end_sec: 40, label: 'C', confidence: 0.8 }], provider: 'drop-me' };
const NONE = { available: false };
const logs = [];
const realError = console.error;
beforeEach((t) => {
  files.clear();
  sent.length = 0;
  most = inFlight = 0;
  onDelete = null;
  globalThis.__keptUser = null;
  globalThis.__keptErrors = [];
  globalThis.__keptSql = null;
  globalThis.__keptLive = LIVE;
  logs.length = 0;
  console.error = (...a) => logs.push(a.join(' '));
  t.after?.(() => { console.error = realError; });
  m?.rate._resetJobReadWindows();
});

const HOST = 'stem-loops.com';
let ip = 0;
const req = (body) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.18.7.${ip++ % 250}` }),
  json: async () => body,
  nextUrl: new URL(`https://${HOST}/api/x`),
  url: `https://${HOST}/api/x`,
});
const as = (u) => { globalThis.__keptUser = u; };
const ctx = (params) => ({ params: Promise.resolve(params) });
const yt = () => `https://www.youtube.com/watch?v=${randomUUID().replace(/-/g, '').slice(0, 11)}`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function user() {
  const id = randomUUID();
  const email = `${EMAIL_PREFIX}${id.slice(0, 8)}@example.test`;
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  return { user_id: id, email };
}
/** A finished song with two sections, made at a time that has microseconds. */
async function job(owner, { url = null, title = 'A song', demo = false } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status,
                       client_ip_hash, client_fingerprint, user_id, title, musical_key, is_demo, created_at)
     VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, 'done', 'kept', 'kept-chords', $5, $6, 'A minor', $7, date_trunc('second', now()) + interval '123456 microseconds')`,
    [id, url, url ? 'youtube' : 'upload', url ? null : `uploads/${id}`, owner.user_id, title, demo],
  );
  for (const [n, label, start] of [[0, 'verse', '0.250'], [1, 'chorus', '20.250']]) {
    await pool.query(
      `INSERT INTO loops (id, job_id, stem, section_label, energy_class, start_sec, end_sec, start_bar, bar_count, bpm, section_confidence, r2_key, filename)
       VALUES ($1, $2, 'drums', $3, 'mid', $4::numeric, $4::numeric + 8, 1, 4, 120.0, 0.75, $5, 'f.wav')`,
      [randomUUID(), id, label, start, `k${n}`],
    );
  }
  return id;
}
async function set(u, name, jobs) {
  as(u);
  const id = (await m.lists.POST(req({ name }))).body.list.id;
  const items = [];
  for (const j of jobs) items.push((await m.songs.POST(req({ job_id: j }), ctx({ id }))).body.item_id);
  return { id, items };
}
async function turnOn(u, id) {
  as(u);
  return (await m.share.POST(req(), ctx({ id }))).body.share.path.slice('/s/'.length);
}
const detail = async (u, id) => { as(u); const r = await m.list.GET(req(), ctx({ id })); assert.equal(r.status, 200); return r.body.list; };
const chords = async (u, id, item) => { as(u); const r = await m.itemChords.GET(req(), ctx({ id, item })); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const keyOf = (item) => `set-chords/${item}.json`;

/** The worker's snapshot of `jobId` for the copied item: the contract, v1. */
async function snapshotOf(jobId, item) {
  const j = await one(
    `SELECT user_id::text, input_kind, youtube_url, musical_key, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"') AS made FROM jobs WHERE id = $1`, [jobId]);
  const loops = await pool.query(
    'SELECT section_label, start_sec, end_sec, bar_count, bpm, section_confidence FROM loops WHERE job_id = $1 ORDER BY start_sec, stem', [jobId]);
  return {
    v: 1, item_id: item, owner_id: j.user_id, job_id: jobId, job_created_at: j.made, input_kind: j.input_kind, youtube_url: j.youtube_url,
    musical_key: j.musical_key, chords: LIVE, loops: loops.rows, written_at: new Date().toISOString(),
  };
}
/** The sweep: snapshot, library entry (LIBRARY_SNAPSHOT_SQL's columns), then the job row goes. */
async function expire(jobId, item) {
  const snap = await snapshotOf(jobId, item);
  files.set(keyOf(item), JSON.stringify(snap));
  await pool.query(
    `INSERT INTO library_entries (user_id, input_kind, youtube_url, title, musical_key, first_created_at)
     SELECT user_id, input_kind, youtube_url, title, musical_key, created_at FROM jobs WHERE id = $1`, [jobId]);
  await pool.query('DELETE FROM jobs WHERE id = $1', [jobId]);
  return snap;
}
/** b joined a's set of one link song and one upload. `get(i)`: [the chart flag, the chords]. */
async function joined() {
  const a = await user();
  const b = await user();
  const url = yt();
  const jobs = [await job(a, { url, title: 'Link' }), await job(a, { title: 'Upload' })];
  const s = await set(a, 'Band', jobs);
  const token = await turnOn(a, s.id);
  as(b);
  const id = (await m.join.POST(req(), ctx({ token }))).body.set.id;
  const items = (await detail(b, id)).items.map((it) => it.item_id);
  const get = async (i) => [(await detail(b, id)).items[i].chart === true, await chords(b, id, items[i])];
  return { a, b, url, jobs, s, token, id, items, get };
}
const OFF = [false, NONE];
const isOn = (r, why) => assert.deepEqual([r[0], r[1].available], [true, true], why);

test('after the audio expires the bandmate still reads the same chart, for a link and an upload', { skip }, async () => {
  const x = await joined();
  const before = [await x.get(0), await x.get(1)];
  before.forEach((r) => isOn(r));
  assert.ok(!sent.some((k) => k.includes('set-chords')), 'a live song never asks for a snapshot');
  assert.equal(before[0][1].sections.length, 2);
  assert.equal(before[0][1].beat_grid.beatSec, 0.5);
  const snaps = [await expire(x.jobs[0], x.items[0]), await expire(x.jobs[1], x.items[1])];
  assert.deepEqual([await x.get(0), await x.get(1)], before);

  const list = await detail(x.b, x.id);
  assert.deepEqual(list.items.map((it) => [it.title, it.state, it.job_id, it.chart]), [['Link', 'expired', null, true], ['Upload', 'unavailable', null, true]]);
  const text = JSON.stringify([list, await chords(x.b, x.id, x.items[0]), await chords(x.b, x.id, x.items[1])]);
  for (const secret of [...x.jobs, x.a.user_id, x.url, x.url.slice(-11), snaps[0].job_created_at, snaps[1].written_at, 'owner_id', 'youtube', 'drop-me']) {
    assert.ok(!text.includes(secret), `a response contains ${secret}`);
  }
  // An item id in capitals is the same item, and the same (lower-case) file.
  assert.equal((await chords(x.b, x.id, x.items[0].toUpperCase())).available, true);
});

test('one answer holds both: the songs the owner added since, and the charts kept after expiry', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  as(x.a);
  await m.songs.POST(req({ job_id: await job(x.a, { url: yt(), title: 'Later' }) }), ctx({ id: x.s.id }));
  const list = await detail(x.b, x.id);
  assert.deepEqual([list.new_from_owner?.count, list.new_from_owner?.titles], [1, ['Later']]);
  assert.deepEqual(list.items.map((it) => [it.title, it.chart]), [['Link', true], ['Upload', true]]);
});

test('nobody else gets it: a stranger, the owner, another set of the bandmate, or their own share link', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  const stranger = await user();
  const other = await set(x.b, 'Other', []);
  const token = await turnOn(x.b, x.id);
  sent.length = 0;
  for (const [u, id] of [[stranger, x.id], [x.a, x.id], [x.b, other.id]]) {
    as(u);
    assert.equal((await m.itemChords.GET(req(), ctx({ id, item: x.items[0] }))).status, 404);
  }
  as(stranger);
  assert.equal((await m.list.GET(req(), ctx({ id: x.id }))).status, 404);
  as(null);
  assert.deepEqual((await m.publicChords.GET(req(), ctx({ token, item: x.items[0] }))).body, NONE);
  as(stranger);
  assert.equal((await m.join.POST(req(), ctx({ token }))).status, 201);
  assert.deepEqual(sent, [], 'storage was asked for none of them');
});

test('Remove in the owner’s library ends it, for a link and an upload, and only the owner’s own entry counts', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  await expire(x.jobs[1], x.items[1]);
  isOn(await x.get(0));
  isOn(await x.get(1));
  const gone = await pool.query(`DELETE FROM library_entries WHERE user_id = $1 AND input_kind = 'youtube' RETURNING first_created_at`, [x.a.user_id]);
  assert.equal(gone.rowCount, 1);
  await pool.query(
    `INSERT INTO library_entries (user_id, input_kind, youtube_url) VALUES ($1, 'youtube', $2), ($3, 'youtube', $4)`,
    [x.b.user_id, x.url, x.a.user_id, yt()]);
  assert.deepEqual(await x.get(0), OFF, 'someone else’s entry for the link, or the owner’s for another link');
  isOn(await x.get(1), 'the other song is untouched');
  await pool.query(`DELETE FROM library_entries WHERE user_id = $1 AND input_kind = 'upload'`, [x.a.user_id]);
  assert.deepEqual(await x.get(1), OFF);
  assert.equal(files.size, 2, 'a refused snapshot is left for the worker');
});

test('an upload matches its entry to the microsecond, which a JS Date cannot hold', { skip }, async () => {
  const x = await joined();
  const snap = await expire(x.jobs[1], x.items[1]);
  assert.match(snap.job_created_at, /\.123456\+00:00$/);
  isOn(await x.get(1));
  const asDate = await one(`SELECT $1::timestamptz = $2::timestamptz AS same`, [new Date(snap.job_created_at).toISOString(), snap.job_created_at]);
  assert.equal(asDate.same, false, 'through a Date the two would differ');
  // The same moment written in another zone still matches; one microsecond off does not.
  files.set(keyOf(x.items[1]), JSON.stringify({ ...snap, job_created_at: await one(`SELECT to_char($1::timestamptz AT TIME ZONE '-05:30', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS t`, [snap.job_created_at]).then((r) => `${r.t}+05:30`) }));
  isOn(await x.get(1));
  await pool.query(`UPDATE library_entries SET first_created_at = first_created_at + interval '1 microsecond' WHERE user_id = $1 AND input_kind = 'upload'`, [x.a.user_id]);
  assert.deepEqual(await x.get(1), OFF);
  // A link is matched by its address: the sweep keeps the EARLIEST first_created_at of a re-made one.
  await expire(x.jobs[0], x.items[0]);
  await pool.query(`UPDATE library_entries SET first_created_at = now() - interval '9 days' WHERE user_id = $1 AND input_kind = 'youtube'`, [x.a.user_id]);
  isOn(await x.get(0));
});

test('the owner deletes their account: gone at the tombstone, and still gone after the row', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  await expire(x.jobs[1], x.items[1]);
  await pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [x.a.user_id]);
  assert.deepEqual([await x.get(0), await x.get(1)], [OFF, OFF]);
  // The tombstone also took the entries (043's trigger). With one back, the account alone refuses it.
  await pool.query(`INSERT INTO library_entries (user_id, input_kind, youtube_url) VALUES ($1, 'youtube', $2)`, [x.a.user_id, x.url]);
  assert.deepEqual(await x.get(0), OFF);
  await pool.query('UPDATE users SET deleted_at = NULL WHERE id = $1', [x.a.user_id]);
  isOn(await x.get(0), 'and it was the account');
  await pool.query('DELETE FROM auth.users WHERE id = $1', [x.a.user_id]);
  assert.deepEqual(await x.get(0), OFF);
  assert.equal((await detail(x.b, x.id)).items.length, 2, 'the bandmate keeps the songs in the set');
});

test('anything that is not a v1 snapshot of this item is "no chart", never an error', { skip }, async () => {
  const x = await joined();
  const good = await expire(x.jobs[0], x.items[0]);
  const upload = await expire(x.jobs[1], x.items[1]);
  const key = keyOf(x.items[0]);
  const loop = good.loops[0];
  const bad = {
    'not JSON': '{"v":1', empty: '', null: 'null', 'a list': '[]',
    'no version': { v: undefined }, 'version 2': { v: 2 }, 'version "1"': { v: '1' },
    'another item': { item_id: x.items[1] }, 'no item': { item_id: undefined },
    'no owner': { owner_id: undefined }, 'an owner that is no uuid': { owner_id: `${x.a.user_id}'` }, 'the wrong owner': { owner_id: x.b.user_id },
    'another kind': { input_kind: 'demo' }, 'no link': { youtube_url: null }, 'a NUL in the link': { youtube_url: `${x.url}\0` },
    'a link too long': { youtube_url: `https://x/${'a'.repeat(2_048)}` },
    'no time': { job_created_at: undefined }, 'a time without a zone': { job_created_at: '2026-12-20T18:04:11.123456' },
    '30 February': { job_created_at: '2026-02-30T18:04:11.123456+00:00' }, '25 o’clock': { job_created_at: '2026-12-20T25:04:11.123456+00:00' },
    'a key that is no text': { musical_key: 7 }, 'a key too long': { musical_key: 'A'.repeat(41) },
    'no chords': { chords: undefined }, 'chords unavailable': { chords: { status: 'unavailable', segments: LIVE.segments } }, 'no segments': { chords: { segments: [] } },
    'only bad segments': { chords: { segments: [null, { start_sec: '0', end_sec: 2, label: 'C' }, { start_sec: 0, end_sec: 2, label: 'C'.repeat(41) }] } },
    'no loops': { loops: undefined }, 'too many loops': { loops: Array(2_001).fill(loop) }, 'a loop that is null': { loops: [null] },
    'a start that is no number': { loops: [{ ...loop, start_sec: 'soon' }] }, 'an end that is blank': { loops: [{ ...loop, end_sec: ' ' }] },
    'a bpm that is an object': { loops: [{ ...loop, bpm: {} }] }, 'half a bar': { loops: [{ ...loop, bar_count: 0.5 }] },
    'a label that is an object': { loops: [{ ...loop, section_label: {} }] }, 'a score that is text': { loops: [{ ...loop, section_confidence: '1' }] },
    'an infinite time': JSON.stringify({ ...good, chords: { segments: [{ start_sec: 0, end_sec: 987654321, label: 'C' }] } }).replace('987654321', '1e999'),
    'too large': () => ({ ContentLength: 2_500_001, Body: { transformToString: async () => JSON.stringify(good) } }),
    'no body': () => ({}),
  };
  for (const [name, change] of Object.entries(bad)) {
    m.rate._resetJobReadWindows();
    files.set(key, typeof change === 'object' ? JSON.stringify({ ...good, ...change }) : change);
    assert.deepEqual(await x.get(0), OFF, name);
    assert.equal((await detail(x.b, x.id)).items[1].chart, true, `${name}: the song beside it keeps its chart`);
  }
  files.set(keyOf(x.items[1]), JSON.stringify({ ...upload, input_kind: 'youtube', youtube_url: x.url, item_id: x.items[1] }));
  isOn(await x.get(1), 'the kind the file names is the rule that is asked');
  // What a real file may lack: a key, a tempo, a label's score.
  files.set(key, JSON.stringify({ ...good, musical_key: null, loops: [{ ...loop, bpm: null, section_label: null, section_confidence: null }] }));
  const r = await x.get(0);
  isOn(r);
  assert.deepEqual([r[1].musical_key, r[1].beat_grid, r[1].sections], [null, null, []]);
  assert.deepEqual(globalThis.__keptErrors, []);
  assert.deepEqual(logs, [], 'none of these is a storage or database fault');
});

test('storage or the owner check failing is "no chart": the set opens and the log names no one', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  const good = files.get(keyOf(x.items[0]));
  files.set(keyOf(x.items[0]), () => { throw Object.assign(new Error(`denied ${keyOf(x.items[0])}`), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); });
  assert.deepEqual(await x.get(0), OFF);
  assert.ok(logs.length === 2 && logs.every((l) => l === 'kept chords: read failed: AccessDenied'), logs.join('\n'));
  files.set(keyOf(x.items[0]), () => { throw Object.assign(new Error('x'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }); });
  assert.deepEqual(await x.get(0), OFF);
  assert.equal(logs.length, 2, 'a missing file is not a fault');
  files.set(keyOf(x.items[0]), good);
  globalThis.__keptSql = (t) => { if (/library_entries/.test(t)) throw new Error(`secret ${x.a.user_id}`); };
  assert.deepEqual(await x.get(0), OFF);
  assert.ok(logs.slice(2).every((l) => l === 'kept chords: owner check failed: Error'));
  assert.deepEqual(globalThis.__keptErrors, []);
});

test('storage that hangs holds the set up for a moment only, and the charts already read are shown', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  await expire(x.jobs[1], x.items[1]);
  let aborted = false;
  files.set(keyOf(x.items[1]), ({ abortSignal }) => new Promise(() => { abortSignal.addEventListener('abort', () => { aborted = true; }); })); // never settles, even when told to stop
  const t0 = Date.now();
  const list = await detail(x.b, x.id);
  assert.ok(Date.now() - t0 < 5_000, `${Date.now() - t0} ms`);
  assert.deepEqual(list.items.map((it) => it.chart), [true, undefined]);
  assert.equal(aborted, true);
});

test('a long set: each expired song is asked for once, 16 at a time; songs that play and demos are not', { skip }, async () => {
  const b = await user();
  const s = await set(b, 'Long', [await job(b, { url: yt() }), await job(b, { title: 'Demo', demo: true })]);
  await pool.query(
    `INSERT INTO set_list_songs (set_list_id, source, youtube_url, title, position)
     SELECT $1, 'link', 'https://www.youtube.com/watch?v=' || lpad(n::text, 11, 'k'), 'Song ' || n, n FROM generate_series(2, 60) n`, [s.id]);
  await pool.query(`UPDATE jobs SET is_demo = false WHERE user_id = $1 AND title = 'Demo'`, [b.user_id]); // a demo song that is gone
  sent.length = 0;
  const list = await detail(b, s.id);
  assert.deepEqual([...sent].sort(), list.items.slice(2).map((it) => `GET ${keyOf(it.item_id)}`).sort());
  assert.equal(most, 16);
  assert.ok(!('from_share' in list) && list.items.every((it) => !('chart' in it)), 'an ordinary set stays one');
  assert.deepEqual(await chords(b, s.id, list.items[1].item_id), NONE);
  assert.equal(sent.length, 59, 'nor does the chords route ask for a demo');
});

test('a paid-for song that stays as an anonymised shell is read from its snapshot', { skip }, async () => {
  const x = await joined();
  files.set(keyOf(x.items[0]), JSON.stringify(await snapshotOf(x.jobs[0], x.items[0])));
  await pool.query(`INSERT INTO library_entries (user_id, input_kind, youtube_url) VALUES ($1, 'youtube', $2)`, [x.a.user_id, x.url]);
  await pool.query(`UPDATE jobs SET client_ip_hash = 'purged', user_id = NULL WHERE id = $1`, [x.jobs[0]]);
  assert.equal((await one('SELECT shared_job_id FROM set_list_songs WHERE item_id = $1', [x.items[0]])).shared_job_id, x.jobs[0]);
  isOn(await x.get(0));
});

test('the owner deleted the shared set before the songs expired: the copy is still a bandmate’s set', { skip }, async () => {
  const x = await joined();
  as(x.a);
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.s.id }))).status, 204);
  await expire(x.jobs[0], x.items[0]);
  await pool.query('DELETE FROM jobs WHERE id = $1', [x.jobs[1]]);
  const list = await detail(x.b, x.id);
  assert.deepEqual([list.from_share, list.items[0].chart, list.items[1].chart], [true, true, undefined]);
});

test('taking the song out, or deleting the set, deletes its snapshot after the commit', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  await expire(x.jobs[1], x.items[1]);
  const left = [];
  onDelete = async (key) => { left.push((await one('SELECT count(*)::int AS n FROM set_list_songs WHERE item_id = $1', [key.slice(11, 47)])).n); };
  const del = (u, body) => { as(u); return m.songs.DELETE(req(body), ctx({ id: x.id })); };
  sent.length = 0;
  assert.equal((await del(x.a, { item_id: x.items[0] })).status, 404);
  as(x.a);
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.id }))).status, 404);
  assert.deepEqual((await del(x.b, { item_id: randomUUID() })).body, { removed: false });
  assert.deepEqual(sent, [], 'nothing was removed, so nothing is deleted');

  assert.deepEqual((await del(x.b, { item_id: x.items[0] })).body, { removed: true });
  assert.deepEqual([sent, [...files.keys()]], [[`DELETE ${keyOf(x.items[0])}`], [keyOf(x.items[1])]]);
  as(x.b);
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.id }))).status, 204);
  assert.deepEqual([sent.slice(1), files.size], [[`DELETE ${keyOf(x.items[1])}`], 0]);
  assert.deepEqual(left, [0, 0], 'the row was gone from the database first');
});

test('a snapshot that will not delete never fails the removal', { skip }, async () => {
  const x = await joined();
  onDelete = async () => { throw Object.assign(new Error('denied'), { name: 'AccessDenied' }); };
  as(x.b);
  assert.deepEqual((await m.songs.DELETE(req({ item_id: x.items[0] }), ctx({ id: x.id }))).body, { removed: true });
  assert.equal((await m.list.DELETE(req(), ctx({ id: x.id }))).status, 204);
  assert.deepEqual(logs, Array(2).fill('kept chords: delete failed: AccessDenied'));
  assert.equal((await one('SELECT count(*)::int AS n FROM set_lists WHERE id = $1', [x.id])).n, 0);
});

test('a song the bandmate then made for themselves and took out by its job: that snapshot goes too', { skip }, async () => {
  const x = await joined();
  await expire(x.jobs[0], x.items[0]);
  const mine = await job(x.b, { url: x.url });
  assert.deepEqual((await detail(x.b, x.id)).items[0].job_id, mine);
  as(x.b);
  assert.deepEqual((await m.songs.DELETE(req({ job_id: mine }), ctx({ id: x.id }))).body, { removed: true });
  assert.equal(files.size, 0);
});
