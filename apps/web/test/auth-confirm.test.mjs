// /auth/confirm (page) and POST /api/auth/confirm: the sign-up, password-reset and one-time links
// that work in any browser (30B item 9).
//
// The REAL page, form, route, link reader and lib/auth/supabase.ts run here. Only Next's request
// scope (`next/headers`, `next/navigation`), Sentry and the auth server are stand-ins; the auth
// server is a local HTTP listener, so what is asserted is the request supabase-js really sends and
// the session cookies it really writes.

import { test, before, after, beforeEach } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { createServer } from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server.js';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { AFTER_SIGN_IN } from '../src/lib/auth/return-to.ts';

const SITE = 'https://stem-loops.com';
const HASH = 'pkce_' + 'ab12'.repeat(14);
const PENDING = '/?resume=link&n=' + 'a'.repeat(32);
const callbackUrl = (next) => `${SITE}/auth/callback?type=signup&next=${encodeURIComponent(next)}`;

const HEADERS_STUB = `
  export const cookies = async () => ({
    getAll: () => [...globalThis.__jar.entries()].map(([name, c]) => ({ name, value: c.value })),
    set: (name, value, options) => { globalThis.__jar.set(name, { value, options }); },
  });`;
const SENTRY_STUB = `
  export const captureMessage = (...a) => { globalThis.__sentry.push(a); };
  export const captureException = (...a) => { globalThis.__sentry.push(a); };`;

const routeGraph = buildModuleGraph({
  name: 'auth-confirm-route',
  entries: ['app/api/auth/confirm/route.ts'],
  packages: {
    'next/server': `import s from 'next/server.js'; export const { NextResponse, NextRequest } = s;`,
    'next/headers': HEADERS_STUB,
    '@sentry/nextjs': SENTRY_STUB,
  },
});
const { POST } = await import(routeGraph.url('app/api/auth/confirm/route.ts'));

const pageGraph = buildModuleGraph({
  name: 'auth-confirm-page',
  entries: ['app/auth/confirm/page.tsx'],
  overrides: {
    'lib/auth/supabase.ts': `export const getUser = async () => { if (globalThis.__user === 'throws') throw new Error('down'); return globalThis.__user; };`,
  },
  packages: {
    'next/navigation': `export const redirect = (to) => { throw Object.assign(new Error('NEXT_REDIRECT'), { to }); };`,
  },
});
const { default: ConfirmPage, generateMetadata } = await import(pageGraph.url('app/auth/confirm/page.tsx'));
const { default: ConfirmEmailForm } = await import(pageGraph.url('components/ConfirmEmailForm.tsx'));
const { confirmDestination, readConfirmToken } = await import(pageGraph.url('lib/auth/confirm-link.ts'));

// ─── the local auth server ─────────────────────────────────────────────────────────────────

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SESSION = {
  access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', exp: 4102444800 })}.sig`,
  token_type: 'bearer', expires_in: 3600, expires_at: 4102444800, refresh_token: 'refresh-1',
  user: { id: 'u1', email: 'ana@example.com', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-12-22T00:00:00Z' },
};
let server;
let answer;
let calls;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: JSON.parse(body || 'null') });
      if (answer === 'drop') return void req.socket.destroy();
      res.writeHead(answer.status, { 'content-type': 'application/json', connection: 'close', 'x-supabase-api-version': '2024-01-01' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
});
after(() => server.close());
beforeEach(() => {
  answer = { status: 200, body: SESSION };
  calls = [];
  globalThis.__jar = new Map(); // a browser that never asked for the link: no PKCE verifier
  globalThis.__sentry = [];
  globalThis.__user = null;
});

const SAME = { origin: SITE, host: 'stem-loops.com' };
function post(fields, headers = SAME) {
  return POST(new NextRequest(`${SITE}/api/auth/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  }));
}
const good = (over = {}) => ({ token_hash: HASH, type: 'email', next: '/history', ...over });
const loc = (res) => res.headers.get('location');
const failedAt = (code, next = '/history') => `${SITE}/login?error=${code}&return_to=${encodeURIComponent(next)}`;

// ─── POST /api/auth/confirm ────────────────────────────────────────────────────────────────

test('POST signs in with verifyOtp in a browser with no PKCE verifier, and lands on the library', async () => {
  const res = await post(good());
  assert.equal(res.status, 303);
  assert.equal(loc(res), `${SITE}/history`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(new URL(calls[0].url, SITE).pathname, '/auth/v1/verify');
  assert.equal(calls[0].body.token_hash, HASH);
  assert.equal(calls[0].body.type, 'signup');
  const names = [...globalThis.__jar.keys()];
  assert.ok(names.some((n) => /^sb-.*-auth-token(\.\d+)?$/.test(n)), `session cookie written: ${names}`);
  assert.equal(globalThis.__sentry.length, 0);
});

test('POST never asks for type=email: that type also spends reset and one-time-link tokens', async () => {
  for (const type of ['email', 'signup']) {
    calls = [];
    assert.equal(loc(await post(good({ type }))), `${SITE}/history`);
    assert.equal(calls[0].body.type, 'signup', type);
  }
});

test('POST lands on a waiting song link or a job', async () => {
  assert.equal(loc(await post(good({ next: PENDING }))), SITE + PENDING);
  assert.equal(loc(await post(good({ next: '/jobs/abc-123' }))), `${SITE}/jobs/abc-123`);
});

const EVIL = ['https://evil.com', '//evil.com', '/\\evil.com', '/\t/evil.com', 'evil.com', 'javascript:alert(1)'];

test('POST never leaves this site, on success or failure', async () => {
  for (const next of [...EVIL, '']) {
    assert.equal(loc(await post(good({ next }))), `${SITE}/history`, JSON.stringify(next));
  }
  // Dot segments collapse to a `//host` path: harmless only because the redirect is absolute.
  assert.equal(new URL(loc(await post(good({ next: '/..//evil.com' })))).origin, SITE);
  answer = { status: 403, body: { code: 'otp_expired', message: 'x' } };
  for (const next of EVIL) assert.equal(loc(await post(good({ next }))), failedAt('auth_signup_link_failed'), JSON.stringify(next));
});

test('POST with no next field lands on the library', async () => {
  assert.equal(loc(await post({ token_hash: HASH, type: 'email' })), SITE + AFTER_SIGN_IN);
});

test('POST from another site, or with no usable Origin, is refused before the token is spent', async () => {
  for (const headers of [
    { origin: 'https://evil.example', host: 'stem-loops.com' },
    { origin: 'null', host: 'stem-loops.com' },
    { host: 'stem-loops.com' },
  ]) {
    const res = await post(good(), headers);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error_code, 'BAD_ORIGIN');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal(calls.length, 0);
  assert.equal(globalThis.__jar.size, 0);
});

test('POST with a used, expired or unknown token: the sign-up copy, destination kept, no session', async () => {
  answer = { status: 403, body: { code: 'otp_expired', message: 'Email link is invalid or has expired' } };
  const res = await post(good({ next: PENDING }));
  assert.equal(res.status, 303);
  assert.equal(loc(res), failedAt('auth_signup_link_failed', PENDING));
  assert.ok(![...globalThis.__jar].some(([n, c]) => /auth-token/.test(n) && c.value), 'no session cookie');
});

test('POST refused with any other 4xx: the link-failed copy, not "try again"', async () => {
  for (const status of [400, 403, 422, 499]) {
    answer = { status, body: { code: 'validation_failed', message: 'x' } };
    assert.equal(loc(await post(good())), failedAt('auth_signup_link_failed'), String(status));
  }
});

test('POST when the auth server is unreachable, failing or rate limiting: try the same link again', async () => {
  for (const a of ['drop', { status: 500, body: { code: 'unexpected_failure', message: 'x' } }, { status: 503, body: {} },
    { status: 429, body: { code: 'over_request_rate_limit', message: 'x' } }]) {
    answer = a;
    assert.equal(loc(await post(good({ next: '/jobs/a' }))), failedAt('auth_confirm_retry', '/jobs/a'), JSON.stringify(a));
  }
  assert.equal(globalThis.__sentry.length, 4);
});

test('POST when the client cannot be built (missing env): try again, reported, no crash', async () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  try {
    assert.equal(loc(await post(good())), failedAt('auth_confirm_retry'));
  } finally {
    process.env.NEXT_PUBLIC_SUPABASE_URL = url;
  }
  assert.equal(globalThis.__sentry.length, 1);
  assert.equal(globalThis.__sentry[0][1].tags.auth_status, '');
});

test('POST with a missing or malformed token, or another email type: incomplete link, nothing sent', async () => {
  for (const f of [
    { type: 'email', next: '/jobs/a' }, good({ token_hash: '', next: '/jobs/a' }), good({ token_hash: 'a b', next: '/jobs/a' }),
    { token_hash: HASH, next: '/jobs/a' }, good({ type: 'invite', next: '/jobs/a' }), good({ type: 'email_change', next: '/jobs/a' }),
  ]) {
    assert.equal(loc(await post(f)), failedAt('auth_confirm_incomplete', '/jobs/a'), JSON.stringify(f));
  }
  assert.equal(calls.length, 0);
});

test('POST with a body that is not a form: incomplete link, not a crash', async () => {
  const res = await POST(new NextRequest(`${SITE}/api/auth/confirm`, {
    method: 'POST', headers: { ...SAME, 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(loc(res), failedAt('auth_confirm_incomplete'));
});

test('a failure is reported with code and status only: no token, no provider text', async () => {
  answer = { status: 403, body: { code: 'otp_expired', message: `bad token ${HASH}` } };
  await post(good());
  assert.deepEqual(globalThis.__sentry, [['confirm: verifyOtp failed', {
    level: 'warning', tags: { route: 'api/auth/confirm', auth_code: 'otp_expired', auth_status: '403' },
  }]]);
});

// ─── the link reader ───────────────────────────────────────────────────────────────────────

test('readConfirmToken: the three email types, one plain token', () => {
  assert.deepEqual(readConfirmToken(HASH, 'email'), { token_hash: HASH, type: 'signup' });
  assert.deepEqual(readConfirmToken('a'.repeat(256), 'signup'), { token_hash: 'a'.repeat(256), type: 'signup' });
  assert.deepEqual(readConfirmToken(HASH, 'recovery'), { token_hash: HASH, type: 'recovery' });
  assert.deepEqual(readConfirmToken(HASH, 'magiclink'), { token_hash: HASH, type: 'magiclink' });
  for (const t of ['Recovery', 'constructor', 'invite', 'email_change', 'Email', 'email ', '', undefined, ['email']]) {
    assert.equal(readConfirmToken(HASH, t), null, JSON.stringify(t));
  }
  for (const h of [undefined, null, '', 'a b', `${HASH}\n`, `<${HASH}`, `${HASH}>`, 'a.b', 'a/b', 'a+b', 'a=b', 'a%b', 'a'.repeat(257), [HASH]]) {
    assert.equal(readConfirmToken(h, 'email'), null, JSON.stringify(h));
  }
});

test('confirmDestination: next of the callback URL, return_to of the /login URL, else the library', () => {
  assert.equal(confirmDestination(callbackUrl(PENDING)), PENDING);
  assert.equal(confirmDestination(callbackUrl('/jobs/a')), '/jobs/a');
  // An unconfirmed account that asks for a one-time link gets the sign-up email too, with /login.
  assert.equal(confirmDestination(`${SITE}/login?return_to=${encodeURIComponent(PENDING)}`), PENDING);
  for (const r of [undefined, '', 'not a url', SITE, `${SITE}/pricing`, [callbackUrl('/pricing')]]) {
    assert.equal(confirmDestination(r), '/history', JSON.stringify(r));
  }
  assert.equal(confirmDestination(`${SITE}/auth/callback?next=/pricing&return_to=/account`), '/pricing');
});

test('confirmDestination: no other site, by the inner path or by the host of redirect_to', () => {
  for (const e of EVIL) assert.equal(confirmDestination(callbackUrl(e)), '/history', JSON.stringify(e));
  assert.equal(confirmDestination('https://evil.com/auth/callback?next=/pricing'), '/pricing');
});

// ─── the page ──────────────────────────────────────────────────────────────────────────────

const page = async (q) => renderToStaticMarkup(await ConfirmPage({ searchParams: Promise.resolve(q) }));
const link = (over = {}) => ({ token_hash: HASH, type: 'email', redirect_to: callbackUrl('/jobs/a'), ...over });

test('opening the link spends nothing: a form POST with the token, type and destination', async () => {
  const html = await page(link());
  assert.match(html, /<form action="\/api\/auth\/confirm" method="post">/);
  assert.deepEqual(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    [['token_hash', HASH], ['type', 'signup'], ['next', '/jobs/a']],
  );
  assert.match(html, /<button type="submit"[^>]*>Confirm and sign in<\/button>/);
  assert.match(html, /If you did not create a stem-loops account, close\s+this page\./);
  assert.equal(calls.length, 0);
  // Links would carry the visitor (and a Referer) away; the token appears once, in the form.
  assert.equal(html.split(HASH).length, 2);
});

test('a broken link goes to the sign-in page with its own message, destination kept', async () => {
  for (const q of [{}, link({ token_hash: undefined }), link({ type: 'invite' }), link({ token_hash: [HASH, HASH] })]) {
    const want = q.redirect_to ? '/jobs/a' : '/history';
    await assert.rejects(page(q), (e) => {
      assert.equal(e.to, `/login?error=auth_confirm_incomplete&return_to=${encodeURIComponent(want)}`);
      return true;
    });
  }
});

test('someone already signed in here is told which account, and that the button switches it', async () => {
  assert.doesNotMatch(await page(link()), /confirm-signed-in/);
  globalThis.__user = { user_id: 'u2', email: 'bo@example.com' };
  assert.match(await page(link()), /You are signed in here as bo@example\.com\. The button signs you in to the account this email was sent for instead\./);
  globalThis.__user = 'throws';
  assert.match(await page(link()), /Confirm and sign in/);
});

test('a waiting song: says what to do if this browser does not hold it', async () => {
  assert.match(await page(link({ redirect_to: callbackUrl(PENDING) })), /If your song does not start by itself, paste its link again\./);
  assert.doesNotMatch(await page(link()), /confirm-song/);
});

test('a double tap sends the token once; a later press still works', () => withDom(async (dom) => {
  await dom.mount(React.createElement(ConfirmEmailForm, { token: { token_hash: HASH, type: 'email' }, next: '/history', label: 'Go' }));
  const form = dom.find('form');
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const submit = () => {
      const e = new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true });
      form.dispatchEvent(e);
      return !e.defaultPrevented;
    };
    assert.equal(submit(), true);
    now += 2999;
    assert.equal(submit(), false);
    now += 1;
    assert.equal(submit(), true);
  } finally {
    Date.now = realNow;
  }
}));

// ─── password reset and one-time links ─────────────────────────────────────────────────────

const LOGIN_JOB = `${SITE}/login?return_to=${encodeURIComponent('/jobs/a')}`;
const RESET_CALLBACK = `${SITE}/auth/callback?type=recovery&next=${encodeURIComponent('/account/reset-password')}`;

test('a reset link signs in in a browser that never asked for it, and always ends on the new-password form', async () => {
  for (const next of ['/account/reset-password', '/jobs/a', '', ...EVIL]) {
    calls = [];
    const res = await post(good({ type: 'recovery', next }));
    assert.equal(res.status, 303);
    assert.equal(loc(res), `${SITE}/account/reset-password`, JSON.stringify(next));
    assert.deepEqual([calls.length, calls[0].body.type, calls[0].body.token_hash], [1, 'recovery', HASH]);
  }
  assert.ok([...globalThis.__jar.keys()].some((n) => /^sb-.*-auth-token(\.\d+)?$/.test(n)), 'session cookie written');
});

test('a one-time link signs in in a browser that never asked for it, and keeps its destination on this site', async () => {
  assert.equal(loc(await post(good({ type: 'magiclink', next: PENDING }))), SITE + PENDING);
  assert.equal(calls[0].body.type, 'magiclink');
  for (const next of EVIL) assert.equal(loc(await post(good({ type: 'magiclink', next }))), `${SITE}/history`, JSON.stringify(next));
});

const NOTE = 'sl-signed-in-note';

test('a one-time link sign-in sets the short-lived signed-in note cookie, holding no account detail', async () => {
  const res = await post(good({ type: 'magiclink', next: PENDING }));
  assert.equal(loc(res), SITE + PENDING);
  const note = res.cookies.get(NOTE);
  assert.ok(note, 'note cookie set');
  assert.equal(note.value, '1');
  assert.equal(note.path, '/');
  assert.equal(note.maxAge, 120);
  assert.equal(note.sameSite, 'lax');
  assert.ok(!note.httpOnly, 'the page clears it');
  assert.doesNotMatch(res.headers.get('set-cookie'), /ana@example\.com/);
});

test('the signed-in note is not set for sign-up or reset links, nor when a one-time link fails', async () => {
  for (const type of ['email', 'signup', 'recovery']) {
    assert.equal((await post(good({ type }))).cookies.get(NOTE), undefined, type);
  }
  for (const status of [403, 500]) {
    answer = { status, body: { code: 'otp_expired', message: 'x' } };
    assert.equal((await post(good({ type: 'magiclink' }))).cookies.get(NOTE), undefined, String(status));
  }
  assert.equal((await post({ type: 'magiclink' })).cookies.get(NOTE), undefined, 'no token');
});

test('the signed-in note cookie is Secure in production and only there', async () => {
  const before = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.equal((await post(good({ type: 'magiclink' }))).cookies.get(NOTE).secure, true, 'production');
    for (const env of ['development', 'test', undefined]) {
      if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
      assert.ok(!(await post(good({ type: 'magiclink' }))).cookies.get(NOTE).secure, String(env));
    }
  } finally {
    if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
  }
});

test('a used or expired reset or one-time link says so and how to get a new one, never "your account was created"', async () => {
  answer = { status: 403, body: { code: 'otp_expired', message: 'x' } };
  assert.equal(loc(await post(good({ type: 'recovery', next: '/jobs/a' }))), failedAt('auth_reset_link_failed', '/account/reset-password'));
  assert.equal(loc(await post(good({ type: 'magiclink', next: '/jobs/a' }))), failedAt('auth_onetime_link_failed', '/jobs/a'));
  answer = 'drop';
  assert.equal(loc(await post(good({ type: 'recovery' }))), failedAt('auth_link_retry', '/account/reset-password'));
  assert.equal(loc(await post(good({ type: 'magiclink', next: '/jobs/a' }))), failedAt('auth_link_retry', '/jobs/a'));
});

test('opening a reset or one-time link spends nothing: the page asks for a press, in its own words', async () => {
  const cases = [
    ['recovery', RESET_CALLBACK, '/account/reset-password', 'Reset your password', 'Choose a new password'],
    ['recovery', LOGIN_JOB, '/account/reset-password', 'Reset your password', 'Choose a new password'],
    ['magiclink', LOGIN_JOB, '/jobs/a', 'Sign in with your link', 'Sign in'],
    ['email', callbackUrl('/jobs/a'), '/jobs/a', 'Confirm your email', 'Confirm and sign in'],
  ];
  for (const [type, redirect_to, next, title, button] of cases) {
    const html = await page({ token_hash: HASH, type, redirect_to });
    assert.ok(html.includes(`>${title}</h1>`), html);
    assert.ok(html.includes(`>${button}</button>`), html);
    assert.deepEqual(
      [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]),
      [['token_hash', HASH], ['type', type === 'email' ? 'signup' : type], ['next', next]],
    );
    assert.equal((await generateMetadata({ searchParams: Promise.resolve({ token_hash: HASH, type }) })).title, title);
  }
  assert.equal(calls.length, 0);
});
