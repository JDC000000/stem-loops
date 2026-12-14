// /admin gate in src/middleware.ts (PR #603 R2, security first).
//
// For anyone but the admin, every request under /admin is REWRITTEN to ADMIN_DENIED_PATH, a path
// with no route, so Next answers it exactly like any other missing path: document, `RSC: 1` and
// prefetch alike, with no admin stylesheet. The page module never runs for them. (The HTTP-level
// comparison against real missing paths is browser journey j14-admin-404.)
//
// The admin = the VERIFIED auth user from `auth.getUser()` whose auth email is CONFIRMED and on
// ADMIN_EMAILS. user_metadata (name, full_name, an "email" in it) is user-writable and never read.
//
// Loads the real middleware with only next/server and @supabase/ssr stubbed (the same way as
// middleware-signout.test.mjs). No network, no real waits.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src/middleware.ts');
const ADMIN = 'jon.admin@example.test';
const CONFIRMED = '2026-01-01T00:00:00Z';

const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const NEXT_SERVER = dataUrl(`
  class HeaderMap {
    constructor() { this.map = new Map(); }
    get(k) { return this.map.get(k.toLowerCase()) ?? null; }
    set(k, v) { this.map.set(k.toLowerCase(), v); }
  }
  class CookieJar {
    constructor() { this.store = new Map(); }
    getAll() { return [...this.store.values()]; }
    set(a, b, c) {
      const ck = typeof a === 'object' ? a : { name: a, value: b, ...(c ?? {}) };
      this.store.set(ck.name, ck);
    }
  }
  class NextResponseImpl {
    constructor(kind, init, to) {
      this.kind = kind; this.init = init; this.rewriteTo = to ?? null;
      this.headers = new HeaderMap(); this.cookies = new CookieJar();
    }
    static next(init) { return new NextResponseImpl('next', init); }
    static rewrite(to, init) { globalThis.__mw.rewrites.push(String(to)); return new NextResponseImpl('rewrite', init, String(to)); }
  }
  export const NextResponse = NextResponseImpl;
`);

const SSR = dataUrl(`
  export function createServerClient(_url, _key, { cookies }) {
    globalThis.__mw.clients += 1;
    return {
      auth: {
        getUser: async () => {
          globalThis.__mw.getUser += 1;
          if (globalThis.__mw.refresh) cookies.setAll([{ name: 'sb-127-auth-token', value: 'refreshed', options: { path: '/' } }]);
          if (globalThis.__mw.throws) throw new Error('supabase down');
          return globalThis.__mw.result ?? { data: { user: globalThis.__mw.user }, error: null };
        },
      },
    };
  }
`);

const js = toJs(readFileSync(SRC, 'utf8'))
  .replace(/from ['"]next\/server['"]/g, `from '${NEXT_SERVER}'`)
  .replace(/from ['"]@supabase\/ssr['"]/g, `from '${SSR}'`);
const mw = await import(dataUrl(js));

const graph = buildModuleGraph({ name: 'admin-kpi-middleware', entries: ['lib/admin/allowlist.ts'] });
const allow = await import(graph.url('lib/admin/allowlist.ts'));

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

const user = (email, extra = {}) => ({ id: 'u-1', email, email_confirmed_at: CONFIRMED, user_metadata: {}, ...extra });

const saved = {};
beforeEach(() => {
  for (const k of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'ADMIN_EMAILS']) saved[k] = process.env[k];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
  process.env.ADMIN_EMAILS = ADMIN;
  globalThis.__mw = { clients: 0, getUser: 0, throws: false, refresh: false, user: null, result: null, rewrites: [] };
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const DENIED = `https://stem-loops.com${mw.ADMIN_DENIED_PATH}`;

async function expectDenied(path = '/admin/kpi') {
  const res = await mw.middleware(makeReq(path));
  assert.equal(res.kind, 'rewrite', `${path} was not rewritten for a non-admin`);
  assert.equal(new URL(res.rewriteTo).pathname, mw.ADMIN_DENIED_PATH);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', 'security headers missing on the 404 rewrite');
  assert.ok(res.headers.get('content-security-policy'));
  return res;
}
async function expectPassed(path = '/admin/kpi') {
  const res = await mw.middleware(makeReq(path));
  assert.equal(res.kind, 'next', `${path} was rewritten for the admin`);
  assert.equal(globalThis.__mw.rewrites.length, 0);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  return res;
}

// ═══ who is denied ═══════════════════════════════════════════════════════════

test('signed out: every /admin path (the page, /admin itself, a missing one, deeper) is rewritten', async () => {
  for (const p of ['/admin/kpi', '/admin', '/admin/', '/admin/no-such-page', '/admin/kpi/x']) {
    globalThis.__mw.rewrites = [];
    await expectDenied(p);
    assert.deepEqual(globalThis.__mw.rewrites, [DENIED]);
  }
});

test('the rewrite keeps the query (an RSC fetch carries ?_rsc=) and replaces only the path', async () => {
  const res = await mw.middleware(makeReq('/admin/kpi?_rsc=abc12'));
  assert.equal(res.rewriteTo, `${DENIED}?_rsc=abc12`);
  assert.equal(res.init?.request?.nextUrl?.pathname, '/admin/kpi', 'the request (and its refreshed cookies) is handed on');
});

test('signed in, NOT on the allowlist: rewritten', async () => {
  globalThis.__mw.user = user('tester@example.test');
  await expectDenied();
});

test('SPOOF: a non-admin whose user_metadata (name, full_name, email) and display_name say the admin: rewritten', async () => {
  globalThis.__mw.user = user('tester@example.test', {
    display_name: ADMIN,
    user_metadata: { name: ADMIN, full_name: ADMIN, email: ADMIN, display_name: ADMIN },
    identities: [{ identity_data: { email: ADMIN } }],
  });
  await expectDenied();
});

test('UNCONFIRMED: the allowlisted email without email_confirmed_at is rewritten (null, missing, blank, not a string)', async () => {
  for (const confirmed of [null, undefined, '', '   ', 0, 1, true, {}]) {
    globalThis.__mw.user = user(ADMIN, { email_confirmed_at: confirmed, confirmed_at: CONFIRMED });
    await expectDenied();
  }
});

test('Supabase answering an error, or throwing, or its env missing: rewritten, never a pass', async () => {
  globalThis.__mw.result = { data: { user: user(ADMIN) }, error: { message: 'bad_jwt' } };
  await expectDenied();
  globalThis.__mw.result = null;
  globalThis.__mw.throws = true;
  await expectDenied();
  globalThis.__mw.throws = false;
  for (const k of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) {
    const v = process.env[k];
    delete process.env[k];
    globalThis.__mw.user = user(ADMIN);
    globalThis.__mw.clients = 0;
    await expectDenied();
    assert.equal(globalThis.__mw.clients, 0, 'no Supabase client without its env');
    process.env[k] = v;
  }
});

test('ADMIN_EMAILS unset, blank or address-free: the admin is rewritten too (fail closed, no throw)', async () => {
  globalThis.__mw.user = user(ADMIN);
  for (const v of [undefined, '', '  ', 'jon', '*', ',']) {
    if (v === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = v;
    await expectDenied();
  }
});

test('near-miss emails are not the admin (prefix, suffix, domain, substring)', async () => {
  for (const e of [`x${ADMIN}`, `${ADMIN}.evil`, 'admin@example.test', 'jon.admin@example', '']) {
    globalThis.__mw.user = user(e);
    await expectDenied();
  }
});

// ═══ the admin ═══════════════════════════════════════════════════════════════

test('the admin (verified, confirmed, listed) passes through, case- and space-insensitive, several addresses', async () => {
  globalThis.__mw.user = user(ADMIN);
  await expectPassed();
  process.env.ADMIN_EMAILS = ` other@example.test,\n JON.Admin@Example.TEST  third@example.test`;
  globalThis.__mw.user = user('  Jon.ADMIN@example.test ');
  await expectPassed();
  await expectPassed('/admin');
  await expectPassed('/admin/no-such-page'); // the admin sees the real 404 for a real missing path

  // Commas with no space (fable R8 B1): admin first, and admin last.
  for (const raw of [`${ADMIN},other@example.test`, `other@example.test,${ADMIN}`, `a@x.test,${ADMIN},b@x.test`]) {
    process.env.ADMIN_EMAILS = raw;
    await expectPassed();
  }
});

test('ADMIN_EMAILS is read per request, never at module load', async () => {
  globalThis.__mw.user = user('later@example.test');
  await expectDenied();
  process.env.ADMIN_EMAILS = 'later@example.test';
  globalThis.__mw.rewrites = [];
  await expectPassed();
});

test('a session refreshed during the check keeps its cookie on the rewrite (as on any other path)', async () => {
  globalThis.__mw.refresh = true;
  const res = await expectDenied();
  assert.equal(res.cookies.getAll().find((c) => c.name === 'sb-127-auth-token')?.value, 'refreshed');
});

// ═══ everything else is untouched ════════════════════════════════════════════

test('non-admin paths are never rewritten, signed out (/, /administrator, /adminx, /history, /api/admin)', async () => {
  for (const p of ['/', '/administrator', '/adminx', '/history', '/api/admin', '/jobs/admin']) {
    const res = await mw.middleware(makeReq(p));
    assert.equal(res.kind, 'next', p);
  }
  assert.deepEqual(globalThis.__mw.rewrites, []);
  assert.equal(mw.isAdminPath('/admin'), true);
  assert.equal(mw.isAdminPath('/admin/'), true);
  assert.equal(mw.isAdminPath('/admins'), false);
});

// #603 R8 (fable S1): Next's production router looks a path up again after decodeURIComponent,
// so encoded spellings of /admin/kpi must hit gate 1 as well, not only the page's gate 2.
const ENCODED_ADMIN = ['/%61dmin/kpi', '/admin%2Fkpi', '/%2Fadmin/kpi', '/%2561dmin/kpi', '/%2Fadmin%2Fkpi',
  '/%5Cadmin/kpi', '/%2e/admin/kpi', '/x/%2e%2e/admin/kpi', '/x/%2E%2E%2Fadmin', '/admin%5Ckpi', '/%61dmin',
  '/%252561dmin/kpi', '/%25252561dmin/kpi'];
test('encoded spellings of /admin (decoded, repeated, slashes squashed, dot segments applied): rewritten for a non-admin', async () => {
  for (const p of ENCODED_ADMIN) {
    assert.equal(mw.isAdminPath(p), true, p);
    globalThis.__mw.rewrites = [];
    globalThis.__mw.user = null;
    await expectDenied(p);
    globalThis.__mw.user = user('tester@example.test');
    await expectDenied(p);
  }
});
test('encoded spellings of /admin: the admin passes through (no rewrite)', async () => {
  globalThis.__mw.user = user(ADMIN);
  for (const p of ENCODED_ADMIN) await expectPassed(p);
});
// #824: a decoding that throws falls back to the ASCII escapes only, so a malformed path is gated
// only when it reads as /admin; any other malformed path gets Next's own answer, for everyone.
const MALFORMED_NON_ADMIN = ['/%E0', '/admin%E0', '/%E0%A4%A/admin', '/%E0%A4%A', '/x%', '/jobs/100%', '/jobs/%',
  '/demo/caf%E9', '/jobs/100%25', '/play/%2525', '/%zz/admin', '/x%2F%E0admin', '/%41dministrator%E0',
  '/%6A%6F%62%73/%31%30%30%' /* /jobs/100%: every ASCII escape decodes in ONE round */];
test('malformed escapes that do not read as /admin: not gated, passed through for a non-admin, never thrown', async () => {
  globalThis.__mw.user = null;
  for (const p of MALFORMED_NON_ADMIN) {
    assert.equal(mw.isAdminPath(p), false, p);
    assert.equal((await mw.middleware(makeReq(p))).kind, 'next', p);
  }
  globalThis.__mw.user = user('tester@example.test');
  for (const p of MALFORMED_NON_ADMIN) assert.equal((await mw.middleware(makeReq(p))).kind, 'next', p);
  assert.deepEqual(globalThis.__mw.rewrites, []);
});
const MALFORMED_ADMIN = ['/admin/100%25', '/admin/%', '/admin/%E0%A4%A', '/%61dmin/%', '/%61dmin/kpi/%E0',
  '/%2561dmin/%E0', '/admin%2F%', '/%2Fadmin/kpi%', '/%E0/%2e%2e/admin', '/%E0/../%61dmin/kpi', '/%41DMIN/%E9',
  '/%252561dmin/%E0'];
test('malformed escapes next to an /admin spelling (raw, encoded, nested, dot segments, any case): rewritten for a non-admin', async () => {
  for (const p of MALFORMED_ADMIN) {
    assert.equal(mw.isAdminPath(p), true, p);
    globalThis.__mw.rewrites = [];
    globalThis.__mw.user = null;
    await expectDenied(p);
    globalThis.__mw.user = user('tester@example.test');
    await expectDenied(p);
  }
  // A malformed tail alone never turns a non-admin reading into an admin one.
  assert.equal(mw.isAdminPath('/admin%'), false, 'reads as /admin%: not the /admin segment');
  assert.equal(mw.isAdminPath('/%2561dmin%'), false, 'reads as /admin%');
});
test('malformed escapes: the admin passes through to Next (no rewrite)', async () => {
  globalThis.__mw.user = user(ADMIN);
  for (const p of [...MALFORMED_ADMIN, ...MALFORMED_NON_ADMIN]) await expectPassed(p);
});
test('the ASCII fallback decodes only %00-%7F: non-ASCII escapes are left alone, never read as letters', () => {
  // %C1 would be 'A' in Latin-1; %E1 'a'. Neither may decode on the fallback.
  for (const p of ['/%C1dmin/%E0', '/%E1dmin/%E0', '/%61%E0dmin', '/%80dmin/%E0']) assert.equal(mw.isAdminPath(p), false, p);
  // The fallback still counts against the round cap: past it, denied.
  assert.equal(mw.isAdminPath('/%25252525252561bc%E0'), true, '6 levels with a malformed tail: past the cap');
  assert.equal(mw.isAdminPath('/%252561bc%E0'), false, '3 levels with a malformed tail: reads /abc%E0');
  // 4 levels down to '/%E0' (the cap's last round): the fallback finds nothing to decode, so the
  // path is settled, not still changing. A fallback that decoded %E0 as Latin-1 'à' would hit the cap.
  assert.equal(mw.isAdminPath('/%25252525E0'), false, '4 levels to /%E0, then unchanged');
});

// #824: case spellings. Next 14.2 matches routes case-sensitively, Vercel's edge router is not
// pinned here, so gate 1 takes every case spelling (a non-admin gets a 404 either way).
const CASE_ADMIN = ['/Admin', '/Admin/kpi', '/ADMIN', '/ADMIN/KPI', '/aDmIn/kpi', '/%41dmin/kpi', '/%41DMIN',
  '/%2541dmin/kpi', '/Admin%2Fkpi', '/x/%2e%2e/ADMIN', '/%5CAdmin/kpi', '/admin/KPI'];
test('case spellings of /admin (raw and encoded): rewritten for a non-admin, passed for the admin', async () => {
  for (const p of CASE_ADMIN) {
    assert.equal(mw.isAdminPath(p), true, p);
    globalThis.__mw.rewrites = [];
    globalThis.__mw.user = null;
    await expectDenied(p);
    globalThis.__mw.user = user('tester@example.test');
    await expectDenied(p);
  }
  globalThis.__mw.rewrites = [];
  globalThis.__mw.user = user(ADMIN);
  for (const p of CASE_ADMIN) await expectPassed(p);
  for (const p of ['/Administrator', '/ADMINS', '/%41dminx/kpi', '/jobs/Admin']) assert.equal(mw.isAdminPath(p), false, p);
});
test('encoded non-admin paths stay untouched (decoded readings that are not /admin)', async () => {
  for (const p of ['/%61dministrator', '/x%2Fadmin', '/jobs/%2e%2e', '/%2e%2e/%2e%2e/history', '/admins%2Fkpi', '/%2Fadminx']) {
    assert.equal(mw.isAdminPath(p), false, p);
    assert.equal((await mw.middleware(makeReq(p))).kind, 'next', p);
  }
  assert.deepEqual(globalThis.__mw.rewrites, []);
  // Direct inputs the URL parser never hands over, for the squash itself.
  assert.equal(mw.isAdminPath('//admin'), true);
  assert.equal(mw.isAdminPath('/admin/..'), false, "'..' is applied: this reads as /");
  assert.equal(mw.isAdminPath('/../admin'), true, "'..' never climbs above /");
  assert.equal(mw.isAdminPath('/x/./../admin/kpi'), true);
  assert.equal(mw.isAdminPath('\\admin\\kpi'), true);
  // '..' drops ONE segment, not all of them (#603 R2, fable B2).
  assert.equal(mw.isAdminPath('/a/b/../admin'), false, 'reads as /a/admin');
  assert.equal(mw.isAdminPath('/%61dmin/x%2F..'), true, 'reads as /admin');
});

// #603 R2 (fable perf note): at most ADMIN_DECODE_ROUNDS decodings; a path still changing after
// that is denied. Levels of %25 nesting: '%61' is 1, '%2561' is 2, ... (each level = one decoding).
const nested = (levels, tail) => '/%' + '25'.repeat(levels - 1) + tail;
test('decode rounds are capped at 4: deeper nesting is denied, never cleared', async () => {
  assert.equal(mw.ADMIN_DECODE_ROUNDS, 4);
  assert.equal(nested(4, '61dmin/kpi'), '/%25252561dmin/kpi');
  assert.equal(mw.isAdminPath(nested(4, '61dmin/kpi')), true, '4 levels: decoded to /admin/kpi');
  assert.equal(mw.isAdminPath(nested(5, '61dmin/kpi')), true, '5 levels: past the cap, denied');
  // Non-admin targets tell the cap apart from decoding on: 4 levels decode to /Abc (cleared) ...
  assert.equal(mw.isAdminPath(nested(4, '41bc')), false, '4 levels, not admin');
  assert.equal(mw.isAdminPath(nested(3, '41bc')), false, '3 levels, not admin');
  // ... 5 levels still change after round 4, so they are denied even though they read /Abc.
  assert.equal(mw.isAdminPath(nested(5, '41bc')), true, '5 levels: past the cap, denied');
  globalThis.__mw.rewrites = [];
  globalThis.__mw.user = null;
  await expectDenied(nested(5, '41bc'));
  assert.equal((await mw.middleware(makeReq(nested(4, '41bc')))).kind, 'next');
});
test('a long hostile path costs at most 5 decodings (no wall clock: decodeURIComponent is counted)', () => {
  const real = globalThis.decodeURIComponent;
  let calls = 0;
  globalThis.decodeURIComponent = (s) => { calls += 1; return real(s); };
  try {
    assert.equal(mw.isAdminPath(nested(20000, '41bc')), true);
    assert.equal(calls, mw.ADMIN_DECODE_ROUNDS + 1);
    calls = 0;
    assert.equal(mw.isAdminPath('/jobs/' + 'a/'.repeat(20000)), false);
    assert.equal(calls, 1, 'an unencoded path: one decoding, unchanged');
  } finally {
    globalThis.decodeURIComponent = real;
  }
});

test('ADMIN_DENIED_PATH has no route: no page or route under src/app answers it, and it is outside /admin', () => {
  assert.match(mw.ADMIN_DENIED_PATH, /^\/_[a-z-]+$/, 'one private-looking segment');
  assert.equal(mw.isAdminPath(mw.ADMIN_DENIED_PATH), false);
  const seg = mw.ADMIN_DENIED_PATH.slice(1);
  // Every routable file -> its URL segments (route groups dropped); dynamic segments match anything.
  const APP = join(WEB, 'src/app');
  const routes = [];
  const walk = (dir, segs) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name.startsWith('_')) continue; // private folder: not routable
        walk(p, /^\(.*\)$/.test(name) || name.startsWith('@') ? segs : [...segs, name]);
      } else if (/^(page|route)\.(tsx?|jsx?|mjs)$/.test(name)) routes.push(segs);
    }
  };
  walk(APP, []);
  assert.ok(routes.length > 10, 'walked the app');
  const hits = routes.filter((r) => (r.length === 1 && (r[0] === seg || r[0].startsWith('['))) || (r.length >= 1 && r[0].startsWith('[[...')));
  assert.deepEqual(hits, [], `a route answers ${mw.ADMIN_DENIED_PATH}`);
});

// ═══ the import-free copy matches lib/admin/allowlist.ts ═════════════════════

test('drift: middleware adminSessionAllowed === allowlist isAdminAuthUser over a matrix', () => {
  // raw = undefined means "ADMIN_EMAILS unset" in both (the allowlist's default reads the env).
  delete process.env.ADMIN_EMAILS;
  const emails = [ADMIN, 'JON.ADMIN@EXAMPLE.TEST', ` ${ADMIN} `, 'other@example.test', 'jon', '', null, undefined, 42, [ADMIN]];
  const confirmed = [CONFIRMED, null, undefined, '', ' ', 0, true];
  // Comma-only lists (no space: the usual way to write the variable), admin first and last (fable R8 B1).
  const raws = [ADMIN, `x@y.test, ${ADMIN.toUpperCase()}`, `${ADMIN}\tz@z.test`, `z@z.test,${ADMIN}`, `${ADMIN},z@z.test`, 'jon', '*', '', '  ', undefined, ',,'];
  let n = 0;
  for (const e of emails) for (const c of confirmed) for (const r of raws) {
    const u = { email: e, email_confirmed_at: c, user_metadata: { name: ADMIN } };
    assert.equal(mw.adminSessionAllowed(u, r), allow.isAdminAuthUser(u, r), JSON.stringify([e, c, r]));
    n++;
  }
  for (const u of [null, undefined, false, 0, '']) {
    assert.equal(mw.adminSessionAllowed(u, ADMIN), false);
    assert.equal(allow.isAdminAuthUser(u, ADMIN), false);
  }
  // The 'jon'/'jon' row: a token without "@" is never an address, in both copies.
  assert.equal(mw.adminSessionAllowed({ email: 'jon', email_confirmed_at: CONFIRMED }, 'jon'), false);
  assert.ok(n > 500);
});
