// #453 item 3: while checkout is hidden (B-8w "P", #455), TRIAL_EXHAUSTED and
// CREDIT_BALANCE_INSUFFICIENT must not tell anyone to buy. lib/error-copy.ts swaps in
// CHECKOUT_OFF_COPY on the same switch as lib/billing/checkout-switch.ts; ERROR_COPY keeps the
// checkout-ON sentences, so they return by themselves when checkout reopens.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { withoutComments } from './helpers/code-only.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const load = (p) => import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(read(p), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString('base64'));

const copy = await load('src/lib/error-copy.ts');
const sw = await load('src/lib/billing/checkout-switch.ts');

const SAVED = process.env.BILLING_CHECKOUT_ENABLED;
afterEach(() => {
  if (SAVED === undefined) delete process.env.BILLING_CHECKOUT_ENABLED;
  else process.env.BILLING_CHECKOUT_ENABLED = SAVED;
});
const setSwitch = (v) => {
  if (v === undefined) delete process.env.BILLING_CHECKOUT_ENABLED;
  else process.env.BILLING_CHECKOUT_ENABLED = v;
};

const CODES = ['TRIAL_EXHAUSTED', 'CREDIT_BALANCE_INSUFFICIENT'];
// What a user must not be told while nothing can be bought.
const BUY_RE = /\b(buy|purchase|pick a plan|upgrade|subscribe|get pro|get studio)\b/i;
const line = (c) => `${c.headline} ${c.action}`;

test('the switch read here is the checkout-switch rule, input for input', () => {
  // error-copy.ts cannot import checkout-switch.ts (tests load it standalone), so it inlines the
  // rule. Pin the variable name and the parse to the real module.
  assert.equal(sw.CHECKOUT_ENV, 'BILLING_CHECKOUT_ENABLED');
  assert.match(read('src/lib/error-copy.ts'), /process\.env\?\.BILLING_CHECKOUT_ENABLED === 'true'/);
  for (const v of [undefined, '', 'true', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'false']) {
    setSwitch(v);
    assert.equal(copy.checkoutEnabledNow(), sw.isCheckoutEnabled(), `BILLING_CHECKOUT_ENABLED=${JSON.stringify(v)}`);
    assert.equal(copy.checkoutEnabledNow(), sw.checkoutEnabledFromEnv(v), `parse of ${JSON.stringify(v)}`);
  }
});

test('checkout OFF (unset, the beta default): no buy instruction, the beta copy is shown', () => {
  for (const v of [undefined, '', 'TRUE', '1']) {
    setSwitch(v);
    for (const code of CODES) {
      const msg = copy.entitlementMessage(code);
      assert.equal(msg, line(copy.CHECKOUT_OFF_COPY[code]), `${code} @ ${JSON.stringify(v)}`);
      assert.doesNotMatch(msg, BUY_RE, `${code}: tells the user to buy while checkout is off: ${msg}`);
      assert.match(msg, /aren't on sale right now, so check back later\.$/, `${code}: says why`);
      assert.doesNotMatch(msg, /beta/i, `${code}: #835, false after a launch rollback`);
      // The internal detail never reaches the copy in either posture.
      assert.equal(copy.entitlementMessage(code, 'internal detail xyz'), msg);
    }
  }
});

test('checkout ON (exactly "true"): the original ERROR_COPY sentences come back unchanged', () => {
  setSwitch('true');
  assert.equal(copy.entitlementMessage('TRIAL_EXHAUSTED'), "You've used all the songs in your free trial. Pick a plan to keep adding songs.");
  assert.equal(copy.entitlementMessage('CREDIT_BALANCE_INSUFFICIENT'), "You're out of credits. Buy a credit pack or pick a plan to upload more songs.");
  for (const code of CODES) assert.equal(copy.entitlementMessage(code), line(copy.ERROR_COPY[code]));
});

test('errorCopy: explicit posture wins; only the two codes change; unknown codes stay DEFAULT_ERROR', () => {
  setSwitch(undefined);
  for (const code of CODES) {
    assert.deepEqual(copy.errorCopy(code, true), copy.ERROR_COPY[code]);
    assert.deepEqual(copy.errorCopy(code, false), copy.CHECKOUT_OFF_COPY[code]);
  }
  assert.deepEqual(Object.keys(copy.CHECKOUT_OFF_COPY).sort(), [...CODES].sort());
  for (const code of Object.keys(copy.ERROR_COPY).filter((c) => !CODES.includes(c))) {
    assert.deepEqual(copy.errorCopy(code, false), copy.ERROR_COPY[code], code);
    assert.deepEqual(copy.errorCopy(code, true), copy.ERROR_COPY[code], code);
  }
  assert.deepEqual(copy.errorCopy('NOT_A_CODE', false), copy.DEFAULT_ERROR);
  assert.deepEqual(copy.errorCopy('NOT_A_CODE', true), copy.DEFAULT_ERROR);
});

test('the switch is read per call, not cached at import', () => {
  setSwitch(undefined);
  const off = copy.entitlementMessage('CREDIT_BALANCE_INSUFFICIENT');
  setSwitch('true');
  const on = copy.entitlementMessage('CREDIT_BALANCE_INSUFFICIENT');
  assert.notEqual(off, on);
  setSwitch(undefined);
  assert.equal(copy.entitlementMessage('CREDIT_BALANCE_INSUFFICIENT'), off);
});

test('retry refusal for a used-up trial: no "Pick a plan" while checkout is hidden, back when on', () => {
  for (const v of [undefined, '', 'TRUE', '1']) {
    setSwitch(v);
    const msg = copy.retryTrialUsedMessage();
    assert.equal(msg, copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF, JSON.stringify(v));
    assert.doesNotMatch(msg, BUY_RE, `tells the user to buy while checkout is off: ${msg}`);
    assert.doesNotMatch(msg, /credit/i, 'credit packs never fund a link');
    assert.match(msg, /Plans aren't on sale right now, so check back later\.$/);
    assert.doesNotMatch(msg, /beta/i, '#835: false after a launch rollback');
  }
  setSwitch('true');
  assert.equal(copy.retryTrialUsedMessage(), copy.RETRY_TRIAL_USED_MSG);
  assert.match(copy.RETRY_TRIAL_USED_MSG, /Pick a plan/);
  assert.equal(copy.retryTrialUsedMessage(false), copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF);
  assert.equal(copy.retryTrialUsedMessage(true), copy.RETRY_TRIAL_USED_MSG);
});

test('no server route or view renders the checkout-ON retry constant directly', () => {
  // #476: JobView is a client component, where the server-only switch always reads OFF, so it
  // no longer calls retryTrialUsedMessage(); test/launch-copy.test.mjs pins its posture-free fallback.
  assert.doesNotMatch(read('src/app/jobs/[id]/JobView.tsx'), /\bRETRY_TRIAL_USED_MSG\b/);
  for (const p of ['src/app/api/jobs/[id]/retry/route.ts']) {
    const src = read(p);
    assert.doesNotMatch(src, /\bRETRY_TRIAL_USED_MSG\b/, `${p} must go through retryTrialUsedMessage()`);
    assert.match(src, /retryTrialUsedMessage\(\)/, p);
  }
});

// Beta QA S1/S2 (QW-1): the start-refusal helpers the home form and the job page use.
test('startRefusalMessage: server sentence first, then the quota / burst sentence by code, then the fallback', () => {
  delete process.env.BILLING_CHECKOUT_ENABLED;
  const F = 'FALLBACK';
  assert.equal(copy.startRefusalMessage({ message: 'From the server.' , code: 'quota_exceeded' }, F), 'From the server.');
  const quota = copy.startRefusalMessage({ code: 'quota_exceeded' }, F);
  assert.equal(quota, "You've used all your free songs this month. Your allowance resets at the start of next month.");
  assert.doesNotMatch(quota, /\bbuy\b|purchase|credit pack|pick a plan/i, 'beta: no buy wording');
  assert.equal(copy.startRefusalMessage({ code: 'rate_limit_burst' }, F), copy.RATE_LIMITED_PER_CLIENT_MSG);
  for (const b of [null, undefined, 'x', {}, { message: '' }, { message: '  ' }, { code: 'other' }]) {
    assert.equal(copy.startRefusalMessage(b, F), F, JSON.stringify(b));
  }
});

test('isFinalStartRefusal: only 402 drops the retry; 429 and 503 pass with time', () => {
  assert.equal(copy.isFinalStartRefusal(402), true);
  for (const s of [400, 401, 403, 429, 500, 503]) assert.equal(copy.isFinalStartRefusal(s), false, String(s));
});

test('#498: no ERROR_COPY or CHECKOUT_OFF_COPY sentence, and not the failed-job fallback, says "track": the product counts songs (#497)', () => {
  const lines = [];
  for (const [name, map] of [['ERROR_COPY', copy.ERROR_COPY], ['CHECKOUT_OFF_COPY', copy.CHECKOUT_OFF_COPY]])
    for (const [code, c] of Object.entries(map)) lines.push([`${name}.${code}`, `${c.headline} ${c.action}`]);
  lines.push(['FAILED_JOB_FALLBACK', copy.FAILED_JOB_FALLBACK]);
  const hits = lines.filter(([, t]) => /\btracks?\b/i.test(t.replace(/\bchord tracks?\b/gi, '')));
  assert.deepEqual(hits, []);
  // The three sentences #498 named, as they now read.
  assert.equal(copy.ERROR_COPY.TRIAL_EXHAUSTED.headline, "You've used all the songs in your free trial.");
  assert.equal(copy.CHECKOUT_OFF_COPY.TRIAL_EXHAUSTED.headline, "You've used all the songs in your free trial.");
  assert.equal(copy.ERROR_COPY.CREDIT_BALANCE_INSUFFICIENT.action, 'Buy a credit pack or pick a plan to upload more songs.');
  assert.equal(copy.FAILED_JOB_FALLBACK, "We couldn't finish this song. Try another file.");
});

// #835: checkout is OFF both before launch and after a post-launch rollback (PAID-LAUNCH-GATE
// section 7 deletes BILLING_CHECKOUT_ENABLED, and BILLING_ENFORCED with it), so no flag tells the
// two states apart. Every string shown while checkout is off must be true in both: neutral
// wording ("right now", "check back later"), never "during the beta" / "after it ends".
test('#835: every checkout-off string is true before launch and after a rollback', () => {
  const offLines = [
    ['CHECKOUT_DISABLED_LABEL', sw.CHECKOUT_DISABLED_LABEL],
    ['ERROR_COPY.CHECKOUT_DISABLED', line(copy.ERROR_COPY.CHECKOUT_DISABLED)],
    ...Object.entries(copy.CHECKOUT_OFF_COPY).map(([k, c]) => [`CHECKOUT_OFF_COPY.${k}`, line(c)]),
    ['RETRY_TRIAL_USED_MSG_CHECKOUT_OFF', copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF],
  ];
  const hits = offLines.filter(([, t]) => /\bbeta\b|after it ends|for free/i.test(t));
  assert.deepEqual(hits, []);
  assert.equal(sw.CHECKOUT_DISABLED_LABEL, 'Coming soon — check back later');
  assert.equal(line(copy.ERROR_COPY.CHECKOUT_DISABLED), 'Checkout is not open right now. Keep using the app on your current plan, and check back later.');
  assert.equal(line(copy.CHECKOUT_OFF_COPY.TRIAL_EXHAUSTED), "You've used all the songs in your free trial. Plans aren't on sale right now, so check back later.");
  assert.equal(line(copy.CHECKOUT_OFF_COPY.CREDIT_BALANCE_INSUFFICIENT), "You're out of credits. Credit packs aren't on sale right now, so check back later.");
  assert.equal(copy.RETRY_TRIAL_USED_MSG_CHECKOUT_OFF, "The trial song we gave back has been used since, so this one can't be tried again. Plans aren't on sale right now, so check back later.");
  // The checkout route's 403 body (a CODEOWNERS path): no beta wording in any string literal.
  const route = read('src/app/api/billing/checkout/route.ts');
  assert.match(route, /error: 'Checkout is not open right now\.', code: CHECKOUT_DISABLED/);
  for (const [f, src] of [['route.ts', route], ['checkout-switch.ts', read('src/lib/billing/checkout-switch.ts')], ['error-copy.ts', read('src/lib/error-copy.ts')]]) {
    const literals = [...withoutComments(src).matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);
    assert.deepEqual(literals.filter((s) => /during the beta|after it ends/i.test(s)), [], `${f}: a string literal still says beta`);
  }
});
