// 29B QA round 2, sign-up and sign-in findings (LoginForm, MOUNTED under happy-dom):
//   A-Q1  after Create account the page looked unchanged; now a "Check your email" screen.
//   B-Q4  after a sent confirmation the form still asked for the bot check; now no prompt at all.
//   A-Q4 / B-Q3  the switched-off Create account looked live; now dimmed, with a no-entry cursor.
//   A-Q2  /login promised "your song starts" after Back then Forward had dropped the saved link.
//   A-Q5  a 5xx from the sign-in service read "Check your connection".
// Each test fails if its fix is reverted. CANNOT COVER: real layout or contrast (dom.mjs says so).

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';
import { AUTH_OFFLINE, AUTH_SERVER_ERROR, LINK_NOT_KEPT } from '../src/lib/auth/login-errors.ts';
import { PENDING_LINK_KEY, pendingReturnTo } from '../src/lib/pending-link.ts';

const { React, Form } = await loadLoginFormComponent();

const EMAIL = 'new.person@example.com';
const tick = () => new Promise((r) => setTimeout(r, 0));
function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  set.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
}
const submitForm = (dom) => dom.act(async () => {
  const form = dom.find('form');
  form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
});
const alerts = (dom) => dom.findAll('[role="alert"]').map((n) => n.textContent);
const BOT_PROMPT = /Complete the bot check above to enable Create account/;

/** The sign-up form with a site key and a capturable widget; `body` gets the dom and the widget props. */
async function withSignup(body, reply = { ok: true, needs_confirmation: true }) {
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push([String(url), JSON.parse(init.body).hcaptcha_token]);
    return { ok: true, status: 200, json: async () => reply };
  };
  const widgets = [];
  process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = 'site';
  globalThis.__hcaptchaStub = (p) => { if (p) widgets.push(p); };
  try {
    await withDom(async (dom) => {
      Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
      await dom.mount(React.createElement(Form, { initialMode: 'signup' }));
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), EMAIL); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
      await body(dom, { widget: () => widgets.at(-1), sent });
    });
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.__hcaptchaStub;
    delete process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;
  }
}

test('A-Q1: a sent confirmation swaps the form for "Check your email", with the address and the spam folder', () => withSignup(async (dom, { widget, sent }) => {
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  assert.deepEqual(sent, [['/api/auth/signup', 'tok-1']], 'harness: the sign-up was sent with its token');
  assert.equal(dom.find('h1').textContent, 'Check your email');
  assert.equal(dom.document.activeElement, dom.find('h1'), 'the new heading takes focus, so the change is announced');
  const screen = dom.find('[data-testid="signup-sent"]');
  assert.ok(screen, 'the sent screen is shown');
  assert.match(screen.querySelector('strong').textContent, new RegExp(EMAIL.replace(/\./g, '\\.')));
  assert.match(screen.textContent, /Check your spam folder\./);
  assert.match(screen.textContent, /we will offer to send it again/, 'the way to a resend is named');
  // s29b auth-copy4 (Jon 2026-12-25): the confirmation link works on any device (it is a
  // token_hash link, lib/auth/confirm-link.ts), so the screen no longer asks for this browser.
  assert.equal(screen.querySelector('[role="status"]').textContent,
    `We sent a link to ${EMAIL}. Open the link to confirm your account. It works on any device.`);
  assert.doesNotMatch(screen.textContent, /this browser/);
  assert.equal(dom.find('form'), null, 'the filled form is gone');
  assert.equal(dom.find('input[type="password"]'), null, 'no password field left on screen');
}));

test('A-Q1: "Back to sign in" leaves the sent screen for the sign-in form, address kept, password not', () => withSignup(async (dom, { widget }) => {
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  await dom.act(async () => { dom.find('[data-testid="signup-sent-sign-in"]').click(); });
  assert.equal(dom.find('h1').textContent, 'Sign in');
  assert.equal(dom.find('input[type="email"]').value, EMAIL);
  assert.equal(dom.find('input[type="password"]').value, '');
}));

test('A-Q1: the sent screen names the address that was sent, not what the field holds by then', () => withSignup(async (dom, { widget }) => {
  let release;
  const stub = globalThis.fetch; // put back below: withDom refuses a fetch changed inside it
  globalThis.fetch = () => new Promise((r) => { release = () => r({ ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) }); });
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'someone.else@example.com'); });
  await dom.act(async () => { release(); await tick(); await tick(); });
  globalThis.fetch = stub;
  assert.equal(dom.find('[data-testid="signup-sent"] strong').textContent, EMAIL);
  assert.doesNotMatch(dom.document.body.textContent, /someone\.else@example\.com/);
}));

test('A-Q1: "Use a different email" brings the form back: address kept, password empty, bot check to do again', () => withSignup(async (dom, { widget, sent }) => {
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  await dom.act(async () => { dom.find('[data-testid="signup-sent-change"]').click(); });
  assert.equal(dom.find('h1').textContent, 'Create account');
  assert.equal(dom.find('input[type="email"]').value, EMAIL);
  assert.equal(dom.find('input[autocomplete="new-password"]').value, '');
  assert.equal(dom.find('button[type="submit"]').disabled, true, 'the spent token does not carry over');
  assert.match(dom.document.body.textContent, BOT_PROMPT);
  assert.equal(sent.length, 1, 'nothing more was sent');
}));

test('A-Q1: a sign-up refused by the server keeps the form and its error (no sent screen)', () => withSignup(async (dom, { widget }) => {
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  assert.equal(dom.find('[data-testid="signup-sent"]'), null);
  assert.equal(dom.find('h1').textContent, 'Create account');
  assert.deepEqual(alerts(dom).filter((t) => !/unavailable/.test(t)), ['Try again later.']);
}, { ok: false, error: 'Try again later.' }));

test('B-Q4: after the confirmation is sent, nothing asks for the bot check', () => withSignup(async (dom, { widget }) => {
  assert.match(dom.document.body.textContent, BOT_PROMPT, 'harness: the prompt shows before the check is done');
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  assert.doesNotMatch(dom.document.body.textContent, BOT_PROMPT);
  assert.doesNotMatch(dom.document.body.textContent, /bot check/i);
  assert.equal(dom.findAll('button').some((b) => b.textContent === 'Create account'), false, 'no Create account button to press again');
}));

test('A-Q4 / B-Q3: Create account looks switched off until the bot check is done, then looks live', () => withSignup(async (dom, { widget }) => {
  const submit = () => dom.find('button[type="submit"]');
  assert.equal(submit().disabled, true, 'harness: it is off before the check');
  assert.equal(submit().getAttribute('aria-disabled'), 'true');
  assert.equal(submit().style.opacity, '0.45', 'it is dimmed');
  assert.equal(submit().style.cursor, 'not-allowed', 'and has no hand cursor');
  await dom.act(async () => { widget().onVerify('tok-1'); });
  assert.equal(submit().disabled, false);
  assert.equal(submit().getAttribute('aria-disabled'), 'false');
  assert.equal(submit().style.opacity, '', 'full strength once it works');
  assert.equal(submit().style.cursor, 'pointer');
}));

// ─── A-Q2 ────────────────────────────────────────────────────────────────────
const NONCE = 'd'.repeat(32);
const saveLink = (dom) => dom.window.localStorage.setItem(PENDING_LINK_KEY,
  JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce: NONCE }));
const waiting = (dom) => dom.find('[data-testid="login-link-waiting"]');
const gone = (dom) => dom.find('[data-testid="login-link-gone"]');

test('A-Q2: with the saved link still here, /login promises the song', async () => {
  await withDom(async (dom) => {
    saveLink(dom);
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE) }));
    assert.match(waiting(dom).textContent, /your song starts straight away/);
    assert.equal(gone(dom), null);
  });
});

test('A-Q2: Back then Forward (the home page took the link out): no promise, and a plain "paste it again"', async () => {
  await withDom(async (dom) => {
    // A fresh load of /login after the link was taken out.
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE) }));
    assert.equal(waiting(dom), null, 'the page still promises a song that is gone');
    assert.equal(gone(dom).textContent, LINK_NOT_KEPT);
  });
});

test('A-Q2: Forward from the back/forward cache (no remount) also drops the promise', async () => {
  await withDom(async (dom) => {
    saveLink(dom);
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE) }));
    assert.ok(waiting(dom), 'harness: promised while the link is saved');
    dom.window.localStorage.removeItem(PENDING_LINK_KEY); // the home page settled it on Back
    await dom.act(async () => { dom.window.dispatchEvent(new dom.window.Event('pageshow')); });
    assert.equal(waiting(dom), null);
    assert.ok(gone(dom));
  });
});

test('A-Q2: a link saved for another round trip does not count', async () => {
  await withDom(async (dom) => {
    dom.window.localStorage.setItem(PENDING_LINK_KEY,
      JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce: 'e'.repeat(32) }));
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE) }));
    assert.equal(waiting(dom), null);
    assert.ok(gone(dom));
  });
});

test('A-Q2: no song marker, no song line of either kind', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Form, { returnTo: '/account' }));
    assert.equal(waiting(dom), null);
    assert.equal(gone(dom), null);
  });
});

test('A-Q2: beside a ?error= message neither song line shows', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE), initialError: 'auth_link_expired' }));
    assert.equal(waiting(dom), null);
    assert.equal(gone(dom), null);
  });
});

// ─── A-Q5 ────────────────────────────────────────────────────────────────────
const retryable = (status) => Object.assign(new Error(status ? `HTTP ${status}` : 'Failed to fetch'), { name: 'AuthRetryableFetchError', status });

for (const [label, err, want] of [
  ['503 (supabase-js: AuthRetryableFetchError, status 503)', retryable(503), AUTH_SERVER_ERROR],
  ['500 (supabase-js: AuthRetryableFetchError, status 500)', retryable(500), AUTH_SERVER_ERROR],
  ['500 with a JSON body (AuthApiError, status 500)', { name: 'AuthApiError', status: 500, code: 'unexpected_failure', message: 'Database error' }, AUTH_SERVER_ERROR],
  ['no answer at all (status 0) is still offline', retryable(0), AUTH_OFFLINE],
]) {
  test(`A-Q5 sign-in, ${label}`, async () => {
    globalThis.__loginStub = { password: async () => ({ data: null, error: err }) };
    try {
      await withDom(async (dom) => {
        await dom.mount(React.createElement(Form, {}));
        await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'whatever-1'); });
        await submitForm(dom);
        assert.deepEqual(alerts(dom), [want]);
      });
    } finally {
      delete globalThis.__loginStub;
    }
  });
}

test('A-Q5: the server line says it is on our end and never blames the connection', () => {
  assert.match(AUTH_SERVER_ERROR, /on our end/);
  assert.doesNotMatch(AUTH_SERVER_ERROR, /connection/i);
});
test('A-Q1: "Use a different email" puts focus on the form heading, not nowhere', () => withSignup(async (dom, { widget }) => {
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  const change = dom.find('[data-testid="signup-sent-change"]');
  await dom.act(async () => { change.focus(); change.click(); });
  assert.equal(dom.document.activeElement, dom.find('h1'));
}));
test('A-Q4: Create account stays switched off while the sign-up is in flight', () => withSignup(async (dom, { widget }) => {
  let release;
  const stub = globalThis.fetch; // put back below: withDom refuses a fetch changed inside it
  globalThis.fetch = () => new Promise((r) => { release = () => r({ ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) }); });
  await dom.act(async () => { widget().onVerify('tok-1'); });
  await submitForm(dom);
  const submit = dom.find('button[type="submit"]');
  const seen = [submit.disabled, submit.getAttribute('aria-disabled')];
  await dom.act(async () => { release(); await tick(); await tick(); });
  globalThis.fetch = stub;
  assert.deepEqual(seen, [true, 'true']);
}));
test('A-Q2: every pageshow checks again, not only the first', async () => {
  await withDom(async (dom) => {
    saveLink(dom);
    await dom.mount(React.createElement(Form, { returnTo: pendingReturnTo(NONCE) }));
    const show = () => dom.act(async () => { dom.window.dispatchEvent(new dom.window.Event('pageshow')); });
    await show();
    dom.window.localStorage.removeItem(PENDING_LINK_KEY);
    await show();
    assert.equal(dom.find('[data-testid="login-link-waiting"]'), null);
    assert.ok(dom.find('[data-testid="login-link-gone"]'));
  });
});
