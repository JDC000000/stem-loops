// /admin/kpi aggregates against a REAL Postgres with every migration applied: each figure on the
// page is computed by the real SQL in lib/admin/kpi.ts over fixtures whose expected values are
// worked out by hand below, including the boundaries (exactly 24 h / 7 days old, exactly now,
// one hour in the future), the retention rules (expired vs a paid owner's retained song, an
// anonymised shell, a swept song's library entry and its de-duplication), demo songs, deleted
// users and the read-only transaction.
//
// ISOLATION. The aggregates are global, so every fixture is dated around N = 1990-01-01 and
// `now` is N: rows other suites write (dated today) are all after N and fall outside every
// figure, including the "all time" ones, which are bounded by created_at <= now.
//
// Skips locally without a LOCAL DATABASE_URL and FAILS under CI=true (a skipped gate is not a
// pass). Never point it at a shared database: it INSERTs into auth.users and jobs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(WEB, 'package.json'));

const DB_URL = process.env.DATABASE_URL;
let skip = false;
if (!DB_URL) skip = 'DATABASE_URL not set';
else {
  const host = new URL(DB_URL).hostname;
  if (!['localhost', '127.0.0.1', '::1', ''].includes(host)) skip = `DATABASE_URL host ${host} is not local`;
}
if (skip && process.env.CI) throw new Error(`CI=true but ${skip}`);

const N = new Date('1990-01-01T00:00:00Z');
const H = 3600e3;
const D = 24 * H;
const at = (ms) => new Date(N.getTime() + ms).toISOString();
const EMAIL_PREFIX = 'test-web-admin-kpi-';
const shaHex = 'a'.repeat(64);
const SECRET_TITLE = 'KPI SECRET SONG TITLE';
const KLANGIO_CYCLES = ['1989-10-01', '1989-11-01', '1989-12-01', '1990-01-01', '1990-02-01'];

let pool, kpi, page, React, renderToStaticMarkup;
const made = { jobs: [], users: [] };

if (!skip) {
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: DB_URL, max: 4 });
  globalThis.__kpiPool = pool;
  globalThis.__kpiStatements = [];
  globalThis.__kpiTxState = [];
  globalThis.__kpiTimeouts = [];
  // The real tx shape of lib/db.ts, plus a probe: right after loadKpis' first statement it
  // reads the transaction's own read-only flag and isolation level.
  const dbStub = `export const db = { tx: async (fn) => {
      const c = await globalThis.__kpiPool.connect();
      try {
        await c.query('BEGIN');
        let first = true;
        let n = 0;
        const r = await fn({ query: async (t, p) => {
          globalThis.__kpiStatements.push(t);
          const res = await c.query(t, p);
          n++;
          if (n === 1) {
            const ro = await c.query('SHOW transaction_read_only');
            const iso = await c.query('SHOW transaction_isolation');
            globalThis.__kpiTxState.push([ro.rows[0].transaction_read_only, iso.rows[0].transaction_isolation]);
          }
          if (n === 2) globalThis.__kpiTimeouts.push((await c.query('SHOW statement_timeout')).rows[0].statement_timeout);
          return res;
        } });
        await c.query('COMMIT');
        // SET LOCAL: the pooled connection goes back with the server default.
        globalThis.__kpiTimeouts.push((await c.query('SHOW statement_timeout')).rows[0].statement_timeout);
        return r;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    } };`;
  const graph = buildModuleGraph({
    name: 'admin-kpi-pg',
    entries: ['lib/admin/kpi.ts', 'app/admin/kpi/page.tsx'],
    overrides: {
      'lib/db.ts': dbStub,
      'lib/auth/supabase.ts': `export const createServerClient = async () => ({ auth: {
        getUser: async () => ({ data: { user: globalThis.__kpiUser ?? null }, error: null }) } });`,
    },
    packages: {
      'next/navigation': `export function notFound() { const e = new Error('NEXT_NOT_FOUND'); e.digest = 'NEXT_NOT_FOUND'; throw e; }`,
    },
  });
  kpi = await import(graph.url('lib/admin/kpi.ts'));
  page = await import(graph.url('app/admin/kpi/page.tsx'));
  globalThis.__kpiDbModule = (await import(graph.url('lib/db.ts'))).db;
  React = require('react');
  ({ renderToStaticMarkup } = require('react-dom/server'));
  await seed();
}

async function cleanup() {
  const like = `(SELECT id FROM public.users WHERE email LIKE '${EMAIL_PREFIX}%')`;
  await pool.query(`DELETE FROM public.chord_edits WHERE user_id IN ${like}`);
  await pool.query(`DELETE FROM public.jobs WHERE id = ANY($1::uuid[]) OR user_id IN ${like} OR title = $2`, [made.jobs, SECRET_TITLE]);
  await pool.query(`DELETE FROM auth.users WHERE email LIKE '${EMAIL_PREFIX}%'`);
  await pool.query(`DELETE FROM public.klangio_usage WHERE cycle_start = ANY($1::date[])`, [KLANGIO_CYCLES]);
}
after(async () => {
  if (pool) {
    await cleanup();
    await pool.end();
  }
});

async function user(name, createdMs, { deleted = false } = {}) {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}${name}-${id.slice(0, 8)}@example.test`]);
  await pool.query('UPDATE public.users SET created_at = $2, deleted_at = $3 WHERE id = $1', [id, at(createdMs), deleted ? at(createdMs) : null]);
  made.users.push(id);
  return id;
}

/** A job created at N+createdMs. expiresMs defaults to the INSERT default (created + 24 h). */
async function job({ kind = 'link', status = 'done', createdMs, expiresMs, owner = null, demo = false, code = null, purged = false }) {
  const id = randomUUID();
  const link = kind === 'link';
  await pool.query(
    `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status, error_code,
                       client_ip_hash, client_fingerprint, user_id, title, original_filename, is_demo, created_at, expires_at)
     VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, $5, $6, $7, '', $8, $9, $10, $11, $12, $13)`,
    [id, link ? `https://www.youtube.com/watch?v=${id.slice(0, 11)}` : null, link ? 'youtube' : 'upload',
     link ? null : `uploads/${id}`, status, code, purged ? 'purged' : 'admin-kpi', owner, SECRET_TITLE,
     link ? null : 'secret-file.mp3', demo, at(createdMs), at(expiresMs ?? createdMs + D)],
  );
  made.jobs.push(id);
  return id;
}
async function event(jobId, stage, phase, atMs) {
  await pool.query('INSERT INTO job_events (job_id, stage, phase, created_at) VALUES ($1, $2, $3, $4)', [jobId, stage, phase, at(atMs)]);
}
async function entry(owner, kind, createdMs) {
  await pool.query(
    `INSERT INTO public.library_entries (user_id, input_kind, youtube_url, original_filename, title, first_created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [owner, kind === 'link' ? 'youtube' : 'upload', kind === 'link' ? `https://youtu.be/${randomUUID().slice(0, 11)}` : null,
     kind === 'link' ? null : 'secret-file.mp3', SECRET_TITLE, at(createdMs)],
  );
}

async function chordEdit(owner, jobId, createdMs) {
  await pool.query(
    `INSERT INTO public.chord_edits (user_id, job_id, track_hash, provider, provider_version, start_sec, end_sec,
                                     original_label, corrected_label, alphabet_sha, created_at)
     VALUES ($1, $2, $3, 'klangio', 'v1', 1, 2, 'C', 'D', $3, $4)`,
    [owner, jobId, shaHex, at(createdMs)],
  );
}

async function seed() {
  await cleanup();
  // ── users (public.users.created_at relative to N) ──
  const U1 = await user('u1', -30 * D);             // activated (event within 7 d)
  const U2 = await user('u2', -30 * D);             // done only at signup + 8 d: not activated
  const U3 = await user('u3', -3 * H);              // new 24 h; only a DEMO done song: not activated
  const U4 = await user('u4', -2 * D);              // activated by a library entry
  const U5 = await user('u5', -D);                  // exactly 24 h old: new 7 d, not new 24 h; failed song only
  await user('u6', -H, { deleted: true });          // deleted: counted nowhere
  const U7 = await user('u7', -7 * D);              // exactly 7 d old: not new 7 d; done exactly at signup + 7 d
  await user('u8', H);                              // signs up after now: counted nowhere
  const U9 = await user('u9', -6 * D - H);          // activated by a done job with no completion event

  // ── songs ──
  const J1 = await job({ kind: 'link', status: 'done', createdMs: -2 * H, owner: null });
  await event(J1, 'uploading', 'completed', -2 * H + 100e3);                       // 24 h sample: 100 s
  const J2 = await job({ kind: 'file', status: 'failed', createdMs: -H, code: 'SEPARATION_FAILED' });
  await event(J2, 'uploading', 'completed', -H + 50e3);                            // decoy: a failed job's event
  await job({ kind: 'link', status: 'queued', createdMs: -30 * 60e3 });            // J3 in flight
  const J4 = await job({ kind: 'file', status: 'done', createdMs: -3 * D });       // expired (24 h retention)
  await event(J4, 'uploading', 'completed', -3 * D + 300e3);                       // 300 s
  await event(J4, 'uploading', 'failed', -3 * D + 900e3);                          // decoy: later, other phase
  const J5 = await job({ kind: 'link', status: 'done', createdMs: -4 * D, expiresMs: 5 * D, owner: U1, purged: true });
  await event(J5, 'uploading', 'completed', -4 * D + 500e3);                       // 500 s
  await event(J5, 'extracting', 'completed', -4 * D + 2000e3);                     // decoy: later, other stage
  await pool.query(                                                                // J5's own library entry (de-duplicated)
    `INSERT INTO public.library_entries (user_id, input_kind, youtube_url, first_created_at) VALUES ($1, 'youtube', $2, $3)`,
    [U1, `https://youtu.be/${J5.slice(0, 11)}`, at(-4 * D)],
  );
  await job({ kind: 'link', status: 'failed', createdMs: -5 * D, code: 'DOWNLOAD_BLOCKED' });   // J6
  await job({ kind: 'link', status: 'failed', createdMs: -6 * D, code: null });                 // J7 -> '(none)'
  await job({ kind: 'link', status: 'failed', createdMs: -2 * D, code: 'DOWNLOAD_BLOCKED' });   // J12
  const J8 = await job({ kind: 'link', status: 'done', createdMs: -H, owner: U3, demo: true });  // demo: excluded
  await event(J8, 'uploading', 'completed', -H + 10e3);
  await job({ kind: 'link', status: 'failed', createdMs: -H, demo: true, code: 'DEMO_ERR' });   // demo: excluded
  await job({ kind: 'link', status: 'failed', createdMs: -7 * D, code: 'UPLOAD_FAILED' });      // J9 exactly 7 d: out
  const J10 = await job({ kind: 'file', status: 'failed', createdMs: -D, code: 'UPLOAD_INVALID', owner: U5 }); // exactly 24 h
  await job({ kind: 'link', status: 'failed', createdMs: 60e3, code: 'FUTURE_ERR' });           // J11 after now: out
  const JU7 = await job({ kind: 'link', status: 'done', createdMs: -D, expiresMs: D, owner: U7 }); // done, kept
  await event(JU7, 'uploading', 'completed', 0);                                   // 86400 s; = U7 signup + 7 d
  const J13 = await job({ kind: 'file', status: 'done', createdMs: -6 * D, expiresMs: D, owner: U9 }); // done, no event
  const J14 = await job({ kind: 'link', status: 'done', createdMs: -3 * D, owner: U1 });        // Pro owner: retained
  await job({ kind: 'file', status: 'done', createdMs: -D + 1, expiresMs: 0 });                 // J15 (24 h) retained until exactly N: expired
  const JU1 = await job({ kind: 'link', status: 'done', createdMs: -29 * D, owner: U1 });
  await event(JU1, 'uploading', 'completed', -28 * D + 60e3);
  const JU2 = await job({ kind: 'link', status: 'done', createdMs: -29 * D, owner: U2 });       // created signup + 1 d
  await event(JU2, 'uploading', 'completed', -22 * D);                                         // done signup + 8 d

  await entry(U4, 'file', -2 * D + H);   // LE1: swept done file song, in 7 d; activates U4
  await entry(U2, 'file', -10 * D);      // out of window
  await entry(U2, 'file', -7 * D);       // exactly 7 d: out
  await entry(U4, 'file', H);            // after now: out

  // ── subscriptions (U1 Pro keeps J14) ──
  const sub = (u, plan, status, createdMs) => pool.query(
    `INSERT INTO public.subscriptions (user_id, provider, provider_subscription_id, plan_code, status,
       current_period_start, current_period_end, created_at)
     VALUES ($1, 'stripe', $2, $3, $4, $5, $6, $7)`,
    [u, `sub_${randomUUID()}`, plan, status, at(-10 * D), at(20 * D), at(createdMs)]);
  await sub(U1, 'pro', 'active', -10 * D);
  await sub(U2, 'pro', 'canceled', -10 * D);
  await sub(U4, 'studio', 'past_due', -10 * D);
  await sub(U7, 'studio', 'trialing', H);     // after now: out

  // ── usage ──
  const list = async (u, ms) => (await pool.query(
    `INSERT INTO public.set_lists (user_id, name, created_at) VALUES ($1, $2, $3) RETURNING id`, [u, `L${ms}`, at(ms)])).rows[0].id;
  const SL1 = await list(U1, -30 * D);
  const SL2 = await list(U4, -D);
  const SL3 = await list(U4, H);
  await list(U1, -7 * D);
  const song = (l, pos, ms) => pool.query(
    `INSERT INTO public.set_list_songs (set_list_id, source, position, title, added_at) VALUES ($1, 'upload', $2, $3, $4)`,
    [l, pos, SECRET_TITLE, at(ms)]);
  await song(SL1, 0, -29 * D);
  await song(SL1, 1, -29 * D);
  await song(SL2, 0, -D);
  await song(SL3, 0, H);

  const lr = (j, status, cut, ms) => pool.query(
    `INSERT INTO public.loop_requests (job_id, status, loops_cut, created_at) VALUES ($1, $2, $3, $4)`, [j, status, cut, at(ms)]);
  await lr(J1, 'done', 4, -H);
  await lr(J4, 'failed', 2, -2 * D);
  await lr(JU1, 'done', 8, -7 * D);
  await lr(J1, 'queued', 0, -10 * 60e3);
  await lr(JU1, 'done', 16, H);

  await chordEdit(U1, JU1, -20 * D);
  await chordEdit(U1, J5, -D);
  await chordEdit(U1, JU1, H);
  await chordEdit(U1, JU1, -7 * D);

  // ── allowance debits ──
  // restored = claimed (restored_at set), whatever was given back; allowanceRestored=false is a claimed row with nothing returned.
  const debit = (j, u, ms, { trial = false, restored = false, allowanceRestored = true, plan = null } = {}) => pool.query(
    `INSERT INTO public.job_allowance_debits (job_id, user_id, trial_song, created_at, restored_at, allowance_restored, trial_restored, plan_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [j, u, trial, at(ms), restored ? at(ms + 1) : null, restored ? allowanceRestored : null, restored ? trial : null, plan]);
  // plan = the plan recorded at debit time (migration 048, #915); null = not recorded ("unknown").
  await debit(J1, U3, -2 * H, { plan: 'free' });
  await debit(J2, U3, -H, { trial: true, restored: true, plan: 'pro' });
  await debit(J4, U1, -3 * D, { restored: true, plan: 'studio' });
  await debit(JU1, U1, -7 * D, { trial: true, restored: true, plan: 'pro' });   // exactly 7 d: out
  await debit(J10, U5, -D, { trial: true, plan: 'pro' });                       // exactly 24 h: 7 d only
  await debit(J14, U1, H, { plan: 'studio' });                                  // after now: out
  // Input-kind split (#915). Link jobs: J1, JU7, J5; file (upload) jobs: J2, J4, J10, J13.
  await debit(JU7, U7, -3 * H);                                    // link, 24 h, plan not recorded
  await debit(J5, U1, -4 * D, { restored: true, allowanceRestored: false, plan: 'free' }); // link, 7 d, claimed with nothing returned: still restored
  await debit(J13, U9, -6 * D, { restored: true, allowanceRestored: false, plan: 'free' }); // file, 7 d, claimed with nothing returned: still restored

  for (const [i, c] of KLANGIO_CYCLES.entries()) {
    await pool.query('INSERT INTO public.klangio_usage (cycle_start, count) VALUES ($1, $2)', [c, [5, 7, 9, 11, 99][i]]);
  }
}

const opt = { skip };

test('users: total, new in 24 h and 7 d (deleted, future and boundary rows excluded)', opt, async () => {
  const k = await load();
  assert.deepEqual(k.users, { total: 7, new24h: 1, new7d: 4 });
});

/** The db the page uses (the stub above), for direct loadKpis calls. */
function kpiDb() {
  return globalThis.__kpiDbModule;
}

test('songs: 24 h window by source and final status, failure rate, median', opt, async () => {
  const k = await load();
  assert.deepEqual(k.songs['24h'], {
    created: 4,
    bySource: { link: 2, file: 2 },
    byFinal: { done: 1, failed: 1, expired: 1, in_flight: 1 },
    failureRate: 1 / 3,
    medianSecondsToDone: 100,
  });
});

test('songs: 7 d window counts expired songs (retention, shell, library entry) once each', opt, async () => {
  const k = await load();
  assert.deepEqual(k.songs['7d'], {
    created: 14,
    bySource: { link: 8, file: 6 },
    byFinal: { done: 4, failed: 5, expired: 4, in_flight: 1 },
    failureRate: 5 / 13,
    medianSecondsToDone: 400,
  });
});

test('activation: completed within 7 days of signup, by event, creation or library entry', opt, async () => {
  const k = await load();
  assert.deepEqual(k.activation, { users: 7, activated: 4, share: 4 / 7, inFirstWeek: 4 });
});

test('usage: set lists, set-list songs, loop requests, loops cut, chord edits', opt, async () => {
  const k = await load();
  assert.deepEqual(k.usage, {
    setListsTotal: 3,
    setLists7d: 1,
    setListSongsTotal: 3,
    loopRequests7d: 3,
    loopsCut7d: 4,
    chordEditsTotal: 3,
    chordEdits7d: 1,
  });
});

test('cost: allowance debits, Klangio cycles (latest three up to now), live subscriptions per plan', opt, async () => {
  const k = await load();
  assert.equal(k.cost.debits24h, 3);
  assert.equal(k.cost.debits7d, 7);
  assert.equal(k.cost.trialDebits7d, 2);
  assert.equal(k.cost.restored7d, 4);
  // By input kind (jobs.input_kind via job_id). Asymmetric on purpose: every figure differs.
  //   link: J1 -2h, JU7 -3h, J5 -4d (restored)          file: J2 -1h (restored), J4 -3d (restored), J10 exactly 24 h, J13 -6d (restored)
  assert.deepEqual(k.cost.debitsBySource, {
    link: { debits24h: 2, debits7d: 3, restored7d: 1 },
    file: { debits24h: 1, debits7d: 4, restored7d: 3 },
  });
  for (const f of ['debits24h', 'debits7d', 'restored7d']) {
    assert.equal(k.cost.debitsBySource.link[f] + k.cost.debitsBySource.file[f], k.cost[f], `${f}: link + file = total`);
  }
  // By plan recorded at debit time (#915, migration 048). Cheapest first, not-recorded last;
  // out-of-window rows (JU1 pro, J14 studio) are in no plan.
  //   free: J1 -2h, J5 -4d (r), J13 -6d (r)   pro: J2 -1h (r), J10 exactly 24 h   studio: J4 -3d (r)   unknown: JU7 -3h
  assert.deepEqual(k.cost.debitsByPlan, [
    { plan: 'free', debits24h: 1, debits7d: 3, restored7d: 2 },
    { plan: 'pro', debits24h: 1, debits7d: 2, restored7d: 1 },
    { plan: 'studio', debits24h: 0, debits7d: 1, restored7d: 1 },
    { plan: 'unknown', debits24h: 1, debits7d: 1, restored7d: 0 },
  ]);
  for (const f of ['debits24h', 'debits7d', 'restored7d']) {
    assert.equal(k.cost.debitsByPlan.reduce((n, p) => n + p[f], 0), k.cost[f], `${f}: the plans sum to the total`);
  }
  assert.deepEqual(k.cost.klangio, [
    { cycleStart: '1990-01-01', count: 11 },
    { cycleStart: '1989-12-01', count: 9 },
    { cycleStart: '1989-11-01', count: 7 },
  ]);
  const plans = Object.fromEntries(k.cost.plans.map((p) => [p.code, p.liveSubscriptions]));
  assert.equal(plans.pro, 1);
  assert.equal(plans.studio, 1);
  assert.equal(plans.free, 0, 'an active plan with no subscription is listed with 0');
  assert.deepEqual(k.cost.plans.map((p) => p.code).slice(0, 3), ['free', 'pro', 'studio'], 'ordered by price');
});

test('errors: failed songs in 7 d by error code, most frequent first', opt, async () => {
  const k = await load();
  assert.deepEqual(k.errors.failed7dByCode, [
    { code: 'DOWNLOAD_BLOCKED', count: 2 },
    { code: '(none)', count: 1 },
    { code: 'SEPARATION_FAILED', count: 1 },
    { code: 'UPLOAD_INVALID', count: 1 },
  ]);
});

test('every statement runs in ONE read-only repeatable-read transaction opened first, with a 5 s LOCAL statement timeout', opt, async () => {
  globalThis.__kpiStatements = [];
  globalThis.__kpiTxState = [];
  globalThis.__kpiTimeouts = [];
  // A frozen clock: however slow this box is, the total deadline never lowers a timeout here, so
  // the statement list is exactly the transaction's two SETs and the nine aggregates, then the
  // #915 plan-column check and (048 is applied here) the plan split.
  await kpi.loadKpis(kpiDb(), N, undefined, () => 0);
  assert.equal(globalThis.__kpiStatements.length, 13);
  assert.deepEqual(globalThis.__kpiStatements.slice(-2), [kpi.PLAN_CODE_COLUMN_SQL, kpi.DEBITS_BY_PLAN_SQL]);
  assert.equal(globalThis.__kpiStatements[0], kpi.READ_ONLY_TX);
  assert.equal(globalThis.__kpiStatements[1], kpi.STATEMENT_TIMEOUT_SQL);
  assert.deepEqual(globalThis.__kpiTxState, [['on', 'repeatable read']]);
  assert.deepEqual(globalThis.__kpiTimeouts, ['5s', '0'], 'statement_timeout is 5 s inside the transaction and unset after it');
  for (const s of globalThis.__kpiStatements.slice(2)) {
    assert.match(s.trim(), /^(SELECT|WITH)\b/, `a non-read statement: ${s.slice(0, 60)}`);
    // Counts only: no statement even names a personal or content column.
    assert.doesNotMatch(s, /\b(email|title|youtube_url|original_filename|upload_r2_key|client_fingerprint|display_name|name)\b/,
      `a statement names a personal/content column: ${s.slice(0, 80)}`);
  }
});

test('statement timeout (real Postgres, production default): a blocked aggregate fails with 57014 after 5 s, no hang', opt, async () => {
  // Another session holds klangio_usage (a table only this suite and the worker's own tests use)
  // in ACCESS EXCLUSIVE mode, so KLANGIO_SQL waits on the lock; statement_timeout counts lock waits.
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE public.klangio_usage IN ACCESS EXCLUSIVE MODE');
    globalThis.__kpiStatements = [];
    globalThis.__kpiTimeouts = [];
    let settled = false;
    const pending = kpi.loadKpis(kpiDb(), N).then(() => null, (e) => e).finally(() => { settled = true; });
    // No wall clock: wait (event loop turns) until the transaction's 2nd statement has run and the
    // probe has read its statement_timeout. Without a timeout the blocked statement would wait for
    // ever, so fail fast instead of hanging.
    while (!settled && globalThis.__kpiTimeouts.length === 0) await new Promise((r) => setImmediate(r));
    if (globalThis.__kpiTimeouts[0] !== '5s') {
      await holder.query('ROLLBACK');
      await pending;
      assert.fail(`statement_timeout inside the KPI transaction is ${globalThis.__kpiTimeouts[0]}, not 5s: it would hang`);
    }
    const err = await pending;
    assert.ok(err, 'loadKpis finished while the table was locked: no statement timeout');
    assert.equal(err.code, kpi.QUERY_CANCELED, `expected 57014, got ${err.code} ${err.message}`);
    assert.equal(kpi.isStatementTimeout(err), true);
    assert.match(globalThis.__kpiStatements.at(-1), /klangio_usage/, 'the statement that timed out is the blocked one');
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
  }
});

test('total deadline (real Postgres): the lowered SET LOCAL is accepted mid-transaction and cancels a blocked aggregate', opt, async () => {
  // KLANGIO_SQL waits on a lock (as above). The clock leaves 250 ms of the total budget before it,
  // so loadKpis lowers that statement's timeout to 250 ms and Postgres cancels it with 57014.
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE public.klangio_usage IN ACCESS EXCLUSIVE MODE');
    globalThis.__kpiStatements = [];
    globalThis.__kpiTimeouts = [];
    let reads = 0;
    // Read 1 sets the deadline (0 + 10000); reads 2-7 are the six aggregates before KLANGIO_SQL.
    const clock = () => (++reads <= 7 ? 0 : kpi.TOTAL_DEADLINE_MS - 250);
    const err = await kpi.loadKpis(kpiDb(), N, undefined, clock).then(() => null, (e) => e);
    assert.ok(err, 'loadKpis finished while the table was locked');
    assert.equal(err.code, kpi.QUERY_CANCELED, `expected 57014, got ${err.code} ${err.message}`);
    assert.deepEqual(globalThis.__kpiStatements.slice(-2).map((t) => t.trim().split('\n')[0]),
      ['SET LOCAL statement_timeout = 250', kpi.KLANGIO_SQL.trim().split('\n')[0]]);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
  }
});

test('practice: the default seam answers null ("pending events"); an injected source is used', opt, async () => {
  const k = await load();
  assert.deepEqual(k.practice, { weeklyPractisingUsers: null });
  const seen = [];
  const k2 = await kpi.loadKpis(kpiDb(), N, async (now) => { seen.push(now.toISOString()); return 3; });
  assert.equal(k2.practice.weeklyPractisingUsers, 3);
  assert.deepEqual(seen, [N.toISOString()]);
});

test('the admin page renders the real aggregates and no email, title, link or file name', opt, async () => {
  globalThis.__kpiUser = { id: 'x', email: 'kpi-admin@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' };
  const prev = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = 'kpi-admin@example.test';
  try {
    const el = await page.default();
    const html = renderToStaticMarkup(el);
    assert.match(html, /Beta KPIs/);
    assert.match(html, /Pending events/);
    assert.doesNotMatch(html, new RegExp(EMAIL_PREFIX), 'a user email reached the page');
    assert.doesNotMatch(html, /kpi-admin@example\.test/, "the admin's own email reached the page");
    assert.doesNotMatch(html, new RegExp(SECRET_TITLE), 'a song title reached the page');
    assert.doesNotMatch(html, /youtube\.com|youtu\.be|secret-file/, 'a link or file name reached the page');
    assert.doesNotMatch(html, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, 'an id reached the page');
  } finally {
    if (prev === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = prev;
    globalThis.__kpiUser = null;
  }
});

async function load() {
  return kpi.loadKpis(kpiDb(), N);
}

// ═══ boundary scenarios (R2): each in its own era, inside a transaction that is ROLLED BACK ═══
//
// Each scenario inserts its rows inside one open transaction on one connection and reads the
// figures there (through the real SQL of loadKpis; only the SET TRANSACTION is skipped, since
// the transaction already wrote), so nothing is ever committed and no other suite can see a row.
// `now` is the first instant of a year 2001+, far from N and from every other suite's rows
// (dated today); each figure is asserted as the change the scenario's rows make (after - before),
// so the committed N fixtures above do not enter. Offsets put a row EXACTLY at each edge and
// strictly inside / outside each width: 0 (= now), -23.5 h, -24 h, -24.5 h, -6.5 d, -7 d,
// -7.5 d and +1 ms. Expected values are worked out by hand in each test.

const EDGES = { now: 0, h23_5: -23.5 * H, h24: -24 * H, h24_5: -24.5 * H, d6_5: -6.5 * D, d7: -7 * D, d7_5: -7.5 * D, future: 1 };
const IN_24H = ['now', 'h23_5'];
const IN_7D = ['now', 'h23_5', 'h24', 'h24_5', 'd6_5'];
const UP_TO_NOW = Object.keys(EDGES).filter((k) => k !== 'future');

async function scenario(year, build) {
  const T = new Date(Date.UTC(year, 0, 1));
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const db = { tx: async (fn) => fn({ query: (t, p) => (t === kpi.READ_ONLY_TX ? { rows: [] } : c.query(t, p)) }) };
    const before = await kpi.loadKpis(db, T);
    const ctx = await build(fixtures(c, T));
    const after = await kpi.loadKpis(db, T);
    return { before, after, ctx };
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** Row builders on connection `c`, times in ms relative to `T`. Same shapes as the N fixtures. */
function fixtures(c, T) {
  const at = (ms) => new Date(T.getTime() + ms).toISOString();
  const F = {
    at,
    async user(createdMs) {
      const id = randomUUID();
      await c.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${EMAIL_PREFIX}s-${id}@example.test`]);
      await c.query('UPDATE public.users SET created_at = $2 WHERE id = $1', [id, at(createdMs)]);
      return id;
    },
    async job({ kind = 'link', status = 'done', createdMs, expiresMs = 400 * D, owner = null, code = null, purged = false }) {
      const id = randomUUID();
      const link = kind === 'link';
      await c.query(
        `INSERT INTO jobs (id, youtube_url, input_kind, upload_r2_key, requested_stems, loop_length_bars, status, error_code,
                           client_ip_hash, client_fingerprint, user_id, title, original_filename, is_demo, created_at, expires_at)
         VALUES ($1, $2, $3, $4, ARRAY['drums'], 4, $5, $6, $7, '', $8, $9, $10, false, $11, $12)`,
        [id, link ? `https://www.youtube.com/watch?v=${id.slice(0, 11)}` : null, link ? 'youtube' : 'upload',
         link ? null : `uploads/${id}`, status, code, purged ? 'purged' : 'admin-kpi', owner, SECRET_TITLE,
         link ? null : 'secret-file.mp3', at(createdMs), at(expiresMs)],
      );
      return id;
    },
    event: (jobId, stage, phase, ms) =>
      c.query('INSERT INTO job_events (job_id, stage, phase, created_at) VALUES ($1, $2, $3, $4)', [jobId, stage, phase, at(ms)]),
    entry: (owner, kind, ms) => c.query(
      `INSERT INTO public.library_entries (user_id, input_kind, youtube_url, original_filename, title, first_created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [owner, kind === 'link' ? 'youtube' : 'upload', kind === 'link' ? `https://youtu.be/${randomUUID().slice(0, 11)}` : null,
       kind === 'link' ? null : 'secret-file.mp3', SECRET_TITLE, at(ms)]),
    plan: (code, price, active) => c.query(
      `INSERT INTO public.plans (code, display_name, price_cad_cents, monthly_job_quota, services, active)
       VALUES ($1, $1, $2, 1, ARRAY['stems'], $3)`, [code, price, active]),
    sub: (u, plan, status, ms) => c.query(
      `INSERT INTO public.subscriptions (user_id, provider, provider_subscription_id, plan_code, status,
         current_period_start, current_period_end, created_at)
       VALUES ($1, 'stripe', $2, $3, $4, $5, $6, $7)`,
      [u, `sub_${randomUUID()}`, plan, status, at(-10 * D), at(20 * D), at(ms)]),
    debit: (j, u, ms, { trial = false, restored = false, plan = null } = {}) => c.query(
      `INSERT INTO public.job_allowance_debits (job_id, user_id, trial_song, created_at, restored_at, allowance_restored, trial_restored, plan_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [j, u, trial, at(ms), restored ? at(ms + 1) : null, restored ? true : null, restored ? trial : null, plan]),
    list: async (u, ms) => (await c.query(
      'INSERT INTO public.set_lists (user_id, name, created_at) VALUES ($1, $2, $3) RETURNING id', [u, `S${ms}`, at(ms)])).rows[0].id,
    song: (l, pos, ms) => c.query(
      `INSERT INTO public.set_list_songs (set_list_id, source, position, title, added_at) VALUES ($1, 'upload', $2, $3, $4)`,
      [l, pos, SECRET_TITLE, at(ms)]),
    lr: (j, status, cut, ms) => c.query(
      'INSERT INTO public.loop_requests (job_id, status, loops_cut, created_at) VALUES ($1, $2, $3, $4)', [j, status, cut, at(ms)]),
    chord: (u, j, ms) => c.query(
      `INSERT INTO public.chord_edits (user_id, job_id, track_hash, provider, provider_version, start_sec, end_sec,
                                       original_label, corrected_label, alphabet_sha, created_at)
       VALUES ($1, $2, $3, 'klangio', 'v1', 1, 2, 'C', 'D', $3, $4)`, [u, j, shaHex, at(ms)]),
  };
  return F;
}

const delta = (a, b) => (typeof a === 'number' ? a - b : Object.fromEntries(Object.keys(a).map((k) => [k, delta(a[k], b[k])])));

test('edges: users, first week, set lists, set-list songs, loop requests, loops cut, chord edits, debits, errors', opt, async () => {
  const { before, after } = await scenario(2001, async (F) => {
    const old = await F.user(-400 * D);                       // owns the dated rows below; not new
    const jobFor = {};
    let pos = 0;
    const list0 = await F.list(old, -400 * D);                // all-time +1 (its songs are dated below)
    const cuts = { now: 1, h23_5: 2, h24: 4, h24_5: 8, d6_5: 16, d7: 32, d7_5: 64, future: 128 };
    for (const [k, ms] of Object.entries(EDGES)) {
      await F.user(ms);
      const j = await F.job({ status: 'failed', createdMs: ms, code: 'EDGE_CODE' });
      jobFor[k] = j;
      await F.debit(j, old, ms, { trial: k === 'd6_5', restored: k === 'h24_5' });
      await F.list(old, ms);
      await F.song(list0, pos++, ms);
      await F.lr(j, 'done', cuts[k], ms);
      await F.chord(old, j, ms);
    }
    await F.lr(jobFor.h23_5, 'failed', 256, -H);              // failed loop request: counted, loops not
    // UNION ALL: a second failed link song with the SAME created_at as another (d6_5).
    await F.job({ status: 'failed', createdMs: EDGES.d6_5, code: 'EDGE_CODE' });
  });
  // old + one user per edge up to now (the +1 ms one has not signed up yet).
  assert.deepEqual(delta(after.users, before.users), { total: 1 + UP_TO_NOW.length, new24h: IN_24H.length, new7d: IN_7D.length });
  assert.equal(after.activation.inFirstWeek - before.activation.inFirstWeek, IN_7D.length);
  assert.equal(after.activation.users - before.activation.users, 1 + UP_TO_NOW.length);
  assert.equal(after.activation.activated - before.activation.activated, 0);
  assert.deepEqual(delta(after.usage, before.usage), {
    setListsTotal: 1 + UP_TO_NOW.length,   // list0 + one per edge up to now
    setLists7d: IN_7D.length,
    setListSongsTotal: UP_TO_NOW.length,
    loopRequests7d: IN_7D.length + 1,
    loopsCut7d: 1 + 2 + 4 + 8 + 16,
    chordEditsTotal: UP_TO_NOW.length,
    chordEdits7d: IN_7D.length,
  });
  const cost = delta(
    { debits24h: after.cost.debits24h, debits7d: after.cost.debits7d, trial: after.cost.trialDebits7d, restored: after.cost.restored7d },
    { debits24h: before.cost.debits24h, debits7d: before.cost.debits7d, trial: before.cost.trialDebits7d, restored: before.cost.restored7d },
  );
  assert.deepEqual(cost, { debits24h: IN_24H.length, debits7d: IN_7D.length, trial: 1, restored: 1 }, 'of 5 debits in 7 d, 1 trial and 1 restored');
  // Every edge job is a failed LINK job: the whole delta lands under link, none under file.
  assert.deepEqual(delta(after.cost.debitsBySource, before.cost.debitsBySource), {
    link: { debits24h: IN_24H.length, debits7d: IN_7D.length, restored7d: 1 },
    file: { debits24h: 0, debits7d: 0, restored7d: 0 },
  });
  assert.deepEqual(after.errors.failed7dByCode.find((e) => e.code === 'EDGE_CODE'), { code: 'EDGE_CODE', count: IN_7D.length + 1 });
  // Songs: 6 failed link songs in 7 d (incl. the same-timestamp twin), 2 in 24 h.
  assert.deepEqual(delta(after.songs['7d'].byFinal, before.songs['7d'].byFinal), { done: 0, failed: 6, expired: 0, in_flight: 0 });
  assert.deepEqual(delta(after.songs['24h'].bySource, before.songs['24h'].bySource), { link: 2, file: 0 });
});

test('edges: songs by window (jobs and library entries), median time to done (asymmetric samples, retried job)', opt, async () => {
  // Done songs at every edge, completion `secs` after creation. The h23_5 job also has an
  // EARLIER completion event (a retried upload): the median must use the LAST one.
  const SECS = { now: 10, h23_5: 30, h24: 1000, h24_5: 50, d6_5: 70, d7: 5000, d7_5: 9000, future: 7000 };
  const { before, after } = await scenario(2002, async (F) => {
    const owner = await F.user(-400 * D);
    for (const [k, ms] of Object.entries(EDGES)) {
      const j = await F.job({ kind: 'file', status: 'done', createdMs: ms });
      await F.event(j, 'uploading', 'completed', ms + SECS[k] * 1000);
      if (k === 'h23_5') await F.event(j, 'uploading', 'completed', ms + 5000);
      await F.entry(owner, 'link', ms);                      // swept songs: expired, by edge
    }
  });
  assert.equal(before.songs['24h'].medianSecondsToDone, null, 'the era is empty before the scenario');
  // 24 h: samples now=10, h23_5=30 -> 20.  7 d: 10, 30, 1000, 50, 70 -> 50.
  assert.equal(after.songs['24h'].medianSecondsToDone, 20);
  assert.equal(after.songs['7d'].medianSecondsToDone, 50);
  assert.deepEqual(delta(after.songs['24h'], before.songs['24h']), {
    created: 4, bySource: { link: 2, file: 2 }, byFinal: { done: 2, failed: 0, expired: 2, in_flight: 0 },
    failureRate: 0, medianSecondsToDone: 20,
  });
  assert.deepEqual(delta(after.songs['7d'].byFinal, before.songs['7d'].byFinal), { done: 5, failed: 0, expired: 5, in_flight: 0 });
  assert.deepEqual(delta(after.songs['7d'].bySource, before.songs['7d'].bySource), { link: 5, file: 5 });
});

test('expired vs in flight, and the library de-duplication matches on user AND created_at', opt, async () => {
  const { before, after } = await scenario(2003, async (F) => {
    const a = await F.user(-400 * D);
    const b = await F.user(-400 * D);
    const other = await F.user(-400 * D);
    const shell = await F.user(-400 * D);
    // a: a live song at -2 d and a swept one at -3 d: the entry is NOT the live song's (other created_at).
    await F.job({ status: 'done', createdMs: -2 * D, owner: a });
    await F.entry(a, 'link', -3 * D);
    // b's swept song shares its created_at with OTHER's live song: still b's own song.
    await F.job({ status: 'done', createdMs: -4 * D, owner: other });
    await F.entry(b, 'file', -4 * D);
    // an anonymised shell and its own library entry: one expired song.
    await F.job({ status: 'done', createdMs: -5 * D, owner: shell, purged: true });
    await F.entry(shell, 'link', -5 * D);
    // songs still in flight past their retention (and one anonymised): in flight, never expired.
    await F.job({ status: 'queued', createdMs: -3 * D, expiresMs: -2 * D });
    await F.job({ status: 'separating', createdMs: -3 * D, purged: true });
  });
  assert.deepEqual(delta(after.songs['7d'].byFinal, before.songs['7d'].byFinal), { done: 2, failed: 0, expired: 3, in_flight: 2 });
  assert.equal(after.songs['7d'].created - before.songs['7d'].created, 7);
  assert.deepEqual(delta(after.songs['7d'].bySource, before.songs['7d'].bySource), { link: 6, file: 1 });
});

test('activation edges: 7 days after signup exactly, 6.5 / 7.5 days, library entries, a retried completion', opt, async () => {
  const S = -30 * D; // every user signs up 30 days before now
  const { before, after } = await scenario(2004, async (F) => {
    const done = async (u, completionMs, extraMs) => {
      const j = await F.job({ status: 'done', createdMs: S + D, owner: u });
      await F.event(j, 'uploading', 'completed', S + completionMs);
      if (extraMs !== undefined) await F.event(j, 'uploading', 'completed', S + extraMs);
    };
    await done(await F.user(S), 6.5 * D);              // activated
    await done(await F.user(S), 7.5 * D);              // not
    await done(await F.user(S), 7 * D);                // activated (exactly 7 d)
    await done(await F.user(S), 8 * D, 6 * D);         // last completion 8 d: not (first one 6 d)
    await F.entry(await F.user(S), 'link', S + 7 * D);       // activated (exactly 7 d)
    await F.entry(await F.user(S), 'link', S + 6.5 * D);     // activated
    await F.entry(await F.user(S), 'link', S + 7.5 * D);     // not
  });
  assert.equal(after.activation.users - before.activation.users, 7);
  assert.equal(after.activation.activated - before.activation.activated, 4);
  assert.equal(after.activation.inFirstWeek - before.activation.inFirstWeek, 0);
});

test('plans: active plans only, by price then code; live = active, trialing, past_due created by now', opt, async () => {
  const { before, after } = await scenario(2005, async (F) => {
    await F.plan('aa-kpi-dear', 99_999_999, true);    // first by code, last by price
    await F.plan('zz-kpi-cheap', 1, true);             // last by code, second by price
    await F.plan('ab-kpi-off', 2, false);              // inactive: never listed
    const u = async () => F.user(-400 * D);
    await F.sub(await u(), 'aa-kpi-dear', 'trialing', -D);
    await F.sub(await u(), 'aa-kpi-dear', 'active', 0);          // exactly now: live
    await F.sub(await u(), 'aa-kpi-dear', 'past_due', -2 * D);
    await F.sub(await u(), 'aa-kpi-dear', 'active', 1);          // after now: not
    await F.sub(await u(), 'aa-kpi-dear', 'canceled', -D);
    await F.sub(await u(), 'aa-kpi-dear', 'incomplete', -D);
    await F.sub(await u(), 'aa-kpi-dear', 'paused', -D);
    await F.sub(await u(), 'ab-kpi-off', 'active', -D);
  });
  const codes = before.cost.plans.map((p) => p.code);
  assert.deepEqual(codes.slice(0, 3), ['free', 'pro', 'studio']);
  assert.deepEqual(after.cost.plans.map((p) => p.code), ['free', 'zz-kpi-cheap', ...codes.slice(1), 'aa-kpi-dear']);
  assert.deepEqual(after.cost.plans.at(-1), { code: 'aa-kpi-dear', liveSubscriptions: 3 });
  assert.deepEqual(after.cost.plans[1], { code: 'zz-kpi-cheap', liveSubscriptions: 0 });
});

test('#915 plan split edges: 24 h / 7 d windows, plans by price then code, not-recorded last', opt, async () => {
  const PLAN = { now: 'zz-kpi-cheap', h23_5: 'aa-kpi-dear', h24: null, h24_5: 'zz-kpi-cheap', d6_5: 'free', d7: 'aa-kpi-dear', d7_5: 'zz-kpi-cheap', future: 'free' };
  const RESTORED = new Set(['h23_5', 'h24_5', 'd7']);
  const { before, after } = await scenario(2006, async (F) => {
    await F.plan('aa-kpi-dear', 99_999_999, true);   // first by code, last by price
    await F.plan('zz-kpi-cheap', 1, true);            // last by code, right after free by price
    const owner = await F.user(-400 * D);
    for (const [k, ms] of Object.entries(EDGES)) {
      const j = await F.job({ status: 'failed', createdMs: ms, code: 'EDGE_CODE' });
      await F.debit(j, owner, ms, { plan: PLAN[k], restored: RESTORED.has(k) });
    }
  });
  assert.deepEqual(before.cost.debitsByPlan, [], 'the era is empty before the scenario');
  assert.deepEqual(after.cost.debitsByPlan, [
    { plan: 'free', debits24h: 0, debits7d: 1, restored7d: 0 },          // d6_5 (future: out)
    { plan: 'zz-kpi-cheap', debits24h: 1, debits7d: 2, restored7d: 1 },  // now, h24_5 (r) (d7_5: out)
    { plan: 'aa-kpi-dear', debits24h: 1, debits7d: 1, restored7d: 1 },   // h23_5 (r) (d7: out)
    { plan: 'unknown', debits24h: 0, debits7d: 1, restored7d: 0 },       // h24: exactly 24 h, 7 d only
  ]);
  for (const f of ['debits24h', 'debits7d', 'restored7d']) {
    assert.equal(after.cost.debitsByPlan.reduce((n, p) => n + p[f], 0), after.cost[f] - before.cost[f], `${f}: plans sum to the total`);
  }
});

test('#915 migration 048 absent (column dropped in a rolled-back tx): debitsByPlan null, no plan statement, totals unchanged', opt, async () => {
  const c = await pool.connect();
  const statements = [];
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = '10s'`);
    const db = { tx: async (fn) => fn({ query: (t, p) => { statements.push(t); return t === kpi.READ_ONLY_TX ? { rows: [] } : c.query(t, p); } }) };
    const withCol = await kpi.loadKpis(db, N);
    assert.ok(Array.isArray(withCol.cost.debitsByPlan));
    statements.length = 0;
    await c.query('ALTER TABLE public.job_allowance_debits DROP COLUMN plan_code');
    const without = await kpi.loadKpis(db, N);
    assert.equal(without.cost.debitsByPlan, null);
    assert.ok(statements.includes(kpi.PLAN_CODE_COLUMN_SQL), 'the catalog was asked');
    assert.ok(!statements.includes(kpi.DEBITS_BY_PLAN_SQL), 'the plan split is not run without the column');
    assert.ok(!statements.some((t) => /\bd\.plan_code\b/.test(t)), 'no statement names the missing column');
    const strip = (k) => ({ ...k, cost: { ...k.cost, debitsByPlan: undefined } });
    assert.deepEqual(strip(without), strip(withCol), 'every other figure is the same');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
});
