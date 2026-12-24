// Passwords over 72 BYTES (UTF-8) are refused by the Supabase auth server (issue #768).
// validatePassword must say "too long" first, on the client and in both routes, so nobody sees
// a vague failure. Sign-in does not use validatePassword (no one is locked out).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SAME_ORIGIN_HEADERS, SAME_ORIGIN_URL, SAME_ORIGIN_IMPORT_RE, sameOriginHeaders } from './helpers/same-origin.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const rulesUrl = dataUrl(toJs(read('src/lib/auth/password-rules.ts')));
const rules = await import(rulesUrl);
const { validatePassword } = rules;

const MSG =
  'Password is too long. Use 72 characters or fewer (accented letters, emoji and non-Latin scripts count as more than one).';
const bytes = (s) => new TextEncoder().encode(s).length;

// ---- the rule itself ----------------------------------------------------------------------
test('PASSWORD_MAX_BYTES is 72 and the message is the plain-words one', () => {
  assert.equal(rules.PASSWORD_MAX_BYTES, 72);
  assert.equal(rules.PASSWORD_TOO_LONG_MSG, MSG);
});

test('ASCII: exactly 72 bytes passes, 73 fails with the exact message', () => {
  const p72 = 'a1' + 'b'.repeat(70);
  const p73 = p72 + 'b';
  assert.equal(bytes(p72), 72);
  assert.equal(bytes(p73), 73);
  assert.equal(validatePassword(p72), null);
  assert.equal(validatePassword(p73), MSG);
});

test('multi-byte: judged by bytes, not characters', () => {
  // 2-byte letters: 1 digit + 'a' + 35 x 'é' = 37 chars, 72 bytes -> passes; one more 'é' = 74 bytes.
  const p72 = 'a1' + 'é'.repeat(35);
  assert.equal(bytes(p72), 72);
  assert.ok(p72.length < 72);
  assert.equal(validatePassword(p72), null);
  const p74 = 'a1' + 'é'.repeat(36);
  assert.equal(bytes(p74), 74);
  assert.ok(p74.length < 72, 'well under 72 characters yet too long');
  assert.equal(validatePassword(p74), MSG);
  // one ASCII byte over: 35 x é + 'a1' + 'b' = 73 bytes
  const p73 = p72 + 'b';
  assert.equal(bytes(p73), 73);
  assert.equal(validatePassword(p73), MSG);
});

test('multi-byte: a 4-byte emoji at the 72/73 boundary', () => {
  const p72 = 'a1' + 'b'.repeat(66) + '😀'; // 2 + 66 + 4
  assert.equal(bytes(p72), 72);
  assert.equal(validatePassword(p72), null);
  const p73 = 'a1' + 'b'.repeat(67) + '😀';
  assert.equal(bytes(p73), 73);
  assert.ok(p73.length < 73, 'UTF-16 length is below the byte length');
  assert.equal(validatePassword(p73), MSG);
});

test('order: empty, non-string, whitespace and too-short win over too-long; too-long wins over letter/digit', () => {
  const long = 'b'.repeat(80);
  assert.equal(validatePassword(undefined), 'Enter a password.');
  // a non-string is refused as such before any byte count, even when its String() form is long
  assert.equal(validatePassword(['a1' + 'b'.repeat(80)]), validatePassword(undefined));
  assert.equal(validatePassword(12345678901234567890), validatePassword(undefined));
  assert.equal(validatePassword(''), 'Enter a password.');
  assert.match(validatePassword(' ' + long), /start or end with a space/);
  assert.match(validatePassword(long + ' '), /start or end with a space/);
  // under 10 characters is never too long in bytes (at most 9 x 3 = 27), so too-short wins.
  assert.match(validatePassword('a1'), /at least 10/);
  // no digit AND too long -> too long first; no letter AND too long -> too long first
  assert.equal(validatePassword(long), MSG);
  assert.equal(validatePassword('1'.repeat(80)), MSG);
  // a long, valid-looking one with letter and digit is also too long
  assert.equal(validatePassword('a1' + 'b'.repeat(79)), MSG);
  // below the limit the letter/digit rules still apply
  assert.match(validatePassword('b'.repeat(72)), /digit/);
  assert.match(validatePassword('1'.repeat(72)), /letter/);
});

test('the rule text is unchanged and still true (a minimum; the max has its own message)', () => {
  assert.equal(rules.PASSWORD_RULE_TEXT, 'At least 10 characters, with a letter and a digit.');
});

test('inputs do not cut pasted passwords (no maxLength on password fields)', () => {
  for (const f of ['src/components/LoginForm.tsx', 'src/components/ResetPasswordSetForm.tsx', 'src/components/PasswordField.tsx']) {
    const src = read(f); // a moved or renamed file fails here instead of being skipped
    assert.doesNotMatch(src, /maxLength/i, `${f} must not truncate a pasted password`);
  }
});

// ---- signup route ---------------------------------------------------------------------------
const nextStub = dataUrl(`
  export class NextResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
    static json(body, init = {}) { return new NextResponse(body, init); }
  }`);
const sentryStub = dataUrl(`export function captureException() {} export function captureMessage() {}`);

const CLIENT_IP = dataUrl(`export const clientIp = (r) => r.headers.get('x-forwarded-for') ?? '0.0.0.0';`);
async function loadSignup() {
  const sb = dataUrl(`
    export async function createServerClient() {
      return { auth: { signUp: async (args) => {
        globalThis.__signUpCalls.push(args);
        return { data: { session: null }, error: null };
      } } };
    }`);
  const js = toJs(read('src/app/api/auth/signup/route.ts'))
    .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${dataUrl(toJs(read('src/lib/auth/captcha.ts')))}'`)
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]@\/lib\/client-ip['"]/g, `from '${CLIENT_IP}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${sb}'`)
    .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rulesUrl}'`)
    .replace(/from ['"]@\/lib\/auth\/return-to['"]/g, `from '${dataUrl(toJs(read('src/lib/auth/return-to.ts')))}'`)
    .replace(/from ['"]@\/lib\/hcaptcha['"]/g, `from '${dataUrl(toJs(read('src/lib/hcaptcha.ts')))}'`)
    .replace(/from ['"]@\/lib\/auth\/signup-errors['"]/g, `from '${dataUrl(toJs(read('src/lib/auth/signup-errors.ts')))}'`);
  return import(dataUrl(js) + '#' + Math.random());
}
const signupReq = (password) => ({
  nextUrl: new URL('https://stem-loops.com/api/auth/signup'),
  headers: new Headers({ ...SAME_ORIGIN_HEADERS, 'x-forwarded-for': '203.0.113.9' }),
  json: async () => ({ email: 'alice@example.com', password, hcaptcha_token: 'tok' }),
});

test('signup: 73-byte password -> 400 SIGNUP_INVALID with the message, signUp never called; 72 bytes goes through', async () => {
  const realFetch = globalThis.fetch;
  process.env.HCAPTCHA_SECRET_KEY = '0x0000000000000000000000000000000000000000';
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true }) });
  try {
    globalThis.__signUpCalls = [];
    const { POST } = await loadSignup();
    const res = await POST(signupReq('a1' + 'b'.repeat(71)));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'SIGNUP_INVALID');
    assert.equal(res.body.error, MSG);
    assert.equal(globalThis.__signUpCalls.length, 0);
    const ok = await POST(signupReq('a1' + 'b'.repeat(70)));
    assert.equal(ok.status, 200);
    assert.equal(globalThis.__signUpCalls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.HCAPTCHA_SECRET_KEY;
  }
});

// ---- reset-confirm route ------------------------------------------------------------------
async function loadConfirm() {
  globalThis.__calls = { updateUser: 0, getUser: 0 };
  const sb = dataUrl(`
    export async function createServerClient() {
      return { auth: {
        updateUser: async () => { globalThis.__calls.updateUser += 1; return { error: null }; },
        signOut: async () => ({ error: null }),
      } };
    }
    export async function getUser() { globalThis.__calls.getUser += 1; return { id: 'u1' }; }`);
  // #783 (on v3/main) added a recent-sign-in gate to this route: allow it here, this file tests the byte limit.
  const change = dataUrl('export async function canChangePassword() { return true; }');
  const gate = dataUrl(toJs(read('src/lib/auth/password-change-gate.ts')));
  const js = toJs(read('src/app/api/auth/reset-password-confirm/route.ts'))
    .replace(/from ['"]@\/lib\/auth\/password-change['"]/g, `from '${change}'`)
    .replace(/from ['"]@\/lib\/auth\/password-change-gate['"]/g, `from '${gate}'`)
    .replace(SAME_ORIGIN_IMPORT_RE, `from '${SAME_ORIGIN_URL}'`)
    .replace(/from ['"]next\/server['"]/g, `from '${nextStub}'`)
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${sb}'`)
    .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rulesUrl}'`);
  return import(dataUrl(js) + '#' + Math.random());
}
const confirmReq = (password) => ({
  nextUrl: new URL('https://stem-loops.com/api/auth/reset-password-confirm'),
  json: async () => ({ password }),
  headers: sameOriginHeaders(),
});

test('reset-confirm: 73-byte password -> 400 RESET_INVALID_PASSWORD with the message, updateUser never called; 72 bytes goes through', async () => {
  const { POST } = await loadConfirm();
  const res = await POST(confirmReq('a1' + 'b'.repeat(71)));
  assert.equal(res.status, 400);
  assert.equal(res.body.error_code, 'RESET_INVALID_PASSWORD');
  assert.equal(res.body.message, MSG);
  assert.equal(globalThis.__calls.updateUser, 0);
  assert.equal(globalThis.__calls.getUser, 0, 'validated before any Supabase round-trip');
  const ok = await POST(confirmReq('a1' + 'b'.repeat(70)));
  assert.equal(ok.status, 200);
  assert.equal(globalThis.__calls.updateUser, 1);
});

test('sign-in is not subject to the limit: LoginForm applies validatePassword in sign-up mode only', () => {
  const src = read('src/components/LoginForm.tsx');
  const hits = src.match(/validatePassword\(/g) ?? [];
  assert.equal(hits.length, 1);
  const at = src.indexOf('validatePassword(password)');
  const fn = src.indexOf('function onSubmit');
  // The sign-up branch of onSubmit, found by matching its braces (not a character window).
  const open = src.indexOf("if (mode === 'signup') {", fn);
  assert.ok(fn >= 0 && open > fn, 'onSubmit has a sign-up branch');
  let depth = 0;
  let close = -1;
  for (let i = src.indexOf('{', open); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { close = i; break; }
  }
  assert.ok(close > open, 'the sign-up branch closes');
  assert.ok(at > open && at < close, 'the only call sits inside the sign-up branch of onSubmit');
});
