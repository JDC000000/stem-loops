// node --test scripts/queue_test_staging.test.mjs
// The queue test against an in-memory stand-in for the test site, its database and Stripe. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE, busy, EMAIL_RE, PACE_MS, refusal, runQueueTest, SB_URL, sweep } from './queue_test_staging.mjs';

const ENV = { SUPABASE_SERVICE_ROLE_KEY: 'service-key-0123456789', STRIPE_SECRET_KEY: 'sk_test_0123456789', VERCEL_AUTOMATION_BYPASS_SECRET: 'bypass-0123456789' };
const PERSON = { id: 'person', email: 'someone@example.com', user_metadata: { queue_test: true } };

/** opts: freeShare (what the site enforces), says (its refusal), breakAt (start number that errors), noDelete, startWaiting */
function site(opts = {}) {
  const { cap = 20, freeShare = 14, breakAt = 0, noDelete = false, startWaiting = 0 } = opts;
  const refusalBody = opts.says ?? { error_code: 'AT_CAPACITY', message: 'We are busy right now. Please try again in a few minutes.' };
  const st = { users: [PERSON], jobs: Array.from({ length: startWaiting }, (_, i) => ({ id: `other-${i}`, user_id: 'person' })), customers: new Map(), pro: new Set(), calls: [], sleeps: [], starts: 0 };
  let n = 0;
  const reply = (status, body, headers = {}) => new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status, headers });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? 'GET'; const h = new Headers(init.headers);
    st.calls.push({ host: u.origin, path: u.pathname, method, headers: h, redirect: init.redirect });
    const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body ?? ''));
    if (u.origin === SB_URL) {
      const uid = u.pathname.split('/admin/users/')[1];
      if (u.pathname === '/auth/v1/admin/users' && method === 'POST') { const x = { id: `u${++n}`, ...body }; st.users.push(x); return reply(200, x); }
      if (u.pathname === '/auth/v1/admin/users') return reply(200, { users: st.users });
      if (uid && method === 'DELETE') { st.users = st.users.filter((x) => x.id !== uid); for (const j of st.jobs) if (j.user_id === uid) j.user_id = null; return reply(200); }
      if (uid) return reply(st.users.some((x) => x.id === uid) ? 200 : 404);
      if (u.pathname === '/auth/v1/admin/generate_link') return reply(200, { hashed_token: body.email, verification_type: 'magiclink' });
      if (u.pathname === '/auth/v1/verify') return reply(200, { access_token: st.users.find((x) => x.email === body.token_hash).id, refresh_token: 'r', user: {} });
      const who = u.searchParams.get('user_id')?.slice(3);
      if (u.pathname === '/rest/v1/jobs' && method === 'DELETE') { if (noDelete && who) return reply(403); if (who) st.jobs = st.jobs.filter((j) => j.user_id !== who); return reply(204); }
      if (u.pathname === '/rest/v1/jobs') return reply(200, who ? st.jobs.filter((j) => j.user_id === who) : st.jobs);
      if (u.pathname === '/rest/v1/customers_billing') return reply(200, st.customers.has(who) ? [{ provider_customer_id: st.customers.get(who) }] : []);
    }
    if (u.origin === 'https://api.stripe.com') {
      if (method === 'DELETE') { const id = u.pathname.split('/').pop(); for (const [k, v] of st.customers) if (v === id) st.customers.delete(k); return reply(200, { deleted: true }); }
      if (u.pathname === '/v1/subscriptions') { st.pro.add(body['metadata[user_id]']); return reply(200, { id: 'sub_1' }); }
      if (u.pathname.endsWith('/attach')) return reply(200, { id: 'pm_1' });
      if (u.pathname.endsWith('/expire')) return reply(200, {});
      return reply(200, { customer: `cus_${u.pathname.split('_').pop()}`, line_items: { data: [{ price: { id: 'price_1' } }] } });
    }
    if (u.origin === BASE) {
      const me = JSON.parse(Buffer.from(h.get('cookie').split('base64-')[1], 'base64url')).access_token;
      if (u.pathname === '/api/billing/checkout') { st.customers.set(me, `cus_${me}`); return reply(200, { checkout_url: `https://checkout.stripe.com/c/pay/cs_test_${me}` }); }
      if (u.pathname === '/api/entitlements') return reply(200, { plan_code: st.pro.has(me) ? 'pro' : 'free' });
      if (u.pathname === '/api/uploads') return reply(200, { jobId: `job-${++n}`, key: `uploads/job-${n}` });
      if (u.pathname === '/api/jobs') {
        assert.ok(body.jobId && body.uploadKey);
        st.starts += 1;
        if (st.starts === breakAt) return reply(500, { error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end.' });
        if (st.jobs.length >= (st.pro.has(me) ? cap : freeShare)) return reply(503, refusalBody, { 'retry-after': '120' });
        st.jobs.push({ id: body.jobId, user_id: me });
        return reply(201, { id: body.jobId });
      }
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return { st, fetchImpl, sleep: async (ms) => { st.sleeps.push(ms); } };
}
async function run(opts, env = ENV) {
  const s = site(opts); const lines = [];
  const code = await runQueueTest({ env, fetchImpl: s.fetchImpl, sleep: s.sleep, log: (l) => lines.push(l) });
  return { ...s, code, out: lines.join('\n') };
}
const cleaned = (st) => { assert.deepEqual(st.users, [PERSON]); assert.equal(st.customers.size, 0); assert.ok(st.jobs.every((j) => j.id.startsWith('other-'))); };

test('a queue that keeps room for paid plans passes, and nothing is left', async () => {
  const { st, code, out } = await run();
  assert.equal(code, 0, out);
  assert.equal(st.starts, 14 + 1 + 6 + 1);
  cleaned(st);
});

test('songs already waiting count toward the queue and are left alone', async () => {
  const { st, code, out } = await run({ startWaiting: 3 });
  assert.equal(code, 0, out);
  assert.equal(st.jobs.length, 3);
});

test('starts are at least 15 s apart: under 5 a minute from one address', async () => {
  const { st } = await run();
  assert.ok(PACE_MS >= 60_000 / 4);
  assert.equal(st.sleeps.filter((ms) => ms === PACE_MS).length, st.starts - 1);
});

for (const [name, opts, says] of [
  ['Free let in past its share', { freeShare: 20 }, /FAIL {2}the next Free start/],
  ['Free refused too early', { freeShare: 9 }, /FAIL {2}Free starts are let in up to 14 \(refused at 9: HTTP 503/],
  ['Pro refused while there is room', { cap: 16 }, /FAIL {2}Pro starts are let in up to 20/],
  ['no upper limit', { cap: 99 }, /FAIL {2}with the queue full a Pro start/],
  ['a refusal with no words', { says: { error_code: 'AT_CAPACITY' } }, /FAIL {2}the next Free start/],
  ['an error answer', { breakAt: 4 }, /FAIL {2}Free starts .*HTTP 500/],
  ['too many songs waiting already', { startWaiting: 14 }, /FAIL {2}the test ran to its end/],
]) {
  test(`fails and still cleans up: ${name}`, async () => {
    const { st, code, out } = await run(opts);
    assert.equal(code, 1);
    assert.match(out, says);
    cleaned(st);
  });
}

test('songs that cannot be deleted: red, and the account is kept so that a sweep can finish', async () => {
  const { st, code, out } = await run({ noDelete: true });
  assert.equal(code, 1);
  assert.match(out, /FAIL {2}everything the test made is deleted/);
  assert.equal(st.users.length, 13);
});

test('sweep deletes what an interrupted run left, and nobody else', async () => {
  const s = site();
  s.st.users.push({ id: 'left', email: 'queue-test-1790000000000-free-0@stemloops.test', user_metadata: { queue_test: true } });
  s.st.users.push({ id: 'unmarked', email: 'queue-test-1790000000000-free-1@stemloops.test', user_metadata: {} });
  s.st.jobs.push({ id: 'x', user_id: 'left' });
  assert.equal(await sweep({ env: ENV, fetchImpl: s.fetchImpl, log() {} }), 0);
  assert.deepEqual(s.st.users.map((u) => u.id), ['person', 'unmarked']);
  assert.equal(s.st.jobs.length, 0);
});

test('anything but staging is refused before a single request', async () => {
  for (const bad of [
    { STAGING_BASE_URL: 'https://stem-loops.com' }, { STAGING_BASE_URL: `${BASE}.example.com` }, { SUPABASE_URL: 'https://other.supabase.co' },
    { NEXT_PUBLIC_SUPABASE_URL: 'https://other.supabase.co' }, { STRIPE_SECRET_KEY: 'sk_live_0123456789' }, { STRIPE_SECRET_KEY: '' },
    { SUPABASE_SERVICE_ROLE_KEY: '' }, { QUEUE_CAP: 'many' }, { QUEUE_FREE_SHARE: '20' }, { SMOKE_ALLOW_PROD: '1', SUPABASE_URL: 'https://other.supabase.co' },
  ]) {
    const { st, code } = await run({}, { ...ENV, ...bad });
    assert.equal(code, 2, JSON.stringify(bad));
    assert.equal(st.calls.length, 0);
    assert.equal(await sweep({ env: { ...ENV, ...bad }, fetchImpl: () => assert.fail('a request was made'), log() {} }), 2);
  }
  assert.equal(refusal({ ...ENV, STAGING_BASE_URL: `${BASE}/`, SUPABASE_URL: SB_URL }), null);
});

test('each credential goes to its own host, redirects are not followed, none is printed', async () => {
  const { st, out } = await run();
  const secrets = Object.values(ENV);
  for (const c of st.calls) {
    const sent = secrets.filter((s) => [...c.headers.values()].some((v) => v.includes(s)));
    const mine = { [SB_URL]: ENV.SUPABASE_SERVICE_ROLE_KEY, 'https://api.stripe.com': ENV.STRIPE_SECRET_KEY, [BASE]: ENV.VERCEL_AUTOMATION_BYPASS_SECRET }[c.host];
    assert.deepEqual(sent, [mine], `${c.method} ${c.host}${c.path}`);
    assert.equal(c.redirect, 'manual', c.path);
  }
  for (const s of secrets) assert.ok(!out.includes(s));
});

test('the address pattern and the busy answer are exact', () => {
  assert.ok(EMAIL_RE.test('queue-test-1790000000000-paid-3@stemloops.test'));
  for (const e of ['queue-test-1-free-0@stemloops.test', 'x-queue-test-1790000000000-free-0@stemloops.test', 'queue-test-1790000000000-free-0@stemloops.test.com']) assert.ok(!EMAIL_RE.test(e), e);
  assert.ok(!busy({ status: 429, json: { error_code: 'AT_CAPACITY', message: 'We are busy right now, sorry.' }, retryAfter: '120' }));
  assert.ok(!busy({ status: 503, json: { error_code: 'AT_CAPACITY', message: 'We are busy right now, sorry.' }, retryAfter: null }));
});
