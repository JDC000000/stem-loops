// Limiters for POST /api/auth/resend-confirmation (QW-7), src/lib/auth/resend-limit.ts.
//
// The REAL module is transpiled in memory (it is import-free) and loaded through a data URL. Every
// test imports its own copy (a `#n` suffix makes the URL distinct), so the module-level maps start
// empty and tests cannot leak into each other. Every call passes an explicit `now`: no wall clock,
// no sleeps. resend-confirmation-route.test.mjs covers the limiter through the route; this file
// pins the boundaries, Retry-After rounding, key normalisation, clock skew and the 10_000-key bound.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.env.RESEND_LIMIT_SRC ?? join(WEB, 'src/lib/auth/resend-limit.ts');
const js = ts.transpileModule(readFileSync(SRC, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const baseUrl = 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
let n = 0;
const load = () => import(`${baseUrl}#${++n}`);

const WINDOW = 600_000;
const EMAIL_WINDOW = 60_000;
const CAP = 10_000;

// ---------------------------------------------------------------- constants

test('exported constants are pinned: 5 per 10 min per IP, one per address per 60 s', async () => {
  const m = await load();
  assert.equal(m.RESEND_IP_LIMIT, 5);
  assert.equal(m.RESEND_IP_WINDOW_MS, 600_000);
  assert.equal(m.RESEND_EMAIL_WINDOW_MS, 60_000);
});

// ---------------------------------------------------------------- per-IP window

test('IP: the 5th request is admitted and the 6th refused', async () => {
  const m = await load();
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('1.1.1.1', 1000), true, `request ${i}`);
  assert.equal(m.admitResendIp('1.1.1.1', 1000), false);
});

test('IP: a refused call neither moves the window nor changes Retry-After, and stays refused', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) m.admitResendIp('1.1.1.1', 0);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 100_000), 500);
  for (let i = 0; i < 10; i++) assert.equal(m.admitResendIp('1.1.1.1', 100_000), false);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 100_000), 500);
  // Still the window that began at 0: it ends at exactly 600_000, not 700_000.
  assert.equal(m.admitResendIp('1.1.1.1', 599_999), false);
  assert.equal(m.admitResendIp('1.1.1.1', WINDOW), true);
});

test('IP: the window starts at the FIRST request and is not extended by later admitted ones', async () => {
  const m = await load();
  const times = [0, 100, 200, 300_000, 599_999];
  for (const t of times) assert.equal(m.admitResendIp('1.1.1.1', t), true);
  assert.equal(m.admitResendIp('1.1.1.1', 599_999), false);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 599_999), 1);
  assert.equal(m.admitResendIp('1.1.1.1', WINDOW), true); // start + WINDOW, measured from 0
});

test('IP: the window resets at exactly start + WINDOW and not 1 ms earlier', async () => {
  const m = await load();
  const start = 5_000;
  for (let i = 0; i < 5; i++) m.admitResendIp('1.1.1.1', start);
  assert.equal(m.admitResendIp('1.1.1.1', start + WINDOW - 1), false);
  assert.equal(m.admitResendIp('1.1.1.1', start + WINDOW), true);
});

test('IP: a reset starts a fresh count of exactly 5 and a new window start', async () => {
  const m = await load();
  for (let i = 0; i < 6; i++) m.admitResendIp('1.1.1.1', 0);
  const t = WINDOW + 7;
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('1.1.1.1', t), true, `after reset ${i}`);
  assert.equal(m.admitResendIp('1.1.1.1', t), false);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', t), 600);
  // The new window began at t, so it ends at t + WINDOW (not at the old end).
  assert.equal(m.admitResendIp('1.1.1.1', t + WINDOW - 1), false);
  assert.equal(m.admitResendIp('1.1.1.1', t + WINDOW), true);
});

test('IP: addresses are independent (one exhausted does not affect another)', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) m.admitResendIp('1.1.1.1', 0);
  assert.equal(m.admitResendIp('1.1.1.1', 0), false);
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('2.2.2.2', 0), true);
  assert.equal(m.admitResendIp('2.2.2.2', 0), false);
  // A different window start for each.
  assert.equal(m.admitResendIp('3.3.3.3', 400_000), true);
  assert.equal(m.resendIpRetryAfterSec('3.3.3.3', 400_000), 600);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 400_000), 200);
});

test('IP: a clock that runs backwards keeps the current window (still counted, still refused)', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) assert.equal(m.admitResendIp('1.1.1.1', 1_000), true);
  assert.equal(m.admitResendIp('1.1.1.1', 0), false);
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 0), 601);
});

// ---------------------------------------------------------------- Retry-After

test('Retry-After: an unknown IP gets 1', async () => {
  const m = await load();
  assert.equal(m.resendIpRetryAfterSec('9.9.9.9', 0), 1);
  assert.equal(m.resendIpRetryAfterSec('9.9.9.9', 123_456_789), 1);
});

test('Retry-After: rounds UP at several offsets within the window', async () => {
  const m = await load();
  m.admitResendIp('1.1.1.1', 0);
  const cases = [
    [0, 600],
    [1, 600], // 599.999 s -> 600
    [400, 600], // 599.6 s -> 600 (round() would give 600, floor() 599)
    [600, 600], // 599.4 s -> 600 (round() would give 599)
    [999, 600],
    [1_000, 599],
    [1_001, 599],
    [300_000, 300],
    [598_999, 2],
    [599_000, 1],
    [599_001, 1], // 0.999 s -> 1
    [599_400, 1], // 0.6 s -> 1
    [599_999, 1],
  ];
  for (const [now, want] of cases) {
    assert.equal(m.resendIpRetryAfterSec('1.1.1.1', now), want, `now=${now}`);
  }
});

test('Retry-After: never below 1, at or after expiry', async () => {
  const m = await load();
  m.admitResendIp('1.1.1.1', 0);
  for (const now of [WINDOW - 1, WINDOW, WINDOW + 1, WINDOW + 500, WINDOW + 1_000, WINDOW * 10]) {
    assert.equal(m.resendIpRetryAfterSec('1.1.1.1', now), 1, `now=${now}`);
  }
});

test('Retry-After: reading it does not change state (no count, no window, no new key)', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) m.admitResendIp('1.1.1.1', 0);
  for (let i = 0; i < 20; i++) m.resendIpRetryAfterSec('1.1.1.1', WINDOW + 5);
  // Past expiry, reading must NOT have reset the window: it still reports the old start.
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 1_000), 599);
  assert.equal(m.admitResendIp('1.1.1.1', 1_000), false);
  // Reading an unknown IP must not register it (a registered key would report > 1 at now=0).
  m.resendIpRetryAfterSec('7.7.7.7', 0);
  assert.equal(m.resendIpRetryAfterSec('7.7.7.7', 0), 1);
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('7.7.7.7', 0), true);
  assert.equal(m.admitResendIp('7.7.7.7', 0), false);
});

// ---------------------------------------------------------------- per-address window

test('email: one per address; blocked at +59_999, allowed at exactly +60_000', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('a@x.com', 1_000), true);
  assert.equal(m.admitResendEmail('a@x.com', 1_000), false);
  assert.equal(m.admitResendEmail('a@x.com', 1_000 + EMAIL_WINDOW - 1), false);
  assert.equal(m.admitResendEmail('a@x.com', 1_000 + EMAIL_WINDOW), true);
});

test('email: the allowed send at +60_000 opens a new full window', async () => {
  const m = await load();
  m.admitResendEmail('a@x.com', 0);
  assert.equal(m.admitResendEmail('a@x.com', EMAIL_WINDOW), true);
  assert.equal(m.admitResendEmail('a@x.com', EMAIL_WINDOW + EMAIL_WINDOW - 1), false);
  assert.equal(m.admitResendEmail('a@x.com', EMAIL_WINDOW * 2), true);
});

test('email: a blocked attempt does NOT extend the window', async () => {
  const m = await load();
  m.admitResendEmail('a@x.com', 0);
  assert.equal(m.admitResendEmail('a@x.com', 30_000), false);
  assert.equal(m.admitResendEmail('a@x.com', 59_999), false);
  assert.equal(m.admitResendEmail('a@x.com', EMAIL_WINDOW), true); // not pushed to 90_000
});

test('email: the key is trimmed and lower-cased', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('  Foo@Bar.COM \t', 0), true);
  assert.equal(m.admitResendEmail('foo@bar.com', 1), false);
  assert.equal(m.admitResendEmail('FOO@BAR.COM', 2), false);
  assert.equal(m.admitResendEmail('\n foo@bar.com\n', 3), false);
  assert.equal(m.admitResendEmail('Foo@Bar.Com', 4), false);
});

test('email: leading/trailing whitespace alone must not create a separate key', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail(' a@x.com', 0), true);
  assert.equal(m.admitResendEmail('a@x.com', 1), false);
  assert.equal(m.admitResendEmail('a@x.com ', 2), false);
});

test('email: upper-case alone must not create a separate key', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('A@X.COM', 0), true);
  assert.equal(m.admitResendEmail('a@x.com', 1), false);
});

test('email: inner characters are preserved and different addresses are independent', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('ab@x.com', 0), true);
  assert.equal(m.admitResendEmail('a b@x.com', 0), true); // inner space kept
  assert.equal(m.admitResendEmail('a.b@x.com', 0), true); // dot kept
  assert.equal(m.admitResendEmail('ab+tag@x.com', 0), true); // plus-tag kept
  assert.equal(m.admitResendEmail('ab@y.com', 0), true); // other domain
  assert.equal(m.admitResendEmail('ba@x.com', 0), true);
  // Each is now blocked on its own.
  for (const e of ['ab@x.com', 'a b@x.com', 'a.b@x.com', 'ab+tag@x.com', 'ab@y.com', 'ba@x.com']) {
    assert.equal(m.admitResendEmail(e, 1), false, e);
  }
});

test('email: a clock earlier than the last send does NOT block, and re-records the new time', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('a@x.com', 100_000), true);
  assert.equal(m.admitResendEmail('a@x.com', 50_000), true); // skewed: allowed
  // Recorded as 50_000 now: blocked inside its window, allowed at +60_000.
  assert.equal(m.admitResendEmail('a@x.com', 50_000 + EMAIL_WINDOW - 1), false);
  assert.equal(m.admitResendEmail('a@x.com', 50_000 + EMAIL_WINDOW), true);
});

test('email: the same instant as the last send is blocked (skew branch is now >= last)', async () => {
  const m = await load();
  m.admitResendEmail('a@x.com', 5_000);
  assert.equal(m.admitResendEmail('a@x.com', 5_000), false);
  assert.equal(m.admitResendEmail('a@x.com', 4_999), true); // one ms earlier: skew, allowed
});

// ---------------------------------------------------------------- eviction: IP map

const fillIps = (m, now) => {
  for (let i = 0; i < CAP; i++) m.admitResendIp(`ip${i}`, now);
};
// Non-mutating presence probe: a tracked IP reports its remaining window, an unknown one reports 1.
// Probed at now=0 (before every window start) so a tracked IP always reports > 1 whatever its start.
const hasIp = (m, ip) => m.resendIpRetryAfterSec(ip, 0) > 1;

test('IP bound: a new IP at the cap evicts the OLDEST, not the second or the newest', async () => {
  const m = await load();
  fillIps(m, 0);
  assert.ok(hasIp(m, 'ip0') && hasIp(m, 'ip1') && hasIp(m, `ip${CAP - 1}`));
  assert.equal(m.admitResendIp('fresh', 0), true);
  assert.equal(hasIp(m, 'ip0'), false, 'oldest evicted');
  assert.equal(hasIp(m, 'ip1'), true, 'second kept');
  assert.equal(hasIp(m, `ip${CAP - 1}`), true, 'newest kept');
  assert.equal(hasIp(m, 'fresh'), true, 'new one tracked');
  // A second new IP evicts the next oldest.
  assert.equal(m.admitResendIp('fresh2', 0), true);
  assert.equal(hasIp(m, 'ip1'), false);
  assert.equal(hasIp(m, 'ip2'), true);
});

test('IP bound: an evicted IP gets a fresh allowance of 5', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) m.admitResendIp('ip0', 0);
  assert.equal(m.admitResendIp('ip0', 0), false);
  for (let i = 1; i < CAP; i++) m.admitResendIp(`ip${i}`, 0);
  m.admitResendIp('fresh', 0); // evicts ip0
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('ip0', 0), true, `ip0 #${i}`);
  assert.equal(m.admitResendIp('ip0', 0), false);
});

test('IP bound: below the cap nothing is evicted', async () => {
  const m = await load();
  for (let i = 0; i < CAP - 1; i++) m.admitResendIp(`ip${i}`, 0);
  m.admitResendIp('fresh', 0); // the map reaches exactly CAP, no eviction yet
  assert.equal(hasIp(m, 'ip0'), true);
  assert.equal(hasIp(m, 'fresh'), true);
});

test('IP bound: a re-windowed IP is refreshed to the newest position and survives', async () => {
  const m = await load();
  fillIps(m, 0);
  assert.equal(m.admitResendIp('ip0', WINDOW), true); // expired window: re-set at the end
  assert.equal(m.admitResendIp('fresh', WINDOW), true); // evicts the oldest, now ip1
  assert.equal(hasIp(m, 'ip0'), true, 'refreshed ip0 survives');
  assert.equal(hasIp(m, 'ip1'), false, 'ip1 is now the oldest and goes');
  assert.equal(hasIp(m, 'ip2'), true);
});

test('IP bound: an existing IP at the cap evicts nobody (new window or same window)', async () => {
  const m = await load();
  fillIps(m, 0);
  assert.equal(m.admitResendIp('ip5', 10), true); // same window
  assert.equal(hasIp(m, 'ip0'), true);
  assert.equal(m.admitResendIp('ip5', WINDOW), true); // re-windowed existing key
  assert.equal(hasIp(m, 'ip0'), true, 'ip0 still tracked');
  assert.equal(hasIp(m, 'ip1'), true);
  assert.equal(hasIp(m, 'ip5'), true);
  // A refused call on an existing key evicts nobody either.
  for (let i = 0; i < 5; i++) m.admitResendIp('ip6', 10);
  assert.equal(m.admitResendIp('ip6', 10), false);
  assert.equal(hasIp(m, 'ip0'), true);
});

test('IP bound: a same-window admitted call does NOT refresh position (oldest is still evicted)', async () => {
  const m = await load();
  fillIps(m, 0);
  assert.equal(m.admitResendIp('ip0', 10), true); // same window, count 2: position must not move
  assert.equal(m.admitResendIp('fresh', 20), true);
  assert.equal(hasIp(m, 'ip0'), false, 'ip0 is still the oldest and is evicted');
  assert.equal(hasIp(m, 'ip1'), true);
  assert.equal(hasIp(m, 'ip2'), true);
  assert.equal(m.admitResendIp('fresh2', 20), true);
  assert.equal(hasIp(m, 'ip1'), false, 'ip1 is next oldest');
  assert.equal(hasIp(m, 'ip2'), true);
  // ip0 forgot its count: it starts a fresh window and gets a full allowance again.
  for (let i = 0; i < 5; i++) assert.equal(m.admitResendIp('ip0', 30), true, `fresh ip0 request ${i + 1}`);
  assert.equal(m.admitResendIp('ip0', 30), false);
});

test('IP bound: a REFUSED call does NOT refresh position (oldest is still evicted)', async () => {
  const m = await load();
  fillIps(m, 0);
  for (let i = 0; i < 4; i++) assert.equal(m.admitResendIp('ip0', 10), true); // count 5
  assert.equal(m.admitResendIp('ip0', 10), false); // refused
  assert.equal(m.admitResendIp('fresh', 20), true);
  assert.equal(hasIp(m, 'ip0'), false, 'ip0 is still the oldest and is evicted');
  assert.equal(hasIp(m, 'ip1'), true);
  assert.equal(m.admitResendIp('fresh2', 20), true);
  assert.equal(hasIp(m, 'ip1'), false, 'ip1 is next oldest');
  assert.equal(hasIp(m, 'ip2'), true);
  // Others keep their counts: ip2 has used 1 of 5, so exactly 4 more are admitted.
  for (let i = 0; i < 4; i++) assert.equal(m.admitResendIp('ip2', 30), true);
  assert.equal(m.admitResendIp('ip2', 30), false);
  // The evicted ip0 starts fresh.
  assert.equal(m.admitResendIp('ip0', 30), true);
});

// ---------------------------------------------------------------- eviction: email map

const fillEmails = (m, now) => {
  for (let i = 0; i < CAP; i++) m.admitResendEmail(`u${i}@x.com`, now);
};

test('email bound: a new address at the cap evicts the OLDEST; the newest is still blocked', async () => {
  const m = await load();
  fillEmails(m, 0);
  assert.equal(m.admitResendEmail('fresh@x.com', 1), true);
  assert.equal(m.admitResendEmail('u1@x.com', 2), false, 'second still blocked');
  assert.equal(m.admitResendEmail(`u${CAP - 1}@x.com`, 2), false, 'newest still blocked');
  assert.equal(m.admitResendEmail('fresh@x.com', 2), false, 'new one blocked');
  // The evicted oldest has been forgotten: its next send is admitted (and evicts the next oldest).
  assert.equal(m.admitResendEmail('u0@x.com', 2), true, 'oldest was evicted');
  assert.equal(m.admitResendEmail('u0@x.com', 3), false);
  assert.equal(m.admitResendEmail('u1@x.com', 3), true, 'u1 evicted by the re-add of u0');
  assert.equal(m.admitResendEmail(`u${CAP - 1}@x.com`, 3), false);
});

test('email bound: below the cap nothing is evicted', async () => {
  const m = await load();
  for (let i = 0; i < CAP - 1; i++) m.admitResendEmail(`u${i}@x.com`, 0);
  assert.equal(m.admitResendEmail('fresh@x.com', 1), true); // reaches CAP exactly
  assert.equal(m.admitResendEmail('u0@x.com', 2), false);
});

test('email bound: a re-sent address is refreshed to the newest position and survives', async () => {
  const m = await load();
  const T = 1_000_000;
  fillEmails(m, T);
  assert.equal(m.admitResendEmail('u0@x.com', T + EMAIL_WINDOW), true); // refresh to the end
  assert.equal(m.admitResendEmail('fresh@x.com', T + EMAIL_WINDOW), true); // evicts oldest = u1
  assert.equal(m.admitResendEmail('u0@x.com', T + EMAIL_WINDOW + 1), false, 'refreshed u0 survives');
  assert.equal(m.admitResendEmail('u1@x.com', T + EMAIL_WINDOW - 1), true, 'u1 was evicted');
});

test('email bound: re-sending an existing address at the cap evicts nobody', async () => {
  const m = await load();
  fillEmails(m, 0);
  assert.equal(m.admitResendEmail('u5@x.com', EMAIL_WINDOW), true);
  assert.equal(m.admitResendEmail('u0@x.com', EMAIL_WINDOW - 1), false, 'u0 still tracked');
  assert.equal(m.admitResendEmail('u1@x.com', EMAIL_WINDOW - 1), false, 'u1 still tracked');
});

test('email bound: the key is normalised before the bound check (case variants are not "new")', async () => {
  const m = await load();
  fillEmails(m, 0);
  assert.equal(m.admitResendEmail(' U5@X.COM ', EMAIL_WINDOW), true); // existing key, no eviction
  assert.equal(m.admitResendEmail('u0@x.com', EMAIL_WINDOW - 1), false);
});

// ---------------------------------------------------------------- reset hook

test('_resetResendLimits clears the IP map', async () => {
  const m = await load();
  for (let i = 0; i < 5; i++) m.admitResendIp('1.1.1.1', 0);
  assert.equal(m.admitResendIp('1.1.1.1', 0), false);
  m.admitResendIp('2.2.2.2', 0);
  m._resetResendLimits();
  assert.equal(m.resendIpRetryAfterSec('1.1.1.1', 0), 1);
  assert.equal(m.resendIpRetryAfterSec('2.2.2.2', 0), 1);
  for (let i = 1; i <= 5; i++) assert.equal(m.admitResendIp('1.1.1.1', 0), true);
  assert.equal(m.admitResendIp('1.1.1.1', 0), false);
});

test('_resetResendLimits clears the email map', async () => {
  const m = await load();
  m.admitResendEmail('a@x.com', 0);
  m.admitResendEmail('b@x.com', 0);
  assert.equal(m.admitResendEmail('a@x.com', 1), false);
  m._resetResendLimits();
  assert.equal(m.admitResendEmail('a@x.com', 1), true);
  assert.equal(m.admitResendEmail('b@x.com', 1), true);
  assert.equal(m.admitResendEmail('a@x.com', 2), false);
});

test('each load gets its own empty module state', async () => {
  const a = await load();
  a.admitResendEmail('a@x.com', 0);
  a.admitResendIp('1.1.1.1', 0);
  const b = await load();
  assert.equal(b.admitResendEmail('a@x.com', 0), true);
  assert.equal(b.resendIpRetryAfterSec('1.1.1.1', 0), 1);
});

// ---------------------------------------------------------------- default clock

test('default clock: with no `now` argument all three entry points use Date.now()', async () => {
  const m = await load();
  const clock = mock.method(Date, 'now', () => 9_000_000);
  try {
    for (let i = 0; i < 5; i++) assert.equal(m.admitResendIp('9.9.9.9'), true);
    assert.equal(m.admitResendIp('9.9.9.9'), false);
    assert.equal(m.resendIpRetryAfterSec('9.9.9.9'), 600);
    assert.equal(m.admitResendEmail('a@b.c'), true);
    assert.equal(m.admitResendEmail('a@b.c'), false);
    clock.mock.mockImplementation(() => 9_000_000 + EMAIL_WINDOW - 1);
    assert.equal(m.admitResendEmail('a@b.c'), false);
    clock.mock.mockImplementation(() => 9_000_000 + EMAIL_WINDOW);
    assert.equal(m.admitResendEmail('a@b.c'), true);
    clock.mock.mockImplementation(() => 9_000_000 + WINDOW);
    assert.equal(m.admitResendIp('9.9.9.9'), true, 'IP window reset at +WINDOW');
  } finally {
    clock.mock.restore();
  }
});

test('email window resets when the next send arrives later than exactly +EMAIL_WINDOW', async () => {
  const m = await load();
  assert.equal(m.admitResendEmail('late@x.com', 0), true);
  assert.equal(m.admitResendEmail('late@x.com', EMAIL_WINDOW - 1), false);
  assert.equal(m.admitResendEmail('late@x.com', EMAIL_WINDOW + 1), true);
});
