// Design audit #10: the /account usage line. "3 of 5 monthly songs used · resets Dec 1, 2026".
// It has to be TRUE: for a credit buyer (jobs_used counts only the monthly allowance since #233, so
// the wording is "monthly songs"), when the stored period has ended (the row only rolls inside the
// next job INSERT, so the page must show it as that song will find it), and in the reader's own
// time zone (the reset instant is a UTC midnight).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { usageLine, usageParts, usageHead, nextPeriodStart, localDate, resetsClause } from '../src/lib/account-usage.ts';
import { withDom } from './helpers/dom.mjs';
import { withTZ } from './helpers/with-tz.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const strip = (f) => readFileSync(join(WEB, f), 'utf8').replace(/\{\/\*[\s\S]*?\*\/\}|\/\/[^\n]*/g, '');
const at = (iso) => Date.parse(iso);
const U = { timeZone: 'UTC' };
const FREE = { planCode: 'free' };
const VAN = { timeZone: 'America/Vancouver' };

test('a current period is shown as stored: used of quota, "monthly songs used", the reset date', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(3, 5, '2026-12-01T00:00:00Z', { now, ...U }), '3 of 5 monthly songs used · resets Dec 1, 2026');
  assert.equal(usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets Dec 1, 2026');
});

test('Free, period ended and no song since (the common case): 0 used, resetting at the next UTC month start', () => {
  // A Free user used 5 of 5 in November and opens /account on 3 December. The gates treat the row
  // as fresh and the next song rolls it; the line must not say "5 of 5 ... resets Dec 1, 2026".
  const now = at('2026-12-03T10:00:00Z');
  assert.equal(usageLine(5, 5, '2026-12-01T00:00:00Z', { now, ...U, ...FREE }), '0 of 5 monthly songs used · resets Jan 1, 2027');
  assert.deepEqual(usageParts(5, 5, '2026-12-01T00:00:00Z', 'free', now), { used: 0, quota: 5, resetsAt: '2027-01-01T00:00:00.000Z' });
  // mid-year, and the year turn
  assert.equal(usageLine(2, 5, '2026-06-01T00:00:00Z', { now: at('2026-06-20T00:00:00Z'), ...U, ...FREE }), '0 of 5 monthly songs used · resets Jul 1, 2026');
  assert.equal(nextPeriodStart(at('2026-12-31T23:59:59Z')), '2027-01-01T00:00:00.000Z');
  assert.equal(nextPeriodStart(at('2027-01-01T00:00:00Z')), '2027-02-01T00:00:00.000Z');
});

test('the boundary: end === now is already a new period (the same test the gates use), end = now + 1 ms is not', () => {
  const end = '2026-12-01T00:00:00.000Z';
  const now = at(end);
  // the gates' own test, read from source (the module pulls in the database): `end <= now`
  assert.match(strip('src/lib/billing/entitlements.ts'), /export function isPeriodStale[\s\S]*?return Number\.isFinite\(end\) && end <= now;/);
  assert.equal(usageParts(4, 5, end, 'free', now).used, 0, 'at the boundary instant');
  assert.equal(usageParts(4, 5, end, 'free', now - 1).used, 4, 'one millisecond before');
  assert.equal(usageParts(4, 5, end, 'free', now - 1).resetsAt, end);
  assert.equal(usageParts(4, 5, end, 'free', now).resetsAt, '2027-01-01T00:00:00.000Z');
});

test('a stale row on a PAID plan (past_due inside grace) is shown as the paid gate enforces it: stored count, no date', () => {
  // The webhook leaves the row alone while the card fails, and the paid gate tests the STORED
  // jobs_used (no isPeriodStale), so a subscriber who used the whole allowance last period is
  // REFUSED. "0 of 50 used" would be false. The stored date is in the past, so it is left off.
  const now = at('2026-11-30T09:00:00Z');
  const ended = '2026-11-27T00:00:00Z';
  for (const plan of ['pro', 'studio']) {
    assert.equal(usageLine(50, 50, ended, { now, ...U, planCode: plan }), '50 of 50 monthly songs used', plan);
    assert.equal(usageLine(37, 50, ended, { now, ...U, planCode: plan }), '37 of 50 monthly songs used', plan);
    assert.deepEqual(usageParts(50, 50, ended, plan, now), { used: 50, quota: 50, resetsAt: null }, plan);
  }
  // the boundary instant is stale for the paid plan too, and is shown the same way
  assert.deepEqual(usageParts(50, 50, ended, 'pro', at(ended)), { used: 50, quota: 50, resetsAt: null });
  // an unknown plan makes no claim of a reset either
  for (const plan of [undefined, null, '', 'enterprise', 'Free']) {
    assert.deepEqual(usageParts(5, 5, ended, plan, now), { used: 5, quota: 5, resetsAt: null }, String(plan));
  }
  // a paid row whose period has NOT ended is shown as stored, with its own date
  assert.equal(usageLine(50, 50, '2026-12-14T09:30:00Z', { now, ...U, planCode: 'pro' }), '50 of 50 monthly songs used · resets Dec 14, 2026');
});

test('the paid gate really does test the stored count with no stale escape (what the line above relies on)', () => {
  const src = strip('src/lib/billing/entitlements.ts');
  for (const action of ['start_job_upload', 'start_job_youtube']) {
    const from = src.indexOf(`case '${action}'`);
    assert.ok(from > 0, action);
    const paid = src.slice(from, src.indexOf("'quota exhausted'", from) + 20); // the pro/studio branch, up to its refusal
    assert.ok(paid.includes('quota exhausted'), action);
    assert.match(paid, /plan_code === 'pro' \|\| snap\.plan_code === 'studio'/, action);
    assert.match(paid, /snap\.jobs_used < snap\.jobs_quota/, action);
    assert.doesNotMatch(paid, /isPeriodStale/, `${action}: a stale escape for paid plans would make the line above false`);
  }
  // and the Free gate keeps its escape
  assert.match(src, /if \(isPeriodStale\(snap\.period_end\) \|\| snap\.jobs_used < snap\.jobs_quota \|\| snap\.credits_remaining > 0\) \{\s*return \{ allowed: true, snapshot: snap \};/);
});

test('a Free row stale by MORE than a month resets at the next month start after NOW, never in the past', () => {
  // Free user idle since September (period_end 2026-10-01) opens /account on 30 Nov: the next song
  // rolls to a calendar month that starts 2026-11-01 and ends 2026-12-01. "resets Nov 1, 2026"
  // (the month after the STORED end) would be a date already gone.
  const now = at('2026-11-30T10:00:00Z');
  assert.equal(usageLine(5, 5, '2026-10-01T00:00:00Z', { now, ...U, ...FREE }), '0 of 5 monthly songs used · resets Dec 1, 2026');
  assert.equal(usageParts(5, 5, '2026-01-01T00:00:00Z', 'free', now).resetsAt, '2026-12-01T00:00:00.000Z');
  assert.equal(usageParts(5, 5, '2025-12-01T00:00:00Z', 'free', at('2026-02-10T00:00:00Z')).resetsAt, '2026-03-01T00:00:00.000Z');
});

test('the default clock is the real one: usageParts called with no `now` (as the account page calls it)', () => {
  // far past: stale under the real clock; the reset is the next UTC month start AFTER today
  const stale = usageParts(5, 5, '2000-01-01T00:00:00Z', 'free');
  assert.equal(stale.used, 0);
  const r = new Date(stale.resetsAt);
  assert.ok(r.getTime() > Date.now(), 'the reset is in the future');
  assert.ok(r.getTime() - Date.now() <= 32 * 24 * 3600 * 1000, 'and no further than the next month start');
  assert.equal(stale.resetsAt, r.toISOString());
  assert.equal(r.getUTCDate(), 1);
  assert.equal(r.getUTCHours() + r.getUTCMinutes() + r.getUTCSeconds() + r.getUTCMilliseconds(), 0);
  // far future: not stale under the real clock, shown as stored with its own date
  assert.deepEqual(usageParts(3, 5, '2999-06-15T12:00:00Z', 'free'), { used: 3, quota: 5, resetsAt: '2999-06-15T12:00:00.000Z' });
  assert.deepEqual(usageParts(3, 50, '2999-06-15T12:00:00Z', 'pro'), { used: 3, quota: 50, resetsAt: '2999-06-15T12:00:00.000Z' });
  // and through usageLine
  assert.equal(usageLine(3, 5, '2999-06-15T12:00:00Z', { ...U }), '3 of 5 monthly songs used · resets Jun 15, 2999');
});

test('nextPeriodStart is the UTC month start whatever zone the machine is in (a UTC runner would hide a local-getter bug)', async () => {
  // 2026-12-01T05:00Z is still 30 Nov in Honolulu (UTC-10): a local-month reading says "December", UTC says "January".
  await withTZ('Pacific/Honolulu', () => {
    assert.equal(new Date('2026-12-01T05:00:00Z').getMonth(), 10, 'the zone really is in effect');
    assert.equal(nextPeriodStart(at('2026-12-01T05:00:00Z')), '2027-01-01T00:00:00.000Z');
    assert.equal(nextPeriodStart(at('2026-12-31T12:00:00Z')), '2027-01-01T00:00:00.000Z');
    assert.equal(usageParts(5, 5, '2026-12-01T00:00:00Z', 'free', at('2026-12-01T05:00:00Z')).resetsAt, '2027-01-01T00:00:00.000Z');
  });
  // 2026-11-30T12:00Z is already 1 Dec 01:00 in Auckland (UTC+13): local says "January", UTC says "December".
  await withTZ('Pacific/Auckland', () => {
    assert.equal(new Date('2026-11-30T12:00:00Z').getMonth(), 11, 'the zone really is in effect');
    assert.equal(nextPeriodStart(at('2026-11-30T12:00:00Z')), '2026-12-01T00:00:00.000Z');
    assert.equal(nextPeriodStart(at('2026-12-31T12:00:00Z')), '2027-01-01T00:00:00.000Z');
  });
  await withTZ('UTC', () => {
    assert.equal(nextPeriodStart(at('2026-11-30T12:00:00Z')), '2026-12-01T00:00:00.000Z');
  });
});

test('the date defaults to the machine\'s own zone (resetsClause with no zone), whatever that zone is', async () => {
  await withTZ('Pacific/Honolulu', () => assert.equal(resetsClause('2026-12-01T00:00:00.000Z'), ' · resets Nov 30, 2026'));
  await withTZ('Asia/Kolkata', () => assert.equal(resetsClause('2026-12-01T00:00:00.000Z'), ' · resets Dec 1, 2026'));
  await withTZ('Pacific/Kiritimati', () => assert.equal(resetsClause('2026-11-30T10:00:00.000Z'), ' · resets Dec 1, 2026'));
  await withTZ('UTC', () => assert.equal(resetsClause('2026-12-01T00:00:00.000Z'), ' · resets Dec 1, 2026'));
});

test('trial and credit buyers: a current period reads as stored, and credits never move the count', () => {
  const now = at('2026-11-15T12:00:00Z');
  // trial song + allowance unit both counted: 2 of 5
  assert.equal(usageLine(2, 5, '2026-12-01T00:00:00Z', { now, ...U }), '2 of 5 monthly songs used · resets Dec 1, 2026');
  // credit buyer on Free: jobs_used stays 0 however many credit songs they add
  assert.equal(usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets Dec 1, 2026');
  for (const line of [usageLine(0, 5, '2026-12-01T00:00:00Z', { now, ...U }), usageLine(4, 50, null)]) {
    assert.doesNotMatch(line, /this month|allowance|period|job/i);
    assert.match(line, /monthly songs used/);
  }
});

test('Studio mid-period: its own billing date, not the 1st', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(12, 150, '2026-12-14T09:30:00Z', { now, ...U }), '12 of 150 monthly songs used · resets Dec 14, 2026');
  assert.equal(usageLine(12, 150, '2026-12-14T09:30:00Z', { now, ...VAN }), '12 of 150 monthly songs used · resets Dec 14, 2026');
});

test('time zone: the reset instant is a UTC midnight; the date is the reader\'s own', () => {
  const now = at('2026-11-15T12:00:00Z');
  const first = '2026-12-01T00:00:00Z';
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'America/Vancouver' }), '1 of 5 monthly songs used · resets Nov 30, 2026');
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'UTC' }), '1 of 5 monthly songs used · resets Dec 1, 2026');
  assert.equal(usageLine(1, 5, first, { now, timeZone: 'Pacific/Auckland' }), '1 of 5 monthly songs used · resets Dec 1, 2026');
  // the exact edge, in a zone with no DST (Honolulu, UTC-10): 09:59:59Z is still 30 Nov, 10:00Z is 1 Dec
  assert.equal(localDate('2026-12-01T09:59:59Z', 'Pacific/Honolulu'), 'Nov 30, 2026');
  assert.equal(localDate('2026-12-01T10:00:00Z', 'Pacific/Honolulu'), 'Dec 1, 2026');
  // and east of UTC (Kolkata, +5:30): 18:29:59Z on 30 Nov is already 1 Dec local midnight - 1 s = 30 Nov
  assert.equal(localDate('2026-11-30T18:29:59Z', 'Asia/Kolkata'), 'Nov 30, 2026');
  assert.equal(localDate('2026-11-30T18:30:00Z', 'Asia/Kolkata'), 'Dec 1, 2026');
  // a stale row's next reset follows the same rule
  assert.equal(usageLine(5, 5, '2026-12-01T00:00:00Z', { now: at('2026-12-03T10:00:00Z'), timeZone: 'America/Vancouver', ...FREE }), '0 of 5 monthly songs used · resets Dec 31, 2026');
});

test('missing pieces: no quota drops "of N", no or bad period keeps the stored count and drops the date', () => {
  const now = at('2026-11-15T12:00:00Z');
  assert.equal(usageLine(null, 5, '2026-12-01T00:00:00Z', { now, ...U }), '0 of 5 monthly songs used · resets Dec 1, 2026');
  assert.equal(usageLine(2, null, '2026-12-01T00:00:00Z', { now, ...U }), '2 monthly songs used · resets Dec 1, 2026');
  assert.equal(usageLine(2, undefined, undefined, { now }), '2 monthly songs used');
  assert.equal(usageLine(1, 5, null, { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(1, 5, 'not a date', { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(1, 5, '', { now }), '1 of 5 monthly songs used');
  assert.equal(usageLine(0, 0, null, { now }), '0 of 0 monthly songs used', 'a quota of 0 is a number');
  assert.equal(usageHead({ used: 3, quota: null }), '3 monthly songs used');
  assert.equal(localDate('garbage', 'UTC'), null);
  assert.equal(resetsClause(null), '');
  assert.equal(resetsClause('garbage'), '');
  assert.equal(resetsClause('2026-12-01T00:00:00Z', 'UTC'), ' · resets Dec 1, 2026');
});

test('the account page builds the line from usageParts over the entitlements, and has no Recent jobs / jobs query', () => {
  const src = strip('src/app/account/page.tsx');
  assert.match(src, /import \{ usageParts, usageHead \} from '@\/lib\/account-usage';/);
  assert.match(src, /usageParts\(ent\.data\.jobs_used, ent\.data\.jobs_quota, ent\.data\.period_end, ent\.data\.plan_code\)/);
  assert.match(src, /<UsageLine style=\{muted\} head=\{usageHead\(usage\)\} resetsAt=\{usage\.resetsAt\} \/>/);
  assert.match(src, /credits<LocalDate at=\{p\.created_at\} \/>/, 'a credit purchase is dated in the browser, like the reset');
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
  // The visitor's zone decides the date, whatever zone this machine (or CI runner) is in.
  for (const [zone, date] of [['Pacific/Honolulu', 'Nov 30, 2026'], ['Asia/Kolkata', 'Dec 1, 2026'], ['UTC', 'Dec 1, 2026'], ['Pacific/Kiritimati', 'Dec 1, 2026']]) {
    await withTZ(zone, () =>
      withDom(async (dom) => {
        await dom.mount(React.createElement(UsageLine, { head: '3 of 5 monthly songs used', resetsAt: '2026-12-01T00:00:00.000Z' }));
        await dom.act(async () => {});
        assert.equal(dom.find('[data-testid="usage-line"]').textContent, `3 of 5 monthly songs used · resets ${date}`, zone);
      }),
    );
  }
  await withDom(async (dom) => {
    await dom.mount(React.createElement(UsageLine, { head: '3 monthly songs used', resetsAt: null }));
    await dom.act(async () => {});
    assert.equal(dom.find('[data-testid="usage-line"]').textContent, '3 monthly songs used');
  });
});

test('PlanEnds: a cancelled plan says it will not renew, and its end in the visitor\'s own zone', async () => {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'plan-ends-'));
  const lib = join(dir, 'account-usage.mjs');
  writeFileSync(lib, ts.transpileModule(readFileSync(join(WEB, 'src/lib/account-usage.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const out = join(dir, 'PlanEnds.mjs');
  writeFileSync(out, ts.transpileModule(readFileSync(join(WEB, 'src/components/PlanEnds.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText.replace(/from ['"]@\/lib\/account-usage['"]/g, `from '${pathToFileURL(lib).href}'`));
  const PlanEnds = (await import(pathToFileURL(out).href)).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const line = React.createElement(PlanEnds, { at: '2027-01-25T02:00:00Z' });
  assert.equal(renderToStaticMarkup(line), '<p data-testid="plan-ends">Your plan won’t renew.</p>');
  await withTZ('America/Vancouver', () => withDom(async (dom) => {
    await dom.mount(line);
    await dom.act(async () => {});
    assert.equal(dom.find('[data-testid="plan-ends"]').textContent, 'Your plan won’t renew. It ends on Jan 24, 2027, and you can use it until then.');
  }));
  const page = readFileSync(join(WEB, 'src/app/account/page.tsx'), 'utf8');
  assert.match(page, /const endsAt = ent\.ok && ent\.data\.plan_code !== 'free' \? storedEnd : null;\n  if \(usage && endsAt\) usage\.resetsAt = null;/);
  assert.match(page, /\{endsAt && <PlanEnds /);
});

test('LocalDate: a purchase is dated in the visitor\'s own zone, and the server sends no date', async () => {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'local-date-'));
  const lib = join(dir, 'account-usage.mjs');
  writeFileSync(lib, ts.transpileModule(readFileSync(join(WEB, 'src/lib/account-usage.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const out = join(dir, 'LocalDate.mjs');
  writeFileSync(out, ts.transpileModule(readFileSync(join(WEB, 'src/components/LocalDate.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText.replace(/from ['"]@\/lib\/account-usage['"]/g, `from '${pathToFileURL(lib).href}'`));
  const LocalDate = (await import(pathToFileURL(out).href)).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const line = (at) => React.createElement('p', { 'data-testid': 'buy' }, '10 credits', React.createElement(LocalDate, { at }));
  assert.equal(renderToStaticMarkup(line('2026-12-01T02:00:00Z')), '<p data-testid="buy">10 credits</p>');
  for (const [zone, at, want] of [
    ['America/Vancouver', '2026-12-01T02:00:00Z', '10 credits · Bought Nov 30, 2026'],
    ['UTC', '2026-12-01T02:00:00Z', '10 credits · Bought Dec 1, 2026'],
    ['UTC', null, '10 credits'],
    ['UTC', 'garbage', '10 credits'],
  ]) {
    await withTZ(zone, () =>
      withDom(async (dom) => {
        await dom.mount(line(at));
        await dom.act(async () => {});
        assert.equal(dom.find('[data-testid="buy"]').textContent, want, `${zone} ${at}`);
      }),
    );
  }
});

test('R3: a stale Free row with nothing used still rolls (the credit buyer: jobs_used stays 0)', () => {
  const now = at('2026-11-30T10:00:00Z');
  for (const used of [0, null, undefined]) {
    assert.deepEqual(usageParts(used, 5, '2026-11-01T00:00:00Z', 'free', now), { used: 0, quota: 5, resetsAt: '2026-12-01T00:00:00.000Z' }, String(used));
  }
  assert.equal(usageLine(0, 5, '2026-11-01T00:00:00Z', { now, ...U, ...FREE }), '0 of 5 monthly songs used · resets Dec 1, 2026');
});

test('R3: null / undefined used reads 0 on the undated and the stale paid / unknown paths', () => {
  const now = at('2026-11-30T10:00:00Z');
  assert.equal(usageLine(null, 5, null, { now }), '0 of 5 monthly songs used');
  assert.equal(usageLine(undefined, 5, 'garbage', { now }), '0 of 5 monthly songs used');
  assert.deepEqual(usageParts(null, 5, null, 'free', now), { used: 0, quota: 5, resetsAt: null });
  for (const plan of ['pro', 'studio', 'weird', null, undefined]) {
    assert.deepEqual(usageParts(null, 50, '2026-11-01T00:00:00Z', plan, now), { used: 0, quota: 50, resetsAt: null }, String(plan));
    assert.equal(usageLine(undefined, 50, '2026-11-01T00:00:00Z', { now, planCode: plan }), '0 of 50 monthly songs used', String(plan));
  }
});

test('R3: the default clock is Date.now() itself (stubbed, so an offset clock cannot pass)', () => {
  const real = Date.now;
  try {
    Date.now = () => at('2026-11-30T10:00:00Z');
    // ended 2 h from the stubbed now: not stale; a clock a day ahead would call it stale
    assert.deepEqual(usageParts(3, 5, '2026-11-30T12:00:00Z', 'free'), { used: 3, quota: 5, resetsAt: '2026-11-30T12:00:00.000Z' });
    // ended 2 h before the stubbed now: stale; a clock a day behind would call it fresh
    assert.deepEqual(usageParts(3, 5, '2026-11-30T08:00:00Z', 'free'), { used: 0, quota: 5, resetsAt: '2026-12-01T00:00:00.000Z' });
    // and the reset is computed from the stubbed clock, not a later one
    Date.now = () => at('2026-11-30T23:59:00Z');
    assert.equal(usageParts(3, 5, '2026-11-30T08:00:00Z', 'free').resetsAt, '2026-12-01T00:00:00.000Z');
    assert.equal(usageParts(3, 5, '2026-11-30T23:59:30Z', 'free').resetsAt, '2026-11-30T23:59:30.000Z');
  } finally {
    Date.now = real;
  }
});
