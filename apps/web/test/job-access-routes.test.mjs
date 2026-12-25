// SEC-1 — the job-scoped GET routes enforce ownership.
//
// WHY THIS FILE EXISTS. GET /api/jobs/:id, /stems and /play-chords never called
// getUser(). Measured against production with no cookie: /api/jobs/:id answered 200
// with 60 presigned R2 URLs, and a 1-byte range request to one of them returned 206
// audio/wav. The page's sign-in redirect protects the HTML page and nothing behind it.
//
// THE RULE under test (src/lib/job-access.ts):
//   user_id NULL  (anonymous job) -> anyone holding the id may read it
//   user_id set                   -> only that user; everyone else gets the 404 a
//                                    missing job gets (not 403: that confirms the id)
//
// This runs the REAL route handlers and the REAL lib/job-access.ts. Only the network
// edges are faked: the db (which EXECUTES the id predicate rather than ignoring it, so
// a route that stopped filtering by id fails here), R2/signers, and getUser().
// The existing per-route suites stub job-access OPEN on purpose; this is the file that
// does not.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { INPUT_TRIM_URL, INPUT_TRIM_IMPORT_RE } from './helpers/input-trim.mjs';
import { wirePureLibs } from './helpers/pure-libs.mjs';
import { DEMO_RATE_IMPORT_RE, DEMO_RATE_URL, JOB_ACCESS_IMPORT_RE, jobAccessUrl , LIFECYCLE_IMPORT_RE, LIFECYCLE_URL } from './helpers/job-access-stub.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (file) =>
  ts.transpileModule(readFileSync(join(WEB, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const JOB = '550e8400-e29b-41d4-a716-446655440000';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SIX = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];

// The db fake. It answers the `jobs` lookup ONLY for the configured id, and a request
// for any other id gets no row — so "the route looked up the id it was given" is
// observable. A `jobs` query that does not name user_id would hand back a row without
// it, which `mayReadJob` reads as OWNED (fail closed), so dropping the column from a
// SELECT turns these tests red rather than opening the job.
const dbStub = dataUrl(`
  export const db = { query: async (text, params) => {
    const t = String(text);
    globalThis.__sec.queries.push(t);
    if (/FROM jobs/.test(t)) {
      const j = globalThis.__sec.job;
      if (!j || params[0] !== j.id) return { rows: [], rowCount: 0 };
      // Return only the columns the SELECT asked for, as Postgres does.
      const list = /SELECT([\\s\\S]*?)FROM jobs/.exec(t)[1];
      const row = {};
      for (const [k, v] of Object.entries(j)) {
        if (new RegExp('\\\\b' + k + '\\\\b').test(list) || (k === 'id' && /id::text/.test(list))) row[k] = v;
      }
      return { rows: [row], rowCount: 1 };
    }
    if (/FROM job_events/.test(t)) {
      if (globalThis.__sec.eventsThrow) throw new Error('events read failed');
      const cols = /SELECT([\\s\\S]*?)FROM job_events/.exec(t)[1];
      const rows = (globalThis.__sec.events ?? []).map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => new RegExp('\\\\b' + k + '\\\\b').test(cols))));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  } };
`);
const getUserStub = dataUrl(`export const getUser = async () => globalThis.__sec.user;`);
const nextStub = dataUrl(`
  export class NextRequest {}
  export class NextResponse {
    static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
  }
`);
const sentryStub = dataUrl(`const seen = (x) => { globalThis.__sec.reported = [...(globalThis.__sec.reported ?? []), x]; }; export const captureException = seen; export const captureMessage = (m, c) => seen(c);`);

async function loadRoute(file) {
  const access = dataUrl(
    toJs('src/lib/job-access.ts').replace(/from ['"]@\/lib\/auth\/supabase['"]/, `from '${getUserStub}'`),
  );
  const js = toJs(file)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/job-access['"]/g, `from '${access}'`)
    .replace(DEMO_RATE_IMPORT_RE, `from '${DEMO_RATE_URL}'`)
    .replace(LIFECYCLE_IMPORT_RE, `from '${LIFECYCLE_URL}'`)
    .replace(INPUT_TRIM_IMPORT_RE, `from '${INPUT_TRIM_URL}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${getUserStub}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${dataUrl("export const presignTtlSec = () => 900; export const JOB_RETAINED_UNTIL_SQL = 'expires_at';")}'`)
    .replace(
      /from ['"]@\/lib\/r2['"]/g,
      `from '${dataUrl(`
        export const mintSignedUrl = async (k) => 'https://signed/' + k;
        export const mintPlayChordsSignedUrl = async (id) => 'https://signed/jobs/' + id + '/play.chords.json';
        export const PLAY_CHORDS_SIGNED_URL_TTL_SEC = 300;
        export const r2 = { send: async () => ({ Contents: ${JSON.stringify(
          SIX.map((s) => ({ Key: `${JOB}/_stems/play/${s}.opus` })),
        )} }) };
      `)}'`,
    )
    .replace(/from ['"]@aws-sdk\/client-s3['"]/g, `from '${dataUrl('export class ListObjectsV2Command { constructor(i) { this.input = i; } }')}'`)
    .replace(/from ['"]@\/lib\/admission['"]/g, `from '${dataUrl('export const checkStemListRate = async () => ({ allowed: true, error_code: null });')}'`)
    .replace(/from ['"]@\/lib\/client-ip['"]/g, `from '${dataUrl("export const clientIpHashOf = () => 'h';")}'`)
    .replace(/from ['"]@\/lib\/stem-keys['"]/g, `from '${dataUrl(toJs('src/lib/stem-keys.ts'))}'`)
    .replace(
      /from ['"]@\/lib\/stem-urls['"]/g,
      `from '${dataUrl("export const mintStemPlayUrl = async (id, s) => 'https://signed/' + id + '/_stems/play/' + s + '.opus';")}'`,
    );
  return import(dataUrl(wirePureLibs(js)) + '#' + Math.random());
}

const ROUTES = {
  'GET /api/jobs/:id': 'src/app/api/jobs/[id]/route.ts',
  'GET /api/jobs/:id/stems': 'src/app/api/jobs/[id]/stems/route.ts',
  'GET /api/jobs/:id/play-chords': 'src/app/api/jobs/[id]/play-chords/route.ts',
};

const jobRow = (user_id) => ({
  id: JOB,
  user_id,
  status: 'done',
  expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
  bpm: 120,
  musical_key: 'C major',
});
const call = (mod, id = JOB) => mod.GET({ headers: { get: () => null } }, { params: { id } });

beforeEach(() => {
  globalThis.__sec = { job: null, user: null, queries: [] };
});

for (const [name, file] of Object.entries(ROUTES)) {
  test(`${name}: an OWNED job is a 404 for a signed-out caller, and mints nothing`, async () => {
    globalThis.__sec.job = jobRow(OWNER);
    globalThis.__sec.user = null;
    const res = await call(await loadRoute(file));
    assert.equal(res.status, 404, 'a signed-out caller read an owned job');
    assert.equal(res.body.error_code, 'NOT_FOUND');
    assert.equal(JSON.stringify(res.body).includes('signed'), false, 'a URL leaked into a denial');
  });

  test(`${name}: an OWNED job is a 404 for a DIFFERENT signed-in user`, async () => {
    globalThis.__sec.job = jobRow(OWNER);
    globalThis.__sec.user = { user_id: OTHER, email: 'o@example.com' };
    const res = await call(await loadRoute(file));
    assert.equal(res.status, 404, 'another account read this job');
    assert.equal(JSON.stringify(res.body).includes('signed'), false);
  });

  test(`${name}: the OWNER gets the job`, async () => {
    globalThis.__sec.job = jobRow(OWNER);
    globalThis.__sec.user = { user_id: OWNER, email: 'a@example.com' };
    const res = await call(await loadRoute(file));
    assert.equal(res.status, 200, `owner was refused: ${JSON.stringify(res.body)}`);
  });

  test(`${name}: an ANONYMOUS job (user_id NULL) is still readable with no account`, async () => {
    globalThis.__sec.job = jobRow(null);
    globalThis.__sec.user = null;
    const res = await call(await loadRoute(file));
    assert.equal(res.status, 200, 'the anonymous start flow would break');
  });

  // Reviewer probe (merge gate): the signed-out first-run flow. An anonymous upload is
  // played AFTER sign-in, and nothing attaches the job to the account, so the caller is
  // signed in and the job is still user_id NULL.
  test(`${name}: an ANONYMOUS job is readable by a SIGNED-IN caller (upload, then sign in, then play)`, async () => {
    globalThis.__sec.job = jobRow(null);
    globalThis.__sec.user = { user_id: OTHER, email: 'o@example.com' };
    const res = await call(await loadRoute(file));
    assert.equal(res.status, 200, 'the first-run flow (anonymous upload, sign in, play) would break');
  });

  test(`${name}: a denial is byte-identical to a missing job (no existence oracle)`, async () => {
    globalThis.__sec.job = jobRow(OWNER);
    globalThis.__sec.user = null;
    const denied = await call(await loadRoute(file));
    globalThis.__sec.job = null;
    const missing = await call(await loadRoute(file));
    assert.deepEqual(denied, missing);
  });

  test(`${name}: the route asks the database for user_id (fail-closed if it stops)`, async () => {
    globalThis.__sec.job = jobRow(null);
    await call(await loadRoute(file));
    const jobsQ = globalThis.__sec.queries.find((q) => /FROM jobs/.test(q));
    assert.ok(jobsQ && /\buser_id\b/.test(/SELECT([\s\S]*?)FROM jobs/.exec(jobsQ)[1]), 'SELECT does not read user_id');
  });
}

test('GET /api/jobs/:id never puts user_id in the response, and is not cacheable', async () => {
  globalThis.__sec.job = jobRow(OWNER);
  globalThis.__sec.user = { user_id: OWNER, email: 'a@example.com' };
  const res = await call(await loadRoute(ROUTES['GET /api/jobs/:id']));
  assert.equal(res.status, 200);
  assert.equal('user_id' in res.body, false, "the owner's id was sent to the client");
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
});

// P5.1 (Slice 1b): the player and the processing view are titled by jobs.title, so the job
// route must read the column and hand it on. The db fake returns only the columns the SELECT
// names, so dropping `title` from the SELECT turns this red.
test('GET /api/jobs/:id returns the song title (jobs.title) to its owner', async () => {
  globalThis.__sec.job = { ...jobRow(OWNER), title: 'Lucky Ticket' };
  globalThis.__sec.user = { user_id: OWNER, email: 'a@example.com' };
  const res = await call(await loadRoute(ROUTES['GET /api/jobs/:id']));
  assert.equal(res.status, 200);
  assert.equal(res.body.title, 'Lucky Ticket');
});

test('a denied caller on an owned job learns nothing about its state (404, not NOT_READY)', async () => {
  globalThis.__sec.job = { ...jobRow(OWNER), status: 'separating' };
  globalThis.__sec.user = null;
  for (const f of [ROUTES['GET /api/jobs/:id/stems'], ROUTES['GET /api/jobs/:id/play-chords']]) {
    const res = await call(await loadRoute(f));
    assert.equal(res.body.error_code, 'NOT_FOUND', `${f} leaked job state to a non-owner`);
  }
});

// Reviewer probe (merge gate): the helper's own fail-closed claim. The route tests above
// only check that the SELECT text names user_id; `ownerId == null` passed all of them.
test('mayReadJob: a row with NO user_id column (undefined) is denied to everyone; only a literal null is anonymous', async () => {
  const access = await import(
    dataUrl(toJs('src/lib/job-access.ts').replace(/from ['"]@\/lib\/auth\/supabase['"]/, `from '${getUserStub}'`)) + '#' + Math.random()
  );
  globalThis.__sec.user = null;
  assert.equal(await access.mayReadJob(undefined), false, 'a dropped column opened the job to a signed-out caller');
  assert.equal(await access.mayReadJob(null), true);
  globalThis.__sec.user = { user_id: OWNER, email: 'a@example.com' };
  assert.equal(await access.mayReadJob(undefined), false, 'a dropped column opened the job to a signed-in caller');
  assert.equal(await access.mayReadJob(OWNER), true);
  assert.equal(await access.mayReadJob(OTHER), false);
});

// ── demo songs (Slice 2a, DB-12a): the is_demo branch opens the READ path, and only it ──
// Slice 0 kept a demo an ordinary owned job (404 to everyone but its owner). Slice 2a opens
// reads to everyone, signed out included. The full route × caller × job table, write routes
// included, is test/demo-route-rules.test.mjs; this file keeps the read-route cells.
for (const [name, file] of Object.entries(ROUTES)) {
  test(`${name}: a DEMO job (is_demo) is readable signed out, by another user and by its owner`, async () => {
    for (const user of [null, { user_id: OTHER }, { user_id: OWNER }]) {
      globalThis.__sec = { job: { ...jobRow(OWNER), is_demo: true }, user, queries: [] };
      const res = await call(await loadRoute(file));
      assert.equal(res.status, 200, `is_demo did not open ${name} to ${user ? user.user_id : 'a signed-out caller'}`);
    }
  });

  test(`${name}: is_demo FALSE on the same owned row is still a 404 to others (the flag, not the row, opens it)`, async () => {
    for (const user of [null, { user_id: OTHER }]) {
      globalThis.__sec = { job: { ...jobRow(OWNER), is_demo: false }, user, queries: [] };
      assert.equal((await call(await loadRoute(file))).status, 404);
    }
  });
}

// The pure rule, cell by cell (DESIGN-PROPOSAL v1.5 P3.1). [signed out, other user, owner].
const RULE = {
  demo: { read: [1, 1, 1], download: [0, 0, 1], cut_loops: [0, 0, 1], edit_chords: [0, 0, 1], name_parts: [0, 0, 0], delete: [0, 0, 1], claim: [0, 0, 1] },
  'orphaned demo': { read: [1, 1, 1], download: [0, 0, 0], cut_loops: [0, 0, 0], edit_chords: [0, 0, 0], name_parts: [0, 0, 0], delete: [0, 0, 0], claim: [0, 0, 0] },
  ordinary: { read: [0, 0, 1], download: [0, 0, 1], cut_loops: [0, 0, 1], edit_chords: [0, 0, 1], name_parts: [0, 0, 1], delete: [0, 0, 1], claim: [0, 0, 0] },
  'anonymous ordinary': { read: [1, 1, 1], download: [1, 1, 1], cut_loops: [1, 1, 1], edit_chords: [0, 0, 0], name_parts: [0, 0, 0], delete: [0, 0, 0], claim: [0, 1, 1] },
};
const FACTS = {
  demo: { ownerId: OWNER, isDemo: true },
  'orphaned demo': { ownerId: null, isDemo: true },
  ordinary: { ownerId: OWNER, isDemo: false },
  'anonymous ordinary': { ownerId: null, isDemo: false },
};
const loadAccess = async () =>
  import(dataUrl(toJs('src/lib/job-access.ts').replace(/from ['"]@\/lib\/auth\/supabase['"]/, `from '${getUserStub}'`)) + '#' + Math.random());

test('decideJobAccess: every cell of the P3.1 rule table (7 actions × 3 callers × 4 job kinds)', async () => {
  const access = await loadAccess();
  assert.deepEqual([...access.JOB_ACTIONS].sort(), Object.keys(RULE.demo).sort(), 'an action is missing from the table');
  let cells = 0;
  for (const [kind, actions] of Object.entries(RULE)) {
    for (const [action, row] of Object.entries(actions)) {
      [null, OTHER, OWNER].forEach((caller, i) => {
        cells += 1;
        assert.equal(access.decideJobAccess(action, FACTS[kind], caller), row[i] === 1, `${kind} · ${action} · ${caller ?? 'signed out'}`);
      });
    }
  }
  assert.equal(cells, 84);
});

test('decideJobAccess fails closed: is_demo must be a literal true; user_id undefined is owned', async () => {
  const access = await loadAccess();
  for (const isDemo of [undefined, null, 'true', 1]) {
    // A demo row whose SELECT dropped is_demo is just an owned job: nobody but the owner reads it.
    assert.equal(access.decideJobAccess('read', { ownerId: OWNER, isDemo }, null), false, `isDemo=${String(isDemo)} opened a read`);
  }
  for (const action of access.JOB_ACTIONS) {
    assert.equal(access.decideJobAccess(action, { ownerId: undefined, isDemo: false }, OTHER), false, `${action}: undefined owner opened`);
    assert.equal(access.decideJobAccess(action, { ownerId: undefined, isDemo: false }, null), false, `${action}: undefined owner opened`);
  }
});

test('mayReadJob(owner, isDemo): a demo needs no session lookup; the one-argument form is the pre-2a rule', async () => {
  const access = await loadAccess();
  globalThis.__sec.user = null;
  assert.equal(await access.mayReadJob(OWNER, true), true);
  assert.equal(await access.mayReadJob(null, true), true);
  assert.equal(await access.mayReadJob(OWNER), false);
  assert.equal(await access.mayReadJob(OWNER, false), false);
  globalThis.__sec.user = { user_id: OWNER };
  assert.equal(await access.mayReadJob(OWNER), true);
});

// s29b lifecycle emails: GET /api/jobs/:id hands an OWNER read (and only that) to
// scheduleJobReadEmails, with the owner's id. Never a denied read, an anonymous job or a demo.
test('GET /api/jobs/:id: lifecycle emails are scheduled only for the owner of an ordinary job', async () => {
  const file = ROUTES['GET /api/jobs/:id'];
  const cases = [
    ['owner, ordinary', jobRow(OWNER), { user_id: OWNER }, 1],
    ['other user', jobRow(OWNER), { user_id: OTHER }, 0],
    ['signed out', jobRow(OWNER), null, 0],
    ['anonymous job, signed in', jobRow(null), { user_id: OTHER }, 0],
    ['demo, its owner', { ...jobRow(OWNER), is_demo: true }, { user_id: OWNER }, 0],
    ['demo, another user', { ...jobRow(OWNER), is_demo: true }, { user_id: OTHER }, 0],
  ];
  for (const [label, job, user, expected] of cases) {
    globalThis.__sec = { job, user, queries: [] };
    globalThis.__lifecycleCalls = [];
    await call(await loadRoute(file));
    assert.equal(globalThis.__lifecycleCalls.length, expected, `${label}: wrong number of schedule calls`);
    if (expected) {
      assert.equal(globalThis.__lifecycleCalls[0].ownerId, OWNER);
      assert.deepEqual(globalThis.__lifecycleCalls[0].job, { id: JOB, status: 'done', is_demo: undefined });
    }
  }
});

// ── "Play sooner" (lib/song-playable.ts): the owner's song may answer before it is done ──
// The signal is one job_events row, `extracting` with detail {"playable": true}, of the CURRENT run.
// Ids are strings, as the driver hands a bigserial.
const ev = (id, stage, phase, detail = null) => ({ id: String(id), job_id: JOB, stage, phase, pct: null, duration_ms: null, detail, created_at: '2026-12-25T00:00:00Z' });
const RUN = [ev(8, 'downloading', 'started'), ev(9, 'separating', 'started'), ev(10, 'extracting', 'started')];
const PLAYABLE = ev(11, 'extracting', 'started', { playable: true });
const making = (over = {}) => ({ ...jobRow(OWNER), status: 'extracting', is_demo: false, bpm: null, musical_key: null, ...over });
const asOwner = { user_id: OWNER, email: 'a@example.com' };
const early = (res) => (res.status === 200 ? res.body.playable === true || 'signed_url' in res.body || 'stems' in res.body : false);

for (const [name, file] of Object.entries(ROUTES)) {
  const ask = async (job, events, user = asOwner) => {
    globalThis.__sec = { job, events, user, queries: [] };
    return call(await loadRoute(file));
  };

  test(`play sooner, ${name}: the owner gets a playable song while it is being made`, async () => {
    for (const status of ['extracting', 'uploading']) {
      const res = await ask(making({ status }), [...RUN, PLAYABLE]);
      assert.equal(early(res), true, `${status}: ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.headers['Cache-Control'], 'private, no-store');
    }
  });

  test(`play sooner, ${name}: without the row nothing opens early`, async () => {
    for (const events of [[], RUN, [...RUN, ev(11, 'extracting', 'started', { playable: 'true' })], [...RUN, ev(11, 'uploading', 'started', { playable: true })]]) {
      assert.equal(early(await ask(making(), events)), false, JSON.stringify(events.at(-1)));
    }
  });

  test(`play sooner, ${name}: the row of an earlier run does not count (a requeued song starts again)`, async () => {
    const again = [...RUN, PLAYABLE, ev(100, 'downloading', 'started'), ev(101, 'extracting', 'started')];
    assert.equal(early(await ask(making(), again)), false);
    // Whatever order the rows come in, and with ids of a different length ("11" sorts after "100").
    assert.equal(early(await ask(making(), again.toReversed())), false);
    assert.equal(early(await ask(making(), [...again, ev(102, 'extracting', 'started', { playable: true })])), true);
  });

  test(`play sooner, ${name}: queued, failed and the first stages are never playable`, async () => {
    for (const status of ['queued', 'downloading', 'separating', 'failed']) {
      assert.equal(early(await ask(making({ status }), [...RUN, PLAYABLE])), false, status);
    }
  });

  test(`play sooner, ${name}: only an account's own song; an anonymous job and a demo wait until done`, async () => {
    assert.equal(early(await ask(making({ user_id: null }), [...RUN, PLAYABLE])), false, 'anonymous');
    assert.equal(early(await ask(making({ is_demo: true }), [...RUN, PLAYABLE])), false, 'demo');
  });

  test(`play sooner, ${name}: another account and a signed-out caller get the 404 of a missing job`, async () => {
    const missing = await ask(null, []);
    for (const user of [null, { user_id: OTHER, email: 'o@example.com' }]) {
      const res = await ask(making(), [...RUN, PLAYABLE], user);
      assert.deepEqual(res, missing);
      assert.equal(globalThis.__sec.queries.some((q) => /FROM job_events/.test(q)), false, 'events were read for a caller who may not see the song');
    }
  });
}

test('play sooner: GET /api/jobs/:id says nothing new about any other song, and never shows the event detail', async () => {
  const file = ROUTES['GET /api/jobs/:id'];
  const body = async (job, events) => {
    globalThis.__sec = { job, events, user: asOwner, queries: [] };
    return (await call(await loadRoute(file))).body;
  };
  assert.equal('playable' in (await body(making(), RUN)), false);
  assert.equal('playable' in (await body(making({ status: 'done' }), [...RUN, PLAYABLE])), false);
  const playable = await body(making(), [...RUN, PLAYABLE]);
  assert.equal(playable.events.some((e) => 'detail' in e), false);
});

for (const name of ['GET /api/jobs/:id/stems', 'GET /api/jobs/:id/play-chords']) {
  test(`play sooner, ${name}: when the early signal cannot be read the song is not ready yet, and it is reported once`, async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    globalThis.__sec = { job: making(), events: RUN, user: asOwner, queries: [] };
    const mod = await loadRoute(ROUTES[name]);
    const notReady = await call(mod);
    assert.equal(notReady.body.error_code, 'NOT_READY', 'setup');
    assert.equal(globalThis.__sec.reported, undefined);

    globalThis.__sec.eventsThrow = true;
    assert.deepEqual(await call(mod), notReady);
    assert.equal(globalThis.__sec.reported?.length, 1);
    assert.equal(log.mock.callCount(), 1);
    // A song that is done does not ask for the signal, so it does not need it.
    globalThis.__sec.job = making({ status: 'done' });
    assert.equal((await call(mod)).status, 200);
    assert.equal(globalThis.__sec.reported.length, 1);
  });
}
