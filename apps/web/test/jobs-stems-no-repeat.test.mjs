// #726: POST /api/jobs refuses a `stems` list that repeats a name (so, with six supported names,
// a list longer than six), on all three branches that store requested_stems:
//   • upload (signed in; signed out is 401 since #836) → UPLOAD_INVALID
//   • signed-out link                      → DOWNLOAD_INVALID_URL
//   • signed-in link (lib/jobs/create-link-job.ts) → DOWNLOAD_INVALID_URL
// The refusal comes BEFORE entitlement / burst / admission / INSERT. A valid list is stored as
// sent, in the order sent. Instrument: route.ts transpiled in memory, imports stubbed (same
// pattern as jobs-link-authed-route.test.mjs); the create-link-job lib is the real module. No DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_URL, sameOriginHeaders } from './helpers/same-origin.mjs';
import { UPLOAD_JOB_ID_IMPORT_RE, ANY_UPLOAD_JOB_ID_URL } from './helpers/upload-job-id.mjs';
import { LINK_JOB_URL, NO_PASTE_HOOKS_URL } from './helpers/create-link-job.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (rel) => readFileSync(join(WEB, 'src', rel), 'utf8');

const USER_ID = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const UPLOAD_KEY = `${JOB_ID}/_input.mp3`;
const URL_OK = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const MSG = 'stems must be a non-empty list of supported stems.';
const SIX = ['drums', 'bass', 'vocals', 'guitar', 'keys', 'other'];
const S = () => globalThis.__sr;

// Every stub that could spend or write records its name in S().log.
const STUBS = {
  'next/server': dataUrl(`
    const hdrs = (h) => new Map(Object.entries(h ?? {}));
    export class NextResponse {
      constructor(body, init = {}) { this.kind = 'raw'; this.status = init.status ?? 200; this.body = body; this.headers = hdrs(init.headers); }
      static json(body, init = {}) { return { kind: 'json', status: init.status ?? 200, body, headers: hdrs(init.headers) }; }
    }
    export class NextRequest {}`),
  '@sentry/nextjs': dataUrl(`export const captureException = (e) => { globalThis.__sr.sentry.push(e); };`),
  '@/lib/db': dataUrl(`
    const client = { query: async (sql, params) => {
      const s = globalThis.__sr;
      if (/^\\s*SELECT user_id, status FROM jobs WHERE id = \\$1/.test(sql)) return { rows: [], rowCount: 0 };
      if (/^\\s*INSERT INTO jobs/.test(sql)) { s.log.push('INSERT'); s.inserts.push(params); return { rows: [{ id: params[0] }], rowCount: 1 }; }
      throw new Error('unexpected SQL ' + sql);
    } };
    export const db = { query: client.query, tx: async (fn) => { globalThis.__sr.log.push('tx'); return fn(client); } };`),
  '@/lib/admission': dataUrl(`
    const L = (n) => globalThis.__sr.log.push(n);
    export const claimAccountSlot = async () => ({ allowed: true, error_code: null }); export const checkAdmission = async () => { L('checkAdmission'); return { allowed: true, error_code: null }; };
    export const hasAnonPresign = async () => { L('hasAnonPresign'); return true; };
    export const lockAnonIp = async () => { L('lockAnonIp'); };
    export const checkAnonJobCaps = async () => { L('checkAnonJobCaps'); return { allowed: true }; };
    export const RATE_LIMIT = 10, RATE_WINDOW_MS = 60000, IN_FLIGHT_STATUSES = ['queued'];
    export const anonJobCapsWhere = () => 'TRUE', anonPresignedWhere = () => 'TRUE', presignRecordKey = () => 'k';
    export const anonJobDailyCap = () => 10, anonJobMaxInFlight = () => 2;`),
  '@/lib/client-ip': dataUrl(`export const clientIpHashOf = () => { globalThis.__sr.log.push('clientIpHashOf'); return 'iphash'; };`),
  '@/lib/youtube-url': dataUrl(`export const canonicalizeYoutubeUrl = (u) => (/youtu/.test(u) ? u : null);`),
  '@/lib/upload': dataUrl(`export const isValidUploadKey = (id, key) => key === id + '/_input.mp3';`),
  '@/lib/auth/supabase': dataUrl(`export const getUser = async () => globalThis.__sr.user;`),
  '@/lib/error-copy': dataUrl(toJs(read('lib/error-copy.ts'))),
  '@/lib/billing/rate-limit': dataUrl(`
    const L = (n) => globalThis.__sr.log.push(n);
    export const checkBurstLimit = async () => { L('checkBurstLimit'); return null; };
    export const checkMonthlyQuota = async () => { L('checkMonthlyQuota'); return null; };
    export const bumpJobsUsed = async () => { L('bumpJobsUsed'); };
    export const bumpJobsUsedWithinQuota = async () => { L('bumpJobsUsedWithinQuota'); return true; };
    export const recordAllowanceDebit = async () => { L('recordAllowanceDebit'); return true; };
    export const rollPeriodIfStale = async () => { L('rollPeriodIfStale'); };`),
  '@/lib/billing/entitlements': dataUrl(`
    export class EntitlementError extends Error { constructor(code, m) { super(m ?? code); this.code = code; this.status = 402; } }
    export const getEntitlementSnapshot = async () => { globalThis.__sr.log.push('getEntitlementSnapshot'); return { plan_code: 'pro', jobs_quota: 5, credits_remaining: 0 }; };
    export const enforceEntitlement = async () => { globalThis.__sr.log.push('enforceEntitlement'); return { snapshot: { plan_code: 'pro', jobs_quota: 5, credits_remaining: 0 } }; };
    export const billingEnforced = () => false;
    export const FREE_QUOTA_EXHAUSTED_MESSAGE = 'FREE_MSG';
    export const invalidateEntitlement = () => {};`),
  '@/lib/trial': dataUrl(`export const consumeTrialInTx = async () => { globalThis.__sr.log.push('consumeTrialInTx'); return { ok: false }; };`),
  '@/lib/billing/credits': dataUrl(`export const consumeCreditInTx = async () => { globalThis.__sr.log.push('consumeCreditInTx'); };`),
  '@/lib/same-origin': SAME_ORIGIN_URL,
  '@/lib/upload-job-id': ANY_UPLOAD_JOB_ID_URL,
  '@/lib/jobs/create-link-job': LINK_JOB_URL,
  '@/lib/library-server': NO_PASTE_HOOKS_URL,
};

const ROUTE_JS = toJs(read('app/api/jobs/route.ts')).replace(
  /import\s+([\s\S]+?)\s+from\s+['"]([^'"]+)['"];?/g,
  (all, clause, spec) => {
    if (spec === 'crypto' || spec.startsWith('node:')) return all;
    if (!STUBS[spec]) throw new Error(`route.ts imports ${spec}: add a stub`);
    return `import ${clause} from '${STUBS[spec]}';`;
  },
);
const route = await import(dataUrl(ROUTE_JS));

async function post(body, { signedIn = false } = {}) {
  globalThis.__sr = { log: [], inserts: [], sentry: [], user: signedIn ? { user_id: USER_ID, email: 'a@b.co' } : null };
  const prev = process.env.ALLOW_YOUTUBE_INPUT;
  process.env.ALLOW_YOUTUBE_INPUT = 'true';
  try {
    return await route.POST({ headers: sameOriginHeaders(), json: async () => body });
  } finally {
    if (prev === undefined) delete process.env.ALLOW_YOUTUBE_INPUT; else process.env.ALLOW_YOUTUBE_INPUT = prev;
  }
}

const BRANCHES = [
  // #836 / #841 r2: a signed-out upload OR link is a 401 AUTH_REQUIRED before stems are read (test/upload-requires-signin.test.mjs).
  { name: 'upload, signed in', code: 'UPLOAD_INVALID', signedIn: true, body: (stems) => ({ jobId: JOB_ID, uploadKey: UPLOAD_KEY, stems }) },
  { name: 'link, signed in', code: 'DOWNLOAD_INVALID_URL', signedIn: true, body: (stems) => ({ url: URL_OK, stems }) },
];
// Insert parameter index of requested_stems: upload INSERT $4 → params[3]; signed-in link
// INSERT puts stems at params[2].
const stemsOf = (b, p) => (b.name.startsWith('upload') ? p[3] : p[2]);

const REPEATS = [
  ['two entries, same name', ['drums', 'drums']],
  ['a repeat after distinct names', ['drums', 'bass', 'drums']],
  ['seven entries (six names plus a repeat)', [...SIX, 'drums']],
  ['seven entries, one name', Array(7).fill('bass')],
  ['six entries, one name', Array(6).fill('keys')],
];

for (const b of BRANCHES) {
  test(`${b.name}: a repeated stem is refused with ${b.code}, before anything is spent or inserted`, async () => {
    for (const [label, stems] of REPEATS) {
      const res = await post(b.body(stems), { signedIn: b.signedIn });
      assert.equal(res.status, 400, label);
      assert.deepEqual(res.body, { error_code: b.code, message: MSG }, label);
      assert.deepEqual(S().log, [], `${label}: no entitlement, burst, admission, IP hash, tx or INSERT`);
      assert.equal(S().inserts.length, 0, label);
    }
  });

  test(`${b.name}: six distinct names in any order, one name, and a subset are stored as sent`, async () => {
    const lists = [
      SIX,
      [...SIX].reverse(),
      ['keys', 'drums', 'other', 'bass', 'guitar', 'vocals'],
      ['bass'],
      ['other', 'drums'],
    ];
    for (const stems of lists) {
      const sent = [...stems];
      const res = await post(b.body(stems), { signedIn: b.signedIn });
      assert.equal(res.status, 201, JSON.stringify(sent));
      assert.equal(S().inserts.length, 1, JSON.stringify(sent));
      assert.deepEqual(stemsOf(b, S().inserts[0]), sent, 'stored unchanged, in the order sent');
    }
  });

  test(`${b.name}: stems omitted still means the default six`, async () => {
    const res = await post(b.body(undefined), { signedIn: b.signedIn });
    assert.equal(res.status, 201);
    assert.deepEqual(stemsOf(b, S().inserts[0]), SIX);
  });

  test(`${b.name}: the older refusals are unchanged (empty, unsupported name, not a list)`, async () => {
    for (const stems of [[], ['piano'], ['drums', 'piano'], 'drums', null]) {
      const res = await post(b.body(stems), { signedIn: b.signedIn });
      assert.equal(res.status, 400, JSON.stringify(stems));
      assert.deepEqual(res.body, { error_code: b.code, message: MSG });
      assert.deepEqual(S().log, []);
    }
  });
}

// #841 r2 (Jon, 2026-12-07): a signed-out link is 401 AUTH_REQUIRED before stems are even read.
test('link, signed out: 401 AUTH_REQUIRED whatever the stems, nothing logged or inserted', async () => {
  for (const stems of [undefined, SIX, ['drums', 'drums'], ['piano'], 'drums']) {
    const res = await post({ url: URL_OK, stems }, { signedIn: false });
    assert.equal(res.status, 401, JSON.stringify(stems));
    assert.deepEqual(res.body, { error_code: 'AUTH_REQUIRED', message: 'Sign in to add a song link.' });
    assert.deepEqual(S().log, []);
    assert.equal(S().inserts.length, 0);
  }
});
