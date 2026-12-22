// /auth/callback contract test — V3 Phase 1a (auth completeness).
//
// Verifies the server-side PKCE exchange handler:
//   • Happy path: valid ?code → exchangeCodeForSession called → 307 to /history (the library).
//   • Open-redirect defense: ?next=https://evil.com (and // variants) → /history, NOT evil.
//   • Missing code: redirect to /login?error=auth_callback_failed.
//   • Exchange error: redirect to /login?error=auth_callback_failed + Sentry capture.
//   • Method handlers: POST/PUT/PATCH/DELETE/OPTIONS return 405 Allow: GET.
//
// Mocking: transpile route.ts in-memory, stub @supabase/ssr, @/lib/auth/supabase,
// @/lib/auth/return-to (real), @sentry/nextjs, next/server. No real network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(WEB, 'src/app/auth/callback/route.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// Real sanitizeReturnTo — transpile it so the route's whitelist logic runs
// for real. Any deviation (e.g. forgotten import) will surface here.
const returnToUrl = dataUrl(
  toJs(readFileSync(join(WEB, 'src/lib/auth/return-to.ts'), 'utf8')),
);

// Supabase stub whose exchangeCodeForSession can be scripted per-test.
function supabaseStub({ exchangeResult = { error: null }, throws = false } = {}) {
  return dataUrl(`
    globalThis.__exchangeCalls = [];
    export async function createServerClient() {
      return {
        auth: {
          exchangeCodeForSession: async (code) => {
            globalThis.__exchangeCalls.push(code);
            if (${JSON.stringify(throws)}) throw new Error('supabase down');
            return ${JSON.stringify(exchangeResult)};
          },
        },
      };
    }
    export async function getUser() { return null; }
  `);
}

function sentryStub() {
  return dataUrl(`
    globalThis.__sentryCaptures = [];
    export function captureException(err, ctx) {
      globalThis.__sentryCaptures.push({
        name: err?.name,
        message: err?.message ?? String(err),
        tags: ctx?.tags,
      });
    }
  `);
}

// Minimal NextResponse / NextRequest shims. The route uses:
//   • NextResponse.redirect(URL)
//   • new NextResponse(null, { status, headers })
//   • request.nextUrl.{origin, searchParams}
function nextStub() {
  return dataUrl(`
    export class NextResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.headers = new Map(Object.entries(init.headers ?? {}));
      }
      static redirect(url) {
        const res = new NextResponse(null, { status: 307 });
        res.headers.set('location', String(url));
        return res;
      }
      static json(body, init = {}) {
        return new NextResponse(body, init);
      }
    }
  `);
}

async function loadRoute(opts = {}) {
  let js = toJs(readFileSync(SRC, 'utf8'));
  js = js
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub()}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub()}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabaseStub(opts)}'`)
    .replace(/from ['"]@\/lib\/auth\/return-to['"]/g, `from '${returnToUrl}'`);
  globalThis.__exchangeCalls = [];
  globalThis.__sentryCaptures = [];
  return await import(dataUrl(js) + '#' + Math.random());
}

// Build a minimal NextRequest-shaped object. The route only reads
// request.nextUrl, so this is enough.
function makeReq(fullUrl) {
  const u = new URL(fullUrl);
  return { nextUrl: u };
}

test('GET /auth/callback — happy path: valid code → exchange → redirect to /history', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=abc123'));
  assert.equal(res.status, 307);
  assert.equal(res.headers.get('location'), 'https://stem-loops.com/history');
  assert.deepEqual(globalThis.__exchangeCalls, ['abc123']);
  assert.equal(globalThis.__sentryCaptures.length, 0);
});

test('GET /auth/callback — honours a valid same-origin ?next', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  const res = await mod.GET(
    makeReq(
      'https://stem-loops.com/auth/callback?code=abc&next=' +
        encodeURIComponent('/account/reset-password'),
    ),
  );
  assert.equal(res.status, 307);
  assert.equal(
    res.headers.get('location'),
    'https://stem-loops.com/account/reset-password',
  );
});

test('GET /auth/callback — open-redirect defense: external ?next → /history', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  for (const evil of [
    'https://evil.com',
    'http://evil.com',
    '//evil.com',
    '/\\evil.com',
    'evil.com',
    'javascript:alert(1)',
  ]) {
    const res = await mod.GET(
      makeReq(
        'https://stem-loops.com/auth/callback?code=abc&next=' + encodeURIComponent(evil),
      ),
    );
    assert.equal(res.status, 307, `evil=${evil}`);
    const loc = res.headers.get('location');
    assert.equal(loc, 'https://stem-loops.com/history', `evil=${evil}`);
    assert.ok(!loc.includes('evil.com'), `location leaked evil host: ${loc}`);
  }
});

test('GET /auth/callback — missing ?code → /login?error=auth_callback_failed', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback'));
  assert.equal(res.status, 307);
  assert.equal(
    res.headers.get('location'),
    'https://stem-loops.com/login?error=auth_callback_failed',
  );
  // Must not call exchangeCodeForSession with no code.
  assert.equal(globalThis.__exchangeCalls.length, 0);
});

test('GET /auth/callback — exchange returns error → /login + Sentry capture', async () => {
  const mod = await loadRoute({
    exchangeResult: { error: { name: 'AuthApiError', message: 'code expired' } },
  });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=stale'));
  assert.equal(res.status, 307);
  assert.equal(
    res.headers.get('location'),
    'https://stem-loops.com/login?error=auth_callback_failed',
  );
  assert.deepEqual(globalThis.__exchangeCalls, ['stale']);
  assert.equal(globalThis.__sentryCaptures.length, 1);
  assert.equal(globalThis.__sentryCaptures[0].tags?.route, 'auth/callback');
});

test('GET /auth/callback — exchange throws → /login + Sentry capture', async () => {
  const mod = await loadRoute({ throws: true });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=boom'));
  assert.equal(res.status, 307);
  assert.equal(
    res.headers.get('location'),
    'https://stem-loops.com/login?error=auth_callback_failed',
  );
  assert.equal(globalThis.__sentryCaptures.length, 1);
  assert.equal(globalThis.__sentryCaptures[0].tags?.route, 'auth/callback');
});

test('/auth/callback — non-GET methods return 405 Allow: GET', async () => {
  const mod = await loadRoute();
  for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const handler = mod[verb];
    assert.equal(typeof handler, 'function', `missing export: ${verb}`);
    const res = await handler();
    assert.equal(res.status, 405, verb);
    assert.equal(res.headers.get('Allow'), 'GET', verb);
  }
});

test('GET /auth/callback — Supabase error_code=otp_expired (no code) -> auth_link_expired', async () => {
  const mod = await loadRoute();
  const res = await mod.GET(
    makeReq('https://stem-loops.com/auth/callback?error=access_denied&error_code=otp_expired'),
  );
  assert.equal(res.headers.get('location'), 'https://stem-loops.com/login?error=auth_link_expired');
  assert.equal(globalThis.__exchangeCalls.length, 0);
});

// ── failure paths keep the destination, and a failed SIGNUP link says the right thing ──────────
//
// Round-2 review of the front-door PR: signup confirmation was moved onto this route so a failed
// PKCE exchange stops rendering a blank form. The replacement dropped `next` (a visitor bounced
// from /jobs/<id> lost the job) and told them to "request a new link" -- but the account already
// exists, nothing in the app requests a confirmation link, and signing up again with a taken
// address is Blocker A's shape. So: a distinct code for a failed signup link, and `next` is carried
// as return_to on every failure that had one.
const LOGIN = 'https://stem-loops.com/login';
const loc = (res) => res.headers.get('location');

test('signup link, exchange REJECTED, next=/jobs/abc-123 -> auth_signup_link_failed, destination kept', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { name: 'AuthApiError', message: 'pkce verifier missing' } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent('/jobs/abc-123')));
  assert.equal(res.status, 307);
  assert.equal(loc(res), `${LOGIN}?error=auth_signup_link_failed&return_to=%2Fjobs%2Fabc-123`);
  assert.equal(globalThis.__sentryCaptures.length, 1, 'still reported');
});

test('signup link, exchange THROWS -> same code, destination kept', async () => {
  const mod = await loadRoute({ throws: true });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent('/jobs/abc-123')));
  assert.equal(loc(res), `${LOGIN}?error=auth_signup_link_failed&return_to=%2Fjobs%2Fabc-123`);
  assert.equal(globalThis.__sentryCaptures.length, 1);
});

test('signup link with a destination that has & and ? -> return_to is one encoded value', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { message: 'x' } } });
  const next = '/pricing?a=1&b=2';
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent(next)));
  const u = new URL(loc(res));
  assert.deepEqual([...u.searchParams.keys()], ['error', 'return_to']);
  assert.equal(u.searchParams.get('return_to'), next);
});

test('hostile next on a failed signup link -> return_to falls back to /history, never leaves the origin', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { message: 'x' } } });
  for (const evil of ['//evil.com', '/\\evil.com', '/\t/evil.com', '/\r/evil.com', 'https://evil.com', 'javascript:alert(1)']) {
    const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent(evil)));
    const u = new URL(loc(res));
    assert.equal(u.origin + u.pathname, LOGIN, JSON.stringify(evil));
    assert.equal(u.searchParams.get('error'), 'auth_signup_link_failed', JSON.stringify(evil));
    assert.equal(u.searchParams.get('return_to'), '/history', JSON.stringify(evil));
  }
});

test('duplicate next params: the first one wins and is sanitised', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  const ok = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=c&next=/pricing&next=//evil.com'));
  assert.equal(loc(ok), 'https://stem-loops.com/pricing');
  const bad = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=c&next=//evil.com&next=/pricing'));
  assert.equal(loc(bad), 'https://stem-loops.com/history');
});

test('a failed RECOVERY link is NOT told "your account was created": it keeps auth_callback_failed', async () => {
  // type=recovery (LoginForm.recoveryUrl, reset-password-request): the person asked for a reset and
  // has not got one, so "request a new link" is exactly right for them.
  const mod = await loadRoute({ exchangeResult: { error: { message: 'x' } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=recovery&code=c1&next=' + encodeURIComponent('/account/reset-password')));
  assert.equal(loc(res), `${LOGIN}?error=auth_callback_failed&return_to=%2Faccount%2Freset-password`);
});

test('a failed link of unknown type is not assumed to be a signup link', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { message: 'x' } } });
  for (const q of ['', '&type=magiclink', '&type=Signup', '&type=signup%20']) {
    const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?code=c1' + q));
    assert.equal(loc(res), `${LOGIN}?error=auth_callback_failed`, q);
  }
});

test('no code / otp_expired keep their codes and now carry next too', async () => {
  const mod = await loadRoute();
  const next = encodeURIComponent('/jobs/abc-123');
  // #460: a signup link with otp_expired gets the signup copy, not "request a new one".
  const expired = await mod.GET(makeReq(`https://stem-loops.com/auth/callback?type=signup&error_code=otp_expired&next=${next}`));
  assert.equal(loc(expired), `${LOGIN}?error=auth_signup_link_failed&return_to=%2Fjobs%2Fabc-123`);
  const nocode = await mod.GET(makeReq(`https://stem-loops.com/auth/callback?type=signup&next=${next}`));
  assert.equal(loc(nocode), `${LOGIN}?error=auth_callback_failed&return_to=%2Fjobs%2Fabc-123`);
  assert.equal(globalThis.__exchangeCalls.length, 0);
});

test('a successful signup exchange still lands on next', async () => {
  const mod = await loadRoute({ exchangeResult: { error: null } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent('/jobs/abc-123')));
  assert.equal(loc(res), 'https://stem-loops.com/jobs/abc-123');
});

// ── #460: otp_expired on the query-string error path consults type=signup ──────────────────────
// A second open of an already-used sign-up link arrives as error_code=otp_expired with no code.
// The account exists and the login screen has no "request a new link" control, so a signup link
// gets auth_signup_link_failed; recovery / magic-link / untyped links keep auth_link_expired.
const OTP = 'https://stem-loops.com/auth/callback?error=access_denied&error_code=otp_expired';

test('#460 signup + otp_expired -> auth_signup_link_failed, no exchange', async () => {
  const mod = await loadRoute();
  const res = await mod.GET(makeReq(`${OTP}&type=signup`));
  assert.equal(res.status, 307);
  assert.equal(loc(res), `${LOGIN}?error=auth_signup_link_failed`);
  assert.equal(globalThis.__exchangeCalls.length, 0);
});

test('#460 recovery + otp_expired -> auth_link_expired (unchanged)', async () => {
  const mod = await loadRoute();
  const res = await mod.GET(makeReq(`${OTP}&type=recovery`));
  assert.equal(loc(res), `${LOGIN}?error=auth_link_expired`);
  const withNext = await mod.GET(makeReq(`${OTP}&type=recovery&next=${encodeURIComponent('/account/reset-password')}`));
  assert.equal(loc(withNext), `${LOGIN}?error=auth_link_expired&return_to=%2Faccount%2Freset-password`);
});

test('#460 no type / magiclink / near-miss types + otp_expired -> auth_link_expired (unchanged)', async () => {
  const mod = await loadRoute();
  for (const q of ['', '&type=magiclink', '&type=Signup', '&type=signup%20', '&type=']) {
    const res = await mod.GET(makeReq(OTP + q));
    assert.equal(loc(res), `${LOGIN}?error=auth_link_expired`, JSON.stringify(q));
  }
});

test('#460 signup without otp_expired and without code still -> auth_callback_failed', async () => {
  const mod = await loadRoute();
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&error_code=bad_jwt'));
  assert.equal(loc(res), `${LOGIN}?error=auth_callback_failed`);
});

// ─── QW-6: a sign-up link opened in another browser (no PKCE verifier here) ─────────────────
// auth-js returns AuthPKCECodeVerifierMissingError (code pkce_code_verifier_not_found). For a
// sign-up link that is its own code, auth_link_other_browser, whose copy says what happened and
// sends the person to password sign-in here. The destination (a waiting song) is kept.

test('QW-6 signup link, verifier missing (code) -> auth_link_other_browser, destination kept', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { name: 'AuthPKCECodeVerifierMissingError', code: 'pkce_code_verifier_not_found', status: 400 } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1&next=' + encodeURIComponent('/?resume=link&n=' + 'a'.repeat(32))));
  assert.equal(res.status, 307);
  assert.equal(loc(res), `${LOGIN}?error=auth_link_other_browser&return_to=${encodeURIComponent('/?resume=link&n=' + 'a'.repeat(32))}`);
  assert.equal(globalThis.__sentryCaptures.length, 1, 'still reported');
});

test('QW-6 signup link, verifier missing (name only) -> auth_link_other_browser', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { name: 'AuthPKCECodeVerifierMissingError' } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1'));
  assert.equal(loc(res), `${LOGIN}?error=auth_link_other_browser`);
});

test('QW-6 signup link, any OTHER exchange error keeps auth_signup_link_failed', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { name: 'AuthApiError', code: 'flow_state_expired' } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=signup&code=c1'));
  assert.equal(loc(res), `${LOGIN}?error=auth_signup_link_failed`);
});

test('QW-6 recovery link, verifier missing -> auth_callback_failed (password sign-in is not the answer there)', async () => {
  const mod = await loadRoute({ exchangeResult: { error: { name: 'AuthPKCECodeVerifierMissingError', code: 'pkce_code_verifier_not_found' } } });
  const res = await mod.GET(makeReq('https://stem-loops.com/auth/callback?type=recovery&code=c1&next=/account/reset-password'));
  assert.equal(loc(res), `${LOGIN}?error=auth_callback_failed&return_to=%2Faccount%2Freset-password`);
});
