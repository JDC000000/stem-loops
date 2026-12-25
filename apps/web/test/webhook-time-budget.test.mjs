// PR #298 review R2-2: the webhook holds a pooled DB connection and an open
// transaction across Stripe reads, so every wait on that path must be bounded,
// and the bounds must add up to less than the route's maxDuration.
//
// The request-option checks go through the REAL stripe-node request path: the
// harness's `passthrough` sends the call into the SDK, whose transport is the
// harness's blocking httpClient (no request leaves the process). The SDK hands
// that transport the per-request timeout, and calls it once per attempt, so
// these tests observe the options stripe-node actually applies, not the
// arguments a mock happened to receive.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  WEB, dataUrl, deliver, loadStripeProvider, loadWebhookRoute, makeState, envelope, sign,
  creditSessionFixture, invoiceFixture, subscriptionFixture,
} from './helpers/billing-harness.mjs';

const src = (f) => readFileSync(join(WEB, f), 'utf8');
const num = (re, text, what) => {
  const m = text.match(re);
  assert.ok(m, `could not find ${what}`);
  return Number(m[1]);
};

let h;
beforeEach(async () => { h = await loadStripeProvider(); });

const attemptsFor = (path) => h.harness.netAttempts.filter((a) => a.path.startsWith(path));

test('getSubscription: one attempt (no SDK retries), 6 s timeout, through the real SDK', async () => {
  h.harness.passthrough = true;
  await assert.rejects(() => h.provider.getSubscription('sub_budget'));
  const a = attemptsFor('/v1/subscriptions/sub_budget');
  assert.equal(a.length, 1, `stripe-node retried: ${a.length} attempts`);
  assert.equal(a[0].timeout, 6000);
});

test('getInvoiceState: one attempt, 6 s timeout, through the real SDK', async () => {
  h.harness.passthrough = true;
  await assert.rejects(() => h.provider.getInvoiceState('in_budget'));
  const a = attemptsFor('/v1/invoices/in_budget');
  assert.equal(a.length, 1);
  assert.equal(a[0].timeout, 6000);
});

test('credit session line-item read: one attempt, 6 s timeout; failure is a retryable 500 error', async () => {
  h.harness.passthrough = true;
  const { body, signature } = sign(envelope('checkout.session.completed', creditSessionFixture({ id: 'cs_budget' })));
  await assert.rejects(() => h.provider.handleWebhook(body, signature), (e) => e.name === 'BillingProviderUnavailableError');
  const a = attemptsFor('/v1/checkout/sessions/cs_budget');
  assert.equal(a.length, 1);
  assert.equal(a[0].timeout, 6000);
});

test('L-4 re-read of a stale unknown payload: one attempt, 6 s timeout', async () => {
  h.harness.passthrough = true;
  const legacy = subscriptionFixture({
    id: 'sub_budget_l4',
    items: { object: 'list', data: [{ ...subscriptionFixture().items.data[0], price: { id: 'price_legacy', object: 'price' } }] },
  });
  const { body, signature } = sign(envelope('customer.subscription.updated', legacy, { metadata: {} }));
  await assert.rejects(() => h.provider.handleWebhook(body, signature), (e) => e.name === 'BillingProviderUnavailableError');
  const a = attemptsFor('/v1/subscriptions/sub_budget_l4');
  assert.equal(a.length, 1);
  assert.equal(a[0].timeout, 6000);
});

test('R3-2: a connection RESET is retried exactly once by stripe-node even with retries off -> worst read = 2 x timeout', async () => {
  h.harness.passthrough = true;
  h.harness.netErrorCode = 'ECONNRESET';
  await assert.rejects(() => h.provider.getSubscription('sub_reset'));
  const a = attemptsFor('/v1/subscriptions/sub_reset');
  assert.equal(a.length, 2, `expected the SDK's one forced reset retry, got ${a.length} attempts`);
  assert.ok(a.every((x) => x.timeout === 6000));
});

test('time budget: every bounded wait on the webhook path adds up to less than maxDuration', async () => {
  const route = src('src/app/api/billing/webhook/route.ts');
  const stripe = src('src/lib/billing/providers/stripe.ts');
  const db = src('src/lib/db.ts');
  const maxDuration = num(/^export const maxDuration = (\d+);/m, route, 'maxDuration');
  const lock = num(/^const LOCK_TIMEOUT = '(\d+)s';/m, route, 'LOCK_TIMEOUT');
  const stmt = num(/^const STATEMENT_TIMEOUT = '(\d+)s';/m, route, 'STATEMENT_TIMEOUT');
  const idle = num(/^const IDLE_IN_TX_TIMEOUT = '(\d+)s';/m, route, 'IDLE_IN_TX_TIMEOUT');
  const read = num(/STRIPE_WEBHOOK_READ_OPTIONS = Object\.freeze\(\{ timeout: (\d+), maxNetworkRetries: 0 \}\)/, stripe, 'read options') / 1000;
  const connect = num(/^const WEBHOOK_POOL_CONNECT_TIMEOUT_MS = (\d+);/m, db, 'webhook pool connect timeout') / 1000;

  // The route module really exports it (Next reads the export, not a comment).
  const mod = await loadWebhookRoute(h.provider, makeState());
  assert.equal(mod.maxDuration, maxDuration);

  // stripe-node retries a reset socket once even with maxNetworkRetries 0
  // (asserted above), so the worst single read is two attempts (review R3-2).
  const worstRead = 2 * read;
  // One read outside the lock, a connection, the lock wait, two reads inside.
  const waits = worstRead + connect + lock + 2 * worstRead;
  assert.ok(waits < maxDuration, `bounded waits ${waits}s >= maxDuration ${maxDuration}s`);
  assert.ok(maxDuration <= 60, 'maxDuration above the 60 s that every Vercel plan allows without Fluid compute');
  // Idle-in-transaction must outlast the longest gap between two statements
  // of the locked transaction (one worst-case Stripe read), or it would kill
  // healthy work.
  assert.ok(idle > worstRead, `idle_in_transaction ${idle}s <= one worst-case Stripe read ${worstRead}s`);
  // A statement must never be cut short before the lock wait it contains.
  assert.ok(stmt >= lock, `statement_timeout ${stmt}s < lock_timeout ${lock}s`);
  assert.ok(connect < maxDuration);
});

// ── #816: the emails after the writes ───────────────────────────────────

const USER = '11111111-1111-1111-1111-111111111111';
const sub = (over = {}) => subscriptionFixture({ metadata: { user_id: USER }, ...over });
const NAMES = ['sendWelcomeIfFirstTime', 'sendSubscriptionChanged', 'sendPlanEnding', 'sendPlanEnded', 'sendPaymentFailed', 'sendReceipt'];
const SILENT = dataUrl(NAMES.map((n) => `export const ${n} = () => { globalThis.__asked.push('${n}'); return new Promise(() => {}); };`).join('\n'));

/** The route on a mocked clock, with email dispatchers that never finish. `during` runs inside every Stripe
 *  subscription read. post() gives the answer and the seconds it took, or fails after 70. */
async function silentEmails(t, { during = () => {} } = {}) {
  globalThis.__asked = [];
  for (const k of ['error', 'warn', 'info']) t.mock.method(console, k, () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const read = h.provider.getSubscription.bind(h.provider);
  t.mock.method(h.provider, 'getSubscription', async (...a) => { const s = await read(...a); during(); return s; });
  const state = makeState();
  state.users.push({ id: USER, email: 'payer@example.com' });
  state.customers_billing.push({ user_id: USER, provider: 'stripe', provider_customer_id: 'cus_test_1' });
  const route = await loadWebhookRoute(h.provider, state, { transform: (s) => s.replace("'@/lib/emails/dispatch'", `'${SILENT}'`) });
  const post = async (type, object) => {
    const t0 = Date.now(); let answer = null;
    deliver(route, envelope(type, object)).then((r) => { answer = r; });
    for (let i = 0; i < 700; i += 1) {
      for (let k = 0; k < 5; k += 1) await new Promise((r) => setImmediate(r));
      if (answer) return { status: answer.status, seconds: (Date.now() - t0) / 1000 };
      t.mock.timers.tick(100);
    }
    return assert.fail(`no answer to Stripe after 70 s (${type}, asked for ${globalThis.__asked})`);
  };
  return { state, post };
}

test('#816 an email step that hangs: Stripe still gets its 200, and the payment is recorded', async (t) => {
  const { state, post } = await silentEmails(t);
  assert.deepEqual(await post('customer.subscription.created', sub()), { status: 200, seconds: 30 }, 'welcome, then "active": 15 s each');
  assert.deepEqual(globalThis.__asked, ['sendWelcomeIfFirstTime', 'sendSubscriptionChanged']);
  assert.equal(state.subscriptions[0].status, 'active');
  h.subs.sub_test_1 = sub();
  assert.deepEqual(await post('invoice.paid', invoiceFixture()), { status: 200, seconds: 15 });
  assert.equal(state.entitlements.length, 1);
});

test('#816 the read before the "plan ended" email hangs: 200, and the plan is ended', async (t) => {
  const { state, post } = await silentEmails(t);
  await post('customer.subscription.created', sub());
  globalThis.__asked = [];
  const { query } = globalThis.__routeDb;
  let after = false;
  t.mock.method(globalThis.__routeDb, 'query', (sql, p) => {
    if (/SELECT 1 FROM subscriptions\s+WHERE user_id = \$1 AND status IN/.test(sql)) { after = true; return new Promise(() => {}); }
    return query(sql, p);
  });
  assert.deepEqual(await post('customer.subscription.deleted', sub({ status: 'canceled' })), { status: 200, seconds: 15 });
  assert.ok(after);
  assert.deepEqual(globalThis.__asked, []);
  assert.equal(state.subscriptions[0].status, 'canceled');
});

for (const [spent, seconds, asked] of [[45, 55, 1], [55, 55, 0], [56, 56, 0]]) {
  test(`#816 ${spent} s already spent on the payment: the answer goes out at ${seconds} s`, async (t) => {
    const { state, post } = await silentEmails(t, { during: () => t.mock.timers.tick(spent * 1000) });
    h.subs.sub_test_1 = sub();
    assert.deepEqual(await post('invoice.paid', invoiceFixture()), { status: 200, seconds });
    assert.equal(globalThis.__asked.length, asked);
    assert.equal(state.entitlements.length, 1);
  });
}

test('#816 the email limits fit: a dispatcher in its step, and the last step in maxDuration', () => {
  const route = src('src/app/api/billing/webhook/route.ts');
  const ms = (re, text, what) => Number(text.match(re)?.[1].replace('_', '') ?? assert.fail(`no ${what}`));
  const step = ms(/^const EMAIL_STEP_MS = ([\d_]+);/m, route, 'EMAIL_STEP_MS');
  const last = ms(/^const EMAILS_DEADLINE_MS = ([\d_]+);/m, route, 'EMAILS_DEADLINE_MS');
  const read = ms(/^const DB_WAIT_MS = (\d+);/m, src('src/lib/emails/dispatch.ts'), 'DB_WAIT_MS');
  const send = ms(/^export const SEND_BUDGET_MS = (\d+);/m, src('src/lib/emails/resend.ts'), 'SEND_BUDGET_MS');
  assert.ok(4 * read + send < step, 'a welcome is four statements and one send');
  assert.ok(last + 4_000 <= num(/^export const maxDuration = (\d+);/m, route, 'maxDuration') * 1000);
  assert.equal((src('src/lib/emails/dispatch.ts').match(/\bdb\.query\b/g) ?? []).length, 2, 'only the bounded query() (and its comment) may call db.query');
});

test('#816 an email step that ends in time leaves no timer behind', async (t) => {
  const state = makeState(); state.users.push({ id: USER, email: 'payer@example.com' });
  const route = await loadWebhookRoute(h.provider, state);
  const set = t.mock.method(globalThis, 'setTimeout'); const clear = t.mock.method(globalThis, 'clearTimeout');
  assert.equal((await deliver(route, envelope('customer.subscription.created', sub()))).status, 200);
  const waits = set.mock.calls.filter((c) => c.arguments[1] > 14_000 && c.arguments[1] <= 15_000);
  assert.equal(waits.length, 2, 'the second-subscription check and the welcome');
  assert.ok(clear.mock.calls.some((c) => c.arguments[0] === waits[0].result));
});

test('#816 the welcomed_at read before the "active" email hangs: 200, and the plan is recorded', async (t) => {
  const { state, post } = await silentEmails(t);
  const { query } = globalThis.__routeDb;
  t.mock.method(globalThis.__routeDb, 'query', (sql, p) => (/SELECT welcomed_at FROM users/.test(sql) ? new Promise(() => {}) : query(sql, p)));
  assert.deepEqual(await post('customer.subscription.created', sub()), { status: 200, seconds: 30 }, 'welcome, then the welcomed_at read: 15 s each');
  assert.deepEqual(globalThis.__asked, ['sendWelcomeIfFirstTime']);
  assert.equal(state.subscriptions[0].status, 'active');
});

test('#816 time spent before the handler (verifying the event) counts against the 55 s', async (t) => {
  const { post } = await silentEmails(t);
  const parse = h.provider.handleWebhook.bind(h.provider);
  t.mock.method(h.provider, 'handleWebhook', async (...a) => { const e = await parse(...a); t.mock.timers.tick(45_000); return e; });
  h.subs.sub_test_1 = sub();
  assert.deepEqual(await post('invoice.paid', invoiceFixture()), { status: 200, seconds: 55 });
});

test('#816 an email step that fails is logged, and Stripe still gets its 200', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const state = makeState(); state.users.push({ id: USER, email: 'payer@example.com' });
  const boom = dataUrl(NAMES.map((n) => `export const ${n} = async () => { throw new Error('boom'); };`).join('\n'));
  const route = await loadWebhookRoute(h.provider, state, { transform: (s) => s.replace("'@/lib/emails/dispatch'", `'${boom}'`) });
  assert.equal((await deliver(route, envelope('customer.subscription.created', sub()))).status, 200);
  assert.ok(log.mock.calls.some((c) => String(c.arguments[0]).includes('email dispatch failed (welcome:first_time)')));
});

test('the second-subscription read hangs: Stripe still gets its 200, and the plan is recorded', async (t) => {
  const { state, post } = await silentEmails(t);
  const { query } = globalThis.__routeDb;
  t.mock.method(globalThis.__routeDb, 'query', (sql, p) => (/AND NOT starts_with\(provider_subscription_id, 'comp_'\)/.test(sql) ? new Promise(() => {}) : query(sql, p)));
  const got = await post('customer.subscription.created', sub());
  assert.equal(got.status, 200);
  assert.ok(got.seconds <= 55, `answered after ${got.seconds} s`);
  assert.equal(state.subscriptions[0].status, 'active');
});
