// Pins the exported pure helpers of billing/providers/stripe.ts that decide
// refunds and whether account deletion finishes: isOrphanMarker,
// orphanMarkerMatches, REFUND_NEVER_SUCCEEDS, isStripeGone, the Stripe call
// budget constants and the two frozen option objects.
//
// Harness parallels stripe-status-map.test.mjs: transpile the provider in
// memory, stub the 'stripe' SDK import. No DB, no network, no clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.env.STRIPE_HELPERS_SRC || join(WEB, 'src/lib/billing/providers/stripe.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const stripeStub = () =>
  dataUrl(`class Stripe { constructor() {} } Stripe.default = Stripe; export default Stripe;`);

async function loadModule() {
  let js = toJs(readFileSync(SRC, 'utf8'));
  js = js.replace(/from ['"]stripe['"]/g, `from '${stripeStub()}'`);
  js = js.replace(/from ['"]\.\.\/types['"]/g, `from 'data:text/javascript,export {};'`);
  return await import(dataUrl(js) + '#' + Math.random());
}

const mod = await loadModule();
const HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
assert.equal(HEX.length, 64);
const P = 'stem-loops QA-72 ';

// ---- constants that must never change --------------------------------------

test('ORPHAN_MARKER_PREFIX and ACCOUNT_DELETION_CANCEL_COMMENT are frozen strings', () => {
  assert.equal(mod.ORPHAN_MARKER_PREFIX, 'stem-loops QA-72 ');
  assert.equal(mod.ACCOUNT_DELETION_CANCEL_COMMENT, 'stem-loops QA-53: account deleted');
});

test('the account-deletion cancel comment is not an orphan marker', () => {
  assert.equal(mod.isOrphanMarker(mod.ACCOUNT_DELETION_CANCEL_COMMENT), false);
  assert.equal(
    mod.orphanMarkerMatches(mod.ACCOUNT_DELETION_CANCEL_COMMENT, mod.ACCOUNT_DELETION_CANCEL_COMMENT),
    false,
  );
});

// ---- isOrphanMarker ---------------------------------------------------------

test('isOrphanMarker: a well-formed marker is true', () => {
  assert.equal(mod.isOrphanMarker(P + HEX), true);
  assert.equal(mod.isOrphanMarker(mod.ORPHAN_MARKER_PREFIX + '0'.repeat(64)), true);
  assert.equal(mod.isOrphanMarker(P + 'f'.repeat(64)), true);
});

test('isOrphanMarker: non-string input is false (typeof check)', () => {
  for (const v of [null, undefined, 0, 64, true, {}, [], { startsWith: () => true }, [P + HEX]]) {
    assert.equal(mod.isOrphanMarker(v), false);
  }
});

test('isOrphanMarker: prefix must be exact', () => {
  assert.equal(mod.isOrphanMarker(HEX), false); // no prefix
  assert.equal(mod.isOrphanMarker('stem-loops QA-72' + HEX), false); // no trailing space
  assert.equal(mod.isOrphanMarker('stem-loops QA-72  ' + HEX), false); // two spaces
  assert.equal(mod.isOrphanMarker('x' + P + HEX), false); // extra leading char
  assert.equal(mod.isOrphanMarker(' ' + P + HEX), false); // leading space
  assert.equal(mod.isOrphanMarker('STEM-LOOPS QA-72 ' + HEX), false); // case (same length)
  assert.equal(mod.isOrphanMarker('stem-loops qa-72 ' + HEX), false); // case (same length)
  assert.equal(mod.isOrphanMarker('stem-loops QA-73 ' + HEX), false); // same length, different
  assert.equal(mod.isOrphanMarker('stem-loops QA-53 ' + HEX), false); // deletion tag, same length
  assert.equal(mod.isOrphanMarker('stem-loops QA-72:' + HEX), false); // same length, ':' for ' '
  assert.equal(mod.isOrphanMarker(P.trimEnd() + ' x' + HEX.slice(2)), false);
  assert.equal(mod.isOrphanMarker(HEX + P), false); // prefix not at the start
  assert.equal(mod.isOrphanMarker(P.slice(0, 16) + HEX), false); // truncated prefix
  assert.equal(mod.isOrphanMarker(''), false);
  assert.equal(mod.isOrphanMarker(P), false); // prefix only
});

test('isOrphanMarker: exactly 64 lowercase hex chars after the prefix', () => {
  assert.equal(mod.isOrphanMarker(P + HEX.slice(1)), false); // 63
  assert.equal(mod.isOrphanMarker(P + HEX + 'a'), false); // 65
  assert.equal(mod.isOrphanMarker(P + HEX.slice(2)), false); // 62
  assert.equal(mod.isOrphanMarker(P + 'A'.repeat(64)), false); // uppercase
  assert.equal(mod.isOrphanMarker(P + HEX.slice(0, 63) + 'A'), false); // one uppercase, last
  assert.equal(mod.isOrphanMarker(P + 'A' + HEX.slice(1)), false); // one uppercase, first
  assert.equal(mod.isOrphanMarker(P + HEX.slice(0, 63) + 'g'), false); // non-hex, last
  assert.equal(mod.isOrphanMarker(P + 'g' + HEX.slice(1)), false); // non-hex, first
  assert.equal(mod.isOrphanMarker(P + HEX.slice(0, 63) + '-'), false);
  assert.equal(mod.isOrphanMarker(P + HEX + '\n'), false); // trailing newline
  assert.equal(mod.isOrphanMarker(P + HEX + ' '), false); // trailing space
  assert.equal(mod.isOrphanMarker(P + ' ' + HEX), false); // space between
  assert.equal(mod.isOrphanMarker(P + '\n' + HEX), false); // leading newline
  assert.equal(mod.isOrphanMarker(P + HEX.slice(0, 32) + '\n' + HEX.slice(32)), false); // embedded newline
  assert.equal(mod.isOrphanMarker(P + HEX + '\n' + HEX), false); // second line (no /m)
  assert.equal(mod.isOrphanMarker('xx' + P + HEX), false);
});

// ---- orphanMarkerMatches ----------------------------------------------------

test('orphanMarkerMatches: equal valid marker is true', () => {
  assert.equal(mod.orphanMarkerMatches(P + HEX, P + HEX), true);
});

test('orphanMarkerMatches: same length, one char different is false', () => {
  const other = P + HEX.slice(0, 63) + (HEX[63] === '0' ? '1' : '0');
  assert.equal(mod.isOrphanMarker(other), true);
  assert.equal(mod.orphanMarkerMatches(other, P + HEX), false);
  const first = P + (HEX[0] === '0' ? '1' : '0') + HEX.slice(1);
  assert.equal(mod.orphanMarkerMatches(first, P + HEX), false);
});

test('orphanMarkerMatches: different length is false and does not throw', () => {
  assert.equal(mod.orphanMarkerMatches(P + HEX + ' ', P + HEX), false); // trailing space
  assert.equal(mod.orphanMarkerMatches(P + HEX + '\n', P + HEX), false);
  assert.equal(mod.orphanMarkerMatches(P + HEX.slice(1), P + HEX), false);
  assert.equal(mod.orphanMarkerMatches('', P + HEX), false);
  assert.equal(mod.orphanMarkerMatches(P + HEX + HEX, P + HEX), false);
  // multi-byte char: same JS length is not required, byte length differs
  assert.equal(mod.orphanMarkerMatches(P + HEX.slice(0, 63) + 'é', P + HEX), false);
});

test('orphanMarkerMatches: non-string comment is false', () => {
  for (const c of [null, undefined, 0, 1, {}, [], true]) {
    assert.equal(mod.orphanMarkerMatches(c, P + HEX), false);
  }
  assert.equal(mod.orphanMarkerMatches([P + HEX], P + HEX), false);
});

test('orphanMarkerMatches: an invalid marker never matches, even equal to the comment', () => {
  const bad = [
    HEX,
    P + HEX.slice(1),
    P + HEX.toUpperCase(),
    P + HEX + '\n',
    '',
    mod.ACCOUNT_DELETION_CANCEL_COMMENT,
    P,
    null,
    undefined,
  ];
  for (const m of bad) {
    assert.equal(mod.orphanMarkerMatches(m, m), false, String(m));
  }
});

// ---- REFUND_NEVER_SUCCEEDS --------------------------------------------------

test('REFUND_NEVER_SUCCEEDS: exactly the four never-retry codes', () => {
  assert.equal(mod.REFUND_NEVER_SUCCEEDS.size, 4);
  assert.deepEqual(
    [...mod.REFUND_NEVER_SUCCEEDS].sort(),
    ['charge_disputed', 'charge_expired_for_capture', 'charge_not_refundable', 'refund_disputed_payment'],
  );
  for (const c of ['charge_disputed', 'refund_disputed_payment', 'charge_not_refundable', 'charge_expired_for_capture']) {
    assert.equal(mod.REFUND_NEVER_SUCCEEDS.has(c), true, c);
  }
});

test('REFUND_NEVER_SUCCEEDS: retryable and already-refunded codes are not in it', () => {
  for (const c of [
    'rate_limit',
    'api_connection_error',
    'balance_insufficient',
    'resource_missing',
    'charge_already_refunded',
    'lock_timeout',
    '',
    'CHARGE_DISPUTED',
    'charge_disputed ',
  ]) {
    assert.equal(mod.REFUND_NEVER_SUCCEEDS.has(c), false, JSON.stringify(c));
  }
});

// ---- isStripeGone -----------------------------------------------------------

test('isStripeGone: resource_missing alone is true', () => {
  assert.equal(mod.isStripeGone({ code: 'resource_missing' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'No such subscription: sub_1' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'unrelated text' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', statusCode: 500 }), true);
});

test('isStripeGone: statusCode 404 alone is true', () => {
  assert.equal(mod.isStripeGone({ statusCode: 404 }), true);
  assert.equal(mod.isStripeGone({ statusCode: 404, code: 'something_else' }), true);
  assert.equal(mod.isStripeGone({ statusCode: 404, message: 'No such customer' }), true);
});

test('isStripeGone: non-object and empty input is false', () => {
  for (const v of [null, undefined, 'resource_missing', '404', 404, 0, '', false, {}, []]) {
    assert.equal(mod.isStripeGone(v), false, String(v));
  }
});

test('isStripeGone: other status codes and codes are false', () => {
  for (const s of [400, 401, 402, 403, 405, 409, 429, 500, 502, 503, '404', undefined, null]) {
    assert.equal(mod.isStripeGone({ statusCode: s }), false, String(s));
  }
  assert.equal(mod.isStripeGone({ code: 'rate_limit', statusCode: 429 }), false);
  assert.equal(mod.isStripeGone({ code: 'RESOURCE_MISSING' }), false);
  assert.equal(mod.isStripeGone({ code: 'resource_missing_x' }), false);
  assert.equal(mod.isStripeGone({ code: 'api_connection_error', message: 'No such thing' }), false);
});

test('isStripeGone: a similar object in the other mode is NOT gone (hard error)', () => {
  const live = 'No such subscription: sub_1; a similar object exists in live mode, but a test mode key was used';
  const test_ = 'No such subscription: sub_1; a similar object exists in test mode, but a live mode key was used';
  for (const e of [{ code: 'resource_missing' }, { statusCode: 404 }, { code: 'resource_missing', statusCode: 404 }]) {
    assert.equal(mod.isStripeGone({ ...e, message: live }), false);
    assert.equal(mod.isStripeGone({ ...e, message: test_ }), false);
    assert.equal(mod.isStripeGone({ ...e, message: 'EXISTS IN LIVE MODE' }), false);
    assert.equal(mod.isStripeGone({ ...e, message: 'Exists In Test Mode' }), false);
    assert.equal(mod.isStripeGone({ ...e, message: 'exists in live mode' }), false);
  }
});

test('isStripeGone: the mode phrase must match exactly to veto', () => {
  // Not "live"/"test" mode, so no veto.
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'exists in prod mode' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'exists in live' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'exists in  live mode' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'live mode' }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 'exist in live mode' }), true);
});

test('isStripeGone: a non-string message cannot veto', () => {
  assert.equal(mod.isStripeGone({ statusCode: 404, message: {} }), true);
  assert.equal(mod.isStripeGone({ statusCode: 404, message: { toString: () => 'exists in live mode' } }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: ['exists in live mode'] }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: 42 }), true);
  assert.equal(mod.isStripeGone({ code: 'resource_missing', message: null }), true);
});

// ---- call budget + frozen option objects -----------------------------------

test('STRIPE_WEBHOOK_READ_OPTIONS and STRIPE_CHECKOUT_READ_OPTIONS: exact and frozen', () => {
  assert.deepEqual({ ...mod.STRIPE_WEBHOOK_READ_OPTIONS }, { timeout: 6000, maxNetworkRetries: 0 });
  assert.deepEqual({ ...mod.STRIPE_CHECKOUT_READ_OPTIONS }, { timeout: 5000, maxNetworkRetries: 0 });
  assert.equal(Object.isFrozen(mod.STRIPE_WEBHOOK_READ_OPTIONS), true);
  assert.equal(Object.isFrozen(mod.STRIPE_CHECKOUT_READ_OPTIONS), true);
  assert.throws(() => { mod.STRIPE_WEBHOOK_READ_OPTIONS.timeout = 1; }, TypeError);
  assert.throws(() => { mod.STRIPE_CHECKOUT_READ_OPTIONS.maxNetworkRetries = 2; }, TypeError);
  assert.equal(mod.STRIPE_WEBHOOK_READ_OPTIONS.timeout, 6000);
  assert.equal(mod.STRIPE_CHECKOUT_READ_OPTIONS.maxNetworkRetries, 0);
});

test('STRIPE_CALL_WORST_MS is twice the webhook read timeout (one call + one retry-free margin)', () => {
  assert.equal(mod.STRIPE_CALL_WORST_MS, 2 * mod.STRIPE_WEBHOOK_READ_OPTIONS.timeout);
  assert.equal(mod.STRIPE_CALL_WORST_MS, 12000);
});

// ---- _budget (#797): the per-call deadline check -----------------------------
// Throws StripeDeadlineError(step) when one more worst-case call would end after
// the deadline: Date.now() + STRIPE_CALL_WORST_MS > deadlineMs. Exactly at the
// deadline is still allowed. Date.now is stubbed so the boundary is exact.

function withNow(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try { return fn(); } finally { Date.now = real; }
}

test('_budget: exactly at the deadline passes; 1 ms over throws; 1 ms under passes', () => {
  const W = mod.STRIPE_CALL_WORST_MS;
  const now = 1_000_000;
  const check = mod._budget(now + W);
  withNow(now, () => assert.doesNotThrow(() => check('at')));
  withNow(now - 1, () => assert.doesNotThrow(() => check('under')));
  withNow(now + 1, () => {
    assert.throws(() => check('cancel sub_1'), (e) => {
      assert.ok(e instanceof mod.StripeDeadlineError);
      assert.equal(e.name, 'StripeDeadlineError');
      assert.equal(e.message, 'Stripe time budget spent before cancel sub_1');
      return true;
    });
  });
});

test('_budget: the margin is STRIPE_CALL_WORST_MS ahead of now, not behind it', () => {
  const W = mod.STRIPE_CALL_WORST_MS;
  const now = 5_000_000;
  // A deadline W/2 away is already too close for one more worst-case call.
  withNow(now, () => assert.throws(() => mod._budget(now + W / 2)('half'), mod.StripeDeadlineError));
  // A deadline 2W away leaves room.
  withNow(now, () => assert.doesNotThrow(() => mod._budget(now + 2 * W)('double')));
  // A deadline already passed throws.
  withNow(now, () => assert.throws(() => mod._budget(now - 1)('past'), mod.StripeDeadlineError));
});

test('_budget: reads the clock on every call, not once when built', () => {
  const W = mod.STRIPE_CALL_WORST_MS;
  const check = withNow(0, () => mod._budget(W));
  withNow(0, () => assert.doesNotThrow(() => check('first')));
  withNow(1, () => assert.throws(() => check('second'), mod.StripeDeadlineError));
});
