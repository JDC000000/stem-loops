// LoginForm reset mode, mounted and submitted: a rate-limited registered address must read
// exactly like success (issue #773). A form that calls resetPasswordForEmail directly and
// throws the error would show the "too many tries" alert here instead.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';
import { ASK_AGAIN_WAIT } from '../src/lib/auth/reset-link.ts';

const TYPED = 'Jon@Example.com'; // mixed case: a transform of the address at the call site must fail
const { React, Form } = await loadLoginFormComponent();

function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  set.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
}
const submit = (dom) => dom.act(async () => {
  const form = dom.find('form');
  form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
});

// s29b auth-copy4 (Jon 2026-12-25): a sent reset ends on the "Check your email" screen. Its lines,
// the same for every address that gets the neutral answer.
const SENT_STATUS = `If ${TYPED} has an account, a reset link is on its way. Open the link to set a new password.`;
const SENT_HINT = `Can't find the email? Check your spam folder. ${ASK_AGAIN_WAIT}`;

async function screenAfter(result, email = TYPED, then) {
  const calls = [];
  globalThis.__loginStub = { reset: async (e, opts) => { calls.push({ email: e, opts }); return result; } };
  try {
    let out;
    let origin;
    await withDom(async (dom) => {
      origin = globalThis.location.origin;
      await dom.mount(React.createElement(Form, { initialMode: 'reset' }));
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), email); });
      await submit(dom);
      const sent = dom.find('[data-testid="reset-sent"]');
      out = {
        alerts: dom.findAll('[role="alert"]').map((n) => n.textContent),
        statuses: dom.findAll('[role="status"]').map((n) => n.textContent),
        sent: sent ? sent.textContent : null,
        focused: dom.document.activeElement === dom.find('h1') ? dom.find('h1').textContent : null,
      };
      if (then) out.then = await then(dom);
    });
    return { ...out, calls, origin };
  } finally {
    delete globalThis.__loginStub;
  }
}

const limited = { data: null, error: { name: 'AuthApiError', code: 'over_email_send_rate_limit', status: 429, message: 'email rate limit exceeded' } };

test('reset: a rate-limited registered address shows the same screen as success', async () => {
  const ok = await screenAfter({ data: {}, error: null });
  const rl = await screenAfter(limited);
  assert.deepEqual(rl.alerts, []);
  assert.deepEqual(rl.statuses, [SENT_STATUS]);
  assert.deepEqual(rl.alerts, ok.alerts);
  assert.deepEqual(rl.statuses, ok.statuses);
  assert.equal(rl.sent, ok.sent, 'the whole sent screen is the same');
  assert.equal(rl.calls.length, 1);
  assert.equal(rl.calls[0].email, TYPED);
  // The email must lead to the set-new-password page through the server callback: not the
  // /login return address the one-time link uses, and not the bare site address.
  assert.match(rl.origin, /^https?:\/\/[^/]+$/);
  assert.deepEqual(rl.calls[0].opts, {
    redirectTo: `${rl.origin}/auth/callback?type=recovery&next=%2Faccount%2Freset-password`,
  });
  assert.deepEqual(ok.calls[0].opts, rl.calls[0].opts);
});

test('reset: the per-IP limit still shows the rate-limit alert', async () => {
  const r = await screenAfter({ data: null, error: { name: 'AuthApiError', code: 'over_request_rate_limit', status: 429, message: 'x' } });
  assert.equal(r.alerts.length, 1);
  assert.doesNotMatch(r.statuses.join('|'), /reset link is on its way/);
  assert.equal(r.sent, null, 'an error stays on the form: no "Check your email" screen');
});

// s29b auth-copy4 (Jon 2026-12-25): reset, after sending, shows the same "Check your email" screen
// as sign-up: address shown, spam hint, "Use a different email" and "Back to sign in".
test('reset: a sent link swaps the form for "Check your email" with the address, the spam hint and both ways back', async () => {
  const r = await screenAfter({ data: {}, error: null });
  assert.ok(r.sent, 'the sent screen is shown');
  assert.equal(r.focused, 'Check your email', 'the new heading takes focus, so the change is announced');
  assert.equal(r.sent, `Check your email${SENT_STATUS}${SENT_HINT}Use a different emailBack to sign in`);
  assert.deepEqual(r.alerts, []);
});

test('reset: the sent screen never says whether the address has an account', async () => {
  // The auth server answers 200 for an unknown address and for a known one, and 429
  // over_email_send_rate_limit for a known one pressed twice. All three must read the same.
  const screens = [];
  for (const result of [{ data: {}, error: null }, limited, { data: null, error: null }]) {
    screens.push((await screenAfter(result, 'nobody@example.com')).sent);
  }
  assert.ok(screens[0], 'harness: the sent screen is shown');
  assert.deepEqual(screens, [screens[0], screens[0], screens[0]]);
  assert.match(screens[0], /^Check your emailIf nobody@example\.com has an account, /);
  assert.doesNotMatch(screens[0], /we sent|no account|not registered|does not have/i);
});

test('reset: "Use a different email" brings the reset form back with the address kept and focus on its heading', async () => {
  const r = await screenAfter({ data: {}, error: null }, TYPED, async (dom) => {
    await dom.act(async () => { dom.find('[data-testid="reset-sent-change"]').click(); });
    return {
      heading: dom.find('h1').textContent,
      focused: dom.document.activeElement === dom.find('h1'),
      email: dom.find('input[type="email"]').value,
      sentGone: dom.find('[data-testid="reset-sent"]') === null,
      submit: dom.find('button[type="submit"]').textContent,
    };
  });
  assert.deepEqual(r.then, { heading: 'Reset password', focused: true, email: TYPED, sentGone: true, submit: 'Send reset link' });
  assert.equal(r.calls.length, 1, 'nothing more was sent');
});

test('reset: "Back to sign in" leaves the sent screen for the sign-in form', async () => {
  const r = await screenAfter({ data: {}, error: null }, TYPED, async (dom) => {
    await dom.act(async () => { dom.find('[data-testid="reset-sent-sign-in"]').click(); });
    return { heading: dom.find('h1').textContent, focused: dom.document.activeElement === dom.find('h1'), email: dom.find('input[type="email"]').value };
  });
  assert.deepEqual(r.then, { heading: 'Sign in', focused: true, email: TYPED });
});
