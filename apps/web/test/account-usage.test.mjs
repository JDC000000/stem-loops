// Design audit #10: the /account usage line. "3 of 5 monthly songs used · resets 2026-12-01".
// It has to be TRUE: for a credit buyer (jobs_used counts only the monthly allowance since #233, so
// the wording is "monthly songs"), when the stored period has ended (the row only rolls inside the
// next job INSERT, so the page must show it as that song will find it), and in the reader's own
// time zone (the reset instant is a UTC midnight).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { usageLine, usageParts, usageHead, nextPeriodStart, localDate, resetsClause } from '../src/lib/account-usage.ts';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const strip = (f) => readFileSync(join(WEB, f), 'utf8').replace(/\{\/\*[\s\S]*?\*\/\}|\/\/[^\n]*/g, '');
const at = (iso) => Date.parse(iso);
const U = { timeZone: 'UTC' };
const VAN = { timeZone: 'America/Vancouver' };

test('a current period is shown as stored: used of quota, "monthly songs used", the reset date', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(3, 5, '2026-12-01T00:00:00Z', { now, ...U }), '3 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets 2026-12-01');
});

test('Free, period ended and no song since (the common case): 0 used, resetting at the next UTC month start', () => {
  // A Free user used 5 of 5 in November and opens /account on 3 December. The gates treat the row
  // as fresh and the next song rolls it; the line must not say "5 of 5 ... resets 2026-12-01".
  const now = at('2026-12-03T10:00:00Z');
  assert.equal(usageLine(5, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets 2027-01-01');
  assert.deepEqual(usageParts(5, 5, '2026-12-01T00:00:00Z', now), { used: 0, quota: 5, resetsAt: '2027-01-01T00:00:00.000Z' });
  // mid-year, and the year turn
  assert.equal(usageLine(2, 5, '2026-06-01T00:00:00Z', { now: at('2026-06-20T00:00:00Z'), ...U }), '0 of 5 monthly songs used · resets 2026-07-01');
  assert.equal(nextPeriodStart(at('2026-12-31T23:59:59Z')), '2027-01-01T00:00:00.000Z');
  assert.equal(nextPeriodStart(at('2027-01-01T00:00:00Z')), '2027-02-01T00:00:00.000Z');
});

test('the boundary: end === now is already a new period (the same test the gates use), end = now + 1 ms is not', () => {
  const end = '2026-12-01T00:00:00.000Z';
  const now = at(end);
  // the gates' own test, read from source (the module pulls in the database): `end <= now`
  assert.match(strip('src/lib/billing/entitlements.ts'), /export function isPeriodStale[\s\S]*?return Number\.isFinite\(end\) && end <= now;/);
  assert.equal(usageParts(4, 5, end, now).used, 0, 'at the boundary instant');
  assert.equal(usageParts(4, 5, end, now - 1).used, 4, 'one millisecond before');
  assert.equal(usageParts(4, 5, end, now - 1).resetsAt, end);
  assert.equal(usageParts(4, 5, end, now).resetsAt, '2027-01-01T00:00:00.000Z');
});

test('past_due subscriber inside grace: the row was left alone by the webhook, its period is past', () => {
  const now = at('2026-11-30T09:00:00Z');
  assert.equal(usageLine(37, 50, '2026-11-20T00:00:00Z', { now, ...U }), '0 of 50 monthly songs used · resets 2026-12-01');
});

test('trial and credit buyers: a current period reads as stored, and credits never move the count', () => {
  const now = at('2026-11-15T12:00:00Z');
  // trial song + allowance unit both counted: 2 of 5
  assert.equal(usageLine(2, 5, '2026-12-01T00:00:00Z', { now, ...U }), '2 of 5 monthly songs used · resets 2026-12-01');
  // credit buyer on Free: jobs_used stays 0 however many credit songs they add
  assert.equal(usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets 2026-12-01');
  for (const line of [usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), usageLine(4, 50, null)]) {
    assert.doesNotMatch(line, /this month|allowance|period|job/i);
    assert.match(line, /monthly songs used/);
  }
});

test('Studio mid-period: its own billing date, not the 1st', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(12, 150, '2026-12-14T09:30:00Z', { now, ...U }), '12 of 150 monthly songs used · resets 2026-12-14');
  assert.equal(usageLine(12, 150, '2026-12-14T09:30:00Z', { now, ...VAN }), '12 of 150 monthly songs used · resets 2026-12-14');
});

test('time zone: the reset instant is a UTC midnight; the date is the reader\'s own', () => {
  const now = at('2026-11-15T12:00:00Z');
  const first = '2026-12-01T00:00:00Z';
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'America/Vancouver' }), '1 of 5 monthly songs used · resets 2026-11-30');
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'UTC' }), '1 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'Pacific/Auckland' }), '1 of 5 monthly songs used · resets 2026-12-01');
  // the exact edge, in a zone with no DST (Honolulu, UTC-10): 09:59:59Z is still 30 Nov, 10:00Z is 1 Dec
  assert.equal(localDate('2026-12-01T09:59:59Z', 'Pacific/Honolulu'), '2026-11-30');
  assert.equal(localDate('2026-12-01T10:00:00Z', 'Pacific/Honolulu'), '2026-12-01');
  // and east of UTC (Kolkata, +5:30): 18:29:59Z on 30 Nov is already 1 Dec local midnight - 1 s = 30 Nov
  assert.equal(localDate('2026-11-30T18:29:59Z', 'Asia/Kolkata'), '2026-11-30');
  assert.equal(localDate('2026-11-30T18:30:00Z', 'Asia/Kolkata'), '2026-12-01');
  // a stale row's next reset follows the same rule
  assert.equal(usageLine(5, 5, '2026-12-01T00:00:00Z', { now: at('2026-12-03T10:00:00Z'), timeZone: 'America/Vancouver' }), '0 of 5 monthly songs used · resets 2026-12-31');
});

test('missing pieces: no quota drops "of N", no or bad period keeps the stored count and drops the date', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(null, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(2, null, '2026-12-01T00:00:00Z', { now, ...U }), '2 monthly songs used · resets 2026-12-01');
  assert.equal(usageLine(2, undefined, undefined, { now }), '2 monthly songs used');
  assert.equal(usageLine(1, 5, null, { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(1, 5, 'not a date', { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(1, 5, '', { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(0, 0, null, { now }), '0 of 0 monthly songs used', 'a quota of 0 is a number');
  assert.equal(usageHead({ used: 3, quota: null }), '3 monthly songs used');
  assert.equal(localDate('garbage', 'UTC'), null);
  assert.equal(resetsClause(null), '');
  assert.equal(resetsClause('garbage'), '');
  assert.equal(resetsClause('2026-12-01T00:00:00Z', 'UTC'), ' · resets 2026-12-01');
});

test('the account page builds the line from usageParts over the entitlements, and has no Recent jobs / jobs query', () => {
  const src = strip('src/app/account/page.tsx');
  assert.match(src, /import \{ usageParts, usageHead \} from '@\/lib\/account-usage';/);
  assert.match(src, /usageParts\(ent\.data\.jobs_used, ent\.data\.jobs_quota, ent\.data\.period_end\)/);
  assert.match(src, /<UsageLine style=\{muted\} head=\{usageHead\(usage\)\} resetsAt=\{usage\.resetsAt\} \/>/);
  assert.doesNotMatch(src, /Period ends|Monthly allowance used|Recent jobs|aria-label="Recent|recentJobs|db\.query|JOB_RETAINED|usageLine/);
});

test('UsageLine: the server sends the sentence only; the browser adds the date in its own zone', async () => {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'usage-line-'));
  const lib = join(dir, 'account-usage.mjs');
  writeFileSync(lib, ts.transpileModule(readFileSync(join(WEB, 'src/lib/account-usage.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const out = join(dir, 'UsageLine.mjs');
  writeFileSync(out, ts.transpileModule(readFileSync(join(WEB, 'src/components/UsageLine.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText.replace(/from ['"]@\/lib\/account-usage['"]/g, `from '${pathToFileURL(lib).href}'`));
  const UsageLine = (await import(pathToFileURL(out).href)).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const html = renderToStaticMarkup(React.createElement(UsageLine, { head: '3 of 5 monthly songs used', resetsAt: '2026-12-01T00:00:00.000Z' }));
  assert.match(html, />3 of 5 monthly songs used<\/p>/, 'the server markup must not carry a UTC date');
  await withDom(async (dom) => {
    await dom.mount(React.createElement(UsageLine, { head: '3 of 5 monthly songs used', resetsAt: '2026-12-01T00:00:00.000Z' }));
    await dom.act(async () => {});
    const want = `3 of 5 monthly songs used${resetsClause('2026-12-01T00:00:00.000Z')}`;
    assert.equal(dom.find('[data-testid="usage-line"]').textContent, want);
    assert.match(want, / · resets \d{4}-\d{2}-\d{2}$/);
  });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(UsageLine, { head: '3 monthly songs used', resetsAt: null }));
    await dom.act(async () => {});
    assert.equal(dom.find('[data-testid="usage-line"]').textContent, '3 monthly songs used');
  });
});
