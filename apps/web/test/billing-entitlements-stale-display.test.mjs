// #667: the account page and GET /api/entitlements showed the stored
// jobs_used and a past period_end after the month rolled. readSnapshot() now
// reports an unspent allowance in the CURRENT calendar month (UTC) when the
// stored period is stale. Display only: nothing is written, and the gates
// (enforceEntitlement, checkMonthlyQuota) still treat a stale period as allowed.
//
// Deterministic: `now` is injected via getEntitlementSnapshot(userId, now),
// except the one test that proves the production default (Date.now()) is used.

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

const PLANS = {
  free: { code: 'free', monthly_job_quota: 5, services: ['youtube'], export_stems: false, export_wav24: false },
  pro: { code: 'pro', monthly_job_quota: 100000, services: [], export_stems: true, export_wav24: false },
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
  return { mod, rl, ctx: globalThis[key] };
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

const at = (iso) => Date.parse(iso);

test('stale period: reports 0 used and the current calendar month', async () => {
  const { mod, ctx } = await load(row());
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-15T12:34:56.789Z'));
  assert.equal(snap.jobs_used, 0);
  assert.equal(snap.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2026-12-01T00:00:00.000Z');
  assert.equal(snap.jobs_quota, 5);
  assert.equal(ctx.writes, 0, 'read-only: no DB write attempted');
});

test('stale period: period_end exactly equal to now counts as stale (end <= now)', async () => {
  const { mod } = await load(row({ period_end: '2026-11-01T00:00:00.000Z' }));
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-01T00:00:00.000Z'));
  assert.equal(snap.jobs_used, 0);
  assert.equal(snap.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2026-12-01T00:00:00.000Z');
});

test('current period: one ms before period_end is NOT stale, values pass through', async () => {
  const { mod } = await load(row());
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-10-31T23:59:59.999Z'));
  assert.equal(snap.jobs_used, 5);
  assert.equal(snap.period_start, '2026-10-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2026-11-01T00:00:00.000Z');
});

test('null period (no entitlements row): unchanged, 0 used, null dates', async () => {
  const { mod } = await load(null);
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-15T00:00:00.000Z'));
  assert.equal(snap.jobs_used, 0);
  assert.equal(snap.period_start, null);
  assert.equal(snap.period_end, null);
});

test('unparseable period_end is not stale: stored values pass through', async () => {
  const { mod } = await load(row({ period_start: 'x', period_end: 'not-a-date', jobs_used: 3 }));
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-15T00:00:00.000Z'));
  assert.equal(snap.jobs_used, 3);
  assert.equal(snap.period_start, 'x');
  assert.equal(snap.period_end, 'not-a-date');
});

test('December rolls into January of the next year', async () => {
  const { mod } = await load(row({ period_start: '2026-11-01T00:00:00.000Z', period_end: '2026-12-01T00:00:00.000Z' }));
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-12-31T23:59:59.999Z'));
  assert.equal(snap.period_start, '2026-12-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2027-01-01T00:00:00.000Z');
});

test('first instant of January starts the new year period', async () => {
  const { mod } = await load(row({ period_start: '2026-12-01T00:00:00.000Z', period_end: '2027-01-01T00:00:00.000Z' }));
  const snap = await mod.getEntitlementSnapshot(USER, at('2027-01-01T00:00:00.000Z'));
  assert.equal(snap.period_start, '2027-01-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2027-02-01T00:00:00.000Z');
});

test('month length does not matter (Jan 31 -> Feb 1, Feb 28 -> Mar 1 in a non-leap year)', async () => {
  const a = await load(row({ period_end: '2027-01-01T00:00:00.000Z' }));
  const jan = await a.mod.getEntitlementSnapshot(USER, at('2027-01-31T23:00:00.000Z'));
  assert.equal(jan.period_start, '2027-01-01T00:00:00.000Z');
  assert.equal(jan.period_end, '2027-02-01T00:00:00.000Z');
  const b = await load(row({ period_end: '2027-02-01T00:00:00.000Z' }));
  const feb = await b.mod.getEntitlementSnapshot(USER, at('2027-02-28T23:00:00.000Z'));
  assert.equal(feb.period_start, '2027-02-01T00:00:00.000Z');
  assert.equal(feb.period_end, '2027-03-01T00:00:00.000Z');
});

test('UTC, not local time: 23:30 UTC on the last day is still that month', async () => {
  const { mod } = await load(row());
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-30T23:30:00.000Z'));
  assert.equal(snap.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2026-12-01T00:00:00.000Z');
});

test('production default now (nothing injected): stale row is rolled to a calendar month', async () => {
  const { mod } = await load(row({ period_start: '2020-01-01T00:00:00.000Z', period_end: '2020-02-01T00:00:00.000Z' }));
  const snap = await mod.getEntitlementSnapshot(USER);
  assert.equal(snap.jobs_used, 0);
  const s = new Date(snap.period_start);
  const e = new Date(snap.period_end);
  assert.equal(snap.period_start, s.toISOString());
  assert.equal(s.getUTCDate(), 1);
  assert.equal(s.getUTCHours() + s.getUTCMinutes() + s.getUTCSeconds() + s.getUTCMilliseconds(), 0);
  assert.equal(e.getTime(), Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1));
  assert.ok(s.getUTCFullYear() >= 2026, 'not the stored 2020 period');
});

test('production default now: a far-future period_end is left alone', async () => {
  const { mod } = await load(row({ period_start: '2999-01-01T00:00:00.000Z', period_end: '2999-02-01T00:00:00.000Z', jobs_used: 4 }));
  const snap = await mod.getEntitlementSnapshot(USER);
  assert.equal(snap.jobs_used, 4);
  assert.equal(snap.period_end, '2999-02-01T00:00:00.000Z');
});

test('the cache stores the snapshot under the injected now', async () => {
  const { mod, ctx } = await load(row());
  const t = at('2026-11-15T00:00:00.000Z');
  const a = await mod.getEntitlementSnapshot(USER, t);
  const b = await mod.getEntitlementSnapshot(USER, t + 1000);
  assert.equal(a, b, 'second call inside the TTL is the cached object');
  assert.equal(ctx.writes, 0);
});

// ---- gates are unchanged ---------------------------------------------------

test('checkMonthlyQuota: stale exhausted period still returns null', async () => {
  const { rl } = await load(row({ period_start: '2020-01-01T00:00:00.000Z', period_end: '2020-02-01T00:00:00.000Z', jobs_used: 5 }));
  assert.equal(await rl.checkMonthlyQuota(USER), null);
});

test('checkMonthlyQuota: non-stale exhausted period still denies with the stored resets_at', async () => {
  const { rl } = await load(row({ period_start: '2999-01-01T00:00:00.000Z', period_end: '2999-02-01T00:00:00.000Z', jobs_used: 5 }));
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
  const stale = await load(row({ period_start: '2020-01-01T00:00:00.000Z', period_end: '2020-02-01T00:00:00.000Z', jobs_used: 5 }));
  const ok = await stale.mod.enforceEntitlement('start_job_upload', USER);
  assert.equal(ok.allowed, true);
  const cur = await load(row({ period_start: '2999-01-01T00:00:00.000Z', period_end: '2999-02-01T00:00:00.000Z', jobs_used: 5 }));
  await assert.rejects(
    () => cur.mod.enforceEntitlement('start_job_upload', USER),
    (e) => e.code === 'FREE_MONTHLY_QUOTA_EXHAUSTED' || e.errorCopyKey === 'FREE_MONTHLY_QUOTA_EXHAUSTED',
  );
});

// ---- gaps found by mutation testing -----------------------------------------

test('stale period with jobs_used already 0 still gets the rolled dates', async () => {
  const { mod } = await load(row({ jobs_used: 0 }));
  const snap = await mod.getEntitlementSnapshot(USER, at('2026-11-15T00:00:00.000Z'));
  assert.equal(snap.jobs_used, 0);
  assert.equal(snap.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(snap.period_end, '2026-12-01T00:00:00.000Z');
});

test('the period is computed in UTC whatever the process time zone is', async () => {
  const prev = process.env.TZ;
  try {
    for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      const { mod } = await load(row({ period_end: '2027-01-01T00:00:00.000Z' }));
      // Midnight UTC on Jan 1 is already Jan 1 in Auckland but Dec 31 in LA.
      const snap = await mod.getEntitlementSnapshot(USER, at('2027-01-01T00:00:00.000Z'));
      assert.equal(snap.period_start, '2027-01-01T00:00:00.000Z', tz);
      assert.equal(snap.period_end, '2027-02-01T00:00:00.000Z', tz);
      const dec = await load(row({ period_end: '2026-12-01T00:00:00.000Z' }));
      const d = await dec.mod.getEntitlementSnapshot(USER, at('2026-12-31T23:30:00.000Z'));
      assert.equal(d.period_start, '2026-12-01T00:00:00.000Z', tz);
      assert.equal(d.period_end, '2027-01-01T00:00:00.000Z', tz);
      const n = await load(row({ period_end: '2026-12-01T00:00:00.000Z' }));
      const m = await n.mod.getEntitlementSnapshot(USER, at('2026-12-01T00:30:00.000Z'));
      assert.equal(m.period_start, '2026-12-01T00:00:00.000Z', tz);
    }
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
});

test('injected now also drives the paid-plan expiry (active sub past period_end is free)', async () => {
  const r = row({ plan_code: 'pro', period_start: '2999-01-01T00:00:00.000Z', period_end: '2999-02-01T00:00:00.000Z', jobs_used: 7, sub_status: 'active', sub_period_start: '2999-01-01T00:00:00.000Z' });
  const live = await load(r);
  assert.equal((await live.mod.getEntitlementSnapshot(USER, at('2999-01-15T00:00:00.000Z'))).plan_code, 'pro');
  const past = await load(r);
  const snap = await past.mod.getEntitlementSnapshot(USER, at('3000-01-15T00:00:00.000Z'));
  assert.equal(snap.plan_code, 'free');
  assert.equal(snap.jobs_used, 0);
  assert.equal(snap.period_start, '3000-01-01T00:00:00.000Z');
});

test('injected now also drives trial expiry', async () => {
  const trial = { songs_used: 1, expires_at: '2026-11-20T00:00:00.000Z' };
  const a = await load(row(), { trial });
  assert.equal((await a.mod.getEntitlementSnapshot(USER, at('2026-11-15T00:00:00.000Z'))).trial_songs_remaining, 2);
  const b = await load(row(), { trial });
  assert.equal((await b.mod.getEntitlementSnapshot(USER, at('2026-11-25T00:00:00.000Z'))).trial_songs_remaining, null);
  const far = { songs_used: 1, expires_at: '2999-01-01T00:00:00.000Z' };
  const c = await load(row(), { trial: far });
  assert.equal((await c.mod.getEntitlementSnapshot(USER, at('3000-01-01T00:00:00.000Z'))).trial_songs_remaining, null);
});
