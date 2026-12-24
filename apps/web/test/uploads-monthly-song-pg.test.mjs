// JON 30B-UPLOADS (2026-12-23): a Free upload spends one of the month's songs, like a link, and a
// held credit only once those are used up. Real Postgres, real POST /api/jobs (upload and link),
// POST /api/uploads, entitlements, rate-limit and credits; the worker's own give-back SQL, read
// from job_failure.py. Stubbed: auth, admission, client IP, R2, Sentry, next/server.
//
// THE CLOCK: as in comped-monthly-count-pg.test.mjs, now() in the code's own SQL can be set.
// Skipped without DATABASE_URL; refused for a non-local host (it writes auth.users).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { SAME_ORIGIN_URL, sameOriginHeaders } from './helpers/same-origin.mjs';
import { ANY_UPLOAD_JOB_ID_URL } from './helpers/upload-job-id.mjs';
import { LINK_JOB_URL, NO_PASTE_HOOKS_URL } from './helpers/create-link-job.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const URL_ = process.env.DATABASE_URL;
const LOCAL = !!URL_ && /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
const skip = !URL_ ? 'DATABASE_URL not set' : !LOCAL ? 'refusing a non-local DATABASE_URL' : false;
// A skipped gate is not a gate.
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);
const T = (name, fn) => test(name, { skip, timeout: 60000 }, fn);
const EMAIL_PREFIX = 'test-upload-song-';
const CLOCK = 'upload_song_clock';

const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

let admin; let pool; let ent; let jobs; let uploads;
let at = null; // the instant both clocks show; null = the real one
let me = null; // the signed-in user
const realNow = Date.now;
const setClock = (iso) => { at = iso; Date.now = iso ? () => Date.parse(iso) : realNow; };
async function withClient(fn) {
  const c = await pool.connect();
  try { await c.query(`SELECT set_config('upl.at', $1, false)`, [at ?? '']); return await fn(c); } finally { c.release(); }
}

async function cleanup() {
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  for (const t of ['credit_adjustments', 'credit_consumption', 'jobs', 'usage_events', 'subscriptions']) {
    await admin.query(`DELETE FROM ${t} WHERE user_id IN ${like}`);
  }
  await admin.query(`DELETE FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await admin.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
}

before(async () => {
  if (skip) return;
  process.env.ALLOW_YOUTUBE_INPUT = 'true';
  process.env.BILLING_ENFORCED = 'true'; // production; the off side is in jobs-upload-single-debit.test.mjs
  const pg = await import('pg');
  const Pool = pg.default?.Pool ?? pg.Pool;
  admin = new Pool({ connectionString: URL_, max: 4, options: '-c timezone=UTC' });
  await admin.query(`CREATE SCHEMA IF NOT EXISTS ${CLOCK}`);
  await admin.query(`CREATE OR REPLACE FUNCTION ${CLOCK}.now() RETURNS timestamptz LANGUAGE sql STABLE AS
    $$ SELECT coalesce(nullif(current_setting('upl.at', true), '')::timestamptz, pg_catalog.now()) $$`);
  pool = new Pool({ connectionString: URL_, max: 12, options: `-c timezone=UTC -c search_path=${CLOCK},public,pg_catalog` });
  await cleanup();

  globalThis.__uplDb = {
    query: (t, p) => withClient((c) => c.query(t, p)),
    tx: (fn) => withClient(async (c) => {
      await c.query('BEGIN');
      try { const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; }
    }),
  };
  globalThis.__uplUser = () => (me ? { user_id: me } : null);
  const stub = {
    'next/server': dataUrl(`export class NextRequest {}
      export class NextResponse {
        constructor(b, i = {}) { this.status = i.status ?? 200; this.body = JSON.parse(b); }
        static json(body, i = {}) { return { status: i.status ?? 200, body: JSON.parse(JSON.stringify(body)) }; } }`),
    '@sentry/nextjs': dataUrl('export const captureException = (e) => { globalThis.__uplCaptured.push(e); };'),
    '@/lib/db': dataUrl('export const db = globalThis.__uplDb;'),
    '@/lib/admission': dataUrl(`const ok = async () => ({ allowed: true, error_code: null });
      export const claimAccountSlot = async () => ({ allowed: true, error_code: null }); export const checkAdmission = ok; export const checkUploadRate = ok; export const checkAccountInFlight = async () => ({ allowed: true, error_code: null }); export const checkAccountUploadDailyRate = checkAccountInFlight; export const checkGlobalCapacity = ok;
      export const RATE_LIMIT = 100000; export const RATE_WINDOW_MS = 60000;`),
    '@/lib/client-ip': dataUrl(`export const clientIpHashOf = () => 'upload-song-ip';`),
    '@/lib/auth/supabase': dataUrl('export const getUser = async () => globalThis.__uplUser();'),
    '@/lib/r2': dataUrl(`export const presignPut = async (k) => 'https://r2.test/' + k;`),
    '@/lib/same-origin': SAME_ORIGIN_URL,
    '@/lib/upload-job-id': ANY_UPLOAD_JOB_ID_URL,
    '@/lib/library-server': NO_PASTE_HOOKS_URL,
    '@/lib/jobs/create-link-job': LINK_JOB_URL,
    '@/lib/youtube-url': dataUrl(toJs(read('src/lib/youtube-url.ts'))),
    '@/lib/upload': pathToFileURL(join(WEB, 'src/lib/upload.ts')).href,
    '@/lib/error-copy': dataUrl(toJs(read('src/lib/error-copy.ts'))),
  };
  const load = (p, edit = (s) => s) => dataUrl(edit(toJs(read(p))).replace(/from ['"]([^'"]+)['"]/g, (all, spec) => {
    if (spec === 'crypto' || spec.startsWith('node:')) return all;
    const key = spec === './entitlements' ? '@/lib/billing/entitlements' : spec;
    if (!stub[key]) throw new Error('unstubbed import: ' + spec);
    return `from '${stub[key]}'`;
  }));
  stub['@/lib/billing/entitlements'] = load('src/lib/billing/entitlements.ts');
  // The 3-a-minute burst limit is not the subject and would refuse the concurrent rows below.
  stub['@/lib/billing/rate-limit'] = load('src/lib/billing/rate-limit.ts', (s) => {
    assert.match(s, /BURST_LIMIT_PER_USER = 3;/);
    return s.replace('BURST_LIMIT_PER_USER = 3;', 'BURST_LIMIT_PER_USER = 1000;');
  });
  stub['@/lib/billing/credits'] = load('src/lib/billing/credits.ts');
  stub['@/lib/trial'] = load('src/lib/trial.ts');
  ent = await import(stub['@/lib/billing/entitlements']);
  jobs = await import(load('src/app/api/jobs/route.ts'));
  uploads = await import(load('src/app/api/uploads/route.ts'));
});
beforeEach(() => { setClock(null); me = null; globalThis.__uplCaptured = []; });
after(async () => {
  setClock(null);
  if (skip) return;
  await cleanup();
  await pool.end();
  await admin.query(`DROP SCHEMA ${CLOCK} CASCADE`);
  await admin.end();
});

const Z = 'T00:00:00.000Z';
const month = (d = new Date(realNow())) => ({
  start: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(),
  end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString(),
});
const quotaOf = async (plan) => (await admin.query('SELECT monthly_job_quota AS q FROM plans WHERE code = $1', [plan])).rows[0].q;
const grant = (id, provider = 'test', event = randomUUID()) => admin.query(
  `INSERT INTO credit_adjustments (user_id, credits_delta, reason, provider, provider_event_id) VALUES ($1, 1, 'adjustment', $2, $3)`,
  [id, provider, event]);

/** Signs in a new user. `used` songs of the month; `credits` of them held; `sub` a subscriptions row. */
async function user({ plan = 'free', used = 0, credits = 0, period = month(), sub = null } = {}) {
  const id = randomUUID();
  await admin.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id}@example.test`]);
  await admin.query('DELETE FROM trial_grants WHERE user_id = $1', [id]); // links spend monthly songs here
  await admin.query('DELETE FROM entitlements WHERE user_id = $1', [id]);
  if (used !== null) {
    await admin.query('INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used) VALUES ($1,$2,$3,$4,$5)',
      [id, plan, period.start, period.end, used]);
  }
  for (let i = 0; i < credits; i++) await grant(id);
  if (sub) {
    await admin.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan_code, status, current_period_start, current_period_end)
       VALUES ($1, 'stripe', $2, $3, 'active', $4, $5)`, [id, `${sub.kind}_${randomUUID()}`, plan, sub.start, sub.end]);
  }
  me = id;
  return id;
}

const post = async (route, body) => {
  const r = await route.POST({ json: async () => body, headers: sameOriginHeaders() });
  return { status: r.status, body: r.body };
};
/** One request; `fresh` drops the 30 s snapshot first (a request on another server, or later). */
async function upload({ fresh = true } = {}) {
  if (fresh) ent._resetEntitlementCacheForTests();
  const jobId = randomUUID();
  return { kind: 'upload', jobId, ...(await post(jobs, { jobId, uploadKey: `${jobId}/_input.mp3` })) };
}
let vid = 0;
async function link({ fresh = true } = {}) {
  if (fresh) ent._resetEntitlementCacheForTests();
  const r = await post(jobs, { url: `https://www.youtube.com/watch?v=upl${String(++vid).padStart(8, '0')}` });
  return { kind: 'link', jobId: r.body.id, ...r };
}
const presign = () => { ent._resetEntitlementCacheForTests(); return post(uploads, { filename: 'a.mp3', size: 1000 }); };
/** All at once, every gate reading the same snapshot taken before any of them. */
async function atOnce(...calls) {
  ent._resetEntitlementCacheForTests();
  await ent.getEntitlementSnapshot(me);
  return Promise.all(calls.map((c) => c({ fresh: false })));
}
const statuses = (rs) => rs.map((r) => r.status).sort();

/** What the account has, and what paid for each job. Fails unless every job was paid for exactly once. */
async function ledger(id = me) {
  const q = async (sql) => (await admin.query(sql, [id])).rows;
  const e = (await q('SELECT jobs_used, period_start FROM entitlements WHERE user_id = $1'))[0];
  const rows = await q(`SELECT j.id, j.input_kind,
      (SELECT count(*)::int FROM job_allowance_debits d WHERE d.job_id = j.id) AS songs,
      (SELECT count(*)::int FROM credit_consumption c WHERE c.job_id = j.id) AS credits
    FROM jobs j WHERE j.user_id = $1`);
  for (const r of rows) assert.equal(r.songs + r.credits, 1, `job paid for once: ${JSON.stringify(r)}`);
  assert.deepEqual(globalThis.__uplCaptured, []);
  return {
    used: e?.jobs_used ?? null,
    credits: Number((await q('SELECT credits_remaining FROM v_credit_balance WHERE user_id = $1'))[0]?.credits_remaining ?? 0),
    onSong: rows.filter((r) => r.songs).length,
    onCredit: rows.filter((r) => r.credits).length,
  };
}
const paidBy = async (jobId) => (await admin.query('SELECT 1 FROM credit_consumption WHERE job_id = $1', [jobId])).rowCount ? 'credit' : 'song';

// 29B row 4: Account (GET /api/entitlements -> getEntitlementSnapshot) read "0 of 5" for up to 30 s
// after the first song, because the snapshot it had just cached was never dropped.
T('29B row 4: right after a song starts, the next read has the new count; another account\'s snapshot is kept', async () => {
  const other = await user({ used: 2 });
  const id = await user();
  ent._resetEntitlementCacheForTests();
  assert.equal((await ent.getEntitlementSnapshot(other)).jobs_used, 2);
  assert.equal((await ent.getEntitlementSnapshot(id)).jobs_used, 0, 'Account was open before the song');
  assert.equal((await upload({ fresh: false })).status, 201);
  assert.equal((await ent.getEntitlementSnapshot(id)).jobs_used, 1, 'an upload: counted at once, not 30 s later');
  assert.equal((await link({ fresh: false })).status, 201);
  assert.equal((await ent.getEntitlementSnapshot(id)).jobs_used, 2, 'a link: counted at once');
  // The other account's row moves behind its cached snapshot: that snapshot was not dropped.
  await admin.query('UPDATE entitlements SET jobs_used = 4 WHERE user_id = $1', [other]);
  assert.equal((await ent.getEntitlementSnapshot(other)).jobs_used, 2, "only the caller's snapshot is dropped");
  assert.equal((await ledger(id)).used, 2);
});

T('29B row 4: an upload refused in the tx, or answered again for the same id (200), keeps the snapshot', async () => {
  const id = await user(); const used = async () => (await ent.getEntitlementSnapshot(id)).jobs_used;
  const setUsed = (n) => admin.query('UPDATE entitlements SET jobs_used = $2 WHERE user_id = $1', [id, n]);
  ent._resetEntitlementCacheForTests(); assert.equal(await used(), 0);
  await setUsed(await quotaOf('free')); // the row moves behind the snapshot: the gates pass on it, the tx refuses
  const refused = await upload({ fresh: false });
  assert.deepEqual([refused.status, refused.body], [402, { error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED', message: ent.FREE_QUOTA_EXHAUSTED_MESSAGE }]);
  assert.equal(await used(), 0, 'a refusal spends nothing and drops nothing');
  await setUsed(0); const jobId = randomUUID(); const body = { jobId, uploadKey: `${jobId}/_input.mp3` };
  assert.equal((await post(jobs, body)).status, 201); assert.equal(await used(), 1); await setUsed(3);
  assert.equal((await post(jobs, body)).status, 200);
  assert.equal(await used(), 1, 'the same upload again spends nothing and drops nothing');
});

T('a new Free account with no credits uploads, and the song is counted (also before it has a row)', async () => {
  await user();
  assert.equal((await presign()).status, 200);
  assert.equal((await upload()).status, 201);
  assert.deepEqual(await ledger(), { used: 1, credits: 0, onSong: 1, onCredit: 0 });
  await user({ used: null });
  assert.equal((await upload()).status, 201);
  assert.deepEqual(await ledger(), { used: 1, credits: 0, onSong: 1, onCredit: 0 });
});

T('six uploads at once with two songs left: two start, four are refused, the limit holds', async () => {
  const quota = await quotaOf('free');
  await user({ used: quota - 2 });
  const rs = await atOnce(...Array(6).fill(upload));
  assert.deepEqual(statuses(rs), [201, 201, 402, 402, 402, 402]);
  for (const r of rs.filter((x) => x.status === 402)) assert.equal(r.body.error_code, 'FREE_MONTHLY_QUOTA_EXHAUSTED');
  assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 2, onCredit: 0 });
});

T('links and uploads at once share one count; only an upload can take the credit', async () => {
  const quota = await quotaOf('free');
  for (let i = 0; i < 4; i++) {
    await user({ used: quota - 2, credits: 1 });
    const rs = await atOnce(link, upload, link, upload, upload, link);
    assert.deepEqual(statuses(rs), [201, 201, 201, 402, 402, 402]);
    assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 2, onCredit: 1 });
    for (const r of rs.filter((x) => x.status === 201 && x.kind === 'link')) assert.equal(await paidBy(r.jobId), 'song');
  }
});

T('a credit holder: monthly songs first, then credits one by one, then the refusal; a link never takes a credit', async () => {
  const quota = await quotaOf('free');
  await user({ used: quota - 1, credits: 2 });
  const a = await upload();
  assert.deepEqual([a.status, await paidBy(a.jobId)], [201, 'song']);
  assert.deepEqual(await ledger(), { used: quota, credits: 2, onSong: 1, onCredit: 0 });
  const l = await link();
  assert.equal(l.status, 402);
  assert.equal(l.body.message, "You've used all your free songs this month. Your credits still work: upload the audio file instead.");
  assert.equal((await presign()).status, 200);
  for (const left of [1, 0]) {
    const r = await upload();
    assert.deepEqual([r.status, await paidBy(r.jobId)], [201, 'credit']);
    assert.equal((await ledger()).credits, left);
  }
  assert.equal((await upload()).status, 402);
  assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 1, onCredit: 2 });
});

T('four uploads at once for the last credit: one starts, the others are told about the month', async () => {
  const quota = await quotaOf('free');
  await user({ used: quota, credits: 1 });
  const rs = await atOnce(...Array(4).fill(upload));
  assert.deepEqual(statuses(rs), [201, 402, 402, 402]);
  // A loser refused in the tx gets the short body. Since 29B row 4 the winner's commit drops the
  // 30 s snapshot, so a loser still at the gates re-reads it and gets the body any later upload gets.
  const later = (await upload()).body;
  assert.equal(later.error_code, 'FREE_MONTHLY_QUOTA_EXHAUSTED');
  for (const r of rs.filter((x) => x.status === 402)) {
    const inTx = { error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED', message: ent.FREE_QUOTA_EXHAUSTED_MESSAGE };
    assert.ok([JSON.stringify(inTx), JSON.stringify(later)].includes(JSON.stringify(r.body)), JSON.stringify(r.body));
  }
  assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 0, onCredit: 1 });
});

T('no songs and no credits: the upload, its presign and a link get the same answer, with the reset date', async () => {
  await user({ used: await quotaOf('free') });
  const [u, p, l] = [await upload(), await presign(), await link()];
  assert.deepEqual([u.status, p.status, l.status], [402, 402, 402]);
  assert.equal(l.body.resets_at, month().end);
  assert.deepEqual(u.body, l.body);
  assert.deepEqual(p.body, l.body);
  assert.deepEqual(await ledger(), { used: await quotaOf('free'), credits: 0, onSong: 0, onCredit: 0 });
});

T('the month edge: refused at the last instant of December, a fresh song on the 1st, credits untouched', async () => {
  const quota = await quotaOf('free');
  const dec = { start: `2026-12-01${Z}`, end: `2027-01-01${Z}` };
  setClock('2026-12-31T23:59:59.999Z');
  const none = await user({ used: quota, period: dec });
  assert.equal((await upload({ fresh: true })).body.resets_at, dec.end);
  setClock(dec.end);
  assert.equal((await upload({ fresh: false })).status, 201, 'the snapshot read in December does not refuse January');
  assert.deepEqual(await ledger(none), { used: 1, credits: 0, onSong: 1, onCredit: 0 });

  setClock('2026-12-31T23:59:59.999Z');
  const holder = await user({ used: quota, credits: 2, period: dec });
  const a = await upload();
  setClock(dec.end);
  const b = await upload();
  assert.deepEqual([await paidBy(a.jobId), await paidBy(b.jobId)], ['credit', 'song']);
  assert.deepEqual(await ledger(holder), { used: 1, credits: 1, onSong: 1, onCredit: 1 });
});

T('Pro and Studio: a plan song, never a credit, and the plan refusal at the limit', async () => {
  for (const plan of ['pro', 'studio']) {
    const quota = await quotaOf(plan);
    await user({ plan, used: quota - 1, credits: 1, sub: { kind: 'sub', ...month() } });
    assert.equal((await upload()).status, 201);
    const r = await upload();
    assert.deepEqual([r.status, r.body.error_code, 'resets_at' in r.body], [402, 'ENTITLEMENT_UNAVAILABLE', false]);
    assert.deepEqual(await ledger(), { used: quota, credits: 1, onSong: 1, onCredit: 0 });
  }
});

T('a comped plan spends its own month; once the comp ends, Free songs come first, then credits', async () => {
  const comp = { start: `2026-01-20${Z}`, end: `2027-01-20${Z}` };
  const [studio, free] = [await quotaOf('studio'), await quotaOf('free')];
  setClock('2027-01-05T00:00:00Z');
  const id = await user({ plan: 'studio', used: studio, credits: 1, period: comp, sub: { kind: 'comp', ...comp } });
  assert.equal((await upload()).status, 201, 'last month’s count is over');
  assert.deepEqual(await ledger(), { used: 1, credits: 1, onSong: 1, onCredit: 0 });
  setClock(comp.end);
  const first = await upload();
  assert.equal(await paidBy(first.jobId), 'song');
  assert.equal((await ledger()).used, 1, 'a fresh Free count');
  await admin.query('UPDATE entitlements SET jobs_used = $2 WHERE user_id = $1', [id, free]);
  const next = await upload();
  assert.equal(await paidBy(next.jobId), 'credit');
  assert.equal((await upload()).status, 402);
  assert.deepEqual(await ledger(), { used: free, credits: 0, onSong: 2, onCredit: 1 });
});

// ---- Give-back: the worker's two statements, as it runs them on every failed job. --------------
const PY = readFileSync(join(WEB, '../worker/src/worker/job_failure.py'), 'utf8');
const pySql = (name) => PY.match(new RegExp(`^${name} = f?"""([\\s\\S]*?)"""`, 'm'))[1];
const OURS = ['SEPARATION_FAILED', 'UPLOAD_FAILED', 'INTERNAL_ERROR', 'FETCH_PROXY_FAILED'];
const runPy = (sql, jobId) => {
  const vals = { provider: 'worker_job_failed', job_id: jobId, our_fault_codes: OURS, never_refunded_codes: ['UPLOAD_TOO_LONG'] };
  const params = [];
  const text = sql.replace(/%\((\w+)\)s/g, (_, k) => {
    params.push(vals[k]);
    return `$${params.length}${Array.isArray(vals[k]) ? '::text[]' : k === 'job_id' ? '::uuid' : ''}`;
  });
  return admin.query(text, params);
};
async function fail(jobId, code, { separated = false } = {}) {
  await admin.query(`UPDATE jobs SET status = 'failed', error_code = $2, replicate_prediction_id = $3 WHERE id = $1`,
    [jobId, code, separated ? 'pred' : null]);
  const restore = pySql('RESTORE_SQL').replace('{PRE_SEPARATION_UPLOAD_SQL}', pySql('PRE_SEPARATION_UPLOAD_SQL'));
  // Every failure path at once, twice over.
  await Promise.all(Array(4).fill(0).flatMap(() => [runPy(pySql('REFUND_SQL'), jobId), runPy(restore, jobId)]));
}

T('a failed upload gives back what paid for it, once: the song or the credit, never both', async () => {
  const quota = await quotaOf('free');
  for (const code of ['INTERNAL_ERROR', 'UPLOAD_INVALID']) {
    await user({ used: quota - 1, credits: 1 });
    const [a, b] = [await upload(), await upload()];
    assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 1, onCredit: 1 });
    await fail(a.jobId, code);
    assert.deepEqual(await ledger(), { used: quota - 1, credits: 0, onSong: 1, onCredit: 1 }, `${code}: the song only`);
    await fail(b.jobId, code);
    assert.deepEqual(await ledger(), { used: quota - 1, credits: 1, onSong: 1, onCredit: 1 }, `${code}: the credit only`);
    const again = await upload();
    assert.deepEqual([again.status, await paidBy(again.jobId)], [201, 'song'], 'the song given back is spent first');
  }
  await user({ used: quota - 1, credits: 1 });
  for (const r of [await upload(), await upload()]) await fail(r.jobId, 'EXTRACTION_FAILED', { separated: true });
  assert.deepEqual(await ledger(), { used: quota, credits: 0, onSong: 1, onCredit: 1 }, 'not our fault, after separation: nothing back');
});

T('the free upload added for a blocked link still works: after the month, once, and given back if it fails', async () => {
  const quota = await quotaOf('free');
  const id = await user({ used: quota - 1 });
  await grant(id, 'worker_link_failed');
  assert.equal(await paidBy((await upload()).jobId), 'song');
  const r = await upload();
  assert.deepEqual([r.status, await paidBy(r.jobId)], [201, 'credit']);
  assert.equal((await upload()).status, 402);
  await fail(r.jobId, 'SEPARATION_FAILED');
  assert.deepEqual(await ledger(), { used: quota, credits: 1, onSong: 1, onCredit: 1 });
});

T('signed out: refused before anything is written', async () => {
  me = null;
  assert.equal((await presign()).status, 401);
  const r = await upload();
  assert.equal(r.status, 401);
  assert.equal((await admin.query('SELECT 1 FROM jobs WHERE id = $1', [r.jobId])).rowCount, 0);
});
