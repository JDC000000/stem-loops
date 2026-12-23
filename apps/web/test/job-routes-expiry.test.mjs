// Run: pnpm --filter web test
//
// The 24-hour promise on the READ side: an expired job must 404 on every job route
// even if the worker's sweep has not reached it yet; and, on two routes, the TTL of a signed
// URL is checked against what is left of the job (see "WHAT IS NOT BOUNDED" below).
//
// WHY THIS FILE EXISTS. The existing job-route tests stub `@/lib/db` by dispatching on a
// SUBSTRING of the query text (`t.includes('FROM jobs')`), which returns its row whatever
// the WHERE clause says, and stub the signer without reading the TTL. So deleting
// `AND expires_at > now()` from GET /api/jobs/:id left the whole suite at
// 1293 / 1273 / 0 / 20 while an expired, unswept job kept serving freshly minted URLs,
// and replacing the TTL with a fixed 7 days did the same.
//
// What is different here:
//   * The fake database EXECUTES the WHERE clause. It holds job rows with real
//     `expires_at` timestamps, evaluates `id = $1` and `expires_at > now()` against them,
//     and RECORDS-AND-THROWS on any predicate it does not model, so a rewritten predicate
//     is a red test, not a silent pass. Nothing asserts on SQL text.
//   * The signer is the REAL one (lib/r2.ts, lib/stem-urls.ts with the real AWS SDK
//     presigner, offline SigV4). TTLs are read back out of the minted URL's
//     `X-Amz-Expires`, which is what a caller actually receives.
// WHAT IS NOT THE PRODUCTION PATH. Round 3 said "Only the network edges are faked" and then
// listed them; `@/lib/client-ip` was also stubbed and was not listed. Enumerated from the
// code in `loadRoutes`:
//   * the database (`@/lib/db`) is the fake above;
//   * the R2 LIST call: `r2.send` is overwritten so the stems route's ListObjectsV2 reads
//     `store.objects` (presigning, which the TTL assertions read, never touches the network);
//   * `@sentry/nextjs` (no-ops) and `next/server` (a minimal NextResponse.json);
//   * `@/lib/admission` (`checkStemListRate` always allows; a DB-backed counter, imported by
//     the stems route), `@/lib/client-ip` (`clientIpHashOf` returns the literal 'iphash';
//     imported by the stems route), and `@/lib/auth/supabase` (`getUser` returns null; imported
//     by the loops route, every fixture job being anonymous);
//   * the process environment: `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID` and
//     `R2_SECRET_ACCESS_KEY` are set to dummy values at module load and `MINIO_ENDPOINT` is
//     deleted, so the real signer produces an offline SigV4 URL for a fake account;
//   * the module graph is rewired by regex on the transpiled TypeScript (`wire`): bare
//     specifiers for the AWS SDK are resolved here, and `@/lib/*` imports point at data: URLs.
//     `retention.ts`, `r2.ts`, `stem-keys.ts` and `stem-urls.ts` are the real files.
// The claims that matter are held by mutants (apps/worker/tests/mutation/manifest.py lists the
// web ones), not by this list.
//
// WHAT IS NOT BOUNDED. "No signed URL may outlive the job it points into" is NOT a property
// this file establishes, and it is not true of the code:
//   * /api/jobs/:id and /stems are tested against a LIVE job (2 h) and a job with 90 s left.
//     /api/jobs/:id's TTL has a 60 s floor (`presignTtlSec` in lib/retention.ts), so a job
//     with less than 60 s left gets a URL that outlives it; no test here has such a job
//     (for /stems either, so its behaviour under 60 s is untested).
//   * /play-chords mints a fixed 300 s URL (`PLAY_CHORDS_SIGNED_URL_TTL_SEC`) whatever the
//     job has left. It is checked only against a job with 2 h left, where 300 s is shorter.
//     A job with 90 s left would get a URL good for 300 s.
// Both are product behaviour; this PR is tests only, so they are recorded here, not fixed.
//
// FOUR job routes carry the expiry predicate (since 2026-11-15 `${JOB_RETAINED_UNTIL_SQL} > now()`, was `expires_at > now()`) and all four are covered here:
// /api/jobs/:id, /stems, /play-chords and /loops (GET and POST share one `authorize`).
// Round 1 covered three; deleting the predicate from /loops left the suite green.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { WEB, dataUrl } from './helpers/billing-harness.mjs';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginReq } from './helpers/same-origin.mjs';
import { INPUT_TRIM_URL, INPUT_TRIM_IMPORT_RE } from './helpers/input-trim.mjs';
import { wirePureLibs } from './helpers/pure-libs.mjs';
import { DEMO_RATE_IMPORT_RE, DEMO_RATE_URL, JOB_ACCESS_IMPORT_RE, jobAccessUrl , LIFECYCLE_IMPORT_RE, LIFECYCLE_URL } from './helpers/job-access-stub.mjs';

const toJs = (file) =>
  ts.transpileModule(readFileSync(join(WEB, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const resolveBare = (spec) => new URL(import.meta.resolve(spec)).href;

process.env.R2_ACCOUNT_ID = 'acct123';
process.env.R2_BUCKET_NAME = 'stem-loops-test';
process.env.R2_ACCESS_KEY_ID = 'AKIATESTTESTTESTTEST';
process.env.R2_SECRET_ACCESS_KEY = 'secret-secret-secret-secret';
delete process.env.MINIO_ENDPOINT;

// ───────────── the fake database: it evaluates the WHERE clause ─────────────

/**
 * Evaluate `WHERE <a> AND <b> ...` against `rows`. Every conjunct must be one this
 * function models; an unmodelled one is recorded on `unmodelled` AND thrown.
 *
 * Why record as well as throw: the routes wrap their queries in try/catch and turn a
 * throw into a 500, so a throw alone shows up as "expected 404, got 500" -- a failure,
 * but one that does not say WHY. afterEach asserts `unmodelled` is empty with the SQL.
 */
// Paid-plan retention (2026-11-15): every job route's expiry predicate is now
// `${JOB_RETAINED_UNTIL_SQL} > now()` (lib/retention.ts), a correlated subquery over
// subscriptions that no fake can honestly evaluate. The fake therefore recognises EXACTLY
// that constant -- read from the real module, not retyped -- and swaps it for a token
// before splitting on AND. Every fixture job here is ANONYMOUS (user_id NULL), for which the
// real expression is exactly `expires_at` (no owner, no subscription), so the token is
// evaluated as `expires_at`. The paid branches are run against a real Postgres by
// apps/worker/tests/test_paid_retention.py, which executes this same constant.
// Anything else that is not modelled still records-and-throws, so dropping or rewriting the
// predicate is a red test, as before.
//
// Demo songs (V3 Slice 0, migration 040): for an is_demo row the real expression is the
// finite DEMO_RETAINED_UNTIL (2099-12-31), whatever expires_at says. The fake models that
// too, in the predicate AND in the `<rule> AS expires_at` projection the routes read their
// TTLs from, so a demo fixture exercises the same path a real one would.
const RETAINED = '__RETAINED_UNTIL__';
let RETAINED_SQL = null; // set in loadRoutes from the real module
let DEMO_UNTIL = null; // DEMO_RETAINED_UNTIL, set in loadRoutes from the real module
const retainedUntil = (r) => (r.is_demo === true ? DEMO_UNTIL : r.expires_at);
const tokenise = (sql) => (RETAINED_SQL ? sql.split(RETAINED_SQL).join(RETAINED) : sql);

function evaluate(table, where, params, rows, now, unmodelled) {
  const conjuncts = where
    .replace(/\s+/g, ' ')
    .trim()
    .split(/\s+AND\s+/i);
  let out = rows;
  for (const c of conjuncts) {
    let m;
    if ((m = /^(id|job_id) = \$(\d+)$/i.exec(c))) {
      const col = m[1].toLowerCase();
      const want = String(params[Number(m[2]) - 1]).toLowerCase();
      out = out.filter((r) => String(r[col]).toLowerCase() === want);
    } else if (table === 'jobs' && c === `${RETAINED} > now()`) {
      out = out.filter((r) => {
        if (r.user_id !== null) throw new Error('fake db models JOB_RETAINED_UNTIL_SQL for anonymous jobs only');
        return new Date(retainedUntil(r)).getTime() > now;
      });
    } else if (table === 'loops' && /^cut_at IS NULL$/i.test(c)) {
      out = out.filter((r) => r.cut_at == null);
    } else {
      const msg = `fake db cannot evaluate ${table} predicate: ${c}`;
      unmodelled.push(msg);
      throw new Error(msg);
    }
  }
  return out;
}

function makeDb(store) {
  return {
    query: async (text, params = []) => {
      const sql = tokenise(String(text).replace(/\s+/g, ' ').trim());
      const m = /\bFROM (jobs|job_events|loops|loop_requests) WHERE (.*?)(?: ORDER BY .*)?$/i.exec(sql);
      if (!m) {
        const msg = `fake db cannot parse: ${sql}`;
        store.unmodelled.push(msg);
        throw new Error(msg);
      }
      const table = m[1].toLowerCase();
      const rows = evaluate(table, m[2], params, store[table], Date.now(), store.unmodelled);
      // The two aggregate shapes the loops route issues; anything else returns whole rows.
      if (/^SELECT COUNT\(\*\)::int AS count FROM loops /i.test(sql)) {
        return { rows: [{ count: rows.length }], rowCount: 1 };
      }
      if (/^SELECT COUNT\(\*\)::int AS total, COUNT\(cut_at\)::int AS cut FROM loops /i.test(sql)) {
        return { rows: [{ total: rows.length, cut: rows.filter((r) => r.cut_at != null).length }], rowCount: 1 };
      }
      const projected = table === 'jobs' && sql.includes(`${RETAINED} AS expires_at`);
      return {
        rows: rows.map((r) => (projected ? { ...r, expires_at: retainedUntil(r) } : { ...r })),
        rowCount: rows.length,
      };
    },
  };
}

// ───────────── load the REAL routes over the REAL signer ─────────────

let routes;
async function loadRoutes() {
  const retention = dataUrl(toJs('src/lib/retention.ts'));
  RETAINED_SQL = (await import(retention)).JOB_RETAINED_UNTIL_SQL.replace(/\s+/g, ' ').trim();
  DEMO_UNTIL = (await import(retention)).DEMO_RETAINED_UNTIL;
  assert.equal(DEMO_UNTIL, '2099-12-31T00:00:00Z');
  assert.ok(RETAINED_SQL.length > 0, 'lib/retention.ts must export JOB_RETAINED_UNTIL_SQL');
  const r2 = dataUrl(
    toJs('src/lib/r2.ts')
      .replace(/from ['"]@aws-sdk\/client-s3['"]/, `from '${resolveBare('@aws-sdk/client-s3')}'`)
      .replace(
        /from ['"]@aws-sdk\/s3-request-presigner['"]/,
        `from '${resolveBare('@aws-sdk/s3-request-presigner')}'`,
      )
      .replace(/from ['"]@\/lib\/retention['"]/, `from '${retention}'`),
  );
  const stemKeys = dataUrl(toJs('src/lib/stem-keys.ts'));
  const stemUrls = dataUrl(
    toJs('src/lib/stem-urls.ts')
      .replace(/from ['"]@aws-sdk\/client-s3['"]/, `from '${resolveBare('@aws-sdk/client-s3')}'`)
      .replace(
        /from ['"]@aws-sdk\/s3-request-presigner['"]/,
        `from '${resolveBare('@aws-sdk/s3-request-presigner')}'`,
      )
      .replace(/from ['"]@\/lib\/r2['"]/, `from '${r2}'`)
      .replace(/from ['"]@\/lib\/stem-keys['"]/, `from '${stemKeys}'`),
  );
  const db = dataUrl(`export const db = { query: (...a) => globalThis.__expiryDb.query(...a) };`);
  const sentry = dataUrl(
    `export const captureException = () => {}; export const captureMessage = () => {};`,
  );
  const next = dataUrl(`
    export class NextRequest {}
    export class NextResponse {
      static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
    }
  `);
  const admission = dataUrl(
    `export const checkStemListRate = async () => ({ allowed: true, error_code: null });`,
  );
  const clientIp = dataUrl(`export const clientIpHashOf = () => 'iphash';`);
  const supabaseAuth = dataUrl(`export const getUser = async () => null;`);
  // SEC-1 (#220): the REAL ownership helper over the same getUser stub (every fixture job is anonymous).
  const jobAccess = dataUrl(
    toJs('src/lib/job-access.ts').replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabaseAuth}'`),
  );
  const wire = (js) =>
    js
      .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
      .replace(/from ['"]next\/server['"]/g, `from '${next}'`)
      .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentry}'`)
      .replace(/from ['"]@\/lib\/db['"]/g, `from '${db}'`)
      .replace(/from ['"]@\/lib\/r2['"]/g, `from '${r2}'`)
      .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retention}'`)
      .replace(/from ['"]@\/lib\/stem-keys['"]/g, `from '${stemKeys}'`)
      .replace(/from ['"]@\/lib\/stem-urls['"]/g, `from '${stemUrls}'`)
      .replace(/from ['"]@\/lib\/admission['"]/g, `from '${admission}'`)
      .replace(/from ['"]@\/lib\/client-ip['"]/g, `from '${clientIp}'`)
      .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabaseAuth}'`)
      .replace(/from ['"]@\/lib\/job-access['"]/g, `from '${jobAccess}'`)
      .replace(DEMO_RATE_IMPORT_RE, `from '${DEMO_RATE_URL}'`)
      .replace(LIFECYCLE_IMPORT_RE, `from '${LIFECYCLE_URL}'`)
      .replace(INPUT_TRIM_IMPORT_RE, `from '${INPUT_TRIM_URL}'`)
      .replace(/from ['"]@aws-sdk\/client-s3['"]/g, `from '${resolveBare('@aws-sdk/client-s3')}'`);
  const load = (file) => import(dataUrl(wirePureLibs(wire(toJs(file)))) + '#' + Math.random());
  const r2Mod = await import(r2);
  // The stems route LISTS the bucket; that is the one R2 call it makes. Presigning,
  // which is what the TTL assertions read, never touches the network.
  r2Mod.r2.send = async (cmd) => {
    globalThis.__expiryStore.listed.push(cmd.input.Prefix);
    const prefix = cmd.input.Prefix;
    return { Contents: globalThis.__expiryStore.objects.filter((k) => k.startsWith(prefix)).map((Key) => ({ Key })) };
  };
  return {
    job: await load('src/app/api/jobs/[id]/route.ts'),
    stems: await load('src/app/api/jobs/[id]/stems/route.ts'),
    chords: await load('src/app/api/jobs/[id]/play-chords/route.ts'),
    loops: await load('src/app/api/jobs/[id]/loops/route.ts'),
  };
}

const SIX = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const H = 3600 * 1000;
let store;

/** A job row; `expiresInMs` is relative to now (negative = already expired, unswept). */
function addJob(id, expiresInMs, status = 'done', extra = {}) {
  const now = Date.now();
  store.jobs.push({
    id,
    status,
    is_demo: false,
    user_id: null,
    input_kind: 'youtube',
    youtube_url: 'https://y/x',
    upload_r2_key: null,
    original_filename: null,
    requested_stems: ['drums'],
    loop_length_bars: 4,
    error_code: null,
    error_message_user: null,
    bpm: 120,
    musical_key: 'C major',
    created_at: new Date(now + expiresInMs - 24 * H).toISOString(),
    updated_at: new Date(now).toISOString(),
    expires_at: new Date(now + expiresInMs).toISOString(),
    ...extra,
  });
  store.loops.push({
    id: `loop-${id}`,
    job_id: id,
    stem: 'drums',
    section_label: 'verse',
    start_sec: 0,
    end_sec: 8,
    r2_key: `${id}/drums/4bar_verse_0000.wav`,
    filename: 'drums_verse.wav',
    cut_at: new Date(now).toISOString(),
    created_at: new Date(now).toISOString(),
  });
  for (const s of SIX) store.objects.push(`${id}/_stems/play/${s}.opus`);
}

const LIVE = '550e8400-e29b-41d4-a716-446655440001';
const EXPIRED = '550e8400-e29b-41d4-a716-446655440002';
const EDGE = '550e8400-e29b-41d4-a716-446655440003';
const DEMO = '550e8400-e29b-41d4-a716-446655440004';
const call = (route, id) => route.GET({}, { params: { id } });
const ttlOf = (url) => Number(new URL(url).searchParams.get('X-Amz-Expires'));

beforeEach(async () => {
  store = { jobs: [], job_events: [], loops: [], loop_requests: [], objects: [], listed: [], unmodelled: [] };
  globalThis.__expiryStore = store;
  globalThis.__expiryDb = makeDb(store);
  routes ??= await loadRoutes();
  addJob(LIVE, 2 * H);
  addJob(EXPIRED, -1 * H); // expired an hour ago, worker sweep has not reached it
  addJob(EDGE, 90 * 1000); // 90 s of life left
  // A demo song: its own 24 h expires_at ran out 30 days ago; is_demo keeps it (migration 040).
  addJob(DEMO, -30 * 24 * H, 'done', { is_demo: true });
});

afterEach(() => {
  assert.deepEqual(
    store.unmodelled,
    [],
    'the route issued SQL the fake database does not model, so what it returned was not ' +
      'evaluated against the real predicate; extend evaluate() deliberately',
  );
});

// ─────────────────────────── GET /api/jobs/:id ───────────────────────────

test('GET /api/jobs/:id: an EXPIRED job is a 404 and mints no URL, even though its row still exists', async () => {
  assert.ok(store.jobs.some((j) => j.id === EXPIRED), 'fixture: the expired row is present');
  const res = await call(routes.job, EXPIRED);
  assert.equal(res.status, 404, `expired job answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.error_code, 'NOT_FOUND');
  assert.equal(JSON.stringify(res.body).includes('X-Amz-Signature'), false, 'a signed URL was served');
});

test('GET /api/jobs/:id: a live job is 200 and its signed URL does not outlive the job', async () => {
  const res = await call(routes.job, LIVE);
  assert.equal(res.status, 200);
  assert.equal(res.body.loops.length, 1);
  const ttl = ttlOf(res.body.loops[0].signed_url);
  const remaining = Math.floor((new Date(store.jobs[0].expires_at).getTime() - Date.now()) / 1000);
  assert.ok(ttl > 0, `X-Amz-Expires=${ttl}`);
  assert.ok(
    ttl <= remaining + 5,
    `the URL is valid for ${ttl}s but the job has ${remaining}s left: it outlives the objects it points at`,
  );
  assert.ok(ttl >= remaining - 5, `URL TTL ${ttl}s is far shorter than the job's ${remaining}s`);
});

test('GET /api/jobs/:id: a job about to expire gets a short URL, never the full 24h window', async () => {
  const res = await call(routes.job, EDGE);
  assert.equal(res.status, 200);
  const ttl = ttlOf(res.body.loops[0].signed_url);
  // presignTtlSec floors at 60 s by design; the property is "bounded by what is left".
  assert.ok(ttl <= 120, `90 s of life left but the URL is valid for ${ttl}s`);
});

// ───────────────────────── GET /api/jobs/:id/stems ─────────────────────────

test('GET /api/jobs/:id/stems: an EXPIRED done job is a 404 and lists nothing from R2', async () => {
  const res = await call(routes.stems, EXPIRED);
  assert.equal(res.status, 404, `expired job answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.error_code, 'NOT_FOUND');
  assert.deepEqual(store.listed, [], 'R2 was listed for an expired job');
});

test('GET /api/jobs/:id/stems: a live job gets six URLs, each bounded by the job lifetime and 900 s', async () => {
  const res = await call(routes.stems, LIVE);
  assert.equal(res.status, 200);
  assert.equal(res.body.stems.length, 6);
  for (const s of res.body.stems) {
    const ttl = ttlOf(s.signed_url);
    assert.ok(ttl > 0 && ttl <= 900, `${s.stem}: X-Amz-Expires=${ttl}`);
  }
});

test('GET /api/jobs/:id/stems: a URL never outlives a job that has 90 s left', async () => {
  const res = await call(routes.stems, EDGE);
  assert.equal(res.status, 200);
  for (const s of res.body.stems) {
    const ttl = ttlOf(s.signed_url);
    assert.ok(ttl <= 90, `${s.stem}: valid ${ttl}s but the job has 90 s left`);
  }
});

// ─────────────────────── GET /api/jobs/:id/play-chords ───────────────────────

test('GET /api/jobs/:id/play-chords: an EXPIRED done job is a 404 and mints no URL', async () => {
  const res = await call(routes.chords, EXPIRED);
  assert.equal(res.status, 404, `expired job answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.error_code, 'NOT_FOUND');
  assert.equal(res.body.signed_url, undefined);
});

test('GET /api/jobs/:id/play-chords: a live job gets a URL whose real TTL matches the advertised one', async () => {
  const res = await call(routes.chords, LIVE);
  assert.equal(res.status, 200);
  assert.equal(ttlOf(res.body.signed_url), res.body.expires_in_sec);
  assert.equal(res.body.expires_in_sec, 300);
});

// ─────────────────────── /api/jobs/:id/loops (GET and POST) ───────────────────────

test('GET /api/jobs/:id/loops: an EXPIRED job is a 404 and reports nothing about its loops', async () => {
  assert.ok(store.loops.some((l) => l.job_id === EXPIRED), 'fixture: the expired job still has loop rows');
  const res = await call(routes.loops, EXPIRED);
  assert.equal(res.status, 404, `expired job answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.error_code, 'NOT_FOUND');
  assert.equal(res.body.loops_total, undefined, 'loop counts of an expired job were served');
});

test('GET /api/jobs/:id/loops: a live job is 200 with its counts (the predicate lets live rows through)', async () => {
  const res = await call(routes.loops, LIVE);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 200));
  assert.equal(res.body.loops_total, 1);
  assert.equal(res.body.loops_cut, 1);
  assert.equal(res.body.loops_pending, 0);
});

test('POST /api/jobs/:id/loops: an EXPIRED job is a 404 and queues no cut', async () => {
  const res = await routes.loops.POST(sameOriginReq(), { params: { id: EXPIRED } });
  assert.equal(res.status, 404, `expired job answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(res.body.error_code, 'NOT_FOUND');
  assert.deepEqual(store.loop_requests, [], 'a cut was queued against an expired job');
});

test('POST /api/jobs/:id/loops: a live job with every loop already cut is an idempotent 200', async () => {
  const res = await routes.loops.POST(sameOriginReq(), { params: { id: LIVE } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 200));
  assert.equal(res.body.loops_pending, 0);
});

// ───────────────── the fake database itself must be able to say no ─────────────────

test('the fake database filters on the retention predicate (it is not a substring dispatcher)', async () => {
  const q = (sql) => globalThis.__expiryDb.query(sql, [EXPIRED]);
  assert.equal((await q(`SELECT id FROM jobs WHERE id = $1 AND ${RETAINED_SQL} > now()`)).rowCount, 0);
  assert.equal((await q('SELECT id FROM jobs WHERE id = $1')).rowCount, 1);
  // The bare 24 h predicate is no longer what any route issues: it is unmodelled, so a route
  // that regressed to it (and so deleted every subscriber's library from view) goes red.
  await assert.rejects(() => q('SELECT id FROM jobs WHERE id = $1 AND expires_at > now()'), /cannot evaluate/);
  await assert.rejects(() => q(`SELECT id FROM jobs WHERE id = $1 AND ${RETAINED_SQL} > now() - 1`), /cannot evaluate/);
  store.unmodelled.length = 0; // that rejection was the point of the assertion above
});

// ───────────── Cache-Control on every response that carries a signed URL ─────────────
// #185 made play-chords `private, no-store` after production showed Next's default
// `public, max-age=0, must-revalidate` (a shared cache may STORE that and replay it).
// GET /api/jobs/:id signs every cut loop WAV for up to the job's remaining life (≈24 h,
// far longer than the 900 s stem URLs) and was left on the default. W1 overnight QA,
// 2026-11-12: live response on the local stack had 24 signed loop URLs, X-Amz-Expires
// 86276, and no Cache-Control header at all.
test('every GET that returns a signed URL sends Cache-Control: private, no-store', async () => {
  for (const [name, route] of [['job', routes.job], ['stems', routes.stems], ['play-chords', routes.chords]]) {
    const res = await call(route, LIVE);
    assert.equal(res.status, 200, `${name}: ${res.status}`);
    assert.ok(JSON.stringify(res.body).includes('X-Amz-Signature'), `${name}: fixture should carry a signed URL`);
    const cc = res.headers?.['Cache-Control'] ?? res.headers?.['cache-control'];
    assert.equal(cc, 'private, no-store', `${name}: Cache-Control was ${JSON.stringify(cc)}`);
  }
});

// ───────────── demo songs (V3 Slice 0, migration 040) ─────────────
// The fake models every fixture as anonymous, so ownership is NOT what these test (a real demo
// is owned by the demo system account; the read branch is Slice 2). They test the retention
// value: a demo row whose expires_at is long past is still retained, its expiry reads as
// 2099-12-31, and every TTL derived from it is the NORMAL cap (not NaN, not 1 s).

test('demo: GET /api/jobs/:id serves a demo song past its expires_at; expiry reads 2099-12-31; no loop URL to a non-owner', async () => {
  const res = await call(routes.job, DEMO);
  assert.equal(res.status, 200, `demo answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.equal(new Date(res.body.expires_at).toISOString(), '2099-12-31T00:00:00.000Z');
  assert.equal(res.body.is_demo, true, 'the player needs is_demo for the demo title and Song info line');
  // Slice 2a review F1: this fixture demo has no owner (user_id NULL) and the caller is signed
  // out, so its cut loop is NOT signed (it would be a 24 h WAV download). The owner's signed
  // loop URL is covered in demo-route-rules.test.mjs.
  assert.ok(res.body.loops.length > 0);
  for (const l of res.body.loops) assert.equal(l.signed_url, null);
});

test('demo: GET /api/jobs/:id returns is_demo false for a regular job', async () => {
  const res = await call(routes.job, LIVE);
  assert.equal(res.body.is_demo, false);
});

test('demo: GET /api/jobs/:id/stems gives a demo song six 900 s URLs (never the 1 s fail-closed TTL)', async () => {
  const res = await call(routes.stems, DEMO);
  assert.equal(res.status, 200);
  assert.equal(res.body.stems.length, 6);
  assert.equal(res.body.expires_in_sec, 900);
  for (const s of res.body.stems) assert.equal(ttlOf(s.signed_url), 900, `${s.stem}`);
});

test('demo: without the flag the SAME row is expired and 404 (the flag is what keeps it)', async () => {
  store.jobs.find((j) => j.id === DEMO).is_demo = false;
  assert.equal((await call(routes.job, DEMO)).status, 404);
  assert.equal((await call(routes.stems, DEMO)).status, 404);
});

test('demo: GET /api/jobs/:id SELECTs is_demo (the fake returns whole rows, so pin the statement)', () => {
  const src = readFileSync(join(WEB, 'src/app/api/jobs/[id]/route.ts'), 'utf8').replace(/\s+/g, ' ');
  assert.match(src, /SELECT user_id, id, [^`]*\bis_demo, \$\{JOB_RETAINED_UNTIL_SQL\} AS expires_at FROM jobs WHERE/);
});
