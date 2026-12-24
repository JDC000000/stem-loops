// Auth helper contract test — V3 Phase 1a (TSD §2.1 / V3-U1).
//
// Goal: verify that `getUser()` returns the shape WE claim
// (`AuthenticatedUser = { user_id, email, display_name? }`), not the
// shape of the underlying Supabase `User` (which has ~20 fields:
// `app_metadata`, `aud`, `created_at`, `identities`, `phone`, ...).
// That contract is the whole point of `lib/auth/supabase.ts`: a stable
// surface downstream agents build against regardless of IdP.
//
// How it runs: this is `.mjs` and lives under `apps/web/test/` which is
// a `node --test` directory per `package.json`. We compile the TS source
// in-memory with the already-installed `typescript` dep (same pattern as
// sentry-guard.test.mjs), stubbing the `@supabase/ssr` import with a
// data-URL module, so no real Supabase client is constructed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src/lib/auth/supabase.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// Minimal stand-in for `createServerClient` — the real SDK's shape
// matters only in that `supabase.auth.getUser()` must return a
// `{ data: { user }, error }` object.
function stubSsrModule(userResult, claimsResult, userThrows = false) {
  const getUserBody = userThrows
    ? `async () => { throw new Error(${JSON.stringify(userThrows)}); }`
    : `async () => (${JSON.stringify(userResult)})`;
  return dataUrl(`
    export function createBrowserClient(_url, _key, _opts) { globalThis.__ssrBrowserOpts = _opts; return { __browser: true }; }
    export function createServerClient(_url, _key, _opts) {
      globalThis.__ssrOpts = _opts;
      return {
        auth: {
          getUser: ${getUserBody},
          getClaims: async (...args) => { globalThis.__claimsCalls = (globalThis.__claimsCalls ?? 0) + 1; globalThis.__claimsArgs = args; return (${JSON.stringify(claimsResult ?? null)}); },
        },
      };
    }
  `);
}

function stubNextHeadersModule() {
  return dataUrl(`
    export function cookies() {
      return {
        getAll() { return []; },
        set() {},
      };
    }
  `);
}

// Rewrite the TS source so imports resolve to our stubs (we're running
// outside Next, so `@supabase/ssr` and `next/headers` can't be loaded
// normally and we don't WANT them to be — that's the point of the mock).
async function loadAuthModule({ userResult, claimsResult, userThrows }) {
  let js = toJs(readFileSync(SRC, 'utf8'));
  const ssrStub = stubSsrModule(userResult, claimsResult, userThrows);
  const headersStub = stubNextHeadersModule();
  js = js
    .replace(/from ['"]@supabase\/ssr['"]/g, `from '${ssrStub}'`)
    // The server client lazy-imports `next/headers` via a template-like
    // `await import('next/headers')` — rewrite that string too.
    .replace(/import\(['"]next\/headers['"]\)/g, `import('${headersStub}')`);
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  // Cache-bust so each test gets a fresh module graph.
  return await import(dataUrl(js) + '#' + Math.random());
}

test('getUser() returns { user_id, email } when supabase returns a user with no display name metadata', async () => {
  const mod = await loadAuthModule({
    userResult: {
      data: {
        user: {
          id: '11111111-1111-1111-1111-111111111111',
          email: 'alice@example.com',
          user_metadata: {},
          app_metadata: { provider: 'email', secret_internal_field: 'leak-me-if-you-can' },
          aud: 'authenticated',
          created_at: '2026-11-03T00:00:00Z',
        },
      },
      error: null,
    },
  });
  const user = await mod.getUser();
  assert.deepEqual(user, {
    user_id: '11111111-1111-1111-1111-111111111111',
    email: 'alice@example.com',
  });
  // Contract: NO Supabase internals in the returned object.
  assert.equal(user.app_metadata, undefined);
  assert.equal(user.aud, undefined);
  assert.equal(user.created_at, undefined);
  assert.equal(user.identities, undefined);
  assert.equal(user.secret_internal_field, undefined);
});

test('getUser() picks display_name from user_metadata.name (Google OAuth shape)', async () => {
  const mod = await loadAuthModule({
    userResult: {
      data: {
        user: {
          id: '22222222-2222-2222-2222-222222222222',
          email: 'bob@example.com',
          user_metadata: { name: 'Bob Smith', avatar_url: 'https://cdn/example.png' },
        },
      },
      error: null,
    },
  });
  const user = await mod.getUser();
  assert.deepEqual(user, {
    user_id: '22222222-2222-2222-2222-222222222222',
    email: 'bob@example.com',
    display_name: 'Bob Smith',
  });
  // avatar_url and other metadata must not leak.
  assert.equal(user.avatar_url, undefined);
  assert.equal(user.user_metadata, undefined);
});

test('getUser() falls back to user_metadata.full_name when name is absent', async () => {
  const mod = await loadAuthModule({
    userResult: {
      data: {
        user: {
          id: '33333333-3333-3333-3333-333333333333',
          email: 'carol@example.com',
          user_metadata: { full_name: 'Carol Danvers' },
        },
      },
      error: null,
    },
  });
  const user = await mod.getUser();
  assert.equal(user.display_name, 'Carol Danvers');
});

test('getUser() returns null when supabase reports an auth error', async () => {
  const mod = await loadAuthModule({
    userResult: {
      data: { user: null },
      error: { name: 'AuthSessionMissingError', message: 'Auth session missing!' },
    },
  });
  const user = await mod.getUser();
  assert.equal(user, null);
});

test('getUser() returns null when supabase returns no user', async () => {
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
  });
  const user = await mod.getUser();
  assert.equal(user, null);
});

test('getUser() returns null when the user has no email (phone-only signup — unsupported in V3)', async () => {
  const mod = await loadAuthModule({
    userResult: {
      data: {
        user: {
          id: '44444444-4444-4444-4444-444444444444',
          email: null,
          phone: '+15555555555',
          user_metadata: {},
        },
      },
      error: null,
    },
  });
  const user = await mod.getUser();
  assert.equal(user, null);
});

test('createServerClient({ fetch }) hands that fetch to supabase-js as global.fetch; without it, none (#514)', async () => {
  const mod = await loadAuthModule({ userResult: { data: { user: null }, error: null } });
  const fetch = async () => new Response(null);
  await mod.createServerClient({ fetch });
  assert.equal(globalThis.__ssrOpts.global?.fetch, fetch);
  assert.equal(typeof globalThis.__ssrOpts.cookies.getAll, 'function', 'the cookie adapter is kept');
  await mod.createServerClient();
  assert.equal(globalThis.__ssrOpts.global, undefined);
});

test('session cookies are Secure in production only, in the server and the browser client', async () => {
  const mod = await loadAuthModule({ userResult: { data: { user: null }, error: null } });
  const env = process.env.NODE_ENV;
  try {
    for (const [value, secure] of [['production', true], ['development', false]]) {
      process.env.NODE_ENV = value;
      await mod.createServerClient();
      assert.deepEqual(globalThis.__ssrOpts.cookieOptions, { secure }, value);
      mod.createBrowserClient();
      assert.deepEqual(globalThis.__ssrBrowserOpts.cookieOptions, { secure }, value);
    }
  } finally {
    if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
  }
});

test('AuthenticatedUser type keeps the exported shape stable', async () => {
  // This is a type-side contract check. Read the types source and assert
  // the surface hasn't drifted — downstream agents are coding against
  // exactly these three fields.
  const typesSrc = readFileSync(join(WEB, 'src/lib/auth/types.ts'), 'utf8');
  assert.match(typesSrc, /user_id:\s*string/);
  assert.match(typesSrc, /email:\s*string/);
  assert.match(typesSrc, /display_name\?:\s*string/);
  // No Supabase imports leaked into the public types.
  assert.doesNotMatch(typesSrc, /@supabase/);
});

// #722: getVerifiedAuthClaims() reads `amr` from getClaims() (signature-verified), nothing else.
test('getVerifiedAuthClaims() returns the verified amr, untouched', async () => {
  const amr = [{ method: 'recovery', timestamp: 1_700_000_000 }];
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
    claimsResult: { data: { claims: { sub: 'u1', amr, user_metadata: { amr: 'forged' } }, header: {}, signature: 's' }, error: null },
  });
  globalThis.__claimsCalls = 0;
  assert.deepEqual(await mod.getVerifiedAuthClaims(), { amr });
  assert.equal(globalThis.__claimsCalls, 1);
  // Called bare: no token override and no allowExpired option.
  assert.deepEqual(globalThis.__claimsArgs, []);
});

test('getVerifiedAuthClaims() returns { amr: undefined } when the verified token has no amr (caller fails closed)', async () => {
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
    claimsResult: { data: { claims: { sub: 'u1', user_metadata: { amr: [{ method: 'recovery', timestamp: 1 }] } } }, error: null },
  });
  assert.deepEqual(await mod.getVerifiedAuthClaims(), { amr: undefined });
});

test('getVerifiedAuthClaims() returns null on a verification error, even if claims are present', async () => {
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
    claimsResult: { data: { claims: { amr: [{ method: 'recovery', timestamp: 1 }] } }, error: { message: 'invalid JWT' } },
  });
  assert.equal(await mod.getVerifiedAuthClaims(), null);
});

test('getVerifiedAuthClaims() returns null when there are no claims (signed out)', async () => {
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
    claimsResult: { data: null, error: null },
  });
  assert.equal(await mod.getVerifiedAuthClaims(), null);
});

test('getVerifiedAuthClaims() never reads amr from app_metadata or user_metadata', async () => {
  const fresh = [{ method: 'recovery', timestamp: 1_700_000_000 }];
  const mod = await loadAuthModule({
    userResult: { data: { user: null }, error: null },
    claimsResult: { data: { claims: { sub: 'u1', app_metadata: { amr: fresh }, user_metadata: { amr: fresh } } }, error: null },
  });
  assert.deepEqual(await mod.getVerifiedAuthClaims(), { amr: undefined });
});

// ─── lookupUser(): "no session" vs "Auth error" (#799) ──────────────────────

const A_USER = { id: '55555555-5555-4555-8555-555555555555', email: 'l@example.test', user_metadata: { full_name: 'Lee' } };

test('lookupUser() signed in: { status: "signed_in", user } with exactly the getUser() shape (#799)', async () => {
  const mod = await loadAuthModule({ userResult: { data: { user: A_USER }, error: null } });
  assert.deepEqual(await mod.lookupUser(), {
    status: 'signed_in',
    user: { user_id: A_USER.id, email: 'l@example.test', display_name: 'Lee' },
  });
  assert.deepEqual(await mod.getUser(), { user_id: A_USER.id, email: 'l@example.test', display_name: 'Lee' });
});

test('lookupUser() signed out: AuthSessionMissingError, no error + no user, or a user with no email (#799)', async () => {
  for (const userResult of [
    { data: { user: null }, error: { name: 'AuthSessionMissingError', message: 'Auth session missing!', status: 400 } },
    { data: { user: null }, error: null },
    { data: null, error: null },
    { data: { user: { ...A_USER, email: null } }, error: null },
    // RETRO877 note 2: `!email`, not `email === null` — an empty or missing email is not an identity.
    { data: { user: { ...A_USER, email: '' } }, error: null },
    { data: { user: { ...A_USER, email: undefined } }, error: null }, // JSON drops it: no email key at all
  ]) {
    const mod = await loadAuthModule({ userResult });
    assert.deepEqual(await mod.lookupUser(), { status: 'signed_out' }, JSON.stringify(userResult));
    assert.equal(await mod.getUser(), null);
  }
});

test('lookupUser() any OTHER returned error is "auth_error" (caller unknown), even with a user in data; getUser() stays null (#799)', async () => {
  for (const error of [
    { name: 'AuthApiError', message: 'Internal Server Error', status: 500, code: 'unexpected_failure' },
    { name: 'AuthRetryableFetchError', message: 'fetch failed', status: 0 },
    { name: 'AuthApiError', message: 'invalid JWT', status: 403, code: 'bad_jwt' },
    // RETRO877 note 1: the stale-cookie case. Same HTTP 400 as AuthSessionMissingError, other
    // name: classified by NAME, never by status.
    { name: 'AuthApiError', message: 'Invalid Refresh Token: Refresh Token Not Found', status: 400, code: 'refresh_token_not_found' },
    { name: 'AuthSessionMissingErrorX', message: 'not the missing-session error' },
    { name: 'authsessionmissingerror', message: 'case matters' },
    { message: 'no name at all' },
  ]) {
    for (const data of [{ user: null }, { user: A_USER }]) {
      const mod = await loadAuthModule({ userResult: { data, error } });
      assert.deepEqual(await mod.lookupUser(), { status: 'auth_error' }, `${error.name} ${data.user ? 'with' : 'no'} user`);
      assert.equal(await mod.getUser(), null);
    }
  }
});

test('lookupUser() / getUser(): a THROW from auth.getUser() propagates, it is not mapped to auth_error or null (RETRO877 note 3)', async () => {
  const mod = await loadAuthModule({ userThrows: 'boom' });
  await assert.rejects(mod.lookupUser(), /boom/);
  await assert.rejects(mod.getUser(), /boom/);
});
