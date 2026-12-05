// Direct tests for lib/library-server.ts: the signed-in paste / Re-make "no double charge"
// logic (#372, #494 QW-2). The real library-server.ts and retention.ts run; the three modules
// they import that pull in the DB / R2 / Next are replaced:
//   @/lib/admission          -> IN_FLIGHT_STATUSES only (the real list, copied)
//   @/lib/jobs/create-link-job -> LINK_DEFAULT_STEMS only (the real list, copied)
//   @/lib/jobs/stem-artifacts  -> hasPlayableStems, which only calls the ipHash it is given
//                                 (so the "no client IP hash" default path is observable)
// A recording fake db {query(sql, params)} answers from scripts; no real DB, no clock, no sleeps.
//
// LIBRARY_SERVER_SRC (optional) points at an alternate copy of library-server.ts; used only
// for mutation testing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const IN_FLIGHT = ['queued', 'downloading', 'separating', 'extracting', 'uploading'];
const SIX = ['drums', 'bass', 'vocals', 'guitar', 'keys', 'other'];

const admissionStub = dataUrl(`export const IN_FLIGHT_STATUSES = ${JSON.stringify(IN_FLIGHT)};`);
const createLinkStub = dataUrl(`export const LINK_DEFAULT_STEMS = ${JSON.stringify(SIX)};`);
const artifactsStub = dataUrl(
  `export const hasPlayableStems = async (jobId, ipHash) => { const ip = ipHash(); globalThis.__probeCalls.push([jobId, ip]); return true; };`,
);
const retentionUrl = dataUrl(toJs(readFileSync(join(WEB, 'src', 'lib', 'retention.ts'), 'utf8')));
const retention = await import(retentionUrl);

const srcPath = process.env.LIBRARY_SERVER_SRC || join(WEB, 'src', 'lib', 'library-server.ts');
const lib = await import(
  dataUrl(
    toJs(readFileSync(srcPath, 'utf8'))
      .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionUrl}'`)
      .replace(/from ['"]@\/lib\/admission['"]/g, `from '${admissionStub}'`)
      .replace(/from ['"]@\/lib\/jobs\/create-link-job['"]/g, `from '${createLinkStub}'`)
      .replace(/from ['"]@\/lib\/jobs\/stem-artifacts['"]/g, `from '${artifactsStub}'`),
  ),
);
globalThis.__probeCalls = [];
console.warn = () => {}; // the skip warning is expected noise; one test swaps in a recorder

const USER = '33333333-3333-3333-3333-333333333333';
const ENTRY = '44444444-4444-4444-4444-444444444444';
const URL_ = 'https://www.youtube.com/watch?v=abc';
const norm = (s) => s.replace(/\s+/g, ' ').trim();

// A recording db. `answer(sql, params, n)` returns { rows, rowCount }; default: no rows.
function fakeDb(answer = () => ({ rows: [] })) {
  const log = [];
  return {
    log,
    query: async (sql, params) => {
      log.push({ sql, params });
      return answer(sql, params, log.length - 1);
    },
  };
}
const isLock = (sql) => sql === lib.LINK_DEDUPE_LOCK_SQL;
const isPasteLookup = (sql) => sql === lib.LIVE_JOB_BY_URL_AND_SELECTION_SQL;
const isUrlLookup = (sql) => sql === lib.LIVE_JOB_BY_URL_SQL;
const isEntryLock = (sql) => /FROM library_entries/.test(sql) && /FOR UPDATE/.test(sql);
const kind = (sql) =>
  isLock(sql) ? 'lock' : isPasteLookup(sql) ? 'paste' : isUrlLookup(sql) ? 'url' : isEntryLock(sql) ? 'entry' : 'other';

// Paste lookup answers in order; the last one repeats nothing (empty after the script ends).
function pasteScript(hits) {
  const q = [...hits];
  return (sql) => (isPasteLookup(sql) ? { rows: q.length ? [q.shift()] : [] } : { rows: [] });
}
const done = (id) => ({ id, status: 'done' });
const flying = (id) => ({ id, status: 'downloading' });
const ctx = (over = {}) => ({ userId: USER, canonicalUrl: URL_, requestedStems: SIX, loopLengthBars: 4, ...over });
const probeOf = (verdicts) => {
  const calls = [];
  const fn = async (id) => {
    calls.push(id);
    return verdicts[id];
  };
  fn.calls = calls;
  return fn;
};

// ─── pure helpers ─────────────────────────────────────────────────────────────────────────

test('isUnmigrated is true only for code 42P01', () => {
  assert.equal(lib.isUnmigrated({ code: '42P01' }), true);
  assert.equal(lib.isUnmigrated({ code: '42P02' }), false);
  assert.equal(lib.isUnmigrated({ code: '23505' }), false);
  assert.equal(lib.isUnmigrated({}), false);
  assert.equal(lib.isUnmigrated(null), false);
  assert.equal(lib.isUnmigrated(undefined), false);
  assert.equal(lib.isUnmigrated(new Error('x')), false);
});

test('normaliseStems: distinct, sorted; empty / null / undefined mean the default six', () => {
  assert.deepEqual(lib.normaliseStems(['vocals', 'bass', 'vocals', 'drums', 'bass']), ['bass', 'drums', 'vocals']);
  assert.deepEqual(lib.normaliseStems(['keys', 'drums']), ['drums', 'keys']);
  const sixSorted = [...SIX].sort();
  assert.deepEqual(lib.normaliseStems([]), sixSorted);
  assert.deepEqual(lib.normaliseStems(null), sixSorted);
  assert.deepEqual(lib.normaliseStems(undefined), sixSorted);
  assert.deepEqual(lib.normaliseStems(SIX), sixSorted);
  assert.equal(sixSorted.length, 6);
});

test('normaliseStems does not mutate its input', () => {
  const input = ['vocals', 'bass'];
  lib.normaliseStems(input);
  assert.deepEqual(input, ['vocals', 'bass']);
});

test('liveJobPredicate: done AND retained OR in-flight status, with the given placeholder', () => {
  assert.equal(
    lib.liveJobPredicate('$3'),
    `((jobs.status = 'done' AND ${retention.JOB_RETAINED_UNTIL_SQL} > now()) OR jobs.status = ANY($3::text[]))`,
  );
  assert.ok(lib.liveJobPredicate('$9').includes('ANY($9::text[])'));
  assert.ok(!lib.liveJobPredicate('$9').includes('$3'));
});

test('liveJobParams is [userId, url, IN_FLIGHT_STATUSES]', () => {
  assert.deepEqual(lib.liveJobParams(USER, URL_), [USER, URL_, IN_FLIGHT]);
});

test('the SQL texts are pinned exactly (owner scoping, selection match, skip list, ordering)', () => {
  const live = lib.liveJobPredicate('$3');
  assert.equal(
    norm(lib.LIVE_JOB_BY_URL_SQL),
    `SELECT jobs.id::text AS id FROM jobs WHERE jobs.user_id = $1::uuid AND jobs.youtube_url = $2 AND ${live} ORDER BY jobs.created_at DESC LIMIT 1`,
  );
  assert.equal(
    norm(lib.LIVE_JOB_BY_URL_AND_SELECTION_SQL),
    `SELECT jobs.id::text AS id, jobs.status FROM jobs WHERE jobs.user_id = $1::uuid AND jobs.youtube_url = $2 AND ${live} ` +
      `AND NOT (jobs.id = ANY($7::uuid[])) AND jobs.loop_length_bars = $5::int ` +
      `AND ARRAY(SELECT DISTINCT s FROM unnest(CASE WHEN COALESCE(cardinality(jobs.requested_stems), 0) = 0 ` +
      `THEN $6::text[] ELSE jobs.requested_stems END) AS u(s) ORDER BY s) = $4::text[] ` +
      `ORDER BY jobs.created_at DESC LIMIT 1`,
  );
});

test('LINK_DEDUPE_LOCK_SQL is a transaction-scoped advisory lock on link-dedupe:<user>:<url>', () => {
  assert.equal(
    lib.LINK_DEDUPE_LOCK_SQL,
    `SELECT pg_advisory_xact_lock(hashtextextended('link-dedupe:' || $1::text || ':' || $2::text, 0))`,
  );
});

// ─── findLiveJobByUrl ─────────────────────────────────────────────────────────────────────

test('findLiveJobByUrl: runs LIVE_JOB_BY_URL_SQL with [userId, url, IN_FLIGHT] and returns the id', async () => {
  const db = fakeDb(() => ({ rows: [{ id: 'job-1' }] }));
  assert.equal(await lib.findLiveJobByUrl(db, USER, URL_), 'job-1');
  assert.equal(db.log.length, 1);
  assert.equal(db.log[0].sql, lib.LIVE_JOB_BY_URL_SQL);
  assert.deepEqual(db.log[0].params, [USER, URL_, IN_FLIGHT]);
});

test('findLiveJobByUrl: null when no rows', async () => {
  assert.equal(await lib.findLiveJobByUrl(fakeDb(), USER, URL_), null);
});

// ─── findLiveJobForPaste ──────────────────────────────────────────────────────────────────

test('findLiveJobForPaste: 7 params in order, stems normalised, skipped ids passed, default six unsorted', async () => {
  const db = fakeDb(() => ({ rows: [{ id: 'j', status: 'done' }] }));
  const hit = await lib.findLiveJobForPaste(
    db,
    ctx({ requestedStems: ['vocals', 'drums', 'vocals'], loopLengthBars: 8 }),
    ['s1', 's2'],
  );
  assert.deepEqual(hit, { id: 'j', status: 'done' });
  assert.equal(db.log[0].sql, lib.LIVE_JOB_BY_URL_AND_SELECTION_SQL);
  assert.deepEqual(db.log[0].params, [USER, URL_, IN_FLIGHT, ['drums', 'vocals'], 8, SIX, ['s1', 's2']]);
});

test('findLiveJobForPaste: skipped defaults to [], empty stems become the sorted six, null when no rows', async () => {
  const db = fakeDb();
  assert.equal(await lib.findLiveJobForPaste(db, ctx({ requestedStems: [] })), null);
  assert.deepEqual(db.log[0].params[3], [...SIX].sort());
  assert.deepEqual(db.log[0].params[6], []);
});

test('findLiveJobForPaste passes copies, not the caller arrays', async () => {
  const db = fakeDb();
  const skipped = ['s1'];
  await lib.findLiveJobForPaste(db, ctx(), skipped);
  assert.notEqual(db.log[0].params[6], skipped);
  assert.notEqual(db.log[0].params[5], SIX);
});

// ─── pasteHooks.findExisting ──────────────────────────────────────────────────────────────

for (const status of [...IN_FLIGHT, 'done']) {
  test(`paste findExisting: a ${status} hit ${status === 'done' ? 'is probed once' : 'is reused without probing'}`, async () => {
    const probe = probeOf({ J1: true });
    const db = fakeDb(pasteScript([{ id: 'J1', status }]));
    const h = lib.pasteHooks({ probe });
    assert.equal(await h.findExisting(db, ctx()), 'J1');
    assert.deepEqual(probe.calls, status === 'done' ? ['J1'] : []);
    assert.equal(db.log.length, 1);
    assert.deepEqual(h.repasteSources(), []);
  });
}

test('paste findExisting: no hit means null, no probe, no repaste sources', async () => {
  const probe = probeOf({});
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(fakeDb(), ctx()), null);
  assert.deepEqual(probe.calls, []);
  assert.deepEqual(h.repasteSources(), []);
});

test('paste findExisting: a done hit that probes true is reused after exactly one probe', async () => {
  const probe = probeOf({ D1: true });
  const db = fakeDb(pasteScript([done('D1')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), 'D1');
  assert.deepEqual(probe.calls, ['D1']);
  assert.equal(db.log.length, 1);
  assert.deepEqual(h.repasteSources(), []);
});

test('paste findExisting: probe null (could not tell) is reused, never skipped (no double charge)', async () => {
  const probe = probeOf({ D1: null });
  const db = fakeDb(pasteScript([done('D1'), done('OLDER')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), 'D1');
  assert.deepEqual(probe.calls, ['D1']);
  assert.equal(db.log.length, 1);
  assert.deepEqual(h.repasteSources(), []);
});

test('paste findExisting: probe false skips the job and repeats the lookup with the skipped id in $7', async () => {
  const probe = probeOf({ D1: false, D0: true });
  const db = fakeDb(pasteScript([done('D1'), done('D0')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), 'D0');
  assert.deepEqual(probe.calls, ['D1', 'D0']);
  assert.equal(db.log.length, 2);
  assert.deepEqual(db.log[0].params[6], []);
  assert.deepEqual(db.log[1].params[6], ['D1']);
  assert.deepEqual(h.repasteSources(), []); // a hit was reused: nothing to repaste from
});

test('paste findExisting: every done job unplayable => null, and repasteSources is the skipped ids newest first', async () => {
  const probe = probeOf({ A: false, B: false, C: false });
  const db = fakeDb(pasteScript([done('A'), done('B'), done('C')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), null);
  assert.deepEqual(probe.calls, ['A', 'B', 'C']);
  assert.deepEqual(db.log.map((e) => e.params[6]), [[], ['A'], ['A', 'B'], ['A', 'B', 'C']]);
  assert.deepEqual(h.repasteSources(), ['A', 'B', 'C']);
});

test('repasteSources returns a copy: editing it does not change the next answer', async () => {
  const probe = probeOf({ A: false });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  h.repasteSources().push('X');
  assert.deepEqual(h.repasteSources(), ['A']);
});

test('repasteSources is emptied by a later findExisting that hits', async () => {
  const probe = probeOf({ A: false, B: true });
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(fakeDb(pasteScript([done('A')])), ctx()), null);
  assert.deepEqual(h.repasteSources(), ['A']);
  assert.equal(await h.findExisting(fakeDb(pasteScript([done('B')])), ctx()), 'B');
  assert.deepEqual(h.repasteSources(), []);
});

test('repasteSources is replaced (not appended to) by a later findExisting that skips again', async () => {
  const probe = probeOf({ A: false, B: false });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  await h.findExisting(fakeDb(pasteScript([done('B')])), ctx());
  assert.deepEqual(h.repasteSources(), ['B']);
});

test('paste findExisting: a skipped job followed by an in-flight job reuses the in-flight one', async () => {
  const probe = probeOf({ A: false });
  const db = fakeDb(pasteScript([done('A'), flying('F')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), 'F');
  assert.deepEqual(probe.calls, ['A']);
  assert.deepEqual(h.repasteSources(), []);
});

test('paste findExisting: NO skip cap, 40 unplayable done jobs then a playable one is reused (#494 item 3)', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `U${i + 1}`);
  const verdicts = { OK: true };
  for (const id of ids) verdicts[id] = false;
  const probe = probeOf(verdicts);
  const db = fakeDb(pasteScript([...ids.map(done), done('OK')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.findExisting(db, ctx()), 'OK');
  assert.deepEqual(probe.calls, [...ids, 'OK']);
  assert.equal(db.log.length, 41);
  assert.deepEqual(db.log[40].params[6], ids);
});

test('paste findExisting forwards the request selection to the lookup', async () => {
  const db = fakeDb();
  await lib.pasteHooks({ probe: probeOf({}) }).findExisting(db, ctx({ requestedStems: ['keys', 'bass', 'keys'], loopLengthBars: 2 }));
  assert.deepEqual(db.log[0].params, [USER, URL_, IN_FLIGHT, ['bass', 'keys'], 2, SIX, []]);
});

// ─── pasteHooks.beforeInsert ──────────────────────────────────────────────────────────────

test('paste beforeInsert: takes the link-dedupe lock with [userId, canonicalUrl] BEFORE the lookup', async () => {
  const db = fakeDb(pasteScript([flying('J9')]));
  const h = lib.pasteHooks({ probe: probeOf({}) });
  assert.equal(await h.beforeInsert(db, ctx()), 'J9');
  assert.deepEqual(db.log.map((e) => kind(e.sql)), ['lock', 'paste']);
  assert.deepEqual(db.log[0].params, [USER, URL_]);
  assert.deepEqual(db.log[1].params, [USER, URL_, IN_FLIGHT, [...SIX].sort(), 4, SIX, []]);
});

test('paste beforeInsert: null when nothing live (the INSERT may go ahead)', async () => {
  const db = fakeDb();
  assert.equal(await lib.pasteHooks({ probe: probeOf({}) }).beforeInsert(db, ctx()), null);
  assert.deepEqual(db.log.map((e) => kind(e.sql)), ['lock', 'paste']);
});

test('paste beforeInsert does not re-probe a job findExisting already judged (verdict cache)', async () => {
  const probe = probeOf({ A: false, B: true });
  const h = lib.pasteHooks({ probe });
  // findExisting: A unplayable, B playable => reused; the cache now holds A=false, B=true.
  assert.equal(await h.findExisting(fakeDb(pasteScript([done('A'), done('B')])), ctx()), 'B');
  assert.deepEqual(probe.calls, ['A', 'B']);
  // beforeInsert's repeat lookup returns B again (A is not skipped at the start of this scan)
  // and then A: neither is probed again.
  const db = fakeDb(pasteScript([done('A'), done('B')]));
  assert.equal(await h.beforeInsert(db, ctx()), 'B');
  assert.deepEqual(probe.calls, ['A', 'B']);
});

test('paste beforeInsert: a cached true verdict is reused without a probe', async () => {
  const probe = probeOf({ D1: true });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx());
  assert.equal(await h.beforeInsert(fakeDb(pasteScript([done('D1')])), ctx()), 'D1');
  assert.deepEqual(probe.calls, ['D1']);
});

test('paste beforeInsert: a cached null verdict (treated as playable) is reused and not re-probed', async () => {
  const probe = probeOf({ D1: null });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx());
  assert.equal(await h.beforeInsert(fakeDb(pasteScript([done('D1')])), ctx()), 'D1');
  assert.deepEqual(probe.calls, ['D1']);
});

test('paste beforeInsert: skipping starts fresh per call (its scan does not inherit findExisting skips)', async () => {
  const probe = probeOf({ A: false });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  const db = fakeDb(pasteScript([]));
  await h.beforeInsert(db, ctx());
  assert.deepEqual(db.log[1].params[6], []);
});

test('paste beforeInsert: unplayable done jobs are skipped by it too, and a new job (null) follows', async () => {
  const probe = probeOf({ A: false });
  const db = fakeDb(pasteScript([done('A')]));
  const h = lib.pasteHooks({ probe });
  assert.equal(await h.beforeInsert(db, ctx()), null);
  assert.deepEqual(db.log.map((e) => kind(e.sql)), ['lock', 'paste', 'paste']);
  assert.deepEqual(db.log[2].params[6], ['A']);
  assert.deepEqual(h.repasteSources(), []); // beforeInsert never sets the repaste sources
});

test('paste hooks: default probe asks for the client IP hash; absent => throws "no client IP hash"', async () => {
  globalThis.__probeCalls = [];
  const h = lib.pasteHooks();
  await assert.rejects(() => h.findExisting(fakeDb(pasteScript([done('D1')])), ctx()), /no client IP hash/);
  // An in-flight hit never reaches the probe, so it does not throw.
  assert.equal(await h.findExisting(fakeDb(pasteScript([flying('F')])), ctx()), 'F');
});

test('paste hooks: default probe hands the job id and the clientIpHash function to hasPlayableStems', async () => {
  globalThis.__probeCalls = [];
  const h = lib.pasteHooks({ clientIpHash: () => 'iphash' });
  assert.equal(await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx()), 'D1');
  assert.deepEqual(globalThis.__probeCalls, [['D1', 'iphash']]);
});

test('paste hooks: an explicit probe wins over the default (clientIpHash not called)', async () => {
  const probe = probeOf({ D1: true });
  let called = 0;
  const h = lib.pasteHooks({ probe, clientIpHash: () => { called++; return 'x'; } });
  await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx());
  assert.equal(called, 0);
});

test('paste hooks: verdicts are per hooks instance (a second instance probes again)', async () => {
  const probe = probeOf({ D1: true });
  await lib.pasteHooks({ probe }).findExisting(fakeDb(pasteScript([done('D1')])), ctx());
  await lib.pasteHooks({ probe }).findExisting(fakeDb(pasteScript([done('D1')])), ctx());
  assert.deepEqual(probe.calls, ['D1', 'D1']);
});

test('paste findExisting: an unplayable verdict is cached, so a repeated findExisting does not re-probe it', async () => {
  const probe = probeOf({ A: false });
  const h = lib.pasteHooks({ probe });
  await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  assert.deepEqual(probe.calls, ['A']);
  assert.deepEqual(h.repasteSources(), ['A']);
});

test('paste findExisting logs a warning (with the job id) for each skipped job', async () => {
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a);
  try {
    const h = lib.pasteHooks({ probe: probeOf({ A: false }) });
    await h.findExisting(fakeDb(pasteScript([done('A')])), ctx());
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0][1], { jobId: 'A' });
});

// Records console.warn calls made while `fn` runs (kills the "warn unconditionally" mutant).
async function warnsDuring(fn) {
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a);
  try {
    await fn();
  } finally {
    console.warn = realWarn;
  }
  return warns;
}

test('paste findExisting: no warning for a reused playable done hit (probe true)', async () => {
  const warns = await warnsDuring(async () => {
    const h = lib.pasteHooks({ probe: probeOf({ D1: true }) });
    assert.equal(await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx()), 'D1');
  });
  assert.equal(warns.length, 0);
});

test('paste findExisting: no warning when the probe could not tell (null, reused)', async () => {
  const warns = await warnsDuring(async () => {
    const h = lib.pasteHooks({ probe: probeOf({ D1: null }) });
    assert.equal(await h.findExisting(fakeDb(pasteScript([done('D1')])), ctx()), 'D1');
  });
  assert.equal(warns.length, 0);
});

test('paste findExisting: no warning for an in-flight hit', async () => {
  const warns = await warnsDuring(async () => {
    const h = lib.pasteHooks({ probe: probeOf({}) });
    assert.equal(await h.findExisting(fakeDb(pasteScript([{ id: 'Q1', status: 'queued' }])), ctx()), 'Q1');
  });
  assert.equal(warns.length, 0);
});

test('CHARACTERIZATION: a hit with an unknown status (neither done nor in flight) is reused without probing', async () => {
  const probe = probeOf({ W1: false });
  const db = fakeDb(pasteScript([{ id: 'W1', status: 'weird' }]));
  const h = lib.pasteHooks({ probe });
  const warns = await warnsDuring(async () => {
    assert.equal(await h.findExisting(db, ctx()), 'W1');
  });
  assert.deepEqual(probe.calls, []);
  assert.equal(db.log.length, 1);
  assert.deepEqual(h.repasteSources(), []);
  assert.equal(warns.length, 0);
});

// ─── remakeHooks ──────────────────────────────────────────────────────────────────────────

test('remake beforeInsert: entry row FOR UPDATE [entryId, userId], then the lock, then the lookup', async () => {
  const db = fakeDb((sql) => (isEntryLock(sql) ? { rows: [{ id: ENTRY }] } : isUrlLookup(sql) ? { rows: [{ id: 'J7' }] } : { rows: [] }));
  const h = lib.remakeHooks(ENTRY, USER);
  assert.equal(await h.beforeInsert(db, { userId: USER, canonicalUrl: URL_ }), 'J7');
  assert.deepEqual(db.log.map((e) => kind(e.sql)), ['entry', 'lock', 'url']);
  assert.match(norm(db.log[0].sql), /^SELECT id FROM library_entries WHERE id = \$1::uuid AND user_id = \$2::uuid FOR UPDATE$/);
  assert.deepEqual(db.log[0].params, [ENTRY, USER]);
  assert.deepEqual(db.log[1].params, [USER, URL_]);
  assert.deepEqual(db.log[2].params, [USER, URL_, IN_FLIGHT]);
});

test('remake beforeInsert: the lock and lookup use the ctx user, the entry row uses the hook user', async () => {
  const OTHER = '55555555-5555-5555-5555-555555555555';
  const db = fakeDb((sql) => (isEntryLock(sql) ? { rows: [{ id: ENTRY }] } : { rows: [] }));
  await lib.remakeHooks(ENTRY, USER).beforeInsert(db, { userId: OTHER, canonicalUrl: URL_ });
  assert.deepEqual(db.log[0].params, [ENTRY, USER]);
  assert.deepEqual(db.log[1].params, [OTHER, URL_]);
  assert.deepEqual(db.log[2].params, [OTHER, URL_, IN_FLIGHT]);
});

test('remake beforeInsert: null when no live job', async () => {
  const db = fakeDb((sql) => (isEntryLock(sql) ? { rows: [{ id: ENTRY }] } : { rows: [] }));
  assert.equal(await lib.remakeHooks(ENTRY, USER).beforeInsert(db, { userId: USER, canonicalUrl: URL_ }), null);
});

test('remake beforeInsert: entry row missing throws EntryGone and takes NO lock and NO lookup', async () => {
  const db = fakeDb();
  await assert.rejects(
    () => lib.remakeHooks(ENTRY, USER).beforeInsert(db, { userId: USER, canonicalUrl: URL_ }),
    (err) => err instanceof lib.EntryGone && err instanceof Error && err.message === 'library entry no longer exists',
  );
  assert.deepEqual(db.log.map((e) => kind(e.sql)), ['entry']);
});

test('remake findExisting uses findLiveJobByUrl: read-only, no lock, no entry row, any selection', async () => {
  const db = fakeDb(() => ({ rows: [{ id: 'J5' }] }));
  assert.equal(await lib.remakeHooks(ENTRY, USER).findExisting(db, { userId: USER, canonicalUrl: URL_ }), 'J5');
  assert.equal(db.log.length, 1);
  assert.equal(db.log[0].sql, lib.LIVE_JOB_BY_URL_SQL);
  assert.deepEqual(db.log[0].params, [USER, URL_, IN_FLIGHT]);
  assert.equal(await lib.remakeHooks(ENTRY, USER).findExisting(fakeDb(), { userId: USER, canonicalUrl: URL_ }), null);
});

// ─── getOwnedEntry / removeOwnedEntry ─────────────────────────────────────────────────────

test('getOwnedEntry: params [entryId, userId], filters on both, returns the row', async () => {
  const row = { id: ENTRY, youtube_url: URL_, input_kind: 'link', title: 'T' };
  const db = fakeDb(() => ({ rows: [row] }));
  assert.deepEqual(await lib.getOwnedEntry(db, USER, ENTRY), row);
  assert.deepEqual(db.log[0].params, [ENTRY, USER]);
  const sql = norm(db.log[0].sql);
  assert.match(sql, /FROM library_entries WHERE id = \$1::uuid AND user_id = \$2::uuid$/);
  assert.match(sql, /^SELECT id::text AS id, youtube_url, input_kind, title /);
});

test('getOwnedEntry: no rows gives null; 42P01 gives null; other errors propagate', async () => {
  assert.equal(await lib.getOwnedEntry(fakeDb(), USER, ENTRY), null);
  const missing = fakeDb(() => { throw Object.assign(new Error('no table'), { code: '42P01' }); });
  assert.equal(await lib.getOwnedEntry(missing, USER, ENTRY), null);
  const boom = Object.assign(new Error('boom'), { code: '08006' });
  await assert.rejects(() => lib.getOwnedEntry(fakeDb(() => { throw boom; }), USER, ENTRY), (e) => e === boom);
});

test('removeOwnedEntry: params [entryId, userId], true when a row was deleted', async () => {
  const db = fakeDb(() => ({ rows: [], rowCount: 1 }));
  assert.equal(await lib.removeOwnedEntry(db, USER, ENTRY), true);
  assert.deepEqual(db.log[0].params, [ENTRY, USER]);
  assert.equal(norm(db.log[0].sql), 'DELETE FROM library_entries WHERE id = $1::uuid AND user_id = $2::uuid');
  assert.equal(await lib.removeOwnedEntry(fakeDb(() => ({ rows: [], rowCount: 3 })), USER, ENTRY), true);
});

test('removeOwnedEntry: false for rowCount 0, null or undefined; 42P01 false; other errors propagate', async () => {
  assert.equal(await lib.removeOwnedEntry(fakeDb(() => ({ rows: [], rowCount: 0 })), USER, ENTRY), false);
  assert.equal(await lib.removeOwnedEntry(fakeDb(() => ({ rows: [], rowCount: null })), USER, ENTRY), false);
  assert.equal(await lib.removeOwnedEntry(fakeDb(() => ({ rows: [] })), USER, ENTRY), false);
  const missing = fakeDb(() => { throw Object.assign(new Error('no table'), { code: '42P01' }); });
  assert.equal(await lib.removeOwnedEntry(missing, USER, ENTRY), false);
  const boom = Object.assign(new Error('boom'), { code: '23503' });
  await assert.rejects(() => lib.removeOwnedEntry(fakeDb(() => { throw boom; }), USER, ENTRY), (e) => e === boom);
});

test('remake findExisting looks up with the ctx user (not the hook user)', async () => {
  const OTHER = '55555555-5555-5555-5555-555555555555';
  const db = fakeDb();
  await lib.remakeHooks(ENTRY, USER).findExisting(db, { userId: OTHER, canonicalUrl: URL_ });
  assert.deepEqual(db.log[0].params, [OTHER, URL_, IN_FLIGHT]);
});
