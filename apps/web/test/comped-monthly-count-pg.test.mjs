// Comped (free-of-charge) plans count songs by calendar month. Real Postgres, real
// entitlements.ts and rate-limit.ts, connected as a role that inherits stemloops_app.
//
// A comped plan is a hand-written subscriptions row (provider 'stripe', id 'comp_...') that is one
// year long, and its entitlements row was written with the same year. Pinned here: the count is the
// month's, the plan lasts until the comp ends, every reader agrees before the first song of the
// month, and nobody else's row is read or rolled differently.
//
// THE CLOCK. Month edges need a settable now(). Each connection puts the schema comped_clock ahead
// of pg_catalog, so now() in the code's own SQL is comped_clock.now(): the `comped.at` setting, else
// the real clock. Date.now() is set to the same instant.
//
// Skipped without DATABASE_URL; refused for a non-local host (it writes auth.users).

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { usageLine } from '../src/lib/account-usage.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const URL_ = process.env.DATABASE_URL;
const LOCAL = !!URL_ && /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
const skip = !URL_ ? 'DATABASE_URL not set' : !LOCAL ? 'refusing a non-local DATABASE_URL' : false;
const EMAIL_PREFIX = 'test-comped-count-';
const APP_ROLE = 'comped_count_test_app';
const APP_PW = 'comped_count_test_pw';

const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const dbStub = dataUrl('export const db = globalThis.__compedDb;');
const T = (name, fn) => test(name, { skip, timeout: 30000 }, fn);

let admin; let pool; let ent; let rate;
let at = null; // the instant both clocks show; null = the real one
const realNow = Date.now;
const setClock = (iso) => { at = iso; Date.now = iso ? () => Date.parse(iso) : realNow; ent._resetEntitlementCacheForTests(); };

/** A client whose now() is `when` (default: the current clock). */
async function connect(when = at) {
  const c = await pool.connect();
  await c.query(`SELECT set_config('comped.at', $1, false)`, [when ?? '']);
  return c;
}
async function withClient(fn) { const c = await connect(); try { return await fn(c); } finally { c.release(); } }
async function tx(fn) {
  return withClient(async (c) => {
    await c.query('BEGIN');
    try { const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK'); throw e; }
  });
}

async function cleanup() {
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await admin.query(`DELETE FROM jobs WHERE user_id IN ${like}`);
  await admin.query(`DELETE FROM subscriptions WHERE user_id IN ${like}`);
  await admin.query(`DELETE FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await admin.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
}

before(async () => {
  if (skip) return;
  const pg = await import('pg');
  const Pool = pg.default?.Pool ?? pg.Pool;
  admin = new Pool({ connectionString: URL_, max: 3, options: '-c timezone=UTC' });
  await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PW}' IN ROLE stemloops_app;
      END IF;
    END $$`);
  await admin.query(`CREATE SCHEMA IF NOT EXISTS comped_clock`);
  await admin.query(`CREATE OR REPLACE FUNCTION comped_clock.now() RETURNS timestamptz LANGUAGE sql STABLE AS
    $$ SELECT coalesce(nullif(current_setting('comped.at', true), '')::timestamptz, pg_catalog.now()) $$`);
  await admin.query(`GRANT USAGE ON SCHEMA comped_clock TO ${APP_ROLE}`);
  const u = new URL(URL_); u.username = APP_ROLE; u.password = APP_PW;
  pool = new Pool({ connectionString: u.toString(), max: 12, options: '-c timezone=UTC -c search_path=comped_clock,public,pg_catalog' });
  globalThis.__compedDb = { query: (t, p) => withClient((c) => c.query(t, p)), tx };
  const entUrl = dataUrl(toJs(read('src/lib/billing/entitlements.ts')).replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`));
  ent = await import(entUrl);
  rate = await import(dataUrl(toJs(read('src/lib/billing/rate-limit.ts'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]\.\/entitlements['"]/g, `from '${entUrl}'`)));
  await cleanup();
});
afterEach(() => { if (!skip) setClock(null); });
after(async () => {
  if (skip) return;
  await cleanup();
  await pool.end();
  await admin.query('DROP SCHEMA comped_clock CASCADE');
  // A role belongs to the whole server: leave it only while another database there still uses it.
  await admin.query(`DROP ROLE ${APP_ROLE}`).catch((e) => { if (e.code !== '2BP01') throw e; });
  await admin.end();
});

/** A user with an entitlements row and the given subscriptions. */
async function user({ plan = 'studio', start, end, used = 0, subs = [] }) {
  const id = randomUUID();
  await admin.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id}@example.test`]);
  await admin.query(
    `INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id) DO UPDATE SET plan_code = EXCLUDED.plan_code, period_start = EXCLUDED.period_start,
       period_end = EXCLUDED.period_end, jobs_used = EXCLUDED.jobs_used`, [id, plan, start, end, used]);
  for (const s of subs) await sub(id, s);
  return id;
}
const sub = (id, { kind = 'comp', provider = 'stripe', status = 'active', start, end, plan = 'studio' }) => admin.query(
  `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan_code, status, current_period_start, current_period_end)
   VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, provider, `${kind}_${randomUUID()}`, plan, status, start, end]);

const iso = (d) => new Date(d).toISOString();
const row = async (id) => {
  const r = (await admin.query('SELECT plan_code, period_start, period_end, jobs_used FROM entitlements WHERE user_id = $1', [id])).rows[0];
  return { plan: r.plan_code, start: iso(r.period_start), end: iso(r.period_end), used: r.jobs_used };
};
/** What GET /api/entitlements would send (the route returns the snapshot as JSON). */
const view = async (id) => {
  ent.invalidateEntitlement(id);
  const s = JSON.parse(JSON.stringify(await ent.getEntitlementSnapshot(id)));
  return { plan: s.plan_code, start: s.period_start, end: s.period_end, used: s.jobs_used };
};
/** One paid song's metering, as the jobs-insert transactions run it. */
const song = (id) => tx(async (c) => { await rate.rollPeriodIfStale(c, id); await rate.bumpJobsUsed(c, id); });
const refused = (action, id) => ent.enforceEntitlement(action, id).then(() => false, (e) => e.code);
const quotaOf = async (plan) => (await admin.query('SELECT monthly_job_quota AS q FROM plans WHERE code = $1', [plan])).rows[0].q;

const Z = 'T00:00:00.000Z';
const NOV15 = { start: `2026-11-15${Z}`, end: `2027-11-15${Z}` };
const DEC19 = { start: `2026-12-19${Z}`, end: `2027-12-19${Z}` };
const DEC1 = `2026-12-01${Z}`; const JAN1 = `2027-01-01${Z}`; const FEB1 = `2027-02-01${Z}`;

T('a year-long comped row begun before this month reads 0 used, resets on the 1st, in every reader, before any song', async () => {
  setClock('2026-12-23T12:00:00Z');
  const quota = await quotaOf('studio');
  const id = await user({ ...NOV15, used: quota, subs: [NOV15] });
  assert.deepEqual(await view(id), { plan: 'studio', start: DEC1, end: JAN1, used: 0 });
  assert.equal(await rate.checkMonthlyQuota(id), null);
  for (const a of ['start_job_upload', 'start_job_youtube', 'export_stems']) assert.equal(await refused(a, id), false, a);
  const v = await view(id);
  assert.equal(usageLine(v.used, quota, v.end, { planCode: v.plan, timeZone: 'UTC' }),
    `0 of ${quota} monthly songs used · resets Jan 1, 2027`, 'the account page line');
  assert.deepEqual(await row(id), { plan: 'studio', ...NOV15, used: quota }, 'reading writes nothing');
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', start: DEC1, end: JAN1, used: 1 });
  assert.deepEqual(await view(id), { plan: 'studio', start: DEC1, end: JAN1, used: 1 });
});

T('the same limit: at the plan quota this month every gate refuses, with the 1st as the reset date', async () => {
  setClock('2026-12-23T12:00:00Z');
  const quota = await quotaOf('studio');
  const id = await user({ start: DEC1, end: JAN1, used: quota, subs: [NOV15] });
  assert.equal(await refused('start_job_upload', id), 'ENTITLEMENT_UNAVAILABLE');
  assert.equal(await refused('start_job_youtube', id), 'ENTITLEMENT_UNAVAILABLE');
  assert.equal(iso((await rate.checkMonthlyQuota(id)).resets_at), JAN1);
});

T('a comped plan that began this month keeps its count, shows the 1st (not next year), then starts again on the 1st', async () => {
  setClock('2026-12-23T12:00:00Z');
  const id = await user({ ...DEC19, used: 7, subs: [DEC19] });
  assert.deepEqual(await view(id), { plan: 'studio', start: DEC19.start, end: JAN1, used: 7 });
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', ...DEC19, used: 8 }, 'counted, not rolled');
  setClock('2026-12-31T23:59:59.999Z');
  assert.equal((await view(id)).used, 8, 'last instant of December');
  setClock(JAN1);
  assert.deepEqual(await view(id), { plan: 'studio', start: JAN1, end: FEB1, used: 0 }, 'first instant of January');
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', start: JAN1, end: FEB1, used: 1 });
});

T('the trap: a rolled comped row keeps its plan when the month ends, also after months with no song', async () => {
  const id = await user({ start: DEC1, end: JAN1, used: 9, subs: [NOV15] });
  setClock('2026-12-31T23:59:59.999Z');
  assert.deepEqual(await view(id), { plan: 'studio', start: DEC1, end: JAN1, used: 9 });
  setClock(JAN1);
  assert.deepEqual(await view(id), { plan: 'studio', start: JAN1, end: FEB1, used: 0 });
  assert.equal(await refused('export_stems', id), false);
  setClock('2027-04-10T00:00:00Z');
  assert.deepEqual(await view(id), { plan: 'studio', start: `2027-04-01${Z}`, end: `2027-05-01${Z}`, used: 0 });
});

T('month start is the edge: a row starting exactly on the 1st is this month, one microsecond earlier is not', async () => {
  setClock('2026-12-23T12:00:00Z');
  const on = await user({ start: DEC1, end: NOV15.end, used: 5, subs: [NOV15] });
  const before_ = await user({ start: '2026-11-30T23:59:59.999999Z', end: NOV15.end, used: 5, subs: [NOV15] });
  assert.equal((await view(on)).used, 5);
  assert.equal((await view(before_)).used, 0);
  await song(on); await song(before_);
  assert.equal((await row(on)).used, 6);
  assert.equal((await row(before_)).used, 1);
});

T('a comp that ends mid-month: paid until that instant, then Free with a fresh Free count', async () => {
  const comp = { start: `2026-01-20${Z}`, end: `2027-01-20${Z}` };
  setClock('2027-01-05T00:00:00Z');
  const id = await user({ ...comp, used: 90, subs: [comp] });
  assert.deepEqual(await view(id), { plan: 'studio', start: JAN1, end: comp.end, used: 0 }, 'the count ends with the comp');
  for (let i = 0; i < 6; i++) await song(id); // more than Free's whole month
  assert.deepEqual(await row(id), { plan: 'studio', start: JAN1, end: comp.end, used: 6 });
  setClock('2027-01-19T23:59:59.999Z');
  assert.equal((await view(id)).plan, 'studio');
  setClock(comp.end);
  assert.equal((await view(id)).plan, 'free', 'the end instant itself is Free');
  assert.equal(await refused('export_stems', id), 'ENTITLEMENT_UNAVAILABLE');
  assert.equal(await rate.checkMonthlyQuota(id), null, 'the comped songs do not use up the Free month');
  await tx(async (c) => { await rate.rollPeriodIfStale(c, id); await rate.bumpJobsUsedWithinQuota(c, id, 5); });
  assert.deepEqual(await row(id), { plan: 'studio', start: JAN1, end: FEB1, used: 1 });
  assert.deepEqual(await view(id), { plan: 'free', start: JAN1, end: FEB1, used: 1 },
    'still Free after the roll, though the comped row still says active');
  setClock(FEB1);
  assert.deepEqual(await view(id), { plan: 'free', start: FEB1, end: `2027-03-01${Z}`, used: 0 });
});

T('the shipped shape: a year row whose year and comp end together goes Free, and a song does not bring the plan back', async () => {
  const id = await user({ ...NOV15, used: 139, subs: [NOV15] });
  setClock(NOV15.end);
  assert.deepEqual(await view(id), { plan: 'free', start: `2027-11-01${Z}`, end: `2027-12-01${Z}`, used: 0 });
  await song(id);
  assert.deepEqual(await view(id), { plan: 'free', start: `2027-11-01${Z}`, end: `2027-12-01${Z}`, used: 1 });
});

T('a renewed comp (the ended first-year row still says active) is paid until the later end', async () => {
  setClock('2027-02-10T12:00:00.000Z');
  const id = await user({ plan: 'studio', start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', used: 3, subs: [
    { start: '2026-01-15T00:00:00.000Z', end: '2027-01-15T00:00:00.000Z' },
    { start: '2027-01-15T00:00:00.000Z', end: '2028-01-15T00:00:00.000Z' },
  ] });
  assert.deepEqual(await view(id), { plan: 'studio', start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', used: 3 });
});

T('a comp cut short while its year row runs on is Free with a fresh count, and a song rolls the row', async () => {
  setClock('2027-02-10T12:00:00.000Z');
  const id = await user({ plan: 'studio', start: '2026-06-15T00:00:00.000Z', end: '2027-06-15T00:00:00.000Z', used: 139, subs: [
    { start: '2026-06-15T00:00:00.000Z', end: '2027-01-20T00:00:00.000Z' },
  ] });
  assert.deepEqual(await view(id), { plan: 'free', start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', used: 0 });
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', used: 1 });
});

T('two songs at the roll: one roll, both counted (the second waits for the first)', async () => {
  setClock('2026-12-23T12:00:00Z');
  const id = await user({ ...NOV15, used: 139, subs: [NOV15] });
  const a = await connect(); const b = await connect();
  try {
    await a.query('BEGIN'); await b.query('BEGIN');
    await rate.rollPeriodIfStale(a, id);
    let done = false;
    const second = rate.rollPeriodIfStale(b, id).then(() => { done = true; });
    await rate.bumpJobsUsed(a, id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(done, false, 'the second roll waits');
    await a.query('COMMIT');
    await second;
    await rate.bumpJobsUsed(b, id);
    await b.query('COMMIT');
  } finally { a.release(); b.release(); }
  assert.deepEqual(await row(id), { plan: 'studio', start: DEC1, end: JAN1, used: 2 });

  const many = await user({ ...NOV15, used: 139, subs: [NOV15] });
  await Promise.all(Array.from({ length: 8 }, () => song(many)));
  assert.equal((await row(many)).used, 8);
});

T('a song whose transaction began in December does not undo the January roll', async () => {
  const id = await user({ start: DEC1, end: JAN1, used: 9, subs: [NOV15] });
  setClock(JAN1);
  await song(id);
  setClock('2026-12-31T23:59:59.999Z');
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', start: JAN1, end: FEB1, used: 2 });
});

T('a failed song made after the roll is given back once, in the month', async () => {
  const year = { start: iso(realNow() - 40 * 86400000), end: iso(realNow() + 300 * 86400000) }; // the SQL function uses the real clock
  const id = await user({ ...year, used: 139, subs: [year] });
  const jid = randomUUID();
  await tx(async (c) => {
    await c.query(
      `INSERT INTO jobs (id, input_kind, upload_r2_key, requested_stems, loop_length_bars, status, client_ip_hash, client_fingerprint, user_id)
       VALUES ($1, 'upload', $2, ARRAY['drums'], 4, 'queued', 'comped-count', '', $3)`, [jid, `${jid}/_input.mp3`, id]);
    await rate.rollPeriodIfStale(c, id);
    await rate.bumpJobsUsed(c, id);
    await rate.recordAllowanceDebit(c, id, jid, { trialSong: false });
  });
  assert.equal((await row(id)).used, 1);
  await admin.query(`UPDATE jobs SET status = 'failed', error_code = 'INTERNAL_ERROR' WHERE id = $1`, [jid]);
  const give = () => admin.query(`SELECT allowance_restored FROM restore_job_allowance($1, ARRAY['INTERNAL_ERROR'])`, [jid]);
  assert.deepEqual((await give()).rows, [{ allowance_restored: true }]);
  assert.deepEqual((await give()).rows, []);
  assert.equal((await row(id)).used, 0);
});

// ---- Everyone else: the code before this change and the code after it, on the same rows. -------

const OLD_ROLL = `UPDATE entitlements
        SET jobs_used    = 0,
            period_start = date_trunc('month', now()),
            period_end   = date_trunc('month', now()) + interval '1 month'
      WHERE user_id = $1::uuid
        AND period_end <= now()`;
/** The plan, period and count the snapshot had before: the stored row, plan by effectivePlanCode. */
const oldView = async (id, s) => {
  const r = await row(id);
  return { ...r, plan: ent.effectivePlanCode({ planCode: r.plan, periodEnd: r.end, subStatus: s ? s.status ?? 'active' : null, subPeriodStart: s?.start ?? null, now: Date.now() }) };
};

T('not comped: read and rolled exactly as before', async () => {
  setClock('2026-12-23T12:00:00Z');
  const month = { start: `2026-11-25${Z}`, end: `2026-12-25${Z}` };
  const over = { start: `2026-11-20${Z}`, end: `2026-12-20${Z}` };
  const comp = (o = {}) => ({ ...NOV15, ...o });
  // [name, entitlements row, subscriptions]
  const cases = [
    ['real monthly subscriber, period begun last month', month, [{ kind: 'sub', ...month }]],
    ['real yearly period', NOV15, [{ kind: 'sub', ...NOV15 }]],
    ['real, renewal webhook late', over, [{ kind: 'sub', ...over }]],
    ['real, trialing', month, [{ kind: 'sub', status: 'trialing', ...month }]],
    ['real, past_due in grace', over, [{ kind: 'sub', status: 'past_due', start: `2026-12-20${Z}`, end: `2027-01-20${Z}` }]],
    ['real, canceled', month, [{ kind: 'sub', status: 'canceled', ...month }]],
    ['no subscription, paid row', NOV15, []],
    ['free, current', { start: DEC1, end: JAN1, plan: 'free' }, []],
    ['free, last month', { start: `2026-11-01${Z}`, end: DEC1, plan: 'free' }, []],
    ['id only resembles comp_ (compx...)', NOV15, [{ kind: 'compx', ...NOV15 }]],
    ['comp_ id at another provider', NOV15, [comp({ provider: 'paddle' })]],
    ['comped but canceled', NOV15, [comp({ status: 'canceled' })]],
    ['comped and a live real subscription', month, [comp(), { kind: 'sub', ...month }]],
    ['comped and a trialing real subscription', month, [comp(), { kind: 'sub', status: 'trialing', ...month }]],
    ['comped and a past_due real subscription', month, [comp(), { kind: 'sub', status: 'past_due', ...month }]],
    ['a live real subscription after an ended comp', month, [{ kind: 'sub', ...month }, comp(over)]],
  ];
  for (const [name, e, subs] of cases) {
    const a = await user({ ...e, used: 4, subs });
    const b = await user({ ...e, used: 4 });
    assert.deepEqual(await view(a), await oldView(a, subs[0]), `${name}: read`);
    await tx((c) => rate.rollPeriodIfStale(c, a));
    await tx((c) => c.query(OLD_ROLL, [b]));
    assert.deepEqual(await row(a), await row(b), `${name}: rolled`);
  }
});

T('a comped plan beside a dead real subscription is still comped', async () => {
  setClock('2026-12-23T12:00:00Z');
  for (const status of ['canceled', 'paused', 'incomplete']) {
    const id = await user({ ...NOV15, used: 4, subs: [NOV15, { kind: 'sub', status, start: `2026-06-01${Z}`, end: `2028-01-01${Z}` }] });
    assert.deepEqual(await view(id), { plan: 'studio', start: DEC1, end: JAN1, used: 0 }, status);
  }
});

T("another user's comp changes nothing for this one", async () => {
  setClock('2026-12-23T12:00:00Z');
  await user({ ...NOV15, used: 4, subs: [NOV15] });
  const id = await user({ ...NOV15, used: 4, subs: [{ kind: 'sub', ...NOV15 }] });
  await song(id);
  assert.deepEqual(await row(id), { plan: 'studio', ...NOV15, used: 5 });
});

T('an ended comp beside a real past_due subscription changes nothing: grace for 7 days, then Free', async () => {
  const real = { kind: 'sub', status: 'past_due', plan: 'pro', start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z' };
  const oldComp = { start: '2026-01-15T00:00:00.000Z', end: '2027-01-15T00:00:00.000Z' };
  // [clock, stored entitlements period, plan]: inside the grace (row not advanced), and after it (row advanced by the renewal event).
  for (const [clock, start, end, plan] of [
    ['2027-02-02T12:00:00.000Z', '2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z', 'pro'],
    ['2027-02-10T12:00:00.000Z', '2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z', 'free'],
  ]) {
    setClock(clock);
    const plain = await user({ plan: 'pro', start, end, used: 3, subs: [real] });
    const exComp = await user({ plan: 'pro', start, end, used: 3, subs: [oldComp, real] });
    assert.deepEqual(await view(plain), { plan, start, end, used: 3 }, `no comp, ${clock}`);
    assert.deepEqual(await view(exComp), await view(plain), `ended comp beside it, ${clock}`);
  }
});
