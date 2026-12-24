// POST /api/auth/signup hCaptcha gate — V3-C1. Verifies the server rejects
// missing/invalid tokens BEFORE Supabase signUp is ever called.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_HEADERS, SAME_ORIGIN_IMPORT_RE, SAME_ORIGIN_URL } from './helpers/same-origin.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const hcaptchaUrl = dataUrl(toJs(read('src/lib/hcaptcha.ts')));
const rulesUrl = dataUrl(toJs(read('src/lib/auth/password-rules.ts')));
const returnToUrl = dataUrl(toJs(read('src/lib/auth/return-to.ts')));
const signupErrorsUrl = dataUrl(toJs(read('src/lib/auth/signup-errors.ts')));
const nextStub = dataUrl(`
  export class NextResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
    static json(body, init = {}) { return new NextResponse(body, init); }
  }`);
const sentryStub = dataUrl(`export function captureException() {} export function captureMessage() {}`);
const supabaseStub = dataUrl(`
  export async function createServerClient() {
    return { auth: { signUp: async (args) => {
      globalThis.__signUpCalls.push(args);
      return { data: { session: null }, error: null };
    } } };
  }`);

const CLIENT_IP = dataUrl(`export const clientIp = (r) => r.headers.get('x-forwarded-for') ?? '0.0.0.0';`);
async function loadRoute() {
  const js = toJs(read('src/app/api/auth/signup/route.ts'))
    .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${dataUrl(toJs(read('src/lib/auth/captcha.ts')))}'`)
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]@\/lib\/client-ip['"]/g, `from '${CLIENT_IP}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabaseStub}'`)
    .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rulesUrl}'`)
    .replace(/from ['"]@\/lib\/auth\/return-to['"]/g, `from '${returnToUrl}'`)
    .replace(/from ['"]@\/lib\/hcaptcha['"]/g, `from '${hcaptchaUrl}'`)
    .replace(/from ['"]@\/lib\/auth\/signup-errors['"]/g, `from '${signupErrorsUrl}'`);
  return import(dataUrl(js) + '#' + Math.random());
}

const makeReq = (body) => ({
  nextUrl: new URL('https://stem-loops.com/api/auth/signup'),
  headers: new Headers({ ...SAME_ORIGIN_HEADERS, 'x-forwarded-for': '203.0.113.9' }),
  json: async () => { if (body === undefined) throw new Error('no body'); return body; },
});
const valid = { email: 'alice@example.com', password: 'correcthorse1battery' };

const realFetch = globalThis.fetch;
let verifyCalls;
function stubHcaptcha(result) {
  globalThis.fetch = async (url, init) => {
    verifyCalls.push({ url, init });
    if (result instanceof Error) throw result;
    return { ok: true, status: 200, json: async () => result };
  };
}

beforeEach(() => {
  verifyCalls = [];
  globalThis.__signUpCalls = [];
  process.env.HCAPTCHA_SECRET_KEY = '0x0000000000000000000000000000000000000000';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.HCAPTCHA_SECRET_KEY;
});

test('missing token -> 400 BOT_CHALLENGE_FAILED, no verify call, no signUp', async () => {
  stubHcaptcha({ success: true });
  const { POST } = await loadRoute();
  const res = await POST(makeReq(valid));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'BOT_CHALLENGE_FAILED');
  assert.equal(verifyCalls.length, 0);
  assert.equal(globalThis.__signUpCalls.length, 0);
});

test('unparseable body -> 400 BOT_CHALLENGE_FAILED', async () => {
  const { POST } = await loadRoute();
  const res = await POST(makeReq(undefined));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'BOT_CHALLENGE_FAILED');
  assert.equal(globalThis.__signUpCalls.length, 0);
});

test('invalid token -> 400 BOT_CHALLENGE_FAILED, signUp never called', async () => {
  stubHcaptcha({ success: false, 'error-codes': ['invalid-input-response'] });
  const { POST } = await loadRoute();
  const res = await POST(makeReq({ ...valid, hcaptcha_token: 'bad' }));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'BOT_CHALLENGE_FAILED');
  assert.equal(verifyCalls.length, 1);
  assert.equal(globalThis.__signUpCalls.length, 0);
});

test('hCaptcha network error fails closed', async () => {
  stubHcaptcha(new Error('ECONNRESET'));
  const { POST } = await loadRoute();
  const res = await POST(makeReq({ ...valid, hcaptcha_token: 'tok' }));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'BOT_CHALLENGE_FAILED');
  assert.equal(globalThis.__signUpCalls.length, 0);
});

test('valid token -> verifies (with client IP) then calls Supabase signUp', async () => {
  stubHcaptcha({ success: true });
  const { POST } = await loadRoute();
  const res = await POST(makeReq({ ...valid, hcaptcha_token: 'good', return_to: '/pricing' }));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.needs_confirmation, true);
  assert.equal(verifyCalls.length, 1);
  assert.equal(new URLSearchParams(verifyCalls[0].init.body).get('remoteip'), '203.0.113.9');
  assert.equal(globalThis.__signUpCalls.length, 1);
  assert.equal(globalThis.__signUpCalls[0].email, 'alice@example.com');
  // The confirmation link must land on the SERVER callback, not /login: /login only reacts to a
  // successful SIGNED_IN, so a failed PKCE exchange (link opened on another device) showed a
  // blank form. /auth/callback turns that failure into /login?error=auth_callback_failed.
  const redirect = new URL(globalThis.__signUpCalls[0].options.emailRedirectTo);
  assert.equal(redirect.origin + redirect.pathname, 'https://stem-loops.com/auth/callback');
  assert.equal(redirect.searchParams.get('next'), '/pricing');
  // `type=signup` is how /auth/callback tells this link from a recovery one when the exchange fails.
  assert.equal(redirect.searchParams.get('type'), 'signup');
});

// The destination rides in the confirmation link's query string, so it has to survive as ONE
// value. The first version of this suite only ever sent '/pricing', which has nothing to encode:
// dropping encodeURIComponent from `next=${dest}` stayed green while a destination containing
// '&', '?' or '#' was silently truncated or split into extra parameters. Hostile values go through
// the same door: whatever the sanitiser lets through is what lands in `next`, and nothing else
// may land there.
const redirectFor = async (return_to) => {
  stubHcaptcha({ success: true });
  const { POST } = await loadRoute();
  const res = await POST(makeReq({ ...valid, hcaptcha_token: 'good', return_to }));
  assert.equal(res.status, 200, String(return_to));
  return globalThis.__signUpCalls.at(-1).options.emailRedirectTo;
};

test('confirmation link carries return_to as a single, encoded `next`: awkward and hostile values', async () => {
  const cases = [
    // [return_to sent by the client, `next` the link must carry]
    ['/pricing?a=1&b=2', '/pricing?a=1&b=2'],          // '&' must not split into a second param
    ['/jobs/abc-123?x=1&next=//evil.com', '/jobs/abc-123?x=1&next=//evil.com'], // nested next stays inside the value
    ['/pricing#frag', '/pricing#frag'],                 // '#' must not become the link's own fragment
    ['/search?q=a b', '/search?q=a b'],
    ['//evil.com', '/history'],
    ['/\\evil.com', '/history'],
    ['/\t/evil.com', '/history'],
    ['/\r/evil.com', '/history'],
    ['https://evil.com', '/history'],
    ['javascript:alert(1)', '/history'],
  ];
  for (const [sent, expected] of cases) {
    const link = await redirectFor(sent);
    const u = new URL(link);
    assert.equal(u.origin + u.pathname, 'https://stem-loops.com/auth/callback', JSON.stringify(sent));
    assert.deepEqual([...u.searchParams.keys()], ['type', 'next'], `${JSON.stringify(sent)}: extra or split params in ${link}`);
    assert.equal(u.searchParams.get('next'), expected, JSON.stringify(sent));
    assert.equal(u.hash, '', `${JSON.stringify(sent)}: the destination leaked into the link's fragment`);
    assert.ok(link.endsWith('&next=' + encodeURIComponent(expected)), `${JSON.stringify(sent)}: next is not percent-encoded in ${link}`);
    globalThis.__signUpCalls.length = 0;
  }
});

// Bug 4: the server is authoritative for password rules.
test('weak password (valid captcha) -> 400 SIGNUP_INVALID, signUp never called', async () => {
  for (const password of ['short1', 'abcdefghijkl', '1234567890123', ' padded1234567 ']) {
    stubHcaptcha({ success: true });
    const { POST } = await loadRoute();
    const res = await POST(makeReq({ email: 'alice@example.com', password, hcaptcha_token: 'good' }));
    assert.equal(res.status, 400, password);
    assert.equal(res.body.code, 'SIGNUP_INVALID', password);
    assert.equal(globalThis.__signUpCalls.length, 0, password);
  }
});

test('form and server agree: the form validator (validatePassword) is what the route uses', async () => {
  const { validatePassword } = await import(rulesUrl);
  for (const password of ['correcthorse1battery', 'abcdefghi1', 'abcdefgh12', 'short1']) {
    stubHcaptcha({ success: true });
    globalThis.__signUpCalls = [];
    const { POST } = await loadRoute();
    const res = await POST(makeReq({ email: 'alice@example.com', password, hcaptcha_token: 'good' }));
    assert.equal(res.status === 200, validatePassword(password) === null, password);
  }
});
