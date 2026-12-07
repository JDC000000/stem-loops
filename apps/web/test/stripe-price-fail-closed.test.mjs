// Paid-launch gate row 12: Stripe price ids fail closed.
//
// src/lib/billing/providers/stripe.ts used to fall back to hard-coded BC
// sandbox price ids when STRIPE_PRICE_* was unset, so a Production deploy
// missing one would have charged live customers against a test-mode price.
// Now, for EACH of the five env vars, an unset / empty / whitespace-only /
// non-price value makes checkout throw PriceNotConfiguredError at CALL time,
// before any Stripe request, and never at import (the webhook imports the
// same module; the reverse lookup it uses must keep working for the SKUs
// that ARE configured).
//
// Real StripeProvider via test/helpers/billing-harness.mjs (network blocked).
// Every value here is a fake placeholder; no real env value is read.

import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PRICE, WEB, loadStripeProvider, setStripeEnv, sign, envelope, subscriptionFixture,
} from './helpers/billing-harness.mjs';

const USER = '11111111-1111-1111-1111-111111111111';
const SANDBOX_FALLBACKS = [
  'price_1UXmVkLrVEo8Syzr4hhA6nW8', 'price_1UXmVlLrVEo8SyzrG2giylaj',
  'price_1UXmVmLrVEo8SyzrZoUF64Ji', 'price_1UXmVmLrVEo8SyzrzdLgw02p',
  'price_1UXmVnLrVEo8SyzrOb1nASza',
];

// env var -> [sku, how checkout for that sku is started, harness price]
const CASES = {
  STRIPE_PRICE_PRO_MONTHLY: ['pro', 'plan', PRICE.pro],
  STRIPE_PRICE_STUDIO_MONTHLY: ['studio', 'plan', PRICE.studio],
  STRIPE_PRICE_CREDITS_20: ['credits_20', 'pack', PRICE.credits_20],
  STRIPE_PRICE_CREDITS_60: ['credits_60', 'pack', PRICE.credits_60],
  STRIPE_PRICE_CREDITS_180: ['credits_180', 'pack', PRICE.credits_180],
};
const ENV_NAMES = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', ...Object.keys(CASES)];

let h; let saved;
before(async () => { h = await loadStripeProvider(); });
beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
  setStripeEnv();
  h.calls.length = 0;
});
afterEach(() => {
  for (const [n, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[n]; else process.env[n] = v;
  }
});

const start = (sku, kind) => (kind === 'plan'
  ? h.provider.createCheckoutSession(USER, sku, 'https://x/ok', 'https://x/no', null, null, 'cus_1')
  : h.provider.createCreditPurchaseSession(USER, sku, 'https://x/ok', 'https://x/no', null, null, 'cus_1'));

const setEnv = (name, v) => { if (v === undefined) delete process.env[name]; else process.env[name] = v; };

const refused = async (name, sku, kind, why) => {
  h.calls.length = 0;
  await assert.rejects(start(sku, kind), (err) => {
    assert.equal(err.name, 'PriceNotConfiguredError');
    assert.equal(err.envName, name);
    assert.match(err.message, new RegExp(`^${name} ${why}`));
    assert.match(err.message, /fail closed/);
    return true;
  });
  assert.equal(h.calls.length, 0, `${name}: no Stripe call when the price is not configured`);
};

for (const [name, [sku, kind, price]] of Object.entries(CASES)) {
  test(`${name} unset: ${sku} checkout fails closed, no Stripe call, no fallback`, async () => {
    setEnv(name, undefined);
    await refused(name, sku, kind, 'is not set or is empty');
  });

  test(`${name} empty or whitespace: ${sku} checkout fails closed`, async () => {
    for (const v of ['', '   ', '\n']) {
      setEnv(name, v);
      await refused(name, sku, kind, 'is not set or is empty');
    }
  });

  test(`${name} not a price id: ${sku} checkout fails closed`, async () => {
    for (const v of ['prod_abc', 'price_', 'sk_test_x', 'PRICE_abc']) {
      setEnv(name, v);
      await refused(name, sku, kind, 'is not a Stripe price id');
    }
  });

  test(`${name} set: ${sku} checkout sends exactly that price (trimmed)`, async () => {
    setEnv(name, ` ${price}\n`);
    await start(sku, kind);
    const c = h.calls.at(-1);
    assert.equal(c.api, 'checkout.sessions.create');
    assert.deepEqual(c.params.line_items, [{ price, quantity: 1 }]);
    assert.equal(c.params.metadata.price_id, price);
  });

  test(`${name} unset: the OTHER four SKUs still check out`, async () => {
    setEnv(name, undefined);
    for (const [other, [osku, okind, oprice]] of Object.entries(CASES)) {
      if (other === name) continue;
      h.calls.length = 0;
      await start(osku, okind);
      assert.deepEqual(h.calls.at(-1).params.line_items, [{ price: oprice, quantity: 1 }]);
    }
  });
}

test('all five unset: module still imports and every checkout fails closed', async () => {
  for (const n of Object.keys(CASES)) delete process.env[n];
  const fresh = await loadStripeProvider(); // re-imports after setStripeEnv...
  for (const n of Object.keys(CASES)) delete process.env[n]; // ...so clear again
  for (const [name, [sku, kind]] of Object.entries(CASES)) {
    fresh.calls.length = 0;
    const p = kind === 'plan'
      ? fresh.provider.createCheckoutSession(USER, sku, 'https://x/ok', 'https://x/no', null, null, 'cus_1')
      : fresh.provider.createCreditPurchaseSession(USER, sku, 'https://x/ok', 'https://x/no', null, null, 'cus_1');
    await assert.rejects(p, (e) => e.name === 'PriceNotConfiguredError' && e.envName === name);
    assert.equal(fresh.calls.length, 0);
  }
});

test('webhook: Pro set, Studio unset -> a Pro subscription still maps, nothing throws a config error', async () => {
  delete process.env.STRIPE_PRICE_STUDIO_MONTHLY;
  const sub = subscriptionFixture({ metadata: { user_id: USER } });
  h.subs[sub.id] = sub; // Stripe's current state, re-read by the webhook
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'subscription_upserted');
  assert.equal(ev.subscription.planCode, 'pro');
  assert.equal(ev.subscription.priceId, PRICE.pro);
});

test('webhook: the plan env is unset -> its price is unknown (never guessed, never a config throw)', async () => {
  delete process.env.STRIPE_PRICE_PRO_MONTHLY;
  const sub = subscriptionFixture({ metadata: { user_id: USER } });
  h.subs[sub.id] = sub; // Stripe's current state, re-read by the webhook
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'unhandled');
  assert.equal(ev.eventType, 'customer.subscription.created:unknown_price');
  assert.doesNotMatch(JSON.stringify(ev), /PriceNotConfiguredError/);
});

test('webhook: an empty plan env does not match an empty price id', async () => {
  process.env.STRIPE_PRICE_PRO_MONTHLY = '';
  const sub = subscriptionFixture({ metadata: { user_id: USER } });
  sub.items.data[0].price.id = '';
  h.subs[sub.id] = sub; // Stripe's current state, re-read by the webhook
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'unhandled');
  assert.equal(ev.eventType, 'customer.subscription.created:unknown_price');
});

test('no sandbox fallback price id remains in the provider source', () => {
  const src = readFileSync(join(WEB, 'src/lib/billing/providers/stripe.ts'), 'utf8');
  for (const id of SANDBOX_FALLBACKS) assert.ok(!src.includes(id), `sandbox fallback ${id} still present`);
  assert.doesNotMatch(src, /\?\?\s*cfg\.fallback/);
});
