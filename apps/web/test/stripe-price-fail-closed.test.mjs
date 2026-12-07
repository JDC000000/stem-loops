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
  creditSessionFixture, stripeSession,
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

// `value` (optional): the raw env value. The message names the variable, never
// its value -- checkout logs it, and a pasted secret must not reach the log.
const refused = async (name, sku, kind, why, value) => {
  h.calls.length = 0;
  let message;
  await assert.rejects(start(sku, kind), (err) => {
    assert.equal(err.name, 'PriceNotConfiguredError');
    assert.equal(err.envName, name);
    assert.match(err.message, new RegExp(`^${name} ${why}`));
    assert.match(err.message, /fail closed/);
    if (value !== undefined) {
      assert.ok(!err.message.includes(value), `${name}: message must not contain the env value ${JSON.stringify(value)}`);
    }
    message = err.message;
    return true;
  });
  assert.equal(h.calls.length, 0, `${name}: no Stripe call when the price is not configured`);
  return message;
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
    const messages = new Set();
    for (const v of ['prod_abc', 'price_', 'sk_test_x', 'PRICE_abc', 'rk_test_Pasted123']) {
      setEnv(name, v);
      // Bare 'price_' is part of the fixed hint text, so it gets the
      // value-independence check below instead of the substring check.
      messages.add(await refused(name, sku, kind, 'is not a Stripe price id', v === 'price_' ? undefined : v));
    }
    assert.equal(messages.size, 1, `${name}: the message must not depend on the env value`);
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

// ---- credit packs: the webhook reverse lookup (fix round 1, B1/B2) ---------
// A paid payment-mode session whose ONE line item is `linePrice`.
const paidPack = (linePrice, pack = 'credits_60') => stripeSession(h, creditSessionFixture({
  id: `cs_pack_${pack}`,
  payment_intent: `pi_pack_${pack}`,
  metadata: { user_id: USER, pack_code: pack, price_id: linePrice },
}), linePrice);
const packWebhook = async (linePrice, pack) => {
  const { body, signature } = sign(envelope('checkout.session.completed', paidPack(linePrice, pack)));
  return h.provider.handleWebhook(body, signature); // a throw fails the test
};
const assertUnknownPack = (ev) => {
  assert.equal(ev.type, 'unhandled');
  assert.equal(ev.eventType, 'checkout.session.completed:unknown_pack');
  assert.doesNotMatch(JSON.stringify(ev), /PriceNotConfiguredError/);
};

test('webhook: credits_60 unset -> a paid credits_20 session still grants credits_20', async () => {
  delete process.env.STRIPE_PRICE_CREDITS_60;
  const ev = await packWebhook(PRICE.credits_20, 'credits_20');
  assert.equal(ev.type, 'credit_purchase_completed');
  assert.equal(ev.packCode, 'credits_20');
  assert.equal(ev.priceId, PRICE.credits_20);
});

test('webhook: credits_60 unset -> a paid credits_60 session is unknown_pack, not a throw', async () => {
  delete process.env.STRIPE_PRICE_CREDITS_60;
  assertUnknownPack(await packWebhook(PRICE.credits_60, 'credits_60'));
});

test('webhook: credits_20 unset -> a paid credits_60 session still grants credits_60 (no throw)', async () => {
  delete process.env.STRIPE_PRICE_CREDITS_20;
  const ev = await packWebhook(PRICE.credits_60, 'credits_60');
  assert.equal(ev.type, 'credit_purchase_completed');
  assert.equal(ev.packCode, 'credits_60');
});

test('webhook: credits_180 unset -> credits_20 and credits_60 still grant (no throw)', async () => {
  delete process.env.STRIPE_PRICE_CREDITS_180;
  for (const pack of ['credits_20', 'credits_60']) {
    const ev = await packWebhook(PRICE[pack], pack);
    assert.equal(ev.type, 'credit_purchase_completed');
    assert.equal(ev.packCode, pack);
  }
  assertUnknownPack(await packWebhook(PRICE.credits_180, 'credits_180'));
});

for (const pack of ['credits_20', 'credits_60', 'credits_180']) {
  const env = `STRIPE_PRICE_${pack.toUpperCase()}`;
  test(`webhook: ${env} unset -> it matches no price (its own, a foreign one, or '')`, async () => {
    delete process.env[env];
    assertUnknownPack(await packWebhook(PRICE[pack], pack));
    assertUnknownPack(await packWebhook('price_someone_else_entirely', pack));
    assertUnknownPack(await packWebhook('', pack));
  });
}

test('webhook: an empty pack env does not match an empty line-item price id', async () => {
  process.env.STRIPE_PRICE_CREDITS_20 = '';
  assertUnknownPack(await packWebhook('', 'credits_20'));
});

// Checkout trims the env value, so the reverse lookup must trim too, or the
// price checkout sent comes back as unknown and a paid purchase is dropped.
test('webhook: plan env with whitespace -> the trimmed Pro price still maps to pro', async () => {
  process.env.STRIPE_PRICE_PRO_MONTHLY = ` ${PRICE.pro}\n`;
  const sub = subscriptionFixture({ metadata: { user_id: USER } });
  h.subs[sub.id] = sub;
  const { body, signature } = sign(envelope('customer.subscription.created', sub));
  const ev = await h.provider.handleWebhook(body, signature);
  assert.equal(ev.type, 'subscription_upserted');
  assert.equal(ev.subscription.planCode, 'pro');
});

test('webhook: pack env with whitespace -> the trimmed credits_60 price still grants credits_60', async () => {
  process.env.STRIPE_PRICE_CREDITS_60 = ` ${PRICE.credits_60}\n`;
  const ev = await packWebhook(PRICE.credits_60, 'credits_60');
  assert.equal(ev.type, 'credit_purchase_completed');
  assert.equal(ev.packCode, 'credits_60');
});

test('no sandbox fallback price id remains in the provider source', () => {
  const src = readFileSync(join(WEB, 'src/lib/billing/providers/stripe.ts'), 'utf8');
  for (const id of SANDBOX_FALLBACKS) assert.ok(!src.includes(id), `sandbox fallback ${id} still present`);
  assert.doesNotMatch(src, /\?\?\s*cfg\.fallback/);
});
