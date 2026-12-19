// Founding-member offer (29B; Jon 2026-12-18): the open/closed decision, every boundary.
//
//   lib/billing/founding-offer.ts foundingOfferState(nowMs, count, env) is the ONE decision
//   /pricing (banner) and POST /api/billing/checkout (coupon) share. Pinned here:
//   * window: opens at 2026-12-30T07:00:00Z (00:00 Vancouver, UTC-7), closes at
//     2027-03-15T07:00:00Z (end of 14 March, Vancouver), to the millisecond;
//   * count: 99 recorded -> open with 1 left; 100 or more -> sold_out; unreadable -> closed;
//   * flag: only FOUNDING_OFFER=on (exactly) opens it;
//   * env: coupon id, annual price id and annual display cents all required and well formed;
//   * the banner sentence and the saving percent;
//   * the count / per-user reads never throw (a missing table closes the offer).
// Every env value is a fake placeholder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const js = ts.transpileModule(readFileSync(join(WEB, 'src/lib/billing/founding-offer.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const F = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const START = Date.parse('2026-12-30T07:00:00Z');
const END = Date.parse('2027-03-15T07:00:00Z');
const MID = Date.parse('2027-01-15T12:00:00Z');
const ENV = Object.freeze({
  FOUNDING_OFFER: 'on',
  STRIPE_COUPON_FOUNDING: 'founding100',
  STRIPE_PRICE_PRO_ANNUAL: 'price_test_pro_annual',
  PRO_ANNUAL_PRICE_CAD_CENTS: '5988',
});
const env = (over = {}) => {
  const e = { ...ENV, ...over };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  return e;
};
const state = (now, count, over) => F.foundingOfferState(now, count, env(over));

test('constants: the window is 00:00 30 Dec 2026 to the end of 14 Mar 2027 in Vancouver (UTC-7)', () => {
  assert.equal(F.FOUNDING_START_MS, START);
  assert.equal(F.FOUNDING_END_MS, END);
  assert.equal(F.FOUNDING_END_MS / 1000, 1805094000, 'the coupon redeem_by in the checklist');
  // Wall-clock check against the tz database this runtime ships (Vancouver = UTC-7 all year).
  const fmt = (ms) => new Date(ms).toLocaleString('en-CA', { timeZone: 'America/Vancouver', hourCycle: 'h23' });
  assert.match(fmt(START), /^2026-12-30, 00:00:00/);
  assert.match(fmt(END), /^2027-03-15, 00:00:00/);
  assert.equal(F.FOUNDING_CAP, 100);
  assert.equal(F.FOUNDING_PRICE_CAD_CENTS, 3900);
});

test('window: closed 1 ms before the start, open at the start ms', () => {
  assert.deepEqual(state(START - 1, 0), { open: false, reason: 'not_started' });
  assert.deepEqual(state(START, 0), { open: true, left: 100, couponId: 'founding100', annualCents: 5988 });
});

test('window: open 1 ms before the end, closed at the end ms and after', () => {
  assert.equal(state(END - 1, 0).open, true);
  assert.deepEqual(state(END, 0), { open: false, reason: 'ended' });
  assert.deepEqual(state(END + 86_400_000, 0), { open: false, reason: 'ended' });
});

test('window: a NaN clock is never open', () => {
  assert.deepEqual(state(Number.NaN, 0), { open: false, reason: 'not_started' });
});

test('count: 0 -> 100 left, 99 -> 1 left, 100 -> sold out, 101 -> sold out', () => {
  assert.equal(state(MID, 0).left, 100);
  assert.deepEqual(state(MID, 99), { open: true, left: 1, couponId: 'founding100', annualCents: 5988 });
  assert.deepEqual(state(MID, 100), { open: false, reason: 'sold_out' });
  assert.deepEqual(state(MID, 101), { open: false, reason: 'sold_out' });
});

test('count: unreadable (null), negative or fractional -> closed, never open', () => {
  for (const c of [null, -1, 1.5, Number.NaN]) {
    assert.deepEqual(state(MID, c), { open: false, reason: 'count_unavailable' }, String(c));
  }
});

test('flag: only FOUNDING_OFFER=on opens it', () => {
  for (const v of [undefined, '', 'off', 'ON', 'On', ' on', 'on ', 'true', '1', 'yes']) {
    assert.deepEqual(state(MID, 0, { FOUNDING_OFFER: v }), { open: false, reason: 'flag_off' }, JSON.stringify(v));
  }
});

test('flag off wins over every other reason (checked first)', () => {
  assert.deepEqual(F.foundingOfferState(START - 1, null, {}), { open: false, reason: 'flag_off' });
});

test('env: each of the three values missing -> env_missing', () => {
  for (const k of ['STRIPE_COUPON_FOUNDING', 'STRIPE_PRICE_PRO_ANNUAL', 'PRO_ANNUAL_PRICE_CAD_CENTS']) {
    assert.deepEqual(state(MID, 0, { [k]: undefined }), { open: false, reason: 'env_missing' }, k);
    assert.deepEqual(state(MID, 0, { [k]: '   ' }), { open: false, reason: 'env_missing' }, k + ' blank');
  }
});

test('env: malformed values -> env_missing', () => {
  for (const v of ['has space', 'a/b', 'x'.repeat(65), 'coupon;drop']) {
    assert.equal(state(MID, 0, { STRIPE_COUPON_FOUNDING: v }).reason, 'env_missing', v);
  }
  for (const v of ['prod_abc', 'price_', 'sk_test_x']) {
    assert.equal(state(MID, 0, { STRIPE_PRICE_PRO_ANNUAL: v }).reason, 'env_missing', v);
  }
  // Annual display price: whole cents, more than the founding C$39 (else the coupon is <= 0).
  for (const v of ['59.88', '0', '-5988', '05988', '3900', '3899', 'abc', '12345678']) {
    assert.equal(state(MID, 0, { PRO_ANNUAL_PRICE_CAD_CENTS: v }).reason, 'env_missing', v);
  }
  assert.equal(state(MID, 0, { PRO_ANNUAL_PRICE_CAD_CENTS: '3901' }).annualCents, 3901);
  assert.equal(state(MID, 0, { PRO_ANNUAL_PRICE_CAD_CENTS: '1234567' }).annualCents, 1234567);
});

test('env: values are trimmed', () => {
  const s = state(MID, 0, { STRIPE_COUPON_FOUNDING: ' founding100\n', PRO_ANNUAL_PRICE_CAD_CENTS: ' 5988 ', STRIPE_PRICE_PRO_ANNUAL: ' price_x ' });
  assert.deepEqual(s, { open: true, left: 100, couponId: 'founding100', annualCents: 5988 });
});

test('order: before the start, the env and the count are not consulted', () => {
  assert.equal(state(START - 1, null, { STRIPE_COUPON_FOUNDING: undefined }).reason, 'not_started');
  assert.equal(state(MID, null, { STRIPE_COUPON_FOUNDING: undefined }).reason, 'env_missing');
});

test('saving: C$4.99 monthly -> 35% (34.87 rounded); none when the year costs C$39 or less', () => {
  assert.equal(F.foundingSavingPercent(499), 35);
  assert.equal(F.foundingSavingPercent(325), null); // 12 x 3.25 = 39.00
  assert.equal(F.foundingSavingPercent(326), 0);
  assert.equal(F.foundingSavingPercent(0), null);
  assert.equal(F.foundingSavingPercent(-1), null);
  assert.equal(F.foundingSavingPercent(4.5), null);
  assert.equal(F.foundingSavingPercent(1000), 68);
});

test('banner: plain words, the comparison named, the annual price, the count and the end date', () => {
  assert.equal(
    F.foundingBannerText({ left: 37, annualCents: 5988 }, 499),
    'Founding members: C$39 for your first year of Pro, 35% less than 12 months at C$4.99. Then C$59.88 a year. 37 of 100 left. Ends 14 March 2027.',
  );
  assert.equal(
    F.foundingBannerText({ left: 1, annualCents: 6000 }, null),
    'Founding members: C$39 for your first year of Pro. Then C$60 a year. 1 of 100 left. Ends 14 March 2027.',
  );
  // No saving -> no percentage claim at all.
  assert.doesNotMatch(F.foundingBannerText({ left: 5, annualCents: 6000 }, 325), /%/);
  // Brand rules: no hype words, the product name never in another form.
  const t = F.foundingBannerText({ left: 5, annualCents: 5988 }, 499);
  assert.doesNotMatch(t, /!|amazing|exclusive|hurry|don't miss|limited time|best|Stem ?Loops|stemloops/i);
});

test('readFoundingCount: the number; null on a failed read (42P01) or a bad row, never a throw', async () => {
  const seen = [];
  assert.equal(await F.readFoundingCount(async (sql) => { seen.push(sql); return { rows: [{ n: 42 }] }; }), 42);
  assert.match(seen[0], /SELECT count\(\*\)::int AS n FROM public\.founding_redemptions/);
  const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
  assert.equal(await F.readFoundingCount(async () => { throw missing; }), null);
  assert.equal(await F.readFoundingCount(async () => ({ rows: [] })), null);
  assert.equal(await F.readFoundingCount(async () => ({ rows: [{ n: '3' }] })), null);
  assert.equal(await F.readFoundingCount(async () => ({ rows: [{ n: -1 }] })), null);
  assert.equal(await F.readFoundingCount(async () => ({ rows: [{ n: 0 }] })), 0);
});

test('userHasFoundingRedemption: true / false by row, null on a failed read', async () => {
  const calls = [];
  const q = (rows) => async (sql, params) => { calls.push({ sql, params }); return { rows }; };
  assert.equal(await F.userHasFoundingRedemption(q([{ '?column?': 1 }]), 'u1'), true);
  assert.equal(await F.userHasFoundingRedemption(q([]), 'u1'), false);
  assert.deepEqual(calls[0].params, ['u1']);
  assert.match(calls[0].sql, /FROM public\.founding_redemptions WHERE user_id = \$1::uuid/);
  assert.equal(await F.userHasFoundingRedemption(async () => { throw new Error('down'); }, 'u1'), null);
});

test('FOUNDING_INSERT_SQL: one row per (provider, subscription), user id only when the user exists', () => {
  const sql = F.FOUNDING_INSERT_SQL.replace(/\s+/g, ' ');
  assert.match(sql, /^INSERT INTO public\.founding_redemptions \(user_id, provider, provider_subscription_id, coupon_id\)/);
  assert.match(sql, /SELECT \(SELECT id FROM public\.users WHERE id = \$1::uuid\), \$2, \$3, \$4/);
  assert.match(sql, /ON CONFLICT \(provider, provider_subscription_id\) DO NOTHING$/);
});
