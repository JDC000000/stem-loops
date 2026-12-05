// Pins the Stripe webhook live/test mode guard in
// src/lib/billing/providers/stripe.ts: keyIsLive() and the check in
// handleWebhook that throws BillingModeMismatchError when event.livemode
// disagrees with the mode of STRIPE_SECRET_KEY.
//
// Real StripeProvider + real signature check (test/helpers/billing-harness.mjs).
// The harness replaces the Stripe HTTP transport with one that rejects, so no
// request can leave the process. Every key below is an obviously fake
// placeholder; no real env value is read or printed.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadStripeProvider, loadWebhookRoute, makeState, envelope, deliver, sign,
  subscriptionFixture, creditSessionFixture, stripeSession, PRICE,
} from './helpers/billing-harness.mjs';

const USER = '11111111-1111-1111-1111-111111111111';
const ENV_NAMES = [
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_PRO_MONTHLY',
  'STRIPE_PRICE_STUDIO_MONTHLY', 'STRIPE_PRICE_CREDITS_20',
  'STRIPE_PRICE_CREDITS_60', 'STRIPE_PRICE_CREDITS_180',
];

let saved; let h; let state; let route;

const quiet = async (fn) => {
  const o = { error: console.error, warn: console.warn, info: console.info };
  console.error = console.warn = console.info = () => {};
  try { return await fn(); } finally { Object.assign(console, o); }
};
const setKey = (k) => {
  if (k === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = k;
};
const sub = () => subscriptionFixture({ metadata: { user_id: USER } });
const subEvent = (livemode) => ({ ...envelope('customer.subscription.created', sub()), livemode });
const withLivemode = (livemode) => {
  const e = { ...envelope('ping.test', {}) };
  if (livemode === undefined) delete e.livemode; else e.livemode = livemode;
  return e;
};
/** Deliver through the route; Stripe's current state is the event's object. */
const viaRoute = (evt) => quiet(() => deliver(route, evt));
/** Call the provider directly with a validly signed body. */
const direct = (evt) => { const { body, signature } = sign(evt); return quiet(() => h.provider.handleWebhook(body, signature)); };
const untouched = (n0) => {
  assert.equal(h.calls.length, n0, 'no Stripe read');
  assert.equal(state.subscriptions.length, 0, 'no subscription written');
  assert.equal(state.entitlements.length, 0, 'no entitlement written');
  assert.equal(state.customers_billing.length, 1, 'no customer row added');
};

beforeEach(async () => {
  saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
  h = await loadStripeProvider();
  state = makeState();
  state.users.push({ id: USER, email: 'payer@example.com' });
  state.customers_billing.push({ user_id: USER, provider: 'stripe', provider_customer_id: 'cus_test_1' });
  route = await loadWebhookRoute(h.provider, state);
  // The provider builds (and caches) its Stripe client on first use and needs
  // a key to do so. Prime it under the harness key, so a test can then unset
  // or change STRIPE_SECRET_KEY and exercise only the guard, which re-reads
  // the env on every call.
  assert.equal((await direct(withLivemode(false))).type, 'unhandled');
});

afterEach(() => {
  for (const n of ENV_NAMES) {
    if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n];
  }
});

const FAKE = {
  sk_live: 'sk_live_FAKE_FOR_TESTS_ONLY',
  rk_live: 'rk_live_FAKE_FOR_TESTS_ONLY',
  sk_test: 'sk_test_FAKE_FOR_TESTS_ONLY',
  rk_test: 'rk_test_FAKE_FOR_TESTS_ONLY',
};

// ---- mismatch: fails closed ----------------------------------------------------

for (const [label, key, eventLive] of [
  ['test event vs sk_live_ key', FAKE.sk_live, false],
  ['test event vs rk_live_ key', FAKE.rk_live, false],
  ['live event vs sk_test_ key', FAKE.sk_test, true],
  ['live event vs rk_test_ key', FAKE.rk_test, true],
]) {
  test(`mismatch: ${label} -> route 500 mode_mismatch, Sentry alert, no read, no write`, async () => {
    setKey(key);
    h.subs.sub_test_1 = sub();
    const n0 = h.calls.length;
    const res = await viaRoute(subEvent(eventLive));
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'mode_mismatch' });
    untouched(n0);
    assert.equal(state.sentry.length, 1);
    assert.match(state.sentry[0].message, /mode does not match/);
    assert.equal(state.sentry[0].opts.level, 'error');
    assert.equal(
      state.sentry[0].opts.extra.error,
      `event livemode=${eventLive} but STRIPE_SECRET_KEY is a ${eventLive ? 'test' : 'live'} key`,
    );
  });

  test(`mismatch: ${label} -> provider.handleWebhook rejects with BillingModeMismatchError`, async () => {
    setKey(key);
    await assert.rejects(
      () => direct(withLivemode(eventLive)),
      (err) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, 'BillingModeMismatchError');
        return true;
      },
    );
  });
}

// The guard must run BEFORE _dispatch. checkout.session.completed is the event whose
// dispatch reads Stripe (checkout.sessions.retrieve), so a dispatch-first order would
// show up as an extra call with the wrong-mode key and could replace the mismatch error.
const creditEvent = (livemode) => {
  const s = stripeSession(h, creditSessionFixture({ metadata: { user_id: USER, pack_code: 'credits_20', price_id: PRICE.credits_20 } }));
  return { ...envelope('checkout.session.completed', s), livemode };
};

test('control: a matching-mode checkout.session.completed DOES read Stripe (so the no-read assertions below can fail)', async () => {
  setKey(FAKE.sk_test);
  const n0 = h.calls.length;
  await direct(creditEvent(false));
  assert.ok(h.calls.length > n0, 'dispatch of checkout.session.completed reads Stripe');
});

for (const [label, key, eventLive] of [
  ['test event vs sk_live_ key', FAKE.sk_live, false],
  ['live event vs sk_test_ key', FAKE.sk_test, true],
]) {
  test(`mismatch before dispatch: checkout.session.completed, ${label} -> BillingModeMismatchError, no Stripe read`, async () => {
    setKey(key);
    const n0 = h.calls.length;
    await assert.rejects(() => direct(creditEvent(eventLive)), (err) => {
      assert.equal(err.name, 'BillingModeMismatchError');
      assert.equal(err.message, `event livemode=${eventLive} but STRIPE_SECRET_KEY is a ${eventLive ? 'test' : 'live'} key`);
      return true;
    });
    assert.equal(h.calls.length, n0, 'no Stripe read before the mismatch throw');
    const res = await viaRoute(creditEvent(eventLive));
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'mode_mismatch' });
    assert.equal(h.calls.length, n0, 'route made no Stripe read either');
    assert.equal(state.credit_purchases.length, 0);
  });
}

test('error text: test event vs live key', async () => {
  setKey(FAKE.sk_live);
  await assert.rejects(() => direct(withLivemode(false)), (err) => {
    assert.equal(err.name, 'BillingModeMismatchError');
    assert.equal(err.message, 'event livemode=false but STRIPE_SECRET_KEY is a live key');
    return true;
  });
});

test('error text: live event vs test key', async () => {
  setKey(FAKE.sk_test);
  await assert.rejects(() => direct(withLivemode(true)), (err) => {
    assert.equal(err.name, 'BillingModeMismatchError');
    assert.equal(err.message, 'event livemode=true but STRIPE_SECRET_KEY is a test key');
    return true;
  });
});

test('the error class is exported and carries the same name', async () => {
  const e = new h.mod.BillingModeMismatchError(true, false);
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'BillingModeMismatchError');
  assert.equal(e.message, 'event livemode=true but STRIPE_SECRET_KEY is a test key');
  assert.equal(new h.mod.BillingModeMismatchError(false, true).message,
    'event livemode=false but STRIPE_SECRET_KEY is a live key');
});

// ---- matching mode: processed normally -----------------------------------------

for (const [label, key, eventLive] of [
  ['test event, sk_test_ key', FAKE.sk_test, false],
  ['test event, rk_test_ key', FAKE.rk_test, false],
  ['live event, sk_live_ key', FAKE.sk_live, true],
  ['live event, rk_live_ key', FAKE.rk_live, true],
]) {
  test(`match: ${label} -> 200 and the subscription is applied`, async () => {
    setKey(key);
    const res = await viaRoute(subEvent(eventLive));
    assert.equal(res.status, 200);
    assert.equal(state.subscriptions.length, 1);
    assert.equal(state.sentry.length, 0);
  });

  test(`match: ${label} -> provider.handleWebhook resolves`, async () => {
    setKey(key);
    assert.equal((await direct(withLivemode(eventLive))).type, 'unhandled');
  });
}

// ---- a key that does not say its mode: the guard stays quiet --------------------

const SILENT_KEYS = [
  ['unset', undefined],
  ['empty string', ''],
  ['sk_other_x (no live/test)', 'sk_other_x'],
  ['xsk_live_abc (prefix is anchored)', 'xsk_live_abc'],
  ['xrk_test_abc (prefix is anchored)', 'xrk_test_abc'],
  ['SK_LIVE_x (case sensitive)', 'SK_LIVE_x'],
  ['sk_TEST_x (case sensitive)', 'sk_TEST_x'],
  ['pk_live_x (only sk and rk)', 'pk_live_x'],
  ['sk_livex (needs the trailing underscore)', 'sk_livex'],
  ['sk_testx (needs the trailing underscore)', 'sk_testx'],
];
for (const [label, key] of SILENT_KEYS) {
  for (const eventLive of [false, true]) {
    test(`silent key ${label}: ${eventLive ? 'live' : 'test'} event is not blocked`, async () => {
      setKey(key);
      const res = await viaRoute(subEvent(eventLive));
      assert.equal(res.status, 200);
      assert.equal(state.subscriptions.length, 1);
      assert.equal(state.sentry.length, 0);
      assert.equal((await direct(withLivemode(eventLive))).type, 'unhandled');
    });
  }
}

// ---- event.livemode missing or not a boolean: the guard stays quiet --------------

for (const [label, value] of [
  ['missing', undefined],
  ['the string "true"', 'true'],
  ['the string "false"', 'false'],
  ['the number 1', 1],
  ['the number 0', 0],
  ['null', null],
]) {
  for (const key of [FAKE.sk_live, FAKE.sk_test]) {
    test(`livemode ${label} vs ${key.slice(0, 8)} key: guard does not fire`, async () => {
      setKey(key);
      assert.equal((await direct(withLivemode(value))).type, 'unhandled');
      const evt = subEvent(value);
      if (value === undefined) delete evt.livemode;
      const res = await viaRoute(evt);
      assert.equal(res.status, 200);
      assert.equal(state.subscriptions.length, 1);
    });
  }
}

// ---- hygiene ----------------------------------------------------------------------

test('hygiene: no test here can reach Stripe (transport is blocked)', async () => {
  setKey(FAKE.sk_live);
  await assert.rejects(() => direct(withLivemode(false)), (e) => e.name === 'BillingModeMismatchError');
  assert.equal(h.harness.netAttempts.length, 0);
});
