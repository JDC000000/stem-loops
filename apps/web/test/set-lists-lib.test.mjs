// Direct tests for lib/set-lists-server.ts: listSetLists, createSetList, renameSetList,
// deleteSetList, getSetList, toItem, getDemoSet, addSongToSetList, removeSongFromSetList,
// reorderSetList. The real module (and the real set-lists / retention / admission /
// demo-catalog / song-thumb modules) runs; only '@/lib/db' and '@/lib/demo-songs' are replaced.
//
// The fake is a SCRIPT, not a database: each test lists the statements it expects, in order
// (a regex over the whitespace-normalised SQL, plus the exact params and whether the
// statement ran through db.query or inside db.tx), and the answer to give. A statement that
// is out of order, extra, or missing fails the test, so ordering (advisory lock first,
// FOR UPDATE lock first) is pinned. Route-level behaviour and the ownership model against an
// in-memory DB are in set-lists-routes.test.mjs; real Postgres in set-lists-pg.test.mjs.
// No clock, no sleeps.
//
// SET_LISTS_LIB_SRC (optional) points at an alternate copy of set-lists-server.ts; used only
// for mutation testing.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

const graph = buildModuleGraph({
  name: 'set-lists-lib',
  entries: ['lib/set-lists-server.ts', 'lib/retention.ts', 'lib/admission.ts', 'lib/set-lists.ts'],
  overrides: {
    'lib/db.ts': `export const db = {
      query: (t, p) => globalThis.__fake.query(t, p),
      tx: async (fn) => globalThis.__fake.tx(fn),
    };`,
    'lib/demo-songs.ts': `export const listDemoJobs = async () => globalThis.__fake.listDemoJobs();`,
  },
});

if (process.env.SET_LISTS_LIB_SRC) {
  // Mutation testing: swap in the mutant, rewriting specifiers the way the graph does.
  const js = ts
    .transpileModule(readFileSync(process.env.SET_LISTS_LIB_SRC, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(/from\s*(['"])@\/lib\/([^'"]+)\1/g, (_w, q, n) => `from ${q}./lib__${n}.mjs${q}`);
  writeFileSync(graph.file('lib/set-lists-server.ts'), js);
}

const lib = await import(graph.url('lib/set-lists-server.ts'));
const { JOB_RETAINED_UNTIL_SQL } = await import(graph.url('lib/retention.ts'));
const { IN_FLIGHT_STATUSES } = await import(graph.url('lib/admission.ts'));
const { MAX_SET_LISTS, MAX_SET_LIST_SONGS, DEMO_SET_ID, DEMO_SET_NAME } = await import(graph.url('lib/set-lists.ts'));

const OWNER = '11111111-1111-1111-1111-111111111111';
const LIST = '22222222-2222-2222-2222-222222222222';
const JOB = '33333333-3333-3333-3333-333333333333';
const ITEM_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ITEM_C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const LUCKY_JOB = '9c5ba587-0000-4000-8000-000000000001';

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const res = (rows = [], rowCount = rows.length) => ({ rows, rowCount });

let log; // [{ via, sql, params }]
let script; // [{ via, re, params, answer }]
let txCalls;
let demoJobs;

// expect(via, regex, params, answer): answer is a result, or { throw: err }.
const expect = (via, re, params, answer = res()) => script.push({ via, re, params, answer });

async function run(via, sql, params) {
  const n = norm(sql);
  log.push({ via, sql: n, params });
  const step = script.shift();
  if (!step) throw new Error(`unexpected extra ${via} statement: ${n.slice(0, 100)}`);
  assert.equal(via, step.via, `statement ${log.length} ran via ${via}, expected ${step.via}: ${n.slice(0, 80)}`);
  assert.match(n, step.re, `statement ${log.length} did not match`);
  assert.deepEqual(params, step.params, `statement ${log.length} params`);
  if (step.answer && step.answer.throw) throw step.answer.throw;
  return step.answer;
}

beforeEach(() => {
  log = [];
  script = [];
  txCalls = 0;
  demoJobs = [];
  const client = { query: (sql, params) => run('tx', sql, params) };
  globalThis.__fake = {
    query: (sql, params) => run('db', sql, params),
    async tx(fn) {
      txCalls++;
      return fn(client);
    },
    listDemoJobs: async () => demoJobs,
  };
});

const done = () => assert.equal(script.length, 0, `unconsumed script steps: ${script.map((s) => s.re).join(' | ')}`);

const LOCK_RE = /^SELECT 1 FROM public\.set_lists WHERE id = \$1::uuid AND user_id = \$2::uuid FOR UPDATE$/;
const TOUCH_RE = /^UPDATE public\.set_lists SET updated_at = now\(\) WHERE id = \$1::uuid$/;
const lockOk = () => expect('tx', LOCK_RE, [LIST, OWNER], res([{ '?column?': 1 }]));
const lockMiss = () => expect('tx', LOCK_RE, [LIST, OWNER], res([]));
const uv = (constraint, code = '23505') => Object.assign(new Error('unique'), { code, constraint });

test('fixtures: the constants the tests lean on', () => {
  assert.equal(MAX_SET_LISTS, 50);
  assert.equal(MAX_SET_LIST_SONGS, 200);
  assert.deepEqual(IN_FLIGHT_STATUSES, ['queued', 'downloading', 'separating', 'extracting', 'uploading']);
});

// ------------------------------------------------------------------ listSetLists

const SUMMARY_RE = /^SELECT l\.id::text AS id, l\.name, l\.updated_at, \(SELECT count\(\*\)::int FROM public\.set_list_songs s WHERE s\.set_list_id = l\.id\) AS song_count, CASE WHEN \$2::uuid IS NULL THEN NULL ELSE EXISTS \(/;

test('listSetLists: owner-scoped SQL, params [owner, jobId], no has_job without a job', async () => {
  expect(
    'db',
    SUMMARY_RE,
    [OWNER, null],
    res([
      { id: 'l1', name: 'One', updated_at: new Date('2026-12-01T10:00:00.000Z'), song_count: '3', has_job: null },
      { id: 'l2', name: 'Two', updated_at: '2026-11-30T09:00:00Z', song_count: 0, has_job: true },
    ]),
  );
  const out = await lib.listSetLists(OWNER, null);
  assert.deepEqual(out, [
    { id: 'l1', name: 'One', song_count: 3, updated_at: '2026-12-01T10:00:00.000Z' },
    { id: 'l2', name: 'Two', song_count: 0, updated_at: '2026-11-30T09:00:00.000Z' },
  ]);
  assert.ok(!('has_job' in out[0]) && !('has_job' in out[1]));
  const sql = log[0].sql;
  assert.match(sql, /WHERE l\.user_id = \$1::uuid ORDER BY l\.updated_at DESC, l\.created_at DESC$/);
  assert.match(sql, /SELECT j\.youtube_url FROM public\.jobs j WHERE j\.id = \$2::uuid AND j\.user_id = \$1::uuid/);
  assert.match(sql, /s\.job_id = \$2::uuid OR \(s\.source = 'link' AND s\.youtube_url = \(/);
  // pin the EXISTS scoping: without s.set_list_id = l.id, has_job leaks across lists and users
  assert.ok(sql.includes('ELSE EXISTS ( SELECT 1 FROM public.set_list_songs s WHERE s.set_list_id = l.id AND (s.job_id = $2::uuid OR'));
  assert.equal(txCalls, 0);
  done();
});

test('listSetLists: with a job, has_job is true only when the row says exactly true', async () => {
  expect(
    'db',
    SUMMARY_RE,
    [OWNER, JOB],
    res([
      { id: 'a', name: 'A', updated_at: '2026-12-01T00:00:00Z', song_count: 1, has_job: true },
      { id: 'b', name: 'B', updated_at: '2026-12-01T00:00:00Z', song_count: 1, has_job: false },
      { id: 'c', name: 'C', updated_at: '2026-12-01T00:00:00Z', song_count: 1, has_job: null },
    ]),
  );
  const out = await lib.listSetLists(OWNER, JOB);
  assert.deepEqual(out.map((r) => r.has_job), [true, false, false]);
  done();
});

test('listSetLists: no lists -> empty array', async () => {
  expect('db', SUMMARY_RE, [OWNER, null], res([]));
  assert.deepEqual(await lib.listSetLists(OWNER, null), []);
  done();
});

// ------------------------------------------------------------------ createSetList

const COUNT_LISTS_RE = /^SELECT count\(\*\)::int AS n FROM public\.set_lists WHERE user_id = \$1::uuid$/;
const ADVISORY_RE = /^SELECT pg_advisory_xact_lock\(hashtextextended\('set_lists:' \|\| \$1::text, 0\)\)$/;
const INSERT_LIST_RE = /^INSERT INTO public\.set_lists \(user_id, name\) VALUES \(\$1::uuid, \$2\) RETURNING id::text AS id, name, updated_at$/;

test('createSetList: advisory lock FIRST, then owner-scoped count, then insert; all in one tx', async () => {
  expect('tx', ADVISORY_RE, [OWNER]);
  expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: 3 }]));
  expect('tx', INSERT_LIST_RE, [OWNER, 'Friday gig'], res([{ id: 'new-id', name: 'Friday gig', updated_at: new Date('2026-12-01T12:00:00.000Z') }]));
  const out = await lib.createSetList(OWNER, 'Friday gig');
  assert.deepEqual(out, { ok: true, list: { id: 'new-id', name: 'Friday gig', song_count: 0, updated_at: '2026-12-01T12:00:00.000Z' } });
  assert.equal(txCalls, 1);
  assert.deepEqual(log.map((l) => l.via), ['tx', 'tx', 'tx']);
  done();
});

test('createSetList: updated_at string is normalised to ISO', async () => {
  expect('tx', ADVISORY_RE, [OWNER]);
  expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: 0 }]));
  expect('tx', INSERT_LIST_RE, [OWNER, 'X'], res([{ id: 'i', name: 'X', updated_at: '2026-12-01T12:00:00Z' }]));
  const out = await lib.createSetList(OWNER, 'X');
  assert.equal(out.list.updated_at, '2026-12-01T12:00:00.000Z');
  done();
});

test('createSetList: list limit boundary N-1 ok, N refused, N+1 refused (no insert)', async () => {
  for (const [count, ok] of [[MAX_SET_LISTS - 1, true], [MAX_SET_LISTS, false], [MAX_SET_LISTS + 1, false]]) {
    log = [];
    expect('tx', ADVISORY_RE, [OWNER]);
    expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: count }]));
    if (ok) expect('tx', INSERT_LIST_RE, [OWNER, 'N'], res([{ id: 'i', name: 'N', updated_at: '2026-12-01T00:00:00Z' }]));
    const out = await lib.createSetList(OWNER, 'N');
    if (ok) assert.equal(out.ok, true, `count ${count}`);
    else assert.deepEqual(out, { ok: false, reason: 'limit' }, `count ${count}`);
    assert.equal(log.length, ok ? 3 : 2, `count ${count}`);
    done();
  }
});

test('createSetList: count given as a string "50" still hits the limit; missing count row counts as 0', async () => {
  expect('tx', ADVISORY_RE, [OWNER]);
  expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: '50' }]));
  assert.deepEqual(await lib.createSetList(OWNER, 'S'), { ok: false, reason: 'limit' });
  expect('tx', ADVISORY_RE, [OWNER]);
  expect('tx', COUNT_LISTS_RE, [OWNER], res([]));
  expect('tx', INSERT_LIST_RE, [OWNER, 'S'], res([{ id: 'i', name: 'S', updated_at: '2026-12-01T00:00:00Z' }]));
  assert.equal((await lib.createSetList(OWNER, 'S')).ok, true);
  done();
});

test('createSetList: unique violation on set_lists_user_name_key -> name_taken', async () => {
  expect('tx', ADVISORY_RE, [OWNER]);
  expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: 1 }]));
  expect('tx', INSERT_LIST_RE, [OWNER, 'Dup'], { throw: uv('set_lists_user_name_key') });
  assert.deepEqual(await lib.createSetList(OWNER, 'Dup'), { ok: false, reason: 'name_taken' });
  done();
});

test('createSetList: any other error is rethrown unchanged (other constraint, other code, no constraint)', async () => {
  for (const err of [uv('some_other_key'), uv('set_lists_user_name_key', '23503'), uv(undefined), new Error('boom')]) {
    expect('tx', ADVISORY_RE, [OWNER]);
    expect('tx', COUNT_LISTS_RE, [OWNER], res([{ n: 1 }]));
    expect('tx', INSERT_LIST_RE, [OWNER, 'E'], { throw: err });
    await assert.rejects(lib.createSetList(OWNER, 'E'), (e) => e === err);
  }
  done();
});

// ------------------------------------------------------------------ renameSetList

const RENAME_RE = /^UPDATE public\.set_lists SET name = \$3, updated_at = now\(\) WHERE id = \$1::uuid AND user_id = \$2::uuid$/;

test('renameSetList: ok when a row changed; params [list, owner, name]; via db.query (no tx)', async () => {
  expect('db', RENAME_RE, [LIST, OWNER, 'New'], res([], 1));
  assert.deepEqual(await lib.renameSetList(OWNER, LIST, 'New'), { ok: true });
  assert.equal(txCalls, 0);
  done();
});

test('renameSetList: zero or null rowCount -> not_found (not the caller\'s list)', async () => {
  expect('db', RENAME_RE, [LIST, OWNER, 'New'], res([], 0));
  assert.deepEqual(await lib.renameSetList(OWNER, LIST, 'New'), { ok: false, reason: 'not_found' });
  expect('db', RENAME_RE, [LIST, OWNER, 'New'], { rows: [], rowCount: null });
  assert.deepEqual(await lib.renameSetList(OWNER, LIST, 'New'), { ok: false, reason: 'not_found' });
  done();
});

test('renameSetList: name unique violation -> name_taken; other errors rethrown', async () => {
  expect('db', RENAME_RE, [LIST, OWNER, 'Dup'], { throw: uv('set_lists_user_name_key') });
  assert.deepEqual(await lib.renameSetList(OWNER, LIST, 'Dup'), { ok: false, reason: 'name_taken' });
  const other = uv('different_key');
  expect('db', RENAME_RE, [LIST, OWNER, 'Dup'], { throw: other });
  await assert.rejects(lib.renameSetList(OWNER, LIST, 'Dup'), (e) => e === other);
  const plain = new Error('down');
  expect('db', RENAME_RE, [LIST, OWNER, 'Dup'], { throw: plain });
  await assert.rejects(lib.renameSetList(OWNER, LIST, 'Dup'), (e) => e === plain);
  done();
});

// ------------------------------------------------------------------ deleteSetList

const DELETE_RE = /^DELETE FROM public\.set_lists WHERE id = \$1::uuid AND user_id = \$2::uuid RETURNING ARRAY\(SELECT s\.item_id::text FROM public\.set_list_songs s WHERE s\.set_list_id = set_lists\.id\) AS item_ids$/;

test('deleteSetList: the ids of its items, [] for an empty list, null when nothing was deleted; owner-scoped; only the list table', async () => {
  expect('db', DELETE_RE, [LIST, OWNER], res([{ item_ids: [ITEM_A, ITEM_B] }]));
  assert.deepEqual(await lib.deleteSetList(OWNER, LIST), [ITEM_A, ITEM_B]);
  expect('db', DELETE_RE, [LIST, OWNER], res([{ item_ids: [] }]));
  assert.deepEqual(await lib.deleteSetList(OWNER, LIST), []);
  expect('db', DELETE_RE, [LIST, OWNER], res([]));
  assert.equal(await lib.deleteSetList(OWNER, LIST), null);
  assert.ok(log.every((l) => !/\bjobs\b/.test(l.sql)), 'never touches jobs');
  done();
});

// ------------------------------------------------------------------ getSetList / toItem

const LIST_LOOKUP_RE = /^SELECT id::text AS id, name, EXISTS \(SELECT 1 FROM public\.set_list_share_members m WHERE m\.copied_set_list_id = set_lists\.id AND m\.user_id = \$2::uuid\) AS member FROM public\.set_lists WHERE id = \$1::uuid AND user_id = \$2::uuid$/;

test('getSetList: not the caller\'s list -> null after ONE statement (no items read)', async () => {
  expect('db', LIST_LOOKUP_RE, [LIST, OWNER], res([]));
  assert.equal(await lib.getSetList(OWNER, LIST), null);
  assert.equal(log.length, 1);
  done();
});

test('getSetList: items query is owner-scoped, carries the live-job predicate, params [list, owner, in-flight]', async () => {
  expect('db', LIST_LOOKUP_RE, [LIST, OWNER], res([{ id: LIST, name: 'Gig' }]));
  expect('db', /^SELECT s\.item_id::text AS item_id, s\.position, s\.source, s\.title, r\.id AS live_id, r\.status AS live_status, r\.title AS live_title, CASE WHEN r\.id IS NULL AND n\.status = 'failed' AND n\.kept THEN n\.id END AS failed_id, \(r\.status IS DISTINCT FROM 'done' AND s\.shared_job_id IS NOT NULL AND EXISTS \( SELECT 1 FROM jobs WHERE jobs\.id = s\.shared_job_id AND .+\)\) AS chart, s\.shared_job_id IS NOT NULL AS shared FROM public\.set_list_songs s LEFT JOIN LATERAL \(/, [LIST, OWNER, IN_FLIGHT_STATUSES], res([]));
  const out = await lib.getSetList(OWNER, LIST);
  assert.deepEqual(out, { id: LIST, name: 'Gig', is_demo: false, items: [] });
  const sql = log[1].sql;
  // `chart` (a copied song): only while it has no finished song of its own, and only by the full chart rule
  assert.ok(sql.includes(`WHERE jobs.id = s.shared_job_id AND (jobs.status = 'done' AND ${norm(JOB_RETAINED_UNTIL_SQL)} > now() AND jobs.client_ip_hash IS DISTINCT FROM 'purged' AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = jobs.user_id AND u.deleted_at IS NULL)))) AS chart`));
  // the live id must come from the matched live job, not the saved snapshot job_id
  assert.ok(sql.includes('LEFT JOIN LATERAL ( SELECT jobs.id::text AS id, jobs.status, jobs.title FROM jobs WHERE CASE s.source WHEN'));
  assert.ok(sql.includes("WHEN 'link' THEN jobs.user_id = $2::uuid AND jobs.youtube_url = s.youtube_url"));
  assert.ok(sql.includes("WHEN 'upload' THEN jobs.id = s.job_id AND jobs.user_id = $2::uuid"));
  assert.ok(sql.includes('ELSE jobs.id = s.job_id AND jobs.is_demo END'));
  assert.ok(sql.includes(`AND ((jobs.status = 'done' AND ${norm(JOB_RETAINED_UNTIL_SQL)} > now()) OR jobs.status = ANY($3::text[]))`));
  assert.ok(sql.includes('ORDER BY jobs.created_at DESC LIMIT 1 ) r ON true LEFT JOIN LATERAL ('));
  // "did not finish" (30B): the newest try at the song, looked at only when nothing plays, and only the owner's own
  assert.ok(sql.includes(`LEFT JOIN LATERAL ( SELECT jobs.id::text AS id, jobs.status, ${norm(JOB_RETAINED_UNTIL_SQL)} > now() AS kept FROM jobs WHERE r.id IS NULL AND jobs.user_id = $2::uuid AND CASE s.source WHEN 'link' THEN jobs.youtube_url = s.youtube_url WHEN 'upload' THEN jobs.id = s.job_id ELSE false END ORDER BY jobs.created_at DESC LIMIT 1 ) n ON true WHERE s.set_list_id = $1::uuid ORDER BY s.position`));
  done();
});

test('getSetList: rows are mapped through toItem, in the order the DB gave them', async () => {
  expect('db', LIST_LOOKUP_RE, [LIST, OWNER], res([{ id: LIST, name: 'Gig' }]));
  expect('db', /^SELECT s\.item_id/, [LIST, OWNER, IN_FLIGHT_STATUSES], res([
    { item_id: ITEM_A, position: 0, source: 'link', title: 'One', live_id: JOB, live_status: 'done' },
    { item_id: ITEM_B, position: 1, source: 'upload', title: null, live_id: null, live_status: null },
    { item_id: 'item-c', position: 2, source: 'link', title: 'Three', live_id: null, live_status: null, failed_id: 'job-failed' },
  ]));
  const out = await lib.getSetList(OWNER, LIST);
  assert.deepEqual(out.items, [
    { item_id: ITEM_A, position: 0, source: 'link', title: 'One', state: 'ready', job_id: JOB },
    { item_id: ITEM_B, position: 1, source: 'upload', title: 'Untitled song', state: 'unavailable', job_id: null },
    { item_id: 'item-c', position: 2, source: 'link', title: 'Three', state: 'failed', job_id: null, failed_job_id: 'job-failed' },
  ]);
  assert.equal(out.id, LIST);
  assert.equal(out.name, 'Gig');
  done();
});

test('getSetList: list id/name come from the lookup row, not the argument', async () => {
  expect('db', LIST_LOOKUP_RE, [LIST, OWNER], res([{ id: 'canonical-id', name: 'Canonical' }]));
  expect('db', /^SELECT s\.item_id/, [LIST, OWNER, IN_FLIGHT_STATUSES], res([]));
  const out = await lib.getSetList(OWNER, LIST);
  assert.equal(out.id, 'canonical-id');
  assert.equal(out.name, 'Canonical');
  done();
});

const mk = (o) => ({ item_id: ITEM_A, position: 0, source: 'link', title: 'T', live_id: JOB, live_status: 'done', ...o });

test('toItem: done -> ready with the live job id', () => {
  for (const source of ['link', 'upload', 'demo']) {
    assert.deepEqual(lib.toItem(mk({ source })), { item_id: ITEM_A, position: 0, source, title: 'T', state: 'ready', job_id: JOB });
  }
});

test('toItem: every in-flight status -> processing with the live job id', () => {
  for (const s of IN_FLIGHT_STATUSES) {
    const it = lib.toItem(mk({ live_status: s }));
    assert.equal(it.state, 'processing', s);
    assert.equal(it.job_id, JOB, s);
  }
});

test('toItem: nothing live -> link is expired, upload and demo are unavailable; job_id null', () => {
  for (const [source, state] of [['link', 'expired'], ['upload', 'unavailable'], ['demo', 'unavailable']]) {
    assert.deepEqual(lib.toItem(mk({ source, live_id: null, live_status: null })), { item_id: ITEM_A, position: 0, source, title: 'T', state, job_id: null });
  }
});

test('toItem: a failed (or unknown) live status is not live; live_id is NOT leaked', () => {
  for (const s of ['failed', 'weird', '']) {
    const l = lib.toItem(mk({ source: 'link', live_status: s }));
    assert.equal(l.state, 'expired', `link ${s}`);
    assert.equal(l.job_id, null, `link ${s}`);
    const u = lib.toItem(mk({ source: 'upload', live_status: s }));
    assert.equal(u.state, 'unavailable', `upload ${s}`);
    assert.equal(u.job_id, null, `upload ${s}`);
  }
});

test('toItem: title trimmed; blank/null -> "Untitled song"; position coerced to Number', () => {
  assert.equal(lib.toItem(mk({ title: '  Spaced  ' })).title, 'Spaced');
  assert.equal(lib.toItem(mk({ title: '   ' })).title, 'Untitled song');
  assert.equal(lib.toItem(mk({ title: '' })).title, 'Untitled song');
  assert.equal(lib.toItem(mk({ title: null })).title, 'Untitled song');
  assert.strictEqual(lib.toItem(mk({ position: '7' })).position, 7);
});

test('toItem: ready/processing with a null live_id gives job_id null', () => {
  assert.deepEqual([lib.toItem(mk({ live_id: null })).state, lib.toItem(mk({ live_id: null })).job_id], ['ready', null]);
  assert.deepEqual([lib.toItem(mk({ live_id: null, live_status: 'queued' })).state, lib.toItem(mk({ live_id: null, live_status: 'queued' })).job_id], ['processing', null]);
});

// ------------------------------------------------------------------ getDemoSet

test('getDemoSet: three catalog songs in #322 order, ready where a demo job exists', async () => {
  demoJobs = [
    { slug: 'lucky-ticket', id: 'job-lucky' },
    { slug: 'offline', id: 'job-offline' },
    { slug: 'im-asking-you', id: 'job-asking' },
    { slug: 'not-in-the-set', id: 'job-other' },
  ];
  const out = await lib.getDemoSet();
  assert.equal(out.id, DEMO_SET_ID);
  assert.equal(out.id, 'demo');
  assert.equal(out.name, DEMO_SET_NAME);
  assert.equal(out.is_demo, true);
  assert.deepEqual(out.items, [
    { item_id: 'im-asking-you', position: 0, source: 'demo', title: 'I’m Asking You', state: 'ready', job_id: 'job-asking' },
    { item_id: 'offline', position: 1, source: 'demo', title: 'Offline', state: 'ready', job_id: 'job-offline' },
    { item_id: 'lucky-ticket', position: 2, source: 'demo', title: 'Lucky Ticket', state: 'ready', job_id: 'job-lucky' },
  ]);
  assert.equal(log.length, 0, 'no SQL of its own: it reads through listDemoJobs');
});

test('getDemoSet: a missing demo job is an unavailable row (set never disappears, never errors)', async () => {
  demoJobs = [{ slug: 'offline', id: 'job-offline' }];
  const out = await lib.getDemoSet();
  assert.deepEqual(out.items.map((i) => [i.item_id, i.state, i.job_id]), [
    ['im-asking-you', 'unavailable', null],
    ['offline', 'ready', 'job-offline'],
    ['lucky-ticket', 'unavailable', null],
  ]);
  demoJobs = [];
  const none = await lib.getDemoSet();
  assert.deepEqual(none.items.map((i) => i.state), ['unavailable', 'unavailable', 'unavailable']);
  assert.deepEqual(none.items.map((i) => i.position), [0, 1, 2]);
});

test('getDemoSet: an off-catalog job listed first never stands in for a missing catalog song', async () => {
  demoJobs = [
    { slug: 'not-in-the-set', id: 'job-other' },
    { slug: 'offline', id: 'job-offline' },
  ];
  const out = await lib.getDemoSet();
  assert.deepEqual(out.items.map((i) => [i.item_id, i.state, i.job_id]), [
    ['im-asking-you', 'unavailable', null],
    ['offline', 'ready', 'job-offline'],
    ['lucky-ticket', 'unavailable', null],
  ]);
});

test('getDemoSet: a failing demo read propagates', async () => {
  const err = new Error('db down');
  globalThis.__fake.listDemoJobs = async () => {
    throw err;
  };
  await assert.rejects(lib.getDemoSet(), (e) => e === err);
});

// ------------------------------------------------------------------ addSongToSetList

const JOB_SELECT_RE = /^SELECT jobs\.id::text AS id, jobs\.is_demo, jobs\.youtube_url, jobs\.video_id, jobs\.title, jobs\.original_filename FROM jobs WHERE jobs\.id = \$1::uuid AND \(jobs\.user_id = \$2::uuid OR jobs\.is_demo = true\) AND \(jobs\.status = 'done' OR jobs\.status = ANY\(\$3::text\[\]\)\) AND /;
const EXISTING_RE = /^SELECT item_id::text AS item_id FROM public\.set_list_songs WHERE set_list_id = \$1::uuid AND \(job_id = \$2::uuid OR \(\$3::text IS NOT NULL AND youtube_url = \$3::text\)\)$/;
const COUNT_SONGS_RE = /^SELECT count\(\*\)::int AS n FROM public\.set_list_songs WHERE set_list_id = \$1::uuid$/;
const INSERT_SONG_RE = /^INSERT INTO public\.set_list_songs \(set_list_id, job_id, source, youtube_url, video_id, title, position, added_at\) VALUES \(\$1::uuid, \$2::uuid, \$3, \$4, \$5, \$6, \$7, clock_timestamp\(\)\) RETURNING item_id::text AS item_id$/;

const jobRow = (o = {}) => ({ id: JOB, is_demo: false, youtube_url: YT, video_id: null, title: 'Song', original_filename: null, ...o });

// Script a successful add up to the insert; returns nothing. `count` is the song count.
function scriptAdd({ job, count = 0, insert, url = job.youtube_url && !job.is_demo ? job.youtube_url : null, jobId = JOB }) {
  lockOk();
  expect('tx', JOB_SELECT_RE, [jobId, OWNER, IN_FLIGHT_STATUSES], res([job]));
  expect('tx', EXISTING_RE, [LIST, jobId, url], res([]));
  expect('tx', COUNT_SONGS_RE, [LIST], res([{ n: count }]));
  if (insert) {
    expect('tx', INSERT_SONG_RE, insert, res([{ item_id: ITEM_C }]));
    expect('tx', TOUCH_RE, [LIST]);
  }
}

test('add: list not the caller\'s -> not_found after the lock only (no job read)', async () => {
  lockMiss();
  assert.deepEqual(await lib.addSongToSetList(OWNER, LIST, JOB), { ok: false, reason: 'not_found' });
  assert.equal(txCalls, 1);
  assert.equal(log.length, 1);
  done();
});

test('add: job not found / not live / not the caller\'s -> job_not_found, nothing written', async () => {
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([]));
  assert.deepEqual(await lib.addSongToSetList(OWNER, LIST, JOB), { ok: false, reason: 'job_not_found' });
  assert.equal(log.length, 2);
  done();
});

test('add: job query carries owner/demo predicate, live-job predicate and the retention gate', async () => {
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([]));
  await lib.addSongToSetList(OWNER, LIST, JOB);
  assert.ok(log[1].sql.endsWith(`AND ${norm(JOB_RETAINED_UNTIL_SQL)} > now()`));
  done();
});

test('add: ordering is lock, job, existing, count, insert, touch (all in one tx)', async () => {
  scriptAdd({ job: jobRow(), count: 0, insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', 0] });
  const out = await lib.addSongToSetList(OWNER, LIST, JOB);
  assert.deepEqual(out, { ok: true, added: true, item_id: ITEM_C });
  assert.equal(txCalls, 1);
  assert.equal(log.length, 6);
  assert.deepEqual(log.map((l) => l.via), Array(6).fill('tx'));
  done();
});

test('add: source is link / upload / demo (demo wins over a youtube_url); url only for link', async () => {
  scriptAdd({ job: jobRow({ youtube_url: null, original_filename: 'take1.wav', title: null }), insert: [LIST, JOB, 'upload', null, null, 'take1.wav', 0], url: null });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  scriptAdd({ job: jobRow({ youtube_url: '', title: 'Empty url' }), insert: [LIST, JOB, 'upload', null, null, 'Empty url', 0], url: null });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  scriptAdd({ job: jobRow({ is_demo: true, youtube_url: YT, title: 'Whatever' }), insert: [LIST, JOB, 'demo', null, null, 'Whatever', 0], url: null });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  done();
});

test('add: dedupe -> added false with the existing item id; no count, no insert, no touch', async () => {
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([jobRow()]));
  expect('tx', EXISTING_RE, [LIST, JOB, YT], res([{ item_id: ITEM_B }]));
  assert.deepEqual(await lib.addSongToSetList(OWNER, LIST, JOB), { ok: true, added: false, item_id: ITEM_B });
  assert.equal(log.length, 3);
  done();
});

test('add: dedupe is checked BEFORE the limit (a full list still answers added:false for a present song)', async () => {
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([jobRow({ youtube_url: null })]));
  expect('tx', EXISTING_RE, [LIST, JOB, null], res([{ item_id: ITEM_B }]));
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, false);
  done();
});

test('add: song limit boundary N-1 added at position N-1, N refused, N+1 refused', async () => {
  scriptAdd({ job: jobRow(), count: MAX_SET_LIST_SONGS - 1, insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', MAX_SET_LIST_SONGS - 1] });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  for (const n of [MAX_SET_LIST_SONGS, MAX_SET_LIST_SONGS + 1]) {
    log = [];
    scriptAdd({ job: jobRow(), count: n });
    assert.deepEqual(await lib.addSongToSetList(OWNER, LIST, JOB), { ok: false, reason: 'limit' }, `count ${n}`);
    assert.equal(log.length, 4, `count ${n}: no insert`);
    done();
  }
});

test('add: count as string "200" is still the limit; a missing count row counts as 0 (position 0)', async () => {
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([jobRow()]));
  expect('tx', EXISTING_RE, [LIST, JOB, YT], res([]));
  expect('tx', COUNT_SONGS_RE, [LIST], res([{ n: '200' }]));
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).reason, 'limit');
  lockOk();
  expect('tx', JOB_SELECT_RE, [JOB, OWNER, IN_FLIGHT_STATUSES], res([jobRow()]));
  expect('tx', EXISTING_RE, [LIST, JOB, YT], res([]));
  expect('tx', COUNT_SONGS_RE, [LIST], res([]));
  expect('tx', INSERT_SONG_RE, [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', 0], res([{ item_id: ITEM_C }]));
  expect('tx', TOUCH_RE, [LIST]);
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  done();
});

test('add: the position is the pre-insert count (append at the end)', async () => {
  scriptAdd({ job: jobRow(), count: 7, insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', 7] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  done();
});

test('add: title is trimmed, falls back to original_filename, then null; clipped to 300 code points', async () => {
  scriptAdd({ job: jobRow({ title: '  Padded  ' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Padded', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  scriptAdd({ job: jobRow({ title: '   ', original_filename: ' file.mp3 ' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'file.mp3', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  scriptAdd({ job: jobRow({ title: null, original_filename: null }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', null, 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  scriptAdd({ job: jobRow({ title: '', original_filename: '   ' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', null, 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  // 300 stays, 301 is cut to 300; astral characters count as one each.
  const t300 = 'x'.repeat(300);
  scriptAdd({ job: jobRow({ title: t300 }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', t300, 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  scriptAdd({ job: jobRow({ title: t300 + 'y' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', t300, 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  const astral = '\u{1F3B8}'.repeat(301);
  scriptAdd({ job: jobRow({ title: astral }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', '\u{1F3B8}'.repeat(300), 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  // The filename fallback is clipped too.
  scriptAdd({ job: jobRow({ title: null, original_filename: t300 + 'z' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', t300, 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  done();
});

test('add: a demo song takes its catalog title (by the ROW id), else the job title', async () => {
  const demoUrl = null;
  scriptAdd({ job: jobRow({ id: LUCKY_JOB, is_demo: true, youtube_url: null, title: 'Row title' }), jobId: JOB, url: demoUrl, insert: [LIST, JOB, 'demo', null, null, 'Lucky Ticket', 0] });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  scriptAdd({ job: jobRow({ id: JOB, is_demo: true, youtube_url: null, title: 'Row title' }), url: demoUrl, insert: [LIST, JOB, 'demo', null, null, 'Row title', 0] });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  // A non-demo job that happens to carry a catalog-looking id keeps its own title.
  scriptAdd({ job: jobRow({ id: LUCKY_JOB, is_demo: false, title: 'Mine' }), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Mine', 0] });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).added, true);
  // Demo with a catalog id but no row title still uses the catalog title.
  scriptAdd({ job: jobRow({ id: LUCKY_JOB, is_demo: true, youtube_url: null, title: null }), url: demoUrl, insert: [LIST, JOB, 'demo', null, null, 'Lucky Ticket', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  done();
});

test('add: video_id uses the row value only when it is exactly 11 URL-safe chars, else derives from the link', async () => {
  const ins = (vid) => [LIST, JOB, 'link', YT, vid, 'Song', 0];
  scriptAdd({ job: jobRow({ video_id: 'abcDEF_-123' }), insert: ins('abcDEF_-123') });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  for (const bad of ['short', 'abcDEF_-1234', 'has space!!', 'abcDEF_-12$', '']) {
    scriptAdd({ job: jobRow({ video_id: bad }), insert: ins('dQw4w9WgXcQ') });
    await lib.addSongToSetList(OWNER, LIST, JOB);
  }
  // 10 chars + trailing newline would pass an unanchored or $-only check on some engines.
  scriptAdd({ job: jobRow({ video_id: 'abcDEF_-123\n' }), insert: ins('dQw4w9WgXcQ') });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  scriptAdd({ job: jobRow({ video_id: 'xxabcDEF_-123xx' }), insert: ins('dQw4w9WgXcQ') });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  // No usable row id and no link -> null.
  scriptAdd({ job: jobRow({ youtube_url: null, video_id: 'bad' }), url: null, insert: [LIST, JOB, 'upload', null, null, 'Song', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  // A link whose URL has no extractable id -> null.
  scriptAdd({ job: jobRow({ youtube_url: 'https://example.com/x', video_id: null }), url: 'https://example.com/x', insert: [LIST, JOB, 'link', 'https://example.com/x', null, 'Song', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  done();
});

test('add: video_id length boundary: 10 and 12 chars and 11 with an illegal char are rejected, 11 valid is kept', async () => {
  const ins = (vid) => [LIST, JOB, 'link', YT, vid, 'Song', 0];
  // Link job: a rejected row id falls back to the id derived from the link.
  for (const bad of ['abcDEF_-12', 'abcDEF_-1234', 'abcDEF_-12.', 'abcDEF 1234']) {
    scriptAdd({ job: jobRow({ video_id: bad }), insert: ins('dQw4w9WgXcQ') });
    await lib.addSongToSetList(OWNER, LIST, JOB);
  }
  scriptAdd({ job: jobRow({ video_id: 'abcDEF_-123' }), insert: ins('abcDEF_-123') });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  // Upload job (no link): a rejected row id falls back to null.
  for (const bad of ['abcDEF_-12', 'abcDEF_-1234', 'abcDEF_-12.', 'abcDEF 1234']) {
    scriptAdd({ job: jobRow({ youtube_url: null, video_id: bad }), url: null, insert: [LIST, JOB, 'upload', null, null, 'Song', 0] });
    await lib.addSongToSetList(OWNER, LIST, JOB);
  }
  done();
});

test('add: a demo job keeps the row video_id (not derived), url param stays null', async () => {
  scriptAdd({ job: jobRow({ is_demo: true, video_id: 'abcDEF_-123' }), url: null, insert: [LIST, JOB, 'demo', null, 'abcDEF_-123', 'Song', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  done();
});

test('add: ids are echoed from the argument into insert; item_id comes from RETURNING', async () => {
  scriptAdd({ job: jobRow(), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', 0] });
  assert.equal((await lib.addSongToSetList(OWNER, LIST, JOB)).item_id, ITEM_C);
  done();
});

// ------------------------------------------------------------------ removeSongFromSetList

const DEL_ITEM_RE = /^DELETE FROM public\.set_list_songs WHERE set_list_id = \$1::uuid AND item_id = \$2::uuid RETURNING item_id::text AS item_id$/;
const DEL_JOB_RE = /^DELETE FROM public\.set_list_songs WHERE set_list_id = \$1::uuid AND \(job_id = \$2::uuid OR \(source = 'link' AND youtube_url = \( SELECT j\.youtube_url FROM public\.jobs j WHERE j\.id = \$2::uuid AND j\.user_id = \$3::uuid\)\)\) RETURNING item_id::text AS item_id$/;
const RENUMBER_RE = /^UPDATE public\.set_list_songs s SET position = o\.rn - 1 FROM \(SELECT item_id, row_number\(\) OVER \(ORDER BY position\) AS rn FROM public\.set_list_songs WHERE set_list_id = \$1::uuid\) o WHERE s\.item_id = o\.item_id AND s\.position <> o\.rn - 1$/;

test('remove: list not the caller\'s -> not_found after the lock only', async () => {
  lockMiss();
  assert.deepEqual(await lib.removeSongFromSetList(OWNER, LIST, { itemId: ITEM_A }), { ok: false, reason: 'not_found' });
  assert.equal(log.length, 1);
  assert.equal(txCalls, 1);
  done();
});

test('remove by itemId: lock, delete, renumber, touch (in that order, one tx)', async () => {
  lockOk();
  expect('tx', DEL_ITEM_RE, [LIST, ITEM_A], res([{ item_id: ITEM_A }]));
  expect('tx', RENUMBER_RE, [LIST]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.removeSongFromSetList(OWNER, LIST, { itemId: ITEM_A }), { ok: true, item_ids: [ITEM_A] });
  assert.equal(log.length, 4);
  assert.deepEqual(log.map((l) => l.via), ['tx', 'tx', 'tx', 'tx']);
  done();
});

test('remove by jobId: owner id is bound inside the link-URL subselect; params [list, job, owner]', async () => {
  lockOk();
  expect('tx', DEL_JOB_RE, [LIST, JOB, OWNER], res([{ item_id: ITEM_A }]));
  expect('tx', RENUMBER_RE, [LIST]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.removeSongFromSetList(OWNER, LIST, { jobId: JOB }), { ok: true, item_ids: [ITEM_A] });
  done();
});

test('remove: nothing matched -> no ids; no renumber, no touch (either key)', async () => {
  lockOk();
  expect('tx', DEL_ITEM_RE, [LIST, ITEM_A], res([]));
  assert.deepEqual(await lib.removeSongFromSetList(OWNER, LIST, { itemId: ITEM_A }), { ok: true, item_ids: [] });
  assert.equal(log.length, 2);
  lockOk();
  expect('tx', DEL_JOB_RE, [LIST, JOB, OWNER], res([]));
  assert.deepEqual(await lib.removeSongFromSetList(OWNER, LIST, { jobId: JOB }), { ok: true, item_ids: [] });
  assert.equal(log.length, 4);
  done();
});

test('remove: renumbering closes the gap (0..n-1 in the current order), pinned by SQL shape', async () => {
  lockOk();
  expect('tx', DEL_ITEM_RE, [LIST, ITEM_B], res([{ item_id: ITEM_A }]));
  expect('tx', RENUMBER_RE, [LIST]);
  expect('tx', TOUCH_RE, [LIST]);
  await lib.removeSongFromSetList(OWNER, LIST, { itemId: ITEM_B });
  const renumber = log[2].sql;
  assert.ok(renumber.includes('row_number() OVER (ORDER BY position)'));
  assert.ok(renumber.includes('SET position = o.rn - 1'));
  assert.ok(renumber.includes('AND s.position <> o.rn - 1'));
  done();
});

// ------------------------------------------------------------------ reorderSetList

const CUR_RE = /^SELECT item_id::text AS item_id FROM public\.set_list_songs WHERE set_list_id = \$1::uuid$/;
const REORDER_RE = /^UPDATE public\.set_list_songs s SET position = o\.ord - 1 FROM unnest\(\$2::uuid\[\]\) WITH ORDINALITY AS o\(item_id, ord\) WHERE s\.set_list_id = \$1::uuid AND s\.item_id = o\.item_id$/;
const cur = (...ids) => res(ids.map((item_id) => ({ item_id })));

test('reorder: list not the caller\'s -> not_found after the lock only', async () => {
  lockMiss();
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A]), { ok: false, reason: 'not_found' });
  assert.equal(log.length, 1);
  done();
});

test('reorder: a valid permutation rewrites all positions then touches the list (lock, read, update, touch)', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B, ITEM_C));
  expect('tx', REORDER_RE, [LIST, [ITEM_C, ITEM_A, ITEM_B]]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_C, ITEM_A, ITEM_B]), { ok: true });
  assert.equal(txCalls, 1);
  assert.equal(log.length, 4);
  done();
});

test('reorder: the identity order is accepted (still rewrites)', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B));
  expect('tx', REORDER_RE, [LIST, [ITEM_A, ITEM_B]]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_B]), { ok: true });
  done();
});

test('reorder: ids compare case-insensitively and are lowercased into the update', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A.toUpperCase(), ITEM_B));
  expect('tx', REORDER_RE, [LIST, [ITEM_B, ITEM_A]]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_B.toUpperCase(), ITEM_A.toUpperCase()]), { ok: true });
  done();
});

test('reorder: an empty list accepts the empty order', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur());
  expect('tx', REORDER_RE, [LIST, []]);
  expect('tx', TOUCH_RE, [LIST]);
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, []), { ok: true });
  done();
});

test('reorder: stale when an id is MISSING (shorter order); no update', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B, ITEM_C));
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_B]), { ok: false, reason: 'stale' });
  assert.equal(log.length, 2);
  done();
});

test('reorder: stale when an EXTRA id is appended (longer order)', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B));
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_B, ITEM_C]), { ok: false, reason: 'stale' });
  assert.equal(log.length, 2);
  done();
});

test('reorder: stale when an unknown id replaces a known one (same length)', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B));
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_C]), { ok: false, reason: 'stale' });
  assert.equal(log.length, 2);
  done();
});

test('reorder: stale on a DUPLICATE id even when length matches and every id exists', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B));
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_A]), { ok: false, reason: 'stale' });
  assert.equal(log.length, 2);
  // A duplicate that differs only by case is still a duplicate.
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B));
  assert.deepEqual(await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_A.toUpperCase()]), { ok: false, reason: 'stale' });
  done();
});

test('reorder: stale when the list has items and the order is empty; and when the list is empty and the order is not', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A));
  assert.equal((await lib.reorderSetList(OWNER, LIST, [])).reason, 'stale');
  lockOk();
  expect('tx', CUR_RE, [LIST], cur());
  assert.equal((await lib.reorderSetList(OWNER, LIST, [ITEM_A])).reason, 'stale');
  done();
});

test('reorder: duplicate + missing at equal length (A,A,A against A,B,C is length 3 vs 3) is stale', async () => {
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A, ITEM_B, ITEM_C));
  assert.equal((await lib.reorderSetList(OWNER, LIST, [ITEM_A, ITEM_A, ITEM_A])).reason, 'stale');
  done();
});

// ------------------------------------------------------------------ owner scoping, every write path

test('owner scoping: every statement that names a list is either owner-bound or runs after the owned-list lock', async () => {
  // Item operations: the FIRST statement is always the owner-bound FOR UPDATE lock, and the
  // lock result gates everything after it (not_found tests above show nothing else runs).
  scriptAdd({ job: jobRow(), insert: [LIST, JOB, 'link', YT, 'dQw4w9WgXcQ', 'Song', 0] });
  await lib.addSongToSetList(OWNER, LIST, JOB);
  lockOk();
  expect('tx', DEL_ITEM_RE, [LIST, ITEM_A], res([]));
  await lib.removeSongFromSetList(OWNER, LIST, { itemId: ITEM_A });
  lockOk();
  expect('tx', CUR_RE, [LIST], cur(ITEM_A));
  await lib.reorderSetList(OWNER, LIST, [ITEM_B]);
  const firsts = [0, 6, 8].map((i) => log[i]);
  for (const f of firsts) {
    assert.match(f.sql, /user_id = \$2::uuid FOR UPDATE$/);
    assert.deepEqual(f.params, [LIST, OWNER]);
  }
  done();
});
