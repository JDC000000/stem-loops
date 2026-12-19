// Paid-launch gate row 14 / GAP 7: quota reset at the billing cycle, against a
// REAL Postgres.
//
// Two writers reset entitlements.jobs_used, and until this file no test
// asserted either reset:
//
//   1. The billing webhook. upsertEntitlementFromSubscription()
//      (src/app/api/billing/webhook/route.ts) runs on every
//      customer.subscription.created/updated and on invoice.paid. Its upsert
//      sets jobs_used = 0 only when the stored period_end is EARLIER than the
//      period_end Stripe now reports ("a new period"); otherwise the count is
//      kept. Pro is 50 songs a month and Studio 150 (plans.monthly_job_quota),
//      so a renewal that does not reset leaves a payer refused in a month
//      they paid for, and a reset on a non-renewal event hands out a second
//      allowance.
//   2. The calendar roll. rollPeriodIfStale() (src/lib/billing/rate-limit.ts)
//      is the only roller for a row whose period ended with no webhook (a
//      free account, or a renewal whose webhook has not arrived yet).
//
// The reset is a SQL CASE, so the in-memory fakeDb (which re-implements the
// upsert in JS and never touches jobs_used) cannot pin it. Same harness as
// webhook-subscription-pg.test.mjs: the route runs with the REAL lib/db.ts as
// a login role that inherits stemloops_app; Stripe is mocked and every real
// network call is blocked. The route re-reads the subscription from Stripe on
// every event (QA B-04), so "what Stripe reports" is h.subs[subId], set
// explicitly before each delivery (deliver(..., { syncStripe: false })).
//
// Runs in CI's `Tests` job (migrated Postgres, DATABASE_URL exported). Skipped
// without DATABASE_URL; refused for a non-local host (it writes auth.users).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import {
  WEB, dataUrl, PRICE, loadStripeProvider, loadWebhookRoute, makeState, envelope, deliver,
  subscriptionFixture, invoiceFixture, sentryStubUrl,
} from './helpers/billing-harness.mjs';

const URL_ = process.env.DATABASE_URL;
const LOCAL = !!URL_ && /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
const skip = !URL_ ? 'DATABASE_URL not set' : !LOCAL ? 'refusing a non-local DATABASE_URL' : false;
const EMAIL_PREFIX = 'test-renewal-quota-';

const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

/** The REAL lib/db.ts (both pools). */
async function loadRealDb() {
  const ssl = dataUrl(toJs(readFileSync(join(WEB, 'src/lib/db-ssl.ts'), 'utf8')));
  const js = toJs(readFileSync(join(WEB, 'src/lib/db.ts'), 'utf8'))
    .replace(/from ['"]pg['"]/g, `from '${import.meta.resolve('pg')}'`)
    .replace(/from ['"]\.\/db-ssl['"]/g, `from '${ssl}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStubUrl()}'`);
  return import(dataUrl(js) + '#' + Math.random());
}

/** The REAL lib/billing/rate-limit.ts. rollPeriodIfStale() takes its client as
 *  an argument, so the module-level `db` and the entitlements reader are never
 *  reached by these tests; both are stubbed to throw if that ever changes. */
async function loadRateLimit() {
  const boom = dataUrl(`
    const no = () => { throw new Error('renewal-quota test: unexpected module-level DB read'); };
    export const db = { query: no, tx: no };
    export const getEntitlementSnapshot = no;
    export const isPeriodStale = no;
    export const longPeriodWindow = no;`);
  const js = toJs(readFileSync(join(WEB, 'src/lib/billing/rate-limit.ts'), 'utf8'))
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${boom}'`)
    .replace(/from ['"]\.\/entitlements['"]/g, `from '${boom}'`);
  return import(dataUrl(js));
}

// Its own role name: roles are cluster-wide and test files run in parallel.
const APP_ROLE = 'renewal_quota_test_app';
const APP_PW = 'renewal_quota_test_pw';
const appUrl = () => { const u = new URL(URL_); u.username = APP_ROLE; u.password = APP_PW; return u.toString(); };

let admin; // superuser pool: setup and inspection
let rate; // the real rate-limit.ts
let h; let state; let route;
let user; let cus; let subId;

// ---- billing periods (unix seconds, as Stripe sends them) ------------------
// P1 is the period the subscription starts in; P2 the one a renewal opens; P0
// the one before P1 (an out-of-order read). All relative to one fixed instant.
const DAY = 24 * 3600;
const S1 = Math.floor(Date.now() / 1000) - 3600;
const P0 = { start: S1 - 30 * DAY, end: S1 };
const P1 = { start: S1, end: S1 + 30 * DAY };
const P2 = { start: P1.end, end: P1.end + 30 * DAY };
const ms = (unix) => unix * 1000;

const item = (period, price = PRICE.pro) => ({
  ...subscriptionFixture().items.data[0],
  price: { id: price, object: 'price' },
  current_period_start: period.start,
  current_period_end: period.end,
});
/** The subscription as Stripe reports it for `period`. */
const subIn = (period, over = {}, price = PRICE.pro) => subscriptionFixture({
  id: subId, customer: cus, metadata: { user_id: user },
  items: { object: 'list', data: [item(period, price)] },
  ...over,
});
const invoice = (over = {}) => invoiceFixture({
  customer: cus,
  parent: { type: 'subscription_details', subscription_details: { subscription: subId, metadata: {} } },
  ...over,
});

const quiet = async (fn) => {
  const o = { error: console.error, warn: console.warn, info: console.info };
  console.error = console.warn = console.info = () => {};
  try { return await fn(); } finally { Object.assign(console, o); }
};
/** Deliver `evt` while Stripe's current state of the subscription is `current`. */
const deliverWith = async (current, evt) => {
  h.subs[subId] = current;
  const res = await quiet(() => deliver(route, evt, { syncStripe: false }));
  assert.equal(res.status, 200, `${evt.type} must be acked`);
};
/** The entitlements row, with the period as epoch ms. */
const ent = async (uid = user) => {
  const r = (await admin.query(
    'SELECT plan_code, jobs_used, period_start, period_end FROM entitlements WHERE user_id = $1', [uid])).rows[0];
  return r && {
    plan_code: r.plan_code,
    jobs_used: r.jobs_used,
    period_start: r.period_start.getTime(),
    period_end: r.period_end.getTime(),
  };
};
const rowFor = (period, jobsUsed, plan = 'pro') =>
  ({ plan_code: plan, jobs_used: jobsUsed, period_start: ms(period.start), period_end: ms(period.end) });
const setUsed = (n, uid = user) => admin.query('UPDATE entitlements SET jobs_used = $2 WHERE user_id = $1', [uid, n]);

async function cleanup() {
  await admin.query(
    `DELETE FROM subscriptions WHERE user_id IN (SELECT id FROM users WHERE email LIKE $1)`, [EMAIL_PREFIX + '%']);
  await admin.query(
    `DELETE FROM customers_billing WHERE user_id IN (SELECT id FROM users WHERE email LIKE $1)`, [EMAIL_PREFIX + '%']);
  await admin.query(`DELETE FROM public.users WHERE email LIKE $1`, [EMAIL_PREFIX + '%']);
  await admin.query(`DELETE FROM auth.users WHERE email LIKE $1`, [EMAIL_PREFIX + '%']);
}

/** A fresh signed-up user (auth.users -> handle_new_user seeds the free
 *  entitlements row). Returns the id. */
async function newUser() {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO auth.users (id, email, aud, role, encrypted_password, email_confirmed_at, created_at, updated_at)
     VALUES ($1, $2, 'authenticated', 'authenticated', 'x', now(), now(), now())`,
    [id, `${EMAIL_PREFIX}${id}@example.com`]);
  await admin.query(
    `INSERT INTO public.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
    [id, `${EMAIL_PREFIX}${id}@example.com`]);
  return id;
}

/** A fresh user, Stripe customer and webhook route over the real pools. */
async function fresh() {
  user = await newUser();
  cus = 'cus_rq_' + user.slice(0, 8);
  subId = 'sub_rq_' + user.slice(0, 8);
  await admin.query(
    `INSERT INTO customers_billing (user_id, provider, provider_customer_id) VALUES ($1, 'stripe', $2)
     ON CONFLICT DO NOTHING`, [user, cus]);
  h = await loadStripeProvider();
  state = makeState();
  route = await loadWebhookRoute(h.provider, state);
  const mod = await loadRealDb();
  globalThis.__routeDb = mod.webhookDb; // the route's webhookDb stub is late-bound
  globalThis.__routeSharedDb = mod.db; // ... and so is its shared `db`
}

/** A Pro subscriber in period P1 who has used `used` songs of it. */
async function subscribedInP1(used) {
  await fresh();
  await deliverWith(subIn(P1), envelope('customer.subscription.created', subIn(P1)));
  await setUsed(used);
  assert.deepEqual(await ent(), rowFor(P1, used), 'precondition: Pro, period P1, songs used');
}

before(async () => {
  if (skip) return;
  delete process.env.DATABASE_URL_POOLED;
  const pg = await import('pg');
  admin = new (pg.default?.Pool ?? pg.Pool)({ connectionString: URL_, max: 3 });
  await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PW}' IN ROLE stemloops_app;
      END IF;
    END $$`);
  // lib/db.ts reads DATABASE_URL when it first builds a pool: the route runs
  // with production's app privileges.
  process.env.DATABASE_URL = appUrl();
  rate = await loadRateLimit();
  await cleanup();
});
after(async () => {
  if (skip) return;
  process.env.DATABASE_URL = URL_;
  await cleanup();
  await admin.end();
});
beforeEach(() => { if (!skip) { globalThis.__routeDb = undefined; globalThis.__routeSharedDb = undefined; } });

const T = (name, fn, opts = {}) => test(name, { skip, timeout: 30000, ...opts }, fn);

// ===========================================================================
// 1. A renewal resets the count.
// ===========================================================================

T('PG row 14: customer.subscription.updated for a renewed period resets jobs_used to 0 and moves the period', async () => {
  await subscribedInP1(7);
  await deliverWith(subIn(P2), envelope('customer.subscription.updated', subIn(P2), {
    items: { data: [{ current_period_start: P1.start, current_period_end: P1.end }] },
  }));
  assert.deepEqual(await ent(), rowFor(P2, 0));
});

T('PG row 14: invoice.paid (billing_reason subscription_cycle) alone resets jobs_used to 0 and moves the period', async () => {
  // Stripe does not order deliveries: the renewal invoice can land before (or
  // without) the subscription.updated. It must reset on its own.
  await subscribedInP1(7);
  await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_cycle', billing_reason: 'subscription_cycle' })));
  assert.deepEqual(await ent(), rowFor(P2, 0));
});

T('PG row 14: a full allowance (jobs_used = the plan quota) is reset by the renewal, on Studio too', async () => {
  await fresh();
  const studio = (p) => subIn(p, {}, PRICE.studio);
  await deliverWith(studio(P1), envelope('customer.subscription.created', studio(P1)));
  const quota = (await admin.query(`SELECT monthly_job_quota FROM plans WHERE code = 'studio'`)).rows[0].monthly_job_quota;
  assert.ok(quota > 0, 'precondition: Studio has a finite monthly quota');
  await setUsed(quota);
  await deliverWith(studio(P2), envelope('invoice.paid', invoice({ id: 'in_rq_studio', billing_reason: 'subscription_cycle' })));
  assert.deepEqual(await ent(), rowFor(P2, 0, 'studio'));
});

T('PG row 14: the renewal resets ONCE: the second event of the same renewal keeps what was used since', async () => {
  // A renewal is two events (subscription.updated + invoice.paid), in either
  // order, and Stripe may redeliver each. Songs made between them must count.
  for (const order of ['updated-then-paid', 'paid-then-updated']) {
    await subscribedInP1(7);
    const updated = envelope('customer.subscription.updated', subIn(P2), {
      items: { data: [{ current_period_start: P1.start, current_period_end: P1.end }] },
    });
    const paid = envelope('invoice.paid', invoice({ id: 'in_rq_once_' + order, billing_reason: 'subscription_cycle' }));
    const [first, second] = order === 'updated-then-paid' ? [updated, paid] : [paid, updated];
    await deliverWith(subIn(P2), first);
    assert.deepEqual(await ent(), rowFor(P2, 0), `${order}: first event resets`);
    await setUsed(3);
    await deliverWith(subIn(P2), second);
    assert.deepEqual(await ent(), rowFor(P2, 3), `${order}: second event of the same period must not reset again`);
    await deliverWith(subIn(P2), first); // a redelivery
    assert.deepEqual(await ent(), rowFor(P2, 3), `${order}: a redelivered first event must not reset either`);
  }
});

T('PG row 14: a period one second later is a new period (strict "later than" boundary)', async () => {
  await subscribedInP1(7);
  const next = { start: P1.start, end: P1.end + 1 };
  await deliverWith(subIn(next), envelope('customer.subscription.updated', subIn(next)));
  assert.deepEqual(await ent(), rowFor(next, 0));
});

T('PG row 14: a trialing subscription that moves to a later period resets too', async () => {
  await subscribedInP1(7);
  await deliverWith(subIn(P2, { status: 'trialing' }),
    envelope('customer.subscription.updated', subIn(P2, { status: 'trialing' })));
  assert.deepEqual(await ent(), rowFor(P2, 0));
});

T('PG row 14: a subscriber with no entitlements row yet starts the period at 0', async () => {
  // The INSERT arm of the upsert (the signup trigger normally seeds the row).
  await fresh();
  await admin.query('DELETE FROM entitlements WHERE user_id = $1', [user]);
  await deliverWith(subIn(P1), envelope('customer.subscription.created', subIn(P1)));
  assert.deepEqual(await ent(), rowFor(P1, 0));
});

// ===========================================================================
// 2. Everything that is not a renewal keeps the count.
// ===========================================================================

T('PG row 14: a same-period subscription.updated (cancel_at_period_end toggled) does NOT reset jobs_used', async () => {
  await subscribedInP1(7);
  await deliverWith(subIn(P1, { cancel_at_period_end: true }),
    envelope('customer.subscription.updated', subIn(P1, { cancel_at_period_end: true }), { cancel_at_period_end: false }));
  assert.deepEqual(await ent(), rowFor(P1, 7));
});

T('PG row 14: a same-period plan change (Pro -> Studio, no new cycle) changes the plan and does NOT reset jobs_used', async () => {
  await subscribedInP1(7);
  const studio = subIn(P1, {}, PRICE.studio);
  await deliverWith(studio, envelope('customer.subscription.updated', studio, { items: { data: [{ price: { id: PRICE.pro } }] } }));
  assert.deepEqual(await ent(), rowFor(P1, 7, 'studio'));
});

T('PG row 14: a same-period invoice.paid (first invoice, or a replayed one) does NOT reset jobs_used', async () => {
  await subscribedInP1(7);
  for (const reason of ['subscription_create', 'subscription_cycle', 'subscription_update']) {
    await deliverWith(subIn(P1), envelope('invoice.paid', invoice({ id: 'in_rq_same_' + reason, billing_reason: reason })));
    assert.deepEqual(await ent(), rowFor(P1, 7), `invoice.paid (${reason}) with an unchanged period`);
  }
});

T('PG row 14: an out-of-order read with an EARLIER period_end does NOT reset jobs_used', async () => {
  // Both entry points, each against a fresh subscriber: a late delivery whose
  // re-read of Stripe still reports the previous period.
  for (const kind of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    const evt = kind === 'invoice.paid'
      ? envelope(kind, invoice({ id: 'in_rq_old', billing_reason: 'subscription_cycle' }))
      : envelope(kind, subIn(P0));
    await deliverWith(subIn(P0), evt);
    assert.equal((await ent()).jobs_used, 7, `${kind} for an older period must keep the count`);
    assert.equal((await ent()).plan_code, 'pro');
  }
});

T('PG row 14 (#840): an earlier period_end does not REWIND the stored period, so the current period never resets twice', async () => {
  // Was a `todo` (#839): the upsert wrote period_start/period_end =
  // EXCLUDED.* unconditionally, so an older read moved the stored period BACK
  // to P0 and the next ordinary P1 event reset jobs_used a second time (7 -> 0)
  // inside the same paid period. Fixed in #840: the period only moves forward.
  // Both entry points (the route re-reads Stripe on every event).
  for (const kind of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    const stale = kind === 'invoice.paid'
      ? envelope(kind, invoice({ id: 'in_rq_rewind', billing_reason: 'subscription_cycle' }))
      : envelope(kind, subIn(P0));
    await deliverWith(subIn(P0), stale);
    assert.deepEqual(await ent(), rowFor(P1, 7), `${kind}: a stale P0 read leaves period P1 and the count in place`);
    await deliverWith(subIn(P1), envelope('customer.subscription.updated', subIn(P1)));
    assert.deepEqual(await ent(), rowFor(P1, 7), `${kind}: P1 -> (stale P0) -> P1 must leave the P1 count alone`);
  }
});

T('PG row 14 (#840): a stale read followed by the real renewal resets exactly once', async () => {
  await subscribedInP1(7);
  await deliverWith(subIn(P0), envelope('customer.subscription.updated', subIn(P0)));
  assert.deepEqual(await ent(), rowFor(P1, 7), 'the stale read is a no-op');
  await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_stale_then_real', billing_reason: 'subscription_cycle' })));
  assert.deepEqual(await ent(), rowFor(P2, 0), 'the real renewal resets once and moves to P2');
  await setUsed(3);
  // The rest of the renewal, a redelivery and a second stale read: none resets.
  await deliverWith(subIn(P2), envelope('customer.subscription.updated', subIn(P2)));
  await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_stale_then_real', billing_reason: 'subscription_cycle' })));
  await deliverWith(subIn(P1), envelope('customer.subscription.updated', subIn(P1)));
  await deliverWith(subIn(P2), envelope('customer.subscription.updated', subIn(P2)));
  assert.deepEqual(await ent(), rowFor(P2, 3), 'P2 keeps the 3 songs used since its one reset');
});

T('PG row 14 (#840): out-of-order events: a late P1 event after the P2 renewal neither rewinds nor re-resets', async () => {
  // Stripe does not order deliveries: the P2 renewal lands first, then an
  // older P1 event whose re-read still reports P1 (a stale retrieve), then a
  // current P2 event.
  for (const late of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    await deliverWith(subIn(P2), envelope('customer.subscription.updated', subIn(P2)));
    assert.deepEqual(await ent(), rowFor(P2, 0), `${late}: the renewal resets`);
    await setUsed(4);
    const evt = late === 'invoice.paid'
      ? envelope(late, invoice({ id: 'in_rq_late_p1', billing_reason: 'subscription_create' }))
      : envelope(late, subIn(P1));
    await deliverWith(subIn(P1), evt);
    assert.deepEqual(await ent(), rowFor(P2, 4), `${late}: the late P1 event keeps P2 and the count`);
    await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_after_late', billing_reason: 'subscription_cycle' })));
    assert.deepEqual(await ent(), rowFor(P2, 4), `${late}: the next P2 event does not reset a second time`);
  }
});

T('PG row 14 (#840): an EQUAL period_end is a no-op for the period (even with a different period_start) and the count', async () => {
  // period_start and period_end move together, only on a strictly later end.
  await subscribedInP1(7);
  const sameEnd = { start: P1.start + 3600, end: P1.end };
  await deliverWith(subIn(sameEnd), envelope('customer.subscription.updated', subIn(sameEnd)));
  assert.deepEqual(await ent(), rowFor(P1, 7), 'same period_end: stored period and count unchanged');
  const earlierEnd = { start: P1.start + 7200, end: P1.end - 1 };
  await deliverWith(subIn(earlierEnd), envelope('customer.subscription.updated', subIn(earlierEnd)));
  assert.deepEqual(await ent(), rowFor(P1, 7), 'earlier period_end with a later start: still no move');
});

T('PG row 14 (#840): a genuine new period resets once and moves both period columns', async () => {
  await subscribedInP1(7);
  const next = { start: P1.end, end: P1.end + 31 * DAY };
  await deliverWith(subIn(next), envelope('customer.subscription.updated', subIn(next)));
  assert.deepEqual(await ent(), rowFor(next, 0));
  await setUsed(2);
  await deliverWith(subIn(next), envelope('customer.subscription.updated', subIn(next)));
  assert.deepEqual(await ent(), rowFor(next, 2), 'the same new period again does not reset');
});

// A subscription item with no current_period_start/end: Stripe gave no period
// (stripe.ts maps a missing field to null). The route falls back to
// [now, now + 30d), which is only fit to seed a missing row.
const NOPERIOD = { start: undefined, end: undefined };

T('PG row 14 (#856 R1b): an event with NO period from Stripe keeps the stored period and count (both entry points, repeated)', async () => {
  // Before R1b the now + 30d fallback was always "later" than the stored end:
  // every such event reset jobs_used and pushed period_end out (reviewer repro).
  for (const kind of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    const evt = (i) => kind === 'invoice.paid'
      ? envelope(kind, invoice({ id: 'in_rq_noperiod_' + i, billing_reason: 'subscription_cycle' }))
      : envelope(kind, subIn(NOPERIOD));
    await deliverWith(subIn(NOPERIOD), evt(1));
    assert.deepEqual(await ent(), rowFor(P1, 7), `${kind}: first no-period event is a no-op`);
    await deliverWith(subIn(NOPERIOD), evt(1));
    assert.deepEqual(await ent(), rowFor(P1, 7), `${kind}: a redelivery too`);
    await setUsed(5);
    await deliverWith(subIn(NOPERIOD), evt(2));
    await deliverWith(subIn(NOPERIOD), evt(3));
    assert.deepEqual(await ent(), rowFor(P1, 5), `${kind}: repeated no-period events: zero extra resets, period unchanged`);
  }
});

T('PG row 14 (#856 R1b): a period_start with NO period_end is still "no period": no reset, no move', async () => {
  // periodKnown keys on the END (the column the reset compares), not the start.
  await subscribedInP1(7);
  const startOnly = { start: P2.start, end: undefined };
  await deliverWith(subIn(startOnly), envelope('customer.subscription.updated', subIn(startOnly)));
  assert.deepEqual(await ent(), rowFor(P1, 7));
});

const computedAt = async (uid = user) =>
  (await admin.query('SELECT computed_at FROM entitlements WHERE user_id = $1', [uid])).rows[0].computed_at.getTime();
/** A no-period event of `kind`, for the subscription as `sub` (both entry points). */
const noPeriodEvt = (kind, sub, id) => kind === 'invoice.paid'
  ? envelope(kind, invoice({ id, billing_reason: 'subscription_update' }))
  : envelope(kind, sub);

T('PG row 14 (#856 R2): a plan change on a no-period event still lands (up and down); period, count kept; computed_at refreshed', async () => {
  // Only the period/reset is gated on a known period; plan_code is not.
  for (const kind of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    await admin.query(`UPDATE entitlements SET computed_at = now() - interval '1 day' WHERE user_id = $1`, [user]);
    const before_ = await computedAt();
    const studio = subIn(NOPERIOD, {}, PRICE.studio);
    await deliverWith(studio, noPeriodEvt(kind, studio, 'in_rq_np_up'));
    assert.deepEqual(await ent(), rowFor(P1, 7, 'studio'), `${kind}: upgrade on a no-period event`);
    assert.ok(await computedAt() > before_, `${kind}: computed_at refreshed`);
    const pro = subIn(NOPERIOD);
    await deliverWith(pro, noPeriodEvt(kind, pro, 'in_rq_np_down'));
    assert.deepEqual(await ent(), rowFor(P1, 7, 'pro'), `${kind}: downgrade on a no-period event`);
  }
});

T('PG row 14 (#856 R2): an END-only renewal (period_start missing) advances once, with a sane derived start', async () => {
  // periodKnown keys on the end alone: a later end with no start is a real
  // renewal. The start falls back to now(), which must sit inside the new
  // period (CHECK period_start < period_end) and after the old start.
  const endOnly = { start: undefined, end: P2.end };
  for (const kind of ['customer.subscription.updated', 'invoice.paid']) {
    await subscribedInP1(7);
    const t0 = Date.now();
    const evt = kind === 'invoice.paid'
      ? envelope(kind, invoice({ id: 'in_rq_endonly', billing_reason: 'subscription_cycle' }))
      : envelope(kind, subIn(endOnly));
    await deliverWith(subIn(endOnly), evt);
    const r = await ent();
    const t1 = Date.now();
    assert.equal(r.period_end, ms(P2.end), `${kind}: period_end moved to P2`);
    assert.equal(r.jobs_used, 0, `${kind}: one reset`);
    assert.equal(r.plan_code, 'pro');
    assert.ok(r.period_start >= t0 - 5000 && r.period_start <= t1 + 5000,
      `${kind}: derived period_start is the delivery time, got ${new Date(r.period_start).toISOString()}`);
    assert.ok(r.period_start > ms(P1.start) && r.period_start < r.period_end, `${kind}: start inside the new period`);
    await setUsed(4);
    await deliverWith(subIn(endOnly), evt); // repeat
    assert.deepEqual(await ent(), { ...r, jobs_used: 4 }, `${kind}: a repeat neither resets nor moves the period`);
  }
});

T('PG row 14 (#856 R2): a later period whose end is already in the past still advances (late delivery after a long gap)', async () => {
  // The gate is "known and later than stored", not "in the future".
  await subscribedInP1(7);
  await admin.query(
    `UPDATE entitlements SET period_start = to_timestamp($2), period_end = to_timestamp($3) WHERE user_id = $1`,
    [user, P0.start - 60 * DAY, P0.start - 30 * DAY]);
  await deliverWith(subIn(P0), envelope('customer.subscription.updated', subIn(P0)));
  assert.deepEqual(await ent(), rowFor(P0, 0));
});

T('PG row 14 (#856 R1b): a real renewal after no-period events resets exactly once', async () => {
  await subscribedInP1(7);
  await deliverWith(subIn(NOPERIOD), envelope('customer.subscription.updated', subIn(NOPERIOD)));
  assert.deepEqual(await ent(), rowFor(P1, 7));
  await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_after_noperiod', billing_reason: 'subscription_cycle' })));
  assert.deepEqual(await ent(), rowFor(P2, 0), 'the real P2 renewal resets once');
  await setUsed(3);
  await deliverWith(subIn(NOPERIOD), envelope('customer.subscription.updated', subIn(NOPERIOD)));
  await deliverWith(subIn(P2), envelope('customer.subscription.updated', subIn(P2)));
  assert.deepEqual(await ent(), rowFor(P2, 3), 'neither a later no-period event nor the rest of the renewal resets again');
});

T('PG row 14 (#856 R1b): with no row yet, a no-period event still seeds one from the fallback (INSERT arm)', async () => {
  await fresh();
  await admin.query('DELETE FROM entitlements WHERE user_id = $1', [user]);
  const t0 = Date.now();
  await deliverWith(subIn(NOPERIOD), envelope('customer.subscription.created', subIn(NOPERIOD)));
  const r = await ent();
  assert.equal(r.plan_code, 'pro');
  assert.equal(r.jobs_used, 0);
  assert.ok(Math.abs(r.period_end - (t0 + 30 * DAY * 1000)) < 120000, 'period_end is the now + 30d fallback');
});

T('PG row 14: a past_due or incomplete subscription reporting a later period does NOT reset or move the period', async () => {
  // Unpaid: the renewal has not been paid for, so it grants no new allowance.
  for (const status of ['past_due', 'incomplete']) {
    await subscribedInP1(7);
    await deliverWith(subIn(P2, { status }), envelope('customer.subscription.updated', subIn(P2, { status })));
    assert.deepEqual(await ent(), rowFor(P1, 7), status);
  }
});

T('PG row 14: one subscriber renewing does not reset another subscriber', async () => {
  await subscribedInP1(9);
  const other = { user, cus, subId };
  await subscribedInP1(7);
  await deliverWith(subIn(P2), envelope('invoice.paid', invoice({ id: 'in_rq_iso', billing_reason: 'subscription_cycle' })));
  assert.deepEqual(await ent(), rowFor(P2, 0));
  assert.deepEqual(await ent(other.user), rowFor(P1, 9), 'the other subscriber is untouched');
});

// ===========================================================================
// 3. The calendar roll: a period that ended with no webhook.
// ===========================================================================

/** Run fn(client) in one transaction on the superuser pool. now() is the
 *  transaction start, so a row written relative to now() and the roll that
 *  follows it see the same instant: boundaries are exact, with no sleeps. */
async function inTx(fn) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** Put `uid`'s row at [now() + startOffset, now() + endOffset) with `used`,
 *  roll, and report the row as facts relative to the same now(). */
async function rollFrom(uid, { plan = 'free', used, start, end }) {
  return inTx(async (c) => {
    await c.query(
      `UPDATE entitlements
          SET plan_code = $2, jobs_used = $3,
              period_start = now() + $4::interval, period_end = now() + $5::interval
        WHERE user_id = $1`, [uid, plan, used, start, end]);
    await rate.rollPeriodIfStale(c, uid);
    return (await c.query(
      `SELECT plan_code, jobs_used,
              period_start = date_trunc('month', now())                        AS start_is_this_month,
              period_end   = date_trunc('month', now()) + interval '1 month'   AS end_is_next_month,
              period_start = now() + $2::interval                              AS start_unchanged,
              period_end   = now() + $3::interval                              AS end_unchanged
         FROM entitlements WHERE user_id = $1`, [uid, start, end])).rows[0];
  });
}
const ROLLED = { start_is_this_month: true, end_is_next_month: true };
const KEPT = { start_unchanged: true, end_unchanged: true };
const pick = (row, keys) => Object.fromEntries(Object.keys(keys).map((k) => [k, row[k]]));

T('PG row 14: rollPeriodIfStale resets a stale row to 0 and rolls it to the current calendar month', async () => {
  for (const plan of ['free', 'pro']) {
    const uid = await newUser();
    const r = await rollFrom(uid, { plan, used: 5, start: '-40 days', end: '-1 day' });
    assert.equal(r.jobs_used, 0, `${plan}: counter reset (0, not 1: the roll does not meter)`);
    assert.deepEqual(pick(r, ROLLED), ROLLED, `${plan}: period is [this month, next month)`);
    assert.equal(r.plan_code, plan, `${plan}: the roll does not change the plan`);
  }
});

T('PG row 14: rollPeriodIfStale leaves a current period alone (count and period)', async () => {
  const uid = await newUser();
  const r = await rollFrom(uid, { used: 5, start: '-10 days', end: '1 day' });
  assert.equal(r.jobs_used, 5);
  assert.deepEqual(pick(r, KEPT), KEPT);
});

T('PG row 14: rollPeriodIfStale boundary: period_end = now is stale; one microsecond later is not', async () => {
  const at = await newUser();
  const a = await rollFrom(at, { used: 5, start: '-30 days', end: '0 seconds' });
  assert.equal(a.jobs_used, 0, 'period_end = now(): the boundary instant is already the new period');
  assert.deepEqual(pick(a, ROLLED), ROLLED);

  const after_ = await newUser();
  const b = await rollFrom(after_, { used: 5, start: '-30 days', end: '1 microsecond' });
  assert.equal(b.jobs_used, 5, 'period_end = now() + 1us: still the current period');
  assert.deepEqual(pick(b, KEPT), KEPT);
});

T('PG row 14: rollPeriodIfStale touches only the given user, and creates no row for a user without one', async () => {
  const mine = await newUser();
  const theirs = await newUser();
  const none = await newUser();
  await admin.query('DELETE FROM entitlements WHERE user_id = $1', [none]);
  await admin.query(
    `UPDATE entitlements SET jobs_used = 4, period_start = now() - interval '40 days', period_end = now() - interval '1 day'
      WHERE user_id = $1`, [theirs]);
  const before_ = await ent(theirs);
  const r = await rollFrom(mine, { used: 5, start: '-40 days', end: '-1 day' });
  assert.equal(r.jobs_used, 0);
  assert.deepEqual(await ent(theirs), before_, 'another user\'s stale row is not rolled by my job');
  await inTx((c) => rate.rollPeriodIfStale(c, none));
  assert.equal(await ent(none), undefined, 'no entitlements row is brought into existence');
});

T('PG row 14: rollPeriodIfStale is idempotent: a second roll keeps what the new period has used', async () => {
  const uid = await newUser();
  const first = await rollFrom(uid, { used: 5, start: '-40 days', end: '-1 day' });
  assert.equal(first.jobs_used, 0);
  await setUsed(2, uid);
  const stored = await ent(uid);
  await inTx((c) => rate.rollPeriodIfStale(c, uid));
  assert.deepEqual(await ent(uid), stored, 'a current (just rolled) period is not rolled or reset again');
});

T('PG row 14: rollPeriodIfStale takes the per-user quota lock before it writes', async () => {
  // Two jobs of one user roll the same stale period. The second must queue on
  // the ADVISORY quota lock (taken before the UPDATE), not merely on the
  // first one's uncommitted row: that lock is what orders the roll against
  // the counter bump that follows it in the same transaction.
  const uid = await newUser();
  await admin.query(
    `UPDATE entitlements SET jobs_used = 5, period_start = now() - interval '40 days', period_end = now() - interval '1 day'
      WHERE user_id = $1`, [uid]);
  const a = await admin.connect();
  const b = await admin.connect();
  try {
    await a.query('BEGIN');
    await rate.rollPeriodIfStale(a, uid); // holds the lock until COMMIT
    const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await b.query('BEGIN');
    const second = rate.rollPeriodIfStale(b, uid);
    let waiting = [];
    for (let i = 0; i < 400 && waiting.length === 0; i += 1) {
      waiting = (await admin.query('SELECT locktype FROM pg_locks WHERE pid = $1 AND NOT granted', [pid])).rows;
      if (waiting.length === 0) await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(waiting.map((w) => w.locktype), ['advisory'], 'the second roll waits on the advisory quota lock');
    await a.query('COMMIT');
    await second;
    await b.query('COMMIT');
  } finally {
    await a.query('ROLLBACK').catch(() => {});
    await b.query('ROLLBACK').catch(() => {});
    a.release(); b.release();
  }
  const r = (await admin.query(
    `SELECT jobs_used, period_end = date_trunc('month', now()) + interval '1 month' AS rolled
       FROM entitlements WHERE user_id = $1`, [uid])).rows[0];
  assert.deepEqual(r, { jobs_used: 0, rolled: true }, 'rolled once, by the first; the second found nothing to roll');
});

// ===========================================================================
// 4. 29B (PR #1015 R1, B1): a YEARLY period keeps a MONTHLY allowance.
//
// plans.monthly_job_quota is per month (Pro 50), but a yearly subscription's
// period is a year. rollPeriodIfStale's second UPDATE moves period_start
// forward by whole months (UTC, day clamped, like entitlements.ts
// addMonthsUTC) and resets jobs_used while the period is current; period_end
// (the plan's end) never moves. No monthly or Free row is ever touched by it.
// ===========================================================================

/** Put `uid`'s row at the given SQL expressions (relative to now()), roll in
 *  one tx (optionally under another session TimeZone), report facts. */
async function rollAnnual(uid, { plan = 'pro', used = 50, start, end, tz = null }) {
  return inTx(async (c) => {
    if (tz) await c.query(`SET LOCAL TimeZone = '${tz}'`);
    await c.query(
      `UPDATE entitlements SET plan_code = $2, jobs_used = $3, period_start = ${start}, period_end = ${end}
        WHERE user_id = $1`, [uid, plan, used]);
    const before_ = (await c.query('SELECT period_start, period_end, now() AS now FROM entitlements WHERE user_id = $1', [uid])).rows[0];
    await rate.rollPeriodIfStale(c, uid);
    const after_ = (await c.query('SELECT plan_code, jobs_used, period_start, period_end FROM entitlements WHERE user_id = $1', [uid])).rows[0];
    return { before: before_, after: after_ };
  });
}
const { addMonthsUTC, longPeriodWindow } = await import('../src/lib/account-usage.ts');

T('PG 29B: yearly Pro 65 days in, 50 used -> 0 used, period_start moved exactly 2 months, period_end unchanged', async () => {
  for (const tz of [null, 'America/Vancouver', 'Pacific/Auckland', 'Europe/London']) {
    const uid = await newUser();
    const { before: b, after: a } = await rollAnnual(uid, { start: `now() - interval '65 days'`, end: `now() + interval '300 days'`, tz });
    assert.equal(a.jobs_used, 0, `${tz}: reset`);
    assert.equal(a.period_end.getTime(), b.period_end.getTime(), `${tz}: the plan's end never moves`);
    assert.equal(a.period_start.getTime(), addMonthsUTC(b.period_start.getTime(), 2), `${tz}: start + 2 months (UTC)`);
    assert.equal(a.plan_code, 'pro');
    // The gate's view agrees with the roll at the same instant.
    const w = longPeriodWindow(b.period_start, b.period_end, b.now.getTime());
    assert.deepEqual([w.rolled, w.start], [true, a.period_start.getTime()], `${tz}: JS window = SQL roll`);
  }
});

T('PG 29B: the window boundary instant is already the next window (period_start + 1 month = now rolls)', async () => {
  // start = now - 1 month in UTC; start + 1 month = now exactly unless the day clamps (29th-31st),
  // where it is a few days earlier. Either way the row rolls by one month.
  const uid = await newUser();
  const { before: b, after: a } = await rollAnnual(uid, {
    start: `((now() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC'`, end: `now() + interval '330 days'` });
  assert.equal(a.jobs_used, 0);
  assert.equal(a.period_start.getTime(), addMonthsUTC(b.period_start.getTime(), 1));
  assert.ok(a.period_start.getTime() <= b.now.getTime());
});

T('PG 29B: yearly Pro inside its first month is left alone (count and period)', async () => {
  const uid = await newUser();
  const { before: b, after: a } = await rollAnnual(uid, { start: `now() - interval '10 days'`, end: `now() + interval '355 days'` });
  assert.equal(a.jobs_used, 50);
  assert.equal(a.period_start.getTime(), b.period_start.getTime());
  assert.equal(a.period_end.getTime(), b.period_end.getTime());
});

T('PG 29B: monthly Pro, monthly Pro with a 31st-day anchor, and a Free calendar month are NOT touched by the yearly roll', async () => {
  const cases = [
    ['monthly Pro, 27 days in', 'pro', `now() - interval '27 days'`, `now() - interval '27 days' + interval '1 month'`],
    // 28 Feb -> 31 Mar shape (end = start + 1 month + 3 days) with start + 1 month already past.
    ['monthly Pro, 31st anchor', 'pro', `now() - interval '1 month 1 day'`, `now() - interval '1 month 1 day' + interval '1 month 3 days'`],
    ['Free calendar month', 'free', `date_trunc('month', now())`, `date_trunc('month', now()) + interval '1 month'`],
    ['exactly start + 1 month + 7 days (the threshold is strict)', 'pro', `now() - interval '1 month 1 day'`, `now() - interval '1 month 1 day' + interval '1 month 7 days'`],
  ];
  for (const [name, plan, start, end] of cases) {
    const uid = await newUser();
    const { before: b, after: a } = await rollAnnual(uid, { plan, start, end });
    assert.equal(a.jobs_used, 50, `${name}: count kept`);
    assert.equal(a.period_start.getTime(), b.period_start.getTime(), `${name}: start kept`);
    assert.equal(a.period_end.getTime(), b.period_end.getTime(), `${name}: end kept`);
    assert.equal(longPeriodWindow(b.period_start, b.period_end, b.now.getTime()), null, `${name}: the gates agree (not a long period)`);
  }
});

T('PG 29B: one microsecond past the threshold is a long period and rolls (the 7-day line is exact)', async () => {
  const uid = await newUser();
  const { before: b, after: a } = await rollAnnual(uid, {
    start: `now() - interval '1 month 1 day'`, end: `now() - interval '1 month 1 day' + interval '1 month 7 days 1 microsecond'` });
  assert.equal(a.jobs_used, 0);
  assert.equal(a.period_end.getTime(), b.period_end.getTime());
  assert.ok(a.period_start > b.period_start);
});

T('PG 29B: a yearly period that has ENDED takes the calendar roll (unchanged), not the monthly one', async () => {
  const uid = await newUser();
  const r = await rollFrom(uid, { plan: 'pro', used: 50, start: '-400 days', end: '-35 days' });
  assert.equal(r.jobs_used, 0);
  assert.deepEqual(pick(r, ROLLED), ROLLED);
});

T('PG 29B: the roll is idempotent within a window, and runs as the app role', async () => {
  const uid = await newUser();
  await admin.query(`UPDATE entitlements SET plan_code = 'pro', jobs_used = 50,
      period_start = now() - interval '65 days', period_end = now() + interval '300 days' WHERE user_id = $1`, [uid]);
  const pg = await import('pg');
  const app = new (pg.default?.Pool ?? pg.Pool)({ connectionString: appUrl(), max: 1 });
  try {
    const roll = async () => { const c = await app.connect(); try { await c.query('BEGIN'); await rate.rollPeriodIfStale(c, uid); await c.query('COMMIT'); } finally { c.release(); } };
    await roll();
    const first = await ent(uid);
    assert.equal(first.jobs_used, 0);
    await setUsed(3, uid);
    await roll();
    assert.deepEqual(await ent(uid), { ...first, jobs_used: 3 }, 'same window: no second reset, no move');
  } finally { await app.end(); }
});

T('PG 29B: JS addMonthsUTC is Postgres month arithmetic in UTC (any session TimeZone)', async () => {
  const starts = ['2026-12-30T07:00:00Z', '2026-12-31T07:00:00Z', '2027-01-31T23:59:59.999Z', '2027-02-28T00:00:00Z',
    '2028-02-29T12:00:00Z', '2027-03-31T07:00:00Z', '2027-10-31T08:00:00Z', '2027-05-15T00:00:00.123Z'];
  for (const tz of ['UTC', 'America/Vancouver']) {
    const rows = await inTx(async (c) => {
      await c.query(`SET LOCAL TimeZone = '${tz}'`);
      return (await c.query(
        `SELECT s::text AS s, k, ((s::timestamptz AT TIME ZONE 'UTC') + make_interval(months => k)) AT TIME ZONE 'UTC' AS t
           FROM unnest($1::text[]) AS s, generate_series(0, 14) AS k`, [starts])).rows;
    });
    for (const r of rows) assert.equal(r.t.getTime(), addMonthsUTC(Date.parse(r.s), r.k), `${tz} ${r.s} + ${r.k}`);
  }
});

T('PG 29B webhook: a mid-year customer.subscription.updated for the same yearly period neither moves period_start back nor resets jobs_used', async () => {
  process.env.STRIPE_PRICE_PRO_ANNUAL = PRICE.pro_annual;
  try {
    await fresh();
    const now = Math.floor(Date.now() / 1000);
    const YEAR = { start: now - 65 * DAY, end: now - 65 * DAY + 365 * DAY };
    const annual = (over = {}) => subIn(YEAR, over, PRICE.pro_annual);
    await deliverWith(annual(), envelope('customer.subscription.created', annual()));
    assert.deepEqual(await ent(), rowFor(YEAR, 0), 'annual price -> Pro for the whole year');
    await setUsed(50);
    await inTx((c) => rate.rollPeriodIfStale(c, user));
    const rolled = await ent();
    assert.equal(rolled.jobs_used, 0);
    assert.equal(rolled.period_start, addMonthsUTC(ms(YEAR.start), 2));
    assert.equal(rolled.period_end, ms(YEAR.end));
    await setUsed(7);
    const kept = { ...rolled, jobs_used: 7 };
    await deliverWith(annual({ cancel_at_period_end: true }),
      envelope('customer.subscription.updated', annual({ cancel_at_period_end: true }), { cancel_at_period_end: false }));
    assert.deepEqual(await ent(), kept, 'subscription.updated, same period: rolled start and count kept');
    await deliverWith(annual(), envelope('invoice.paid', invoice({ id: 'in_rq_annual_same', billing_reason: 'subscription_update' })));
    assert.deepEqual(await ent(), kept, 'invoice.paid, same period: rolled start and count kept');
    // The real renewal a year later still resets and moves both columns.
    const NEXT = { start: YEAR.end, end: YEAR.end + 365 * DAY };
    await deliverWith(subIn(NEXT, {}, PRICE.pro_annual), envelope('invoice.paid', invoice({ id: 'in_rq_annual_next', billing_reason: 'subscription_cycle' })));
    assert.deepEqual(await ent(), rowFor(NEXT, 0));
  } finally { delete process.env.STRIPE_PRICE_PRO_ANNUAL; }
});
