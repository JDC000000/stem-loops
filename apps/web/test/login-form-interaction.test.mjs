// LoginForm, MOUNTED AND CLICKED (happy-dom via test/helpers/dom.mjs, real React effects and
// events). login-form.test.mjs renders to static markup and says so: it sees first paint only.
//
// WHY THIS FILE EXISTS. The "New here? Create account" button is the only visible way into
// account creation now that the one-time link no longer is. An adversarial review made it
// `disabled`, and separately pointed its handler at setMode('reset'): both stayed green, because
// the markup of a working button and a dead one is identical in a string match. Every
// assertion below presses the button and reads what the user would then see.
//
// CANNOT COVER (dom.mjs says the same): layout. Nothing here is evidence about tap-target size
// or contrast.

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginFormComponent } from './helpers/render-login-form.mjs';

const { React, Form } = await loadLoginFormComponent();

const mountForm = (dom, props = {}) => dom.mount(React.createElement(Form, props));
const heading = (dom) => dom.find('h1')?.textContent;
const buttonByText = (dom, text) => dom.findAll('button').find((b) => b.textContent === text);
// A missing button is a FAILED ASSERTION, not a TypeError from `undefined.click()`: a crash is not a kill.
const press = (dom, button, label = 'button') => {
  assert.ok(button, `${label} is not on the screen`);
  return dom.act(async () => { button.click(); });
};

test('CANARY: pressing a sibling control changes the heading (so a heading assertion can tell modes apart)', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    assert.equal(heading(dom), 'Sign in');
    await press(dom, buttonByText(dom, 'Forgot password?'), 'Forgot password?');
    assert.equal(heading(dom), 'Reset password');
  });
});

test('"New here? Create account" is enabled and pressing it shows the signup form', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    const btn = buttonByText(dom, 'New here? Create account');
    assert.ok(btn, 'the button is rendered in sign-in mode');
    assert.equal(btn.hasAttribute('disabled'), false, 'the button has a disabled attribute');
    assert.equal(btn.disabled, false);

    await press(dom, btn);

    // Not Reset password, not still Sign in: the signup form.
    assert.equal(heading(dom), 'Create account');
    const pw = dom.find('input[type="password"]');
    assert.ok(pw, 'a password field is shown');
    assert.equal(pw.getAttribute('autocomplete'), 'new-password');
    assert.equal(pw.getAttribute('minlength'), '10');
    assert.match(dom.find('form').textContent, /At least 10 characters, with a letter and a digit/);
    assert.equal(buttonByText(dom, 'New here? Create account'), undefined, 'the entry button leaves once used');
    assert.ok(buttonByText(dom, 'Already have an account? Sign in'), 'and the way back is offered');
  });
});

test('a visitor bounced from a job can reach the signup form from the sign-in screen', async () => {
  await withDom(async (dom) => {
    await mountForm(dom, { returnTo: '/jobs/abc-123' });
    assert.match(dom.find('h1').parentElement.textContent, /Sign in to open your player\. If you are new, create an account\./);
    await press(dom, buttonByText(dom, 'New here? Create account'), 'New here? Create account');
    assert.equal(heading(dom), 'Create account');
    assert.doesNotMatch(dom.find('h1').parentElement.textContent, /open your player/);
  });
});

test('signup mode and back: the way in and out both work', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    await press(dom, buttonByText(dom, 'New here? Create account'), 'New here? Create account');
    await press(dom, buttonByText(dom, 'Already have an account? Sign in'), 'Already have an account? Sign in');
    assert.equal(heading(dom), 'Sign in');
    assert.ok(buttonByText(dom, 'New here? Create account'));
  });
});

// F57 (copy audit v1.3.1): one shared `busy` flag made the submit button read "Working…" while
// the Google or one-time-link action ran. Now only the pressed control changes its label, and
// every control is still disabled until the action settles.
test('F57: while Google sign-in is in flight only its button changes label; the rest are disabled, not relabelled', async () => {
  let release;
  globalThis.__loginStub = { oauth: () => new Promise((r) => { release = () => r({ error: null }); }) };
  try {
    await withDom(async (dom) => {
      await mountForm(dom);
      await press(dom, buttonByText(dom, 'Continue with Google'), 'Continue with Google');
      const google = buttonByText(dom, 'Opening Google…');
      assert.ok(google, 'the pressed button says what it is doing');
      assert.equal(google.disabled, true);
      const submit = dom.find('button[type="submit"]');
      assert.equal(submit.textContent, 'Sign in', 'the submit button does not claim to be working');
      assert.equal(submit.disabled, true, 'but it is disabled while another action runs');
      const magic = buttonByText(dom, 'Email me a one-time link');
      assert.ok(magic, 'the one-time-link button keeps its label');
      assert.equal(magic.disabled, true);
      assert.equal(dom.findAll('button').some((b) => /Working/.test(b.textContent)), false, 'no generic "Working…"');
      await dom.act(async () => { release(); });
      assert.ok(buttonByText(dom, 'Continue with Google'), 'the label returns when the action settles');
      assert.equal(dom.find('button[type="submit"]').disabled, false);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

// 29B walk row 1 (Jon 29B-WALK3): the first screen of /login showed only Google and "Use email
// instead"; "New here? Create account" sat inside the folded email options. Now a new visitor sees
// "New here? Create a free account" straight away, and one tap opens the sign-up form.
const FIRST_SIGNUP = 'New here? Create a free account';
const visible = (el) => { for (let n = el; n; n = n.parentElement) if (n.hidden) return false; return true; };

test('29B row 1: the first screen shows "New here? Create a free account", outside the folded email options', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    assert.equal(dom.find('#login-email').hidden, true, 'harness: the email options start folded');
    const btn = buttonByText(dom, FIRST_SIGNUP);
    assert.ok(btn, 'the first-screen create-account button is rendered');
    assert.equal(visible(btn), true, 'and no hidden ancestor folds it away');
    assert.equal(btn.disabled, false);
    assert.equal(visible(buttonByText(dom, 'New here? Create account')), false, 'the inner one is still folded');
  });
});

test('29B row 1: one tap on it opens the sign-up form, with the email options open and focus on the heading', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    await press(dom, buttonByText(dom, FIRST_SIGNUP), FIRST_SIGNUP);
    assert.equal(heading(dom), 'Create account');
    assert.equal(dom.find('#login-email').hidden, false, 'the sign-up fields are on screen, not folded');
    // R3: Create account has no fold, so nothing can hide the fields again.
    assert.equal(dom.find('[data-testid="login-email-toggle"]'), null);
    assert.equal(dom.find('input[type="password"]').getAttribute('autocomplete'), 'new-password');
    assert.ok(globalThis.document.activeElement === dom.find('h1'), 'focus is on the new heading');
    assert.equal(buttonByText(dom, FIRST_SIGNUP), undefined, 'it leaves once used');
    assert.ok(visible(buttonByText(dom, 'Already have an account? Sign in')), 'the way back is on screen');
  });
});

test('29B row 1: returning visitors keep the same taps: Use email instead, then the Sign in form', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    await press(dom, dom.find('[data-testid="login-email-toggle"]'), 'Use email instead');
    assert.equal(heading(dom), 'Sign in');
    assert.equal(dom.find('button[type="submit"]').textContent, 'Sign in');
    assert.equal(dom.find('input[type="password"]').getAttribute('autocomplete'), 'current-password');
    assert.equal(buttonByText(dom, FIRST_SIGNUP), undefined, 'once the email options are open the inner button takes over');
    assert.ok(visible(buttonByText(dom, 'New here? Create account')));
  });
});

test('29B row 1: not offered in sign-up or reset mode, or when an error opened the email options', async () => {
  for (const props of [{ initialMode: 'signup' }, { initialMode: 'reset' }, { initialError: 'auth_callback_failed' }]) {
    await withDom(async (dom) => {
      await mountForm(dom, props);
      assert.equal(buttonByText(dom, FIRST_SIGNUP), undefined, JSON.stringify(props));
    });
  }
});

// R3 (Jon 2026-12-24): Create account and Reset password have no "Hide email options", so their
// form cannot be folded away; back on Sign in, the fold returns (open, as it was left).
test('R3: sign-up and reset mode cannot fold the email options; Sign in gets the fold back', async () => {
  for (const [props, back] of [[{ initialMode: 'signup' }, 'Already have an account? Sign in'], [{ initialMode: 'reset' }, 'Back to sign in']]) {
    await withDom(async (dom) => {
      await mountForm(dom, props);
      assert.equal(dom.find('[data-testid="login-email-toggle"]'), null, JSON.stringify(props));
      assert.equal(dom.find('#login-email').hidden, false, 'the form is on screen');
      assert.equal(buttonByText(dom, FIRST_SIGNUP), undefined, JSON.stringify(props));
      assert.equal(buttonByText(dom, 'Email me a one-time link'), undefined, 'the one-time link is on Sign in only');
      await press(dom, buttonByText(dom, back), back);
      assert.equal(heading(dom), 'Sign in');
      assert.equal(dom.find('[data-testid="login-email-toggle"]').textContent, 'Hide email options');
      assert.ok(visible(buttonByText(dom, 'Email me a one-time link')), 'and the one-time link is back');
    });
  }
});
