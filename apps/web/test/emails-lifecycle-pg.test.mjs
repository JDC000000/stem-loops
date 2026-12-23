// s29b lifecycle emails against a REAL Postgres (all migrations applied): the rules in
// SONG_READY_DUE_SQL and WELCOME_FREE_CLAIM_SQL (lib/emails/lifecycle.ts) are SQL, so what is
// checked here is what Postgres returns, not the text of the statement.
//
// Database: DATABASE_URL (the CI "Tests" job provides one with every migration applied).
// Everything runs in ONE transaction that is rolled back. Without DATABASE_URL the file skips
// locally, and FAILS under CI (CI=true), so it cannot go quietly green there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import pg from 'pg';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (rel) =>
  ts.transpileModule(readFileSync(join(WEB, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const URL_ = process.env.DATABASE_URL;
if (!URL_ && process.env.CI) {
  test('lifecycle email SQL on real Postgres needs DATABASE_URL under CI', () => {
    assert.fail('DATABASE_URL is not set in CI: this real-Postgres check would not have run');
  });
}
const skip = URL_ ? false : 'DATABASE_URL not set (runs in CI "Tests")';

let client;
let lc;
let cutover; // lib/retention.ts FREE_7D_CUTOVER (pinned equal to the SQL literal by retention.test.mjs)

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: URL_ });
  await client.connect();
  await client.query('BEGIN');
  globalThis.__pgClient = client;
  globalThis.__lcSent = [];
  globalThis.__lcSendOk = true;
  const db = dataUrl(`export const db = { query: (t, p) => globalThis.__pgClient.query(t, p) };`);
  const resend = dataUrl(`export const sendEmail = async (i) => { globalThis.__lcSent.push(i); return { ok: globalThis.__lcSendOk }; };`);
  const tpl = (name) => dataUrl(`export const ${name} = (v) => ({ subject: 's', html: 'h', text: JSON.stringify(v) });`);
  const js = toJs('src/lib/emails/lifecycle.ts')
    .replace(/from ['"]next\/server['"]/g, `from '${dataUrl('export const after = () => {};')}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${db}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${dataUrl(toJs('src/lib/retention.ts'))}'`)
    .replace(/from ['"]\.\/resend['"]/g, `from '${resend}'`)
    .replace(/from ['"]\.\/templates\/song-ready['"]/g, `from '${tpl('renderSongReady')}'`)
    .replace(/from ['"]\.\/templates\/welcome-free['"]/g, `from '${tpl('renderWelcomeFree')}'`);
  lc = await import(dataUrl(js));
  ({ FREE_7D_CUTOVER: cutover } = await import(dataUrl(toJs('src/lib/retention.ts'))));
});

after(async () => {
  if (!client) return;
  await client.query('ROLLBACK');
  await client.end();
});

/** A user (auth.users + public.users) inside the rolled-back transaction. */
async function user({ email, createdAgo = '1 hour', deleted = false, paid = null } = {}) {
  const id = randomUUID();
  const addr = email ?? `test-lifecycle-${id}@example.com`;
  await client.query(
    `INSERT INTO auth.users (id, email, aud, role, encrypted_password, email_confirmed_at, created_at, updated_at)
     VALUES ($1, $2, 'authenticated', 'authenticated', 'x', now(), now(), now())`,
    [id, addr],
  );
  await client.query(`INSERT INTO public.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, addr]);
  await client.query(
    `UPDATE public.users SET created_at = now() - $2::interval, welcomed_at = NULL,
            deleted_at = CASE WHEN $3 THEN now() END WHERE id = $1`,
    [id, createdAgo, deleted],
  );
  if (paid) {
    await client.query(
      `INSERT INTO subscriptions (user_id, provider, provider_subscription_id, plan_code, status, current_period_start, current_period_end)
       VALUES ($1, 'stripe', $2, 'pro', $3, now() - interval '2 days', now() + interval '28 days')`,
      [id, 'sub_lc_' + randomUUID().slice(0, 12), paid],
    );
  }
  return id;
}

/** A job; `doneAgo` writes the uploading/completed event that marks when it finished. */
async function job(owner, { createdAgo = '10 minutes', status = 'done', demo = false, doneAgo = '5 minutes', updatedAgo = '5 minutes', claimed = false } = {}) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO jobs (id, youtube_url, loop_length_bars, client_ip_hash, status, user_id, is_demo,
                      created_at, updated_at, expires_at)
     VALUES ($1, 'https://www.youtube.com/watch?v=lifecycle01', 4, 'lifecycle-test', $2, $3, $4,
             now() - $5::interval, now() - $6::interval, now() - $5::interval + interval '24 hours')`,
    [id, status, owner, demo, createdAgo, updatedAgo],
  );
  // A song started without an account and claimed later (claim-jobs adds 1 µs): keeps its 24 h
  // on both sides of the FREE_7D_CUTOVER (lib/retention.ts).
  if (claimed) await client.query(`UPDATE jobs SET expires_at = expires_at + interval '1 microsecond' WHERE id = $1`, [id]);
  if (doneAgo) {
    await client.query(
      `INSERT INTO job_events (job_id, stage, phase, pct, created_at)
       VALUES ($1, 'uploading', 'completed', 100, now() - $2::interval)`,
      [id, doneAgo],
    );
  }
  return id;
}

const due = async (jobId) =>
  (await client.query(lc.SONG_READY_DUE_SQL, [jobId, lc.READY_SEND_WINDOW_MIN, lc.READY_EMAILS_PER_USER_PER_DAY, lc.READY_MIN_LIFE_LEFT_MIN])).rows;

test('ready: an ordinary Free song that just finished is due, with its email and retention', { skip }, async () => {
  const u = await user();
  const j = await job(u);
  const rows = await due(j);
  assert.equal(rows.length, 1);
  assert.match(rows[0].email, /^test-lifecycle-/);
  // Date-proof: 24 h before FREE_7D_CUTOVER, 7 days from it (an account-started Free song).
  const r = (await client.query(`SELECT created_at + interval '168 hours' AS w7, expires_at AS w24, created_at >= $2::timestamptz AS after FROM jobs WHERE id = $1`, [j, cutover])).rows[0];
  assert.equal(new Date(rows[0].retained_until).getTime(), new Date(r.after ? r.w7 : r.w24).getTime());
});

test('ready: due for a claimed 24 h song and for an account-started song, before and after the 7-day cutover', { skip }, async () => {
  const u = await user();
  const claimed = await job(u);
  await client.query(`UPDATE jobs SET expires_at = expires_at + interval '1 microsecond' WHERE id = $1`, [claimed]);
  assert.equal((await due(claimed)).length, 1, 'claimed song');
  assert.equal((await due(await job(u))).length, 1, 'account-started song');
});

test('ready: never for a demo song, an unfinished song, an anonymous song', { skip }, async () => {
  const u = await user();
  assert.equal((await due(await job(u, { demo: true }))).length, 0, 'demo');
  // The demo guard is load-bearing: nothing else in the rule stops a demo song (kept to 2099,
  // owned by a Free user), so without the guard the same row is due.
  const sqlNoDemoGuard = lc.SONG_READY_DUE_SQL.replace('AND jobs.is_demo IS NOT TRUE', 'AND true');
  assert.notEqual(sqlNoDemoGuard, lc.SONG_READY_DUE_SQL, 'sanity: the demo guard was found');
  const d = await job(u, { demo: true });
  const rows = (await client.query(sqlNoDemoGuard, [d, lc.READY_SEND_WINDOW_MIN, lc.READY_EMAILS_PER_USER_PER_DAY, lc.READY_MIN_LIFE_LEFT_MIN])).rows;
  assert.equal(rows.length, 1, 'demo, guard removed');
  assert.equal((await due(d)).length, 0, 'demo, guard in place');
  assert.equal((await due(await job(u, { status: 'separating', doneAgo: null }))).length, 0, 'not done');
  assert.equal((await due(await job(u, { status: 'failed', doneAgo: null }))).length, 0, 'failed');
  assert.equal((await due(await job(null))).length, 0, 'anonymous');
});

test('ready: never for a deleted account or a placeholder address', { skip }, async () => {
  assert.equal((await due(await job(await user({ deleted: true })))).length, 0, 'deleted');
  const ph = await user({ email: `${randomUUID()}@noemail.local` });
  assert.equal((await due(await job(ph))).length, 0, 'noemail.local');
});

test('ready: never for a song whose owner has a live paid plan (the email is for Free songs)', { skip }, async () => {
  assert.equal((await due(await job(await user({ paid: 'active' })))).length, 0);
  for (const plan of ['pro', 'studio']) {
    for (const status of ['active', 'trialing', 'past_due']) {
      const p = await user({ paid: status });
      await client.query('UPDATE subscriptions SET plan_code = $2 WHERE user_id = $1', [p, plan]);
      assert.equal((await due(await job(p))).length, 0, `${plan} ${status}`);
    }
  }
  // A canceled plan long gone does not extend: still a Free song.
  const c = await user({ paid: 'incomplete' });
  assert.equal((await due(await job(c))).length, 1);
});

test('ready: only inside the send window after finishing, and only with an hour of life left', { skip }, async () => {
  const u = await user();
  assert.equal((await due(await job(u, { doneAgo: `${lc.READY_SEND_WINDOW_MIN + 1} minutes`, createdAgo: '2 hours' }))).length, 0, 'finished too long ago');
  // A claimed song is a 24 h song on both sides of the cutover: 30 minutes of life left.
  assert.equal((await due(await job(u, { createdAgo: '23 hours 30 minutes', claimed: true }))).length, 0, 'about to be deleted');
  // No event (an old row): falls back to updated_at.
  assert.equal((await due(await job(u, { doneAgo: null, updatedAgo: '2 minutes' }))).length, 1, 'updated_at fallback, recent');
  assert.equal((await due(await job(u, { doneAgo: null, updatedAgo: '3 hours', createdAgo: '4 hours' }))).length, 0, 'updated_at fallback, old');
});

test('ready: at most 3 per user in any 24 h, whatever order the songs finish in', { skip }, async () => {
  assert.equal(lc.READY_EMAILS_PER_USER_PER_DAY, 3);
  const u = await user();
  // Four songs created 40, 30, 20, 10 minutes ago; all finished just now (the 4th first).
  const ids = [];
  for (const ago of ['40 minutes', '30 minutes', '20 minutes', '10 minutes']) ids.push(await job(u, { createdAgo: ago, doneAgo: '1 minute' }));
  const dueIds = [];
  for (const id of [...ids].reverse()) if ((await due(id)).length) dueIds.push(id);
  assert.deepEqual(new Set(dueIds), new Set(ids.slice(0, 3)), 'the 4th song of the day got an email');
  // A failed song still takes a slot (conservative), and songs older than 24 h do not.
  const v = await user();
  await job(v, { createdAgo: '30 hours', doneAgo: null, status: 'done' });
  await job(v, { createdAgo: '50 minutes', status: 'failed', doneAgo: null });
  await job(v, { createdAgo: '45 minutes', doneAgo: null, status: 'done', updatedAgo: '2 hours' });
  const third = await job(v, { createdAgo: '40 minutes', doneAgo: '1 minute' });
  const fourth = await job(v, { createdAgo: '30 minutes', doneAgo: '1 minute' });
  assert.equal((await due(third)).length, 1);
  assert.equal((await due(fourth)).length, 0);
});

test('welcome: claimed once per new Free account; never old, paid, deleted or placeholder', { skip }, async () => {
  const claim = async (id) => (await client.query(lc.WELCOME_FREE_CLAIM_SQL, [id, lc.WELCOME_FREE_MAX_AGE_DAYS])).rows;
  const fresh = await user();
  assert.equal((await claim(fresh)).length, 1);
  assert.equal((await claim(fresh)).length, 0, 'a second claim');
  assert.equal((await claim(await user({ createdAgo: `${lc.WELCOME_FREE_MAX_AGE_DAYS + 1} days` }))).length, 0, 'old account');
  assert.equal((await claim(await user({ paid: 'trialing' }))).length, 0, 'paid');
  assert.equal((await claim(await user({ paid: 'canceled' }))).length, 1, 'a canceled plan is Free again');
  assert.equal((await claim(await user({ deleted: true }))).length, 0, 'deleted');
  assert.equal((await claim(await user({ email: `${randomUUID()}@noemail.local` }))).length, 0, 'placeholder');
});

test('welcome: a failed send releases the claim; a later send succeeds once', { skip }, async () => {
  const u = await user();
  globalThis.__lcSent = [];
  globalThis.__lcSendOk = false;
  assert.equal(await lc.sendFreeWelcomeIfDue(u), false);
  const w = (await client.query('SELECT welcomed_at FROM users WHERE id = $1', [u])).rows[0].welcomed_at;
  assert.equal(w, null, 'the failed send left welcomed_at stamped');
  globalThis.__lcSendOk = true;
  assert.equal(await lc.sendFreeWelcomeIfDue(u), true);
  assert.equal(await lc.sendFreeWelcomeIfDue(u), false);
  assert.equal(globalThis.__lcSent.length, 2);
  assert.equal(globalThis.__lcSent[1].idempotencyKey, `welcome-free:${u}`);
});

test('welcome: every live paid status and both paid plans block the Free welcome', { skip }, async () => {
  // A savepoint, not BEGIN: the whole file already runs in one rolled-back transaction.
  await client.query('SAVEPOINT t');
  try {
    const claim = async (id) => (await client.query(lc.WELCOME_FREE_CLAIM_SQL, [id, lc.WELCOME_FREE_MAX_AGE_DAYS])).rows;
    for (const plan of ['pro', 'studio']) {
      for (const status of ['active', 'trialing', 'past_due']) {
        const u = await user({ paid: status });
        await client.query('UPDATE subscriptions SET plan_code = $2 WHERE user_id = $1', [u, plan]);
        assert.equal((await claim(u)).length, 0, `${plan} ${status}`);
      }
    }
  } finally { await client.query('ROLLBACK TO SAVEPOINT t'); }
});

test('ready: demo songs do not use up the daily cap', { skip }, async () => {
  // A savepoint, not BEGIN: the whole file already runs in one rolled-back transaction.
  await client.query('SAVEPOINT t');
  try {
    const u = await user();
    for (const ago of ['50 minutes', '45 minutes', '40 minutes']) await job(u, { createdAgo: ago, demo: true });
    assert.equal((await due(await job(u, { createdAgo: '10 minutes' }))).length, 1);
  } finally { await client.query('ROLLBACK TO SAVEPOINT t'); }
});
