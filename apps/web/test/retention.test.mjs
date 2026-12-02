// Direct tests for src/lib/retention.ts: the Free 24 h window, the signed-URL TTL
// (presignTtlSec, fails closed), the "deleted in ..." wording (formatExpiresIn), the demo
// flag, and structural pins on JOB_RETAINED_UNTIL_SQL. Deterministic: nowMs is injected
// everywhere except the two default-parameter checks, which use dates far from any clock.
// Run: node --experimental-strip-types --test test/retention.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RETENTION_HOURS,
  RETENTION_MS,
  RETENTION_SEC,
  PAID_RETENTION_GRACE_DAYS,
  JOB_RETAINED_UNTIL_SQL,
  DEMO_RETAINED_UNTIL,
  isDemoRow,
  presignTtlSec,
  formatExpiresIn,
} from '../src/lib/retention.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

test('constants: 24 h in hours, ms, sec; grace 30 days', () => {
  assert.equal(RETENTION_HOURS, 24);
  assert.equal(RETENTION_MS, 86_400_000);
  assert.equal(RETENTION_SEC, 86_400);
  assert.equal(RETENTION_MS, RETENTION_HOURS * 3600 * 1000);
  assert.equal(RETENTION_SEC * 1000, RETENTION_MS);
  assert.equal(PAID_RETENTION_GRACE_DAYS, 30);
});

// ---- presignTtlSec ----
test('presignTtlSec: null and undefined fail closed to 60', () => {
  assert.equal(presignTtlSec(null, NOW), 60);
  assert.equal(presignTtlSec(undefined, NOW), 60);
});

test('presignTtlSec: null/undefined are rejected explicitly, not read as the epoch', () => {
  // new Date(null) is the epoch (0). With a clock before 1970 that would be a positive TTL.
  assert.equal(presignTtlSec(null, -1_000_000), 60);
  assert.equal(presignTtlSec(undefined, -1_000_000), 60);
  assert.equal(presignTtlSec(new Date(0), -1_000_000), 1000);
});

test('presignTtlSec: unparseable / invalid input fails closed to 60', () => {
  assert.equal(presignTtlSec('garbage', NOW), 60);
  assert.equal(presignTtlSec('', NOW), 60);
  assert.equal(presignTtlSec(new Date('nope'), NOW), 60);
  assert.equal(presignTtlSec(new Date(NaN), NOW), 60);
  assert.equal(presignTtlSec(new Date(Infinity), NOW), 60);
  assert.equal(presignTtlSec({}, NOW), 60);
});

test('presignTtlSec: far-future expiry is not mistaken for unreadable (cap, not 60)', () => {
  assert.equal(presignTtlSec('2099-12-31T00:00:00Z', NOW), RETENTION_SEC);
});

test('presignTtlSec: past and equal-to-now expiry -> 60 floor', () => {
  assert.equal(presignTtlSec(new Date(NOW - HOUR), NOW), 60);
  assert.equal(presignTtlSec(new Date(NOW - 1), NOW), 60);
  assert.equal(presignTtlSec(new Date(NOW), NOW), 60);
});

test('presignTtlSec: 59 s, 60 s, 61 s remaining', () => {
  assert.equal(presignTtlSec(new Date(NOW + 59 * SEC), NOW), 60);
  assert.equal(presignTtlSec(new Date(NOW + 60 * SEC), NOW), 60);
  assert.equal(presignTtlSec(new Date(NOW + 61 * SEC), NOW), 61);
});

test('presignTtlSec: between floor and cap returns floor of remaining seconds', () => {
  assert.equal(presignTtlSec(new Date(NOW + 90_900), NOW), 90);
  assert.equal(presignTtlSec(new Date(NOW + 90_999), NOW), 90);
  assert.equal(presignTtlSec(new Date(NOW + 5 * HOUR), NOW), 5 * 3600);
  assert.equal(presignTtlSec(new Date(NOW + 61_999), NOW), 61);
});

test('presignTtlSec: cap at RETENTION_SEC, exact and beyond', () => {
  assert.equal(presignTtlSec(new Date(NOW + RETENTION_MS - SEC), NOW), RETENTION_SEC - 1);
  assert.equal(presignTtlSec(new Date(NOW + RETENTION_MS), NOW), RETENTION_SEC);
  assert.equal(presignTtlSec(new Date(NOW + RETENTION_MS + SEC), NOW), RETENTION_SEC);
  assert.equal(presignTtlSec(new Date(NOW + 30 * 24 * HOUR), NOW), RETENTION_SEC);
});

test('presignTtlSec: Date and ISO string agree', () => {
  for (const off of [-HOUR, 30 * SEC, 90_900, 5 * HOUR, 40 * HOUR]) {
    const d = new Date(NOW + off);
    assert.equal(presignTtlSec(d.toISOString(), NOW), presignTtlSec(d, NOW));
  }
  assert.equal(presignTtlSec(new Date(NOW + 5 * HOUR).toISOString(), NOW), 18_000);
});

test('presignTtlSec: default nowMs is the wall clock (no injected clock)', () => {
  assert.equal(presignTtlSec(new Date('2000-01-01T00:00:00Z')), 60);
  assert.equal(presignTtlSec(new Date('2099-12-31T00:00:00Z')), RETENTION_SEC);
  assert.equal(presignTtlSec('2099-12-31T00:00:00Z'), RETENTION_SEC);
});

// ---- formatExpiresIn ----
test('formatExpiresIn: zero and negative -> expired', () => {
  assert.equal(formatExpiresIn(NOW, NOW), 'expired');
  assert.equal(formatExpiresIn(NOW - 1, NOW), 'expired');
  assert.equal(formatExpiresIn(NOW - 5 * HOUR, NOW), 'expired');
});

test('formatExpiresIn: under a minute', () => {
  assert.equal(formatExpiresIn(NOW + 1, NOW), 'in under a minute');
  assert.equal(formatExpiresIn(NOW + 0.5, NOW), 'in under a minute');
  assert.equal(formatExpiresIn(NOW + 59_999, NOW), 'in under a minute');
});

test('formatExpiresIn: minutes, singular and plural', () => {
  assert.equal(formatExpiresIn(NOW + 60_000, NOW), 'in 1 minute');
  assert.equal(formatExpiresIn(NOW + 119_999, NOW), 'in 1 minute');
  assert.equal(formatExpiresIn(NOW + 2 * MIN, NOW), 'in 2 minutes');
  assert.equal(formatExpiresIn(NOW + 59 * MIN + 59 * SEC, NOW), 'in 59 minutes');
});

test('formatExpiresIn: hours, singular and plural', () => {
  assert.equal(formatExpiresIn(NOW + 60 * MIN, NOW), 'in 1 hour');
  assert.equal(formatExpiresIn(NOW + 119 * MIN, NOW), 'in 1 hour');
  assert.equal(formatExpiresIn(NOW + 2 * HOUR, NOW), 'in 2 hours');
  assert.equal(formatExpiresIn(NOW + 24 * HOUR, NOW), 'in 24 hours');
  assert.equal(formatExpiresIn(NOW + 47 * HOUR + 59 * MIN, NOW), 'in 47 hours');
});

test('formatExpiresIn: 48 h threshold switches to days (floor)', () => {
  assert.equal(formatExpiresIn(NOW + 48 * HOUR, NOW), 'in 2 days');
  assert.equal(formatExpiresIn(NOW + 49 * HOUR, NOW), 'in 2 days');
  assert.equal(formatExpiresIn(NOW + 71 * HOUR, NOW), 'in 2 days');
  assert.equal(formatExpiresIn(NOW + 72 * HOUR, NOW), 'in 3 days');
  assert.equal(formatExpiresIn(NOW + 30 * 24 * HOUR, NOW), 'in 30 days');
});

test('formatExpiresIn: default nowMs is the wall clock (no injected clock)', () => {
  assert.equal(formatExpiresIn(0), 'expired');
  assert.equal(formatExpiresIn(HOUR), 'expired'); // 1 h after the epoch: expired against the real clock, not against 0
  assert.match(formatExpiresIn(Date.UTC(2099, 11, 31)), /^in \d+ days$/);
  assert.notEqual(formatExpiresIn(Date.UTC(2099, 11, 31)), 'expired');
});

// ---- isDemoRow ----
test('isDemoRow: only is_demo === true', () => {
  assert.equal(isDemoRow({ is_demo: true }), true);
  assert.equal(isDemoRow({ is_demo: false }), false);
  assert.equal(isDemoRow({ is_demo: null }), false);
  assert.equal(isDemoRow({ is_demo: undefined }), false);
  assert.equal(isDemoRow({}), false);
  assert.equal(isDemoRow({ is_demo: 1 }), false);
  assert.equal(isDemoRow({ is_demo: 'true' }), false);
  assert.equal(isDemoRow(null), false);
  assert.equal(isDemoRow(undefined), false);
});

// ---- DEMO_RETAINED_UNTIL / SQL ----
test('DEMO_RETAINED_UNTIL: pinned both ways against the SQL literal, finite', () => {
  assert.ok(JOB_RETAINED_UNTIL_SQL.includes(`THEN '${DEMO_RETAINED_UNTIL}'::timestamptz`));
  const lits = JOB_RETAINED_UNTIL_SQL.match(/'\d{4}-\d{2}-\d{2}T[^']*'/g) ?? [];
  assert.deepEqual(lits, [`'${DEMO_RETAINED_UNTIL}'`]);
  assert.ok(Number.isFinite(new Date(DEMO_RETAINED_UNTIL).getTime()));
  assert.notEqual(DEMO_RETAINED_UNTIL.toLowerCase(), 'infinity');
  assert.equal(DEMO_RETAINED_UNTIL, '2099-12-31T00:00:00Z');
});

test('JOB_RETAINED_UNTIL_SQL: structural pins', () => {
  const sql = JOB_RETAINED_UNTIL_SQL;
  const has = (s) => assert.ok(sql.includes(s), `missing: ${s}`);
  assert.ok(sql.startsWith('(CASE WHEN jobs.is_demo THEN '));
  assert.ok(sql.endsWith(')) END)'));
  has(' ELSE GREATEST(jobs.expires_at, (SELECT MAX(p.paid_until) + interval \'30 days\' FROM (');
  has(" WHEN s.status IN ('active','trialing') THEN s.current_period_end");
  has(" WHEN s.status = 'past_due' THEN s.current_period_start + interval '7 days'");
  has(" WHEN s.status IN ('canceled','paused') THEN LEAST(s.current_period_end, s.updated_at)");
  has(' END AS paid_until');
  has(' FROM public.subscriptions s');
  has(' WHERE s.user_id = jobs.user_id');
  has(" AND s.plan_code IN ('pro','studio')");
  has(' WHERE p.paid_until >= jobs.created_at');
  has(" AND jobs.expires_at = jobs.created_at + interval '24 hours'");
  has(" AND jobs.client_ip_hash <> 'purged'");
  assert.ok(!/infinity/i.test(sql));
  assert.ok(!/incomplete/i.test(sql));
  assert.equal((sql.match(/interval '30 days'/g) ?? []).length, 1);
  assert.equal((sql.match(/interval '7 days'/g) ?? []).length, 1);
  assert.equal((sql.match(/interval '24 hours'/g) ?? []).length, 1);
  assert.equal((sql.match(/GREATEST\(/g) ?? []).length, 1);
  assert.equal((sql.match(/LEAST\(/g) ?? []).length, 1);
  assert.equal((sql.match(/\(/g) ?? []).length, (sql.match(/\)/g) ?? []).length);
  assert.ok(sql.includes(`interval '${PAID_RETENTION_GRACE_DAYS} days'`));
});

test('JOB_RETAINED_UNTIL_SQL: past_due 7 days equals PAST_DUE_GRACE_MS in entitlements.ts', () => {
  const src = readFileSync(join(HERE, '..', 'src', 'lib', 'billing', 'entitlements.ts'), 'utf8');
  const m = src.match(/export const PAST_DUE_GRACE_MS = (\d+) \* 24 \* 3600 \* 1000;/);
  assert.ok(m, 'PAST_DUE_GRACE_MS not found in expected form');
  assert.ok(JOB_RETAINED_UNTIL_SQL.includes(`current_period_start + interval '${m[1]} days'`));
});
