// Founding-member offer (29B): migration 049 and the SQL the web sends, on REAL Postgres with
// every migration applied (the CI "Tests" job provides DATABASE_URL). Everything runs in ONE
// transaction that is rolled back. Without DATABASE_URL the file skips locally, and FAILS under
// CI so it cannot silently not run.
//
// Pinned: FOUNDING_INSERT_SQL writes one row per (provider, subscription) and a redelivery is a
// no-op; a missing users row gives user_id NULL (still counted, no FK error); deleting the
// account keeps the row with user_id NULL; readFoundingCount and userHasFoundingRedemption read
// it; the browser roles (anon, authenticated) can neither read nor write it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import pg from 'pg';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const js = ts.transpileModule(readFileSync(join(WEB, 'src/lib/billing/founding-offer.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;

const URL_ = process.env.DATABASE_URL;
if (!URL_ && process.env.CI) {
  test('founding_redemptions on real Postgres needs DATABASE_URL under CI', () => {
    assert.fail('DATABASE_URL is not set in CI: this real-Postgres check would not have run');
  });
}
const LOCAL = !!URL_ && /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
const skip = !URL_ ? 'DATABASE_URL not set (runs in CI "Tests")' : !LOCAL ? 'refusing a non-local DATABASE_URL' : false;

let client;
let F;
before(async () => {
  if (skip) return;
  F = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  client = new pg.Client({ connectionString: URL_ });
  await client.connect();
  await client.query('BEGIN');
});
after(async () => {
  if (!client) return;
  await client.query('ROLLBACK');
  await client.end();
});

async function freshUser() {
  const id = randomUUID();
  const email = `test-founding-${id}@example.com`;
  await client.query(
    `INSERT INTO auth.users (id, email, aud, role, encrypted_password, email_confirmed_at, created_at, updated_at)
     VALUES ($1, $2, 'authenticated', 'authenticated', 'x', now(), now(), now())`,
    [id, email],
  );
  await client.query(`INSERT INTO public.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, email]);
  return id;
}
const q = (text, params) => client.query(text, params);
const insert = (user, sub, coupon = 'founding100') => q(F.FOUNDING_INSERT_SQL, [user, 'stripe', sub, coupon]);

test('049: insert, redelivery no-op, count, per-user read', { skip }, async () => {
  const before0 = await F.readFoundingCount(q);
  assert.equal(typeof before0, 'number');
  const u = await freshUser();
  const sub = 'sub_found_' + randomUUID().slice(0, 12);
  assert.equal(await F.userHasFoundingRedemption(q, u), false);
  assert.equal((await insert(u, sub)).rowCount, 1);
  assert.equal((await insert(u, sub)).rowCount, 0, 'a Stripe redelivery is a no-op');
  assert.equal((await insert(u, sub, 'another')).rowCount, 0, 'one row per subscription, whatever the coupon');
  assert.equal(await F.readFoundingCount(q), before0 + 1);
  assert.equal(await F.userHasFoundingRedemption(q, u), true);
  const row = (await q(`SELECT user_id, provider, coupon_id, created_at FROM public.founding_redemptions WHERE provider_subscription_id = $1`, [sub])).rows[0];
  assert.equal(row.user_id, u);
  assert.equal(row.provider, 'stripe');
  assert.equal(row.coupon_id, 'founding100');
  assert.ok(row.created_at instanceof Date);
});

test('049: a missing users row -> user_id NULL, still counted, no FK error', { skip }, async () => {
  const c0 = await F.readFoundingCount(q);
  const ghost = randomUUID();
  assert.equal((await insert(ghost, 'sub_ghost_' + randomUUID().slice(0, 8))).rowCount, 1);
  assert.equal(await F.readFoundingCount(q), c0 + 1);
  assert.equal(await F.userHasFoundingRedemption(q, ghost), false);
});

test('049: deleting the account keeps the sale counted, anonymous (ON DELETE SET NULL)', { skip }, async () => {
  const u = await freshUser();
  const sub = 'sub_del_' + randomUUID().slice(0, 8);
  await insert(u, sub);
  const c0 = await F.readFoundingCount(q);
  await q('SAVEPOINT del');
  await q(`DELETE FROM public.users WHERE id = $1`, [u]);
  const row = (await q(`SELECT user_id FROM public.founding_redemptions WHERE provider_subscription_id = $1`, [sub])).rows[0];
  assert.equal(row.user_id, null);
  assert.equal(await F.readFoundingCount(q), c0);
  await q('ROLLBACK TO SAVEPOINT del');
});

test('049: RLS on, backend-only; the browser roles get nothing; the app role reads and inserts', { skip }, async () => {
  const rls = (await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.founding_redemptions'::regclass`)).rows[0];
  assert.equal(rls.relrowsecurity, true);
  for (const role of ['anon', 'authenticated']) {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const r = (await q(`SELECT has_table_privilege($1, 'public.founding_redemptions', $2) AS ok`, [role, priv])).rows[0];
      assert.equal(r.ok, false, `${role} ${priv}`);
    }
  }
  for (const priv of ['SELECT', 'INSERT']) {
    const r = (await q(`SELECT has_table_privilege('stemloops_app', 'public.founding_redemptions', $1) AS ok`, [priv])).rows[0];
    assert.equal(r.ok, true, `stemloops_app ${priv}`);
  }
  const pols = (await q(`SELECT policyname FROM pg_policies WHERE tablename = 'founding_redemptions' ORDER BY 1`)).rows.map((r) => r.policyname);
  assert.ok(pols.includes('stemloops_app_all'));
});
