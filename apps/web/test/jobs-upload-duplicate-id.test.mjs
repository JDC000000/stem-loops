// POST /api/jobs (upload): a repeated jobId is idempotent (#639).
//
// A client retry after a proxy timeout re-POSTs the same {jobId, uploadKey}. The INSERT raises
// Postgres 23505 on jobs_pkey and the tx rolls back (nothing charged). The route must answer
// 200 { id, status } with the row's REAL status when the existing row belongs to the caller
// (same user_id; signed out: same client_ip_hash and no user_id), charge nothing, and not
// report to Sentry. For anyone else it answers the same generic 400 UPLOAD_INVALID as an
// unknown upload reference, so the id's existence is not leaked. Any other error stays 500 +
// Sentry.
//
// Same instrument as jobs-trial-channel.test.mjs: the real route.ts, stubbed collaborators.
// The db stub throws the configured error from the `INSERT INTO jobs` statement (as Postgres
// would) and serves the ownership lookup from globalThis.__cfg.existing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';
import { LINK_JOB_URL, LINK_JOB_IMPORT_RE, NO_PASTE_HOOKS_URL, LIBRARY_SERVER_IMPORT_RE } from './helpers/create-link-job.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src/app/api/jobs/route.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const USER = { user_id: '11111111-1111-1111-1111-111111111111', email: 'u@x.co' };
const OTHER_USER_ID = '22222222-2222-2222-2222-222222222222';
const JOB_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const UPLOAD_KEY = `${JOB_ID}/_input.mp3`;
const MY_HASH = 'test-hash';
const OTHER_HASH = 'other-hash';
const UPLOAD_INVALID_BODY = { error_code: 'UPLOAD_INVALID', message: 'Missing or invalid upload reference.' };

const PKEY_DUP = () => Object.assign(new Error('duplicate key value violates unique constraint "jobs_pkey"'), {
  code: '23505', constraint: 'jobs_pkey',
});

const stubs = {
  auth: `export const getUser = async () => globalThis.__cfg.user;`,
  trial: `export const TRIAL_SONG_CAP = 3; export const consumeTrialInTx = async () => ({ ok: true });`,
  entitlements: `
    export class EntitlementError extends Error { constructor(code, message) { super(message ?? code); this.code = code; this.status = 402; } }
    export const getEntitlementSnapshot = async () => ({ plan_code: globalThis.__cfg.plan, credits_remaining: 5, jobs_used: 0, jobs_quota: 100 });
    export const enforceEntitlement = async () => ({ allowed: true, snapshot: { plan_code: globalThis.__cfg.plan, credits_remaining: 5 } });
    export const invalidateEntitlement = () => {};
    export const FREE_QUOTA_EXHAUSTED_MESSAGE = 'stub';
    export const billingEnforced = () => false;`,
  credits: `export const consumeCreditInTx = async (_c, userId, jobId) => { globalThis.__calls.push({ fn: 'consumeCredit', userId, jobId }); };`,
  rateLimit: `
    export const checkBurstLimit = async () => null;
    export const checkMonthlyQuota = async () => null;
    export const bumpJobsUsedWithinQuota = async (_c, userId) => { globalThis.__calls.push({ fn: 'bumpJobsUsed', userId }); return true; };
    export const bumpJobsUsed = async (_c, userId) => { globalThis.__calls.push({ fn: 'bumpJobsUsed', userId }); };
    export const rollPeriodIfStale = async () => {};
    export const recordAllowanceDebit = async () => true;`,
  admission: `
    export const checkAdmission = async () => ({ allowed: true, error_code: null });
    export const RATE_WINDOW_MS = 60000; export const RATE_LIMIT = 5; export const IN_FLIGHT_STATUSES = ['queued'];
    export const anonJobMaxInFlight = () => 2; export const anonJobDailyCap = () => 10; export const anonJobCapsWhere = () => 'true';
    export const checkAnonJobCaps = async () => ({ allowed: true, error_code: null });
    export const lockAnonIp = async () => {}; export const hasAnonPresign = async () => true;
    export const presignRecordKey = (i, j) => 'presign:' + i + ':' + j; export const anonPresignedWhere = () => 'true';`,
  db: `
    const run = async (text, params) => {
      globalThis.__calls.push({ fn: 'sql', sql: text, params });
      if (/^\\s*INSERT INTO jobs/.test(text) && globalThis.__cfg.insertError) throw globalThis.__cfg.insertError;
      if (/^\\s*SELECT user_id, client_ip_hash, status FROM jobs WHERE id = \\$1/.test(text)) {
        const e = globalThis.__cfg.existing;
        return { rows: e ? [e] : [], rowCount: e ? 1 : 0 };
      }
      return { rows: [{ id: 'row-ok' }], rowCount: 1 };
    };
    export const db = { query: run, tx: async (fn) => fn({ query: run }) };`,
  clientIp: `export const clientIpHashOf = () => 'test-hash';`,
  youtube: `export const canonicalizeYoutubeUrl = (u) => u;`,
  upload: `export const isValidUploadKey = (jobId, key) => typeof key === 'string' && key.startsWith(jobId + '/');`,
  sentry: `export const captureException = (e) => { globalThis.__calls.push({ fn: 'sentry', e }); };`,
  next: `
    export class NextResponse {
      static json(body, init = {}) { return { status: init.status ?? 200, body, headers: new Map() }; }
    }`,
};
const u = (k) => `from '${dataUrl(stubs[k])}'`;

async function loadRoute() {
  let js = toJs(readFileSync(SRC, 'utf8'));
  js = js
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, u('auth'))
    .replace(/from ['"]@\/lib\/trial['"]/g, u('trial'))
    .replace(/from ['"]@\/lib\/billing\/entitlements['"]/g, u('entitlements'))
    .replace(/from ['"]@\/lib\/billing\/credits['"]/g, u('credits'))
    .replace(/from ['"]@\/lib\/billing\/rate-limit['"]/g, u('rateLimit'))
    .replace(/from ['"]@\/lib\/admission['"]/g, u('admission'))
    .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${dataUrl(toJs(readFileSync(join(WEB, 'src/lib/error-copy.ts'), 'utf8')))}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, u('db'))
    .replace(/from ['"]@\/lib\/client-ip['"]/g, u('clientIp'))
    .replace(/from ['"]@\/lib\/youtube-url['"]/g, u('youtube'))
    .replace(/from ['"]@\/lib\/upload['"]/g, u('upload'))
    .replace(/from ['"]@sentry\/nextjs['"]/g, u('sentry'))
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(LINK_JOB_IMPORT_RE, `from '${LINK_JOB_URL}'`)
    .replace(LIBRARY_SERVER_IMPORT_RE, `from '${NO_PASTE_HOOKS_URL}'`)
    .replace(/from ['"]next\/server['"]/g, u('next'));
  return await import(dataUrl(js) + '#' + Math.random());
}

async function post({ user, plan = 'free', insertError = PKEY_DUP(), existing }) {
  globalThis.__calls = [];
  globalThis.__cfg = { user, plan, insertError, existing };
  const mod = await loadRoute();
  const origError = console.error;
  console.error = () => {};
  try {
    return await mod.POST({
      json: async () => ({ jobId: JOB_ID, uploadKey: UPLOAD_KEY, loop_length_bars: 4 }),
      headers: sameOriginHeaders(),
    });
  } finally {
    console.error = origError;
  }
}

const charges = () => globalThis.__calls.filter((c) => c.fn === 'consumeCredit' || c.fn === 'bumpJobsUsed');
const sentryCalls = () => globalThis.__calls.filter((c) => c.fn === 'sentry');
const lookups = () => globalThis.__calls.filter((c) => c.fn === 'sql' && /^\s*SELECT user_id/.test(c.sql));

test('signed-in, same user, duplicate jobId -> 200 with the real status, no charge, no Sentry', async () => {
  for (const plan of ['free', 'pro']) {
    const res = await post({
      user: USER, plan,
      existing: { user_id: USER.user_id, client_ip_hash: OTHER_HASH, status: 'separating' },
    });
    assert.equal(res.status, 200, plan);
    assert.deepEqual(res.body, { id: JOB_ID, status: 'separating' }, plan);
    assert.deepEqual(charges(), [], `${plan}: the retry must not be charged (no bumpJobsUsed / consumeCredit)`);
    assert.deepEqual(sentryCalls(), [], `${plan}: a handled duplicate is not reported`);
    assert.deepEqual(lookups()[0].params, [JOB_ID], 'looked up by job id');
  }
});

test('signed-in, different user owns the id -> generic 400 UPLOAD_INVALID, nothing leaked', async () => {
  // Same IP hash on purpose: a signed-in caller is matched on user_id, never on the IP hash.
  const res = await post({
    user: USER,
    existing: { user_id: OTHER_USER_ID, client_ip_hash: MY_HASH, status: 'done' },
  });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, UPLOAD_INVALID_BODY);
  assert.ok(!JSON.stringify(res.body).includes('done'), 'the other row status must not leak');
  assert.deepEqual(charges(), []);
  assert.deepEqual(sentryCalls(), []);
});

test('signed-in, existing row has no user_id (signed-out job) -> generic 400', async () => {
  const res = await post({
    user: USER,
    existing: { user_id: null, client_ip_hash: MY_HASH, status: 'queued' },
  });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, UPLOAD_INVALID_BODY);
});

test('signed-in, existing row vanished between INSERT and lookup -> generic 400', async () => {
  const res = await post({ user: USER, existing: undefined });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, UPLOAD_INVALID_BODY);
});

test('signed-out, same client_ip_hash -> 200 with the real status, no Sentry', async () => {
  const res = await post({
    user: null,
    existing: { user_id: null, client_ip_hash: MY_HASH, status: 'done' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { id: JOB_ID, status: 'done' });
  assert.deepEqual(charges(), []);
  assert.deepEqual(sentryCalls(), []);
});

test('signed-out, other client_ip_hash -> generic 400 UPLOAD_INVALID, nothing leaked', async () => {
  const res = await post({
    user: null,
    existing: { user_id: null, client_ip_hash: OTHER_HASH, status: 'done' },
  });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, UPLOAD_INVALID_BODY);
  assert.deepEqual(sentryCalls(), []);
});

test('signed-out, same ip hash but the row belongs to a signed-in user -> generic 400', async () => {
  const res = await post({
    user: null,
    existing: { user_id: USER.user_id, client_ip_hash: MY_HASH, status: 'done' },
  });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, UPLOAD_INVALID_BODY);
});

test('a 23505 on some other constraint is NOT a duplicate jobId -> 500 + Sentry', async () => {
  const err = Object.assign(new Error('dup other'), { code: '23505', constraint: 'jobs_upload_r2_key_key' });
  const res = await post({ user: USER, insertError: err, existing: { user_id: USER.user_id, client_ip_hash: MY_HASH, status: 'queued' } });
  assert.equal(res.status, 500);
  assert.equal(res.body.error_code, 'INTERNAL_ERROR');
  assert.equal(sentryCalls().length, 1);
  assert.deepEqual(lookups(), [], 'no ownership lookup for a different constraint');
});

test('non-23505 database error -> 500 INTERNAL_ERROR + Sentry (signed in and out)', async () => {
  for (const user of [USER, null]) {
    const boom = Object.assign(new Error('connection reset'), { code: '08006', constraint: 'jobs_pkey' });
    const res = await post({ user, insertError: boom, existing: { user_id: user && USER.user_id, client_ip_hash: MY_HASH, status: 'queued' } });
    assert.equal(res.status, 500);
    assert.equal(res.body.error_code, 'INTERNAL_ERROR');
    assert.equal(sentryCalls().length, 1);
    assert.equal(sentryCalls()[0].e, boom);
    assert.deepEqual(lookups(), []);
  }
});

test('first request (no error) still returns 201 queued', async () => {
  const res = await post({ user: USER, insertError: null });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { id: JOB_ID, status: 'queued' });
});
