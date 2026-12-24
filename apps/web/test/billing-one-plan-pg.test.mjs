// One plan per customer, and the billing alerts, on real Postgres.
//
//  1. POST /api/billing/checkout: opening a plan checkout expires the customer's older open plan
//     checkouts (never a credit pack's), also when one is completed meanwhile; 20 checkouts per
//     user per rolling 24 h.
//  2. POST /api/billing/webhook: one alert for a second live subscription, for a refund or dispute
//     on a plan payment, and for a payment that granted nothing; the answers to Stripe are the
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
  subscriptionFixture, invoiceFixture, creditSessionFixture, stripeSession, disputeFixture, sentryStubUrl,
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

let h; let user; let cus; let cs; let state; let checkout; let hook;
const stripeErr = (message, extra) => Object.assign(new Error(message), extra);
beforeEach(async () => {
  if (skip) return;
  h = await loadStripeProvider();
  cs = {}; // the customer's checkout sessions at Stripe
  h.harness.install = (c) => {
    const s = c.checkout.sessions;
    s.create = async (p) => { const id = `cs_${randomUUID()}`; cs[id] = { id, status: 'open', mode: p.mode, metadata: p.metadata, customer: p.customer }; return { id, url: `https://checkout.stripe.test/${id}` }; };
    s.list = async (p) => ({ object: 'list', data: Object.values(cs).filter((x) => x.customer === p.customer && x.status === p.status).map((x) => ({ ...x })), has_more: false });
    s.expire = async (id) => {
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

test('20 checkouts in a rolling 24 h, plans and packs together; then 429 with a sentence and when to come back', { skip }, async () => {
  await pool.query(
    `INSERT INTO usage_events (user_id, kind, detail, created_at)
     SELECT $1::uuid, 'billing_checkout_attempt', '{}'::jsonb, now() - interval '23 hours' FROM generate_series(1, 18)
     UNION ALL SELECT $1::uuid, 'billing_checkout_attempt', '{}'::jsonb, now() - interval '25 hours' FROM generate_series(1, 9)`, [user.user_id]);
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

test('3 a minute is unchanged, and now says when to come back', { skip }, async () => {
  for (let i = 0; i < 3; i += 1) assert.equal((await buy(PACK)).status, 200);
  const r = await buy(PACK);
  assert.deepEqual([r.status, r.body.error, r.headers['Retry-After']], [429, 'Too many checkout attempts. Wait a moment.', '60']);
});

// ── 2. the alerts ───────────────────────────────────────────────────────────────────────────

const send = (evt) => quiet(() => deliver(hook, evt));
const alerts = () => state.sentry.filter((x) => x.kind === 'message');
const noAddress = (r) => assert.doesNotMatch(JSON.stringify(state.sentry) + r.lines.join('\n'), /@/, 'no email address');
const subscribed = (id, over = {}) => envelope('customer.subscription.created', subscriptionFixture({ id, customer: cus, metadata: { user_id: user.user_id }, ...over }));

test('a second live subscription: one alert however many events follow; a third is a new one', { skip }, async () => {
  const [a, b, c] = ['a', 'b', 'c'].map((x) => `sub_${x}_${user.user_id}`);
  assert.equal((await send(subscribed(a))).status, 200);
  assert.equal(alerts().length, 0);
  let r;
  for (const id of [b, b, a, b]) { r = await send(subscribed(id)); assert.equal(r.status, 200); }
  assert.equal(alerts().length, 1);
  assert.deepEqual(alerts()[0].opts.extra, { user: user.user_id, subscriptions: [a, b] });
  noAddress(r);
  await send(subscribed(c));
  assert.equal(alerts().length, 2);
});

test('two subscriptions written at the same moment: still exactly one alert', { skip }, async () => {
  const ids = ['a', 'b'].map((x) => `sub_${x}_${user.user_id}`);
  const rs = (await quiet(async () => ({ all: await Promise.all(ids.map((id) => deliver(hook, subscribed(id)))) }))).all;
  assert.deepEqual(rs.map((x) => x.status), [200, 200]);
  assert.equal(alerts().length, 1);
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
    assert.doesNotMatch(JSON.stringify(state.sentry), /@/, `${name}: no email address`);
    await send(evt);
    assert.deepEqual(alerts()[1].opts.fingerprint, opts.fingerprint, name);
    globalThis.__routeDb = db;
  }
});

test('the log line for a pack without a known buyer has no email address or customer id', { skip }, async () => {
  const n = randomUUID().slice(0, 8);
  const pack = stripeSession(h, creditSessionFixture({ id: `cs_${n}`, customer: `cus_${n}`, payment_intent: `pi_${n}`, customer_details: { email: `payer-${n}@example.com` } }));
  const r = await send(envelope('checkout.session.completed', pack));
  const line = r.lines.find((l) => l.includes('UNFULFILLED PAYMENT'));
  assert.ok(line);
  assert.doesNotMatch(line, /@|cus_/);
});
