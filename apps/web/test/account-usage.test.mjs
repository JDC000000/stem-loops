// Design audit #10: the /account usage line. "3 of 5 monthly songs used · resets 2026-12-01"
// replaced "Period ends: … · Monthly allowance used: 3 of 5". It has to stay TRUE for a credit
// buyer (jobs_used counts only the monthly allowance since #233), so the wording is "monthly
// songs", never "songs this month".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageLine, usageDate } from '../src/lib/account-usage.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = () => readFileSync(join(WEB, 'src/app/account/page.tsx'), 'utf8').replace(/\{\/\*[\s\S]*?\*\/\}|\/\/[^\n]*/g, '');

test('the usage line: used of quota, "monthly songs used", then the reset date', () => {
  assert.equal(usageLine(3, 5, '2026-12-01T00:00:00Z'), '3 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(0, 5, '2026-12-01T00:00:00Z'), '0 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(50, 50, '2027-01-15T08:30:00Z'), '50 of 50 monthly songs used · resets 2027-01-15');
});

test('a missing count is 0, a missing quota drops the "of N", a missing or bad date drops the reset clause', () => {
  assert.equal(usageLine(null, 5, '2026-12-01T00:00:00Z'), '0 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(undefined, 5, null), '0 of 5 monthly songs used');
  assert.equal(usageLine(2, null, '2026-12-01T00:00:00Z'), '2 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(2, undefined, undefined), '2 monthly songs used');
  assert.equal(usageLine(1, 5, 'not a date'), '1 of 5 monthly songs used');
  assert.equal(usageLine(1, 5, ''), '1 of 5 monthly songs used');
  assert.equal(usageDate('garbage'), null);
  assert.equal(usageDate(null), null);
});

test('a quota of 0 is a number, not "missing": it still reads "0 of 0"', () => {
  assert.equal(usageLine(0, 0, null), '0 of 0 monthly songs used');
});

test('the line stays true for a credit buyer: "monthly songs", never "songs this month", and no billing words', () => {
  for (const line of [usageLine(0, 5, '2026-12-01T00:00:00Z'), usageLine(4, 50, null)]) {
    assert.doesNotMatch(line, /this month|allowance|period|job/i);
    assert.match(line, /monthly songs used/);
  }
});

test('the account page renders the line from usageLine over the entitlements, and no "Recent jobs" section', () => {
  const src = page();
  assert.match(src, /import \{ usageLine \} from '@\/lib\/account-usage';/);
  assert.match(src, /\{usageLine\(ent\.data\.jobs_used, ent\.data\.jobs_quota, ent\.data\.period_end\)\}/);
  assert.doesNotMatch(src, /Period ends|Monthly allowance used|Recent jobs|aria-label="Recent|recentJobs|db\.query|JOB_RETAINED/);
});
