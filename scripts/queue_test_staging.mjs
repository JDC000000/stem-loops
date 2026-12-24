#!/usr/bin/env node
// queue_test_staging.mjs: does the song queue on the TEST SITE fill, refuse and admit as designed?
//
//   node scripts/queue_test_staging.mjs          run the test, then delete everything it made
//   node scripts/queue_test_staging.mjs sweep    delete what an interrupted run left behind
//
// Makes 8 Free and 4 Pro accounts (Pro through a Stripe TEST-mode subscription), then starts songs
// one at a time:
//   1. Free accounts start songs until the site holds the Free plan's share of the queue.
//   2. The next Free start is told, in words, that the site is busy, and when to come back.
//   3. The Pro accounts still get in, until the whole queue is full.
//   4. The next Pro start gets the same clear answer.
// Any other answer (an error page, a refusal without a message, a wrong status) fails the run.
// It tests the queue, not song making: no audio is sent, so each start is only a waiting row, and
// nothing is left in file storage.
//
// STAGING ONLY. The two hosts are constants: they are not read from the environment, and the script
// exits 2 if SUPABASE_URL or STAGING_BASE_URL is set to anything else, or if the Stripe key is not a
// test-mode key. There is no override.
//
// PACE: one start every 15 s (4 a minute), under the site's 5 a minute for one address.
//
// CLEAN UP: always, also after a failure: song rows, Stripe test customers (which ends their
// subscriptions), then the accounts, each checked to be gone. A run deletes its own accounts only;
// `sweep` takes every account with the address pattern AND the queue_test mark, whichever run made
// it, so do not sweep while a test runs. A person's account has neither. One gap: a start that
// timed out here and is written there during the clean-up can leave a waiting row with no account.
//
// Env: SUPABASE_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY (sk_test_/rk_test_), optional SUPABASE_ANON_KEY,
// VERCEL_AUTOMATION_BYPASS_SECRET, and QUEUE_CAP / QUEUE_FREE_SHARE (default 20 / 14: the site's
// ADMISSION_MAX_IN_FLIGHT, and the Free plan's share of it). The share comes with its own pull request:
// a site without it (lib/admission.ts has one limit for everyone) fails step 2, and should.
// Exit: 0 passed and clean, 1 a check or the clean-up failed, 2 refused to run.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mintServiceRoleSession, redactSecret } from './lib/smoke_session.mjs';

export const BASE = 'https://stem-loops-staging.vercel.app';
export const SB_URL = 'https://ylzokjwnsraehmpclnkx.supabase.co';
const STRIPE = 'https://api.stripe.com';
export const FREE_ACCOUNTS = 8;
export const PAID_ACCOUNTS = 4;
export const PACE_MS = 15_000;
export const EMAIL_RE = /^queue-test-\d{13}-(free|paid)-\d@stemloops\.test$/;
const IN_FLIGHT = ['queued', 'downloading', 'separating', 'extracting', 'uploading'];

/** The reason not to run, or null. Checked before any request. */
export function refusal(env) {
  for (const [name, want] of [['STAGING_BASE_URL', BASE], ['SUPABASE_URL', SB_URL], ['NEXT_PUBLIC_SUPABASE_URL', SB_URL]]) {
    const v = env[name];
    if (v && v.replace(/\/+$/, '') !== want) return `${name} is set to something other than ${want}. This test runs on staging only.`;
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return 'SUPABASE_SERVICE_ROLE_KEY (the staging project\'s) is not set.';
  if (!/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || '')) return 'STRIPE_SECRET_KEY is not a Stripe test-mode key.';
  const { cap, free } = limits(env);
  if (!Number.isInteger(cap) || !Number.isInteger(free) || free < 1 || free >= cap || cap > 40) return 'QUEUE_CAP / QUEUE_FREE_SHARE are not usable numbers.';
  return null;
}
export const limits = (env) => ({ cap: Number(env.QUEUE_CAP || 20), free: Number(env.QUEUE_FREE_SHARE || 14) });

/** Every line printed goes through this: an error's text can carry a credential. */
const cleaner = (env) => (t) => [env.SUPABASE_SERVICE_ROLE_KEY, env.STRIPE_SECRET_KEY, env.VERCEL_AUTOMATION_BYPASS_SECRET, env.SUPABASE_ANON_KEY].reduce((s, k) => redactSecret(s, k), String(t));

/** Clients for the three services. Each credential goes to its own host only, and no redirect is followed. */
function clients(env, fetchImpl) {
  const service = env.SUPABASE_SERVICE_ROLE_KEY;
  const call = async (url, init) => {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(25_000), ...init });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, retryAfter: res.headers.get('retry-after') };
  };
  return {
    sb: (path, { method = 'GET', body, headers = {} } = {}) =>
      call(`${SB_URL}${path}`, { method, body: body && JSON.stringify(body), headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json', 'Accept-Profile': 'public', 'Content-Profile': 'public', ...headers } }),
    stripe: (path, form, method = form ? 'POST' : 'GET') =>
      call(`${STRIPE}${path}`, { method, body: form && new URLSearchParams(form).toString(), headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) } }),
    site: (path, cookie, body) =>
      call(`${BASE}${path}`, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Cookie: cookie, Origin: BASE, 'Content-Type': 'application/json', ...(env.VERCEL_AUTOMATION_BYPASS_SECRET ? { 'x-vercel-protection-bypass': env.VERCEL_AUTOMATION_BYPASS_SECRET } : {}) } }),
  };
}

/** The @supabase/ssr sign-in cookie (as scripts/smoke_staging.mjs builds it). */
function cookieOf(session) {
  const name = `sb-${new URL(SB_URL).hostname.split('.')[0]}-auth-token`;
  const value = `base64-${Buffer.from(JSON.stringify(session), 'utf8').toString('base64url')}`;
  const parts = value.match(/.{1,3180}/g);
  return parts.length === 1 ? `${name}=${value}` : parts.map((p, i) => `${name}.${i}=${p}`).join('; ');
}

const must = (r, what, ok = (s) => s >= 200 && s < 300) => {
  if (!ok(r.status)) throw new Error(`${what}: HTTP ${r.status}`);
  return r.json;
};

/** Every account this test ever made that still exists, by address pattern and mark. */
async function findAccounts({ sb }) {
  const found = [];
  const seen = new Set();
  for (let page = 1; page <= 100; page += 1) {
    const users = must(await sb(`/auth/v1/admin/users?page=${page}&per_page=200`), 'list accounts')?.users;
    if (!Array.isArray(users)) throw new Error('list accounts: no list');
    // Until a page brings nobody new: a short page may only mean that the service gives fewer than 200 at a time.
    const fresh = users.filter((u) => !seen.has(u.id));
    if (!fresh.length) return found;
    for (const u of fresh) seen.add(u.id);
    found.push(...fresh.filter((u) => EMAIL_RE.test(u.email || '') && u.user_metadata?.queue_test === true).map((u) => ({ id: u.id, email: u.email })));
  }
  throw new Error('list accounts: more than 100 pages');
}

/** Delete the accounts and all they own. Tries every one; returns what could not be deleted. */
export async function cleanUp(c, accounts) {
  const left = [];
  for (const a of accounts) {
    try {
      // The song rows first: deleting the account only unlinks them, and an unlinked row still holds a place in the queue.
      must(await c.sb(`/rest/v1/jobs?user_id=eq.${a.id}`, { method: 'DELETE' }), 'delete songs');
      const rows = must(await c.sb(`/rest/v1/jobs?user_id=eq.${a.id}&select=id`), 'read songs');
      if (!Array.isArray(rows) || rows.length) throw new Error('songs remain');
      const bill = must(await c.sb(`/rest/v1/customers_billing?user_id=eq.${a.id}&select=provider_customer_id`), 'read customer');
      for (const id of new Set([a.customer, ...(bill ?? []).map((b) => b.provider_customer_id)].filter((x) => /^cus_\w+$/.test(x ?? '')))) {
        must(await c.stripe(`/v1/customers/${id}`, null, 'DELETE'), 'delete test customer', (s) => s === 200 || s === 404);
      }
      must(await c.sb(`/auth/v1/admin/users/${a.id}`, { method: 'DELETE' }), 'delete account', (s) => s < 300 || s === 404);
      must(await c.sb(`/auth/v1/admin/users/${a.id}`), 'account still there', (s) => s === 404);
    } catch (e) {
      left.push(`${a.email}: ${e.message}`);
    }
  }
  return left;
}

/** Give an account the Pro plan the way a buyer gets it: a Stripe (test-mode) subscription and its webhook. */
async function makePro(c, a, sleep) {
  const co = await c.site('/api/billing/checkout', a.cookie, { plan_code: 'pro' });
  const sid = /\/(cs_test_\w+)/.exec(co.json?.checkout_url ?? '')?.[1];
  if (!sid) throw new Error(`Pro checkout on the test site: HTTP ${co.status} ${co.json?.code ?? ''}`);
  const s = must(await c.stripe(`/v1/checkout/sessions/${sid}?expand[]=line_items`), 'read checkout');
  a.customer = s.customer;
  const price = s.line_items?.data?.[0]?.price?.id;
  if (!price || !a.customer) throw new Error('the checkout has no price or customer');
  must(await c.stripe(`/v1/checkout/sessions/${sid}/expire`, {}), 'close checkout');
  const pm = must(await c.stripe('/v1/payment_methods/pm_card_visa/attach', { customer: a.customer }), 'add test card');
  must(await c.stripe('/v1/subscriptions', {
    customer: a.customer, 'items[0][price]': price, default_payment_method: pm.id,
    'metadata[user_id]': a.id, 'metadata[plan_code]': 'pro',
  }), 'start test subscription');
  for (let i = 0; i < 24; i += 1) {
    if ((await c.site('/api/entitlements', a.cookie)).json?.plan_code === 'pro') return;
    await sleep(5_000);
  }
  throw new Error('the account was not on Pro two minutes after its test subscription started');
}

/** One start, as the page does it: ask for an upload, then start the song. */
async function start(c, a) {
  const filename = 'queue test.mp3';
  const up = await c.site('/api/uploads', a.cookie, { filename, size: 4096 });
  if (up.status !== 200) return up;
  return c.site('/api/jobs', a.cookie, { jobId: up.json?.jobId, uploadKey: up.json?.key, filename });
}
const admitted = (r) => r.status === 201;
/** The one refusal a full queue may give: 503, a sentence for the person, and when to come back. */
export const busy = (r) => r.status === 503 && r.json?.error_code === 'AT_CAPACITY'
  && typeof r.json.message === 'string' && r.json.message.length > 20 && Number(r.retryAfter) > 0;

export async function runQueueTest({ env, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  const why = refusal(env);
  if (why) { log(`Refusing to run: ${why}`); return 2; }
  const c = clients(env, fetchImpl);
  const { cap, free } = limits(env);
  const clean = cleaner(env);
  const stamp = String(Date.now());
  const accounts = [];
  let failed = 0;
  const check = (name, ok, detail = '') => {
    if (!ok) failed += 1;
    log(clean(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`));
    return ok;
  };
  const say = (r) => `HTTP ${r.status} ${r.json?.error_code ?? ''}`.trim();
  try {
    const waiting = async () => {
      const rows = must(await c.sb(`/rest/v1/jobs?status=in.(${IN_FLIGHT.join(',')})&select=id&limit=1000`), 'count the queue');
      if (!Array.isArray(rows)) throw new Error('count the queue: no list');
      return rows.length;
    };
    const before = await waiting();
    // Proof, before anything is made, that song rows can be deleted again (this id matches none).
    must(await c.sb('/rest/v1/jobs?id=eq.00000000-0000-0000-0000-000000000000', { method: 'DELETE' }), 'the key may not delete songs');
    if (before >= free) throw new Error(`${before} songs are waiting on the test site already; it has to have fewer than ${free}`);
    for (const [kind, n] of [['free', FREE_ACCOUNTS], ['paid', PAID_ACCOUNTS]]) {
      for (let i = 0; i < n; i += 1) {
        const email = `queue-test-${stamp}-${kind}-${i}@stemloops.test`;
        const u = must(await c.sb('/auth/v1/admin/users', { method: 'POST', body: { email, email_confirm: true, user_metadata: { queue_test: true } } }), 'make account');
        const a = { id: u.id, email, kind };
        accounts.push(a);
        a.cookie = cookieOf(await mintServiceRoleSession({ sbUrl: SB_URL, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, anonKey: env.SUPABASE_ANON_KEY || '', email, fetchImpl }));
        if (kind === 'paid') await makePro(c, a, sleep);
      }
    }
    log(`made ${FREE_ACCOUNTS} Free and ${PAID_ACCOUNTS} Pro accounts; ${before} songs were waiting before`);

    const turn = { free: 0, paid: 0 };
    let first = true;
    const next = async (kind) => {
      if (!first) await sleep(PACE_MS);
      first = false;
      const mine = accounts.filter((a) => a.kind === kind);
      return start(c, mine[turn[kind]++ % mine.length]);
    };
    /** Start songs until `until` are waiting; every one has to be let in. */
    const fill = async (kind, until) => {
      let n = await waiting();
      while (n < until) {
        const r = await next(kind);
        if (!admitted(r)) return check(`${kind === 'free' ? 'Free' : 'Pro'} starts are let in up to ${until}`, false, `refused at ${n}: ${say(r)}`);
        n = await waiting();
      }
      return check(`${kind === 'free' ? 'Free' : 'Pro'} starts are let in up to ${until}`, n === until, `${n} waiting`);
    };
    if (await fill('free', free)) {
      const r = await next('free');
      check('the next Free start is told the site is busy, and when to come back', busy(r), say(r));
      if (await fill('paid', cap)) {
        const p = await next('paid');
        check('with the queue full a Pro start gets the same clear answer', busy(p), say(p));
        check('the queue never went over its size', (await waiting()) <= cap);
      }
    }
  } catch (e) {
    check('the test ran to its end', false, e.message);
  } finally {
    // From the site as well as from memory: an account whose making was cut short is found too. This run's only.
    const made = await findAccounts(c).catch((e) => { check('list the accounts to delete', false, e.message); return []; });
    const all = [...accounts, ...made.filter((m) => m.email.startsWith(`queue-test-${stamp}-`) && !accounts.some((a) => a.id === m.id))];
    const left = await cleanUp(c, all);
    check(`everything the test made is deleted (${all.length} accounts)`, left.length === 0, left.join('; '));
  }
  return failed ? 1 : 0;
}

export async function sweep({ env, fetchImpl = fetch, log = console.log }) {
  const why = refusal(env);
  if (why) { log(`Refusing to run: ${why}`); return 2; }
  const c = clients(env, fetchImpl);
  const clean = cleaner(env);
  try {
    const found = await findAccounts(c);
    const left = await cleanUp(c, found);
    log(`sweep: ${found.length} account(s) found, ${left.length} could not be deleted`);
    for (const l of left) log(clean(`  ${l}`));
    return left.length ? 1 : 0;
  } catch (e) {
    log(clean(`sweep failed: ${e.message}`));
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? 'run';
  if (!['run', 'sweep'].includes(mode)) { console.error('usage: queue_test_staging.mjs [run|sweep]'); process.exit(2); }
  process.exitCode = await (mode === 'sweep' ? sweep : runQueueTest)({ env: process.env });
}
