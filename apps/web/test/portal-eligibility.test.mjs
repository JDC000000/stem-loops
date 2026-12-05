// Pins for src/lib/billing/portal-eligibility.ts (who sees "Manage subscription").
// Complements account-portal-button.test.mjs (one assertion per branch) with
// edge cases, the SQL text, and a fake db that interprets the statement over
// in-memory rows instead of returning canned results.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const dbStub = dataUrl(`export const db = { query: (...a) => globalThis.__peDb(...a) };`);
const mod = await import(
  dataUrl(
    toJs(readFileSync(join(WEB, 'src/lib/billing/portal-eligibility.ts'), 'utf8'))
      .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`),
  )
);

const norm = (s) => s.replace(/\s+/g, ' ').trim();

// Fake db: applies only the clauses actually present in the SQL text, so a
// query that drops a clause returns the wrong rows for the fixtures below.
function interpretingDb(subs, custs, calls = []) {
  return async (sql, params) => {
    calls.push({ sql, params });
    const q = norm(sql);
    assert.match(q, /^SELECT 1 FROM subscriptions s JOIN customers_billing c ON /);
    let rows = subs.slice();
    rows = rows.filter((s) =>
      custs.some(
        (c) =>
          (!/c\.user_id = s\.user_id/.test(q) || c.user_id === s.user_id) &&
          (!/c\.provider = s\.provider/.test(q) || c.provider === s.provider),
      ),
    );
    if (/s\.user_id = \$1/.test(q)) rows = rows.filter((s) => s.user_id === params[0]);
    if (/s\.provider = \$2/.test(q)) rows = rows.filter((s) => s.provider === params[1]);
    if (/s\.status <> 'incomplete'/.test(q)) rows = rows.filter((s) => s.status !== 'incomplete');
    if (/LIMIT 1$/.test(q)) rows = rows.slice(0, 1);
    return { rows: rows.map(() => ({ '?column?': 1 })), rowCount: rows.length };
  };
}

const origProvider = process.env.BILLING_PROVIDER;
afterEach(() => {
  if (origProvider === undefined) delete process.env.BILLING_PROVIDER;
  else process.env.BILLING_PROVIDER = origProvider;
  delete globalThis.__peDb;
});

// ---------- billingProviderName ----------

test('billingProviderName: unset -> stripe, lowercases, keeps other values', () => {
  assert.equal(mod.billingProviderName({}), 'stripe');
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: 'STRIPE' }), 'stripe');
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: 'PayPal' }), 'paypal');
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: 'paddle' }), 'paddle');
});

test('billingProviderName: explicit undefined value -> stripe; unrelated keys ignored', () => {
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: undefined }), 'stripe');
  assert.equal(mod.billingProviderName({ OTHER: 'paddle' }), 'stripe');
});

test('billingProviderName: empty string and whitespace are kept (?? not ||), not defaulted', () => {
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: '' }), '');
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: '  ' }), '  ');
  assert.equal(mod.billingProviderName({ BILLING_PROVIDER: ' Paddle ' }), ' paddle ');
});

test('billingProviderName: no argument reads process.env', () => {
  delete process.env.BILLING_PROVIDER;
  assert.equal(mod.billingProviderName(), 'stripe');
  process.env.BILLING_PROVIDER = 'LemonSqueezy';
  assert.equal(mod.billingProviderName(), 'lemonsqueezy');
});

// ---------- hasPortalSubscription ----------

test('hasPortalSubscription: params are [userId, provider] in that order', async () => {
  const calls = [];
  globalThis.__peDb = interpretingDb([], [], calls);
  await mod.hasPortalSubscription('user-1', 'paddle');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, ['user-1', 'paddle']);
});

test('hasPortalSubscription: provider defaults to billingProviderName() (env), unset -> stripe', async () => {
  const calls = [];
  globalThis.__peDb = interpretingDb([], [], calls);
  delete process.env.BILLING_PROVIDER;
  await mod.hasPortalSubscription('u1');
  process.env.BILLING_PROVIDER = 'Paddle';
  await mod.hasPortalSubscription('u1');
  assert.deepEqual(calls[0].params, ['u1', 'stripe']);
  assert.deepEqual(calls[1].params, ['u1', 'paddle']);
});

test('hasPortalSubscription: SQL text pins join, user/provider/status filters, LIMIT 1', async () => {
  const calls = [];
  globalThis.__peDb = interpretingDb([], [], calls);
  await mod.hasPortalSubscription('u1', 'stripe');
  const q = norm(calls[0].sql);
  assert.match(q, /^SELECT 1 FROM subscriptions s JOIN customers_billing c ON /);
  assert.match(q, /JOIN customers_billing c ON c\.user_id = s\.user_id AND c\.provider = s\.provider WHERE /);
  assert.match(q, /WHERE s\.user_id = \$1 AND s\.provider = \$2 AND s\.status <> 'incomplete' LIMIT 1$/);
});

test('hasPortalSubscription over rows: matches only same user, same provider, past incomplete, with billing row', async () => {
  const subs = [
    { user_id: 'u1', provider: 'stripe', status: 'active' },
    { user_id: 'u2', provider: 'stripe', status: 'active' },
    { user_id: 'u3', provider: 'paddle', status: 'active' },
    { user_id: 'u4', provider: 'stripe', status: 'incomplete' },
    { user_id: 'u5', provider: 'stripe', status: 'active' },
    { user_id: 'u6', provider: 'stripe', status: 'paused' },
    { user_id: 'u7', provider: 'stripe', status: 'past_due' },
    { user_id: 'u8', provider: 'stripe', status: 'canceled' },
  ];
  const custs = [
    { user_id: 'u1', provider: 'stripe' },
    { user_id: 'u2', provider: 'stripe' },
    { user_id: 'u3', provider: 'stripe' }, // billing row for another provider than the sub
    { user_id: 'u4', provider: 'stripe' },
    // u5: no customers_billing row (credit-only style)
    { user_id: 'u6', provider: 'stripe' },
    { user_id: 'u7', provider: 'stripe' },
    { user_id: 'u8', provider: 'stripe' },
    { user_id: 'u9', provider: 'stripe' }, // billing row only, no subscription
    { user_id: 'u5', provider: 'paddle' }, // billing row for wrong provider
  ];
  globalThis.__peDb = interpretingDb(subs, custs);
  const has = (u, p) => mod.hasPortalSubscription(u, p);
  assert.equal(await has('u1', 'stripe'), true);
  assert.equal(await has('u1', 'paddle'), false); // provider filter
  assert.equal(await has('u3', 'paddle'), false); // join on provider (sub paddle, billing stripe)
  assert.equal(await has('u3', 'stripe'), false); // sub is paddle
  assert.equal(await has('u4', 'stripe'), false); // incomplete excluded
  assert.equal(await has('u5', 'stripe'), false); // billing row only for other provider
  assert.equal(await has('u6', 'stripe'), true); // paused still counts
  assert.equal(await has('u7', 'stripe'), true); // past_due still counts
  assert.equal(await has('u8', 'stripe'), true); // only incomplete is excluded
  assert.equal(await has('u9', 'stripe'), false); // no subscription
  assert.equal(await has('nobody', 'stripe'), false); // user filter (others exist)
  assert.equal(await has('u2', 'stripe'), true);
});

test('hasPortalSubscription: join must be on user_id (billing row of another user does not count)', async () => {
  globalThis.__peDb = interpretingDb(
    [{ user_id: 'a', provider: 'stripe', status: 'active' }],
    [{ user_id: 'b', provider: 'stripe' }],
  );
  assert.equal(await mod.hasPortalSubscription('a', 'stripe'), false);
});

test('hasPortalSubscription: LIMIT 1 caps the interpreted result at one row', async () => {
  globalThis.__peDb = interpretingDb(
    [
      { user_id: 'a', provider: 'stripe', status: 'active' },
      { user_id: 'a', provider: 'stripe', status: 'paused' },
    ],
    [{ user_id: 'a', provider: 'stripe' }],
  );
  let seen;
  const inner = globalThis.__peDb;
  globalThis.__peDb = async (...a) => (seen = await inner(...a));
  assert.equal(await mod.hasPortalSubscription('a', 'stripe'), true);
  assert.equal(seen.rows.length, 1);
  assert.equal(seen.rowCount, 1);
});

test('hasPortalSubscription: rowCount decides when present', async () => {
  globalThis.__peDb = async () => ({ rows: [], rowCount: 0 });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), false);
  globalThis.__peDb = async () => ({ rows: [], rowCount: 1 });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), true);
  globalThis.__peDb = async () => ({ rows: [], rowCount: 3 });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), true);
  // rowCount wins over rows.length
  globalThis.__peDb = async () => ({ rows: [{}], rowCount: 0 });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), false);
});

test('hasPortalSubscription: rowCount undefined or null falls back to rows.length', async () => {
  for (const rowCount of [undefined, null]) {
    globalThis.__peDb = async () => ({ rows: [], rowCount });
    assert.equal(await mod.hasPortalSubscription('u', 'stripe'), false, `empty, ${rowCount}`);
    globalThis.__peDb = async () => ({ rows: [{}], rowCount });
    assert.equal(await mod.hasPortalSubscription('u', 'stripe'), true, `one, ${rowCount}`);
  }
  globalThis.__peDb = async () => ({ rows: [{}] });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), true);
});

test('hasPortalSubscription: any failure resolves to null, never throws', async () => {
  globalThis.__peDb = async () => { throw new Error('down'); };
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), null);
  globalThis.__peDb = () => { throw new Error('sync boom'); };
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), null);
  globalThis.__peDb = () => Promise.reject(new Error('rejected'));
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), null);
  globalThis.__peDb = async () => undefined; // malformed result: res.rows access throws
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), null);
  globalThis.__peDb = async () => ({ rows: undefined, rowCount: undefined });
  assert.equal(await mod.hasPortalSubscription('u', 'stripe'), null);
});

// ---------- showManageSubscription ----------

test('showManageSubscription: hasPortalSubscription true/false ignores planCode entirely', () => {
  for (const planCode of ['free', 'pro', 'pro_plus', '', null, undefined]) {
    assert.equal(mod.showManageSubscription({ hasPortalSubscription: true, planCode }), true, `true/${planCode}`);
    assert.equal(mod.showManageSubscription({ hasPortalSubscription: false, planCode }), false, `false/${planCode}`);
  }
});

test('showManageSubscription: null falls back to paid-plan rule', () => {
  const f = (planCode) => mod.showManageSubscription({ hasPortalSubscription: null, planCode });
  assert.equal(f('free'), false);
  assert.equal(f('pro'), true);
  assert.equal(f('pro_plus'), true);
  assert.equal(f('anything-paid'), true);
  assert.equal(f(''), false);
  assert.equal(f(null), false);
  assert.equal(f(undefined), false);
  assert.equal(typeof f('pro'), 'boolean');
  assert.equal(typeof f(null), 'boolean');
  assert.equal(typeof f(undefined), 'boolean');
});

// Only the exact string 'free' is unpaid in the fallback: no case folding,
// trimming, prefix/substring match, or extra unpaid codes.
test('showManageSubscription: null fallback is case-sensitive, so FREE is paid', () => {
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: 'FREE' }), true);
});

test('showManageSubscription: null fallback does not trim, so " free" is paid', () => {
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: ' free' }), true);
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: 'free ' }), true);
});

test('showManageSubscription: null fallback is exact match, so free_trial is paid', () => {
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: 'free_trial' }), true);
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: 'not_free' }), true);
});

test('showManageSubscription: null fallback treats trial as paid (only free is unpaid)', () => {
  assert.equal(mod.showManageSubscription({ hasPortalSubscription: null, planCode: 'trial' }), true);
});
