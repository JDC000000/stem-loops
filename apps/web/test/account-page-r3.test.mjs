// R3 (Jon 2026-12-24, "the account pages as pictured, with the song email switch kept"):
// /account as in R3-account-studio-{desk,phone}. The REAL page is server-rendered; only what it
// reads is stubbed (the signed-in user, the two billing reads, the portal check, the email setting).
//
//  - Order: Account, email, Plan card (plan, monthly songs, Manage subscription, See plans),
//    Download loops card (phones only), Credits card (only with something to say), the one-line
//    song email switch under id="emails", Send feedback + Sign out, Delete account.
//  - Download loops is hidden on a computer by account.module.css at the top bar's 760px breakpoint.
//  - Emails is one line, not a card with a heading; the switch is the same LifecycleEmailsToggle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

const graph = buildModuleGraph({
  name: 'account-page-r3',
  entries: ['app/account/page.tsx'],
  overrides: {
    'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__acct.user;',
    'lib/billing/server-fetch.ts':
      'export const serverGet = async (p) => (p === "/api/entitlements" ? globalThis.__acct.ent : globalThis.__acct.bal);',
    'lib/billing/portal-eligibility.ts': [
      'export const hasPortalSubscription = async () => globalThis.__acct.portal;',
      'export const showManageSubscription = ({ hasPortalSubscription }) => hasPortalSubscription === true;',
    ].join('\n'),
    'lib/billing/plan-ending.ts': 'export const planEndsAt = async () => globalThis.__acct.endsAt ?? null;',
    'lib/emails/lifecycle-optout.ts': [
      "export const LIFECYCLE_EMAILS_SECTION_ID = 'emails';",
      'export const readLifecycleEmailsSetting = async () => globalThis.__acct.emails;',
    ].join('\n'),
    'lib/emails/lifecycle.ts': 'export const LIFECYCLE_EMAILS_LIVE = false;',
  },
  packages: {
    'next/navigation': 'export const redirect = (u) => { throw new Error("redirect " + u); };',
  },
});
const { default: AccountPage } = await import(graph.url('app/account/page.tsx'));

const STUDIO = { ok: true, data: { plan_code: 'studio', jobs_used: 24, jobs_quota: 150, period_end: '2027-01-10T00:00:00Z' } };
const NO_CREDITS = { ok: true, data: { credits_remaining: 0, purchases: [] } };

async function render(over = {}) {
  globalThis.__acct = {
    user: { user_id: 'u1', email: 'busy@example.test' },
    ent: STUDIO, bal: NO_CREDITS, portal: true, emails: 'on', ...over,
  };
  try {
    return renderToStaticMarkup(await AccountPage()).replace(/<!-- -->/g, '');
  } finally {
    delete globalThis.__acct;
  }
}
const sectionLabels = (html) => [...html.matchAll(/<section\b[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]);
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('R3: the page reads in the pictured order, with no Credits card when there is nothing to say', async () => {
  const html = await render();
  assert.deepEqual(sectionLabels(html), ['Plan', 'Download loops', 'Emails', 'Feedback and sign out']);
  const t = text(html);
  const order = ['Account', 'busy@example.test', 'Plan', 'Studio', '24 of 150 monthly songs used', 'Manage subscription', 'See plans',
    'Download loops', 'Loops cut from your songs, as WAV files.', 'Open Download loops',
    'Song emails: On', 'Turn off', 'Send feedback', 'Sign out', 'Delete account'];
  const at = order.map((s) => t.indexOf(s));
  assert.ok(at.every((i) => i >= 0), `missing: ${order.filter((_, i) => at[i] < 0).join(' | ')}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `out of order: ${t}`);
  assert.doesNotMatch(t, /Credits|No purchases yet|Bar-length|stems/);
});

test('R3: Credits still shows with a balance, with a purchase, or when the check failed', async () => {
  for (const bal of [
    { ok: true, data: { credits_remaining: 3, purchases: [] } },
    { ok: true, data: { credits_remaining: 0, purchases: [{ credits_granted: 10, created_at: '2026-12-01T00:00:00Z' }] } },
    { ok: false, status: 503 },
  ]) {
    const html = await render({ bal });
    assert.deepEqual(sectionLabels(html), ['Plan', 'Download loops', 'Credits', 'Emails', 'Feedback and sign out'], JSON.stringify(bal));
  }
});

test('R3: Download loops is a phone-only card, hidden from 760px where the top bar carries it', async () => {
  const html = await render();
  assert.match(html, /<section [^>]*aria-label="Download loops" class="phoneOnly"/);
  const css = readFileSync(join(WEB, 'src/app/account/account.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /@media \(min-width: 760px\) \{\s*\.phoneOnly \{ display: none; \}\s*\}/);
  // The same breakpoint as the top bar's desktop-only items, so one of the two is always shown.
  assert.match(readFileSync(join(WEB, 'src/styles/signed-in-nav.css'), 'utf8'), /@media \(max-width: 759px\) \{\s*\.sin-wide-only \{ display: none; \}/);
});

test('R3: the song email switch is one line under id="emails", not a card with a heading', async () => {
  const html = await render();
  const m = html.match(/<section id="emails"([^>]*)>([\s\S]*?)<\/section>/);
  assert.ok(m, 'the #emails target is still there (every lifecycle email links to it)');
  assert.doesNotMatch(m[1], /border|background/, 'Emails is a card again');
  assert.doesNotMatch(m[2], /<h2/);
  assert.equal(text(m[2]), 'Song emails: On Turn off Not sent yet.');
  assert.match(m[2], /role="switch" aria-checked="true"/);
});

test('R3: the Manage subscription button and See plans stay in the Plan card; the portal rule is unchanged', async () => {
  const plan = (html) => html.match(/<section [^>]*aria-label="Plan">([\s\S]*?)<\/section>/)[1];
  assert.match(text(plan(await render())), /Studio 24 of 150 monthly songs used Manage subscription See plans/);
  assert.doesNotMatch(plan(await render({ portal: false })), /Manage subscription/);
});

test('a cancelled plan says it will not renew; one that renews, or Free, says nothing', async () => {
  const endsAt = '2027-01-10T00:00:00Z';
  assert.match(text(await render({ endsAt })), /24 of 150 monthly songs used Your plan won’t renew\. Manage subscription/);
  assert.doesNotMatch(text(await render()), /renew/);
  assert.doesNotMatch(text(await render({ endsAt, ent: { ok: true, data: { ...STUDIO.data, plan_code: 'free' } } })), /renew/);
});
