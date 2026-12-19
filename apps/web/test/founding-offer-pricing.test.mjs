// Founding-member offer (29B; Jon 2026-12-18): the /pricing banner.
//
// The WHOLE page server-rendered with the real BillingButton, pricing-copy and founding-offer
// modules (test/helpers/render-pricing-page.mjs); only the DB, the session and the entitlement
// read are stubbed. The banner shows only while the offer is open (same decision as checkout),
// checkout is on, and the viewer is signed out or on Free. Pinned: the sentence, the action
// (sign-in link signed out; a QUIET founding checkout button for Free), the page keeping its one
// lime action, and every reason it hides (paid viewer, flag off, env missing, not started, ended,
// sold out, count unreadable, checkout off). Env values are fake placeholders.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPricingPage, pricingPageTree, limeFills } from './helpers/render-pricing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

const USER = { user_id: '22222222-2222-2222-2222-222222222222', email: 'u@x.co' };
const PLANS = [
  { code: 'free', display_name: 'Free', price_cad_cents: 0, monthly_job_quota: 30, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'pro', display_name: 'Pro', price_cad_cents: 499, monthly_job_quota: 50, services: ['youtube'], export_stems: false, export_wav24: false },
  { code: 'studio', display_name: 'Studio', price_cad_cents: 1200, monthly_job_quota: 150, services: ['youtube'], export_stems: true, export_wav24: false },
];
const PACKS = [
  { pack_code: 'credits_20', credits: 20, price_cad_cents: 500, display_name: '20 credits' },
];
const START = Date.parse('2026-12-30T07:00:00Z');
const END = Date.parse('2027-03-15T07:00:00Z');
const MID = Date.parse('2027-01-15T12:00:00Z');
const ENV = {
  FOUNDING_OFFER: 'on',
  STRIPE_COUPON_FOUNDING: 'founding100',
  STRIPE_PRICE_PRO_ANNUAL: 'price_test_pro_annual',
  PRO_ANNUAL_PRICE_CAD_CENTS: '5988',
  BILLING_CHECKOUT_ENABLED: 'true',
};
const SENTENCE = 'Founding members: C$39 for your first year of Pro, 35% less than 12 months at C$4.99. Then C$59.88 a year. 63 of 100 left. Ends 14 March 2027.';

let saved; let realNow;
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  realNow = Date.now;
  Date.now = () => MID;
});
afterEach(() => {
  Date.now = realNow;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const quiet = async (fn) => {
  const w = console.warn; const e = console.error;
  console.warn = console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};
const render = (user, plan = 'free', extra = {}) =>
  quiet(() => renderPricingPage({ user, plans: PLANS, packs: PACKS, plan, foundingCount: 37, ...extra }));
const banner = (html) => html.match(/<section class="pr-card pr-founding" aria-label="Founding members" data-testid="founding-banner">([\s\S]*?)<\/section>/)?.[1] ?? null;
const text = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

test('signed out: the banner states the offer and links to sign in; Get Pro stays the one lime action', async () => {
  const html = await render(null);
  const b = banner(html);
  assert.ok(b, 'no banner');
  assert.match(text(b), new RegExp('^' + SENTENCE.replace(/[.$()]/g, '\\$&')));
  assert.match(b, /<a href="\/login\?return_to=\/pricing" class="pr-cta pr-cta-quiet">Sign in to get it<\/a>/);
  assert.deepEqual(limeFills(html), ['a Get Pro']);
});

test('Free user: a quiet "Get the founding price" button posting annual Pro + offer founding', async () => {
  const html = await render(USER, 'free');
  const b = banner(html);
  assert.ok(b);
  assert.match(text(b), /Get the founding price/);
  assert.deepEqual(limeFills(html), ['button Get Pro'], 'the founding button must not be lime');
  const tree = await quiet(() => pricingPageTree({ user: USER, plans: PLANS, packs: PACKS, plan: 'free', foundingCount: 37 }));
  const found = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.props?.body?.offer) found.push(n.props);
    if (n.props && 'children' in n.props) walk(n.props.children);
  };
  walk(tree);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].body, { plan_code: 'pro', billing_interval: 'year', offer: 'founding' });
  assert.equal(found[0].endpoint, '/api/billing/checkout');
  assert.equal(found[0].primary, false);
});

test('count: 99 sold -> "1 of 100 left"; 100 sold -> no banner', async () => {
  assert.match(text(banner(await render(null, 'free', { foundingCount: 99 }))), /1 of 100 left/);
  assert.equal(banner(await render(null, 'free', { foundingCount: 100 })), null);
});

test('hidden for a paid or unknown-plan viewer', async () => {
  for (const plan of ['pro', 'studio', null]) {
    assert.equal(banner(await render(USER, plan)), null, String(plan));
  }
  // An effective-Free viewer who still holds a live subscription is not "Free" for checkout.
  assert.equal(banner(await render(USER, 'free', { subs: [{ provider: 'stripe', status: 'past_due' }] })), null);
});

test('hidden when the flag is off, an env value is missing, or checkout is off', async () => {
  for (const [k, v] of [['FOUNDING_OFFER', 'off'], ['STRIPE_COUPON_FOUNDING', ''], ['STRIPE_PRICE_PRO_ANNUAL', ''], ['PRO_ANNUAL_PRICE_CAD_CENTS', ''], ['BILLING_CHECKOUT_ENABLED', 'false']]) {
    process.env[k] = v;
    assert.equal(banner(await render(null)), null, k);
    process.env[k] = ENV[k];
  }
});

test('window: hidden 1 ms before the start and at the end ms; shown at the start ms and 1 ms before the end', async () => {
  Date.now = () => START - 1; assert.equal(banner(await render(null)), null);
  Date.now = () => START; assert.ok(banner(await render(null)));
  Date.now = () => END - 1; assert.ok(banner(await render(null)));
  Date.now = () => END; assert.equal(banner(await render(null)), null);
});

test('count unreadable (migration 049 not applied: 42P01) -> no banner, the page still renders', async () => {
  const html = await render(null, 'free', { foundingCount: undefined });
  assert.equal(banner(html), null);
  assert.match(html, /aria-label="Pro"/);
});

test('the count is read only when the offer could be open (no DB read when the flag is off)', async () => {
  process.env.FOUNDING_OFFER = 'off';
  const reads = [];
  await render(null, 'free', { foundingReads: reads });
  assert.equal(reads.length, 0);
  process.env.FOUNDING_OFFER = 'on';
  await render(null, 'free', { foundingReads: reads });
  assert.equal(reads.length, 1);
  await render(USER, 'pro', { foundingReads: reads });
  assert.equal(reads.length, 1, 'no read for a paid viewer');
});

test('BillingButton shows the FOUNDING_OFFER_CLOSED sentence from the 409, not the generic billing error', () => {
  const src = readFileSync(join(WEB, 'src/components/BillingButton.tsx'), 'utf8');
  assert.match(src, /j\.code === 'FOUNDING_OFFER_CLOSED' && j\.error\) \{\s*setError\(j\.error\);\s*setBusy\(false\);\s*return;/);
});
