// node --test scripts/queue_test_staging.test.mjs
// The queue test against an in-memory stand-in for the test site, its database and Stripe. No network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

const LEFT = { id: 'left', email: 'queue-test-1790000000000-paid-0@stemloops.test', user_metadata: { queue_test: true } };
const path = (url) => new URL(url).pathname;

test('sweep deletes the test customer named in the billing table, and is red when Stripe refuses', async () => {
  const s = site(); s.st.users.push({ ...LEFT }); s.st.customers.set('left', 'cus_left');
  assert.equal(await sweep({ env: ENV, fetchImpl: s.fetchImpl, log() {} }), 0);
  assert.ok(s.st.calls.some((c) => c.host === 'https://api.stripe.com' && c.method === 'DELETE' && c.path === '/v1/customers/cus_left'));
  assert.equal(s.st.customers.size, 0);
  const t = site(); t.st.users.push({ ...LEFT }); t.st.customers.set('left', 'cus_left');
  const lines = [];
  const refuse = (url, init) => (String(url).startsWith('https://api.stripe.com') ? new Response('{}', { status: 500 }) : t.fetchImpl(url, init));
  assert.equal(await sweep({ env: ENV, fetchImpl: refuse, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /delete test customer: HTTP 500/);
  assert.deepEqual(t.st.users.map((u) => u.id), ['person', 'left']);
});

test('a list of accounts that cannot be read is red, in the run and in the sweep; the run still deletes what it remembers', async () => {
  const s = site();
  const noList = (url, init = {}) => (path(url) === '/auth/v1/admin/users' && (init.method ?? 'GET') === 'GET' ? new Response('{}', { status: 500 }) : s.fetchImpl(url, init));
  assert.equal(await sweep({ env: ENV, fetchImpl: noList, log() {} }), 1);
  const lines = [];
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: noList, sleep: s.sleep, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /FAIL {2}list the accounts to delete \(list accounts: HTTP 500\)/);
  cleaned(s.st);
});

for (const cap of [200, 50]) test(`sweep reads every page of the account list, also when a page holds only ${cap}`, async () => {
  const s = site();
  for (let i = 0; i < 200; i += 1) s.st.users.push({ id: `p${i}`, email: `p${i}@example.com` });
  s.st.users.push({ ...LEFT });
  const paged = (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname !== '/auth/v1/admin/users' || (init.method ?? 'GET') !== 'GET') return s.fetchImpl(url, init);
    const page = Number(u.searchParams.get('page')); const per = Math.min(cap, Number(u.searchParams.get('per_page')));
    return new Response(JSON.stringify({ users: s.st.users.slice((page - 1) * per, page * per) }), { status: 200 });
  };
  assert.equal(await sweep({ env: ENV, fetchImpl: paged, log() {} }), 0);
  assert.equal(s.st.users.length, 201);
  assert.ok(!s.st.users.some((u) => u.id === 'left'));
});

test('an account whose making was cut short is still deleted by the run', async () => {
  const s = site(); let made = 0;
  const cut = async (url, init = {}) => {
    const r = await s.fetchImpl(url, init);
    return path(url) === '/auth/v1/admin/users' && init.method === 'POST' && ++made === 3 ? new Response('{}', { status: 500 }) : r;
  };
  const lines = [];
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: cut, sleep: s.sleep, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /PASS {2}everything the test made is deleted \(3 accounts\)/);
  cleaned(s.st);
});

test('songs or an account still there after a delete that answered yes: red, and nothing further is deleted', async () => {
  const s = site(); s.st.users.push({ ...LEFT }); s.st.jobs.push({ id: 'x', user_id: 'left' });
  const deafSongs = (url, init = {}) => (path(url) === '/rest/v1/jobs' && init.method === 'DELETE' ? new Response(null, { status: 204 }) : s.fetchImpl(url, init));
  let lines = [];
  assert.equal(await sweep({ env: ENV, fetchImpl: deafSongs, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /songs remain/);
  assert.ok(s.st.users.some((u) => u.id === 'left'));
  const t = site(); t.st.users.push({ ...LEFT });
  const deafAccount = (url, init = {}) => (path(url) === '/auth/v1/admin/users/left' && init.method === 'DELETE' ? new Response('{}', { status: 200 }) : t.fetchImpl(url, init));
  lines = [];
  assert.equal(await sweep({ env: ENV, fetchImpl: deafAccount, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /account still there: HTTP 200/);
});

test('a customer id of another shape is never sent to Stripe', async () => {
  const s = site(); s.st.users.push({ ...LEFT }); s.st.customers.set('left', '../subscriptions/sub_1');
  await sweep({ env: ENV, fetchImpl: s.fetchImpl, log() {} });
  assert.ok(!s.st.calls.some((c) => c.host === 'https://api.stripe.com'));
});

test('a secret that a service echoes back is not printed by the run', async () => {
  const s = site(); const lines = [];
  const echo = (url, init = {}) => (path(url) === '/api/jobs' ? new Response(JSON.stringify({ error_code: Object.values(ENV).join(' ') }), { status: 500 }) : s.fetchImpl(url, init));
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: echo, sleep: s.sleep, log: (l) => lines.push(l) }), 1);
  const out = lines.join('\n');
  assert.match(out, /HTTP 500 \[REDACTED\] \[REDACTED\] \[REDACTED\]/);
  for (const k of Object.values(ENV)) assert.ok(!out.includes(k));
});

test('a key that may not delete songs stops the run before anything is made', async () => {
  const s = site(); const lines = [];
  const noProbe = (url, init = {}) => (new URL(url).search.includes('id=eq.00000000') ? new Response('{}', { status: 403 }) : s.fetchImpl(url, init));
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: noProbe, sleep: s.sleep, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /the key may not delete songs: HTTP 403/);
  assert.ok(!s.st.calls.some((c) => c.method === 'POST'));
});

test('a queue size over 40 is refused', () => {
  assert.match(refusal({ ...ENV, QUEUE_CAP: '41' }), /not usable numbers/);
  assert.equal(refusal({ ...ENV, QUEUE_CAP: '40' }), null);
});

test('a run leaves another run\'s accounts alone; a sweep takes them', async () => {
  const s = site(); s.st.users.push({ ...LEFT });
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: s.fetchImpl, sleep: s.sleep, log() {} }), 0);
  assert.deepEqual(s.st.users.map((u) => u.id), ['person', 'left']);
  assert.equal(await sweep({ env: ENV, fetchImpl: s.fetchImpl, log() {} }), 0);
  assert.deepEqual(s.st.users.map((u) => u.id), ['person']);
});

test('an answer without a list of accounts is red, not "nothing to delete"', async () => {
  const s = site(); const lines = [];
  const odd = (url, init = {}) => (path(url) === '/auth/v1/admin/users' && (init.method ?? 'GET') === 'GET' ? new Response('{}', { status: 200 }) : s.fetchImpl(url, init));
  assert.equal(await sweep({ env: ENV, fetchImpl: odd, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /list accounts: no list/);
});

test('sweep prints no secret, also when a request cannot be made with it', async () => {
  const env = { ...ENV, SUPABASE_SERVICE_ROLE_KEY: 'service-key-01234\n56789abc' };
  const lines = [];
  const strict = async (url, init) => { new Request(url, { ...init, signal: undefined }); return new Response('{"users":[]}', { status: 200 }); };
  assert.equal(await sweep({ env, fetchImpl: strict, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /sweep failed: .*\[REDACTED\]/s);
  assert.ok(!lines.join('\n').includes('56789abc'));
});

test('sweep prints no secret in the lines for accounts it could not delete', async () => {
  const env = { ...ENV, STRIPE_SECRET_KEY: 'sk_test_01234\n56789abcdef' };
  const s = site(); s.st.users.push({ ...LEFT }); s.st.customers.set('left', 'cus_left');
  const lines = [];
  const strict = async (url, init) => { new Request(url, { ...init, signal: undefined }); return s.fetchImpl(url, init); };
  assert.equal(await sweep({ env, fetchImpl: strict, log: (l) => lines.push(l) }), 1);
  assert.match(lines.join('\n'), /queue-test-1790000000000-paid-0@stemloops\.test: .*\[REDACTED\]/s);
  assert.ok(!lines.join('\n').includes('56789abcdef'));
  assert.ok(s.st.users.some((u) => u.id === 'left'));
});

test('a Stripe 403 on the customer delete keeps the account and is red', async () => {
  const s = site(); s.st.users.push({ ...LEFT }); s.st.customers.set('left', 'cus_left');
  const deny = (url, init) => (String(url).startsWith('https://api.stripe.com') ? new Response('{}', { status: 403 }) : s.fetchImpl(url, init));
  assert.equal(await sweep({ env: ENV, fetchImpl: deny, log() {} }), 1);
  assert.deepEqual(s.st.users.map((u) => u.id), ['person', 'left']);
});

test('one account that cannot be deleted does not stop the others', async () => {
  const s = site(); s.st.users.push({ ...LEFT }, { ...LEFT, id: 'left2', email: 'queue-test-1790000000000-free-1@stemloops.test' });
  const stuck = (url, init = {}) => (path(url) === '/auth/v1/admin/users/left' && init.method === 'DELETE' ? new Response('{}', { status: 500 }) : s.fetchImpl(url, init));
  assert.equal(await sweep({ env: ENV, fetchImpl: stuck, log() {} }), 1);
  assert.deepEqual(s.st.users.map((u) => u.id), ['person', 'left']);
});

test('a customer id that only starts like one is never sent to Stripe', async () => {
  const s = site(); s.st.users.push({ ...LEFT }); s.st.customers.set('left', 'cus_a/../../subscriptions/sub_1');
  await sweep({ env: ENV, fetchImpl: s.fetchImpl, log() {} });
  assert.ok(!s.st.calls.some((c) => c.host === 'https://api.stripe.com'));
});

test('the run deletes the customers it saw at checkout, also when the billing table has no row', async () => {
  const s = site();
  const noRow = (url, init) => (path(url) === '/rest/v1/customers_billing' ? new Response('[]', { status: 200 }) : s.fetchImpl(url, init));
  assert.equal(await runQueueTest({ env: ENV, fetchImpl: noRow, sleep: s.sleep, log() {} }), 0);
  assert.equal(s.st.customers.size, 0);
});

test('busy means AT_CAPACITY, a sentence, and a wait above zero', () => {
  const ok = { status: 503, json: { error_code: 'AT_CAPACITY', message: 'We are busy right now, sorry.' }, retryAfter: '120' };
  assert.ok(busy(ok));
  assert.ok(!busy({ ...ok, json: { ...ok.json, error_code: 'INTERNAL_ERROR' } }));
  assert.ok(!busy({ ...ok, json: { ...ok.json, message: '' } }));
  assert.ok(!busy({ ...ok, retryAfter: '0' }));
});

const cli = (mode, env) => spawnSync(process.execPath, ['--import', 'data:text/javascript,globalThis.fetch=async()=>new Response(\'{"users":[]}\')', fileURLToPath(new URL('./queue_test_staging.mjs', import.meta.url)), mode], { env, encoding: 'utf8', timeout: 20_000 });

test('the command line: sweep sweeps, a refusal exits 2, an unknown mode runs nothing', () => {
  const ok = cli('sweep', ENV);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^sweep: 0 account\(s\) found/);
  assert.equal(cli('run', {}).status, 2);
  const odd = cli('seep', ENV);
  assert.equal(odd.status, 2);
  assert.match(odd.stderr, /usage:/);
});
