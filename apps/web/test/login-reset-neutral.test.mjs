// LoginForm reset mode, mounted and submitted: a rate-limited registered address must read
// exactly like success (issue #773). A form that calls resetPasswordForEmail directly and
// throws the error would show the "too many tries" alert here instead.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';
import { RESET_LINK_SENT } from '../src/lib/auth/reset-link.ts';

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

async function screenAfter(result) {
  const calls = [];
  globalThis.__loginStub = { reset: async (email, opts) => { calls.push({ email, opts }); return result; } };
  try {
    let out;
    let origin;
    await withDom(async (dom) => {
      origin = globalThis.location.origin;
      await dom.mount(React.createElement(Form, { initialMode: 'reset' }));
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), TYPED); });
      await submit(dom);
      out = {
        alerts: dom.findAll('[role="alert"]').map((n) => n.textContent),
        statuses: dom.findAll('[role="status"]').map((n) => n.textContent),
      };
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
  assert.ok(rl.statuses.includes(RESET_LINK_SENT), `statuses: ${JSON.stringify(rl.statuses)}`);
  assert.deepEqual(rl.alerts, ok.alerts);
  assert.deepEqual(rl.statuses, ok.statuses);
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
});
