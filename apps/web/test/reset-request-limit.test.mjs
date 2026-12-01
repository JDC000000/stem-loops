// Unit tests for lib/auth/reset-request-limit.ts (issue #662). The clock is injected: no sleeps.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const js = ts.transpileModule(readFileSync(join(WEB, 'src/lib/auth/reset-request-limit.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const limit = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

beforeEach(() => limit._resetResetRequestLimits());

test('constants: 5 per 10 min per IP, one mail per address per 60 s', () => {
  assert.equal(limit.RESET_IP_LIMIT, 5);
  assert.equal(limit.RESET_IP_WINDOW_MS, 600_000);
  assert.equal(limit.RESET_EMAIL_WINDOW_MS, 60_000);
  assert.equal(limit.RESET_MAX_KEYS, 10_000);
});

test('IP: 5 admitted, the 6th refused (count >= 5 boundary)', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) assert.equal(limit.admitResetIp('x', t0), true, `n=${i + 1}`);
  assert.equal(limit.admitResetIp('x', t0), false);
  assert.equal(limit.admitResetIp('x', t0), false, 'refusals do not reset the window');
  assert.equal(limit.admitResetIp('y', t0), true, 'another IP is separate');
});

test('IP: window edge is exact (10 min - 1 ms refused, 10 min admitted) and restarts the count', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) limit.admitResetIp('x', t0);
  assert.equal(limit.admitResetIp('x', t0 + limit.RESET_IP_WINDOW_MS - 1), false);
  assert.equal(limit.admitResetIp('x', t0 + limit.RESET_IP_WINDOW_MS), true);
  for (let i = 0; i < 4; i++) assert.equal(limit.admitResetIp('x', t0 + limit.RESET_IP_WINDOW_MS), true);
  assert.equal(limit.admitResetIp('x', t0 + limit.RESET_IP_WINDOW_MS), false);
});

test('Retry-After: whole seconds, rounded up, never below 1; 1 for an unknown IP', () => {
  const t0 = 1_000_000;
  assert.equal(limit.resetIpRetryAfterSec('nobody', t0), 1);
  limit.admitResetIp('x', t0);
  assert.equal(limit.resetIpRetryAfterSec('x', t0), 600);
  assert.equal(limit.resetIpRetryAfterSec('x', t0 + 1), 600);
  assert.equal(limit.resetIpRetryAfterSec('x', t0 + 599_000), 1);
  assert.equal(limit.resetIpRetryAfterSec('x', t0 + 700_000), 1);
  assert.equal(limit.resetIpRetryAfterSec('x', t0 + 600), 600, '599.4 s left rounds UP (not to nearest)');
});

test('address: one per 60 s (59.999 s refused, 60 s admitted); key trims and lower-cases', () => {
  const t0 = 1_000_000;
  assert.equal(limit.admitResetEmail(' A@x.com ', t0), true);
  assert.equal(limit.admitResetEmail('a@x.com', t0 + 59_999), false);
  assert.equal(limit.admitResetEmail('a@x.com', t0 + 60_000), true);
  assert.equal(limit.admitResetEmail('b@x.com', t0 + 60_001), true);
});

test('address: a refused attempt does not extend the window', () => {
  const t0 = 1_000_000;
  limit.admitResetEmail('a@x.com', t0);
  assert.equal(limit.admitResetEmail('a@x.com', t0 + 30_000), false);
  assert.equal(limit.admitResetEmail('a@x.com', t0 + 60_000), true);
});

test('address: a clock that went backwards re-admits', () => {
  limit.admitResetEmail('a@x.com', 2_000_000);
  assert.equal(limit.admitResetEmail('a@x.com', 1_000_000), true);
});

test('address: no injected clock uses the real Date.now (second call inside 60 s refused)', () => {
  assert.equal(limit.admitResetEmail('real@x.com'), true);
  assert.equal(limit.admitResetEmail('real@x.com'), false);
});

test('IP: no injected clock uses the real Date.now (stubbed, so no wall-clock race)', () => {
  const realNow = Date.now;
  let t = 7_000_000;
  Date.now = () => t;
  try {
    for (let i = 0; i < 5; i++) assert.equal(limit.admitResetIp('real'), true);
    assert.equal(limit.admitResetIp('real'), false);
    assert.equal(limit.resetIpRetryAfterSec('real'), 600);
    t += 1_000;
    assert.equal(limit.resetIpRetryAfterSec('real'), 599);
  } finally {
    Date.now = realNow;
  }
});

test('bound: at MAX_KEYS the oldest address is evicted, newer ones are kept', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < limit.RESET_MAX_KEYS; i++) limit.admitResetEmail(`u${i}@x.com`, t0);
  assert.equal(limit.admitResetEmail('new@x.com', t0), true);
  assert.equal(limit.admitResetEmail('u0@x.com', t0), true, 'oldest was evicted, so it is admitted again');
  assert.equal(limit.admitResetEmail('u5000@x.com', t0), false, 'a newer key survives');
});

test('bound: at MAX_KEYS the oldest IP is evicted, newer ones are kept', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < limit.RESET_MAX_KEYS; i++) for (let j = 0; j < 5; j++) limit.admitResetIp(`ip${i}`, t0);
  assert.equal(limit.admitResetIp('fresh', t0), true);
  assert.equal(limit.admitResetIp('ip0', t0), true, 'oldest was evicted, so it starts a new window');
  assert.equal(limit.admitResetIp('ip5000', t0), false, 'a newer key keeps its count');
});

test('the limiter file stays import-free (so it shares no state with the resend limiter)', async () => {
  const src = readFileSync(join(WEB, 'src/lib/auth/reset-request-limit.ts'), 'utf8');
  assert.doesNotMatch(src, /^\s*import\s/m, 'must stay import-free');
});

test('address: with no injected clock, a moved Date.now re-admits after 60 s and not before', () => {
  const realNow = Date.now;
  let t = 9_000_000;
  Date.now = () => t;
  try {
    assert.equal(limit.admitResetEmail('moved@x.com'), true);
    t += 59_999;
    assert.equal(limit.admitResetEmail('moved@x.com'), false);
    t += 1;
    assert.equal(limit.admitResetEmail('moved@x.com'), true);
  } finally {
    Date.now = realNow;
  }
});

test('Retry-After: with no injected clock it counts down from the real Date.now', () => {
  const realNow = Date.now;
  let t = 9_000_000;
  Date.now = () => t;
  try {
    limit.admitResetIp('cd');
    t += 300_000;
    assert.equal(limit.resetIpRetryAfterSec('cd'), 300);
  } finally {
    Date.now = realNow;
  }
});

const fillIps = (t0) => {
  for (let i = 0; i < limit.RESET_MAX_KEYS; i++) for (let j = 0; j < 5; j++) limit.admitResetIp(`ip${i}`, t0);
};
const fillEmails = (t0) => {
  for (let i = 0; i < limit.RESET_MAX_KEYS; i++) limit.admitResetEmail(`u${i}@x.com`, t0);
};

test('bound IP: a window restart moves the IP to the newest position (delete before re-insert)', () => {
  const t0 = 1_000_000;
  const t1 = t0 + limit.RESET_IP_WINDOW_MS;
  fillIps(t0);
  for (let j = 0; j < 5; j++) assert.equal(limit.admitResetIp('ip0', t1), true);
  assert.equal(limit.admitResetIp('fresh', t1), true);
  assert.equal(limit.admitResetIp('ip0', t1), false, 'restarted ip0 is newest, so it is kept and still limited');
  assert.equal(limit.admitResetIp('ip1', t1), true, 'ip1 was the oldest and was evicted');
});

test('bound IP: a window restart of an existing IP evicts nobody (bound only on a new key)', () => {
  const t0 = 1_000_000;
  fillIps(t0);
  assert.equal(limit.admitResetIp('ip5', t0 + limit.RESET_IP_WINDOW_MS), true);
  assert.equal(limit.admitResetIp('ip0', t0), false, 'ip0 is still tracked and limited');
});

test('bound address: a re-admit moves the address to the newest position (delete before re-insert)', () => {
  const t0 = 1_000_000;
  const t1 = t0 + limit.RESET_EMAIL_WINDOW_MS;
  fillEmails(t0);
  assert.equal(limit.admitResetEmail('u0@x.com', t1), true);
  assert.equal(limit.admitResetEmail('new@x.com', t1), true);
  assert.equal(limit.admitResetEmail('u0@x.com', t1 + 1), false, 'renewed u0 is newest, so it is kept');
  assert.equal(limit.admitResetEmail('u1@x.com', t1 + 1), true, 'u1 was the oldest and was evicted');
});

test('bound address: re-admitting an existing address evicts nobody (bound only on a new key)', () => {
  const t0 = 1_000_000;
  fillEmails(t0);
  assert.equal(limit.admitResetEmail('u5@x.com', t0 + limit.RESET_EMAIL_WINDOW_MS), true);
  assert.equal(limit.admitResetEmail('u0@x.com', t0 + 1), false, 'u0 is still tracked');
});
