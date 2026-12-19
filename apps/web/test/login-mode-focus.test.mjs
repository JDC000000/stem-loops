// Run: pnpm --filter web test
//
// Issue #728: the buttons that change the login form's mode ("Forgot password?", "Already have an
// account? Sign in", "Back to sign in", "New here? Create account", and the Sign in button beside
// the already-have-an-account error) each vanish when pressed, so focus fell to <body> and the new
// form was not announced. After a mode change the person asked for, focus moves to the h1 (not to
// the email field: that opens the keyboard on a phone). It must never move on load or on any other
// re-render. REAL LoginForm, happy-dom, real React effects and events.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';

const { React, Form, Page } = await loadLoginFormComponent();

const mountForm = (dom, props = {}) => dom.mount(React.createElement(Form, props));
const h1 = (dom) => dom.find('h1');
const active = () => globalThis.document.activeElement;
// Identity checks via assert.ok: a failed assert.equal on two happy-dom elements tries to print
// both whole DOM trees, which takes tens of seconds and hides the real failure behind a timeout.
const isFocused = (el, what) => assert.ok(active() === el, `${what}: focus is on <${active()?.tagName}>, not where expected`);
const buttonByText = (dom, text) => dom.findAll('button').find((b) => b.textContent === text);
const press = (dom, button, label = 'button') => {
  assert.ok(button, `${label} is not on the screen`);
  return dom.act(async () => { button.click(); });
};
function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  set.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
}
const submit = (dom) => dom.act(async () => {
  const form = dom.find('form');
  form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
});
/** Heading text at each moment the h1 receives focus (so "already the new title" is checkable). */
function recordH1Focus() {
  const seen = [];
  globalThis.document.addEventListener('focus', (e) => {
    if (e.target.tagName === 'H1') seen.push(e.target.textContent);
  }, true);
  return seen;
}
const SERVER = 'If you already have an account, sign in instead — or wait a minute and try again.';

// Each of the five buttons: [name, initial props, how to reach the button, label, new title].
const CASES = [
  ['Forgot password?', {}, 'Forgot password?', 'Reset password'],
  ['New here? Create account', {}, 'New here? Create account', 'Create account'],
  ['Already have an account? Sign in', { initialMode: 'signup' }, 'Already have an account? Sign in', 'Sign in'],
  ['Back to sign in', { initialMode: 'reset' }, 'Back to sign in', 'Sign in'],
];
for (const [name, props, label, title] of CASES) {
  test(`"${name}" moves focus to the heading, which already reads "${title}"`, async () => {
    await withDom(async (dom) => {
      await mountForm(dom, props);
      const seen = recordH1Focus();
      const btn = buttonByText(dom, label);
      btn.focus();
      isFocused(btn, 'harness: the button has focus before the press');
      await press(dom, btn, label);
      assert.equal(h1(dom).textContent, title);
      isFocused(h1(dom), 'heading');
      assert.deepEqual(seen, [title], 'the heading took focus once, already showing the new title');
    });
  });
}

test('the error "Sign in" button moves focus to the heading, which already reads "Sign in", and still clears the error', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) });
  try {
    await withDom(async (dom) => {
      await mountForm(dom, { initialMode: 'signup' });
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
      await submit(dom);
      await dom.act(async () => {});
      const signIn = dom.find('[data-testid="signup-sign-in"]');
      assert.ok(signIn, 'harness: the error offers a Sign in button');
      assert.equal(h1(dom).textContent, 'Create account');
      const seen = recordH1Focus();
      signIn.focus();
      await press(dom, signIn);
      assert.equal(h1(dom).textContent, 'Sign in');
      isFocused(h1(dom), 'heading');
      assert.deepEqual(seen, ['Sign in']);
      assert.ok(dom.find('[role="alert"]') === null, 'the error is still on screen');
      assert.ok(dom.find('[data-testid="signup-sign-in"]') === null, 'the Sign in button is still offered');
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Typing, any submit and every other error path already reset offerSignIn, so the only way an error
// can appear in sign-up mode AFTER the error Sign in button was used, without something else
// clearing the flag first, is one that arrives late: the /login?code= check (no session) resolves
// after the visitor has pressed Sign in and come back to Create account. Held open here with a
// deferred getSession, so there is no timing: the test decides when it resolves.
test('after the error "Sign in" button is used, a later unrelated error in sign-up mode does not offer Sign in again', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 200, json: async () => ({ ok: false, error: SERVER, sign_in: true }) });
  let release;
  globalThis.__loginStub = { session: () => new Promise((resolve) => { release = resolve; }) };
  try {
    await withDom(async (dom) => {
      globalThis.window.history.pushState({}, '', '/login?code=dead');
      await mountForm(dom, { initialMode: 'signup' });
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
      await submit(dom);
      await dom.act(async () => {});
      assert.ok(dom.find('[data-testid="signup-sign-in"]'), 'harness: the sign-up reply offers the Sign in button');
      await press(dom, dom.find('[data-testid="signup-sign-in"]'), 'error Sign in button');
      assert.equal(h1(dom).textContent, 'Sign in');
      await press(dom, buttonByText(dom, 'New here? Create account'), 'New here? Create account');
      assert.equal(h1(dom).textContent, 'Create account');
      const alerts = () => dom.findAll('[role="alert"]').map((a) => a.textContent);
      const before = alerts();
      assert.ok(dom.find('[data-testid="signup-sign-in"]') === null, 'harness: no Sign in button before the late error');
      assert.equal(typeof release, 'function', 'harness: the link check is waiting for a session');
      await dom.act(async () => { release(null); });
      await dom.act(async () => {});
      const added = alerts().filter((t) => !before.includes(t));
      assert.equal(added.length, 1, 'harness: the failed link check shows one new error');
      assert.ok(!added[0].includes('already have an account'), 'harness: this is the link error, not the sign-up one');
      assert.ok(dom.find('[data-testid="signup-sign-in"]') === null, 'a stale Sign in button is offered beside an unrelated error');
    });
  } finally {
    delete globalThis.__loginStub;
    globalThis.fetch = realFetch;
  }
});

for (const initialMode of ['signin', 'signup', 'reset']) {
  test(`first render in ${initialMode} mode does not move focus`, async () => {
    await withDom(async (dom) => {
      const seen = recordH1Focus();
      await mountForm(dom, { initialMode });
      isFocused(globalThis.document.body, 'first render');
      assert.deepEqual(seen, []);
    });
  });
}

test('first render with an initialError does not move focus', async () => {
  await withDom(async (dom) => {
    const seen = recordH1Focus();
    await mountForm(dom, { initialError: 'auth_signin_link_failed' });
    isFocused(globalThis.document.body, 'first render');
    assert.deepEqual(seen, []);
  });
});

test('typing in a field does not move focus to the heading', async () => {
  await withDom(async (dom) => {
    await mountForm(dom, { initialMode: 'signup' });
    const seen = recordH1Focus();
    const email = dom.find('input[type="email"]');
    email.focus();
    await dom.act(async () => { typeInto(email, 'jon@example.com'); });
    isFocused(email, 'email field');
    assert.deepEqual(seen, []);
  });
});

test('the "Use email instead" toggle does not move focus to the heading', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    const seen = recordH1Focus();
    const toggle = buttonByText(dom, 'Use email instead');
    toggle.focus();
    await press(dom, toggle, 'Use email instead');
    assert.ok(buttonByText(dom, 'Hide email options') === toggle, 'harness: the toggle opened the email options');
    isFocused(toggle, 'toggle');
    assert.deepEqual(seen, []);
  });
});

test('a failed submit does not move focus to the heading', async () => {
  globalThis.__loginStub = { password: async () => ({ error: new Error('nope') }) };
  try {
    await withDom(async (dom) => {
      await mountForm(dom, { initialMode: 'signin' });
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
      await dom.act(async () => { typeInto(dom.find('input[type="password"]'), 'wrong-password'); });
      const seen = recordH1Focus();
      const email = dom.find('input[type="email"]');
      email.focus();
      await submit(dom);
      await dom.act(async () => {});
      assert.ok(dom.find('[role="alert"]'), 'harness: the failed sign-in shows an error');
      isFocused(email, 'email field');
      assert.deepEqual(seen, []);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

for (const [what, address, pw] of [['a bad address', 'jon..x@example.com', 'correct-horse-9'], ['a weak password', 'jon@example.com', 'short']]) {
  test(`a client validation error (${what}) does not move focus to the heading`, async () => {
    await withDom(async (dom) => {
      await mountForm(dom, { initialMode: 'signup' });
      await dom.act(async () => { typeInto(dom.find('input[type="email"]'), address); });
      await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), pw); });
      const seen = recordH1Focus();
      const email = dom.find('input[type="email"]');
      email.focus();
      await submit(dom);
      assert.ok(dom.find('[role="alert"]'), `harness: ${what} shows an error`);
      isFocused(email, 'email field');
      assert.deepEqual(seen, []);
    });
  });
}

test('a second mode change moves focus to the heading again', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    const seen = recordH1Focus();
    await press(dom, buttonByText(dom, 'Forgot password?'), 'Forgot password?');
    isFocused(h1(dom), 'heading');
    dom.find('input[type="email"]').focus();
    await press(dom, buttonByText(dom, 'Back to sign in'), 'Back to sign in');
    assert.equal(h1(dom).textContent, 'Sign in');
    isFocused(h1(dom), 'heading');
    assert.deepEqual(seen, ['Reset password', 'Sign in']);
  });
});

test('after a mode change, later re-renders do not pull focus back to the heading', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    await press(dom, buttonByText(dom, 'Forgot password?'), 'Forgot password?');
    const seen = recordH1Focus();
    const email = dom.find('input[type="email"]');
    email.focus();
    await dom.act(async () => { typeInto(email, 'jon@example.com'); });
    isFocused(email, 'email field');
    assert.deepEqual(seen, []);
  });
});

test('the heading has tabindex -1 (focusable by script, not a Tab stop)', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    assert.equal(h1(dom).getAttribute('tabindex'), '-1');
  });
});

// Pins the argument of the focus call. No options by design: the default scrolls the heading into
// view, which is wanted when the new form is taller than the screen (phone check in #814). A
// `focus({ preventScroll: true })` would silently change that and happy-dom cannot see scrolling.
test('the heading is focused with focus() and no options (default scroll behaviour)', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    const heading = h1(dom);
    const calls = [];
    const realFocus = heading.focus;
    heading.focus = function (...args) {
      calls.push(args);
      return realFocus.apply(this, args);
    };
    await press(dom, buttonByText(dom, 'Forgot password?'), 'Forgot password?');
    assert.ok(h1(dom) === heading, 'harness: the same h1 element survives the mode change');
    assert.deepEqual(calls, [[]], 'one focus() call, with no arguments');
    isFocused(heading, 'heading');
  });
});

// ── PR-B: the same switch, reached through the REAL app/login/page.tsx with ?mode= ──────────────
// /login?mode=signup starts on Create account; the switch still works both ways from either start,
// the heading takes focus only after a press (never on load), and a refused return_to stays refused.
// Next 15: the page is an async Server Component (it awaits its searchParams Promise); resolve it
// the way Next does, then mount the element it returns.
const mountPage = async (dom, searchParams) => dom.mount(await Page({ searchParams: Promise.resolve(searchParams) }));

for (const [start, searchParams, first, second] of [
  ['mode=signup', { mode: 'signup' }, ['Already have an account? Sign in', 'Sign in'], ['New here? Create account', 'Create account']],
  ['no mode', {}, ['New here? Create account', 'Create account'], ['Already have an account? Sign in', 'Sign in']],
]) {
  test(`PR-B: /login (${start}) switches both ways, the heading focused after each press and not on load`, async () => {
    await withDom(async (dom) => {
      await mountPage(dom, searchParams);
      assert.equal(h1(dom).textContent, first[0].startsWith('Already') ? 'Create account' : 'Sign in');
      assert.ok(active() !== h1(dom), 'the heading must not take focus on load');
      const seen = recordH1Focus();
      for (const [label, title] of [first, second]) {
        const btn = buttonByText(dom, label);
        assert.ok(btn, `${label} is not on the screen`);
        btn.focus(); // a real press moves focus to the button first
        await press(dom, btn, label);
        assert.equal(h1(dom).textContent, title);
        isFocused(h1(dom), `heading after "${label}"`);
      }
      assert.deepEqual(seen, [first[1], second[1]]);
    });
  });
}

test('PR-B: /login?mode=signup&return_to=https://evil.example sends return_to "/account" with the sign-up, never the evil URL', async () => {
  const realFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, needs_confirmation: true }) };
  };
  try {
    for (const [returnTo, want] of [['https://evil.example', '/account'], ['//evil.example', '/account'], ['/pricing', '/pricing']]) {
      bodies.length = 0;
      await withDom(async (dom) => {
        await mountPage(dom, { mode: 'signup', return_to: returnTo });
        assert.equal(h1(dom).textContent, 'Create account');
        await dom.act(async () => { typeInto(dom.find('input[type="email"]'), 'jon@example.com'); });
        await dom.act(async () => { typeInto(dom.find('input[autocomplete="new-password"]'), 'correct-horse-9'); });
        await submit(dom);
        await dom.act(async () => {});
      });
      assert.equal(bodies.length, 1, returnTo);
      assert.equal(bodies[0].return_to, want, returnTo);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
