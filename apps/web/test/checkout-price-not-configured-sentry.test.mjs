// #846 item 3: a missing STRIPE_PRICE_* env var makes the provider throw
// PriceNotConfiguredError (test/stripe-price-fail-closed.test.mjs pins that).
// The checkout route must turn it into ONE clearly-tagged, fingerprinted Sentry
// message per env var -- and the browser must still see only CHECKOUT_FAILED.
//
// The route is loaded through the usual data-URL transpile with a stub provider
// (fakes only, no network). @sentry/nextjs is the recording stub in
// test/helpers/pure-libs.mjs; captures land in globalThis.__pureLibsSentry.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { wirePureLibs } from './helpers/pure-libs.mjs';

process.env.BILLING_CHECKOUT_ENABLED = 'true';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const hcaptchaStub = dataUrl(`export async function verifyHcaptchaToken() { return { success: true }; }`);
const nextStub = dataUrl(`
  export class NextRequest {}
  export class NextResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
    static json(body, init = {}) { return new NextResponse(body, init); }
  }`);
const authStub = dataUrl(`
  export async function getUser() {
    return { user_id: '00000000-0000-0000-0000-000000000001', email: 'a@example.com' };
  }`);
// The session-create methods throw whatever globalThis.__t.throwErr is (null -> succeed).
// The real PriceNotConfiguredError shape: name + envName + a message naming the var.
const billingStub = dataUrl(`
  const go = async () => {
    const e = globalThis.__t.throwErr;
    if (e) throw e;
    return { sessionId: 'cs_1', url: 'https://checkout.test/x' };
  };
  export function getBillingProvider() {
    return {
      name: 'stripe',
      createCustomer: async () => ({ providerCustomerId: 'cus_test' }),
      createCreditPurchaseSession: go,
      createCheckoutSession: go,
      applyPromoCode: async () => {},
    };
  }`);
const dbStub = dataUrl(`
  export const db = {
    tx: async (fn) => fn({ query: async (sql) => (/COUNT/.test(sql) ? { rows: [{ n: '0' }] } : { rows: [] }) }),
    query: async () => ({ rows: [] }),
  };`);

async function loadRoute() {
  const js = toJs(read('src/app/api/billing/checkout/route.ts'))
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${authStub}'`)
    .replace(/from ['"]@\/lib\/billing['"]/g, `from '${billingStub}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/hcaptcha['"]/g, `from '${hcaptchaStub}'`);
  return import(dataUrl(wirePureLibs(js)) + '#' + Math.random());
}

const makeReq = (body) => ({
  headers: new Headers({ origin: 'https://stem-loops.com', host: 'stem-loops.com' }),
  json: async () => body,
});

const post = async (body) => {
  const o = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const res = await (await loadRoute()).POST(makeReq(body));
    return { res, logged };
  } finally {
    console.error = o;
  }
};

function priceErr(envName, value) {
  // Mirrors PriceNotConfiguredError (lib/billing/providers/stripe.ts): the route
  // matches it by name. `value` is a fake pasted secret that must never travel.
  const e = new Error(`${envName} is not a Stripe price id: checkout refused (fail closed, no fallback price).`);
  e.name = 'PriceNotConfiguredError';
  e.envName = envName;
  if (value) e.rawValue = value;
  return e;
}

const PACK = { pack_code: 'credits_60', hcaptcha_token: 't' };
const PLAN = { plan_code: 'pro' };

beforeEach(() => {
  globalThis.__t = { throwErr: null };
  globalThis.__pureLibsSentry = [];
});

for (const [label, body, envName] of [
  ['credit pack', PACK, 'STRIPE_PRICE_CREDITS_60'],
  ['plan', PLAN, 'STRIPE_PRICE_PRO_MONTHLY'],
]) {
  test(`${label}: PriceNotConfiguredError -> one tagged, fingerprinted Sentry message; browser sees only CHECKOUT_FAILED`, async () => {
    globalThis.__t.throwErr = priceErr(envName, 'sk_live_FakePastedValue0000');
    const { res, logged } = await post(body);

    assert.equal(res.status, 502);
    assert.deepEqual(res.body, { error: 'We could not start checkout.', code: 'CHECKOUT_FAILED' });
    assert.ok(!JSON.stringify(res.body).includes(envName), 'the browser never sees the env name');

    const s = globalThis.__pureLibsSentry;
    assert.equal(s.length, 1, 'exactly one capture');
    const { kind, message, opts } = s[0];
    assert.equal(kind, 'message', 'captureMessage, not captureException (no error object travels)');
    assert.equal(message, `billing checkout: price not configured (${envName})`);
    assert.equal(opts.level, 'error');
    assert.deepEqual(opts.tags, {
      route: 'api/billing/checkout',
      billing_alert: 'price_not_configured',
      price_env: envName,
    });
    assert.deepEqual(opts.fingerprint, ['billing-checkout', 'PRICE_NOT_CONFIGURED', envName]);
    assert.ok(!JSON.stringify(s).includes('sk_live_'), 'no env value reaches Sentry');
    assert.equal(opts.extra, undefined, 'nothing beyond name, tags and fingerprint');

    // The server log line is unchanged: it still names the variable.
    assert.ok(logged.some((l) => l.includes('[billing/checkout] failed:') && l.includes(envName)));
  });
}

test('fingerprint is per env var and stable across requests', async () => {
  globalThis.__t.throwErr = priceErr('STRIPE_PRICE_CREDITS_20');
  await post({ pack_code: 'credits_20', hcaptcha_token: 't' });
  await post({ pack_code: 'credits_20', hcaptcha_token: 't' });
  globalThis.__t.throwErr = priceErr('STRIPE_PRICE_STUDIO_MONTHLY');
  await post({ plan_code: 'studio' });
  const fps = globalThis.__pureLibsSentry.map((c) => c.opts.fingerprint.join('|'));
  assert.equal(fps.length, 3);
  assert.equal(fps[0], fps[1]);
  assert.notEqual(fps[0], fps[2]);
});

test('an envName that is not a STRIPE_PRICE_* name is reported as unknown (bounded tag, no echo)', async () => {
  for (const bad of [
    'price_1AbcPasted', 'STRIPE_SECRET_KEY', 'stripe_price_pro', '', 42, undefined,
    'STRIPE_PRICE_PRO_MONTHLY=price_1Pasted', 'x STRIPE_PRICE_PRO_MONTHLY', 'STRIPE_PRICE_' + 'A'.repeat(41),
  ]) {
    globalThis.__pureLibsSentry = [];
    const e = priceErr('x');
    e.envName = bad;
    globalThis.__t.throwErr = e;
    const { res } = await post(PACK);
    assert.equal(res.status, 502);
    const [{ opts, message }] = globalThis.__pureLibsSentry;
    assert.equal(opts.tags.price_env, 'unknown', `envName ${JSON.stringify(bad)}`);
    assert.deepEqual(opts.fingerprint, ['billing-checkout', 'PRICE_NOT_CONFIGURED', 'unknown']);
    if (typeof bad === 'string' && bad) assert.ok(!message.includes(bad));
  }
});

test('any other checkout failure is NOT reported as a price alert', async () => {
  for (const err of [new Error('Stripe API down'), Object.assign(new Error('x'), { envName: 'STRIPE_PRICE_PRO_MONTHLY' }), 'a string']) {
    globalThis.__pureLibsSentry = [];
    globalThis.__t.throwErr = err;
    const { res } = await post(PLAN);
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'CHECKOUT_FAILED');
    assert.deepEqual(globalThis.__pureLibsSentry, []);
  }
});

test('a successful checkout reports nothing', async () => {
  const { res } = await post(PACK);
  assert.equal(res.status, 200);
  assert.deepEqual(globalThis.__pureLibsSentry, []);
});

test('a throwing Sentry SDK does not change the 502 CHECKOUT_FAILED answer', async () => {
  // The stub records only into arrays, so an Array subclass whose push throws
  // stands in for an SDK that throws from captureMessage.
  class Boom extends Array { push() { throw new Error('sentry down'); } }
  globalThis.__pureLibsSentry = new Boom();
  globalThis.__t.throwErr = priceErr('STRIPE_PRICE_CREDITS_180');
  const { res } = await post({ pack_code: 'credits_180', hcaptcha_token: 't' });
  assert.equal(res.status, 502);
  assert.equal(res.body.code, 'CHECKOUT_FAILED');
});

test('route source: the alert is wired from the catch path and the route still imports no provider module', () => {
  const src = read('src/app/api/billing/checkout/route.ts');
  assert.match(src, /err\.name === 'PriceNotConfiguredError'\) reportPriceNotConfigured\(err\)/);
  assert.doesNotMatch(src, /from ['"][^'"]*providers\/stripe['"]/,'matched by name; the route does not import the Stripe provider');
});
