// #667: GET /api/entitlements and the account page showed the stored
// jobs_used and a past period_end after the month rolled.
//
// DISPLAY-ONLY fix: presentEntitlementSnapshot(snap, now) (pure, exported from
// entitlements.ts) reports an unspent allowance in the CURRENT UTC calendar
// month when the stored period is stale. It is applied ONLY by the route and
// the account page. readSnapshot()/getEntitlementSnapshot() and therefore the
// gates (enforceEntitlement, checkMonthlyQuota) see the raw stored values,
// exactly as on v3/main.
//
// Deterministic: the presenter takes `now` as an argument. Gate tests use the
// real clock with dates far from it (2020 / 2999) or offsets computed from it.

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
const USER = '11111111-1111-1111-1111-111111111111';

// Quotas per migration 034: free 5, pro 50, studio 150.
const PLANS = {
  free: { code: 'free', monthly_job_quota: 5, services: ['youtube'], export_stems: false, export_wav24: false },
  pro: { code: 'pro', monthly_job_quota: 50, services: ['youtube', 'upload'], export_stems: true, export_wav24: false },
  studio: { code: 'studio', monthly_job_quota: 150, services: ['youtube', 'upload'], export_stems: true, export_wav24: true },
};

let seq = 0;
async function load(entRow, { credits = 0, trial = null } = {}) {
  const key = `__stale_${++seq}`;
  globalThis[key] = { writes: 0 };
  const stub = dataUrl(`
    export const db = { query: async (sql, p) => {
      const s = globalThis[${JSON.stringify(key)}];
      if (!/^\\s*SELECT/i.test(sql)) { s.writes++; throw new Error('unexpected write ' + sql); }
      if (/FROM entitlements/.test(sql)) return { rows: ${JSON.stringify(entRow)} ? [${JSON.stringify(entRow)}] : [] };
      if (/v_credit_balance/.test(sql)) return { rows: [{ credits_remaining: ${credits} }] };
      if (/trial_grants/.test(sql)) return { rows: ${JSON.stringify(trial)} ? [${JSON.stringify(trial)}] : [] };
      if (/FROM plans/.test(sql)) return { rows: [${JSON.stringify(PLANS)}[p[0]]] };
      throw new Error('unexpected sql ' + sql);
    } };
  `);
  const entJs = toJs(readFileSync(join(WEB, 'src/lib/billing/entitlements.ts'), 'utf8'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${stub}'`);
  const entUrl = dataUrl(entJs) + '#' + Math.random();
  const mod = await import(entUrl);
  const rlJs = toJs(readFileSync(join(WEB, 'src/lib/billing/rate-limit.ts'), 'utf8'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${stub}'`)
    .replace(/from ['"]\.\/entitlements['"]/g, `from '${entUrl}'`);
  const rl = await import(dataUrl(rlJs) + '#' + Math.random());
  mod._resetEntitlementCacheForTests();
  return { mod, rl, ctx: globalThis[key], entUrl };
}

const row = (over = {}) => ({
  plan_code: 'free',
  period_start: '2026-10-01T00:00:00.000Z',
  period_end: '2026-11-01T00:00:00.000Z',
  jobs_used: 5,
  sub_status: null,
  sub_period_start: null,
  ...over,
});
const snapOf = (over = {}) => ({
  plan_code: 'free',
  period_start: '2026-10-01T00:00:00.000Z',
  period_end: '2026-11-01T00:00:00.000Z',
  jobs_used: 5,
  jobs_quota: 5,
  services: ['youtube'],
  export: { stems: false, wav24: false },
  credits_remaining: 0,
  trial_songs_remaining: null,
  ...over,
});
const at = (iso) => Date.parse(iso);
const STALE = { period_start: '2020-01-01T00:00:00.000Z', period_end: '2020-02-01T00:00:00.000Z' };
const FUTURE = { period_start: '2999-01-01T00:00:00.000Z', period_end: '2999-02-01T00:00:00.000Z' };

// A past_due-in-grace Pro user at 50/50: the webhook leaves the entitlements
// row untouched on past_due, so period_end is stale for the whole grace window.
function pastDueGraceRow(over = {}) {
  const now = Date.now();
  return row({
    plan_code: 'pro',
    period_start: new Date(now - 32 * 86400000).toISOString(),
    period_end: new Date(now - 86400000).toISOString(),
    jobs_used: 50,
    sub_status: 'past_due',
    sub_period_start: new Date(now - 2 * 86400000).toISOString(),
    ...over,
  });
}

// ---- presenter: pure function ----------------------------------------------

const { mod: P } = await load(null);
const present = (over, now) => P.presentEntitlementSnapshot(snapOf(over), now);

test('stale period: reports 0 used and the current calendar month', () => {
  const s = present({}, at('2026-11-15T12:34:56.789Z'));
  assert.equal(s.jobs_used, 0);
  assert.equal(s.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(s.period_end, '2026-12-01T00:00:00.000Z');
  assert.equal(s.jobs_quota, 5);
});

test('stale period: period_end exactly equal to now counts as stale (end <= now)', () => {
  const s = present({}, at('2026-11-01T00:00:00.000Z'));
  assert.equal(s.jobs_used, 0);
  assert.equal(s.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(s.period_end, '2026-12-01T00:00:00.000Z');
});

test('current period: one ms before period_end is NOT stale, same object returned', () => {
  const input = snapOf();
  const s = P.presentEntitlementSnapshot(input, at('2026-10-31T23:59:59.999Z'));
  assert.equal(s, input);
  assert.equal(s.jobs_used, 5);
  assert.equal(s.period_end, '2026-11-01T00:00:00.000Z');
});

test('null period (no entitlements row): unchanged', () => {
  const s = present({ period_start: null, period_end: null, jobs_used: 0 }, at('2026-11-15T00:00:00.000Z'));
  assert.equal(s.jobs_used, 0);
  assert.equal(s.period_start, null);
  assert.equal(s.period_end, null);
});

test('unparseable period_end is not stale: stored values pass through', () => {
  const s = present({ period_start: 'x', period_end: 'not-a-date', jobs_used: 3 }, at('2026-11-15T00:00:00.000Z'));
  assert.equal(s.jobs_used, 3);
  assert.equal(s.period_start, 'x');
  assert.equal(s.period_end, 'not-a-date');
});

test('presenter does not mutate its input and keeps every other field', () => {
  const input = Object.freeze(snapOf({ credits_remaining: 4, trial_songs_remaining: 2 }));
  const copy = structuredClone(input);
  const s = P.presentEntitlementSnapshot(input, at('2026-11-15T00:00:00.000Z'));
  assert.deepEqual(input, copy);
  assert.notEqual(s, input);
  const { period_start, period_end, jobs_used, ...rest } = s;
  const { period_start: _a, period_end: _b, jobs_used: _c, ...restIn } = input;
  assert.deepEqual(rest, restIn);
});

test('stale period with jobs_used already 0 still gets the rolled dates', () => {
  const s = present({ jobs_used: 0 }, at('2026-11-15T00:00:00.000Z'));
  assert.equal(s.jobs_used, 0);
  assert.equal(s.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(s.period_end, '2026-12-01T00:00:00.000Z');
});

test('zeroing and rolling apply to PAID plans too (pro 50/50, studio 150/150, past_due pro)', () => {
  const now = at('2026-11-15T00:00:00.000Z');
  for (const [plan_code, jobs_quota] of [['pro', 50], ['studio', 150]]) {
    const s = present({ plan_code, jobs_quota, jobs_used: jobs_quota }, now);
    assert.equal(s.jobs_used, 0, plan_code);
    assert.equal(s.period_start, '2026-11-01T00:00:00.000Z', plan_code);
    assert.equal(s.period_end, '2026-12-01T00:00:00.000Z', plan_code);
    assert.equal(s.jobs_quota, jobs_quota, plan_code);
  }
});

test('a non-stale paid period is untouched (50 of 50 stays 50)', () => {
  const s = present({ plan_code: 'pro', jobs_quota: 50, jobs_used: 50, ...FUTURE }, at('2026-11-15T00:00:00.000Z'));
  assert.equal(s.jobs_used, 50);
  assert.equal(s.period_end, '2999-02-01T00:00:00.000Z');
});

test('December rolls into January of the next year', () => {
  const s = present({ period_start: '2026-11-01T00:00:00.000Z', period_end: '2026-12-01T00:00:00.000Z' }, at('2026-12-31T23:59:59.999Z'));
  assert.equal(s.period_start, '2026-12-01T00:00:00.000Z');
  assert.equal(s.period_end, '2027-01-01T00:00:00.000Z');
});

test('first instant of January starts the new year period', () => {
  const s = present({ period_start: '2026-12-01T00:00:00.000Z', period_end: '2027-01-01T00:00:00.000Z' }, at('2027-01-01T00:00:00.000Z'));
  assert.equal(s.period_start, '2027-01-01T00:00:00.000Z');
  assert.equal(s.period_end, '2027-02-01T00:00:00.000Z');
});

test('month length does not matter (Jan 31 -> Feb 1, Feb 28 -> Mar 1 in a non-leap year)', () => {
  const jan = present({ period_end: '2027-01-01T00:00:00.000Z' }, at('2027-01-31T23:00:00.000Z'));
  assert.equal(jan.period_start, '2027-01-01T00:00:00.000Z');
  assert.equal(jan.period_end, '2027-02-01T00:00:00.000Z');
  const feb = present({ period_end: '2027-02-01T00:00:00.000Z' }, at('2027-02-28T23:00:00.000Z'));
  assert.equal(feb.period_start, '2027-02-01T00:00:00.000Z');
  assert.equal(feb.period_end, '2027-03-01T00:00:00.000Z');
});

test('UTC, not local time: 23:30 UTC on the last day is still that month', () => {
  const s = present({}, at('2026-11-30T23:30:00.000Z'));
  assert.equal(s.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(s.period_end, '2026-12-01T00:00:00.000Z');
});

test('the period is computed in UTC whatever the process time zone is', () => {
  const prev = process.env.TZ;
  try {
    for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      const s = present({ period_end: '2027-01-01T00:00:00.000Z' }, at('2027-01-01T00:00:00.000Z'));
      assert.equal(s.period_start, '2027-01-01T00:00:00.000Z', tz);
      assert.equal(s.period_end, '2027-02-01T00:00:00.000Z', tz);
      const d = present({ period_end: '2026-12-01T00:00:00.000Z' }, at('2026-12-31T23:30:00.000Z'));
      assert.equal(d.period_start, '2026-12-01T00:00:00.000Z', tz);
      assert.equal(d.period_end, '2027-01-01T00:00:00.000Z', tz);
      const m = present({ period_end: '2026-12-01T00:00:00.000Z' }, at('2026-12-01T00:30:00.000Z'));
      assert.equal(m.period_start, '2026-12-01T00:00:00.000Z', tz);
    }
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
});

test('production default now (nothing injected): stale snapshot is rolled to a calendar month', () => {
  const s = P.presentEntitlementSnapshot(snapOf(STALE));
  assert.equal(s.jobs_used, 0);
  const a = new Date(s.period_start);
  const e = new Date(s.period_end);
  assert.equal(s.period_start, a.toISOString());
  assert.equal(a.getUTCDate(), 1);
  assert.equal(a.getUTCHours() + a.getUTCMinutes() + a.getUTCSeconds() + a.getUTCMilliseconds(), 0);
  assert.equal(e.getTime(), Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 1));
  assert.ok(a.getUTCFullYear() >= 2026, 'not the stored 2020 period');
});

test('production default now: a far-future period_end is left alone', () => {
  const s = P.presentEntitlementSnapshot(snapOf({ ...FUTURE, jobs_used: 4 }));
  assert.equal(s.jobs_used, 4);
  assert.equal(s.period_end, '2999-02-01T00:00:00.000Z');
});

// ---- the data layer and the gates see RAW values (identical to v3/main) -----

test('getEntitlementSnapshot returns the raw stored stale period and jobs_used (no normalisation)', async () => {
  const { mod, ctx } = await load(row({ ...STALE, jobs_used: 5 }));
  const snap = await mod.getEntitlementSnapshot(USER);
  assert.equal(snap.jobs_used, 5);
  assert.equal(snap.period_start, STALE.period_start);
  assert.equal(snap.period_end, STALE.period_end);
  assert.equal(ctx.writes, 0);
});

test('getEntitlementSnapshot stays raw for a past_due-in-grace Pro user too', async () => {
  const r = pastDueGraceRow();
  const { mod } = await load(r);
  const snap = await mod.getEntitlementSnapshot(USER);
  assert.equal(snap.plan_code, 'pro');
  assert.equal(snap.jobs_used, 50);
  assert.equal(snap.jobs_quota, 50);
  assert.equal(snap.period_end, r.period_end);
  assert.equal(snap.period_start, r.period_start);
});

test('GATES, past_due-in-grace Pro, stale period, 50/50: still refused exactly as on main', async () => {
  delete process.env.BILLING_ENFORCED;
  const { mod, rl } = await load(pastDueGraceRow());
  for (const action of ['start_job_upload', 'start_job_youtube']) {
    await assert.rejects(
      () => mod.enforceEntitlement(action, USER),
      (e) => e.errorCopyKey === 'ENTITLEMENT_UNAVAILABLE' && /quota exhausted/.test(e.message),
      action,
    );
  }
  // main: checkMonthlyQuota's own isPeriodStale escape allows a stale period for every plan.
  assert.equal(await rl.checkMonthlyQuota(USER), null);
});

test('GATES, past_due-in-grace Pro with a NON-stale period at 50/50: refused, resets_at stored value', async () => {
  delete process.env.BILLING_ENFORCED;
  const r = pastDueGraceRow({ period_end: new Date(Date.now() + 86400000).toISOString() });
  const { mod, rl } = await load(r);
  await assert.rejects(() => mod.enforceEntitlement('start_job_upload', USER), /quota exhausted/);
  assert.deepEqual(await rl.checkMonthlyQuota(USER), { kind: 'quota_exceeded', resets_at: r.period_end });
});

test('GATES, pro under quota (49/50) with a stale period is allowed', async () => {
  delete process.env.BILLING_ENFORCED;
  const { mod } = await load(pastDueGraceRow({ jobs_used: 49 }));
  assert.equal((await mod.enforceEntitlement('start_job_upload', USER)).allowed, true);
});

test('checkMonthlyQuota: stale exhausted free period still returns null', async () => {
  const { rl } = await load(row({ ...STALE, jobs_used: 5 }));
  assert.equal(await rl.checkMonthlyQuota(USER), null);
});

test('checkMonthlyQuota: non-stale exhausted period still denies with the stored resets_at', async () => {
  const { rl } = await load(row({ ...FUTURE, jobs_used: 5 }));
  assert.deepEqual(await rl.checkMonthlyQuota(USER), {
    kind: 'quota_exceeded',
    resets_at: '2999-02-01T00:00:00.000Z',
  });
});

test('checkMonthlyQuota: no entitlements row (null period) is allowed', async () => {
  const { rl } = await load(null);
  assert.equal(await rl.checkMonthlyQuota(USER), null);
});

test('enforceEntitlement: stale exhausted free period is allowed; non-stale exhausted is refused', async () => {
  delete process.env.BILLING_ENFORCED;
  const stale = await load(row({ ...STALE, jobs_used: 5 }));
  assert.equal((await stale.mod.enforceEntitlement('start_job_upload', USER)).allowed, true);
  const cur = await load(row({ ...FUTURE, jobs_used: 5 }));
  await assert.rejects(
    () => cur.mod.enforceEntitlement('start_job_upload', USER),
    (e) => e.code === 'FREE_MONTHLY_QUOTA_EXHAUSTED' || e.errorCopyKey === 'FREE_MONTHLY_QUOTA_EXHAUSTED',
  );
});

// ---- wiring: the route and the account page apply the presenter ---------------

async function loadRoute({ user, raw }) {
  const { entUrl } = await load(null);
  const key = `__route_${++seq}`;
  globalThis[key] = { raw, user, calls: 0 };
  const g = JSON.stringify(key);
  const nextStub = dataUrl(`export const NextResponse = { json: (body, init) => ({ body, status: init?.status ?? 200, headers: init?.headers }) };
    export const NextRequest = class {};`);
  const authStub = dataUrl(`export const getUser = async () => globalThis[${g}].user;`);
  const dbStub = dataUrl(`export const db = { query: async () => ({ rows: [] }) };`);
  // Real presenter + EntitlementError from the real module; only the DB-backed
  // getEntitlementSnapshot is replaced by one that returns the raw stale snapshot.
  const entStub = dataUrl(`
    import * as real from '${entUrl}';
    export const EntitlementError = real.EntitlementError;
    export const presentEntitlementSnapshot = real.presentEntitlementSnapshot;
    export const getEntitlementSnapshot = async () => { globalThis[${g}].calls++; return globalThis[${g}].raw; };
  `);
  const js = toJs(readFileSync(join(WEB, 'src/app/api/entitlements/route.ts'), 'utf8'))
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authStub}'`)
    .replace(/from ['"]@\/lib\/billing\/entitlements['"]/g, `from '${entStub}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`);
  return { route: await import(dataUrl(js) + '#' + Math.random()), ctx: globalThis[key] };
}

test('GET /api/entitlements presents a stale snapshot (0 used, current month) for a signed-in user', async () => {
  const raw = snapOf({ plan_code: 'pro', jobs_quota: 50, jobs_used: 50, ...STALE });
  const { route, ctx } = await loadRoute({ user: { user_id: USER }, raw });
  const res = await route.GET({});
  assert.equal(ctx.calls, 1);
  assert.equal(res.status, 200);
  assert.equal(res.body.jobs_used, 0);
  assert.equal(res.body.jobs_quota, 50);
  const start = new Date(res.body.period_start);
  assert.equal(start.getUTCDate(), 1);
  assert.ok(start.getUTCFullYear() >= 2026);
  assert.equal(new Date(res.body.period_end).getTime(), Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  assert.equal(raw.jobs_used, 50, 'the raw (cached) snapshot object is not mutated');
  assert.equal(raw.period_end, STALE.period_end);
});

test('GET /api/entitlements passes a current snapshot through unchanged', async () => {
  const raw = snapOf({ plan_code: 'pro', jobs_quota: 50, jobs_used: 50, ...FUTURE });
  const { route } = await loadRoute({ user: { user_id: USER }, raw });
  const res = await route.GET({});
  assert.equal(res.body.jobs_used, 50);
  assert.equal(res.body.period_end, FUTURE.period_end);
});

test('account page and route both import and apply presentEntitlementSnapshot, render from the presented value', () => {
  const route = readFileSync(join(WEB, 'src/app/api/entitlements/route.ts'), 'utf8');
  assert.match(route, /presentEntitlementSnapshot,/);
  assert.match(route, /presentEntitlementSnapshot\(await getEntitlementSnapshot\(user\.user_id\)\)/);
  const page = readFileSync(join(WEB, 'src/app/account/page.tsx'), 'utf8');
  assert.match(page, /import \{ presentEntitlementSnapshot \} from '@\/lib\/billing\/entitlements';/);
  assert.match(page, /const ent = entRaw\.ok \? \{ \.\.\.entRaw, data: presentEntitlementSnapshot\(entRaw\.data\) \} : entRaw;/);
  assert.match(page, /serverGet<Entitlements>\('\/api\/entitlements'\)/);
  assert.doesNotMatch(page, /entRaw\.data\.(jobs_used|period_end)/);
});

test('the gates never call the presenter (display-only)', () => {
  for (const f of ['src/lib/billing/entitlements.ts', 'src/lib/billing/rate-limit.ts']) {
    const src = readFileSync(join(WEB, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(src.replace(/export function presentEntitlementSnapshot/, ''), /presentEntitlementSnapshot\(/, f);
  }
  for (const f of ['src/app/api/jobs/route.ts']) {
    assert.doesNotMatch(readFileSync(join(WEB, f), 'utf8'), /presentEntitlementSnapshot/, f);
  }
});
