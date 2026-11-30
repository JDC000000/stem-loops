// Run: pnpm --filter web test   (node >= 22.6, built-in type stripping + test runner)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as retention from './retention.ts';
const { presignTtlSec, RETENTION_SEC } = retention;

const NOW = Date.parse('2026-10-10T12:00:00Z');
const at = (ms) => new Date(NOW + ms);
const H = 3600 * 1000;

test('fresh job gets the full 24h', () => {
  assert.equal(presignTtlSec(at(24 * H), NOW), RETENTION_SEC);
});
test('never exceeds the job\'s remaining life', () => {
  assert.equal(presignTtlSec(at(1 * H), NOW), 3600);
  assert.equal(presignTtlSec(at(23 * H).toISOString(), NOW), 23 * 3600);
});
test('never exceeds 24h even for legacy 7-day rows', () => {
  assert.equal(presignTtlSec(at(7 * 24 * H), NOW), RETENTION_SEC);
});
test('near/past expiry floors at 60s; null/garbage -> 60s floor (fails closed)', () => {
  assert.equal(presignTtlSec(at(5 * 1000), NOW), 60);
  assert.equal(presignTtlSec(at(-H), NOW), 60);
  // QA track B, B-12: an unreadable expiry fails CLOSED to the 60 s floor, never the 24 h max.
  assert.equal(presignTtlSec(null, NOW), 60);
  assert.equal(presignTtlSec(undefined, NOW), 60);
  assert.equal(presignTtlSec('nope', NOW), 60);
  assert.equal(presignTtlSec('garbage', NOW), 60);
  assert.equal(presignTtlSec(new Date(Infinity), NOW), 60);
  assert.equal(presignTtlSec(new Date(NaN), NOW), 60);
});
test('no deletion-countdown formatter is exported (Jon, 2026-11-30: the UI shows no "deleted in N days")', () => {
  assert.equal(retention.formatExpiresIn, undefined);
  // The retention windows themselves are unchanged: Free 24 h, paid grace 30 days.
  assert.equal(retention.RETENTION_HOURS, 24);
  assert.equal(retention.PAID_RETENTION_GRACE_DAYS, 30);
});
