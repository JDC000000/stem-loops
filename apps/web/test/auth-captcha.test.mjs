// The bot check on the five email calls (lib/auth/captcha.ts), with Supabase's own check off and on
// and AUTH_CAPTCHA_MODE unset and "supabase".
//
// Routes: the REAL sign-up, resend and reset-request routes and the REAL supabase-js run against a
// local auth server that follows Supabase's rules (token checked before the address, each token
// good once). hCaptcha's siteverify shares the same set of spent tokens, so a token checked in two
// places fails here as it would live.
// Forms: the REAL LoginForm and ResetPasswordRequestForm in a DOM. The widget is a stand-in that a
// test solves by hand; the Supabase browser client records what each call carries.

import { test, before, after, beforeEach } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { createServer } from 'node:http';
import React from 'react';
import { NextRequest } from 'next/server.js';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { loadLoginPage } from './helpers/render-login-form.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';

const SITE = 'https://stem-loops.com';
const SITE_KEY = '10000000-ffff-ffff-ffff-000000000001';
process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = SITE_KEY;

const routes = buildModuleGraph({
  name: 'auth-captcha-routes',
  entries: ['app/api/auth/signup/route.ts', 'app/api/auth/resend-confirmation/route.ts', 'app/api/auth/reset-password-request/route.ts'],
  packages: {
    'next/server': `import s from 'next/server.js'; export const { NextResponse, NextRequest } = s;`,
    'next/headers': `export const cookies = async () => ({ getAll: () => [], set() {} });`,
    '@sentry/nextjs': `
      export const captureMessage = (...a) => { globalThis.__sentry.push(a); };
      export const captureException = (...a) => { globalThis.__sentry.push(a); };`,
  },
});
const POST = {};
for (const name of ['signup', 'resend-confirmation', 'reset-password-request']) {
  POST[name] = (await import(routes.url(`app/api/auth/${name}/route.ts`))).POST;
}
const { _resetResendLimits } = await import(routes.url('lib/auth/resend-limit.ts'));
const { _resetResetRequestLimits } = await import(routes.url('lib/auth/reset-request-limit.ts'));

// ─── the local auth server and hCaptcha ────────────────────────────────────────────────────
let switchOn;
let spent;
let sent;
let siteverifyCalls;
const good = (t) => /^good-/.test(t) && !spent.has(t) && spent.add(t) && true;
const realFetch = globalThis.fetch;
let server;
before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const answer = (status, json) => {
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close', 'x-supabase-api-version': '2024-01-01' });
        res.end(JSON.stringify(json));
      };
      const token = body.gotrue_meta_security?.captcha_token;
      if (switchOn && !token) return answer(400, { code: 'captcha_failed', message: 'captcha protection: request disallowed (no captcha_token found)' });
      if (switchOn && !good(token)) return answer(400, { code: 'captcha_failed', message: 'captcha protection: request disallowed (invalid-or-already-seen-response)' });
      sent.push({ path: new URL(req.url, SITE).pathname, email: body.email, token });
      return answer(200, { id: 'u1', aud: 'authenticated', email: body.email, app_metadata: {}, user_metadata: {}, created_at: '2026-12-24T00:00:00Z' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
  process.env.HCAPTCHA_SECRET_KEY = 'local';
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://hcaptcha.com/siteverify') return realFetch(url, init);
    siteverifyCalls += 1;
    return { ok: true, status: 200, json: async () => ({ success: good(new URLSearchParams(init.body).get('response')) }) };
  };
});
after(() => { globalThis.fetch = realFetch; server.close(); });
beforeEach(() => {
  delete process.env.AUTH_CAPTCHA_MODE;
  switchOn = false;
  spent = new Set();
  sent = [];
  siteverifyCalls = 0;
  globalThis.__sentry = [];
  _resetResendLimits();
  _resetResetRequestLimits();
});

const EMAIL = 'ana@example.com';
async function call(name, token, email = EMAIL) {
  const res = await POST[name](new NextRequest(`${SITE}/api/auth/${name}`, {
    method: 'POST',
    headers: { origin: SITE, host: 'stem-loops.com', 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correcthorse1battery', ...(token ? { hcaptcha_token: token } : {}) }),
  }));
  const json = await res.json();
  return { status: res.status, code: json.code ?? json.error_code ?? null, json };
}
const ALL = ['signup', 'resend-confirmation', 'reset-password-request'];

test('mode supabase: each route hands the token to Supabase unspent, and it is accepted with the check on', async () => {
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  switchOn = true;
  for (const name of ALL) {
    const r = await call(name, `good-${name}`);
    assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.json)}`);
    assert.equal(sent.at(-1)?.token, `good-${name}`, name);
  }
  assert.equal(sent.length, 3);
  assert.equal(siteverifyCalls, 0);
});

test('mode supabase with the Supabase check off: every route still works', async () => {
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  for (const name of ALL) assert.equal((await call(name, `good-${name}`)).status, 200, name);
  assert.equal(sent.length, 3);
  assert.equal(siteverifyCalls, 0);
});

test('default mode: sign-up and resend check the token themselves and pass none on; reset asks for none', async () => {
  for (const mode of [undefined, '', 'siteverify', 'supabse']) {
    if (mode === undefined) delete process.env.AUTH_CAPTCHA_MODE; else process.env.AUTH_CAPTCHA_MODE = mode;
    spent = new Set(); sent = []; siteverifyCalls = 0;
    _resetResendLimits(); _resetResetRequestLimits();
    assert.equal((await call('signup', 'good-1')).status, 200);
    assert.equal((await call('resend-confirmation', 'good-2')).status, 200);
    assert.equal((await call('reset-password-request')).status, 200);
    assert.equal(siteverifyCalls, 2, String(mode));
    assert.deepEqual(sent.map((s) => s.token), [undefined, undefined, undefined], String(mode));
    assert.equal((await call('signup', 'bad')).code, 'BOT_CHALLENGE_FAILED');
  }
});

test('a used, expired or missing token is an honest 400 that is the same for every address, reported without the address', async () => {
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  switchOn = true;
  for (const name of ALL) {
    for (const email of [EMAIL, 'nobody@example.com']) {
      const r = await call(name, 'stale', email);
      assert.deepEqual([r.status, r.code], [400, 'BOT_CHALLENGE_FAILED'], name);
    }
  }
  assert.equal((await call('reset-password-request')).code, 'BOT_CHALLENGE_FAILED');
  assert.equal(sent.length, 0);
  assert.equal(globalThis.__sentry.length, 7);
  assert.deepEqual(globalThis.__sentry[0], ['auth: bot check refused', {
    level: 'warning',
    tags: { route: 'api/auth/signup', captcha_mode: 'supabase', captcha_reason: 'invalid-or-already-seen-response', auth_status: '400' },
  }]);
  assert.doesNotMatch(JSON.stringify(globalThis.__sentry), /example\.com/);
});

test('a refused bot check does not use up the address: the next try really sends', async () => {
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  switchOn = true;
  for (const name of ['resend-confirmation', 'reset-password-request']) {
    sent = [];
    assert.equal((await call(name, 'stale')).status, 400);
    assert.equal((await call(name, `good-${name}`)).status, 200);
    assert.equal(sent.length, 1, name);
    // and a real send still holds the window
    assert.equal((await call(name, `good-again-${name}`)).status, 200);
    assert.equal(sent.length, 1, name);
  }
});

test('the Supabase check on while this app is in the default mode: refused honestly and reported as an error', async () => {
  switchOn = true;
  assert.equal((await call('signup', 'good-1')).code, 'BOT_CHALLENGE_FAILED');
  assert.equal(globalThis.__sentry[0][1].level, 'error');
  assert.equal(globalThis.__sentry[0][1].tags.captcha_mode, 'siteverify');
});

// ─── the forms ─────────────────────────────────────────────────────────────────────────────
const WIDGET = `
  import { createElement, useEffect, useImperativeHandle } from 'react';
  export default function HCaptcha(props) {
    const w = globalThis.__w;
    useImperativeHandle(props.ref, () => ({ resetCaptcha() { w.resets += 1; } }));
    useEffect(() => { w.mounted += 1; return () => { w.mounted -= 1; }; }, []);
    w.props = props;
    return createElement('div', { 'data-testid': 'widget' });
  }`;
const forms = buildModuleGraph({
  name: 'auth-captcha-forms',
  entries: ['components/LoginForm.tsx', 'components/ResetPasswordRequestForm.tsx'],
  overrides: {
    'lib/auth/supabase.ts': `export const createBrowserClient = () => globalThis.__client;`,
    'lib/analytics.ts': `export const trackEvent = () => {}; export const navigationGrace = async () => {};`,
  },
  packages: { '@hcaptcha/react-hcaptcha': WIDGET },
});
const { default: LoginForm } = await import(forms.url('components/LoginForm.tsx'));
const { default: ResetForm } = await import(forms.url('components/ResetPasswordRequestForm.tsx'));
const copy = await import(forms.url('lib/auth/captcha.ts'));

const CAPTCHA_ERROR = { name: 'AuthApiError', status: 400, code: 'captcha_failed', message: 'captcha protection: request disallowed (x)' };
const WRONG = { name: 'AuthApiError', status: 400, code: 'invalid_credentials', message: 'x' };

/** Mounts a form with the email and password filled in and hands the test a small driver. */
async function withForm(Component, props, body) {
  await withDom(async (dom) => {
    const log = [];
    const answers = [];
    const w = { mounted: 0, resets: 0, props: null };
    globalThis.__w = w;
    const rec = (name, pick) => async (...a) => { log.push([name, pick(a)]); return { error: answers.shift() ?? null }; };
    globalThis.__client = { auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      getSession: async () => ({ data: { session: null } }),
      signInWithPassword: rec('password', ([a]) => a.options?.captchaToken),
      signInWithOtp: rec('otp', ([a]) => a.options.captchaToken),
      resetPasswordForEmail: rec('reset', ([, o]) => o.captchaToken),
      signInWithOAuth: rec('google', ([a]) => JSON.stringify(a).includes('captcha')),
    } };
    dom.window.location.assign = (to) => log.push(['go', to]);
    const outer = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const b = JSON.parse(init.body);
      log.push([url, b.hcaptcha_token]);
      const a = answers.shift();
      if (a === 'offline') throw new TypeError('Failed to fetch');
      return a ? { ok: false, status: 400, json: async () => a } : { ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) };
    };
    try {
      await dom.mount(React.createElement(Component, props));
      const fill = async () => {
        for (const [sel, v] of [['input[type="email"]', EMAIL], ['input[type="password"]', 'correcthorse1battery']]) {
          const el = dom.document.querySelector(sel);
          if (el) await dom.act(() => setNativeValue(el, v));
        }
      };
      await fill();
      const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 0)));
      await body({
        dom, log, answers, w, fill,
        solve: (t) => dom.act(() => w.props.onVerify(t)),
        submit: async () => {
          await dom.act(async () => { dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
          await settle();
        },
        press: async (label) => {
          const b = [...dom.document.querySelectorAll('button')].find((x) => x.textContent === label);
          assert.ok(b && !b.disabled, `button ${label}`);
          await dom.act(async () => { b.click(); });
          await settle();
        },
        alert: () => dom.document.querySelector('[role="alert"]')?.textContent ?? null,
        widgets: () => dom.document.querySelectorAll('[data-testid="widget"]').length,
      });
    } finally {
      globalThis.fetch = outer;
      delete globalThis.__w;
      delete globalThis.__client;
    }
  });
}
const OPEN = 'Use email instead';

test('sign-in: the token goes to Supabase, and each new try needs a fresh one', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  assert.equal(f.widgets(), 0, 'nothing loads until the email options are open');
  await f.press(OPEN);
  await f.fill();
  assert.equal(f.widgets(), 1);
  await f.solve('t1');
  f.answers.push(WRONG);
  await f.submit();
  assert.match(f.alert(), /don’t match/);
  assert.equal(f.w.resets, 1);
  // pressing again with the spent token does not send it a second time
  await f.submit();
  assert.deepEqual(f.log, [['password', 't1']]);
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  await f.solve('t2');
  assert.equal(f.alert(), null, 'solving the check clears its reminder');
  await f.submit();
  assert.deepEqual(f.log, [['password', 't1'], ['password', 't2'], ['go', '/history']]);
}));

test('one-time link without a token: the first press is held back with the reminder', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.press('Email me a one-time link');
  assert.deepEqual([f.log, f.alert()], [[], copy.BOT_CHECK_NEEDED]);
}));

test('an expired token is not sent', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.solve('t1');
  await f.dom.act(() => f.w.props.onExpire());
  await f.submit();
  assert.deepEqual(f.log, []);
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
}));

test('one-time link, reset, sign-up and resend carry the token too', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.solve('otp1');
  await f.press('Email me a one-time link');
  f.answers.push({ status: 400, code: 'email_not_confirmed', message: 'x' });
  await f.solve('pw1');
  await f.submit();
  assert.equal(f.widgets(), 1, 'resend shares the one widget');
  await f.solve('resend1');
  await f.press('Resend confirmation email');
  await f.press('Forgot password?');
  await f.solve('reset1');
  await f.submit();
  await f.press('Back to sign in');
  await f.press('New here? Create account');
  await f.fill();
  await f.solve('signup1');
  await f.submit();
  assert.deepEqual(f.log, [
    ['otp', 'otp1'], ['password', 'pw1'], ['/api/auth/resend-confirmation', 'resend1'], ['reset', 'reset1'], ['/api/auth/signup', 'signup1'],
  ]);
  // s29b auth-copy4: a sent reset now ends on the "Check your email" screen, which takes the widget
  // away before run() resets it. The token is dropped all the same, and the widget that comes back
  // with the form is a new one (the next test proves a fresh solve is needed).
  assert.equal(f.w.resets, 4);
}));

// s29b auth-copy4: the reset "Check your email" screen unmounts the widget; coming back to the form
// must still need a fresh token for the next send, with the bot check on.
test('reset: after the sent screen, the next send needs a fresh token', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  assert.equal(f.widgets(), 1);
  await f.solve('r1');
  await f.submit();
  assert.ok(f.dom.find('[data-testid="reset-sent"]'), 'the sent screen is up');
  assert.equal(f.widgets(), 0, 'no widget on the sent screen');
  await f.press('Use a different email');
  assert.equal(f.widgets(), 1, 'the form is back with a widget');
  await f.submit();
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_NEEDED, 'the spent token is not reused');
  assert.deepEqual(f.log, [['reset', 'r1']]);
  await f.solve('r2');
  await f.submit();
  assert.deepEqual(f.log, [['reset', 'r1'], ['reset', 'r2']]);
}));

test('reset on /login: reminder and refusal say nothing of Google, which that view no longer has', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  await f.submit();
  assert.deepEqual([f.log, f.alert()], [[], copy.RESET_BOT_CHECK_NEEDED]);
  await f.solve('t1');
  f.answers.push({ code: 'captcha_failed', message: 'x' });
  await f.submit();
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
  assert.doesNotMatch(f.alert(), /Google/);
  assert.equal(f.dom.find('[data-testid="reset-sent"]'), null, 'a refusal stays on the form');
  await f.solve('t2');
  assert.equal(f.alert(), null, 'solving the check clears the line');
}));

test('solving the check clears its own line: the reset reminder, and a sign-in refusal', async () => {
  await withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
    await f.submit();
    assert.equal(f.alert(), copy.RESET_BOT_CHECK_NEEDED);
    await f.solve('t1');
    assert.equal(f.alert(), null, 'reset reminder cleared');
  });
  await withForm(LoginForm, { botCheck: true }, async (f) => {
    await f.press(OPEN);
    await f.fill();
    await f.solve('s1');
    f.answers.push({ code: 'captcha_failed', message: 'x' });
    await f.submit();
    assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
    await f.solve('s2');
    assert.equal(f.alert(), null, 'sign-in refusal cleared');
  });
});

test('reset with the bot check off: the sent screen and a second send carry no token', () => withForm(LoginForm, { initialMode: 'reset' }, async (f) => {
  assert.equal(f.widgets(), 0);
  await f.submit();
  assert.ok(f.dom.find('[data-testid="reset-sent"]'), 'the sent screen is up');
  await f.press('Use a different email');
  await f.submit();
  assert.deepEqual(f.log, [['reset', undefined], ['reset', undefined]]);
}));

test('a widget that cannot load holds back one press, not the person: Supabase decides', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.dom.act(() => f.w.props.onError('script-error'));
  await f.submit();
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  f.answers.push(CAPTCHA_ERROR);
  await f.submit();
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
  await f.submit();
  await f.submit();
  assert.deepEqual(f.log, [['password', undefined], ['password', undefined], ['go', '/history']]);
}));

test('default mode: sign-in, one-time link and reset show no bot check and send no token', () => withForm(LoginForm, {}, async (f) => {
  await f.press(OPEN); await f.fill();
  assert.equal(f.widgets(), 0);
  await f.press('Email me a one-time link');
  await f.press('Forgot password?');
  await f.submit();
  assert.deepEqual(f.log, [['otp', undefined], ['reset', undefined]]);
}));

test('default mode, but Supabase asks for a bot check: the form shows one and the next try works', () => withForm(LoginForm, {}, async (f) => {
  await f.press(OPEN); await f.fill();
  f.answers.push(CAPTCHA_ERROR);
  await f.submit();
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
  assert.equal(f.widgets(), 1);
  await f.solve('t1');
  await f.submit();
  assert.deepEqual(f.log, [['password', undefined], ['password', 't1'], ['go', '/history']]);
}));

test('Google needs no bot check and carries no token', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press('Continue with Google');
  assert.deepEqual(f.log, [['google', false]]);
  assert.equal(f.w.resets, 0);
}));

test('pressing Google leaves a completed bot check in place for the email form', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.solve('t1');
  f.answers.push({ name: 'AuthApiError', status: 500, code: 'unexpected_failure', message: 'x' });
  await f.press('Continue with Google');
  assert.equal(f.w.resets, 0);
  await f.submit();
  assert.deepEqual(f.log, [['google', false], ['password', 't1'], ['go', '/history']]);
}));

test('a token goes with its widget: folding the email options drops it', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.solve('t1');
  await f.press('Hide email options');
  await f.press(OPEN);
  await f.submit();
  assert.deepEqual(f.log, []);
}));

test('sign-up cut off by a dropped connection asks for a fresh check: the token may be spent', () => withForm(LoginForm, { initialMode: 'signup' }, async (f) => {
  await f.solve('t1');
  f.answers.push('offline');
  await f.submit();
  assert.equal(f.w.resets, 1);
  assert.equal(f.dom.find('button[type="submit"]').disabled, true);
}));

test('reset page: reminder, refusal and a fresh token, and no Google in its words', () => withForm(ResetForm, { botCheck: true }, async (f) => {
  await f.submit();
  assert.deepEqual([f.log, f.alert()], [[], copy.RESET_BOT_CHECK_NEEDED]);
  await f.solve('t1');
  f.answers.push({ error_code: 'BOT_CHALLENGE_FAILED', message: 'x' });
  await f.submit();
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
  assert.doesNotMatch(f.alert(), /Google/);
  await f.solve('t2');
  await f.submit();
  assert.deepEqual(f.log, [['/api/auth/reset-password-request', 't1'], ['/api/auth/reset-password-request', 't2']]);
  assert.match(f.dom.document.body.textContent, /Check your email/);
}));

test('reset page, default mode: no widget and no token, until the server asks for one', () => withForm(ResetForm, {}, async (f) => {
  assert.equal(f.widgets(), 0);
  f.answers.push({ error_code: 'BOT_CHALLENGE_FAILED', message: 'x' });
  await f.submit();
  assert.equal(f.widgets(), 1);
  await f.solve('t1');
  await f.submit();
  assert.deepEqual(f.log.map((l) => l[1]), [undefined, 't1']);
}));

test('/login turns the bot check on for every email action from the server value', async () => {
  const page = await loadLoginPage();
  const hint = /data-testid="bot-check-hint"/;
  assert.doesNotMatch(await page({ error: 'auth_link_expired' }), hint);
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  assert.match(await page({ error: 'auth_link_expired' }), hint);
  assert.doesNotMatch(await page({}), hint, 'folded: not loaded');
});

test('a Supabase 500 that names the captcha, with no code of its own, counts as a refused bot check', async () => {
  const { isCaptchaFailed } = await import('../src/lib/auth/captcha.ts');
  assert.equal(isCaptchaFailed({ status: 500, code: 'unexpected_failure', message: 'captcha verification process failed' }), true);
  assert.equal(isCaptchaFailed({ status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' }), false);
});

test('AUTH_CAPTCHA_MODE: only "supabase" turns it on', () => {
  for (const [v, want] of [[undefined, 'siteverify'], ['', 'siteverify'], ['on', 'siteverify'], [' Supabase ', 'supabase'], ['supabase', 'supabase']]) {
    if (v === undefined) delete process.env.AUTH_CAPTCHA_MODE; else process.env.AUTH_CAPTCHA_MODE = v;
    assert.equal(copy.authCaptchaMode(), want, String(v));
  }
});

// s29b auth-copy4 (1187 R1): Reset password has no Google button, so nothing on it names Google.
test('reset on /login with a song link waiting names no Google; Sign in still does', async () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  await withDom(async (dom) => {
    dom.window.localStorage.setItem('sl.pendingLink', JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce }));
    globalThis.__client = { auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } };
    try {
      await dom.mount(React.createElement(LoginForm, { initialMode: 'reset', returnTo: `/?resume=link&n=${nonce}` }));
      assert.ok(dom.find('[data-testid="login-link-waiting"]'), 'the waiting-song note is up');
      assert.doesNotMatch(dom.document.body.textContent, /Google/);
      await dom.act(async () => { [...dom.document.querySelectorAll('button')].find((b) => b.textContent === 'Back to sign in').click(); });
      assert.match(dom.find('[data-testid="login-link-waiting"]').textContent, /New here\? Google creates your free account in one step\./);
    } finally { delete globalThis.__client; }
  });
});
test('a Sign in bot check line does not carry its Google hint over to Reset password', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.submit(); assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  await f.press('Forgot password?');
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_NEEDED);
  await f.press('Back to sign in'); await f.solve('t1');
  f.answers.push({ code: 'captcha_failed', message: 'x' });
  await f.submit(); assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
  await f.press('Forgot password?');
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
}));
test('"Back to sign in" gives a Reset password bot check line its Sign in wording again', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  await f.submit(); assert.equal(f.alert(), copy.RESET_BOT_CHECK_NEEDED);
  await f.press('Back to sign in');
  assert.equal(f.dom.find('h1').textContent, 'Sign in');
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  await f.press('Forgot password?'); await f.fill(); await f.solve('t1');
  f.answers.push({ code: 'captcha_failed', message: 'x' });
  await f.submit(); assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
  await f.press('Back to sign in');
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
}));
test('another error line stays as it is on "Back to sign in"', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  await f.fill(); await f.solve('t1');
  f.answers.push({ name: 'AuthApiError', status: 500, code: 'unexpected_failure', message: 'x' });
  await f.submit();
  const line = f.alert();
  assert.ok(line && !/bot check/.test(line), line);
  await f.press('Back to sign in');
  assert.equal(f.alert(), line);
}));
test('reset on /login: solving the check clears the reminder', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  await f.submit(); assert.equal(f.alert(), copy.RESET_BOT_CHECK_NEEDED);
  await f.solve('t1'); assert.equal(f.alert(), null);
}));
test('a refused one-time link on Sign in keeps the Google hint', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill(); await f.solve('t1');
  f.answers.push({ code: 'captcha_failed', message: 'x' });
  await f.press('Email me a one-time link');
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
}));
test('reset sent screen: "Use a different email" focuses the form heading and leaves no notice', () => withForm(LoginForm, { initialMode: 'reset' }, async (f) => {
  await f.submit(); // as in a browser, the pressed button takes focus, then goes away with the screen
  await f.dom.act(() => f.dom.find('[data-testid="reset-sent-change"]').focus());
  await f.press('Use a different email');
  assert.equal(f.dom.document.activeElement, f.dom.find('h1'));
  assert.doesNotMatch(f.dom.document.body.textContent, /on its way/); assert.equal(f.dom.find('[role="status"]'), null);
}));
// 1187 R3: the two Google lines stay as they were on Sign in and Create account.
test('a Sign in bot check line keeps its Google hint on Create account', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.submit(); assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  await f.press('New here? Create account');
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
}));
test('the waiting-song note keeps its Google sentence, after a space, on Sign in and Create account', async () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  for (const initialMode of ['signin', 'signup']) {
    await withDom(async (dom) => {
      dom.window.localStorage.setItem('sl.pendingLink', JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce }));
      globalThis.__client = { auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), getSession: async () => ({ data: { session: null } }) } };
      globalThis.__w = { mounted: 0, resets: 0, props: null }; // Create account always draws the widget
      try {
        await dom.mount(React.createElement(LoginForm, { initialMode, returnTo: `/?resume=link&n=${nonce}` }));
        assert.match(dom.find('[data-testid="login-link-waiting"]').textContent, /It uses 1 of your monthly songs\. New here\? Google creates your free account in one step\./, initialMode);
        await dom.unmountAll();
      } finally { delete globalThis.__client; delete globalThis.__w; }
    });
  }
});
test('only Reset password rewrites a bot check line: Create account keeps the Google hint', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill();
  await f.submit(); assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
  await f.press('New here? Create account');
  assert.equal(f.alert(), copy.BOT_CHECK_NEEDED);
}));
test('another error line stays as it is when the view changes to Reset password', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill(); await f.solve('t1');
  f.answers.push({ name: 'AuthApiError', status: 500, code: 'unexpected_failure', message: 'x' });
  await f.submit();
  const line = f.alert();
  assert.ok(line);
  await f.press('Forgot password?');
  assert.equal(f.alert(), line);
}));
test('a bot check refusal that arrives after "Forgot password?" names no Google', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill(); await f.solve('t1');
  let answer;
  globalThis.__client.auth.signInWithPassword = () => new Promise((r) => { answer = r; });
  await f.submit();
  await f.press('Forgot password?');
  await f.dom.act(async () => { answer({ error: { code: 'captcha_failed', message: 'x' } }); await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(f.dom.find('h1').textContent, 'Reset password');
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
}));
test('Create account with a song link waiting keeps the Google sentence', async () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  await withDom(async (dom) => {
    dom.window.localStorage.setItem('sl.pendingLink', JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce }));
    globalThis.__w = { mounted: 0, resets: 0, props: null };
    globalThis.__client = { auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } };
    try {
      await dom.mount(React.createElement(LoginForm, { initialMode: 'signup', returnTo: `/?resume=link&n=${nonce}` }));
      assert.match(dom.find('[data-testid="login-link-waiting"]').textContent, /New here\? Google creates your free account in one step\./);
    } finally { delete globalThis.__client; delete globalThis.__w; }
  });
});
test('a bot check refusal that arrives after "Create account" keeps the Google hint', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill(); await f.solve('t1');
  let answer;
  globalThis.__client.auth.signInWithPassword = () => new Promise((r) => { answer = r; });
  await f.submit();
  await f.press('New here? Create account');
  await f.dom.act(async () => { answer({ error: { code: 'captcha_failed', message: 'x' } }); await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(f.dom.find('h1').textContent, 'Create account');
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
}));
test('a bot check refusal of the one-time link that arrives after "Forgot password?" names no Google', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.fill(); await f.solve('t1');
  let answer;
  globalThis.__client.auth.signInWithOtp = () => new Promise((r) => { answer = r; });
  await f.press('Email me a one-time link');
  await f.press('Forgot password?');
  await f.dom.act(async () => { answer({ error: { code: 'captcha_failed', message: 'x' } }); await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(f.alert(), copy.RESET_BOT_CHECK_REFUSED);
}));
test('a bot check refusal of a reset send that arrives after "Back to sign in" keeps the Google hint', () => withForm(LoginForm, { botCheck: true, initialMode: 'reset' }, async (f) => {
  await f.fill(); await f.solve('t1');
  let answer;
  globalThis.__client.auth.resetPasswordForEmail = () => new Promise((r) => { answer = r; });
  await f.submit();
  await f.press('Back to sign in');
  await f.dom.act(async () => { answer({ error: { code: 'captcha_failed', message: 'x' } }); await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(f.dom.find('h1').textContent, 'Sign in');
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
}));
test('a reset refusal that arrives after "Back to sign in" keeps the Google hint', () => withForm(LoginForm, { botCheck: true }, async (f) => {
  await f.press(OPEN); await f.press('Forgot password?'); await f.fill(); await f.solve('t1');
  let answer;
  globalThis.__client.auth.resetPasswordForEmail = () => new Promise((r) => { answer = r; });
  await f.submit();
  await f.press('Back to sign in');
  await f.dom.act(async () => { answer({ error: { code: 'captcha_failed', message: 'x' } }); await new Promise((r) => setTimeout(r, 0)); });
  assert.equal(f.dom.find('h1').textContent, 'Sign in');
  assert.equal(f.alert(), copy.BOT_CHECK_REFUSED);
}));
