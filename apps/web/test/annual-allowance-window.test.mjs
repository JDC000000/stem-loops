// 29B (PR #1015 R1, B1): yearly Pro gets the plan's MONTHLY allowance (50 songs a month), not 50
// a year. The webhook copies the Stripe period into entitlements.period_start/period_end, and a
// yearly subscription's period is a year, so a period longer than a month is metered in
// whole-month windows from period_start (lib/billing/entitlements.ts longPeriodWindow). The gates
// (checkMonthlyQuota, enforceEntitlement's paid branches) allow once the stored window has ended,
// because the reset itself (rollPeriodIfStale, rate-limit.ts) runs downstream of them, in the
// jobs tx; the 402's resets_at and the /account line name the window's end, not the plan's.
// Monthly and Free rows never match (a monthly Stripe period is at most 3 days longer than
// period_start + 1 month; the threshold is 7), so their behaviour is unchanged.
// The SQL roll is pinned on a real Postgres in webhook-renewal-quota-reset-pg.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as usage from '../src/lib/account-usage.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(WEB, f), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const DAY = 864e5;
const iso = (t) => new Date(t).toISOString();
const at = (s) => Date.parse(s);
const USER = '11111111-1111-1111-1111-111111111111';

/** The real entitlements.ts, its db answering readSnapshot's four queries in order. */
async function loadEntitlements(row, quota = 50) {
  const rows = [
    { rows: row ? [{ sub_status: row.plan_code === 'free' ? null : 'active', sub_period_start: row.period_start, ...row }] : [] },
    { rows: [{ credits_remaining: 0 }] },
    { rows: [] },
    { rows: [{ code: row?.plan_code ?? 'free', monthly_job_quota: quota, services: ['youtube'], export_stems: false, export_wav24: false }] },
  ];
  const stub = dataUrl(`// ${Math.random()}
    const q = ${JSON.stringify(rows)};
    export const db = { query: async () => { const b = q.shift() || { rows: [] }; return { rows: b.rows, rowCount: b.rows.length }; } };`);
  const js = toJs(read('src/lib/billing/entitlements.ts')).replace(/from ['"]@\/lib\/db['"]/g, `from '${stub}'`);
  const mod = await import(dataUrl(js) + '#' + Math.random());
  mod._resetEntitlementCacheForTests();
  return mod;
}
const ENT = await loadEntitlements(null);

/** The real checkMonthlyQuota over the real longPeriodWindow / isPeriodStale, with `snap`. */
async function checkWith(snap) {
  const realEnt = dataUrl(toJs(read('src/lib/billing/entitlements.ts')).replace(/from ['"]@\/lib\/db['"]/g, `from '${dataUrl('export const db = {};')}'`));
  const entStub = dataUrl(`export * from '${realEnt}';
    export const getEntitlementSnapshot = async () => (${JSON.stringify(snap)});`);
  const js = toJs(read('src/lib/billing/rate-limit.ts'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dataUrl('export const db = {};')}'`)
    .replace(/from ['"]\.\/entitlements['"]/g, `from '${entStub}'`);
  return (await import(dataUrl(js) + '#' + Math.random())).checkMonthlyQuota(USER);
}
const proSnap = (o) => ({
  plan_code: 'pro', jobs_used: 50, jobs_quota: 50, services: ['youtube'], export: { stems: false, wav24: false },
  credits_remaining: 0, trial_songs_remaining: null, ...o,
});

// --- the helper itself --------------------------------------------------------------------

test('addMonthsUTC clamps the day like Postgres (31 Jan + 1 month = 28 Feb; leap years; time kept)', () => {
  const f = ENT.addMonthsUTC;
  assert.equal(iso(f(at('2027-01-31T07:00:00Z'), 1)), '2027-02-28T07:00:00.000Z');
  assert.equal(iso(f(at('2028-01-31T07:00:00Z'), 1)), '2028-02-29T07:00:00.000Z');
  assert.equal(iso(f(at('2027-01-31T07:00:00Z'), 2)), '2027-03-31T07:00:00.000Z');
  assert.equal(iso(f(at('2026-12-30T07:00:00.123Z'), 12)), '2027-12-30T07:00:00.123Z');
  assert.equal(iso(f(at('2027-03-31T23:59:59Z'), -1)), '2027-02-28T23:59:59.000Z');
});

test('the account-usage.ts copy of addMonthsUTC / longPeriodWindow is the same text as entitlements.ts', () => {
  const fn = (src, name) => src.match(new RegExp(`export function ${name}[\\s\\S]*?\\n}\\n`))[0];
  const slack = (src) => src.match(/export const LONG_PERIOD_SLACK_MS = .*;/)[0];
  const a = read('src/lib/billing/entitlements.ts');
  const b = read('src/lib/account-usage.ts');
  for (const name of ['addMonthsUTC', 'longPeriodWindow']) assert.equal(fn(b, name), fn(a, name), name);
  assert.equal(slack(b), slack(a));
});

test('longPeriodWindow: null for every monthly and Free shape (their behaviour is unchanged)', () => {
  const W = ENT.longPeriodWindow;
  const now = at('2027-03-29T12:00:00Z');
  // Stripe monthly, 31st anchor: 28 Feb -> 31 Mar (3 days longer than start + 1 month), now past start + 1 month.
  assert.equal(W('2027-02-28T07:00:00Z', '2027-03-31T07:00:00Z', now), null);
  // Stripe monthly, plain: 15 Mar -> 15 Apr.
  assert.equal(W('2027-03-15T07:00:00Z', '2027-04-15T07:00:00Z', now), null);
  // Free calendar month.
  assert.equal(W('2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z', now), null);
  // Exactly start + 1 month + 7 days is still not long (strict).
  assert.equal(W('2027-02-20T00:00:00Z', iso(at('2027-03-20T00:00:00Z') + 7 * DAY), now), null);
  // Ended, missing or unparseable.
  assert.equal(W('2026-03-29T00:00:00Z', '2027-03-29T12:00:00Z', now), null, 'period_end = now is ended');
  assert.equal(W(null, '2027-12-30T07:00:00Z', now), null);
  assert.equal(W('2026-12-30T07:00:00Z', null, now), null);
  assert.equal(W('nope', '2027-12-30T07:00:00Z', now), null);
});

test('longPeriodWindow: a yearly period is metered in whole months from period_start; the plan end never moves', () => {
  const W = ENT.longPeriodWindow;
  const S = '2026-12-30T07:00:00Z'; const E = '2027-12-30T07:00:00Z';
  assert.deepEqual(W(S, E, at('2027-01-15T00:00:00Z')), { start: at(S), end: at('2027-01-30T07:00:00Z'), rolled: false });
  // The window boundary instant is already the next window.
  assert.deepEqual(W(S, E, at('2027-01-30T07:00:00Z') - 1), { start: at(S), end: at('2027-01-30T07:00:00Z'), rolled: false });
  assert.deepEqual(W(S, E, at('2027-01-30T07:00:00Z')), { start: at('2027-01-30T07:00:00Z'), end: at('2027-02-28T07:00:00Z'), rolled: true });
  // Two months and a bit in: moved exactly 2 months.
  assert.deepEqual(W(S, E, at('2027-03-05T00:00:00Z')), { start: at('2027-02-28T07:00:00Z'), end: at('2027-03-28T07:00:00Z'), rolled: true });
  // The last month: the window ends at the plan's end.
  assert.deepEqual(W('2027-11-30T07:00:00Z', E, at('2027-12-10T00:00:00Z')), null, 'one month left: the period itself');
  assert.deepEqual(W(S, E, at('2027-12-10T00:00:00Z')), { start: at('2027-11-30T07:00:00Z'), end: at(E), rolled: true });
  // A start that drifted to the 28th (31 Jan -> 28 Feb -> 28 Mar ...): the last window runs to the
  // plan's end (31 Jan), not to start + 1 month (28 Jan), so no 3-day extra window is opened.
  assert.deepEqual(W('2027-10-28T07:00:00Z', '2028-01-31T07:00:00Z', at('2027-12-30T00:00:00Z')),
    { start: at('2027-12-28T07:00:00Z'), end: at('2028-01-31T07:00:00Z'), rolled: true });
});

// --- the gates (Fable R1 rows) ---------------------------------------------------------------

test('checkMonthlyQuota: yearly Pro 32 days in with 50 of 50 used -> allowed (a new monthly window)', async () => {
  const now = Date.now();
  const r = await checkWith(proSnap({ period_start: iso(now - 32 * DAY), period_end: iso(now + 333 * DAY) }));
  assert.equal(r, null);
});

test('checkMonthlyQuota: yearly Pro 10 days in with 50 of 50 used -> quota_exceeded, resets_at = period_start + 1 month', async () => {
  const now = Date.now();
  const start = now - 10 * DAY;
  const r = await checkWith(proSnap({ period_start: iso(start), period_end: iso(now + 355 * DAY) }));
  assert.deepEqual(r, { kind: 'quota_exceeded', resets_at: iso(ENT.addMonthsUTC(start, 1)) });
});

test('checkMonthlyQuota: monthly Pro at quota keeps resets_at = period_end verbatim (unchanged)', async () => {
  const now = Date.now();
  const end = iso(now + 20 * DAY).replace('.000Z', 'Z');
  const r = await checkWith(proSnap({ period_start: iso(ENT.addMonthsUTC(Date.parse(end), -1)), period_end: end }));
  assert.deepEqual(r, { kind: 'quota_exceeded', resets_at: end });
});

for (const action of ['start_job_upload', 'start_job_youtube']) {
  test(`enforceEntitlement(${action}), yearly Pro at 50 of 50: allowed in a new window, refused inside the first`, async () => {
    const now = Date.now();
    const next = await loadEntitlements({ plan_code: 'pro', jobs_used: 50, period_start: iso(now - 32 * DAY), period_end: iso(now + 333 * DAY) });
    assert.equal((await next.enforceEntitlement(action, USER)).allowed, true);
    const same = await loadEntitlements({ plan_code: 'pro', jobs_used: 50, period_start: iso(now - 10 * DAY), period_end: iso(now + 355 * DAY) });
    await assert.rejects(() => same.enforceEntitlement(action, USER), (e) => e.code === 'ENTITLEMENT_UNAVAILABLE' && e.message === 'quota exhausted');
  });

  test(`enforceEntitlement(${action}), monthly Pro at 50 of 50 past start + 1 month (31st anchor) -> still refused (unchanged)`, async () => {
    const now = Date.now();
    // 28 Feb -> 31 Mar shape: end = start + 1 month + 3 days (the longest monthly Stripe period),
    // start + 1 month within a day or two of now, end still ahead.
    const start = now - 30 * DAY;
    const mod = await loadEntitlements({ plan_code: 'pro', jobs_used: 50, period_start: iso(start), period_end: iso(ENT.addMonthsUTC(start, 1) + 3 * DAY) });
    await assert.rejects(() => mod.enforceEntitlement(action, USER), (e) => e.message === 'quota exhausted');
  });
}

test('enforceEntitlement(start_job_upload), a cancelled yearly row (plan free, billing off) keeps a monthly window', async () => {
  // downgradeEntitlementIfUnentitled sets plan_code = 'free' and keeps the yearly period.
  delete process.env.BILLING_ENFORCED;
  const now = Date.now();
  const next = await loadEntitlements({ plan_code: 'free', jobs_used: 5, period_start: iso(now - 32 * DAY), period_end: iso(now + 333 * DAY) }, 5);
  assert.equal((await next.enforceEntitlement('start_job_upload', USER)).allowed, true);
  const same = await loadEntitlements({ plan_code: 'free', jobs_used: 5, period_start: iso(now - 10 * DAY), period_end: iso(now + 355 * DAY) }, 5);
  await assert.rejects(() => same.enforceEntitlement('start_job_upload', USER), (e) => e.code === 'FREE_MONTHLY_QUOTA_EXHAUSTED');
});

// --- /account -----------------------------------------------------------------------------

test('usageParts: yearly Pro resets at the end of the monthly window; an ended window reads 0 used', () => {
  const S = '2026-12-30T07:00:00Z'; const E = '2027-12-30T07:00:00Z';
  assert.deepEqual(usage.usageParts(12, 50, E, 'pro', at('2027-01-15T00:00:00Z'), S),
    { used: 12, quota: 50, resetsAt: '2027-01-30T07:00:00.000Z' });
  assert.deepEqual(usage.usageParts(50, 50, E, 'pro', at('2027-03-05T00:00:00Z'), S),
    { used: 0, quota: 50, resetsAt: '2027-03-28T07:00:00.000Z' });
  assert.equal(usage.usageLine(12, 50, E, { now: at('2027-01-15T00:00:00Z'), timeZone: 'UTC', planCode: 'pro', periodStart: S }),
    '12 of 50 monthly songs used · resets 2027-01-30');
});

test('usageParts: monthly and Free rows are unchanged by period_start', () => {
  const now = at('2027-03-29T12:00:00Z');
  for (const [start, end, plan] of [
    ['2027-02-28T07:00:00Z', '2027-03-31T07:00:00Z', 'pro'],
    ['2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z', 'free'],
    ['2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z', 'free'],
    ['2027-02-28T07:00:00Z', '2027-03-28T07:00:00Z', 'pro'],
  ]) {
    assert.deepEqual(usage.usageParts(7, 50, end, plan, now, start), usage.usageParts(7, 50, end, plan, now), `${plan} ${start}`);
  }
});

test('/account passes period_start to usageParts', () => {
  assert.match(read('src/app/account/page.tsx'), /usageParts\(ent\.data\.jobs_used,[^;]*ent\.data\.period_start\)/);
});
