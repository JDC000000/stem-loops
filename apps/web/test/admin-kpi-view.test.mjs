// /admin/kpi rendering: KpiView maps every figure of a Kpis object to its own labelled cell.
// Renders the real KpiView (Server Component, no data access) from hand-built Kpis whose values
// are all DIFFERENT, so a row showing the wrong field, a swapped 24 h / 7 d column, a wrong
// percentage or duration format, or a hidden figure fails. Also pins the two notes the page must
// show: the "(UTC)" stamp and "7 d is a lower bound". No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(WEB, 'package.json'));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const graph = buildModuleGraph({ name: 'admin-kpi-view', entries: ['app/admin/kpi/KpiView.tsx'] });
const { KpiView, KpiTimedOut } = await import(graph.url('app/admin/kpi/KpiView.tsx'));

const win = (o) => ({
  created: o[0], bySource: { link: o[1], file: o[2] },
  byFinal: { done: o[3], failed: o[4], expired: o[5], in_flight: o[6] },
  failureRate: o[7], medianSecondsToDone: o[8],
});
const K = {
  now: '2026-11-30T12:34:56.000Z',
  users: { total: 101, new24h: 3, new7d: 17 },
  songs: {
    '24h': win([11, 7, 4, 5, 2, 3, 1, 0.2, 42.4]),
    '7d': win([61, 37, 24, 31, 9, 13, 8, 9 / 53, 754.6]),
  },
  activation: { users: 40, activated: 15, share: 0.375, inFirstWeek: 6 },
  practice: { weeklyPractisingUsers: 23 },
  usage: { setListsTotal: 19, setLists7d: 4, setListSongsTotal: 88, loopRequests7d: 12, loopsCut7d: 96, chordEditsTotal: 230, chordEdits7d: 27 },
  cost: {
    debits24h: 8, debits7d: 52, trialDebits7d: 14, restored7d: 5,
    debitsBySource: {
      link: { debits24h: 7, debits7d: 40, restored7d: 3 },
      file: { debits24h: 1, debits7d: 12, restored7d: 2 },
    },
    // #915: by plan recorded at debit time; every figure differs from every other one.
    debitsByPlan: [
      { plan: 'free', debits24h: 4, debits7d: 30, restored7d: 1 },
      { plan: 'pro', debits24h: 2, debits7d: 13, restored7d: 4 },
      { plan: 'unknown', debits24h: 1, debits7d: 9, restored7d: 0 },
    ],
    klangio: [{ cycleStart: '2026-11-01', count: 333 }, { cycleStart: '2026-10-01', count: 222 }],
    plans: [{ code: 'free', liveSubscriptions: 0 }, { code: 'pro', liveSubscriptions: 9 }, { code: 'studio', liveSubscriptions: 2 }],
  },
  errors: { failed7dByCode: [{ code: 'DOWNLOAD_BLOCKED', count: 6 }, { code: 'SEPARATION_FAILED', count: 1 }] },
};

const render = (k, url = null) => renderToStaticMarkup(React.createElement(KpiView, { k, sentryUrl: url }));

/** [label, ...cells] of every row of the table marked data-kpi=<name>, in order. */
function rows(html, name) {
  const t = html.match(new RegExp(`<table[^>]*data-kpi="${name}"[^>]*>([\\s\\S]*?)</table>`));
  assert.ok(t, `no table ${name}`);
  return [...t[1].matchAll(/<tr><th scope="row">([^<]*)<\/th>((?:<td>[^<]*<\/td>)+)<\/tr>/g)].map((m) => [
    m[1].replace(/&amp;/g, '&'),
    ...[...m[2].matchAll(/<td>([^<]*)<\/td>/g)].map((c) => c[1]),
  ]);
}

test('users: each figure in its own row', () => {
  assert.deepEqual(rows(render(K), 'users'), [['Total', '101'], ['New, 24 h', '3'], ['New, 7 d', '17']]);
});

test('songs: 24 h column then 7 d column, every row; percentage and duration formats', () => {
  const html = render(K);
  assert.match(html, /<th scope="col">24 h<\/th><th scope="col">7 d<\/th>/);
  assert.deepEqual(rows(html, 'songs'), [
    ['Created', '11', '61'],
    ['From a link', '7', '37'],
    ['From a file', '4', '24'],
    ['Done', '5', '31'],
    ['Failed', '2', '9'],
    ['Expired', '3', '13'],
    ['In flight', '1', '8'],
    ['Failure rate', '20.0%', '17.0%'],
    ['Median time to done', '42 s', '12 min 35 s'],
  ]);
});

test('songs: no rate / no median shows a dash; duration rounding at the minute', () => {
  const k = structuredClone(K);
  k.songs['24h'].failureRate = null;
  k.songs['24h'].medianSecondsToDone = null;
  k.songs['7d'].medianSecondsToDone = 59.6; // rounds to 60 s -> 1 min 0 s
  let r = rows(render(k), 'songs');
  assert.deepEqual(r[7], ['Failure rate', '–', '17.0%']);
  assert.deepEqual(r[8], ['Median time to done', '–', '1 min 0 s']);
  k.songs['7d'].medianSecondsToDone = 59.4;
  k.songs['24h'].medianSecondsToDone = 0;
  r = rows(render(k), 'songs');
  assert.deepEqual(r[8], ['Median time to done', '0 s', '59 s']);
  k.songs['7d'].medianSecondsToDone = 3725;
  assert.deepEqual(rows(render(k), 'songs')[8][2], '62 min 5 s');
});

test('activation: "activated of users", share, still in first week', () => {
  assert.deepEqual(rows(render(K), 'activation'), [
    ['Users with a completed song in their first 7 days', '15 of 40'],
    ['Share', '37.5%'],
    ['Still inside their first 7 days', '6'],
  ]);
  const k = structuredClone(K);
  k.activation = { users: 0, activated: 0, share: null, inFirstWeek: 0 };
  assert.deepEqual(rows(render(k), 'activation')[1], ['Share', '–']);
});

test('practice: an injected number is shown (no pending note); null shows "Pending events" and the note', () => {
  let html = render(K);
  assert.match(html, /<p data-kpi="practice">23<\/p>/);
  assert.doesNotMatch(html, /Pending events|cannot query/);
  const k = structuredClone(K);
  k.practice.weeklyPractisingUsers = null;
  html = render(k);
  assert.match(html, /<p data-kpi="practice">Pending events<\/p>/);
  assert.match(html, /Practice events are stored \(practice_events\) but this page does not read them yet\./);
  k.practice.weeklyPractisingUsers = 0;
  assert.match(render(k), /<p data-kpi="practice">0<\/p>/);
});

test('usage: each figure in its own row', () => {
  assert.deepEqual(rows(render(K), 'usage'), [
    ['Set lists (all time)', '19'],
    ['Set lists, new in 7 d', '4'],
    ['Songs in set lists', '88'],
    ['Loop requests, 7 d', '12'],
    ['Loops cut, 7 d', '96'],
    ['Chord edits (all time)', '230'],
    ['Chord edits, 7 d', '27'],
  ]);
});

test('cost: debits, trial, restored, Klangio cycles in the order given, plans in the order given', () => {
  assert.deepEqual(rows(render(K), 'cost'), [
    ['Allowance debits, 24 h', '8'],
    ['Allowance debits, 7 d', '52'],
    ['of which trial songs', '14'],
    ['of which restored', '5'],
    ['Allowance debits from a link, 24 h', '7'],
    ['Allowance debits from a link, 7 d', '40'],
    ['Allowance debits from a file, 24 h', '1'],
    ['Allowance debits from a file, 7 d', '12'],
    ['Restored from a link, 7 d', '3'],
    ['Restored from a file, 7 d', '2'],
    ['Allowance debits, free, 24 h', '4'],
    ['Allowance debits, free, 7 d', '30'],
    ['Restored, free, 7 d', '1'],
    ['Allowance debits, pro, 24 h', '2'],
    ['Allowance debits, pro, 7 d', '13'],
    ['Restored, pro, 7 d', '4'],
    ['Allowance debits, unknown, 24 h', '1'],
    ['Allowance debits, unknown, 7 d', '9'],
    ['Restored, unknown, 7 d', '0'],
    ['Klangio calls, cycle from 2026-11-01', '333'],
    ['Klangio calls, cycle from 2026-10-01', '222'],
    ['Live subscriptions, free', '0'],
    ['Live subscriptions, pro', '9'],
    ['Live subscriptions, studio', '2'],
  ]);
});

const UNKNOWN_NOTE = '&quot;unknown&quot;: the plan was not recorded (debits written before migration 048).';

test('cost by plan (#915): one row per figure per plan, in the order given; the "unknown" note only when listed', () => {
  assert.ok(render(K).includes(UNKNOWN_NOTE), 'an unknown plan is listed: the note explains it');
  const k = structuredClone(K);
  k.cost.debitsByPlan = [{ plan: 'studio', debits24h: 6, debits7d: 7, restored7d: 3 }];
  const html = render(k);
  assert.deepEqual(rows(html, 'cost').filter((r) => / studio, /.test(r[0])), [
    ['Allowance debits, studio, 24 h', '6'],
    ['Allowance debits, studio, 7 d', '7'],
    ['Restored, studio, 7 d', '3'],
  ]);
  assert.ok(!html.includes('unknown'), 'no unknown plan: no note, no unknown row');
  assert.ok(!html.includes('After migration 048'));
  k.cost.debitsByPlan = [];
  assert.equal(rows(render(k), 'cost').length, 10 + 2 + 3, 'no debit in 7 d: no plan row (10 debit rows, 2 Klangio, 3 plans)');
});

test('cost by plan (#915): migration 048 not applied (null) -> one "After migration 048" row, the unsplit rows unchanged', () => {
  const k = structuredClone(K);
  k.cost.debitsByPlan = null;
  const r = rows(render(k), 'cost');
  assert.deepEqual(r.slice(0, 11), [...rows(render(K), 'cost').slice(0, 10), ['Allowance debits by plan', 'After migration 048']]);
  assert.equal(r.filter((x) => /^(Allowance debits|Restored), [a-z]+, /.test(x[0])).length, 0);
  assert.ok(!render(k).includes(UNKNOWN_NOTE));
});

test('errors: one row per code with its count; none -> "Failed songs, 7 d" 0', () => {
  assert.deepEqual(rows(render(K), 'errors'), [['DOWNLOAD_BLOCKED', '6'], ['SEPARATION_FAILED', '1']]);
  const k = structuredClone(K);
  k.errors.failed7dByCode = [];
  assert.deepEqual(rows(render(k), 'errors'), [['Failed songs, 7 d', '0']]);
});

test('Sentry: a link only when a URL is given; otherwise the plain note', () => {
  const url = 'https://stem-loops.sentry.io/issues/?query=is%3Aunresolved&amp;statsPeriod=7d';
  let html = render(K, 'https://stem-loops.sentry.io/issues/?query=is%3Aunresolved&statsPeriod=7d');
  assert.ok(html.includes(`<a href="${url}" rel="noreferrer noopener" target="_blank">Open Sentry issues</a>`));
  assert.doesNotMatch(html, /SENTRY_ORG is not set/);
  html = render(K, null);
  assert.match(html, /Sentry: SENTRY_ORG is not set\./);
  assert.doesNotMatch(html, /<a /);
});

test('the "(UTC)" stamp and the 7 d lower-bound note are shown', () => {
  const html = render(K);
  assert.ok(html.includes('As of 2026-11-30T12:34:56.000Z (UTC). Counts only.'), 'the UTC stamp');
  assert.match(
    html,
    /24 h is complete\. 7 d is a lower bound: the retention sweep deletes a song started without an account\s+after 24 h, and a swept failed song leaves no trace\. Swept done songs of signed-in users count as expired\./,
    'the lower-bound note',
  );
  for (const h of ['Users', 'Songs', 'Activation', 'Weekly practising users', 'Usage', 'Cost and quota', 'Errors']) {
    assert.match(html, new RegExp(`<h2>${h}</h2>`));
  }
});

test('KpiTimedOut: says "Timed out" with the limit, and shows no figure', () => {
  const html = renderToStaticMarkup(React.createElement(KpiTimedOut, { seconds: 5, totalSeconds: 10 }));
  assert.match(html, /<h1>Beta KPIs<\/h1>/);
  assert.match(html, /<p data-kpi="timeout">Timed out: one figure took longer than 5 s, or all of them longer than 10 s\. Reload to try again\.<\/p>/);
  assert.doesNotMatch(html, /<table/);
});
