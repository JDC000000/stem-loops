// Founding-member offer (29B; Jon 2026-12-18): the money path end to end, with the REAL
// StripeProvider (test/helpers/billing-harness.mjs: network blocked, calls recorded).
//
//   1. Provider: annual Pro checkout sells STRIPE_PRICE_PRO_ANNUAL (fail closed like every SKU);
//      the founding coupon rides as discounts[] with NO allow_promotion_codes (Stripe refuses
//      both) and metadata.founding_coupon_id; monthly checkout params are unchanged.
//   2. Reverse lookup: an annual Pro subscription grants plan 'pro' exactly like monthly.
//   3. Webhook: a completed founding checkout is recorded once per subscription (Stripe retries
//      are no-ops); a missing table (migration 049 not applied) alerts and answers 200; any other
//      DB failure answers 500 (Stripe retries); nothing is recorded unless metadata AND discounts
//      both name the coupon.
//   4. Route: POST /api/billing/checkout validates billing_interval / offer, refuses a closed or
//      already-used founding offer with 409 FOUNDING_OFFER_CLOSED before any Stripe call, and
//      passes the coupon to the real provider when open.
// Every id and env value is a fake placeholder.
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import {
  PRICE, WEB, loadStripeProvider, loadWebhookRoute, makeState, envelope, deliver, sign,
  subscriptionFixture, setStripeEnv, dataUrl,
} from './helpers/billing-harness.mjs';
import { wirePureLibs } from './helpers/pure-libs.mjs';

const USER = '11111111-1111-1111-1111-111111111111';
const COUPON = 'founding100';
const START = Date.parse('2026-12-30T07:00:00Z');
const END = Date.parse('2027-03-15T07:00:00Z');
const MID = Date.parse('2027-01-15T12:00:00Z');
const FOUNDING_ENV = {
  FOUNDING_OFFER: 'on',
  STRIPE_COUPON_FOUNDING: COUPON,
  STRIPE_PRICE_PRO_ANNUAL: PRICE.pro_annual,
  PRO_ANNUAL_PRICE_CAD_CENTS: '5988',
  BILLING_CHECKOUT_ENABLED: 'true',
};
const TOUCHED = [...Object.keys(FOUNDING_ENV), 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_PRO_MONTHLY', 'STRIPE_PRICE_STUDIO_MONTHLY'];

let h; let saved; let realNow;
before(async () => { h = await loadStripeProvider(); });
beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map((n) => [n, process.env[n]]));
  setStripeEnv();
  Object.assign(process.env, FOUNDING_ENV);
  h.calls.length = 0;
  realNow = Date.now;
});
afterEach(() => {
  Date.now = realNow;
  for (const [n, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[n]; else process.env[n] = v;
  }
});
const setNow = (ms) => { Date.now = () => ms; };
const quiet = async (fn) => {
  const o = { error: console.error, warn: console.warn, info: console.info };
  console.error = console.warn = console.info = () => {};
  try { return await fn(); } finally { Object.assign(console, o); }
};
const creates = () => h.calls.filter((c) => c.api === 'checkout.sessions.create');
const plan = (opts, promo = null, promoId = null) =>
  h.provider.createCheckoutSession(USER, 'pro', 'https://x/ok', 'https://x/no', promo, promoId, 'cus_1', opts);

// ---- 1. provider ---------------------------------------------------------------

test('provider: monthly Pro params are exactly the pre-29B ones (no options, and explicit month)', async () => {
  const expected = {
    mode: 'subscription',
    line_items: [{ price: PRICE.pro, quantity: 1 }],
    success_url: 'https://x/ok',
    cancel_url: 'https://x/no',
    customer: 'cus_1',
    metadata: { user_id: USER, plan_code: 'pro', price_id: PRICE.pro, promo_code: 'SAVE', stripe_promotion_code_id: 'promo_1' },
    subscription_data: { metadata: { user_id: USER, plan_code: 'pro' } },
    integration_identifier: creates()[0]?.params?.integration_identifier,
    allow_promotion_codes: true,
  };
  await plan(undefined, 'SAVE', 'promo_1');
  await plan({ interval: 'month', couponId: null }, 'SAVE', 'promo_1');
  const [a, b] = creates();
  expected.integration_identifier = a.params.integration_identifier;
  assert.deepEqual(a.params, expected);
  assert.deepEqual(b.params, expected);
  assert.equal('discounts' in a.params, false);
});

test('provider: annual Pro sells STRIPE_PRICE_PRO_ANNUAL; metadata.price_id is that price', async () => {
  await plan({ interval: 'year' });
  const c = creates()[0].params;
  assert.deepEqual(c.line_items, [{ price: PRICE.pro_annual, quantity: 1 }]);
  assert.equal(c.metadata.price_id, PRICE.pro_annual);
  assert.equal(c.metadata.plan_code, 'pro');
  assert.deepEqual(c.subscription_data, { metadata: { user_id: USER, plan_code: 'pro' } });
  assert.equal(c.allow_promotion_codes, true, 'annual without the founding coupon still takes codes');
  assert.equal('discounts' in c, false);
});

test('provider: annual + founding coupon -> discounts[coupon], no allow_promotion_codes, promo dropped', async () => {
  await plan({ interval: 'year', couponId: COUPON }, 'SAVE', 'promo_1');
  const c = creates()[0].params;
  assert.deepEqual(c.discounts, [{ coupon: COUPON }]);
  assert.equal('allow_promotion_codes' in c, false);
  assert.equal(c.metadata.founding_coupon_id, COUPON);
  assert.equal('promo_code' in c.metadata, false);
  assert.equal('stripe_promotion_code_id' in c.metadata, false);
  assert.deepEqual(c.line_items, [{ price: PRICE.pro_annual, quantity: 1 }]);
});

test('provider: STRIPE_PRICE_PRO_ANNUAL unset / malformed -> PriceNotConfiguredError, no Stripe call', async () => {
  for (const v of [undefined, '', 'prod_x']) {
    if (v === undefined) delete process.env.STRIPE_PRICE_PRO_ANNUAL; else process.env.STRIPE_PRICE_PRO_ANNUAL = v;
    h.calls.length = 0;
    await assert.rejects(plan({ interval: 'year', couponId: COUPON }), (e) => e.name === 'PriceNotConfiguredError' && e.envName === 'STRIPE_PRICE_PRO_ANNUAL');
    assert.equal(h.calls.length, 0);
  }
  // Monthly is untouched by the annual env.
  await plan();
  assert.deepEqual(creates()[0].params.line_items, [{ price: PRICE.pro, quantity: 1 }]);
});

test('provider: Studio has no annual price; a coupon on a monthly checkout is refused; unknown interval refused', async () => {
  await assert.rejects(h.provider.createCheckoutSession(USER, 'studio', 'a', 'b', null, null, 'cus_1', { interval: 'year' }), /no annual price/);
  await assert.rejects(plan({ interval: 'month', couponId: COUPON }), /only applied to an annual checkout/);
  await assert.rejects(plan({ couponId: COUPON }), /only applied to an annual checkout/);
  await assert.rejects(plan({ interval: 'week' }), /unknown interval/);
  assert.equal(creates().length, 0);
});

// ---- 2. reverse lookup -----------------------------------------------------------

const annualSub = (over = {}) => {
  const s = subscriptionFixture({ metadata: { user_id: USER }, ...over });
  s.items.data[0].price = { id: PRICE.pro_annual, object: 'price' };
  return s;
};

test('webhook (provider): an annual Pro subscription maps to plan pro with the annual price id', async () => {
  const sub = annualSub();
  h.subs[sub.id] = sub;
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'subscription_upserted');
  assert.equal(ev.subscription.planCode, 'pro');
  assert.equal(ev.subscription.priceId, PRICE.pro_annual);
});

test('webhook (provider): annual env unset -> the annual price is unknown, never guessed as pro', async () => {
  delete process.env.STRIPE_PRICE_PRO_ANNUAL;
  const sub = annualSub();
  h.subs[sub.id] = sub;
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'unhandled');
  assert.equal(ev.eventType, 'customer.subscription.created:unknown_price');
});

test('webhook (provider): an empty annual env does not match an empty price id', async () => {
  process.env.STRIPE_PRICE_PRO_ANNUAL = '';
  delete process.env.STRIPE_PRICE_PRO_MONTHLY;
  const sub = annualSub();
  sub.items.data[0].price.id = '';
  h.subs[sub.id] = sub;
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'unhandled');
});

// ---- 3. webhook: recording the redemption ----------------------------------------

const session = (over = {}) => ({
  id: 'cs_found_1', object: 'checkout.session', mode: 'subscription', status: 'complete', payment_status: 'paid',
  customer: 'cus_f', subscription: 'sub_found_1',
  metadata: { user_id: USER, price_id: PRICE.pro_annual, plan_code: 'pro', founding_coupon_id: COUPON },
  discounts: [{ coupon: COUPON, promotion_code: null }],
  ...over,
});
const completed = (over) => envelope('checkout.session.completed', session(over));

test('webhook (provider): founding coupon reported only when metadata AND discounts name it', async () => {
  const ev = async (over) => {
    const { body, signature } = sign(completed(over));
    return h.provider.handleWebhook(body, signature);
  };
  assert.equal((await ev()).foundingCouponId, COUPON);
  // The expanded coupon object form.
  assert.equal((await ev({ discounts: [{ coupon: { id: COUPON, object: 'coupon' }, promotion_code: null }] })).foundingCouponId, COUPON);
  // Asked for but not applied, applied but not asked for, another coupon, none at all.
  assert.equal((await ev({ discounts: [] })).foundingCouponId, null);
  assert.equal((await ev({ discounts: null })).foundingCouponId, null);
  assert.equal((await ev({ metadata: { user_id: USER, price_id: PRICE.pro_annual } })).foundingCouponId, null);
  assert.equal((await ev({ discounts: [{ coupon: 'other', promotion_code: null }] })).foundingCouponId, null);
  assert.equal((await ev({ discounts: [{ coupon: null, promotion_code: 'promo_x' }] })).foundingCouponId, null);
  // A monthly session is still a subscription checkout of ours (QA-72), with no founding id.
  const m = await ev({ metadata: { user_id: USER, price_id: PRICE.pro }, discounts: [] });
  assert.equal(m.type, 'subscription_checkout_completed');
  assert.equal(m.foundingCouponId, null);
});

async function route(stateOver = {}) {
  const state = Object.assign(makeState(), stateOver);
  state.users.push({ id: USER, email: 'f@example.com' });
  state.customers_billing.push({ user_id: USER, provider: 'stripe', provider_customer_id: 'cus_f' });
  return { state, mod: await loadWebhookRoute(h.provider, state) };
}

test('webhook route: a founding checkout is recorded once; Stripe redeliveries are no-ops', async () => {
  const { state, mod } = await route();
  for (let i = 0; i < 3; i++) {
    const res = await quiet(() => deliver(mod, completed()));
    assert.equal(res.status, 200);
  }
  assert.deepEqual(state.founding, [{ user_id: USER, provider: 'stripe', provider_subscription_id: 'sub_found_1', coupon_id: COUPON }]);
  // A second subscription is a second row.
  await quiet(() => deliver(mod, completed({ id: 'cs_found_2', subscription: 'sub_found_2' })));
  assert.equal(state.founding.length, 2);
});

test('webhook route: no founding coupon applied -> nothing recorded', async () => {
  const { state, mod } = await route();
  assert.equal((await quiet(() => deliver(mod, completed({ discounts: [] })))).status, 200);
  assert.equal((await quiet(() => deliver(mod, completed({ metadata: { user_id: USER, price_id: PRICE.pro } })))).status, 200);
  assert.deepEqual(state.founding, []);
});

test('webhook route: migration 049 not applied (42P01) -> Sentry alert, 200, nothing else breaks', async () => {
  const { state, mod } = await route({ foundingMissing: true });
  const res = await quiet(() => deliver(mod, completed()));
  assert.equal(res.status, 200);
  assert.deepEqual(state.founding, []);
  const alerts = state.sentry.filter((s) => /founding_redemptions missing/.test(s.message));
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0].opts.extra, { subscription: 'sub_found_1' });
});

test('webhook route: any other DB failure on the insert -> 500 so Stripe retries, then it lands', async () => {
  const { state, mod } = await route();
  state.failures.push({ re: /founding_redemptions/, times: 1, code: '08006' });
  assert.equal((await quiet(() => deliver(mod, completed()))).status, 500);
  assert.deepEqual(state.founding, []);
  assert.equal((await quiet(() => deliver(mod, completed()))).status, 200);
  assert.equal(state.founding.length, 1);
});

test('webhook route: an annual Pro subscription event grants Pro exactly like monthly', async () => {
  const { state, mod } = await route();
  const res = await quiet(() => deliver(mod, envelope('customer.subscription.created', annualSub({ customer: 'cus_f' }))));
  assert.equal(res.status, 200);
  assert.equal(state.subscriptions[0]?.plan_code, 'pro');
  assert.equal(state.subscriptions[0]?.status, 'active');
  assert.equal(state.entitlements.find((e) => e.user_id === USER)?.plan_code, 'pro');
});

// ---- 4. checkout route -------------------------------------------------------------

const toJs = (src) => ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const nextStub = dataUrl(`
  export class NextRequest {}
  export class NextResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
    static json(body, init = {}) { return new NextResponse(body, init); }
  }`);
const authStub = dataUrl(`export async function getUser() { return { user_id: '${USER}', email: 'f@example.com' }; }`);
const billingStub = dataUrl(`export const getBillingProvider = () => globalThis.__foundingProvider;`);
const hcaptchaStub = dataUrl(`export async function verifyHcaptchaToken() { return { success: true }; }`);
// The DB the route sees: the rate-limit tx (count 0), no live subscription, a stored customer,
// and the founding reads from globalThis.__foundingDb ({ count, countThrows, used, usedThrows }).
const dbStub = dataUrl(`
  const cfg = () => globalThis.__foundingDb;
  const query = async (sql, params) => {
    cfg().sql.push(sql.replace(/\\s+/g, ' ').trim());
    if (/count\\(\\*\\)::int AS n FROM public\\.founding_redemptions/.test(sql)) {
      if (cfg().countThrows) throw Object.assign(new Error('no table'), { code: '42P01' });
      return { rows: [{ n: cfg().count }] };
    }
    if (/FROM public\\.founding_redemptions WHERE user_id/.test(sql)) {
      if (cfg().usedThrows) throw new Error('down');
      return { rows: cfg().used ? [{ x: 1 }] : [] };
    }
    if (/SELECT provider_customer_id/.test(sql)) return { rows: [{ provider_customer_id: 'cus_f' }] };
    return { rows: [] };
  };
  export const db = {
    query,
    tx: async (fn) => fn({ query: async (sql) => (/COUNT/.test(sql) ? { rows: [{ n: '0' }] } : { rows: [] }) }),
  };`);

let checkout;
async function loadCheckout() {
  const js = toJs(readFileSync(join(WEB, 'src/app/api/billing/checkout/route.ts'), 'utf8'))
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authStub}'`)
    .replace(/from ['"]@\/lib\/billing['"]/g, `from '${billingStub}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/hcaptcha['"]/g, `from '${hcaptchaStub}'`);
  return import(dataUrl(wirePureLibs(js)) + '#' + Math.random());
}
const req = (body) => ({
  headers: new Headers({ origin: 'https://stem-loops.com', host: 'stem-loops.com' }),
  json: async () => body,
});
const post = async (body, db = {}) => {
  globalThis.__foundingProvider = h.provider;
  globalThis.__foundingDb = { count: 0, used: false, sql: [], ...db };
  checkout ??= await loadCheckout();
  return quiet(() => checkout.POST(req(body)));
};
const FOUNDING_BODY = { plan_code: 'pro', billing_interval: 'year', offer: 'founding' };

test('route: input validation (400, no Stripe call): interval, Studio yearly, offer, founding monthly', async () => {
  setNow(MID);
  for (const body of [
    { plan_code: 'pro', billing_interval: 'weekly' },
    { plan_code: 'pro', billing_interval: 1 },
    { plan_code: 'studio', billing_interval: 'year' },
    { pack_code: 'credits_20', billing_interval: 'year', hcaptcha_token: 't' },
    { plan_code: 'pro', billing_interval: 'year', offer: 'friends' },
    { plan_code: 'pro', offer: 'friends' },
    { plan_code: 'pro', billing_interval: 'month', offer: 'friends' },
    { plan_code: 'studio', billing_interval: 'year', offer: 'founding' },
    { plan_code: 'pro', offer: 'founding' },
    { plan_code: 'pro', billing_interval: 'month', offer: 'founding' },
  ]) {
    h.calls.length = 0;
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, 'CHECKOUT_FAILED');
    assert.equal(creates().length, 0);
  }
});

test('route: open offer -> the real provider gets the annual price and the coupon', async () => {
  setNow(MID);
  const res = await post(FOUNDING_BODY, { count: 99 });
  assert.equal(res.status, 200);
  const c = creates().at(-1).params;
  assert.deepEqual(c.line_items, [{ price: PRICE.pro_annual, quantity: 1 }]);
  assert.deepEqual(c.discounts, [{ coupon: COUPON }]);
  assert.equal(c.metadata.founding_coupon_id, COUPON);
});

test('route: a promo code on a founding checkout is not resolved or applied (Stripe takes one discount)', async () => {
  setNow(MID);
  h.calls.length = 0;
  h.harness.netAttempts.length = 0;
  const res = await post({ ...FOUNDING_BODY, promo_code: 'SAVE10' });
  assert.equal(res.status, 200);
  // Nothing reached Stripe's network edge either (resolvePromotionCodeId would list promotion codes).
  assert.deepEqual(h.harness.netAttempts, []);
  assert.equal(h.calls.filter((x) => x.api !== 'checkout.sessions.create' && x.api !== 'subscriptions.list').length, 0);
  assert.equal('promo_code' in creates().at(-1).params.metadata, false);
});

const closedCases = [
  ['sold out (count 100)', MID, { count: 100 }, {}],
  ['count unreadable (049 not applied)', MID, { countThrows: true }, {}],
  ['1 ms before the start', START - 1, {}, {}],
  ['at the end ms', END, {}, {}],
  ['flag off', MID, {}, { FOUNDING_OFFER: 'off' }],
  ['coupon env missing', MID, {}, { STRIPE_COUPON_FOUNDING: '' }],
  ['already used on this account', MID, { used: true }, {}],
  ['per-user read failed', MID, { usedThrows: true }, {}],
];
for (const [name, now, db, envOver] of closedCases) {
  test(`route: ${name} -> 409 FOUNDING_OFFER_CLOSED, no Stripe session`, async () => {
    setNow(now);
    Object.assign(process.env, envOver);
    h.calls.length = 0;
    const res = await post(FOUNDING_BODY, db);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'FOUNDING_OFFER_CLOSED');
    assert.equal(res.body.error, 'The founding offer is not available for this account right now.');
    assert.equal(creates().length, 0);
  });
}

test('route: at the start ms with 0 sold, the offer is open', async () => {
  setNow(START);
  const res = await post(FOUNDING_BODY, { count: 0 });
  assert.equal(res.status, 200);
  assert.deepEqual(creates().at(-1).params.discounts, [{ coupon: COUPON }]);
});

test('route: a closed offer reads nothing per user (count read only), and flag off reads nothing at all', async () => {
  setNow(MID);
  await post(FOUNDING_BODY, { count: 100 });
  assert.equal(globalThis.__foundingDb.sql.filter((s) => /founding_redemptions/.test(s)).length, 1);
  assert.equal(globalThis.__foundingDb.sql.filter((s) => /WHERE user_id = \$1::uuid LIMIT 1/.test(s)).length, 0);
  process.env.FOUNDING_OFFER = 'off';
  await post(FOUNDING_BODY, { count: 0 });
  assert.equal(globalThis.__foundingDb.sql.filter((s) => /founding_redemptions/.test(s)).length, 0);
  // Open: the count, then the per-user check.
  process.env.FOUNDING_OFFER = 'on';
  await post(FOUNDING_BODY, { count: 0 });
  assert.equal(globalThis.__foundingDb.sql.filter((s) => /founding_redemptions/.test(s)).length, 2);
});

test('route: control - a monthly checkout with a promo code does try to resolve it at Stripe', async () => {
  setNow(MID);
  h.harness.netAttempts.length = 0;
  const res = await post({ plan_code: 'pro', promo_code: 'SAVE10' });
  assert.equal(res.status, 200);
  assert.ok(h.harness.netAttempts.some((a) => /promotion_codes/.test(a.path)), JSON.stringify(h.harness.netAttempts));
});

test('route: monthly Pro is unchanged by the offer (no coupon, monthly price, promotion codes allowed)', async () => {
  setNow(MID);
  const res = await post({ plan_code: 'pro' });
  assert.equal(res.status, 200);
  const c = creates().at(-1).params;
  assert.deepEqual(c.line_items, [{ price: PRICE.pro, quantity: 1 }]);
  assert.equal(c.allow_promotion_codes, true);
  assert.equal('discounts' in c, false);
  assert.equal(globalThis.__foundingDb.sql.filter((s) => /founding_redemptions/.test(s)).length, 0, 'no founding read on a monthly checkout');
});

test('route: annual Pro without the offer is refused (400, plain copy): yearly Pro is sold only as the founding offer', async () => {
  // Flag on and inside the window too: the refusal does not depend on the offer being open.
  for (const [now, flag] of [[MID, 'on'], [MID, 'off'], [START - 1, 'on'], [END, 'on']]) {
    setNow(now);
    process.env.FOUNDING_OFFER = flag;
    h.calls.length = 0;
    const res = await post({ plan_code: 'pro', billing_interval: 'year' });
    assert.equal(res.status, 400, `${flag} @ ${now}`);
    assert.equal(res.body.code, 'CHECKOUT_FAILED');
    assert.equal(res.body.error, 'Yearly Pro is only sold as the founding offer.');
    assert.equal(creates().length, 0, 'no Stripe session');
    assert.equal(globalThis.__foundingDb.sql.filter((s) => /founding_redemptions/.test(s)).length, 0, 'no founding read');
  }
  process.env.FOUNDING_OFFER = 'on';
});
