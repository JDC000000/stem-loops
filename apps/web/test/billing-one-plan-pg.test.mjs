// One plan per customer, and the billing alerts, on real Postgres.
//
//  1. POST /api/billing/checkout: opening a plan checkout expires the customer's older open plan
//     checkouts (never a credit pack's), also when one is completed meanwhile; 20 opened
//     checkouts per user per rolling 24 h.
//  2. POST /api/billing/webhook: one alert for a second live subscription, for a refund or dispute
//     on a plan payment, for a fraud warning, and for a payment that granted nothing; the answers to Stripe are the
//     same as without the alerts, and no alert carries an email address.
//
// The REAL routes, StripeProvider and checkout guard run; Stripe is the billing harness's fake and
// every real network call is blocked. Skips locally without a LOCAL DATABASE_URL, fails under CI.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { wirePureLibs } from './helpers/pure-libs.mjs';
import {
  WEB, dataUrl, PRICE, loadStripeProvider, loadWebhookRoute, makeState, envelope, deliver,
  subscriptionFixture, invoiceFixture, creditSessionFixture, stripeSession, disputeFixture, sentryStubUrl, sign,
} from './helpers/billing-harness.mjs';

process.env.BILLING_CHECKOUT_ENABLED = 'true';
const DB_URL = process.env.DATABASE_URL;
const LOCAL = !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
const skip = !DB_URL ? 'DATABASE_URL not set' : !LOCAL ? 'refusing a non-local DATABASE_URL' : false;
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);
const EMAIL_PREFIX = 'test-web-one-plan-';

let pool;
if (!skip) pool = new (createRequire(import.meta.url)('pg').Pool)({ connectionString: DB_URL, max: 8 });
const db = {
  query: (t, p) => pool.query(t, p),
  tx: async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  },
};
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  for (const t of ['usage_events', 'subscriptions', 'customers_billing', 'entitlements']) await pool.query(`DELETE FROM ${t} WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.end();
});

const toJs = (rel) => ts.transpileModule(readFileSync(join(WEB, rel), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const checkoutJs = wirePureLibs(toJs('src/app/api/billing/checkout/route.ts')
  .replace(/from ['"]next\/server['"]/g, `from '${dataUrl(`export class NextRequest {}
    export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; } }`)}'`)
  .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${dataUrl('export const getUser = async () => globalThis.__opUser;')}'`)
  .replace(/from ['"]@\/lib\/billing['"]/g, `from '${dataUrl('export const getBillingProvider = () => globalThis.__opProvider;')}'`)
  .replace(/from ['"]@\/lib\/db['"]/g, `from '${dataUrl('export const db = { query: (...a) => globalThis.__opDb.query(...a), tx: (...a) => globalThis.__opDb.tx(...a) };')}'`)
  .replace(/from ['"]@\/lib\/hcaptcha['"]/g, `from '${dataUrl('export const verifyHcaptchaToken = async () => ({ success: true });')}'`));

let clock; let sameSecond; let onCreate; let onList; let onCustomer; let expireKeys; let h; let user; let cus; let cs; let state; let checkout; let hook;
const stripeErr = (message, extra) => Object.assign(new Error(message), extra);
beforeEach(async () => {
  if (skip) return;
  h = await loadStripeProvider();
  expireKeys = [];
  clock = 1000; sameSecond = false; onCreate = onList = onCustomer = null;
  cs = {}; // the customer's checkout sessions at Stripe
  h.harness.install = (c) => {
    const s = c.checkout.sessions;
    c.customers = { create: async () => { await onCustomer?.(); return { id: `cus_${randomUUID()}` }; } };
    s.create = async (p) => { await onCreate?.(p); const id = `cs_${randomUUID()}`; clock += 1; const created = p.mode === 'subscription' && sameSecond ? 1000 : clock; cs[id] = { id, status: 'open', mode: p.mode, metadata: p.metadata, customer: p.customer, created }; return { id, created, url: `https://checkout.stripe.test/${id}` }; };
    s.list = async (p) => { await onList?.(); return ({ object: 'list', data: Object.values(cs).filter((x) => x.customer === p.customer && x.status === p.status).map((x) => ({ ...x })), has_more: false }); };
    s.expire = async (id, _params, opts) => {
      expireKeys.push(opts?.idempotencyKey);
      await cs[id].onExpire?.();
      if (cs[id].status !== 'open') throw stripeErr('This Checkout Session is not open.', { statusCode: 400 });
      cs[id].status = 'expired';
      return cs[id];
    };
    const real = s.retrieve;
    s.retrieve = async (id, ...a) => cs[id] ?? real(id, ...a);
  };
  h.mod._resetStripeClientForTests();
  state = makeState();
  hook = await loadWebhookRoute(h.provider, state);
  Object.assign(globalThis, { __opProvider: h.provider, __opDb: db, __routeDb: db, __opUser: null });
  checkout = await import(dataUrl(checkoutJs) + `#${randomUUID()}`);
  await newUser();
});
async function newUser() {
  const id = randomUUID();
  user = { user_id: id, email: `${EMAIL_PREFIX}${id}@example.test` };
  cus = `cus_${id}`;
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, user.email]);
  await pool.query(`INSERT INTO customers_billing (user_id, provider, provider_customer_id) VALUES ($1, 'stripe', $2)`, [id, cus]);
  globalThis.__opUser = user;
}
const quiet = async (fn) => {
  const o = { error: console.error, warn: console.warn, info: console.info };
  const lines = [];
  console.error = console.warn = console.info = (...a) => { lines.push(a.map(String).join(' ')); };
  try { return Object.assign(await fn(), { lines }); } finally { Object.assign(console, o); }
};
const buy = async (body) => quiet(() => checkout.POST({ headers: new Headers({ origin: 'https://stem-loops.com', host: 'stem-loops.com' }), json: async () => body }));
const PACK = { pack_code: 'credits_20', hcaptcha_token: 't' };
const idOf = (r) => r.body.checkout_url.split('/').pop();
/** The attempts so far move out of the last minute, so that limit is not what refuses. */
const later = (by = '2 minutes') => pool.query(`UPDATE usage_events SET created_at = created_at - $2::interval WHERE user_id = $1`, [user.user_id, by]);

// ── 1. the checkout ─────────────────────────────────────────────────────────────────────────

test('a second plan checkout expires the first; an open credit-pack checkout and other sessions stay open', { skip }, async () => {
  const pack = idOf(await buy(PACK));
  const pro = idOf(await buy({ plan_code: 'pro' }));
  cs.cs_notours = { id: 'cs_notours', status: 'open', mode: 'subscription', metadata: {}, customer: cus };
  cs.cs_other = { id: 'cs_other', status: 'open', mode: 'subscription', metadata: { plan_code: 'pro' }, customer: 'cus_other' };
  const r = await buy({ plan_code: 'studio' });
  assert.equal(r.status, 200);
  assert.deepEqual([cs[pro].status, cs[idOf(r)].status, cs[pack].status, cs.cs_notours.status, cs.cs_other.status],
    ['expired', 'open', 'open', 'open', 'open']);
  await later();
  assert.equal((await buy(PACK)).status, 200);
  assert.equal(cs[idOf(r)].status, 'open', 'a pack checkout expires nothing');
});

test('the older checkout is completed at that moment: no second one opens (409, being set up)', { skip }, async () => {
  const pro = idOf(await buy({ plan_code: 'pro' }));
  cs[pro].onExpire = () => { cs[pro].status = 'complete'; }; // Stripe lists the subscription a moment later
  const r = await buy({ plan_code: 'studio' });
  assert.equal(r.status, 409);
  assert.deepEqual([r.body.code, r.body.reason], ['PLAN_ALREADY_ACTIVE', 'pending']);
  assert.equal(Object.keys(cs).length, 1);
});

test('completed just before the list: the subscription is found by the check that runs after it', { skip }, async () => {
  const pro = idOf(await buy({ plan_code: 'pro' }));
  cs[pro].status = 'complete';
  h.harness.subsList = [subscriptionFixture({ customer: cus })];
  assert.equal((await buy({ plan_code: 'studio' })).status, 409);
  assert.equal(Object.keys(cs).length, 1);
});

test('expired by itself meanwhile: the new one opens. Still open but Stripe refuses: 502, and no second one', { skip }, async () => {
  const pro = idOf(await buy({ plan_code: 'pro' }));
  cs[pro].onExpire = () => { cs[pro].status = 'expired'; };
  const second = await buy({ plan_code: 'studio' });
  assert.equal(second.status, 200);
  cs[idOf(second)].onExpire = () => { throw stripeErr('Rate limited', { statusCode: 429 }); };
  await later();
  const r = await buy({ plan_code: 'pro' });
  assert.deepEqual([r.status, r.body.code], [502, 'CHECKOUT_FAILED']);
  assert.equal(Object.keys(cs).length, 2);
});

const openPlans = () => Object.values(cs).filter((x) => x.status === 'open' && x.mode === 'subscription');
/** `n` callers wait for each other. */
const meet = (n) => { let waiting = []; return () => new Promise((go) => { waiting.push(go); if (waiting.length === n) { waiting.forEach((f) => f()); waiting = []; } }); };
const both = async (...bodies) => (await quiet(async () => ({ all: await Promise.all(bodies.map((b) =>
  checkout.POST({ headers: new Headers({ origin: 'https://stem-loops.com', host: 'stem-loops.com' }), json: async () => b }))) }))).all;

for (const [name, tie, first] of [['a known customer', false, false], ['created in the same second', true, false], ['a first-time buyer', false, true], ['a first-time buyer, same second', true, true]]) {
  test(`Pro and Studio pressed at the same moment, ${name}: one checkout can be paid, and only its address is given`, { skip }, async () => {
    for (let round = 0; round < 6; round += 1) {
      await newUser();
      if (first) await pool.query('DELETE FROM customers_billing WHERE user_id = $1', [user.user_id]);
      cs = {}; sameSecond = tie; onCreate = meet(2); onCustomer = meet(2);
      // Even rounds: both look again only when both checkouts exist. Odd rounds: in any order.
      const look = meet(2); let made = 0; const create = onCreate;
      onCreate = async () => { await create(); made += 1; };
      onList = round % 2 ? null : () => (made ? look() : undefined);
      const rs = await both({ plan_code: 'pro' }, { plan_code: 'studio' });
      assert.equal(Object.keys(cs).length, 2, 'both were opened');
      const open = openPlans();
      assert.equal(open.length, 1);
      const ok = rs.filter((r) => r.status === 200);
      if (round % 2 === 0) assert.equal(ok.length, 1);
      // Both may answer 200 when the older one answered before the newer was opened; its address is dead then.
      assert.ok(ok.some((r) => idOf(r) === open[0].id), 'the open one was given to somebody');
      for (const r of rs.filter((x) => x.status !== 200)) assert.deepEqual([r.status, r.body.code, !r.body.checkout_url], [409, 'CHECKOUT_SUPERSEDED', true]);
      const { rows } = await pool.query('SELECT provider_customer_id FROM customers_billing WHERE user_id = $1', [user.user_id]);
      assert.deepEqual([...new Set(Object.values(cs).map((x) => x.customer))], [rows[0].provider_customer_id]);
    }
  });
}

test('the other checkout was paid in between: mine is closed too (409, being set up)', { skip }, async () => {
  onCreate = () => { cs.cs_paid = { id: 'cs_paid', status: 'open', mode: 'subscription', metadata: { plan_code: 'pro' }, customer: cus, created: 1, onExpire: () => { cs.cs_paid.status = 'complete'; } }; };
  const r = await buy({ plan_code: 'studio' });
  assert.deepEqual([r.status, r.body.code, r.body.reason], [409, 'PLAN_ALREADY_ACTIVE', 'pending']);
  assert.equal(openPlans().length, 0);
});

test('the other checkout was opened and paid while mine was being made: mine is not handed out', { skip }, async () => {
  await pool.query('DELETE FROM customers_billing WHERE user_id = $1', [user.user_id]);
  onCreate = () => { h.harness.subsList = [subscriptionFixture({ customer: cus })]; };
  const r = await buy({ plan_code: 'studio' });
  assert.deepEqual([r.status, r.body.code, r.body.reason, r.body.checkout_url], [409, 'PLAN_ALREADY_ACTIVE', 'pending', undefined]);
});

test('the second look fails: 502, no address, and nothing counted for the day', { skip }, async () => {
  onCreate = () => { h.harness.failList = true; };
  const list = h.provider._openCheckoutSessions;
  h.provider._openCheckoutSessions = function (...a) { if (h.harness.failList) throw stripeErr('down', { statusCode: 500 }); return list.apply(this, a); };
  const r = await buy({ plan_code: 'pro' });
  assert.deepEqual([r.status, r.body.checkout_url], [502, undefined]);
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM usage_events WHERE user_id = $1 AND kind = 'billing_checkout_opened'`, [user.user_id]);
  assert.equal(rows[0].n, 0);
});

test('20 checkouts in a rolling 24 h, plans and packs together; then 429 with a sentence and when to come back', { skip }, async () => {
  await pool.query(
    `INSERT INTO usage_events (user_id, kind, detail, created_at)
     SELECT $1::uuid, 'billing_checkout_opened', '{}'::jsonb, now() - interval '23 hours' FROM generate_series(1, 18)
     UNION ALL SELECT $1::uuid, 'billing_checkout_opened', '{}'::jsonb, now() - interval '25 hours' FROM generate_series(1, 9)`, [user.user_id]);
  assert.equal((await buy(PACK)).status, 200);
  assert.equal((await buy({ plan_code: 'pro' })).status, 200);
  for (const body of [{ plan_code: 'pro' }, PACK]) {
    const r = await buy(body);
    assert.equal(r.status, 429);
    assert.deepEqual(r.body, { error: 'You’ve opened checkout many times today. Please try again tomorrow.', code: 'RATE_LIMITED' });
    assert.ok(Number(r.headers['Retry-After']) > 3500 && Number(r.headers['Retry-After']) <= 3600, r.headers['Retry-After']);
  }
  await later('1 hour');
  assert.equal((await buy(PACK)).status, 200, 'the oldest are over a day old');
});

test('attempts that opened nothing do not use up the day', { skip }, async () => {
  const pro = idOf(await buy({ plan_code: 'pro' }));
  cs[pro].onExpire = () => { throw stripeErr('no', { statusCode: 400 }); };
  for (let i = 0; i < 21; i += 1) { await later(); assert.equal((await buy({ plan_code: 'studio' })).status, 502); }
  await later(); assert.equal((await buy(PACK)).status, 200);
});

test('attempts that open nothing still count for the minute: the fourth makes no Stripe call', { skip }, async () => {
  h.harness.subsListError = stripeErr('down', { statusCode: 500 });
  for (let i = 0; i < 3; i += 1) assert.equal((await buy({ plan_code: 'pro' })).status, 502);
  const before = h.calls.length;
  assert.equal((await buy({ plan_code: 'pro' })).status, 429);
  assert.equal(h.calls.length, before);
});

test('six checkouts at the same moment: three open', { skip }, async () => {
  const rs = (await quiet(async () => ({ all: await Promise.all(Array.from({ length: 6 }, () =>
    checkout.POST({ headers: new Headers({ origin: 'https://stem-loops.com', host: 'stem-loops.com' }), json: async () => PACK }))) }))).all;
  assert.deepEqual(rs.map((x) => x.status).sort(), [200, 200, 200, 429, 429, 429]);
});

test('more than 20 opened: the wait is until fewer than 20 are left', { skip }, async () => {
  await pool.query(
    `INSERT INTO usage_events (user_id, kind, detail, created_at)
     SELECT $1::uuid, 'billing_checkout_opened', '{}'::jsonb, now() - interval '23 hours' FROM generate_series(1, 2)
     UNION ALL SELECT $1::uuid, 'billing_checkout_opened', '{}'::jsonb, now() - interval '10 hours' FROM generate_series(1, 20)`, [user.user_id]);
  const r = await buy(PACK);
  assert.equal(r.status, 429);
  const wait = Number(r.headers['Retry-After']);
  assert.ok(wait > 14 * 3600 - 60 && wait <= 14 * 3600, String(wait));
});

test('a checkout that could not be counted still reaches the customer', { skip }, async () => {
  globalThis.__opDb = { ...db, query: (t, p) => (/billing_checkout_opened/.test(t) ? Promise.reject(new Error('down')) : db.query(t, p)) };
  assert.equal((await buy(PACK)).status, 200);
});

test('expiring: 30 s at most, a new idempotency key each time, a session that is gone or a payment one is passed over', { skip }, async () => {
  const pro = idOf(await buy({ plan_code: 'pro' }));
  const real = h.provider.expireOpenPlanCheckouts;
  let left;
  h.provider.expireOpenPlanCheckouts = function (c, deadline, ...rest) { left = deadline - Date.now(); return real.call(this, c, deadline, ...rest); };
  cs[pro].onExpire = () => { throw stripeErr('Rate limited', { statusCode: 429 }); };
  assert.equal((await buy({ plan_code: 'studio' })).status, 502);
  assert.ok(left > 25_000 && left <= 30_000, String(left));
  cs.cs_payment = { id: 'cs_payment', status: 'open', mode: 'payment', metadata: { plan_code: 'pro' }, customer: cus };
  cs[pro].onExpire = () => { delete cs[pro]; throw stripeErr('No such session', { statusCode: 404, code: 'resource_missing' }); };
  assert.equal((await buy({ plan_code: 'studio' })).status, 200);
  assert.equal(cs.cs_payment.status, 'open');
  assert.equal(expireKeys.length, 2);
  assert.ok(expireKeys[0] && expireKeys[0] !== expireKeys[1]);
});

test('3 a minute is unchanged, and now says when to come back', { skip }, async () => {
  for (let i = 0; i < 3; i += 1) assert.equal((await buy(PACK)).status, 200);
  const r = await buy(PACK);
  assert.deepEqual([r.status, r.body.error, r.headers['Retry-After']], [429, 'Too many checkout attempts. Wait a moment.', '60']);
});

// ── 2. the alerts ───────────────────────────────────────────────────────────────────────────

const send = (evt) => quiet(() => deliver(hook, evt));
const alerts = () => state.sentry.filter((x) => x.kind === 'message');
/** Alerts with the same fingerprint are one Sentry issue. */
const issues = () => new Set(alerts().map((x) => JSON.stringify(x.opts.fingerprint)));
const noAddress = (r) => assert.doesNotMatch(JSON.stringify(state.sentry) + r.lines.join('\n'), /@/, 'no email address');
const subscribed = (id, over = {}) => envelope('customer.subscription.created', subscriptionFixture({ id, customer: cus, metadata: { user_id: user.user_id }, ...over }));

test('a second live subscription: one issue however many events follow; a third is a new one', { skip }, async () => {
  const [a, b, c] = ['a', 'b', 'c'].map((x) => `sub_${x}_${user.user_id}`);
  assert.equal((await send(subscribed(a))).status, 200);
  assert.equal(alerts().length, 0);
  let r;
  for (const id of [b, b, a, b]) { r = await send(subscribed(id)); assert.equal(r.status, 200); }
  assert.equal(issues().size, 1);
  assert.deepEqual(alerts()[0].opts.extra, { user: user.user_id, subscriptions: [a, b] });
  noAddress(r);
  await send(subscribed(c));
  assert.equal(issues().size, 2);
});

test('a failed alert send is raised again by the next event', { skip }, async () => {
  const [a, b] = ['a', 'b'].map((x) => `sub_${x}_${user.user_id}`);
  await send(subscribed(a));
  const real = state.sentry; state.sentry = { push: () => { throw new Error('down'); } };
  await send(subscribed(b)); state.sentry = real;
  await send(subscribed(b));
  assert.equal(alerts().length, 1);
});

test('a second subscription that is past_due alerts', { skip }, async () => {
  await send(subscribed(`sub_a_${user.user_id}`));
  await send(subscribed(`sub_b_${user.user_id}`, { status: 'past_due' }));
  assert.equal(alerts().length, 1);
});

test('an event for a plan that already ended raises nothing', { skip }, async () => {
  const [old, a, b] = ['old', 'a', 'b'].map((x) => `sub_${x}_${user.user_id}`);
  await send(subscribed(old));
  await send(envelope('customer.subscription.deleted', subscriptionFixture({ id: old, customer: cus, status: 'canceled', metadata: { user_id: user.user_id } })));
  for (const id of [a, b]) await send(subscribed(id));
  assert.equal(alerts().length, 1);
  await send(subscribed(old));
  assert.equal(alerts().length, 1);
});

test('two subscriptions written at the same moment: still one issue', { skip }, async () => {
  const ids = ['a', 'b'].map((x) => `sub_${x}_${user.user_id}`);
  const rs = (await quiet(async () => ({ all: await Promise.all(ids.map((id) => deliver(hook, subscribed(id)))) }))).all;
  assert.deepEqual(rs.map((x) => x.status), [200, 200]);
  assert.equal(issues().size, 1);
});

test('no alert: a replaced (canceled) plan, one never paid, or a comped plan beside a real one', { skip }, async () => {
  const old = `sub_old_${user.user_id}`;
  await send(subscribed(old));
  await send(envelope('customer.subscription.deleted', subscriptionFixture({ id: old, customer: cus, status: 'canceled', metadata: { user_id: user.user_id } })));
  await send(subscribed(`sub_incomplete_${user.user_id}`, { status: 'incomplete' }));
  await pool.query(
    `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan_code, status, current_period_start, current_period_end)
     VALUES ($1, 'stripe', $2, 'pro', 'active', now(), now() + interval '1 year')`, [user.user_id, `comp_${user.user_id}`]);
  assert.equal((await send(subscribed(`sub_new_${user.user_id}`))).status, 200);
  assert.deepEqual(alerts(), []);
});

test('the second-subscription check failing changes nothing for Stripe', { skip }, async () => {
  await send(subscribed(`sub_a_${user.user_id}`));
  globalThis.__routeDb = { ...db, query: (t, p) => (/NOT starts_with/.test(t) ? Promise.reject(new Error('down')) : db.query(t, p)) };
  assert.equal((await send(subscribed(`sub_b_${user.user_id}`))).status, 200);
});

// ── 3. a cancelled plan ─────────────────────────────────────────────────────────────────────

const withDb = (code) => code.replace(/from ['"]@\/lib\/db['"]/g, `from '${dataUrl('export const db = { query: (...a) => globalThis.__opDb.query(...a) };')}'`);
const endingMod = skip ? null : await import(dataUrl(withDb(toJs('src/lib/billing/plan-ending.ts'))
  .replace(/from ['"]@\/lib\/billing\/entitlements['"]/g, `from '${dataUrl(withDb(toJs('src/lib/billing/entitlements.ts')))}'`)
  .replace(/from ['"]@\/lib\/billing\/portal-eligibility['"]/g, `from '${dataUrl("export const billingProviderName = () => 'stripe';")}'`)));
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
/** Running until `end`, cancelled the way `how` says. */
const running = (id, end, how = {}) => {
  const x = subscriptionFixture({ id, customer: cus, metadata: { user_id: user.user_id }, cancel_at: null, cancel_at_period_end: false, ...how });
  x.items = { ...x.items, data: x.items.data.map((i) => ({ ...i, current_period_start: end - 30 * DAY, current_period_end: end })) };
  return x;
};

for (const [name, how] of [['cancel_at_period_end', (end) => ({ cancel_at_period_end: true, cancel_at: end })], ['only a cancel_at date', (end) => ({ cancel_at: end })]]) {
  test(`a plan cancelled with ${name}: Account gets the end date, and none again once it is resumed`, { skip }, async () => {
    const id = `sub_${user.user_id}`; const end = now() + 20 * DAY;
    await send(envelope('customer.subscription.created', running(id, end)));
    assert.equal(await endingMod.planEndsAt(user.user_id), null, 'it renews');
    h.subs[id] = running(id, end, how(end));
    assert.equal((await send(envelope('customer.subscription.updated', h.subs[id]))).status, 200);
    assert.equal(await endingMod.planEndsAt(user.user_id), new Date(end * 1000).toISOString());
    h.subs[id] = running(id, end);
    await send(envelope('customer.subscription.updated', h.subs[id]));
    assert.equal(await endingMod.planEndsAt(user.user_id), null, 'resumed');
  });
}

test('no end date: a later cancel_at, a second plan that renews, a period already over, another user, a failed read', { skip }, async () => {
  const id = `sub_${user.user_id}`; const end = now() + 20 * DAY;
  await send(envelope('customer.subscription.created', running(id, end, { cancel_at: end + 40 * DAY })));
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
  await pool.query('UPDATE subscriptions SET cancel_at_period_end = true WHERE user_id = $1', [user.user_id]);
  assert.ok(await endingMod.planEndsAt(user.user_id));
  assert.equal(await endingMod.planEndsAt(randomUUID()), null);
  await send(envelope('customer.subscription.created', running(`${id}_b`, end)));
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
  await pool.query(`UPDATE subscriptions SET cancel_at_period_end = true, current_period_end = now() - interval '1 day' WHERE user_id = $1`, [user.user_id]);
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
  globalThis.__opDb = { ...db, query: () => Promise.reject(new Error('down')) };
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
});

test('a cancelled plan that is trialing still gets its end date; a paused one does not; another provider’s neither', { skip }, async () => {
  const id = `sub_${user.user_id}`; const end = now() + 20 * DAY;
  await send(envelope('customer.subscription.created', running(id, end, { cancel_at_period_end: true, cancel_at: end })));
  assert.equal(await endingMod.planEndsAt(user.user_id, 'paddle'), null);
  await pool.query(`UPDATE subscriptions SET status = 'trialing' WHERE user_id = $1`, [user.user_id]);
  assert.equal(await endingMod.planEndsAt(user.user_id), new Date(end * 1000).toISOString());
  await pool.query(`UPDATE subscriptions SET status = 'paused' WHERE user_id = $1`, [user.user_id]);
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
});

test('a cancelled past_due plan ends with its 7 days of grace, not with the unpaid period; none once they are over', { skip }, async () => {
  const id = `sub_${user.user_id}`; const end = now() + 28 * DAY;
  await send(envelope('customer.subscription.created', running(id, end, { cancel_at_period_end: true, cancel_at: end })));
  await pool.query(`UPDATE subscriptions SET status = 'past_due' WHERE user_id = $1`, [user.user_id]);
  assert.equal(await endingMod.planEndsAt(user.user_id), new Date((end - 23 * DAY) * 1000).toISOString());
  await pool.query(`UPDATE subscriptions SET current_period_start = now() - interval '8 days' WHERE user_id = $1`, [user.user_id]);
  assert.equal(await endingMod.planEndsAt(user.user_id), null);
});

test('the second look gets 15 s at most', { skip }, async () => {
  const real = h.provider.expireOpenPlanCheckouts; const left = [];
  h.provider.expireOpenPlanCheckouts = function (c, deadline, ...rest) { left.push(deadline - Date.now()); return real.call(this, c, deadline, ...rest); };
  try { assert.equal((await buy({ plan_code: 'pro' })).status, 200); } finally { h.provider.expireOpenPlanCheckouts = real; }
  assert.equal(left.length, 2);
  assert.ok(left[1] > 12_000 && left[1] <= 15_000, String(left[1]));
});

test('what an update says about before: either field', { skip }, async () => {
  const end = now() + 20 * DAY;
  for (const [prev, want] of [[{ cancel_at: null }, false], [{ cancel_at: end }, true], [{ cancel_at_period_end: false, cancel_at: null }, false],
    [{ cancel_at_period_end: true, cancel_at: end }, true], [{ cancel_at_period_end: true }, true], [{ status: 'active' }, undefined]]) {
    const evt = envelope('customer.subscription.updated', running('sub_x', end));
    evt.data.previous_attributes = prev;
    const { body, signature } = sign(evt);
    const got = await h.provider.handleWebhook(body, signature);
    assert.equal(got.previous.cancelAtPeriodEnd, want, JSON.stringify(prev));
  }
});

test('a refund or a dispute on a plan payment: 200 as before, and one alert each', { skip }, async () => {
  const charge = { id: `ch_${user.user_id}`, object: 'charge', payment_intent: `pi_${user.user_id}`, refunded: true, amount_refunded: 1200, billing_details: { email: user.email } };
  let r = await send(envelope('charge.refunded', charge));
  assert.equal(r.status, 200);
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].message, /^Refund on a payment/);
  assert.equal(alerts()[0].opts.extra.charge, charge.id);
  r = await send(envelope('charge.dispute.created', disputeFixture({ charge: charge.id, payment_intent: charge.payment_intent })));
  assert.equal(r.status, 200);
  assert.equal(alerts().length, 2);
  assert.match(alerts()[1].message, /^Dispute on a payment/);
  assert.notDeepEqual(alerts()[0].opts.fingerprint, alerts()[1].opts.fingerprint);
  noAddress(r);
});

test('paid but nothing granted: 500 as before, one alert per payment, and a redelivery joins the same issue', { skip }, async () => {
  const nobody = randomUUID().slice(0, 8);
  const pack = creditSessionFixture({ id: `cs_${nobody}`, customer: `cus_${nobody}`, payment_intent: `pi_${nobody}`, customer_details: { email: `payer-${nobody}@example.com` } });
  stripeSession(h, pack);
  const sub = `sub_${user.user_id}`;
  const invoice = (over) => invoiceFixture({ id: `in_${randomUUID()}`, customer: cus, parent: { type: 'subscription_details', subscription_details: { subscription: sub, metadata: {} } }, ...over });
  const unknownPrice = subscriptionFixture({ id: sub, customer: cus });
  unknownPrice.items = { object: 'list', data: [{ ...unknownPrice.items.data[0], price: { id: 'price_unknown', object: 'price' } }] };
  const cases = {
    'a pack whose buyer is unknown': [envelope('checkout.session.completed', pack), 'credit_purchase_completed', `pi_${nobody}`],
    'an invoice whose payer is unknown': [envelope('invoice.paid', invoice({ id: `in_${nobody}`, customer: `cus_${nobody}`, parent: { type: 'subscription_details', subscription_details: { subscription: `sub_${nobody}`, metadata: {} } } })), 'invoice_paid', `in_${nobody}`],
    'an invoice for a price we do not know': [envelope('invoice.paid', invoice({ id: `in_p${nobody}` })), 'invoice_paid', `in_p${nobody}`, () => { h.subs[sub] = unknownPrice; }],
    'the database failing on a purchase': [envelope('checkout.session.completed', stripeSession(h, { ...pack, id: `cs_d${nobody}`, payment_intent: `pi_d${nobody}`, metadata: { ...pack.metadata, user_id: user.user_id } })), 'credit_purchase_completed', `pi_d${nobody}`,
      () => { globalThis.__routeDb = { ...db, query: (t, p) => (/INSERT INTO credit_purchases/.test(t) ? Promise.reject(new Error(`Key (email)=(${user.email}) is wrong`)) : db.query(t, p)) }; }],
  };
  for (const [name, [evt, type, ref, before]] of Object.entries(cases)) {
    state.sentry.length = 0;
    before?.();
    const r = await send(evt);
    assert.deepEqual([r.status, r.body], [500, { error: 'handler_error' }], name);
    assert.equal(alerts().length, 1, name);
    const [{ message, opts }] = alerts();
    assert.match(message, /^Customer paid but nothing was granted yet/, name);
    assert.deepEqual([opts.extra.event, opts.extra.ref, opts.fingerprint], [type, ref, ['billing-webhook', 'not-handled', type, ref]], name);
    assert.doesNotMatch(JSON.stringify(state.sentry) + r.lines.join('\n'), /@/, name);
    await send(evt);
    assert.deepEqual(alerts()[1].opts.fingerprint, opts.fingerprint, name);
    globalThis.__routeDb = db;
  }
});

test('Stripe cannot be read back: 500 as before, one alert per payment, no email address', { skip }, async () => {
  const n = randomUUID().slice(0, 8);
  h.harness.sessionRetrieveError = stripeErr(`timeout for ${user.email}`);
  for (const id of [`cs_1${n}`, `cs_1${n}`, `cs_2${n}`]) {
    const r = await send(envelope('checkout.session.completed', creditSessionFixture({ id })));
    assert.deepEqual([r.status, r.body], [500, { error: 'provider_unavailable' }]);
    noAddress(r);
  }
  assert.equal(alerts().length, 3);
  assert.equal(issues().size, 2);
  assert.match(alerts()[0].message, /^Customer paid but nothing was granted yet/);
  assert.equal(alerts()[0].opts.extra.read, `checkout.sessions.retrieve(cs_1${n})`);

  state.sentry.length = 0;
  const sub = subscriptionFixture({ id: `sub_${n}`, customer: cus });
  sub.items = { object: 'list', data: [{ ...sub.items.data[0], price: { id: 'price_unknown', object: 'price' } }] };
  h.harness.retrieveErrors = { [sub.id]: stripeErr('timeout') };
  assert.equal((await send(envelope('customer.subscription.updated', sub))).status, 500);
  assert.match(alerts()[0].message, /^Billing event could not be handled/);
});

test('an early fraud warning: 200, and one alert per charge; a failed card raises nothing', { skip }, async () => {
  const warning = (charge) => envelope('radar.early_fraud_warning.created',
    { id: `issfr_${charge}`, object: 'radar.early_fraud_warning', charge, payment_intent: `pi_${charge}`, fraud_type: 'made_with_stolen_card', actionable: true });
  let r;
  for (const c of ['ch_1', 'ch_1', 'ch_2']) { r = await send(warning(c)); assert.equal(r.status, 200); }
  assert.match(alerts()[0].message, /^Early fraud warning on a payment/);
  assert.deepEqual(alerts()[0].opts.extra, { eventType: 'radar.early_fraud_warning.created', charge: 'ch_1', payment_intent: 'pi_ch_1', fraud_type: 'made_with_stolen_card', actionable: true });
  assert.equal(issues().size, 2);
  noAddress(r);
  state.sentry.length = 0;
  assert.equal((await send(envelope('charge.failed', { id: 'ch_3', object: 'charge' }))).status, 200);
  assert.deepEqual(alerts(), []);
});

test('the log line for a pack without a known buyer has no email address or customer id', { skip }, async () => {
  const n = randomUUID().slice(0, 8);
  const pack = stripeSession(h, creditSessionFixture({ id: `cs_${n}`, customer: `cus_${n}`, payment_intent: `pi_${n}`, customer_details: { email: `payer-${n}@example.com` } }));
  const r = await send(envelope('checkout.session.completed', pack));
  const line = r.lines.find((l) => l.includes('UNFULFILLED PAYMENT'));
  assert.ok(line);
  assert.doesNotMatch(line, /@|cus_/);
});
