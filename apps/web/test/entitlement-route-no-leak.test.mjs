// Issue #740. GET /api/entitlements and GET /api/jobs/:id/download used to send an
// EntitlementError's .message to the browser. entitlements.ts wraps a failed snapshot read as
// ENTITLEMENT_UNAVAILABLE with the raw database error text, so that text reached the client.
// Both routes now send entitlementMessage(code, detail), which is built from ERROR_COPY only,
// plus one fixed sentence for the Studio-only export denial.
//
// REAL: both routes, lib/billing/entitlements.ts, lib/error-copy.ts, lib/job-access.ts,
// lib/stem-keys.ts. STUBBED: Postgres (by SQL text), R2, getUser, next/server.
// Layer 1 is entitlementMessage() on its own; layers 2 and 3 are the two routes.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { wirePureLibs } from './helpers/pure-libs.mjs';
import { DEMO_RATE_IMPORT_RE, DEMO_RATE_URL } from './helpers/job-access-stub.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const P = (rel) => join(WEB, rel);
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const real = (rel) => dataUrl(toJs(readFileSync(P(rel), 'utf8')));

const copy = await import(real('src/lib/error-copy.ts') + '#' + Math.random());

const MARKER = 'LEAKMARK-7f3a';
const DB_TEXT = `${MARKER} relation "public.entitlements" does not exist at 10.0.0.12:5432 role stemloops_app`;
const STUDIO_ONLY = 'stem export is included in Studio only';
const JOB = '550e8400-e29b-41d4-a716-446655440000';
const OWNER = 'user-owner';

const expected = (code) => {
  const c = copy.errorCopy(code);
  return c.action ? `${c.headline} ${c.action}` : c.headline;
};

function assertClean(body, label) {
  const s = JSON.stringify(body);
  for (const bad of [MARKER, '5432', 'relation', 'stemloops_app', 'plans table', 'SQLSTATE', '10.0.0.12']) {
    assert.ok(!s.includes(bad), `${label}: "${bad}" reached the body: ${s}`);
  }
}

// ───────────── 1. entitlementMessage() ─────────────

test('entitlementMessage: the Studio-only detail under ENTITLEMENT_UNAVAILABLE is exactly today\'s sentence', () => {
  assert.equal(copy.entitlementMessage('ENTITLEMENT_UNAVAILABLE', STUDIO_ONLY), STUDIO_ONLY);
  assert.notEqual(copy.entitlementMessage('ENTITLEMENT_UNAVAILABLE', STUDIO_ONLY), expected('ENTITLEMENT_UNAVAILABLE'));
});

test('entitlementMessage: the Studio-only detail under any OTHER code is ERROR_COPY, not the sentence', () => {
  for (const code of ['PLAN_NOT_FOUND', 'TRIAL_EXHAUSTED', 'CREDIT_BALANCE_INSUFFICIENT', 'FREE_MONTHLY_QUOTA_EXHAUSTED', 'PAID_LINK_INGEST_DISALLOWED', 'NOPE', '']) {
    const msg = copy.entitlementMessage(code, STUDIO_ONLY);
    assert.ok(!msg.includes('Studio only'), `${code}: ${msg}`);
    assert.equal(msg, copy.entitlementMessage(code, undefined), code);
  }
});

test('entitlementMessage: near-miss details (equality, not includes) fall to ERROR_COPY', () => {
  const fallback = expected('ENTITLEMENT_UNAVAILABLE');
  for (const detail of [
    `${STUDIO_ONLY} `,
    ` ${STUDIO_ONLY}`,
    `${STUDIO_ONLY}.`,
    STUDIO_ONLY.toUpperCase(),
    'Stem export is included in Studio only',
    `${STUDIO_ONLY} ${DB_TEXT}`,
    `${DB_TEXT} ${STUDIO_ONLY}`,
    `${DB_TEXT}: ${STUDIO_ONLY}: ${DB_TEXT}`,
    'stem export is included in Studio',
  ]) {
    const msg = copy.entitlementMessage('ENTITLEMENT_UNAVAILABLE', detail);
    assert.equal(msg, fallback, JSON.stringify(detail));
    assert.ok(!msg.includes(MARKER));
  }
});

// ───────────── harness for layers 2 and 3 ─────────────

const PLANS = {
  free: { code: 'free', monthly_job_quota: 5, services: ['youtube'], export_stems: false, export_wav24: false },
  pro: { code: 'pro', monthly_job_quota: 50, services: [], export_stems: false, export_wav24: false },
  studio: { code: 'studio', monthly_job_quota: 150, services: [], export_stems: true, export_wav24: false },
};

// st.mode: 'ok' (answers by plan), 'throw' (every entitlement read throws st.dbError),
// 'noplan' (the plans query finds no row).
const dbStub = dataUrl(`
  const PLANS = ${JSON.stringify(PLANS)};
  export const db = { query: async (text, params) => {
    const st = globalThis.__st;
    if (/FROM jobs/.test(text)) return { rows: [st.job], rowCount: 1 };
    if (st.mode === 'throw' && /FROM entitlements e|v_credit_balance|trial_grants/.test(text)) throw new Error(st.dbError);
    if (/FROM entitlements e/.test(text)) {
      const rows = st.plan !== 'free' ? [{
        plan_code: st.plan, period_start: new Date(Date.now() - 864e5).toISOString(),
        period_end: new Date(Date.now() + 864e5 * 20).toISOString(), jobs_used: 0,
        sub_status: 'active', sub_period_start: new Date(Date.now() - 864e5).toISOString(),
      }] : [];
      return { rows, rowCount: rows.length };
    }
    if (/v_credit_balance/.test(text)) return { rows: [{ credits_remaining: 0 }], rowCount: 1 };
    if (/trial_grants/.test(text)) return { rows: [], rowCount: 0 };
    if (/FROM plans/.test(text)) {
      if (st.mode === 'throwplans') throw new Error(st.dbError);
      if (st.mode === 'noplan') return { rows: [], rowCount: 0 };
      return { rows: [PLANS[params?.[0] ?? 'free']], rowCount: 1 };
    }
    throw new Error('unexpected SQL in test: ' + text.slice(0, 80));
  } };
`);
const nextStub = dataUrl(`
  export class NextResponse {
    static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
  }
  export class NextRequest {}
`);
const sentryStub = dataUrl(`export const captureException = () => {}; export const captureMessage = () => {};`);
const s3Stub = dataUrl(`export class HeadObjectCommand { constructor(input) { this.input = input; } }`);
const authStub = dataUrl(`export const getUser = async () => globalThis.__st.user;`);
const r2Stub = dataUrl(`export const r2 = { send: async () => ({}) };`);
const stemUrlsStub = dataUrl(`export const mintStemDownloadUrl = async (j, s) => 'https://r2.example/' + j + '/' + s + '.wav?sig=x';`);

const copyUrl = real('src/lib/error-copy.ts');
const entitlementsUrl = dataUrl(
  toJs(readFileSync(P('src/lib/billing/entitlements.ts'), 'utf8')).replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`),
);
const jobAccessUrl = dataUrl(
  toJs(readFileSync(P('src/lib/job-access.ts'), 'utf8')).replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authStub}'`),
);

async function loadRoute(rel) {
  const js = toJs(readFileSync(P(rel), 'utf8'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/r2['"]/g, `from '${r2Stub}'`)
    .replace(/from ['"]@\/lib\/job-access['"]/g, `from '${jobAccessUrl}'`)
    .replace(DEMO_RATE_IMPORT_RE, `from '${DEMO_RATE_URL}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authStub}'`)
    .replace(/from ['"]@\/lib\/billing\/entitlements['"]/g, `from '${entitlementsUrl}'`)
    .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${copyUrl}'`)
    .replace(/from ['"]@\/lib\/stem-urls['"]/g, `from '${stemUrlsStub}'`)
    .replace(/from ['"]@\/lib\/stem-keys['"]/g, `from '${real('src/lib/stem-keys.ts')}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${real('src/lib/retention.ts')}'`)
    .replace(/from ['"]@aws-sdk\/client-s3['"]/g, `from '${s3Stub}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`);
  return import(dataUrl(wirePureLibs(js)) + '#' + Math.random());
}
const loadEnt = () => loadRoute('src/app/api/entitlements/route.ts');
const loadDownload = () => loadRoute('src/app/api/jobs/[id]/download/route.ts');
const download = (mod) =>
  mod.GET({ url: `https://stem-loops.test/api/jobs/${JOB}/download?stem=drums` }, { params: { id: JOB } });

function arrange({ mode = 'ok', plan = 'free', user = OWNER, dbError = DB_TEXT } = {}) {
  globalThis.__st = {
    mode, plan, dbError,
    user: user === null ? null : { user_id: user, email: 'u@x.test' },
    job: { id: JOB, user_id: OWNER, status: 'done', is_demo: false, expires_at: new Date(Date.now() + 3600e3).toISOString() },
  };
}
beforeEach(async () => {
  process.env.R2_BUCKET_NAME = 'test-bucket';
  (await import(entitlementsUrl))._resetEntitlementCacheForTests();
  arrange();
});

// ───────────── 2. GET /api/entitlements ─────────────

test('/api/entitlements, DB read fails: body carries fixed copy and code only, no database text; 402; no-store', async () => {
  arrange({ mode: 'throw' });
  const res = await (await loadEnt()).GET({});
  assert.equal(res.status, 402);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assertClean(res.body, 'db failure');
  assert.equal(res.body.error, expected('ENTITLEMENT_UNAVAILABLE'));
  assert.equal(res.body.code, 'ENTITLEMENT_UNAVAILABLE');
  assert.deepEqual(Object.keys(res.body).sort(), ['code', 'error']);
});

test('/api/entitlements, plan row missing: PLAN_NOT_FOUND copy, no "plans table" text; 402', async () => {
  arrange({ mode: 'noplan' });
  const res = await (await loadEnt()).GET({});
  assert.equal(res.status, 402);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assertClean(res.body, 'missing plan');
  assert.equal(res.body.code, 'PLAN_NOT_FOUND');
  assert.equal(res.body.error, expected('PLAN_NOT_FOUND'));
});

test('/api/entitlements, hostile DB text that contains the Studio sentence still sends fixed copy', async () => {
  arrange({ mode: 'throw', dbError: `${DB_TEXT} ${STUDIO_ONLY}` });
  const res = await (await loadEnt()).GET({});
  assertClean(res.body, 'hostile');
  assert.equal(res.body.error, expected('ENTITLEMENT_UNAVAILABLE'));
});

test('/api/entitlements, signed out: unchanged 200 anonymous envelope', async () => {
  arrange({ user: null });
  const res = await (await loadEnt()).GET({});
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body.plan_code, 'free');
  assert.equal(res.body.jobs_quota, 5);
  assert.deepEqual(res.body.export, { stems: false, wav24: false });
  assert.equal(res.body.error, undefined);
});

test('/api/entitlements, signed out and the plans read throws: 503 fixed text, no database text, no-store', async () => {
  arrange({ user: null, mode: 'throwplans' });
  const res = await (await loadEnt()).GET({});
  assert.equal(res.status, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body, { error: 'Entitlements unavailable.', code: 'ENTITLEMENT_UNAVAILABLE' });
  assertClean(res.body, 'signed-out db failure');
});

// ───────────── 3. GET /api/jobs/:id/download ─────────────

test('download, DB read fails: 402 ENTITLEMENT_UNAVAILABLE with fixed copy, no database text, keys exactly error_code+message', async () => {
  arrange({ mode: 'throw' });
  const res = await download(await loadDownload());
  assert.equal(res.status, 402);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assertClean(res.body, 'db failure');
  assert.deepEqual(Object.keys(res.body).sort(), ['error_code', 'message']);
  assert.equal(res.body.error_code, 'ENTITLEMENT_UNAVAILABLE');
  assert.equal(res.body.message, expected('ENTITLEMENT_UNAVAILABLE'));
});

test('download, DB error text that CONTAINS the Studio sentence still sends fixed copy', async () => {
  arrange({ mode: 'throw', dbError: `${DB_TEXT} ${STUDIO_ONLY}` });
  const res = await download(await loadDownload());
  assertClean(res.body, 'hostile');
  assert.equal(res.body.message, expected('ENTITLEMENT_UNAVAILABLE'));
});

test('download, plan row missing: 402 PLAN_NOT_FOUND with fixed copy, no "plans table" text', async () => {
  arrange({ mode: 'noplan' });
  const res = await download(await loadDownload());
  assert.equal(res.status, 402);
  assertClean(res.body, 'missing plan');
  assert.deepEqual(Object.keys(res.body).sort(), ['error_code', 'message']);
  assert.equal(res.body.error_code, 'PLAN_NOT_FOUND');
  assert.equal(res.body.message, expected('PLAN_NOT_FOUND'));
});

for (const plan of ['free', 'pro']) {
  test(`download, ${plan} plan: still answers exactly "${STUDIO_ONLY}" (402, ENTITLEMENT_UNAVAILABLE)`, async () => {
    arrange({ plan });
    const res = await download(await loadDownload());
    assert.equal(res.status, 402);
    assert.equal(res.body.error_code, 'ENTITLEMENT_UNAVAILABLE');
    assert.equal(res.body.message, STUDIO_ONLY);
    assert.deepEqual(Object.keys(res.body).sort(), ['error_code', 'message']);
  });
}
