// /admin/kpi — the Jon-only gate. EXECUTES the real page module (real lib/admin/gate.ts and
// lib/admin/allowlist.ts, reading the live ADMIN_EMAILS env; nothing injected) with only the
// session (getUser), the database and next/navigation stubbed. No DB, no network.
//
// Contract: signed out, signed in but not on the allowlist, and ANYONE while ADMIN_EMAILS is
// missing or blank get notFound() (Next's 404), and the database is never touched. The admin
// gets the page (HTTP 200) built from the aggregates. Never 403, never a /login redirect.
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
    'lib/auth/supabase.ts': `export const getUser = async () => {
        globalThis.__getUserCalls++;
        if (globalThis.__userThrows) throw new Error('supabase down');
        return globalThis.__user;
      };`,
    // Any query: zero rows / a row whose every column is 0. Records that the DB was reached.
    'lib/db.ts': `const ZERO = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : 0) });
      export const db = { tx: async (fn) => {
        globalThis.__txCalls++;
        return fn({ query: async (t) => { globalThis.__queries.push(t); return { rows: [ZERO] }; } });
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
const allow = await import(graph.url('lib/admin/allowlist.ts'));
const kpi = await import(graph.url('lib/admin/kpi.ts'));

let savedEnv;
beforeEach(() => {
  savedEnv = process.env.ADMIN_EMAILS;
  globalThis.__getUserCalls = 0;
  globalThis.__userThrows = false;
  globalThis.__user = null;
  globalThis.__txCalls = 0;
  globalThis.__queries = [];
  globalThis.__notFound = 0;
  globalThis.__redirects = [];
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = savedEnv;
});

const signedIn = (email) => ({ user_id: 'u-1', email });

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

test('Supabase failing (getUser throws): 404, not a 500', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__userThrows = true;
  await expect404();
});

// ═══ the admin ═══════════════════════════════════════════════════════════════

test('the admin gets the page (200): one read-only transaction, the KPI sections rendered', async () => {
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__user = signedIn(ADMIN);
  const el = await page.default();
  assert.equal(globalThis.__notFound, 0);
  assert.equal(globalThis.__txCalls, 1);
  assert.equal(globalThis.__queries[0], kpi.READ_ONLY_TX);
  const html = renderToStaticMarkup(el);
  for (const h of ['Users', 'Songs', 'Activation', 'Weekly practising users', 'Usage', 'Cost and quota', 'Errors']) {
    assert.match(html, new RegExp(`<h2>${h}</h2>`), `missing section ${h}`);
  }
  assert.match(html, /Pending events/, 'the practice seam is not shown as pending');
  assert.doesNotMatch(html, new RegExp(ADMIN.replace('.', '\\.')), "the admin's email reached the page");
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
});

// ═══ the pure helpers ════════════════════════════════════════════════════════

test('parseAdminEmails: splits on commas and whitespace, lower-cases, drops tokens without @, de-dupes', () => {
  assert.deepEqual(allow.parseAdminEmails(' A@x.test, b@y.test\tA@X.test\nnope ,, '), ['a@x.test', 'b@y.test']);
  assert.deepEqual(allow.parseAdminEmails(undefined), []);
  assert.deepEqual(allow.parseAdminEmails(null), []);
  assert.deepEqual(allow.parseAdminEmails(''), []);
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
