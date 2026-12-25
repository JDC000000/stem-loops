// Run: pnpm --filter web test
//
// QA A-11 (track A, 2026-11-18): after a server error ("If you already have an account,
// sign in instead…"), editing the password and submitting showed the browser's
// "Please lengthen this text…" bubble AND the old red error together: the error was
// cleared only when a new request started. Every form error now clears as soon as a
// field it describes changes. REAL LoginForm, happy-dom, real React events.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';
import {
  AUTH_BAD_CREDENTIALS, AUTH_NOT_CONFIRMED, LOGIN_ERROR_COPY,
  RESEND_CAPTCHA_HINT, RESEND_CONFIRMATION_LABEL, RESEND_CONFIRMATION_SENT,
} from '../src/lib/auth/login-errors.ts';
import { MAGIC_LINK_SENT } from '../src/lib/auth/magic-link.ts';
import { rememberEmail } from '../src/lib/auth/remembered-email.ts';
import { validatePassword, validateSignupEmail } from '../src/lib/auth/password-rules.ts';

const { React, Form } = await loadLoginFormComponent();
function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  set.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
}
const alerts = (dom) => dom.findAll('[role="alert"]').map((n) => n.textContent).filter((t) => !/Sign-up is unavailable/.test(t));
const SERVER = 'If you already have an account, sign in instead — or wait a minute and try again.';

for (const field of ['input[type="email"]', 'input[autocomplete="new-password"]']) {
  test(`A-11: a server error clears when the person edits ${field}`, async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) });
    try {
      await withDom(async (dom) => {
        await dom.mount(React.createElement(Form, { initialMode: 'signup' }));
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
        await dom.act(async () => {
          const form = dom.find('form');
          form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 0));
        });
        assert.deepEqual(alerts(dom), [SERVER], 'harness: the server error is shown first');
        assert.ok(dom.find('[data-testid="signup-sign-in"]'), 'harness: with its Sign in link');
        await dom.act(async () => { typeInto(dom.find(field), 'abc'); });
        assert.deepEqual(alerts(dom), [], 'the stale server error is still on screen after an edit');
        assert.equal(dom.find('[data-testid="signup-sign-in"]'), null, 'its Sign in link is still on screen');
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

// ─── #887: run() starts every action from a clean screen ───────────────────────────────────
//
// run() resets error, notice, the Sign in offer, the link-failed note and the resend offer before
// the action starts. Removing any one of those resets must show up on screen, so each is pinned
// by a retry that does NOT edit a field (editing goes through clearError and would hide the gap).

const BAD_CREDS = { name: 'AuthApiError', code: 'invalid_credentials', status: 400 };
const NOT_CONFIRMED = { name: 'AuthApiError', code: 'email_not_confirmed', status: 400 };
const tick = () => new Promise((r) => setTimeout(r, 0));
const statuses = (dom) => dom.findAll('[role="status"]').map((n) => n.textContent).filter((t) => !/bot check/.test(t));
const byText = (dom, text) => dom.findAll('button').find((b) => b.textContent === text);
const click = (dom, el) => dom.act(async () => { el.click(); await tick(); });
async function submitForm(dom) {
  await dom.act(async () => {
    const form = dom.find('form');
    form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
  });
}
async function fillSignIn(dom, email = 'jon@example.com') {
  await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
  await dom.act(async () => { typeInto(dom.find('input[type="email"]'), email); });
  await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); });
}
/** Script the sign-in call: each entry is what signInWithPassword resolves with, in order. */
function scriptPassword(...replies) {
  const calls = [];
  globalThis.__loginStub = { ...globalThis.__loginStub, password: async (...a) => { calls.push(a); return replies[Math.min(calls.length, replies.length) - 1]; } };
  return calls;
}

test('#887 a sign-in error is gone once the next, unedited attempt succeeds', async () => {
  scriptPassword({ data: null, error: BAD_CREDS }, { data: {}, error: null });
  try {
    await withDom(async (dom) => {
      const assigned = [];
      Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: (u) => { assigned.push(u); } });
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom);
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS], 'harness: the first attempt shows its error');
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [], 'the stale error is still on screen after a successful retry');
      assert.deepEqual(assigned, ['/history'], 'harness: the retry did sign in');
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#887 a sign-in error is gone once the one-time link is sent, and the notice replaces it', async () => {
  scriptPassword({ data: null, error: BAD_CREDS });
  globalThis.__loginStub.otp = async () => ({ error: null });
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom);
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS], 'harness: the error is shown first');
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.deepEqual(alerts(dom), [], 'the stale sign-in error is still on screen after the link was sent');
      assert.deepEqual(statuses(dom), [MAGIC_LINK_SENT]);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#887 a notice is gone once the next action fails, and once the next action succeeds without one', async () => {
  for (const [reply, expectAlerts] of [[{ data: null, error: BAD_CREDS }, [AUTH_BAD_CREDENTIALS]], [{ data: {}, error: null }, []]]) {
    scriptPassword(reply);
    globalThis.__loginStub.otp = async () => ({ error: null });
    try {
      await withDom(async (dom) => {
        Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
        await dom.mount(React.createElement(Form, {}));
        await fillSignIn(dom);
        await click(dom, byText(dom, 'Email me a one-time link'));
        assert.deepEqual(statuses(dom), [MAGIC_LINK_SENT], 'harness: the notice is shown first');
        await submitForm(dom);
        assert.deepEqual(alerts(dom), expectAlerts);
        assert.deepEqual(statuses(dom), [], 'the stale notice is still on screen after the next action');
      });
    } finally {
      delete globalThis.__loginStub;
    }
  }
});

test('#887 the Resend confirmation offer is gone after the next sign-in or one-time-link action', async () => {
  for (const next of ['signin-fails-otherwise', 'signin-succeeds', 'magic-link']) {
    scriptPassword({ data: null, error: NOT_CONFIRMED }, next === 'signin-succeeds' ? { data: {}, error: null } : { data: null, error: BAD_CREDS });
    globalThis.__loginStub.otp = async () => ({ error: null });
    try {
      await withDom(async (dom) => {
        Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
        await dom.mount(React.createElement(Form, {}));
        await fillSignIn(dom);
        await submitForm(dom);
        assert.deepEqual(alerts(dom), [AUTH_NOT_CONFIRMED], 'harness: not confirmed is shown first');
        assert.ok(dom.find('[data-testid="login-resend"]'), 'harness: with the resend offer');
        if (next === 'magic-link') await click(dom, byText(dom, 'Email me a one-time link'));
        else await submitForm(dom);
        assert.equal(dom.find('[data-testid="login-resend"]'), null, `the resend offer is still on screen after ${next}`);
      });
    } finally {
      delete globalThis.__loginStub;
    }
  }
});

test('#887 the Sign in offer goes with the old error when the next attempt fails without it', async () => {
  // Sign-up fails with sign_in:true (the Sign in link appears), then fails again without it.
  const replies = [
    { ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) },
    { ok: false, status: 200, json: async () => ({ ok: false, error: 'Try again in a minute.' }) },
  ];
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => replies[n++];
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, { initialMode: 'signup' }));
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [SERVER], 'harness: the first error');
      assert.ok(dom.find('[data-testid="signup-sign-in"]'), 'harness: with its Sign in link');
      await submitForm(dom);
      assert.deepEqual(alerts(dom), ['Try again in a minute.']);
      assert.equal(dom.find('[data-testid="signup-sign-in"]'), null, 'the Sign in link outlived the error it belonged to');
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

const NONCE = 'c'.repeat(32);
const PENDING_DEST = `/?resume=link&n=${NONCE}`;
// 29B round 2 A-Q2: /login shows the waiting song (and "Not your song?") only while this browser
// still holds the saved link, so a test that needs them saves one first.
const saveWaitingLink = (dom) => dom.window.localStorage.setItem('sl.pendingLink',
  JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', at: Date.now(), nonce: NONCE }));
const LINK_URL = 'http://localhost:3000/login?code=deadbeef';

test('#887 the failed-link note is dropped when the next attempt shows its own error', async () => {
  globalThis.__loginStub = { session: async () => null };
  scriptPassword({ data: null, error: BAD_CREDS });
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, { returnTo: PENDING_DEST }));
      for (let i = 0; i < 4; i++) await dom.act(async () => { await tick(); });
      assert.deepEqual(alerts(dom), [LOGIN_ERROR_COPY.auth_signin_link_failed], 'harness: the link failed');
      assert.ok(dom.find('[data-testid="login-link-note"]'), 'harness: with its note about the waiting song');
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); });
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS]);
      assert.equal(dom.find('[data-testid="login-link-note"]'), null, 'the old link note sits under a new, unrelated error');
    }, { url: LINK_URL });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#887 after an attempt the link is no longer "failed": dropping the waiting song does not bring the note or the remembered address back', async () => {
  globalThis.__loginStub = { session: async () => null };
  scriptPassword({ data: null, error: BAD_CREDS });
  try {
    await withDom(async (dom) => {
      rememberEmail(dom.window.localStorage, 'old@example.com');
      saveWaitingLink(dom);
      await dom.mount(React.createElement(Form, { returnTo: PENDING_DEST }));
      for (let i = 0; i < 4; i++) await dom.act(async () => { await tick(); });
      assert.equal(dom.find('input[type="email"]').value, 'old@example.com', 'harness: the failed link prefilled the address');
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); });
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS]);
      // The person empties the field, then drops the waiting song: that re-runs the failed-link
      // effect if (and only if) the form still believes the link failed.
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), ''); });
      await click(dom, dom.find('[data-testid="login-link-drop"]'));
      assert.equal(dom.find('input[type="email"]').value, '', 'the old remembered address came back after the failed-link state was over');
    }, { url: LINK_URL });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#887 only a password sign-in offers Resend confirmation: a one-time link refused as "not confirmed" does not', async () => {
  globalThis.__loginStub = { otp: async () => ({ error: NOT_CONFIRMED }) };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom);
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.deepEqual(alerts(dom), [AUTH_NOT_CONFIRMED], 'harness: the refusal is shown');
      assert.equal(dom.find('[data-testid="login-resend"]'), null, 'a resend offer was made for a non-password action');
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#887 a late failed-link error after a clean retry carries no stale Sign in offer', async () => {
  // The QW-6 effect sets its error after an awaited getSession(), outside run(): only run()'s own
  // setOfferSignIn(false) can have cleared the Sign in link by then.
  let releaseSession;
  globalThis.__loginStub = { session: () => new Promise((r) => { releaseSession = () => r(null); }) };
  const replies = [
    { ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) },
    // Signed straight in (navigation stubbed below): a confirmation would swap the form for the
    // "Check your email" screen (A-Q1), and this test is about the form's own error line.
    { ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: false }) },
  ];
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => replies[Math.min(n++, replies.length - 1)];
  try {
    await withDom(async (dom) => {
      Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
      await dom.mount(React.createElement(Form, { initialMode: 'signup' }));
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [SERVER], 'harness: the first attempt shows its error');
      assert.ok(dom.find('[data-testid="signup-sign-in"]'), 'harness: with its Sign in link');
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [], 'harness: the unedited retry cleared the error');
      assert.equal(n, 2, 'harness: both attempts reached the server');
      await dom.act(async () => { releaseSession(); for (let i = 0; i < 4; i++) await tick(); });
      assert.deepEqual(alerts(dom), [LOGIN_ERROR_COPY.auth_signin_link_failed], 'harness: the late link-failed error is shown');
      assert.equal(dom.find('[data-testid="signup-sign-in"]'), null, 'stale Sign in offer shown beside link-failed error');
    }, { url: LINK_URL });
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.__loginStub;
  }
});

test('#887 the old error is gone while the unedited retry is still in flight', async () => {
  let release; let n = 0;
  globalThis.__loginStub = { password: () => (n++ === 0 ? Promise.resolve({ data: null, error: BAD_CREDS })
    : new Promise((r) => { release = () => r({ data: null, error: BAD_CREDS }); })) };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom);
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS], 'harness: the first attempt shows its error');
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [], 'the old error is still on screen while the retry is in flight');
      await dom.act(async () => { release(); await tick(); });
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS]);
    });
  } finally { delete globalThis.__loginStub; }
});

test('#887 the one-time link without an email asks for it and sends nothing', async () => {
  let sent = 0;
  globalThis.__loginStub = { otp: async () => { sent += 1; return { error: null }; } };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.deepEqual(alerts(dom), ['Enter your email first.']);
      assert.equal(sent, 0, 'a link was requested for an empty address');
      assert.deepEqual(statuses(dom), []);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

// ─── #911: pins the two gaps the #906 reviews found ────────────────────────────────────────

// clearError() hides the Sign in offer itself. Hiding it behind `error &&` is not enough: a
// rules-failing resubmit sets an error WITHOUT going through run(), so a Sign in offer that
// outlived the edit comes back beside the new, unrelated error.
for (const [field, bad, rule] of [
  ['input[autocomplete="new-password"]', 'abc', validatePassword],
  ['input[type="email"]', 'jon@', validateSignupEmail],
]) {
  test(`#911 editing ${field} drops the Sign in offer for good: a rules-failing resubmit shows only its own error`, async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) });
    try {
      await withDom(async (dom) => {
        await dom.mount(React.createElement(Form, { initialMode: 'signup' }));
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
        await submitForm(dom);
        assert.deepEqual(alerts(dom), [SERVER], 'harness: the server error is shown first');
        assert.ok(dom.find('[data-testid="signup-sign-in"]'), 'harness: with its Sign in link');
        await dom.act(async () => { typeInto(dom.find(field), bad); });
        await submitForm(dom);
        const expected = rule(bad);
        assert.ok(expected, 'harness: the edited value breaks the sign-up rules');
        assert.deepEqual(alerts(dom), [expected], 'harness: the resubmit shows the rules error, not a server round trip');
        assert.equal(dom.find('[data-testid="signup-sign-in"]'), null, 'the Sign in link came back beside the rules error');
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

// run() clears the notice when an action STARTS, not when it settles: a "link sent" line must not
// stay up while the next action is still in flight. #933 (#927 residue): run() is shared by every
// action, so a per-action guard on that clear (skip it for sign-up, say) must fail a test too.
// Each row: the mode the form is in, how the action starts, its busy label, the stub that holds
// it in flight, and what the screen shows once it settles.
// 'resend' has no row: its button shows only after a refused sign-in (which itself clears the
// notice) and hides once a resend succeeds, so it can never start with a notice on screen.
// 29B round 2 A-Q1: a sign-up that needs confirmation now ends on the "Check your email" screen;
// its status line names the address.
// s29b auth-copy4 (Jon 2026-12-25): the link works on any device; a reset ends on its own "Check your
// email" screen too, whose status line says "If ... has an account" for every address.
const SIGNUP_SENT = 'We sent a link to jon@example.com. Open the link to confirm your account. It works on any device.';
const RESET_SENT = 'If jon@example.com has an account, a reset link is on its way. Open the link to set a new password.';
const IN_FLIGHT = [
  { action: 'signin', mode: 'signin', label: 'Signing in…', start: submitForm,
    hold: (s, done) => { s.password = () => new Promise((r) => { done(() => r({ data: null, error: BAD_CREDS })); }); },
    alerts: [AUTH_BAD_CREDENTIALS], statuses: [] },
  { action: 'signup', mode: 'signup', label: 'Creating account…', start: submitForm,
    hold: (s, done) => {
      globalThis.fetch = () => new Promise((r) => { done(() => r({ ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) })); });
    },
    alerts: [], statuses: [SIGNUP_SENT] },
  { action: 'reset', mode: 'reset', label: 'Sending reset link…', start: submitForm,
    hold: (s, done) => { s.reset = () => new Promise((r) => { done(() => r({ error: null })); }); },
    alerts: [], statuses: [RESET_SENT] },
  { action: 'magic', mode: 'signin', label: 'Sending link…', start: (dom) => click(dom, byText(dom, 'Email me a one-time link')),
    // The first one-time link (the one that puts the notice up) answers at once; the second is held.
    hold: (s, done) => {
      let n = 0;
      s.otp = () => (++n === 1 ? Promise.resolve({ error: null }) : new Promise((r) => { done(() => r({ error: null })); }));
    },
    alerts: [], statuses: [MAGIC_LINK_SENT] },
  { action: 'google', mode: 'signin', label: 'Opening Google…', start: (dom) => click(dom, dom.find('[data-testid="login-google"]')),
    hold: (s, done) => { s.oauth = () => new Promise((r) => { done(() => r({ error: null })); }); },
    alerts: [], statuses: [] },
];
// #941 (#940 residue F1): Google runs in every mode, so a guard that skips the clear for it outside
// sign-in mode must fail too. One row per mode. R3 (Jon 2026-12-24): the one-time link is offered
// on Sign in only, so it has no sign-up or reset row (login-form.test.mjs pins that it is gone there).
// s29b auth-copy4 (Jon 2026-12-25): Reset password offers no Google button, so no reset row either.
for (const base of IN_FLIGHT.filter((r) => r.action === 'google')) {
  for (const mode of ['signup']) IN_FLIGHT.push({ ...base, mode, issue: '#941' });
}

for (const row of IN_FLIGHT) {
  const name = row.action === 'signin'
    ? '#911 the "link sent" notice is gone while the next sign-in is still in flight'
    : `${row.issue ?? '#933'} the "link sent" notice is gone while ${row.action} (${row.mode} mode) is still in flight`;
  test(name, async () => {
    const realFetch = globalThis.fetch;
    let release;
    globalThis.__loginStub = { otp: async () => ({ error: null }) };
    row.hold(globalThis.__loginStub, (fn) => { release = fn; });
    try {
      await withDom(async (dom) => {
        Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
        // R3: the one-time link is on Sign in only, so the notice is put up there and the form is then
        // switched to the row's mode with its own button (a mode change keeps the notice on screen).
        await dom.mount(React.createElement(Form, { initialMode: 'signin' }));
        await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); });
        await click(dom, byText(dom, 'Email me a one-time link'));
        if (row.mode === 'signup') await click(dom, byText(dom, 'New here? Create account'));
        if (row.mode === 'reset') await click(dom, byText(dom, 'Forgot password?'));
        assert.ok(byText(dom, row.mode === 'signup' ? 'Create account' : row.mode === 'reset' ? 'Send reset link' : 'Sign in'), `harness: the form is in ${row.mode} mode`);
        assert.deepEqual(statuses(dom), [MAGIC_LINK_SENT], 'harness: the notice is shown first');
        assert.deepEqual(alerts(dom), [], 'harness: no error before the next action');
        await row.start(dom);
        assert.ok(byText(dom, row.label), `harness: ${row.action} is still in flight`);
        assert.equal(typeof release, 'function', `harness: ${row.action} reached its held stub`);
        assert.deepEqual(statuses(dom), [], `the stale "link sent" notice is still on screen while ${row.action} runs`);
        await dom.act(async () => { release(); await tick(); });
        assert.deepEqual(alerts(dom), row.alerts);
        assert.deepEqual(statuses(dom), row.statuses);
      });
    } finally {
      globalThis.fetch = realFetch;
      delete globalThis.__loginStub;
    }
  });
}

test('#941 the in-flight table covers every action that can start with a notice up, in every mode it runs in', () => {
  // T6: the table above must not shrink back to one mode or one action. 'resend' is the only
  // action left out (see the next tests); sign-up and reset only start in their own mode, and the
  // one-time link only on Sign in (R3).
  assert.deepEqual(IN_FLIGHT.map((r) => `${r.action}/${r.mode}`).sort(), [
    'google/signin', 'google/signup', 'magic/signin',
    'reset/reset', 'signin/signin', 'signup/signup',
  ]);
});

// ─── #941: every notice clears when the next action starts, whatever else is on screen ─────
//
// F2: run() drops the notice whatever it says, not only the one-time-link line. F3/F4/F7: it does
// so whether the email options are folded, an error is on screen, or a password was typed.
// Each row puts its notice up its own way; the next action is then Google, held in flight (it
// runs in every mode, needs no email and is never disabled by the email options being folded).
const RESEND_SITE_KEY = 'site';
// React's dev build calls a function component with no props once, to build the stack for its
// first "cannot be given refs" warning (HCaptcha is given a ref). Keep only real renders.
const captureWidgets = (widgets) => (p) => { if (p) widgets.push(p); };
async function openEmail(dom) { await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); }); }
async function typeEmail(dom, email = 'jon@example.com') { await dom.act(async () => { typeInto(dom.find('input[type="email"]'), email); }); }
async function typePassword(dom) { await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); }); }
const sendLink = (dom) => click(dom, byText(dom, 'Email me a one-time link'));
const NOTICE_STATES = [
  // F2: the notices run() can put up, each in the mode that puts it up. 29B round 2 A-Q1: a
  // sign-up confirmation is no longer a notice: the "Check your email" screen replaces the whole
  // form (signup-sent.test.mjs), so no action can follow it on the same screen. s29b auth-copy4:
  // the same now holds for a sent reset link (login-reset-neutral.test.mjs).
  { name: 'the one-time link notice', mode: 'signin', notice: MAGIC_LINK_SENT,
    up: async (dom) => { await openEmail(dom); await typeEmail(dom); await typePassword(dom); await sendLink(dom); } },
  { name: 'the resent-confirmation notice', mode: 'signin', notice: RESEND_CONFIRMATION_SENT, resend: true,
    stub: (s) => { s.password = async () => ({ data: null, error: NOT_CONFIRMED }); },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    up: async (dom, widgets) => {
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_NOT_CONFIRMED], 'harness: the refused sign-in offers a resend');
      await dom.act(async () => { widgets.at(-1).onVerify('tok-1'); });
      await click(dom, byText(dom, RESEND_CONFIRMATION_LABEL));
    } },
  // F3/F4/F7: the one-time link notice, with something else about the screen changed.
  { name: 'the one-time link notice with the email options folded again', mode: 'signin', notice: MAGIC_LINK_SENT,
    up: async (dom) => {
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await sendLink(dom);
      await openEmail(dom);
      assert.equal(dom.find('#login-email').hidden, true, 'harness: the email options are folded');
    } },
  { name: 'the one-time link notice beside an error', mode: 'signin', notice: MAGIC_LINK_SENT, error: 'Enter your email first.',
    up: async (dom) => {
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await sendLink(dom);
      await typeEmail(dom, '');
      await sendLink(dom);
    } },
  { name: 'the one-time link notice with no password typed', mode: 'signin', notice: MAGIC_LINK_SENT,
    up: async (dom) => {
      await openEmail(dom); await typeEmail(dom); await sendLink(dom);
      assert.equal(dom.find('input[type="password"]').value, '', 'harness: no password typed');
    } },
  // Review R1: a sign-up refused by the password rule never reaches run(), so its error sits beside
  // the notice; the next action clears both. R3: the link is sent on Sign in (the only place it is
  // offered), then "New here? Create account"; Google is the one other action sign-up offers.
  { name: 'the one-time link notice beside a sign-up rules error', mode: 'signup', mount: 'signin', notice: MAGIC_LINK_SENT, error: validatePassword('abc'), next: [],
    up: async (dom) => {
      await openEmail(dom); await typeEmail(dom); await sendLink(dom);
      await click(dom, byText(dom, 'New here? Create account'));
      await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'abc'); }); await submitForm(dom);
    } },
  // Review R1 B3 (X11, X16): the clear does not depend on where the form returns to. Sent here
  // with a song link waiting (return_to is not the default, and linkWaiting is true).
  { name: 'the one-time link notice with a song link waiting', mode: 'signin', notice: MAGIC_LINK_SENT, returnTo: PENDING_DEST,
    before: saveWaitingLink,
    up: async (dom) => {
      assert.ok(dom.find('[data-testid="login-link-waiting"]'), 'harness: a song link is waiting');
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await sendLink(dom);
    } },
  // Review 28B sonnet R1 B1 (S7): nor on a resend bot-check token solved earlier (resendToken stays set after run('magic')).
  { name: 'the one-time link notice with a resend bot check solved earlier', mode: 'signin', notice: MAGIC_LINK_SENT, captcha: true, next: [],
    stub: (s) => { s.password = async () => ({ data: null, error: NOT_CONFIRMED }); },
    up: async (dom, widgets) => {
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await submitForm(dom);
      await dom.act(async () => { widgets.at(-1).onVerify('tok-1'); });
      await sendLink(dom);
    } },
  // Review R1 B3 (X15): nor on an error AND folded email options together.
  { name: 'the one-time link notice beside an error with the email options folded again', mode: 'signin', notice: MAGIC_LINK_SENT, error: 'Enter your email first.',
    up: async (dom) => {
      await openEmail(dom); await typeEmail(dom); await typePassword(dom); await sendLink(dom);
      await typeEmail(dom, '');
      await sendLink(dom);
      await openEmail(dom);
      assert.equal(dom.find('#login-email').hidden, true, 'harness: the email options are folded');
    } },
];
// Review R1: Google is not the only next action. Each notice that is not the one-time-link line is
// also followed by every other action its mode offers (IN_FLIGHT already does that for the link line).
// R3: Reset password and Create account no longer offer the one-time link, so it follows only the
// Sign in notice.
const AFTER_NOTICE = { [RESEND_CONFIRMATION_SENT]: ['signin', 'magic'] };
const NOTICE_RUNS = NOTICE_STATES.flatMap((row) => ['google', ...(row.next ?? AFTER_NOTICE[row.notice] ?? [])].map((action) => [row, action]));
const heldLink = (s, done) => { s.otp = () => new Promise((r) => { done(() => r({ error: null })); }); };

test('#941 each notice is followed by Google and by every other action listed for it', () => {
  assert.deepEqual(NOTICE_RUNS.filter(([, a]) => a !== 'google').map(([r, a]) => `${r.name}/${a}`).sort(), [
    'the resent-confirmation notice/magic', 'the resent-confirmation notice/signin',
  ]);
  assert.equal(NOTICE_RUNS.filter(([, a]) => a === 'google').length, NOTICE_STATES.length);
});

test('#941 the notice table puts up each of the two notices run() can show', () => {
  // T6: one row per notice text, so the table cannot shrink back to the one-time-link line.
  // s29b auth-copy4: the reset line is no longer a notice; the "Check your email" screen replaces
  // the form (login-reset-neutral.test.mjs), as sign-up's does.
  assert.deepEqual([...new Set(NOTICE_STATES.map((r) => r.notice))].sort(),
    [MAGIC_LINK_SENT, RESEND_CONFIRMATION_SENT].sort());
});

for (const [row, action] of NOTICE_RUNS) {
  const next = IN_FLIGHT.find((r) => r.action === action && r.mode === row.mode);
  test(`#941 ${row.name} is gone while ${action === 'google' ? 'Google' : action} is still in flight`, async () => {
    const realFetch = globalThis.fetch;
    const widgets = [];
    let release;
    globalThis.__loginStub = { otp: async () => ({ error: null }),
      oauth: () => new Promise((r) => { release = () => r({ error: null }); }) };
    row.stub?.(globalThis.__loginStub);
    if (row.fetch) globalThis.fetch = row.fetch;
    if (row.resend || row.captcha) {
      process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = RESEND_SITE_KEY;
      globalThis.__hcaptchaStub = captureWidgets(widgets);
    }
    try {
      await withDom(async (dom) => {
        Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
        row.before?.(dom);
        await dom.mount(React.createElement(Form, { initialMode: row.mount ?? row.mode, returnTo: row.returnTo }));
        await row.up(dom, widgets);
        assert.deepEqual(statuses(dom).filter((t) => t !== RESEND_CAPTCHA_HINT), [row.notice], 'harness: the notice is shown first');
        assert.deepEqual(alerts(dom), row.error ? [row.error] : [], 'harness: the screen before the next action');
        if (action !== 'google') (action === 'magic' ? heldLink : next.hold)(globalThis.__loginStub, (fn) => { release = fn; });
        await next.start(dom);
        assert.ok(byText(dom, next.label), `harness: ${action} is still in flight`);
        assert.equal(typeof release, 'function', `harness: ${action} reached its held stub`);
        assert.deepEqual(statuses(dom), [], `${row.name} is still on screen while ${action} runs`);
        assert.deepEqual(alerts(dom), [], `the old error is still on screen while ${action} runs`);
        await dom.act(async () => { release(); await tick(); });
        assert.deepEqual(statuses(dom), next.statuses);
        assert.deepEqual(alerts(dom), next.alerts);
        globalThis.fetch = row.fetch ?? realFetch; // the sign-up hold swaps fetch inside withDom
      });
    } finally {
      globalThis.fetch = realFetch;
      delete globalThis.__loginStub;
      delete globalThis.__hcaptchaStub;
      delete process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;
    }
  });
}

// Why 'resend' has no IN_FLIGHT row (sonnet, #940): a notice and the Resend button are never on
// screen together, so resend never starts with a notice up. Walk every way into and out of the
// resend offer and check that at each step.
test('#941 the Resend button and a notice are never on screen together, so resend never starts with a notice up', async () => {
  const replies = [{ data: null, error: NOT_CONFIRMED }, { data: null, error: NOT_CONFIRMED }];
  let n = 0;
  const realFetch = globalThis.fetch;
  const widgets = [];
  const resendReplies = [
    { ok: false, status: 429, json: async () => ({ ok: false, message: 'Too many tries.' }) },
    { ok: true, status: 200, json: async () => ({ ok: true }) },
  ];
  let r = 0;
  globalThis.fetch = async () => resendReplies[r++];
  globalThis.__loginStub = { otp: async () => ({ error: null }), password: async () => replies[Math.min(n++, replies.length - 1)] };
  process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY = RESEND_SITE_KEY;
  globalThis.__hcaptchaStub = captureWidgets(widgets);
  const notices = (dom) => statuses(dom).filter((t) => t !== RESEND_CAPTCHA_HINT);
  const resendButton = (dom) => dom.find('[data-testid="login-resend-button"]');
  const never = (dom, step) => {
    assert.ok(!(resendButton(dom) && notices(dom).length), `${step}: the Resend button and a notice are both on screen`);
  };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await openEmail(dom); await typeEmail(dom); await typePassword(dom);
      await sendLink(dom);
      assert.deepEqual(notices(dom), [MAGIC_LINK_SENT], 'harness: a notice is up');
      assert.equal(resendButton(dom), null, 'a notice is up and the Resend button is offered');
      never(dom, 'after the one-time link');
      // The only way to the Resend button is a sign-in refused as "not confirmed": run() drops the notice.
      await submitForm(dom);
      assert.ok(resendButton(dom), 'harness: the refused sign-in offers a resend');
      assert.deepEqual(notices(dom), [], 'the Resend button came with an old notice still up');
      never(dom, 'after the refused sign-in');
      // A failed resend keeps the offer and puts up an error, never a notice.
      await dom.act(async () => { widgets.at(-1).onVerify('tok-1'); });
      await click(dom, resendButton(dom));
      assert.deepEqual(alerts(dom), ['Too many tries.'], 'harness: the resend failed');
      assert.ok(resendButton(dom), 'harness: the offer stays after a failed resend');
      assert.deepEqual(notices(dom), []);
      never(dom, 'after a failed resend');
      // A sent resend puts up its notice and takes the button away in the same step.
      await dom.act(async () => { widgets.at(-1).onVerify('tok-2'); });
      await click(dom, resendButton(dom));
      assert.deepEqual(notices(dom), [RESEND_CONFIRMATION_SENT], 'harness: the resend was sent');
      assert.equal(resendButton(dom), null, 'the Resend button outlived a sent resend, beside its notice');
      never(dom, 'after a sent resend');
      assert.equal(r, 2, 'harness: both resends reached the route');
    });
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.__loginStub;
    delete globalThis.__hcaptchaStub;
    delete process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;
  }
});

// ─── #931: the buttons outside the <form> run the browser's email check by hand ────────────
//
// "Email me a one-time link" and "Resend confirmation" are not submit buttons, so the browser
// never checks the email field for them. In real Chromium a non-ASCII space (U+00A0, U+3000,
// U+2003) at either end makes the field :invalid, and the submit buttons refuse it; these two
// used to send it unchanged. happy-dom strips every space from a type=email value, so it cannot
// type such an address: these tests drive the field's own reportValidity() (a real happy-dom
// call, plus a stub that stands for Chromium's refusal). The real-Chromium case is
// packages/web-browser-gate/test/auth-email-trim.test.mjs.
const refuseWith = (field, ref) => {
  Object.defineProperty(field, 'reportValidity', { configurable: true, value: () => { ref.asked += 1; return false; } });
};

test('#931 the one-time link is not sent when the browser refuses the email field, and says nothing else', async () => {
  let sent = 0;
  globalThis.__loginStub = { otp: async () => { sent += 1; return { error: null }; }, password: async () => ({ data: null, error: BAD_CREDS }) };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom);
      await submitForm(dom);
      assert.deepEqual(alerts(dom), [AUTH_BAD_CREDENTIALS], 'harness: a stale error is on screen');
      const ref = { asked: 0 };
      refuseWith(dom.find('input[type="email"]'), ref);
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.equal(ref.asked, 1, 'the email field was never asked to validate');
      assert.equal(sent, 0, 'a link was requested for an address the browser refuses');
      assert.deepEqual(statuses(dom), [], 'a sent notice was shown for a refused address');
      assert.deepEqual(alerts(dom), [], 'the stale error should go while the browser bubble is up (A-11)');
      assert.equal(byText(dom, 'Email me a one-time link').disabled, false, 'the button stays usable after a refusal');
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#931 the one-time link is sent once for an address the browser accepts (the check runs, then the send)', async () => {
  const sent = [];
  globalThis.__loginStub = { otp: async (a) => { sent.push(a.email); return { error: null }; } };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await fillSignIn(dom, 'listener@example.com');
      const field = dom.find('input[type="email"]');
      let asked = 0;
      const real = field.reportValidity.bind(field);
      Object.defineProperty(field, 'reportValidity', { configurable: true, value: () => { asked += 1; return real(); } });
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.equal(asked, 1);
      assert.deepEqual(sent, ['listener@example.com']);
      assert.deepEqual(statuses(dom), [MAGIC_LINK_SENT]);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#931 a malformed address is refused by the real field check, with no send', async () => {
  let sent = 0;
  globalThis.__loginStub = { otp: async () => { sent += 1; return { error: null }; } };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'not an address'); });
      assert.equal(dom.find('input[type="email"]').checkValidity(), false, 'harness: happy-dom flags this value as invalid');
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.equal(sent, 0);
      assert.deepEqual(statuses(dom), []);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('#931 an empty field still gets its own line, and the field is not asked to validate', async () => {
  let sent = 0;
  globalThis.__loginStub = { otp: async () => { sent += 1; return { error: null }; } };
  try {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(Form, {}));
      await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
      const ref = { asked: 0 };
      refuseWith(dom.find('input[type="email"]'), ref);
      await click(dom, byText(dom, 'Email me a one-time link'));
      assert.deepEqual(alerts(dom), ['Enter your email first.']);
      assert.equal(ref.asked, 0, 'the empty-field line must come first, not the browser bubble');
      assert.equal(sent, 0);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});
