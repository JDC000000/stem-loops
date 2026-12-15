// /admin/kpi — the Jon-only gate in the page (defence in depth behind src/middleware.ts, see
// admin-kpi-middleware.test.mjs). EXECUTES the real page module (real lib/admin/gate.ts and
// lib/admin/allowlist.ts, reading the live ADMIN_EMAILS env; nothing injected) with only the
// Supabase server client (its auth.getUser()), the database and next/navigation stubbed. No DB,
// no network.
//
// Contract: signed out, signed in but not on the allowlist, an UNCONFIRMED email, a user whose
// user_metadata / display name claims the admin address, and ANYONE while ADMIN_EMAILS is missing
// or blank get notFound() (Next's 404), and the database is never touched. The admin (verified,
// confirmed, listed) gets the page built from the aggregates; a statement timeout renders
// "Timed out". Never 403, never a /login redirect.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(WEB, 'package.json'));
const { renderToStaticMarkup } = require('react-dom/server');

const ADMIN = 'jon.admin@example.test';

const graph = buildModuleGraph({
  name: 'admin-kpi-gate',
  entries: ['app/admin/kpi/page.tsx', 'lib/admin/allowlist.ts', 'lib/admin/kpi.ts'],
  overrides: {
    // The VERIFIED user, as supabase-js auth.getUser() returns it (raw User: email,
    // email_confirmed_at, user_metadata). Nothing else of lib/auth/supabase is used by the gate.
    'lib/auth/supabase.ts': `export const createServerClient = async () => {
        if (globalThis.__clientThrows) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set');
        return { auth: { getUser: async () => {
          globalThis.__getUserCalls++;
          if (globalThis.__userThrows) throw new Error('supabase down');
          return globalThis.__authResult ?? { data: { user: globalThis.__user }, error: null };
        } } };
      };`,
    // Any query: zero rows / a row whose every column is 0. Records that the DB was reached.
    'lib/db.ts': `const ZERO = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : 0) });
      export const db = { tx: async (fn) => {
        globalThis.__txCalls++;
        return fn({ query: async (t) => {
          globalThis.__queries.push(t);
          if (globalThis.__queryError && globalThis.__queries.length === (globalThis.__failAt ?? 3)) throw globalThis.__queryError;
          if (globalThis.__onQuery) globalThis.__onQuery(globalThis.__queries.length);
          return { rows: [ZERO] };
        } });
      } };`,
  },
  packages: {
    'next/navigation': `export function notFound() {
        globalThis.__notFound++;
        const e = new Error('NEXT_NOT_FOUND'); e.digest = 'NEXT_NOT_FOUND'; throw e;
      }
      export function redirect(u) { globalThis.__redirects.push(u); const e = new Error('NEXT_REDIRECT'); e.digest = 'NEXT_REDIRECT'; throw e; }`,
  },
});
const page = await import(graph.url('app/admin/kpi/page.tsx'));
const gate = await import(graph.url('lib/admin/gate.ts'));
const allow = await import(graph.url('lib/admin/allowlist.ts'));
const kpi = await import(graph.url('lib/admin/kpi.ts'));

let savedEnv;
beforeEach(() => {
  savedEnv = process.env.ADMIN_EMAILS;
  globalThis.__getUserCalls = 0;
  globalThis.__userThrows = false;
  globalThis.__clientThrows = false;
  globalThis.__authResult = null;
  globalThis.__user = null;
  globalThis.__queryError = null;
  globalThis.__failAt = null;
  globalThis.__onQuery = null;
  globalThis.__txCalls = 0;
  globalThis.__queries = [];
  globalThis.__notFound = 0;
  globalThis.__redirects = [];
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = savedEnv;
});

const CONFIRMED = '2026-01-01T00:00:00Z';
const signedIn = (email, extra = {}) => ({ id: 'u-1', email, email_confirmed_at: CONFIRMED, user_metadata: {}, ...extra });

async function expect404() {
  await assert.rejects(() => page.default(), (e) => e.digest === 'NEXT_NOT_FOUND', 'expected notFound() (404)');
  assert.equal(globalThis.__notFound, 1);
  assert.equal(globalThis.__redirects.length, 0, 'a redirect discloses the route; 404 only');
  assert.equal(globalThis.__txCalls, 0, 'the database was queried for a non-admin');
}

// ═══ 404 for everyone but the admin ══════════════════════════════════════════

test('signed out: 404, session checked once, no query', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = null;
  await expect404();
  assert.equal(globalThis.__getUserCalls, 1);
});

test('signed in, NOT on the allowlist: 404', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn('tester@example.test');
  await expect404();
});

test('the admin email with ADMIN_EMAILS missing: 404 (fail closed)', async () => {
  delete process.env.ADMIN_EMAILS;
  globalThis.__user = signedIn(ADMIN);
  await expect404();
});

test('the admin email with ADMIN_EMAILS blank or without any address: 404', async () => {
  for (const v of ['', '   ', ',', 'jon', '*']) {
    process.env.ADMIN_EMAILS = v;
    globalThis.__user = signedIn(ADMIN);
    globalThis.__notFound = 0;
    await expect404();
  }
});

test('near-miss emails are not admins (no prefix, suffix or domain match)', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  for (const e of ['jon.admin@example.test.evil', 'xjon.admin@example.test', 'jon.admin@example', 'admin@example.test', '']) {
    globalThis.__user = signedIn(e);
    globalThis.__notFound = 0;
    await expect404();
  }
});

test('Supabase failing (getUser throws, the client cannot be built, or it answers an error): 404, not a 500', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__userThrows = true;
  await expect404();
  globalThis.__userThrows = false;
  globalThis.__clientThrows = true;
  globalThis.__notFound = 0;
  await expect404();
  globalThis.__clientThrows = false;
  globalThis.__authResult = { data: { user: signedIn(ADMIN) }, error: { message: 'bad_jwt' } };
  globalThis.__notFound = 0;
  await expect404();
});

test('SPOOF: a non-admin whose user_metadata name / full_name / email and display_name are the admin address: 404', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn('tester@example.test', {
    display_name: ADMIN,
    user_metadata: { name: ADMIN, full_name: ADMIN, email: ADMIN, display_name: ADMIN },
  });
  await expect404();
});

test('UNCONFIRMED: the allowlisted email with no email_confirmed_at (null, missing, blank, not a string): 404', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  for (const c of [null, undefined, '', '  ', 0, true]) {
    globalThis.__user = signedIn(ADMIN, { email_confirmed_at: c, confirmed_at: CONFIRMED });
    globalThis.__notFound = 0;
    await expect404();
  }
});

test('getAdminUser hands the page the user id only: no email, no name', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN, { user_metadata: { name: 'Jon' } });
  assert.deepEqual(await gate.getAdminUser(), { user_id: 'u-1' });
});

// ═══ the admin ═══════════════════════════════════════════════════════════════

test('the admin gets the page (200): one read-only transaction, the KPI sections rendered', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  const el = await page.default();
  assert.equal(globalThis.__notFound, 0);
  assert.equal(globalThis.__txCalls, 1);
  assert.equal(globalThis.__queries[0], kpi.READ_ONLY_TX);
  assert.equal(globalThis.__queries[1], kpi.STATEMENT_TIMEOUT_SQL, 'the statement timeout is the second statement');
  const html = renderToStaticMarkup(el);
  for (const h of ['Users', 'Songs', 'Activation', 'Weekly practising users', 'Usage', 'Cost and quota', 'Errors']) {
    assert.match(html, new RegExp(`<h2>${h}</h2>`), `missing section ${h}`);
  }
  assert.match(html, /Pending events/, 'the practice seam is not shown as pending');
  assert.doesNotMatch(html, new RegExp(ADMIN.replace('.', '\\.')), "the admin's email reached the page");
});

test('the page hands sentryIssuesUrl() to the view: the Errors section links to Sentry when SENTRY_ORG is set (fable R8 B2)', async () => {
  const saved = process.env.SENTRY_ORG;
  try {
    process.env.ADMIN_EMAILS = ADMIN;
    globalThis.__user = signedIn(ADMIN);
    process.env.SENTRY_ORG = 'Stem-Loops';
    const html = renderToStaticMarkup(await page.default());
    assert.equal(globalThis.__notFound, 0);
    assert.ok(html.includes(`href="${kpi.sentryIssuesUrl('Stem-Loops').replace(/&/g, '&amp;')}"`), 'no Sentry link on the page');
    assert.match(html, /href="https:\/\/stem-loops\.sentry\.io\/issues\/\?query=is%3Aunresolved&amp;statsPeriod=7d"/);
    assert.match(html, />Open Sentry issues</);
    delete process.env.SENTRY_ORG;
    const unset = renderToStaticMarkup(await page.default());
    assert.doesNotMatch(unset, /sentry\.io/);
    assert.match(unset, /SENTRY_ORG is not set/);
  } finally {
    if (saved === undefined) delete process.env.SENTRY_ORG;
    else process.env.SENTRY_ORG = saved;
  }
});

test('the allowlist is trimmed, case-insensitive and takes several addresses', async () => {
  process.env.ADMIN_EMAILS = ` other@example.test,\n JON.Admin@Example.TEST  third@example.test`;
  globalThis.__user = signedIn('jon.admin@example.test');
  await page.default();
  assert.equal(globalThis.__notFound, 0);
  globalThis.__user = signedIn('  Jon.Admin@example.test ');
  await page.default();
  assert.equal(globalThis.__notFound, 0);
});

// ═══ configuration that would defeat the gate ════════════════════════════════

test('force-dynamic, never cached, and noindex/nofollow', () => {
  assert.equal(page.dynamic, 'force-dynamic');
  assert.equal(page.revalidate, 0);
  assert.equal(page.metadata?.robots?.index, false);
  assert.equal(page.metadata?.robots?.follow, false);
  assert.equal(page.metadata?.robots?.nocache, true);
});

// ═══ statement timeout ═══════════════════════════════════════════════════════

test('a statement cancelled by statement_timeout (57014) renders "Timed out", not a hang or a 500', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  globalThis.__queryError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
  const html = renderToStaticMarkup(await page.default());
  assert.match(html, /<p data-kpi="timeout">Timed out: one figure took longer than 5 s, or all of them longer than 10 s\. Reload to try again\.<\/p>/);
  assert.match(html, /<h1>Beta KPIs<\/h1>/);
  assert.doesNotMatch(html, /<h2>/, 'no figures with a timed-out load');
});

/** The nine aggregates and the #915 plan-column check, in the order loadKpis runs them (statements
 *  3 to 12 of the transaction). This fake DB answers 0 for every column, so the check says
 *  "column absent" and DEBITS_BY_PLAN_SQL does not run here (see the #915 tests below). */
const AGGREGATES = ['USERS_SQL', 'SONGS_SQL', 'MEDIAN_SQL', 'ACTIVATION_SQL', 'USAGE_SQL', 'DEBITS_SQL', 'KLANGIO_SQL', 'PLANS_SQL', 'ERRORS_SQL', 'PLAN_CODE_COLUMN_SQL'];
const TIMED_OUT = /<p data-kpi="timeout">Timed out: one figure took longer than 5 s, or all of them longer than 10 s\. Reload to try again\.<\/p>/;

test('a 57014 on EACH of the ten aggregates renders "Timed out": none is swallowed or retried', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  for (const [i, name] of AGGREGATES.entries()) {
    globalThis.__queries = [];
    globalThis.__failAt = i + 3;
    globalThis.__queryError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const html = renderToStaticMarkup(await page.default());
    assert.match(html, TIMED_OUT, `${name}: a timeout there did not reach the page`);
    assert.doesNotMatch(html, /<h2>/, `${name}: figures rendered after a timeout`);
    assert.equal(globalThis.__queries.length, i + 3, `${name}: statements ran after the timed-out one (or it was retried)`);
    assert.equal(globalThis.__queries.at(-1), kpi[name], `statement ${i + 3} is not ${name}`);
  }
});

test('any other database error on EACH aggregate propagates (no per-statement catch)', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  for (const [i, name] of AGGREGATES.entries()) {
    globalThis.__queries = [];
    globalThis.__failAt = i + 3;
    globalThis.__queryError = Object.assign(new Error(`boom at ${name}`), { code: '42P01' });
    await assert.rejects(() => page.default(), new RegExp(`boom at ${name}`));
    assert.equal(globalThis.__queries.length, i + 3, `${name}: statements ran after the failing one`);
  }
});

// ═══ total deadline ══════════════════════════════════════════════════════════

/** A clock that answers the given readings in turn (the first sets the deadline). */
const scripted = (readings) => {
  const r = [...readings];
  return () => {
    assert.ok(r.length > 0, 'the clock was read more often than expected');
    return r.shift();
  };
};

test('total deadline: 10 s for the ten aggregates; a fast load issues no extra SET (exactly 12 statements)', async () => {
  assert.equal(kpi.TOTAL_DEADLINE_MS, 10000);
  const { db } = await import(graph.url('lib/db.ts'));
  await kpi.loadKpis(db, new Date(0), undefined, () => 1000);
  assert.deepEqual(globalThis.__queries, [kpi.READ_ONLY_TX, kpi.STATEMENT_TIMEOUT_SQL, ...AGGREGATES.map((n) => kpi[n])]);
});

test('total deadline: a statement gets only what is left of the budget, and none at all once it is spent', async () => {
  const { db } = await import(graph.url('lib/db.ts'));
  // deadline = 0 + 10000. Before each aggregate: left 10000, 5000 (not lowered: equal to the
  // statement timeout), ceil(4999.5) = 5000 (not lowered), 4000, ceil(0.5) = 1, then 0 = spent.
  const clock = scripted([0, 0, 5000, 5000.5, 6000, 9999.5, 10000]);
  const err = await kpi.loadKpis(db, new Date(0), undefined, clock).then(() => null, (e) => e);
  assert.ok(err, 'the load finished past its total deadline');
  assert.equal(err.code, kpi.QUERY_CANCELED);
  assert.equal(kpi.isStatementTimeout(err), true, 'the page would not render "Timed out" for a spent budget');
  assert.match(err.message, /10000 ms total deadline/);
  assert.deepEqual(globalThis.__queries, [
    kpi.READ_ONLY_TX, kpi.STATEMENT_TIMEOUT_SQL,
    kpi.USERS_SQL, kpi.SONGS_SQL, kpi.MEDIAN_SQL,
    'SET LOCAL statement_timeout = 4000', kpi.ACTIVATION_SQL,
    'SET LOCAL statement_timeout = 1', kpi.USAGE_SQL,
  ], 'DEBITS_SQL (and everything after it) must not run once the budget is spent');
});

test('total deadline boundaries: exactly 4999 left is lowered, 5000 is not; fractions round UP (0.4 runs with 1 ms, 4999.4 is not lowered)', async () => {
  const { db } = await import(graph.url('lib/db.ts'));
  // deadline = 0 + 10000. Before each aggregate: left 5000 (not lowered), exactly 4999 (lowered to
  // 4999), 4999.4 (ceil 5000: not lowered; round would give 4999), 0.4 (ceil 1: SET 1 and it runs;
  // round would give 0 = spent), then 0 = spent.
  const clock = scripted([0, 5000, 5001, 5000.6, 9999.6, 10000]);
  const err = await kpi.loadKpis(db, new Date(0), undefined, clock).then(() => null, (e) => e);
  assert.equal(err?.code, kpi.QUERY_CANCELED, 'the load finished past its total deadline');
  assert.deepEqual(globalThis.__queries, [
    kpi.READ_ONLY_TX, kpi.STATEMENT_TIMEOUT_SQL,
    kpi.USERS_SQL,
    'SET LOCAL statement_timeout = 4999', kpi.SONGS_SQL,
    kpi.MEDIAN_SQL,
    'SET LOCAL statement_timeout = 1', kpi.ACTIVATION_SQL,
  ], 'left 4999 must be lowered to 4999; 4999.4 must not be lowered; 0.4 must run with 1 ms');
});

test('total deadline: EACH of the ten aggregates is behind the budget (spent just before it: it never runs)', async () => {
  const { db } = await import(graph.url('lib/db.ts'));
  for (const [i, name] of AGGREGATES.entries()) {
    globalThis.__queries = [];
    let reads = 0;
    // Read 1 sets the deadline; reads 2..i+1 are the aggregates before `name`; then the budget is spent.
    const clock = () => (++reads <= i + 1 ? 0 : kpi.TOTAL_DEADLINE_MS);
    const err = await kpi.loadKpis(db, new Date(0), undefined, clock).then(() => null, (e) => e);
    assert.equal(err?.code, kpi.QUERY_CANCELED, `${name}: ran past a spent budget`);
    assert.deepEqual(globalThis.__queries.slice(2), AGGREGATES.slice(0, i).map((n) => kpi[n]), `${name} ran after the budget was spent`);
  }
});

test('total deadline with the production clock (nothing injected): Date.now drives the budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  try {
    const { db } = await import(graph.url('lib/db.ts'));
    // 6 s pass during MEDIAN_SQL (statement 5): ACTIVATION gets 4000 ms; 4 s more during it: spent.
    globalThis.__onQuery = (n) => { if (n === 5) t.mock.timers.tick(6000); if (n === 7) t.mock.timers.tick(4000); };
    const err = await kpi.loadKpis(db).then(() => null, (e) => e);
    assert.equal(err?.code, kpi.QUERY_CANCELED, 'the default clock is not Date.now: no deadline');
    assert.deepEqual(globalThis.__queries.slice(2), [
      kpi.USERS_SQL, kpi.SONGS_SQL, kpi.MEDIAN_SQL, 'SET LOCAL statement_timeout = 4000', kpi.ACTIVATION_SQL,
    ]);
  } finally {
    t.mock.timers.reset();
  }
});

test('a spent total budget renders "Timed out" on the page', async (t) => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  try {
    globalThis.__onQuery = (n) => { if (n === 3) t.mock.timers.tick(kpi.TOTAL_DEADLINE_MS); };
    const html = renderToStaticMarkup(await page.default());
    assert.match(html, TIMED_OUT);
    assert.equal(globalThis.__queries.length, 3, 'aggregates ran after the budget was spent');
  } finally {
    t.mock.timers.reset();
  }
});

test('any other database error is NOT swallowed as a timeout', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  globalThis.__queryError = Object.assign(new Error('relation does not exist'), { code: '42P01' });
  await assert.rejects(() => page.default(), /relation does not exist/);
});

test('statement timeout constants: SET LOCAL, 5000 ms; isStatementTimeout matches 57014 only', () => {
  assert.equal(kpi.STATEMENT_TIMEOUT_MS, 5000);
  assert.equal(kpi.STATEMENT_TIMEOUT_SQL, 'SET LOCAL statement_timeout = 5000');
  assert.equal(kpi.isStatementTimeout({ code: '57014' }), true);
  for (const e of [{ code: '57P01' }, { code: 57014 }, new Error('57014'), null, undefined, '57014']) {
    assert.equal(kpi.isStatementTimeout(e), false, String(e?.code ?? e));
  }
});

// ═══ the pure helpers ════════════════════════════════════════════════════════

test('parseAdminEmails: splits on commas and whitespace, lower-cases, drops tokens without @, de-dupes', () => {
  assert.deepEqual(allow.parseAdminEmails(' A@x.test, b@y.test\tA@X.test\nnope ,, '), ['a@x.test', 'b@y.test']);
  assert.deepEqual(allow.parseAdminEmails(undefined), []);
  assert.deepEqual(allow.parseAdminEmails(null), []);
  assert.deepEqual(allow.parseAdminEmails(''), []);
  assert.deepEqual(allow.parseAdminEmails(42), [], 'a non-string value is "no list", never a throw');
});

test('isAdminAuthUser: confirmed + listed only; user_metadata never read', () => {
  assert.equal(allow.isAdminAuthUser({ email: 'a@x.test', email_confirmed_at: CONFIRMED }, 'a@x.test'), true);
  assert.equal(allow.isAdminAuthUser({ email: 'a@x.test', email_confirmed_at: null }, 'a@x.test'), false);
  assert.equal(allow.isAdminAuthUser({ email: 'a@x.test', email_confirmed_at: ' ' }, 'a@x.test'), false);
  assert.equal(allow.isAdminAuthUser({ email: 'b@x.test', email_confirmed_at: CONFIRMED, user_metadata: { email: 'a@x.test' } }, 'a@x.test'), false);
  assert.equal(allow.isAdminAuthUser({ email: 42, email_confirmed_at: CONFIRMED }, '42@x'), false);
  // A non-string email is never stringified into a match (Af3, fable R8).
  assert.equal(allow.isAdminAuthUser({ email: ['a@x.test'], email_confirmed_at: CONFIRMED }, 'a@x.test'), false);
  assert.equal(allow.isAdminEmail(['a@x.test'], 'a@x.test'), false);
  assert.equal(allow.isAdminAuthUser(null, 'a@x.test'), false);
  assert.equal(allow.isAdminAuthUser(undefined, 'a@x.test'), false);
});

test('isAdminEmail: explicit raw, non-string and blank emails', () => {
  assert.equal(allow.isAdminEmail('a@x.test', 'a@x.test'), true);
  assert.equal(allow.isAdminEmail('a@x.test', 'b@x.test'), false);
  assert.equal(allow.isAdminEmail(null, 'a@x.test'), false);
  assert.equal(allow.isAdminEmail(undefined, 'a@x.test'), false);
  assert.equal(allow.isAdminEmail('   ', 'a@x.test'), false);
  assert.equal(allow.ADMIN_EMAILS_ENV, 'ADMIN_EMAILS');
});

test('summariseSongs: 24 h rows count in both windows, 7 d-only rows in 7 d; failure rate; medians', () => {
  const s = kpi.summariseSongs(
    [
      { source: 'link', final: 'done', in24h: true, n: 2 },
      { source: 'file', final: 'failed', in24h: true, n: 1 },
      { source: 'file', final: 'expired', in24h: false, n: 3 },
      { source: 'link', final: 'in_flight', in24h: false, n: 4 },
    ],
    { m24h: '12.5', m7d: 30 },
  );
  assert.deepEqual(s['24h'], {
    created: 3, bySource: { link: 2, file: 1 }, byFinal: { done: 2, failed: 1, expired: 0, in_flight: 0 },
    failureRate: 1 / 3, medianSecondsToDone: 12.5,
  });
  assert.deepEqual(s['7d'], {
    created: 10, bySource: { link: 6, file: 4 }, byFinal: { done: 2, failed: 1, expired: 3, in_flight: 4 },
    failureRate: 1 / 6, medianSecondsToDone: 30,
  });
  const empty = kpi.summariseSongs([], undefined);
  assert.equal(empty['24h'].failureRate, null, 'no finished song: no rate, not 0 and not NaN');
  assert.equal(empty['7d'].medianSecondsToDone, null);
  assert.equal(kpi.summariseSongs([], { m24h: null, m7d: 'x' })['7d'].medianSecondsToDone, null);
});

test('failureRate: failed over done + failed + expired; in-flight excluded', () => {
  assert.equal(kpi.failureRate({ done: 1, failed: 1, expired: 2, in_flight: 100 }), 0.25);
  assert.equal(kpi.failureRate({ done: 0, failed: 0, expired: 0, in_flight: 5 }), null);
  assert.equal(kpi.failureRate({ done: 0, failed: 2, expired: 0, in_flight: 0 }), 1);
});

test('sentryIssuesUrl: org slug from SENTRY_ORG only; nothing else reaches the href', () => {
  const saved = process.env.SENTRY_ORG;
  try {
    process.env.SENTRY_ORG = 'stem-loops';
    assert.equal(kpi.sentryIssuesUrl(), 'https://stem-loops.sentry.io/issues/?query=is%3Aunresolved&statsPeriod=7d');
    delete process.env.SENTRY_ORG;
    assert.equal(kpi.sentryIssuesUrl(), null);
    for (const bad of ['', 'evil.com/x', 'a b', 'x@y', '-lead', '../x']) assert.equal(kpi.sentryIssuesUrl(bad), null, bad);
    assert.equal(kpi.sentryIssuesUrl(' My_Org '), 'https://my_org.sentry.io/issues/?query=is%3Aunresolved&statsPeriod=7d');
  } finally {
    if (saved === undefined) delete process.env.SENTRY_ORG;
    else process.env.SENTRY_ORG = saved;
  }
});

test('the pending practice seam answers null', async () => {
  assert.equal(await kpi.pendingPracticeSource(new Date()), null);
});

test('loadKpis with its production defaults (now, practice seam) and no users: share is null, not NaN', async () => {
  const { db } = await import(graph.url('lib/db.ts'));
  const k = await kpi.loadKpis(db);
  assert.equal(k.activation.users, 0);
  assert.equal(k.activation.share, null);
  assert.equal(k.practice.weeklyPractisingUsers, null);
  assert.ok(!Number.isNaN(Date.parse(k.now)), `now is not an ISO time: ${k.now}`);
  assert.equal(new Date(k.now).toISOString(), k.now);
});

// ═══ #915 plan split (migration 048) ════════════════════════════════════════

/** A db whose catalog check answers `present` and every other statement one all-zero row. */
function planDb(present, { failOn = null } = {}) {
  const queries = [];
  const db = { tx: async (fn) => fn({ query: async (t, p) => {
    queries.push([t, p]);
    if (failOn && t === failOn) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    if (t === kpi.PLAN_CODE_COLUMN_SQL) return { rows: [{ present }] };
    if (t === kpi.DEBITS_BY_PLAN_SQL) {
      return { rows: [{ plan_code: 'pro', debits24h: 1, debits7d: 2, restored7d: 0 }, { plan_code: null, debits24h: 0, debits7d: 5, restored7d: 3 }] };
    }
    return { rows: [new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : 0) })] };
  } }) };
  return { db, queries };
}

test('#915: column present -> DEBITS_BY_PLAN_SQL runs last with the now parameter; NULL plan is "unknown"', async () => {
  const { db, queries } = planDb(true);
  const k = await kpi.loadKpis(db, new Date(0), undefined, () => 0);
  assert.deepEqual(queries.slice(-2).map(([t]) => t), [kpi.PLAN_CODE_COLUMN_SQL, kpi.DEBITS_BY_PLAN_SQL]);
  assert.deepEqual(queries.at(-2)[1], [], 'the catalog check takes no parameter');
  assert.deepEqual(queries.at(-1)[1], [new Date(0).toISOString()]);
  assert.deepEqual(k.cost.debitsByPlan, [
    { plan: 'pro', debits24h: 1, debits7d: 2, restored7d: 0 },
    { plan: kpi.UNKNOWN_PLAN, debits24h: 0, debits7d: 5, restored7d: 3 },
  ]);
  assert.equal(kpi.UNKNOWN_PLAN, 'unknown');
});

test('#915: column absent (or an unexpected answer) -> no plan statement, debitsByPlan null', async () => {
  for (const present of [false, null, 'true', 1]) {
    const { db, queries } = planDb(present);
    const k = await kpi.loadKpis(db, new Date(0), undefined, () => 0);
    assert.equal(k.cost.debitsByPlan, null, String(present));
    assert.equal(queries.at(-1)[0], kpi.PLAN_CODE_COLUMN_SQL, String(present));
    assert.ok(!queries.some(([t]) => t === kpi.DEBITS_BY_PLAN_SQL), String(present));
  }
});

test('#915: DEBITS_BY_PLAN_SQL is behind the total budget and a 57014 there propagates', async () => {
  let reads = 0;
  const spent = planDb(true);
  // Read 1 sets the deadline; reads 2..11 are the ten statements before the split; then spent.
  const err = await kpi.loadKpis(spent.db, new Date(0), undefined, () => (++reads <= 11 ? 0 : kpi.TOTAL_DEADLINE_MS)).then(() => null, (e) => e);
  assert.equal(err?.code, kpi.QUERY_CANCELED);
  assert.equal(spent.queries.at(-1)[0], kpi.PLAN_CODE_COLUMN_SQL, 'the split never ran on a spent budget');
  const failing = planDb(true, { failOn: kpi.DEBITS_BY_PLAN_SQL });
  const err2 = await kpi.loadKpis(failing.db, new Date(0), undefined, () => 0).then(() => null, (e) => e);
  assert.equal(err2?.code, kpi.QUERY_CANCELED);
});
