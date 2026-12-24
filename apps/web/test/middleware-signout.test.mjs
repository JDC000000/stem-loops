// #534 — sign-out must not wait on the middleware's Supabase session refresh.
//
// The middleware ran an unbounded `supabase.auth.getUser()` on every matched path, sign-out
// included, before the route's own 7 s deadline (#514) started. A hung Supabase therefore held
// sign-out forever. The middleware now skips the refresh for exactly `/api/auth/signout` (and `/api/health`); every
// other path still refreshes, and the security headers are still stamped on sign-out.
//
// The CSRF (same-origin) check for sign-out lives in the route and is covered by
// account-actions.test.mjs ("signout: CSRF — …"); the middleware has none to keep.
//
// No real waits: a hung getUser is a promise that never settles, and "did middleware finish" is
// a race against setImmediate (every microtask the bypass needs has run by then).

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src/middleware.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const NEXT_SERVER = dataUrl(`
  class HeaderMap {
    constructor() { this.map = new Map(); }
    get(k) { return this.map.get(k.toLowerCase()) ?? null; }
    set(k, v) { this.map.set(k.toLowerCase(), v); }
  }
  class CookieJar {
    constructor() { this.store = new Map(); }
    getAll() { return [...this.store.entries()].map(([name, value]) => ({ name, value })); }
    set(name, value) { this.store.set(name, value); }
  }
  class NextResponseImpl {
    constructor() { this.headers = new HeaderMap(); this.cookies = new CookieJar(); }
    static next() { return new NextResponseImpl(); }
  }
  export const NextResponse = NextResponseImpl;
`);

// The Supabase stub reports to globalThis.__mw534 so each test sees exactly what was called.
const SSR = dataUrl(`
  export function createServerClient() {
    globalThis.__mw534.clients += 1;
    return {
      auth: {
        getUser: () => {
          globalThis.__mw534.getUser += 1;
          return globalThis.__mw534.hang
            ? new Promise(() => {})
            : Promise.resolve({ data: { user: null }, error: null });
        },
      },
    };
  }
`);

async function loadMiddleware() {
  const js = toJs(readFileSync(SRC, 'utf8'))
    .replace(/from ['"]next\/server['"]/g, `from '${NEXT_SERVER}'`)
    .replace(/from ['"]@supabase\/ssr['"]/g, `from '${SSR}'`);
  return await import(dataUrl(js) + '#' + Math.random());
}

function makeReq(path) {
  const cookies = new Map();
  return {
    nextUrl: new URL(`https://stem-loops.com${path}`),
    cookies: {
      getAll: () => [...cookies.entries()].map(([name, value]) => ({ name, value })),
      set: (name, value) => cookies.set(name, value),
    },
  };
}

const HUNG = Symbol('hung');
/** The middleware's result, or HUNG if it has not settled once pending microtasks have run. */
const settleOrHung = (p) => Promise.race([p, new Promise((r) => setImmediate(() => r(HUNG)))]);

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://proj.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
  globalThis.__mw534 = { clients: 0, getUser: 0, hang: false };
});

test('#534: the sign-out path makes no Supabase call and returns even when getUser hangs forever', async () => {
  globalThis.__mw534.hang = true;
  const mod = await loadMiddleware();
  assert.equal(mod.SIGNOUT_PATH, '/api/auth/signout');
  const res = await settleOrHung(mod.middleware(makeReq('/api/auth/signout')));
  assert.notEqual(res, HUNG, 'middleware must not wait on Supabase for sign-out');
  assert.equal(globalThis.__mw534.clients, 0, 'no Supabase client is built for sign-out');
  assert.equal(globalThis.__mw534.getUser, 0, 'getUser is not called for sign-out');
});

test('#534: sign-out still gets the CSP and every baseline security header', async () => {
  const mod = await loadMiddleware();
  const res = await mod.middleware(makeReq('/api/auth/signout'));
  assert.equal(res.headers.get('content-security-policy'), mod.buildCsp());
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin');
  assert.match(res.headers.get('permissions-policy') ?? '', /interest-cohort=\(\)/);
});

test('the uptime check makes no Supabase call, returns while getUser hangs, and keeps the security headers', async () => {
  globalThis.__mw534.hang = true;
  const mod = await loadMiddleware();
  assert.equal(mod.HEALTH_PATH, '/api/health');
  const res = await settleOrHung(mod.middleware(makeReq('/api/health')));
  assert.notEqual(res, HUNG, 'middleware must not wait on Supabase for the uptime check');
  assert.equal(globalThis.__mw534.clients, 0);
  assert.equal(res.headers.get('content-security-policy'), mod.buildCsp());
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('#534: every other path still refreshes via getUser (other /api/auth/* routes included)', async () => {
  const mod = await loadMiddleware();
  const paths = [
    '/',
    '/account',
    '/jobs/abc',
    '/api/auth/me',
    '/api/auth/callback',
    '/api/auth/signup',
    '/api/auth/signout-everywhere',
    '/api/auth/signoutx',
    '/api/auth/signout/extra',
    '/x/api/auth/signout',
    '/api/healthx',
    '/api/health/extra',
    '/x/api/health',
    '/api/billing/checkout',
  ];
  for (const p of paths) {
    globalThis.__mw534 = { clients: 0, getUser: 0, hang: false };
    const res = await mod.middleware(makeReq(p));
    assert.equal(globalThis.__mw534.getUser, 1, `${p} must still call getUser once`);
    assert.ok(res.headers.get('content-security-policy'), `${p} still gets the CSP`);
  }
});

test('#534: on any other path a hung getUser still holds the middleware (behaviour unchanged)', async () => {
  globalThis.__mw534.hang = true;
  const mod = await loadMiddleware();
  const res = await settleOrHung(mod.middleware(makeReq('/account')));
  assert.equal(res, HUNG, 'non-sign-out paths keep awaiting the refresh exactly as before');
  assert.equal(globalThis.__mw534.getUser, 1);
});
