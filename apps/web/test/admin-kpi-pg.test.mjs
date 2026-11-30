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
  // The real tx shape of lib/db.ts, plus a probe: right after loadKpis' first statement it
  // reads the transaction's own read-only flag and isolation level.
  const dbStub = `export const db = { tx: async (fn) => {
      const c = await globalThis.__kpiPool.connect();
      try {
        await c.query('BEGIN');
        let first = true;
        const r = await fn({ query: async (t, p) => {
          globalThis.__kpiStatements.push(t);
          const res = await c.query(t, p);
          if (first) {
            first = false;
            const ro = await c.query('SHOW transaction_read_only');
            const iso = await c.query('SHOW transaction_isolation');
            globalThis.__kpiTxState.push([ro.rows[0].transaction_read_only, iso.rows[0].transaction_isolation]);
          }
          return res;
        } });
        await c.query('COMMIT');
        return r;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    } };`;
  const graph = buildModuleGraph({
    name: 'admin-kpi-pg',
    entries: ['lib/admin/kpi.ts', 'app/admin/kpi/page.tsx'],
    overrides: {
      'lib/db.ts': dbStub,
      'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__kpiUser ?? null;',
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
  await job({ kind: 'file', status: 'done', createdMs: -6 * D, expiresMs: D, owner: U9 });      // J13 done, no event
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
  const debit = (j, u, ms, { trial = false, restored = false } = {}) => pool.query(
    `INSERT INTO public.job_allowance_debits (job_id, user_id, trial_song, created_at, restored_at, allowance_restored, trial_restored)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [j, u, trial, at(ms), restored ? at(ms + 1) : null, restored ? true : null, restored ? trial : null]);
  await debit(J1, U3, -2 * H);
  await debit(J2, U3, -H, { trial: true, restored: true });
  await debit(J4, U1, -3 * D);
  await debit(JU1, U1, -7 * D, { trial: true, restored: true });   // exactly 7 d: out
  await debit(J10, U5, -D, { trial: true });                       // exactly 24 h: 7 d only
  await debit(J14, U1, H);                                         // after now: out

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
  assert.equal(k.cost.debits24h, 2);
  assert.equal(k.cost.debits7d, 4);
  assert.equal(k.cost.trialDebits7d, 2);
  assert.equal(k.cost.restored7d, 1);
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

test('every statement runs in ONE read-only repeatable-read transaction opened first', opt, async () => {
  globalThis.__kpiStatements = [];
  globalThis.__kpiTxState = [];
  await load();
  assert.equal(globalThis.__kpiStatements[0], kpi.READ_ONLY_TX);
  assert.deepEqual(globalThis.__kpiTxState, [['on', 'repeatable read']]);
  for (const s of globalThis.__kpiStatements) {
    assert.match(s.trim(), /^(SET TRANSACTION|SELECT|WITH)\b/, `a non-read statement: ${s.slice(0, 60)}`);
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
  globalThis.__kpiUser = { user_id: 'x', email: 'kpi-admin@example.test' };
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
