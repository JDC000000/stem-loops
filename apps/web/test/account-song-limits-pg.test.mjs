// Songs in progress per account, the Free plan's share of the two site-wide limits, the spend
// alerts and the account's 24 h upload count, on real Postgres: every path that starts a song
// (upload, link, demo song, set song, Re-make, Try again) runs its REAL route and libs. Only
// auth, the client IP, R2, Sentry and next/server are stubbed.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a gate).
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const require = createRequire(import.meta.url);
const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

const W = (globalThis.__acct = { user: null, ip: 'acct-ip', messages: [], broken: [], inFlight: null, recount: null, real: false, spend: null, afterQuery: null, duringCancel: null, beforeUserDelete: null });
let pool, m;
if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 14 });
  W.pool = pool;
  process.env.ALLOW_YOUTUBE_INPUT = 'true';
  delete process.env.ADMISSION_MAX_IN_FLIGHT;
  delete process.env.REPLICATE_SPEND_CEILING_USD;
  const graph = buildModuleGraph({
    name: 'account-song-limits-pg',
    entries: ['app/api/jobs/route.ts', 'app/api/jobs/[id]/retry/route.ts', 'app/api/library/remake/route.ts',
      'app/api/set-lists/[id]/items/[item]/audio/route.ts', 'app/api/uploads/route.ts', 'app/api/users/me/route.ts',
      'lib/demo-set-audio.ts', 'lib/admission.ts', 'lib/error-copy.ts', 'lib/upload-job-id.ts', 'lib/billing/entitlements.ts'],
    overrides: {
      // Other suites' songs and costs share this database, so the two site-wide totals are set here
      // (`recount`: what the count under the site-wide lock sees, when it differs), or, with
      // `real`, counted for real over this suite's accounts. Every other statement runs.
      'lib/db.ts': `const W = globalThis.__acct;
        const q = (run) => (t, p) => {
          const first = /^SELECT COUNT\\(\\*\\)::int AS count FROM jobs WHERE status = ANY\\(\\$1\\)$/.test(String(t).trim());
          if (first || /AS site_in_flight FROM jobs/.test(String(t))) {
            if (W.real) return run(String(t).replace('FROM jobs', "FROM (SELECT j.* FROM jobs j JOIN public.users u ON u.id = j.user_id WHERE u.email LIKE 'test-web-acct-limits-%') jobs"), p);
            const n = (first ? null : W.recount) ?? W.inFlight ?? 0;
            return Promise.resolve({ rows: [{ count: n, site_in_flight: n }], rowCount: 1 });
          }
          if (/AS total\\s+FROM job_events/.test(String(t))) return Promise.resolve({ rows: [{ total: String(W.spend ?? 0) }], rowCount: 1 });
          return run(t, p);
        };
        export const db = { query: q((t, p) => W.pool.query(t, p)),
          tx: async (fn) => { const c = await W.pool.connect();
            const run = async (t, p) => { const r = await c.query(t, p); await W.afterQuery?.(String(t), c); return r; };
            try { await c.query('BEGIN'); const r = await fn({ query: q(run) }); await c.query('COMMIT'); return r; }
            catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } } };`,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__acct.user; export const deleteAuthUser = async (id) => { await globalThis.__acct.beforeUserDelete?.(); await globalThis.__acct.pool.query("DELETE FROM auth.users WHERE id = $1", [id]); }; export const getVerifiedAuthClaims = async () => ({ amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) }] });',
      'lib/billing/index.ts': `export const getBillingProvider = () => ({ name: 'stripe',
        expireOpenCheckoutSessions: async () => ({ expired: [] }),
        cancelAllForAccountDeletion: async () => { await globalThis.__acct.duringCancel?.(); return { cancelled: [], voidedInvoices: [] }; } });`,
      'lib/client-ip.ts': 'export const clientIpHashOf = () => globalThis.__acct.ip;',
      'lib/jobs/stem-artifacts.ts': 'export const hasPlayableStems = async (id) => !globalThis.__acct.broken.includes(id);',
      'lib/r2.ts': 'export const presignPut = async () => "https://r2.test/put"; export const mintSignedUrl = presignPut; export const mintPlayChordsSignedUrl = presignPut; export const readPlayChords = async () => null; export const r2 = {}; export const PLAY_CHORDS_SIGNED_URL_TTL_SEC = 60; export const PLAY_CHORDS_MAX_BYTES = 1;',
    },
    packages: {
      '@sentry/nextjs': 'export const captureException = (e) => { console.error(e); }; export const captureMessage = (t, o) => { globalThis.__acct.messages.push({ t, o }); };',
      'next/server': `export class NextResponse { constructor(body, init = {}) { this.body = JSON.parse(body); this.status = init.status ?? 200; this.headers = init.headers ?? {}; }
          static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; } }
        export class NextRequest {}`,
    },
  });
  const at = (p) => import(graph.url(p));
  m = {
    jobs: await at('app/api/jobs/route.ts'), retry: await at('app/api/jobs/[id]/retry/route.ts'),
    remake: await at('app/api/library/remake/route.ts'), audio: await at('app/api/set-lists/[id]/items/[item]/audio/route.ts'),
    uploads: await at('app/api/uploads/route.ts'), me: await at('app/api/users/me/route.ts'), demo: await at('lib/demo-set-audio.ts'),
    copy: await at('lib/error-copy.ts'), ids: await at('lib/upload-job-id.ts'), ent: await at('lib/billing/entitlements.ts'),
    admissionUrl: graph.url('lib/admission.ts'),
  };
}

const EMAIL_PREFIX = 'test-web-acct-limits-';
after(async () => {
  if (!pool) return;
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.jobs WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.usage_events WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.upload_rate_events WHERE client_ip_hash LIKE 'uploads-acct:%' OR client_ip_hash LIKE 'spend-alert:%' OR client_ip_hash LIKE 'acct-ip-%'`);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.end();
});
beforeEach(async () => {
  Object.assign(W, { inFlight: null, recount: null, real: false, spend: null, messages: [], broken: [], afterQuery: null, duringCancel: null, beforeUserDelete: null });
  if (pool) await pool.query(`DELETE FROM public.upload_rate_events WHERE client_ip_hash LIKE 'spend-alert:%'`);
});

const HOST = 'stem-loops.com';
const req = (body) => ({
  headers: new Headers({ origin: `https://${HOST}`, host: HOST, 'content-type': 'application/json' }),
  json: async () => body, nextUrl: new URL(`https://${HOST}/api/x`), url: `https://${HOST}/api/x`,
});
const ctx = (params) => ({ params: Promise.resolve(params) });
let n = 0;
/** Every request comes from its own address, so the per-address limit is never what refuses. */
const as = (u) => { W.user = u; W.ip = `acct-ip-${process.pid}-${++n}`; };
const video = () => `https://www.youtube.com/watch?v=${randomUUID().replace(/-/g, '').slice(0, 11)}`;

/** plan: free | pro | studio; sub: how the paid plan is held. */
async function account(plan = 'free', sub = 'active') {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${id}@example.test`]);
  await pool.query(
    `INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used)
     VALUES ($1, $2, date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 0)
     ON CONFLICT (user_id) DO UPDATE SET plan_code = $2`, [id, plan]);
  if (plan !== 'free') {
    await pool.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan_code, status, current_period_start, current_period_end)
       VALUES ($1, 'stripe', $2, $3, $4, date_trunc('month', now()), date_trunc('month', now()) + interval '1 month')`,
      [id, `${sub === 'comped' ? 'comp_' : 'sub_'}${id}`, plan, sub === 'comped' ? 'active' : sub]);
  }
  return { user_id: id };
}
async function song(u, { status = 'queued', url = video(), ...x } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, requested_stems, loop_length_bars, status, client_ip_hash, client_fingerprint, user_id, error_code, created_at, updated_at, expires_at)
     VALUES ($1, $2, 'youtube', ARRAY['drums','bass','vocals','guitar','keys','other'], 4, $3, 'elsewhere', '', $4, $5, now() - interval '2 hours', now() - interval '1 hour', now() + interval '20 hours')`,
    [id, url, status, u.user_id, x.error_code ?? null]);
  return id;
}
const busy = async (u, k) => { const ids = []; for (let i = 0; i < k; i += 1) ids.push(await song(u, { status: ['queued', 'downloading', 'separating', 'extracting', 'uploading'][i % 5] })); return ids; };
const count = async (sql, p) => (await pool.query(sql, p)).rows[0].n;
const inProgress = (u) => count(`SELECT count(*)::int AS n FROM jobs WHERE user_id = $1 AND status NOT IN ('done','failed','expired')`, [u.user_id]);

const start = {
  link: async (u) => { as(u); return m.jobs.POST(req({ url: video() })); },
  upload: async (u) => {
    as(u);
    const jobId = m.ids.mintUploadJobId(u.user_id);
    return m.jobs.POST(req({ jobId, uploadKey: `${jobId}/_input.mp3`, filename: 'a.mp3' }));
  },
  'demo song': async (u) => { as(u); const ip = W.ip; return m.demo.makeDemoSongAudio(u.user_id, video(), () => ip); },
  're-make': async (u) => {
    const e = await pool.query(`INSERT INTO library_entries (user_id, youtube_url, title, input_kind) VALUES ($1, $2, 'A song', 'youtube') RETURNING id::text AS id`, [u.user_id, video()]);
    as(u);
    return m.remake.POST(req({ entry_id: e.rows[0].id }));
  },
  'try again': async (u) => {
    const id = await song(u, { status: 'failed', error_code: 'DOWNLOAD_BLOCKED' });
    as(u);
    return m.retry.POST(req({}), ctx({ id }));
  },
};
/** Every path, with the free re-paste of a done song whose stems are gone. */
const everyStart = {
  ...start,
  're-paste': async (u) => {
    const url = video();
    const id = await song(u, { status: 'done', url });
    await pool.query('INSERT INTO job_allowance_debits (job_id, user_id, allowance_period_start) VALUES ($1, $2, now())', [id, u.user_id]);
    W.broken.push(id);
    as(u);
    return m.jobs.POST(req({ url }));
  },
};
const spentBy = async (u) => (await pool.query(
  `SELECT (SELECT jobs_used::int FROM entitlements WHERE user_id = $1) AS used,
          (SELECT count(*)::int FROM job_allowance_debits WHERE user_id = $1) AS debits,
          (SELECT count(*)::int FROM usage_events WHERE user_id = $1 AND kind = 'demo_song_made') AS demos`, [u.user_id])).rows[0];

for (const [path, go] of Object.entries(start)) {
  test(`${path}: a Free account has 3 songs in progress at most; the refusal says so and spends nothing`, { skip }, async () => {
    const u = await account();
    const [first] = await busy(u, 2);
    assert.equal((await go(u)).status, 201, 'the third starts');
    const before = await spentBy(u);
    const r = await go(u);
    assert.equal(r.status, 429);
    assert.equal(r.body.error_code, 'RATE_LIMITED');
    assert.equal(r.body.message, m.copy.accountInFlightMessage(3));
    assert.equal(r.headers['Retry-After'], '120');
    assert.equal(await inProgress(u), 3);
    assert.deepEqual(await spentBy(u), before);
    await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [first]);
    assert.equal((await go(u)).status, 201, 'one done, one more');
  });
  test(`${path}: a paid account has 10`, { skip }, async () => {
    const u = await account('pro');
    await busy(u, 9);
    assert.equal((await go(u)).status, 201);
    const r = await go(u);
    assert.equal(r.status, 429);
    assert.equal(r.body.message, m.copy.accountInFlightMessage(10));
    assert.equal(await inProgress(u), 10);
  });
}

test('who is paid: a comped plan, a Stripe trial and the past_due week are; the 3-song trial and a held credit are not', { skip }, async () => {
  for (const [plan, sub] of [['studio', 'comped'], ['pro', 'trialing'], ['pro', 'past_due'], ['pro', 'canceled']]) {
    const u = await account(plan, sub);
    if (sub === 'past_due') await pool.query(`UPDATE subscriptions SET current_period_start = now() - interval '1 day' WHERE user_id = $1`, [u.user_id]);
    await busy(u, 3);
    assert.equal((await start.link(u)).status, sub === 'canceled' ? 429 : 201, sub);
  }
  const t = await account();
  await pool.query('INSERT INTO trial_grants (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [t.user_id]);
  await busy(t, 3);
  assert.equal((await start.link(t)).status, 429);
  assert.equal(await count('SELECT songs_used::int AS n FROM trial_grants WHERE user_id = $1', [t.user_id]), 0, 'the trial song is not spent');
});

test('ten starts at once, over different paths: a Free account still ends with 3', { skip }, async () => {
  const u = await account();
  // The 3 a minute limit is not what this test is about: demo songs do not use it.
  const all = await Promise.all([start['demo song'](u), start['demo song'](u), start.link(u), start['demo song'](u), start.upload(u),
    start['demo song'](u), start['demo song'](u), start['demo song'](u), start['demo song'](u), start['demo song'](u)]);
  assert.equal(all.filter((r) => r.status === 201).length, 3, all.map((r) => r.status).join());
  assert.equal(await inProgress(u), 3);
});

test('a song that is already being made is answered with that song, at the cap too', { skip }, async () => {
  const u = await account();
  const url = video();
  await busy(u, 2);
  const id = await song(u, { url });
  as(u);
  const r = await m.jobs.POST(req({ url }));
  assert.equal(r.status, 200);
  assert.equal(r.body.id, id);
});

test('the same upload sent twice at once as the last free place: one song, both get its id', { skip }, async () => {
  const u = await account();
  await busy(u, 2);
  as(u);
  const jobId = m.ids.mintUploadJobId(u.user_id);
  const body = { jobId, uploadKey: `${jobId}/_input.mp3`, filename: 'a.mp3' };
  const rs = await Promise.all([m.jobs.POST(req(body)), m.jobs.POST(req(body))]);
  assert.deepEqual(rs.map((r) => r.body.id), [jobId, jobId]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201]);
});

test('a file called only ".mp3" is stored as "Your song.mp3"; any other name is stored as sent', { skip }, async () => {
  for (const [sent, stored] of [['.mp3', 'Your song.mp3'], [' .MP3 ', 'Your song.MP3'], ['a.mp3', 'a.mp3'], ['.live.mp3', '.live.mp3'], ['..mp3', '..mp3'], [undefined, null]]) {
    const u = await account();
    as(u);
    const jobId = m.ids.mintUploadJobId(u.user_id);
    const r = await m.jobs.POST(req({ jobId, uploadKey: `${jobId}/_input.mp3`, filename: sent }));
    assert.equal(r.status, 201, `${sent}`);
    const { rows } = await pool.query('SELECT original_filename FROM jobs WHERE id = $1', [jobId]);
    assert.equal(rows[0].original_filename, stored);
    await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [jobId]);
  }
});

test('Free uses at most 70% of the places and of the 24 h budget, paid all of it; both follow the live limits', { skip }, async () => {
  const free = await account();
  const paid = await account('pro');
  const refused = async (u, what) => {
    for (const path of Object.keys(start)) {
      const r = await start[path](u);
      assert.equal(r.status, what === 'places' ? 503 : 429, `${what} ${path}`);
      if (what === 'places') assert.deepEqual([r.body.error_code, r.headers['Retry-After']], ['AT_CAPACITY', '120']);
    }
    assert.equal(await inProgress(u), 0);
  };
  const starts = async (u) => { const r = await start.link(u); assert.equal(r.status, 201); await pool.query(`UPDATE jobs SET status = 'done' WHERE id = $1`, [r.body.id]); };
  try {
    W.inFlight = 13; await starts(free);
    W.inFlight = 14; await refused(free, 'places'); await starts(paid);
    W.inFlight = 20; assert.equal((await start.link(paid)).status, 503);
    process.env.ADMISSION_MAX_IN_FLIGHT = '40';
    W.inFlight = 27; await starts(await account());
    W.inFlight = 28; assert.equal((await start.link(await account())).status, 503);
    W.inFlight = 0;
    W.spend = 6.99; await starts(await account());
    W.spend = 7; const f = await account(); await refused(f, 'budget');
    assert.equal((await start.link(f)).body.message, m.copy.RATE_LIMITED_FREE_SPEND_MSG);
    await starts(await account('pro'));
    W.spend = 10; const r = await start.link(await account('pro'));
    assert.deepEqual([r.status, r.body.message], [429, m.copy.RATE_LIMITED_SPEND_CEILING_MSG]);
    process.env.REPLICATE_SPEND_CEILING_USD = '20';
    W.spend = 13.9; await starts(await account());
    W.spend = 14; assert.equal((await start.link(await account())).status, 429);
  } finally { delete process.env.ADMISSION_MAX_IN_FLIGHT; delete process.env.REPLICATE_SPEND_CEILING_USD; }
});

test('a paid account is measured against the whole of both limits on every path', { skip }, async () => {
  for (const at of [{ inFlight: 14 }, { spend: 7 }]) {
    for (const path of Object.keys(everyStart)) {
      Object.assign(W, { inFlight: 0, spend: 0 }, at);
      assert.equal((await everyStart[path](await account('pro'))).status, 201, `${JSON.stringify(at)} ${path}`);
    }
  }
});

test('Free starts at once from many accounts stay inside the Free share', { skip }, async () => {
  await pool.query(`UPDATE jobs SET status = 'done' WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`);
  W.real = true;
  const filler = await account('pro');
  for (let i = 0; i < 13; i += 1) await song(filler);
  const ps = [];
  for (let a = 0; a < 6; a += 1) {
    const u = await account();
    for (let i = 0; i < 3; i += 1) {
      const ip = `acct-ip-${process.pid}-${++n}`;
      ps.push(m.demo.makeDemoSongAudio(u.user_id, video(), () => ip));
    }
  }
  const rs = await Promise.all(ps);
  assert.equal(rs.filter((r) => r.status === 201).length, 1, rs.map((r) => r.status).join());
  assert.ok(rs.every((r) => r.status === 201 || r.body.error_code === 'AT_CAPACITY'));
  assert.equal((await start.link(await account('pro'))).status, 201);
});

test('the last Free place taken between the first check and the insert: 503 on every path, nothing spent; paid is not affected', { skip }, async () => {
  Object.assign(W, { inFlight: 13, recount: 14 });
  for (const path of Object.keys(everyStart)) {
    const u = await account();
    if (path === 'link') await pool.query('INSERT INTO trial_grants (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.user_id]);
    const r = await everyStart[path](u);
    assert.deepEqual([r.status, r.body.error_code, r.headers['Retry-After']], [503, 'AT_CAPACITY', '120'], path);
    assert.equal(await inProgress(u), 0);
    const s = await spentBy(u);
    assert.deepEqual([s.used, s.demos], [0, 0], path);
    assert.equal(await count('SELECT count(*)::int AS n FROM job_allowance_debits WHERE user_id = $1 AND restored_at IS NOT NULL', [u.user_id]), 0, path);
    assert.equal(await count('SELECT COALESCE(sum(songs_used), 0)::int AS n FROM trial_grants WHERE user_id = $1', [u.user_id]), 0, path);
    assert.equal((await everyStart[path](await account('pro'))).status, 201, `paid ${path}`);
  }
});

test('the same upload sent twice at once as the last Free place on the site: one song, both get its id', { skip }, async () => {
  await pool.query(`UPDATE jobs SET status = 'done' WHERE user_id IN (SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`);
  W.real = true;
  const filler = await account('pro');
  for (let i = 0; i < 13; i += 1) await song(filler);
  const u = await account();
  as(u);
  const jobId = m.ids.mintUploadJobId(u.user_id);
  const body = { jobId, uploadKey: `${jobId}/_input.mp3`, filename: 'a.mp3' };
  const rs = await Promise.all([m.jobs.POST(req(body)), m.jobs.POST(req(body))]);
  assert.deepEqual(rs.map((r) => r.body.id), [jobId, jobId]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 201]);
});

test('a Free start waits a few seconds at most for the Free starts ahead of it; a paid start never waits', { skip, timeout: 30_000 }, async () => {
  const [free, paid] = [await account(), await account('pro')];
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('free-starts', 0))`);
    assert.equal((await start.link(paid)).status, 201);
    const r = await start.link(free);
    assert.deepEqual([r.status, r.body.error_code, r.headers['Retry-After']], [503, 'AT_CAPACITY', '120']);
    assert.deepEqual([await inProgress(free), (await spentBy(free)).used], [0, 0]);
  } finally { await c.query('ROLLBACK'); c.release(); }
  assert.equal((await start.link(free)).status, 201);
  // The timeouts end with the transaction: the pooled connections keep the server's own.
  const cs = await Promise.all(Array.from({ length: 14 }, () => pool.connect()));
  try {
    for (const x of cs) assert.equal((await x.query(`SELECT current_setting('lock_timeout') AS v`)).rows[0].v, '0');
  } finally { cs.forEach((x) => x.release()); }
});

test('spend alerts: one at 50% and one at 80%, once a day whichever instance sees it', { skip }, async () => {
  const instance = () => import(`${m.admissionUrl}?i=${++n}`);
  const [a, b] = [await instance(), await instance()];
  const see = async (mod, spend) => { W.spend = spend; assert.equal((await mod.checkAdmission(`acct-ip-${process.pid}-s`, true)).allowed, spend < 10); };
  const sent = () => W.messages.map((x) => x.o.tags.spend_alert);
  await see(a, 4.99);
  assert.deepEqual(sent(), []);
  await Promise.all([see(a, 5), see(b, 5), see(a, 5), see(b, 5)]);
  assert.deepEqual(sent(), ['50']);
  await see(b, 8); await see(a, 8.5); await see(b, 9);
  assert.deepEqual(sent(), ['50', '80']);
  await see(await instance(), 11);
  assert.deepEqual(sent(), ['50', '80']);
  await pool.query(`UPDATE upload_rate_events SET created_at = now() - interval '25 hours' WHERE client_ip_hash LIKE 'spend-alert:%'`);
  const now = Date.now;
  Date.now = () => now() + 25 * 3600 * 1000;
  try { await see(await instance(), 6); } finally { Date.now = now; }
  assert.deepEqual(sent(), ['50', '80', '50'], 'a new day');
  const prints = W.messages.map((x) => x.o.fingerprint.join(' '));
  assert.match(prints[0], /^spend-ceiling 50 \d{4}-\d\d-\d\d$/);
  assert.equal(new Set(prints).size, 3, 'each day has its own Sentry issue');
});

test('upload links: 30 a day for Free and 300 for paid, counted per account; a refusal says when to come back', { skip }, async () => {
  const presign = (u) => { as(u); return m.uploads.POST(req({ filename: 'a.mp3', size: 1000 })); };
  for (const [plan, cap] of [['free', 30], ['pro', 300]]) {
    const u = await account(plan);
    await pool.query(
      `INSERT INTO upload_rate_events (client_ip_hash, created_at)
       SELECT $1, now() - interval '23 hours' FROM generate_series(1, $2::int)
       UNION ALL SELECT $1, now() - interval '25 hours' FROM generate_series(1, 5)`, [`uploads-acct:${u.user_id}`, cap - 1]);
    assert.equal((await presign(u)).status, 200, `${plan}: number ${cap}`);
    const r = await presign(u);
    assert.equal(r.status, 429);
    assert.deepEqual([r.body.error_code, r.body.message, r.body.uploadUrl], ['RATE_LIMITED', m.copy.accountUploadDailyMessage(cap), undefined]);
    const wait = Number(r.headers['Retry-After']);
    assert.ok(wait > 3500 && wait <= 3600, `in about an hour, not ${wait}`);
    assert.equal((await presign(await account(plan))).status, 200, 'another account is not affected');
  }
});

test('an upload that could not start is refused before the file is sent', { skip }, async () => {
  const presign = (u) => { as(u); return m.uploads.POST(req({ filename: 'a.mp3', size: 1000 })); };
  const u = await account();
  await busy(u, 3);
  const r = await presign(u);
  assert.deepEqual([r.status, r.body.message, r.headers['Retry-After']], [429, m.copy.accountInFlightMessage(3), '120']);
  assert.equal(await count(`SELECT count(*)::int AS n FROM upload_rate_events WHERE client_ip_hash = $1`, [`uploads-acct:${u.user_id}`]), 0, 'only a link that is given counts');
  W.inFlight = 14;
  assert.equal((await presign(await account())).status, 503);
  assert.equal((await presign(await account('pro'))).status, 200);
});

// ── Account deletion ends every song, whenever it was started ──────────────────────────────
const ended = async (id) => {
  const { rows } = await pool.query('SELECT expires_at <= created_at AS ended, user_id FROM jobs WHERE id = $1', [id]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { ended: true, user_id: null });
  await pool.query('DELETE FROM jobs WHERE id = $1', [id]);
};
const deleteAccount = async (u) => {
  const email = `${EMAIL_PREFIX}${u.user_id}@example.test`;
  as({ ...u, email });
  return m.me.DELETE(req({ confirm_email: email }));
};

test('an account marked as deleted starts no song on any path, and nothing is spent', { skip }, async () => {
  for (const plan of ['free', 'pro']) {
    for (const [path, go] of Object.entries(everyStart)) {
      const u = await account(plan);
      await pool.query('UPDATE public.users SET deleted_at = now() WHERE id = $1', [u.user_id]);
      const r = await go(u);
      assert.deepEqual([r.status, r.body.error_code, r.body.message], [403, 'ACCOUNT_CLOSED', m.copy.ACCOUNT_CLOSED_MSG], `${plan} ${path}`);
      assert.equal(await inProgress(u), 0, `${plan} ${path}`);
      const s = await spentBy(u);
      assert.deepEqual([s.used, s.demos], [0, 0], `${plan} ${path}`);
    }
  }
});

test('a song started while the deletion is ending the plan is ended with the rest', { skip }, async () => {
  const u = await account('pro');
  const old = await song(u, { status: 'done' });
  let late;
  W.duringCancel = async () => { late = await start.link(u); };
  assert.equal((await deleteAccount(u)).status, 204);
  assert.equal(late.status, 201, 'the account was not marked yet, so it started');
  await ended(old);
  await ended(late.body.id);
});

/** The next transaction to finish a statement matching `re` stops there. `reached(p)` waits for it (or
 *  for `p` to end without it); `blocks(p)` waits until it holds up another one (or `p` ends). */
function pauseAfter(re) {
  let pid = null;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  W.afterQuery = async (sql, client) => {
    if (!re.test(sql)) return;
    W.afterQuery = null;
    pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await held;
  };
  const until = async (p, what, done) => {
    let over = false;
    p.then(() => { over = true; }, () => { over = true; });
    for (let i = 0; i < 400; i += 1) {
      if (await done()) return;
      if (over) break;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    release();
    assert.fail(what);
  };
  return {
    release: () => release(),
    reached: (p) => until(p, `never reached ${re}`, () => pid !== null),
    blocks: (p) => until(p, `nothing waited behind ${re}`, async () => (await count(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])) > 0),
  };
}

test('a song still being saved when the account is marked is waited for, then ended', { skip }, async () => {
  const u = await account('pro');
  const save = pauseAfter(/^INSERT INTO jobs/);
  const starting = start.link(u);
  await save.reached(starting);
  const deletion = deleteAccount(u);
  await save.blocks(deletion);
  save.release();
  const r = await starting;
  assert.equal(r.status, 201);
  assert.equal((await deletion).status, 204);
  await ended(r.body.id);
});

test('a start that waits while the account is being marked is refused', { skip }, async () => {
  const u = await account('pro');
  const mark = pauseAfter(/pg_advisory_xact_lock\(hashtext\(/);
  // The deletion's last step removes the user's row. It waits until the start has its answer, so the
  // start always meets a marked account here.
  let answered;
  const answer = new Promise((resolve) => { answered = resolve; });
  W.beforeUserDelete = () => answer;
  const deletion = deleteAccount(u);
  await mark.reached(deletion);
  // A demo song: it does not pass the 3 a minute limit, which takes the same lock earlier.
  const starting = start['demo song'](u);
  await mark.blocks(starting);
  mark.release();
  const r = await starting.finally(answered);
  assert.deepEqual([r.status, r.body.error_code], [403, 'ACCOUNT_CLOSED']);
  assert.equal((await deletion).status, 204);
});

test('a Re-make and the deletion of its account at the same moment: neither fails, and the song is ended', { skip }, async () => {
  const u = await account('pro');
  const entry = pauseAfter(/^SELECT id FROM library_entries .* FOR UPDATE/);
  const starting = start['re-make'](u);
  await entry.reached(starting);
  const deletion = deleteAccount(u);
  await entry.blocks(deletion);
  entry.release();
  const r = await starting;
  assert.equal(r.status, 201);
  assert.equal((await deletion).status, 204);
  await ended(r.body.id);
});
