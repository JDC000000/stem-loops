// 29B, migration 052, against a REAL Postgres (all migrations applied):
//   1. 052 up / down / re-run: one nullable timestamptz column; the down file drops it and its
//      ledger row; both files are safe to re-run. Before 052 (column dropped), the REAL send
//      functions send nothing and the REAL route answers 503.
//   2. The recipient SQL skips an opted-out user for both emails, and picks them again once
//      they turn emails back on.
//   3. The REAL route (getUser stubbed to a chosen user, db = this connection) changes only the
//      signed-in user's row, never another user's, and never a deleted account.
//
// Each block runs in its own transaction that is rolled back (block 1 first and short: its
// ALTER TABLE locks public.users until the rollback). Without DATABASE_URL the file skips
// locally, and FAILS under CI (CI=true), so it cannot go quietly green there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import pg from 'pg';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIG = join(WEB, '..', 'worker', 'migrations');
const UP = readFileSync(join(MIG, '052_v3_users_lifecycle_emails_off.sql'), 'utf8');
const DOWN = readFileSync(join(MIG, 'down', '052_v3_users_lifecycle_emails_off_down.sql'), 'utf8');
const toJs = (rel) =>
  ts.transpileModule(readFileSync(join(WEB, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const URL_ = process.env.DATABASE_URL;
if (!URL_ && process.env.CI) {
  test('lifecycle opt-out on real Postgres needs DATABASE_URL under CI', () => {
    assert.fail('DATABASE_URL is not set in CI: this real-Postgres check would not have run');
  });
}
const skip = URL_ ? false : 'DATABASE_URL not set (runs in CI "Tests")';

let client;
let lc;
let route;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: URL_ });
  await client.connect();
  globalThis.__pgClient = client;
  globalThis.__lcSent = [];
  globalThis.__routeUser = null;
  const db = dataUrl(`export const db = { query: (t, p) => globalThis.__pgClient.query(t, p) };`);
  const resend = dataUrl(`export const sendEmail = async (i) => { globalThis.__lcSent.push(i); return { ok: true }; };`);
  const tpl = (name) => dataUrl(`export const ${name} = (v) => ({ subject: 's', html: 'h', text: JSON.stringify(v) });`);
  lc = await import(
    dataUrl(
      toJs('src/lib/emails/lifecycle.ts')
        .replace(/from ['"]next\/server['"]/g, `from '${dataUrl('export const after = () => {};')}'`)
        .replace(/from ['"]@\/lib\/db['"]/g, `from '${db}'`)
        .replace(/from ['"]@\/lib\/retention['"]/g, `from '${dataUrl(toJs('src/lib/retention.ts'))}'`)
        .replace(/from ['"]\.\/resend['"]/g, `from '${resend}'`)
        .replace(/from ['"]\.\/templates\/song-ready['"]/g, `from '${tpl('renderSongReady')}'`)
        .replace(/from ['"]\.\/templates\/welcome-free['"]/g, `from '${tpl('renderWelcomeFree')}'`),
    )
  );
  const optout = dataUrl(toJs('src/lib/emails/lifecycle-optout.ts').replace(/from ['"]@\/lib\/db['"]/g, `from '${db}'`));
  const next = dataUrl(`
    export class NextResponse {
      constructor(body, init = {}) { this.status = init.status ?? 200; this.body = body; }
      static json(body, init = {}) { return { status: init.status ?? 200, body }; }
    }`);
  route = await import(
    dataUrl(
      toJs('src/app/api/users/me/lifecycle-emails/route.ts')
        .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${dataUrl('export const getUser = async () => globalThis.__routeUser;')}'`)
        .replace(/from ['"]@\/lib\/db['"]/g, `from '${db}'`)
        .replace(/from ['"]@\/lib\/emails\/lifecycle-optout['"]/g, `from '${optout}'`)
        .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
        .replace(/from ['"]next\/server['"]/g, `from '${next}'`),
    )
  );
  globalThis.__optout = await import(optout);
});

after(async () => {
  if (!client) return;
  await client.query('ROLLBACK').catch(() => {});
  await client.end();
});

async function user({ deleted = false } = {}) {
  const id = randomUUID();
  const addr = `test-optout-${id}@example.com`;
  await client.query(
    `INSERT INTO auth.users (id, email, aud, role, encrypted_password, email_confirmed_at, created_at, updated_at)
     VALUES ($1, $2, 'authenticated', 'authenticated', 'x', now(), now(), now())`,
    [id, addr],
  );
  await client.query(`INSERT INTO public.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, addr]);
  await client.query(
    `UPDATE public.users SET created_at = now() - interval '1 hour', welcomed_at = NULL,
            deleted_at = CASE WHEN $2 THEN now() END WHERE id = $1`,
    [id, deleted],
  );
  return id;
}

async function doneJob(owner) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO jobs (id, youtube_url, loop_length_bars, client_ip_hash, status, user_id, created_at, updated_at, expires_at)
     VALUES ($1, 'https://www.youtube.com/watch?v=optout00001', 4, 'optout-test', 'done', $2,
             now() - interval '10 minutes', now() - interval '5 minutes', now() - interval '10 minutes' + interval '24 hours')`,
    [id, owner],
  );
  await client.query(
    `INSERT INTO job_events (job_id, stage, phase, pct, created_at) VALUES ($1, 'uploading', 'completed', 100, now() - interval '5 minutes')`,
    [id],
  );
  return id;
}

const col = async () =>
  (
    await client.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'lifecycle_emails_off_at'`,
    )
  ).rows;
const ledger = async () => (await client.query(`SELECT 1 FROM public._migrations WHERE filename = '052_v3_users_lifecycle_emails_off.sql'`)).rowCount;
const due = async (jobId) =>
  (await client.query(lc.SONG_READY_DUE_SQL, [jobId, lc.READY_SEND_WINDOW_MIN, lc.READY_EMAILS_PER_USER_PER_DAY, lc.READY_MIN_LIFE_LEFT_MIN])).rows;
const claim = async (id) => (await client.query(lc.WELCOME_FREE_CLAIM_SQL, [id, lc.WELCOME_FREE_MAX_AGE_DAYS])).rows;
const req = (body) => ({ headers: sameOriginHeaders(), json: async () => body });
const offAt = async (id) => (await client.query('SELECT lifecycle_emails_off_at FROM users WHERE id = $1', [id])).rows[0].lifecycle_emails_off_at;

test('052: applied as one nullable timestamptz; down drops it and its ledger row; both re-run safely; without it nothing is sent', { skip }, async () => {
  await client.query('BEGIN');
  try {
    assert.deepEqual(await col(), [{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
    await client.query(UP); // re-run on an applied database: a no-op
    assert.equal((await col()).length, 1);

    // A user and a due song, made while the column exists.
    const u = await user();
    const j = await doneJob(u);
    await client.query("SET LOCAL client_min_messages = 'warning'");
    await client.query(DOWN);
    assert.equal((await col()).length, 0, 'down left the column');
    assert.equal(await ledger(), 0, 'down left the ledger row');
    await client.query(DOWN); // down twice: still fine

    // Fails closed before 052: no send, no throw, the route says 503, the page says unavailable.
    await client.query('SAVEPOINT pre');
    const warn = console.warn;
    console.warn = () => {};
    try {
      globalThis.__lcSent = [];
      assert.equal(await lc.sendSongReadyIfDue(j), false);
      await client.query('ROLLBACK TO SAVEPOINT pre');
      assert.equal(await lc.sendFreeWelcomeIfDue(u), false);
      await client.query('ROLLBACK TO SAVEPOINT pre');
      assert.equal(globalThis.__lcSent.length, 0, 'an email went out with no opt-out column');
      globalThis.__routeUser = { user_id: u, email: 'x@example.com' };
      assert.equal((await route.PATCH(req({ on: false }))).status, 503);
      await client.query('ROLLBACK TO SAVEPOINT pre');
      assert.equal(await globalThis.__optout.readLifecycleEmailsSetting(u), 'unavailable');
      await client.query('ROLLBACK TO SAVEPOINT pre');
    } finally {
      console.warn = warn;
    }

    await client.query(UP);
    await client.query(UP);
    assert.deepEqual(await col(), [{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
    assert.equal(await offAt(u), null, 'existing users come back as "on"');
  } finally {
    await client.query('ROLLBACK');
  }
});

test('sends skip an opted-out user (ready and welcome) and pick them up again once back on', { skip }, async () => {
  await client.query('BEGIN');
  try {
    const u = await user();
    const j = await doneJob(u);
    await client.query('UPDATE users SET lifecycle_emails_off_at = now() WHERE id = $1', [u]);
    assert.equal((await due(j)).length, 0, 'ready email due for an opted-out user');
    assert.equal((await claim(u)).length, 0, 'welcome claimed for an opted-out user');
    assert.equal((await client.query('SELECT welcomed_at FROM users WHERE id = $1', [u])).rows[0].welcomed_at, null);
    globalThis.__lcSent = [];
    assert.equal(await lc.sendSongReadyIfDue(j), false);
    assert.equal(await lc.sendFreeWelcomeIfDue(u), false);
    assert.equal(globalThis.__lcSent.length, 0);

    await client.query('UPDATE users SET lifecycle_emails_off_at = NULL WHERE id = $1', [u]);
    assert.equal((await due(j)).length, 1);
    assert.equal(await lc.sendFreeWelcomeIfDue(u), true);
    assert.equal(globalThis.__lcSent.length, 1);
  } finally {
    await client.query('ROLLBACK');
  }
});

test('route: changes only the signed-in user\'s row; never another user, never a deleted account', { skip }, async () => {
  await client.query('BEGIN');
  try {
    const me = await user();
    const other = await user();
    const gone = await user({ deleted: true });
    globalThis.__routeUser = { user_id: me, email: 'me@example.com' };

    const r = await route.PATCH(req({ on: false, user_id: other }));
    assert.deepEqual([r.status, r.body], [200, { on: false }]);
    const first = await offAt(me);
    assert.ok(first instanceof Date, 'my row was not stamped');
    assert.equal(await offAt(other), null, "another user's row changed");
    assert.equal(await globalThis.__optout.readLifecycleEmailsSetting(me), 'off');

    // Off again keeps the first stamp; on clears it.
    await route.PATCH(req({ on: false }));
    assert.equal((await offAt(me)).getTime(), first.getTime());
    const r2 = await route.PATCH(req({ on: true }));
    assert.deepEqual([r2.status, r2.body], [200, { on: true }]);
    assert.equal(await offAt(me), null);
    assert.equal(await globalThis.__optout.readLifecycleEmailsSetting(me), 'on');

    globalThis.__routeUser = { user_id: gone, email: 'gone@example.com' };
    assert.equal((await route.PATCH(req({ on: false }))).status, 404);
    assert.equal(await offAt(gone), null);
    assert.equal(await globalThis.__optout.readLifecycleEmailsSetting(gone), 'unavailable');

    globalThis.__routeUser = null;
    assert.equal((await route.PATCH(req({ on: false }))).status, 401);
  } finally {
    globalThis.__routeUser = null;
    await client.query('ROLLBACK');
  }
});
