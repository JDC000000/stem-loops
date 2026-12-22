// Sign-up source (29B, migration 050): the pure shape rules, the route contract, the browser
// capture, the layout mount, the privacy line and the migration text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(WEB, '..', '..');
const read = (rel) => readFileSync(join(WEB, rel), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const LIB_URL = dataUrl(toJs(read('src/lib/signup-source.ts')));
const lib = await import(LIB_URL);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-22T18:00:00Z');

// ------------------------------------------------------------------ pure rules

test('sourceFromLanding: utm tags win, then ?ref=, then an external referrer, then direct', () => {
  const L = lib.sourceFromLanding;
  assert.equal(L('?utm_source=Instagram&utm_medium=social&utm_campaign=xmas-26', null, 'stem-loops.com'), 'utm:instagram/social/xmas-26');
  assert.equal(L('?utm_source=reddit', 'https://www.google.com/', 'stem-loops.com'), 'utm:reddit/-/-');
  assert.equal(L('?utm_campaign=x', null, 'stem-loops.com'), 'utm:-/-/x');
  assert.equal(L('?ref=JonSMS', 'https://t.co/', 'stem-loops.com'), 'ref:jonsms');
  assert.equal(L('', 'https://www.google.com/search?q=stems', 'stem-loops.com'), 'site:google.com');
  assert.equal(L('', 'https://l.instagram.com/', 'stem-loops.com'), 'site:l.instagram.com');
  assert.equal(L('', null, 'stem-loops.com'), 'direct');
  assert.equal(L('?q=1', '', 'stem-loops.com'), 'direct');
});

test('sourceFromLanding: our own site, junk tags and junk referrers never leak through', () => {
  const L = lib.sourceFromLanding;
  assert.equal(L('', 'https://stem-loops.com/pricing', 'stem-loops.com'), 'direct', 'own origin');
  assert.equal(L('', 'https://www.stem-loops.com/', 'stem-loops.com'), 'direct', 'own www');
  assert.equal(L('', 'https://preview.stem-loops.com/', 'stem-loops.com'), 'direct', 'own subdomain');
  assert.equal(L('', 'not a url', 'stem-loops.com'), 'direct');
  assert.equal(L('', 'http://localhost:3000/', 'stem-loops.com'), 'direct', 'single-label host');
  assert.equal(L('', 'http://10.0.0.1/', 'stem-loops.com'), 'site:10.0.0.1', 'a dotted host is only a host name');
  assert.equal(L('?utm_source=a%20b@c.com', null, 'stem-loops.com'), 'direct', 'an email-ish tag is dropped, not escaped');
  assert.equal(L(`?utm_source=${'a'.repeat(41)}`, null, 'stem-loops.com'), 'direct', 'tag over 40 dropped');
  assert.equal(L(`?utm_source=${'a'.repeat(40)}`, null, 'stem-loops.com'), `utm:${'a'.repeat(40)}/-/-`, '40 kept');
  assert.equal(L('?ref=../../etc', null, 'stem-loops.com'), 'direct');
  const out = L('?utm_source=x', 'https://evil.com/path?email=a@b.co', 'stem-loops.com');
  assert.ok(!out.includes('/path') && !out.includes('@'), 'never a path or query');
});

test('parseStoredSource: only the closed shape, at most 200 chars', () => {
  const P = lib.parseStoredSource;
  for (const ok of ['direct', 'utm:a/b/c', 'utm:-/-/x', 'ref:jon', 'site:google.com', 'site:l.instagram.com']) assert.equal(P(ok), ok, ok);
  for (const bad of [null, 1, {}, '', 'Direct', 'utm:a/b', 'utm:a/b/c/d', 'utm:A/b/c', 'ref:', 'site:google', 'site:http://x.com', 'site:x.com/path', 'direct ', 'email:a@b.co', `ref:${'a'.repeat(41)}`]) {
    assert.equal(P(bad), null, JSON.stringify(bad));
  }
  assert.equal(P(`site:${'a.'.repeat(100)}com`), null, 'over 200');
  assert.equal(lib.SIGNUP_SOURCE_MAX_LEN, 200, 'same cap as the migration CHECK');
});

test('readTouch / nextTouch: first touch wins for 30 days, direct is upgraded only by a tagged link', () => {
  const R = lib.readTouch;
  const N = lib.nextTouch;
  const enc = (o) => JSON.stringify(o);
  assert.deepEqual(R(enc({ source: 'ref:jon', at: NOW - DAY }), NOW), { source: 'ref:jon', at: NOW - DAY });
  assert.equal(R(enc({ source: 'ref:jon', at: NOW - 31 * DAY }), NOW), null, 'expired');
  assert.deepEqual(R(enc({ source: 'ref:jon', at: NOW - 30 * DAY }), NOW), { source: 'ref:jon', at: NOW - 30 * DAY }, 'exactly 30 days kept');
  assert.equal(R(enc({ source: 'ref:jon', at: NOW + 1 }), NOW), null, 'future');
  assert.equal(R(enc({ source: 'evil', at: NOW }), NOW), null, 'bad shape');
  assert.equal(R(enc({ source: 'direct' }), NOW), null, 'no time');
  assert.equal(R('{', NOW), null);
  assert.equal(R(null, NOW), null);
  assert.equal(lib.SIGNUP_SOURCE_TTL_MS, 30 * DAY);

  assert.deepEqual(N(null, 'direct', NOW), { source: 'direct', at: NOW });
  assert.equal(N({ source: 'ref:jon', at: 1 }, 'site:google.com', NOW), null, 'first real touch kept');
  assert.equal(N({ source: 'ref:jon', at: 1 }, 'direct', NOW), null);
  assert.equal(N({ source: 'direct', at: 1 }, 'site:google.com', NOW), null, 'a bare referrer never upgrades (sign-in hop)');
  assert.deepEqual(N({ source: 'direct', at: 1 }, 'ref:jon', NOW), { source: 'ref:jon', at: NOW });
  assert.deepEqual(N({ source: 'direct', at: 1 }, 'utm:x/-/-', NOW), { source: 'utm:x/-/-', at: NOW });
  assert.equal(N({ source: 'direct', at: 1 }, 'direct', NOW), null);
  assert.equal(N({ source: 'ref:jon', at: 1 }, 'utm:x/-/-', NOW), null, 'a later tagged link never replaces a real first touch');
  assert.equal(N({ source: 'site:google.com', at: 1 }, 'ref:jon', NOW), null, 'nor a referrer first touch');
});

// ------------------------------------------------------------------ route

const ROUTE = read('src/app/api/users/me/signup-source/route.ts');

async function loadRoute({ user, dbError = null }) {
  const auth = dataUrl(`export const getUser = async () => (${JSON.stringify(user)});`);
  const dbs = dataUrl(`
    globalThis.__ssCalls = [];
    const err = ${JSON.stringify(dbError)};
    export const db = { query: async (text, params) => {
      globalThis.__ssCalls.push({ text, params });
      if (err) { const e = new Error(err.message); e.code = err.code; throw e; }
      return { rows: [], rowCount: 1 };
    } };`);
  const next = dataUrl(`
    export class NextResponse {
      constructor(body, init = {}) { this.status = init.status ?? 200; this.body = body; }
      static json(body, init = {}) { return { status: init.status ?? 200, body }; }
    }`);
  const js = toJs(ROUTE)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${auth}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbs}'`)
    .replace(/from ['"]@\/lib\/signup-source['"]/g, `from '${LIB_URL}'`)
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${next}'`);
  return await import(dataUrl(js) + '#' + Math.random());
}
const USER = { user_id: '11111111-1111-1111-1111-111111111111', email: 'a@b.co' };
const req = (body, headers = sameOriginHeaders()) => ({
  headers,
  json: async () => {
    if (body === undefined) throw new SyntaxError('bad json');
    return body;
  },
});

test('route: cross-origin 403 and signed-out 401 touch no database', async () => {
  const mod = await loadRoute({ user: USER });
  const res = await mod.POST(req({ source: 'direct' }, new Map([['origin', 'https://evil.com'], ['host', 'stem-loops.com']])));
  assert.equal(res.status, 403);
  assert.equal(globalThis.__ssCalls.length, 0);
  const anon = await loadRoute({ user: null });
  const r2 = await anon.POST(req({ source: 'direct' }));
  assert.equal(r2.status, 401);
  assert.equal(globalThis.__ssCalls.length, 0);
});

test('route: anything but the closed shape is 400 and writes nothing', async () => {
  for (const body of [undefined, null, [], 'direct', {}, { source: 'evil' }, { source: 'site:x.com/path' }, { source: 5 }]) {
    const mod = await loadRoute({ user: USER });
    const res = await mod.POST(req(body));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, 'SIGNUP_SOURCE_INVALID');
    assert.equal(globalThis.__ssCalls.length, 0);
  }
});

test('route: a valid source is written once, for a new account only, by the session user', async () => {
  const mod = await loadRoute({ user: USER });
  const res = await mod.POST(req({ source: 'utm:instagram/social/xmas', user_id: 'someone-else' }));
  assert.equal(res.status, 204);
  assert.equal(globalThis.__ssCalls.length, 1);
  const { text, params } = globalThis.__ssCalls[0];
  assert.deepEqual(params, [USER.user_id, 'utm:instagram/social/xmas'], 'the session user, never the body');
  assert.match(text, /UPDATE public\.users SET signup_source = \$2, signup_source_at = now\(\)/);
  assert.match(text, /WHERE id = \$1 AND signup_source IS NULL AND created_at > now\(\) - interval '7 days'$/);
});

test('route: 050 not applied yet (42703) is 204 silently; any other DB error is 500', async () => {
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a);
  try {
    const m1 = await loadRoute({ user: USER, dbError: { code: '42703', message: 'column "signup_source" does not exist' } });
    assert.equal((await m1.POST(req({ source: 'direct' }))).status, 204);
    assert.equal(errs.length, 0, 'not logged');
    const m2 = await loadRoute({ user: USER, dbError: { code: '57014', message: 'timeout' } });
    const r2 = await m2.POST(req({ source: 'direct' }));
    assert.equal(r2.status, 500);
    assert.deepEqual(r2.body, { error: 'Not stored.', code: 'SIGNUP_SOURCE_FAILED' }, 'never the database message');
    assert.equal(errs.length, 1);
  } finally {
    console.error = orig;
  }
});

test('route: only Next.js route exports (next build rejects any other)', () => {
  assert.deepEqual([...ROUTE.matchAll(/^export (?:async function|const|function|let) (\w+)/gm)].map((m) => m[1]).sort(), ['POST', 'dynamic', 'runtime']);
});

// ------------------------------------------------------------------ browser capture

const CAPTURE = read('src/components/SignupSourceCapture.tsx');

function captureModule(pathname, signedIn) {
  const react = dataUrl(`export const useEffect = (fn) => { globalThis.__ssEffect = fn; };`);
  const nav = dataUrl(`export const usePathname = () => ${JSON.stringify(pathname)};`);
  const hint = dataUrl(`export const mayBeSignedIn = () => ${JSON.stringify(signedIn)};`);
  return ts
    .transpileModule(CAPTURE, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
    .outputText.replace(/from ['"]react['"]/g, `from '${react}'`)
    .replace(/from ['"]next\/navigation['"]/g, `from '${nav}'`)
    .replace(/from ['"]@\/lib\/session-hint['"]/g, `from '${hint}'`)
    .replace(/from ['"]@\/lib\/signup-source['"]/g, `from '${LIB_URL}'`);
}

async function runCapture({ pathname, search = '', referrer = '', stored = null, status = 204, fetchThrows = false, signedIn = true, extra = [], store: given }) {
  const store = given ?? new Map([...(stored == null ? [] : [['sl_src', stored]]), ...extra]);
  const calls = [];
  let effect;
  const js = captureModule(pathname, signedIn);
  const mod = await import(dataUrl(js) + '#' + Math.random());
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
    location: { search, hostname: 'stem-loops.com' },
  };
  globalThis.document = { referrer };
  const origFetch = globalThis.fetch;
  let done;
  const settled = new Promise((r) => (done = r));
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (fetchThrows) {
      setTimeout(done, 0);
      throw new Error('offline');
    }
    setTimeout(done, 0);
    return { status };
  };
  try {
    assert.equal(mod.default(), null, 'renders nothing');
    effect = globalThis.__ssEffect;
    effect();
    if (calls.length) await settled;
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.window;
    delete globalThis.document;
  }
  return { store, calls };
}

test('capture: a signed-out landing stores the first touch and sends nothing', async () => {
  const { store, calls } = await runCapture({ pathname: '/', search: '?utm_source=instagram&utm_medium=social', signedIn: false });
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(store.get('sl_src')).source, 'utm:instagram/social/-');
});

test('capture: once signed in (any page) it posts the stored first touch, then forgets it', async () => {
  const stored = JSON.stringify({ source: 'ref:jonsms', at: Date.now() - DAY });
  const { store, calls } = await runCapture({ pathname: '/history', referrer: 'https://google.com/', stored });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/users/me/signup-source');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.deepEqual(calls[0].init.headers, { 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(calls[0].init.body), { source: 'ref:jonsms' }, 'first touch, not the later referrer');
  assert.equal(store.has('sl_src'), false);
  assert.equal(store.get('sl_src_sent'), '1');
});

test('capture: a 401, a 5xx or a network error keeps the source for the next try; a 400 drops it', async () => {
  const stored = JSON.stringify({ source: 'site:reddit.com', at: Date.now() - DAY });
  for (const [opts, kept] of [[{ status: 401 }, true], [{ status: 500 }, true], [{ status: 503 }, true], [{ fetchThrows: true }, true], [{ status: 400 }, false], [{ status: 204 }, false]]) {
    const { store, calls } = await runCapture({ pathname: '/account', stored, ...opts });
    assert.equal(calls.length, 1);
    assert.equal(store.has('sl_src'), kept, JSON.stringify(opts));
    assert.equal(store.has('sl_src_sent'), !kept, JSON.stringify(opts));
  }
});

test('capture: no cookie, and a storage failure never throws into the page', async () => {
  assert.doesNotMatch(CAPTURE.replace(/\/\/[^\n]*/g, ''), /document\.cookie/);
  const js = captureModule('/history', true);
  const mod = await import(dataUrl(js) + '#' + Math.random());
  globalThis.window = { get localStorage() { throw new Error('SecurityError'); }, location: { search: '', hostname: 'stem-loops.com' } };
  globalThis.document = { referrer: '' };
  try {
    mod.default();
    assert.doesNotThrow(() => globalThis.__ssEffect());
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

// ------------------------------------------------------------------ mount, privacy, migration

test('root layout mounts <SignupSourceCapture /> once', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /import SignupSourceCapture from '@\/components\/SignupSourceCapture';/);
  assert.equal((layout.match(/<SignupSourceCapture \/>/g) || []).length, 1);
});

test('migration 050 adds the two nullable columns and the 200-char CHECK, and the down file undoes it', () => {
  const up = readFileSync(join(REPO, 'apps/worker/migrations/050_v3_users_signup_source.sql'), 'utf8');
  const code = up.replace(/--[^\n]*/g, '');
  assert.match(code, /ALTER TABLE public\.users ADD COLUMN IF NOT EXISTS signup_source text;/);
  assert.match(code, /ALTER TABLE public\.users ADD COLUMN IF NOT EXISTS signup_source_at timestamptz;/);
  assert.match(code, /CHECK \(char_length\(signup_source\) <= 200\)/);
  assert.doesNotMatch(code, /NOT NULL|DEFAULT|GRANT|POLICY|UPDATE /i, 'no backfill, no grant change');
  const down = readFileSync(join(REPO, 'apps/worker/migrations/down/050_v3_users_signup_source_down.sql'), 'utf8');
  assert.match(down, /DROP COLUMN IF EXISTS signup_source;/);
  assert.match(down, /DROP COLUMN IF EXISTS signup_source_at;/);
  assert.match(down, /DELETE FROM public\._migrations WHERE filename = '050_v3_users_signup_source\.sql';/);
});

test('capture: after a final answer this browser never posts again, on any page', async () => {
  const stored = JSON.stringify({ source: 'ref:jon', at: Date.now() - DAY });
  const a = await runCapture({ pathname: '/history', stored });
  assert.equal(a.calls.length, 1);
  for (const p of ['/sets', '/account', '/history']) {
    const b = await runCapture({ pathname: p, store: a.store });
    assert.equal(b.calls.length, 0, p);
    assert.equal(b.store.has('sl_src'), false, `${p}: nothing new is stored either`);
  }
});

test('capture: signed out (no session cookie) it never posts, on any page', async () => {
  const stored = JSON.stringify({ source: 'ref:jon', at: Date.now() - DAY });
  for (const p of ['/history', '/sets', '/account', '/']) {
    const r = await runCapture({ pathname: p, stored, signedIn: false });
    assert.equal(r.calls.length, 0, p);
    assert.equal(r.store.has('sl_src'), true, p);
  }
});

test('capture: a sign-in return (/jobs/<id>, /pricing) posts too', async () => {
  const stored = JSON.stringify({ source: 'ref:jon', at: Date.now() - DAY });
  for (const p of ['/jobs/11111111-1111-1111-1111-111111111111', '/pricing']) {
    assert.equal((await runCapture({ pathname: p, stored })).calls.length, 1, p);
  }
});

test('capture: the sign-in hop never replaces direct (Google, webmail, Supabase, Stripe)', async () => {
  let store = new Map();
  await runCapture({ pathname: '/', signedIn: false, store });
  assert.equal(JSON.parse(store.get('sl_src')).source, 'direct');
  for (const ref of ['https://accounts.google.com/', 'https://mail.google.com/', 'https://abcd.supabase.co/', 'https://checkout.stripe.com/']) {
    await runCapture({ pathname: '/login', search: '?code=abc', referrer: ref, signedIn: false, store });
  }
  const r = await runCapture({ pathname: '/history', referrer: 'https://accounts.google.com/', store });
  assert.deepEqual(JSON.parse(r.calls[0].init.body), { source: 'direct' });
});

test('capture: a tagged link after a direct visit is what gets sent', async () => {
  const up = await runCapture({ pathname: '/history', search: '?ref=jon', stored: JSON.stringify({ source: 'direct', at: Date.now() - DAY }) });
  assert.deepEqual(JSON.parse(up.calls[0].init.body), { source: 'ref:jon' });
});

test('capture: referrers are read, our own site is not one, and it re-runs on SPA navigation', async () => {
  assert.equal(JSON.parse((await runCapture({ pathname: '/', referrer: 'https://www.google.com/', signedIn: false })).store.get('sl_src')).source, 'site:google.com');
  assert.equal(JSON.parse((await runCapture({ pathname: '/pricing', referrer: 'https://stem-loops.com/', signedIn: false })).store.get('sl_src')).source, 'direct');
  assert.match(CAPTURE, /\}, \[pathname\]\);/, 'runs again on SPA navigation');
});

test('R1 rows: precedence, trim, charset, host cap, own www, sign-in hosts, 200 cap', () => {
  const O = 'stem-loops.com';
  const L = (s, r = null, own = O) => lib.sourceFromLanding(s, r, own);
  assert.equal(L('?utm_source=x&ref=jon'), 'utm:x/-/-', 'utm beats ref');
  assert.equal(L('?ref=%20jon%20'), 'ref:jon');
  assert.equal(L('?utm_source=%20Insta%09'), 'utm:insta/-/-');
  assert.equal(L('?utm_source=a@b.co'), 'direct');
  assert.equal(L('?ref=a@b'), 'direct');
  assert.equal(L('', `https://${'a'.repeat(60)}.${'b'.repeat(40)}.com/`), 'direct', 'host over 100');
  assert.equal(L('', 'https://stem-loops.com/', 'www.stem-loops.com'), 'direct', 'own host given with www');
  for (const r of ['https://accounts.google.com/', 'https://abcd.supabase.co/']) assert.equal(L('', r), 'direct', r);
  assert.equal(lib.parseStoredSource('site:a.b'.padEnd(200, 'c')), 'site:a.b'.padEnd(200, 'c'), 'exactly 200 kept');
  assert.equal(L('', 'https://notsupabase.co/'), 'site:notsupabase.co', 'only *.supabase.co is the auth host');
});
