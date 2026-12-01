// /account/reset-password API contract tests — V3 Phase 1a.
//
// Covers both halves of the reset flow:
//   • POST /api/auth/reset-password-request
//       - valid email → calls resetPasswordForEmail with redirectTo pointing
//         at /auth/callback?type=recovery&next=/account/reset-password
//       - invalid email → 400 inline error (no Supabase call)
//       - supabase error → still 200 ok:true (anti-enumeration) + Sentry capture
//       - same-origin guard, per-IP limit and per-address window (issue #662)
//   • POST /api/auth/reset-password-confirm
//       - short/weak password → 400 inline error
//       - no session (unauth) → 401 + no updateUser call
//       - valid password + session → 200 + updateUser called with the password
//   • Shared validator (password-rules.ts)
//       - the exported min length matches the brief (10)
//       - validatePassword enforces length + letter + digit + trim rules
//       - validateEmail accepts plausible addresses, rejects obvious junk

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const REQ_SRC = join(WEB, 'src/app/api/auth/reset-password-request/route.ts');
const CFM_SRC = join(WEB, 'src/app/api/auth/reset-password-confirm/route.ts');

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// Real password-rules — transpile once, reuse across routes.
const rulesUrl = dataUrl(
  toJs(readFileSync(join(WEB, 'src/lib/auth/password-rules.ts'), 'utf8')),
);
// One limiter module for the whole file, so tests can reset it through the same instance.
const limitUrl = dataUrl(toJs(readFileSync(join(WEB, 'src/lib/auth/reset-request-limit.ts'), 'utf8')));
const limit = await import(limitUrl);
const clientIpStub = dataUrl(`
  export function clientIp(req) { return req.headers.get('x-forwarded-for') ?? '0.0.0.0'; }`);

function nextStub() {
  return dataUrl(`
    export class NextResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.headers = new Map(Object.entries(init.headers ?? {}));
      }
      static json(body, init = {}) {
        return new NextResponse(body, init);
      }
    }
  `);
}

function sentryStub() {
  return dataUrl(`
    globalThis.__sentryCaptures = [];
    export function captureException(err, ctx) {
      globalThis.__sentryCaptures.push({
        message: err?.message ?? String(err),
        tags: ctx?.tags,
      });
    }
  `);
}

// Unified supabase stub: scripts both resetPasswordForEmail and updateUser
// return values, and records every call. getUser() returns the scripted user
// (null for unauthenticated-confirm tests).
function supabaseStub({ resetResult = { error: null }, updateResult = { error: null }, signOutResult = { error: null }, user = null, resetThrows = false } = {}) {
  return dataUrl(`
    globalThis.__supabaseCalls = { resetPasswordForEmail: [], updateUser: [], signOut: [], getUser: 0 };
    export async function createServerClient() {
      return {
        auth: {
          resetPasswordForEmail: async (email, opts) => {
            globalThis.__supabaseCalls.resetPasswordForEmail.push({ email, opts });
            if (${JSON.stringify(resetThrows)}) throw new Error('supabase exploded');
            return ${JSON.stringify(resetResult)};
          },
          updateUser: async (attrs) => {
            globalThis.__supabaseCalls.updateUser.push(attrs);
            return ${JSON.stringify(updateResult)};
          },
          signOut: async (opts) => {
            globalThis.__supabaseCalls.signOut.push(opts);
            return ${JSON.stringify(signOutResult)};
          },
        },
      };
    }
    export async function getUser() {
      globalThis.__supabaseCalls.getUser += 1;
      return ${JSON.stringify(user)};
    }
  `);
}

async function loadRoute(src, opts) {
  let js = toJs(readFileSync(src, 'utf8'));
  js = js
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub()}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub()}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabaseStub(opts)}'`)
    .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rulesUrl}'`)
    .replace(/from ['"]@\/lib\/client-ip['"]/g, `from '${clientIpStub}'`)
    .replace(/from ['"]@\/lib\/auth\/reset-request-limit['"]/g, `from '${limitUrl}'`);
  limit._resetResetRequestLimits();
  globalThis.__supabaseCalls = { resetPasswordForEmail: [], updateUser: [], signOut: [], getUser: 0 };
  globalThis.__sentryCaptures = [];
  return await import(dataUrl(js) + '#' + Math.random());
}

function makeReq(url, body) {
  return {
    nextUrl: new URL(url),
    json: async () => body,
    headers: sameOriginHeaders(),
  };
}

// ---------- password-rules.ts ----------

test('password-rules: PASSWORD_MIN_LENGTH is 10', async () => {
  const rules = await import(rulesUrl);
  assert.equal(rules.PASSWORD_MIN_LENGTH, 10);
});

test('password-rules: validatePassword enforces all rules', async () => {
  const { validatePassword } = await import(rulesUrl);
  assert.equal(validatePassword(undefined), 'Enter a password.');
  assert.equal(validatePassword(''), 'Enter a password.');
  assert.match(validatePassword('short1a'), /at least 10/);
  assert.match(validatePassword('nolettersnumbers'), /digit/);
  assert.match(validatePassword('1234567890'), /letter/);
  assert.match(validatePassword(' trailingspace1 '), /space/);
  assert.equal(validatePassword('correcthorse1battery'), null);
});

test('password-rules: validateEmail accepts plausible addresses and rejects junk', async () => {
  const { validateEmail } = await import(rulesUrl);
  assert.equal(validateEmail('alice@example.com'), null);
  assert.equal(validateEmail('  bob+tag@stem-loops.co.uk  '), null);
  assert.match(validateEmail(''), /Enter your email/);
  assert.match(validateEmail('nope'), /valid email/);
  assert.match(validateEmail('a@b'), /valid email/);
  assert.match(validateEmail('a @ b.com'), /valid email/);
});

// ---------- /api/auth/reset-password-request ----------

test('reset-password-request: valid email → calls resetPasswordForEmail with the right redirectTo', async () => {
  const mod = await loadRoute(REQ_SRC, { resetResult: { error: null } });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-request', {
      email: 'alice@example.com',
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(globalThis.__supabaseCalls.resetPasswordForEmail.length, 1);
  const [call] = globalThis.__supabaseCalls.resetPasswordForEmail;
  assert.equal(call.email, 'alice@example.com');
  // redirectTo must point at the callback with type=recovery and next
  // pointing at /account/reset-password. The URL constructor leaves "/"
  // unescaped inside the query string; that's fine — the callback route
  // runs sanitizeReturnTo on the eventual `?next=` regardless.
  const target = new URL(call.opts.redirectTo);
  assert.equal(target.origin, 'https://stem-loops.com');
  assert.equal(target.pathname, '/auth/callback');
  assert.equal(target.searchParams.get('type'), 'recovery');
  assert.equal(target.searchParams.get('next'), '/account/reset-password');
});

test('reset-password-request: invalid email → 400 inline error, no Supabase call', async () => {
  const mod = await loadRoute(REQ_SRC);
  for (const bad of ['', 'nope', null, undefined, 'a@b']) {
    const res = await mod.POST(
      makeReq('https://stem-loops.com/api/auth/reset-password-request', { email: bad }),
    );
    assert.equal(res.status, 400, `bad=${bad}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error_code, 'RESET_INVALID_EMAIL');
    assert.equal(typeof res.body.message, 'string');
  }
  assert.equal(globalThis.__supabaseCalls.resetPasswordForEmail.length, 0);
});

test('reset-password-request: supabase error → still 200 ok:true + Sentry capture (anti-enumeration)', async () => {
  const mod = await loadRoute(REQ_SRC, {
    resetResult: { error: { name: 'AuthApiError', message: 'rate limit exceeded' } },
  });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-request', {
      email: 'alice@example.com',
    }),
  );
  // Must NOT leak the Supabase error to the client.
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(globalThis.__sentryCaptures.length, 1);
  assert.equal(
    globalThis.__sentryCaptures[0].tags?.route,
    'api/auth/reset-password-request',
  );
});

test('reset-password-request: malformed JSON body → 400 (not 500)', async () => {
  const mod = await loadRoute(REQ_SRC);
  const req = {
    nextUrl: new URL('https://stem-loops.com/api/auth/reset-password-request'),
    json: async () => { throw new SyntaxError('bad json'); },
    headers: sameOriginHeaders(),
  };
  const res = await mod.POST(req);
  assert.equal(res.status, 400);
  assert.equal(res.body.error_code, 'RESET_INVALID_EMAIL');
});

// ---------- /api/auth/reset-password-confirm ----------

test('reset-password-confirm: short password → 400 inline error, no updateUser', async () => {
  const mod = await loadRoute(CFM_SRC, {
    user: { user_id: 'u1', email: 'alice@example.com' },
  });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-confirm', {
      password: 'short',
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(res.body.error_code, 'RESET_INVALID_PASSWORD');
  assert.match(res.body.message, /at least 10/);
  assert.equal(globalThis.__supabaseCalls.updateUser.length, 0);
});

test('reset-password-confirm: password missing letter or digit → 400', async () => {
  const mod = await loadRoute(CFM_SRC, {
    user: { user_id: 'u1', email: 'alice@example.com' },
  });
  for (const bad of ['alllettersnotenoughchars', '1234567890123']) {
    const res = await mod.POST(
      makeReq('https://stem-loops.com/api/auth/reset-password-confirm', { password: bad }),
    );
    assert.equal(res.status, 400, `bad=${bad}`);
    assert.equal(res.body.error_code, 'RESET_INVALID_PASSWORD');
  }
});

test('reset-password-confirm: no session → 401, no updateUser call', async () => {
  const mod = await loadRoute(CFM_SRC, { user: null });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-confirm', {
      password: 'correcthorse1battery',
    }),
  );
  assert.equal(res.status, 401);
  assert.equal(res.body.error_code, 'UNAUTHENTICATED');
  assert.equal(globalThis.__supabaseCalls.updateUser.length, 0);
});

test('reset-password-confirm: valid password + session → 200 + updateUser called', async () => {
  const mod = await loadRoute(CFM_SRC, {
    user: { user_id: 'u1', email: 'alice@example.com' },
    updateResult: { error: null },
  });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-confirm', {
      password: 'correcthorse1battery',
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(globalThis.__supabaseCalls.updateUser, [
    { password: 'correcthorse1battery' },
  ]);
});

test('reset-password-confirm: supabase updateUser error → 400 + Sentry capture (no raw message leaked)', async () => {
  const mod = await loadRoute(CFM_SRC, {
    user: { user_id: 'u1', email: 'alice@example.com' },
    updateResult: { error: { name: 'AuthApiError', message: 'password previously compromised in a data breach' } },
  });
  const res = await mod.POST(
    makeReq('https://stem-loops.com/api/auth/reset-password-confirm', {
      password: 'correcthorse1battery',
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(res.body.error_code, 'RESET_INVALID_PASSWORD');
  assert.ok(!/breach/i.test(res.body.message), 'leaked raw supabase error to the client');
  assert.equal(globalThis.__sentryCaptures.length, 1);
  assert.equal(
    globalThis.__sentryCaptures[0].tags?.route,
    'api/auth/reset-password-confirm',
  );
});

// Session revocation: a stolen session must not survive the victim's reset.
test('reset-password-confirm: success revokes OTHER sessions', async () => {
  const mod = await loadRoute(CFM_SRC, { user: { id: 'u1' } });
  const res = await mod.POST(makeReq('https://x/api/auth/reset-password-confirm', { password: 'correcthorse1battery' }));
  assert.equal(res.status, 200);
  assert.deepEqual(globalThis.__supabaseCalls.signOut, [{ scope: 'others' }]);
});

test('reset-password-confirm: revoke failure does not fail the reset, but is reported', async () => {
  const mod = await loadRoute(CFM_SRC, { user: { id: 'u1' }, signOutResult: { error: { message: 'boom' } } });
  const res = await mod.POST(makeReq('https://x/api/auth/reset-password-confirm', { password: 'correcthorse1battery' }));
  assert.equal(res.status, 200);
  assert.equal(globalThis.__sentryCaptures.length, 1);
});

// ---------- /api/auth/reset-password-request: guard and limits (issue #662) ----------

const REQ_URL = 'https://stem-loops.com/api/auth/reset-password-request';
const sent = () => globalThis.__supabaseCalls.resetPasswordForEmail;
let ipSeq = 0;
const freshIp = () => `198.51.100.${++ipSeq}`;
// Headers-backed request. A `json` spy records whether the body was ever read.
function guardReq(body, { origin = 'https://stem-loops.com', host = 'stem-loops.com', ip = freshIp() } = {}) {
  const h = new Headers({ 'x-forwarded-for': ip });
  if (origin !== null) h.set('origin', origin);
  if (host !== null) h.set('host', host);
  const req = {
    nextUrl: new URL(REQ_URL),
    headers: h,
    bodyReads: 0,
    json: async () => {
      req.bodyReads += 1;
      if (body === undefined) throw new Error('no body');
      return body;
    },
  };
  return req;
}
let mailSeq = 0;
const mail = () => ({ email: `user${++mailSeq}@example.com` });

for (const [name, opts, message] of [
  ['no Origin', { origin: null }, 'Cross-origin or non-browser request refused.'],
  ['Origin: null', { origin: 'null' }, 'Cross-origin or non-browser request refused.'],
  ['cross-site Origin', { origin: 'https://evil.example' }, 'Cross-origin request refused.'],
]) {
  test(`reset-password-request: ${name} → 403 BAD_ORIGIN, no-store, Supabase not called, body not read`, async () => {
    const mod = await loadRoute(REQ_SRC);
    const req = guardReq(mail(), opts);
    const res = await mod.POST(req);
    assert.equal(res.status, 403);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error_code, 'BAD_ORIGIN');
    assert.equal(res.body.message, message);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(sent().length, 0);
    assert.equal(req.bodyReads, 0, 'guard runs before the body is parsed');
  });
}

test('reset-password-request: cross-origin requests are refused before they count against the IP', async () => {
  const mod = await loadRoute(REQ_SRC);
  const ip = '203.0.113.70';
  for (let i = 0; i < 10; i++) {
    assert.equal((await mod.POST(guardReq(mail(), { ip, origin: 'https://evil.example' }))).status, 403);
  }
  assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 200);
});

test('reset-password-request: the 6th request from one IP → 429 RATE_LIMITED + Retry-After, body not read, Supabase not called', async () => {
  const mod = await loadRoute(REQ_SRC);
  const ip = '203.0.113.50';
  for (let i = 0; i < limit.RESET_IP_LIMIT; i++) {
    const ok = await mod.POST(guardReq(mail(), { ip }));
    assert.equal(ok.status, 200, `request ${i + 1}`);
    assert.equal(ok.headers.get('Cache-Control'), 'no-store', `request ${i + 1} no-store`);
  }
  assert.equal(sent().length, 5);
  const req = guardReq(mail(), { ip });
  const res = await mod.POST(req);
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, {
    ok: false,
    error_code: 'RATE_LIMITED',
    message: 'Too many tries. Wait a few minutes and try again.',
  });
  assert.match(res.headers.get('Retry-After'), /^[1-9][0-9]*$/);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(req.bodyReads, 0, 'limiter runs before the body is parsed');
  assert.equal(sent().length, 5);
  // A different IP is still admitted.
  assert.equal((await mod.POST(guardReq(mail(), { ip: '203.0.113.51' }))).status, 200);
  assert.equal(sent().length, 6);
});

test('reset-password-request: the IP limit counts requests with an invalid email too', async () => {
  const mod = await loadRoute(REQ_SRC);
  const ip = '203.0.113.55';
  for (let i = 0; i < limit.RESET_IP_LIMIT; i++) {
    assert.equal((await mod.POST(guardReq({ email: 'nope' }, { ip }))).status, 400);
  }
  assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 429);
});

test('reset-password-request: IP window re-admits after it expires (production Date.now default, clock moved, no sleeps)', async () => {
  const mod = await loadRoute(REQ_SRC);
  const realNow = Date.now;
  let t = 5_000_000;
  Date.now = () => t;
  try {
    const ip = '203.0.113.56';
    for (let i = 0; i < limit.RESET_IP_LIMIT; i++) await mod.POST(guardReq(mail(), { ip }));
    t += limit.RESET_IP_WINDOW_MS - 1;
    assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 429);
    t += 1;
    assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 200);
  } finally {
    Date.now = realNow;
  }
});

test('reset-password-request: second request for the same address inside 60 s → same 200 ok:true, Supabase called once in total', async () => {
  const mod = await loadRoute(REQ_SRC);
  const first = await mod.POST(guardReq({ email: 'alice@example.com' }));
  const second = await mod.POST(guardReq({ email: 'alice@example.com' }));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(second.body, { ok: true });
  assert.equal(second.headers.get('Cache-Control'), 'no-store');
  assert.equal(sent().length, 1);
});

test('reset-password-request: the address key ignores case and surrounding whitespace', async () => {
  const mod = await loadRoute(REQ_SRC);
  await mod.POST(guardReq({ email: 'Alice@Example.com' }));
  const res = await mod.POST(guardReq({ email: '  alice@example.COM  ' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].email, 'Alice@Example.com');
});

test('reset-password-request: Supabase receives the trimmed address', async () => {
  const mod = await loadRoute(REQ_SRC);
  await mod.POST(guardReq({ email: '  carol@example.com  ' }));
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].email, 'carol@example.com');
});

test('reset-password-request: a different address still sends inside the first one\'s window', async () => {
  const mod = await loadRoute(REQ_SRC);
  await mod.POST(guardReq({ email: 'alice@example.com' }));
  await mod.POST(guardReq({ email: 'bob@example.com' }));
  assert.deepEqual(sent().map((c) => c.email), ['alice@example.com', 'bob@example.com']);
});

test('reset-password-request: an invalid email does not consume the per-address window', async () => {
  const mod = await loadRoute(REQ_SRC);
  const bad = await mod.POST(guardReq({ email: 'a@b' }));
  assert.equal(bad.status, 400);
  const good = await mod.POST(guardReq({ email: 'a@b.co' }));
  assert.equal(good.status, 200);
  assert.equal(sent().length, 1);
  // And the shape check still runs for an address that is inside its window.
  const again = await mod.POST(guardReq({ email: 'a@b.co' }));
  assert.equal(again.status, 200);
  assert.equal(sent().length, 1);
});

test('reset-password-request: a Supabase error still answers 200 ok:true and spends the address window', async () => {
  const mod = await loadRoute(REQ_SRC, { resetResult: { error: { name: 'AuthApiError', message: 'rate limit exceeded' } } });
  const a = await mod.POST(guardReq({ email: 'alice@example.com' }));
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, { ok: true });
  assert.equal(globalThis.__sentryCaptures.length, 1);
  const b = await mod.POST(guardReq({ email: 'alice@example.com' }));
  assert.deepEqual(b.body, { ok: true });
  assert.equal(sent().length, 1);
});

test('reset-password-request: a 6th request with no injected clock uses the real Date.now (production default)', async () => {
  const mod = await loadRoute(REQ_SRC);
  const ip = '203.0.113.99';
  for (let i = 0; i < 5; i++) assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 200);
  assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 429);
});

test('reset-password-request: Retry-After is the exact seconds left in THIS IP\'s window, from the live clock', async () => {
  const mod = await loadRoute(REQ_SRC);
  const realNow = Date.now;
  let t = 7_000_000;
  Date.now = () => t;
  try {
    const ip = '203.0.113.80';
    const other = '203.0.113.81';
    for (let i = 0; i < limit.RESET_IP_LIMIT; i++) assert.equal((await mod.POST(guardReq(mail(), { ip }))).status, 200);
    // A different IP whose window started much later must not influence this IP's value.
    t += 30_000;
    assert.equal((await mod.POST(guardReq(mail(), { ip: other }))).status, 200);
    t -= 30_000;
    const first = await mod.POST(guardReq(mail(), { ip }));
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('Retry-After'), '600');
    t += 90_500;
    const later = await mod.POST(guardReq(mail(), { ip }));
    assert.equal(later.status, 429);
    assert.equal(later.headers.get('Retry-After'), '510');
  } finally {
    Date.now = realNow;
  }
});

test('reset-password-request: Cache-Control no-store on every answer (sent 200, inside-window 200, 400, 403, 429)', async () => {
  const mod = await loadRoute(REQ_SRC);
  const sentRes = await mod.POST(guardReq({ email: 'dave@example.com' }));
  assert.equal(sentRes.status, 200);
  assert.equal(sentRes.headers.get('Cache-Control'), 'no-store');
  const inside = await mod.POST(guardReq({ email: 'dave@example.com' }));
  assert.equal(inside.headers.get('Cache-Control'), 'no-store');
  assert.equal(sent().length, 1);
  // The inside-window answer is indistinguishable from a send.
  const view = (r) => ({ status: r.status, body: r.body, headers: Object.fromEntries(r.headers) });
  assert.deepEqual(view(inside), view(sentRes));
  const bad = await mod.POST(guardReq({ email: 'nope' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get('Cache-Control'), 'no-store');
  const refused = await mod.POST(guardReq(mail(), { origin: 'https://evil.example' }));
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('Cache-Control'), 'no-store');
  const ip = '203.0.113.90';
  for (let i = 0; i < limit.RESET_IP_LIMIT; i++) await mod.POST(guardReq(mail(), { ip }));
  const limited = await mod.POST(guardReq(mail(), { ip }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Cache-Control'), 'no-store');
});

test('reset-password-request: Supabase THROWING (not returning an error) → 200 ok:true, one Sentry capture with the route tag, no-store', async () => {
  const mod = await loadRoute(REQ_SRC, { resetThrows: true });
  const res = await mod.POST(guardReq({ email: 'erin@example.com' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(sent().length, 1);
  assert.equal(globalThis.__sentryCaptures.length, 1);
  assert.equal(globalThis.__sentryCaptures[0].message, 'supabase exploded');
  assert.equal(globalThis.__sentryCaptures[0].tags?.route, 'api/auth/reset-password-request');
});

test('reset-password-request: shape-invalid input posted twice stays 400 both times (the address window is not consumed before the shape check)', async () => {
  const mod = await loadRoute(REQ_SRC);
  for (const bad of ['nope', '  NoPe  ', 'a@b']) {
    for (let n = 1; n <= 2; n++) {
      const res = await mod.POST(guardReq({ email: bad }));
      assert.equal(res.status, 400, `${JSON.stringify(bad)} attempt ${n}`);
      assert.equal(res.body.error_code, 'RESET_INVALID_EMAIL', `${JSON.stringify(bad)} attempt ${n}`);
    }
  }
  assert.equal(sent().length, 0);
  const good = await mod.POST(guardReq({ email: 'nope@example.com' }));
  assert.equal(good.status, 200);
  assert.equal(sent().length, 1);
});
