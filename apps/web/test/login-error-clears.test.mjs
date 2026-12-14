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
import { AUTH_BAD_CREDENTIALS, AUTH_NOT_CONFIRMED, LOGIN_ERROR_COPY } from '../src/lib/auth/login-errors.ts';
import { MAGIC_LINK_SENT } from '../src/lib/auth/magic-link.ts';
import { RESET_LINK_SENT } from '../src/lib/auth/reset-link.ts';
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
      assert.deepEqual(assigned, ['/account'], 'harness: the retry did sign in');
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
    { ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) },
  ];
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => replies[Math.min(n++, replies.length - 1)];
  try {
    await withDom(async (dom) => {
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
const SIGNUP_SENT = 'Check your email to confirm your account.';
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
    alerts: [], statuses: [RESET_LINK_SENT] },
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

for (const row of IN_FLIGHT) {
  const name = row.action === 'signin'
    ? '#911 the "link sent" notice is gone while the next sign-in is still in flight'
    : `#933 the "link sent" notice is gone while ${row.action} (${row.mode} mode) is still in flight`;
  test(name, async () => {
    const realFetch = globalThis.fetch;
    let release;
    globalThis.__loginStub = { otp: async () => ({ error: null }) };
    row.hold(globalThis.__loginStub, (fn) => { release = fn; });
    try {
      await withDom(async (dom) => {
        Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
        await dom.mount(React.createElement(Form, { initialMode: row.mode }));
        if (row.mode === 'signin') await dom.act(async () => { dom.find('[data-testid="login-email-toggle"]').click(); });
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        if (row.mode !== 'reset') await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'correct-horse-9'); });
        await click(dom, byText(dom, 'Email me a one-time link'));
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
