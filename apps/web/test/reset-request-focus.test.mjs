// Run: pnpm --filter web test
//
// Issue #760: after "Send reset link" succeeds the form is removed, so the focused button vanished
// and focus dropped to <body>; the "Check your email" view was not announced. Focus now moves to
// that view's h1 once, after the commit (so it already reads "Check your email"). It must never
// move on first render, typing, a validation error, a failed or offline submit, or a later
// re-render. REAL ResetPasswordRequestForm, happy-dom, real React effects and events, stubbed fetch.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'reset-request-focus-'));
// Remove this run's build folder on exit, so runs do not pile up in the shared cache.
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const put = (name, code) => { writeFileSync(join(dir, name), code); return './' + name; };
const errorsMod = put('login-errors.mjs', toJs(read('src/lib/auth/login-errors.ts')));
const stylesMod = put('form-styles.mjs', toJs(read('src/lib/ui/form-styles.ts')));
const rulesMod = put('password-rules.mjs', toJs(read('src/lib/auth/password-rules.ts')));
const resetLinkMod = put('reset-link.mjs', toJs(read('src/lib/auth/reset-link.ts')));
const captchaMod = put('captcha.mjs', toJs(read('src/lib/auth/captcha.ts')));
put('ResetPasswordRequestForm.mjs', toJs(read('src/components/ResetPasswordRequestForm.tsx'))
  .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${captchaMod}'`)
  .replace(/from ['"]@\/lib\/auth\/login-errors['"]/g, `from '${errorsMod}'`)
  .replace(/from ['"]@\/lib\/ui\/form-styles['"]/g, `from '${stylesMod}'`)
  .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rulesMod}'`)
  .replace(/from ['"]@\/lib\/auth\/reset-link['"]/g, `from '${resetLinkMod}'`));
const Form = (await import(pathToFileURL(join(dir, 'ResetPasswordRequestForm.mjs')).href)).default;
const React = (await import('react')).default;
const { RESET_LINK_SENT, ASK_AGAIN_WAIT } = await import(pathToFileURL(join(dir, 'reset-link.mjs')).href);

const mountForm = (dom) => dom.mount(React.createElement(Form));
const h1 = (dom) => dom.find('h1');
const active = () => globalThis.document.activeElement;
// assert.ok, not assert.equal: a failed equal on two happy-dom elements prints whole DOM trees.
const isFocused = (el, what) => assert.ok(active() === el, `${what}: focus is on <${active()?.tagName}>, not where expected`);
function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
  set.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
}
const submit = (dom) => dom.act(async () => {
  const form = dom.find('form');
  form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
});
const typeEmail = (dom, v) => dom.act(async () => { typeInto(dom.find('input[type="email"]'), v); });
/** Text of every h1 at the moment it receives focus. */
function recordH1Focus() {
  const seen = [];
  globalThis.document.addEventListener('focus', (e) => {
    if (e.target.tagName === 'H1') seen.push(e.target.textContent);
  }, true);
  return seen;
}
/** Run body with fetch replaced; always restore. */
async function withFetch(impl, body) {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try { await body(); } finally { globalThis.fetch = real; }
}
/** After a failed send the button must be usable again (busy is cleared), or nobody can retry. */
function canSendAgain(dom) {
  const button = dom.find('button[type="submit"]');
  assert.equal(button.disabled, false, 'the submit button is enabled again after a failed send');
  assert.equal(button.textContent, 'Send reset link');
}
const ok = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
const EMAIL = 'jon@example.com';

async function sendOk(dom, email = EMAIL) {
  await typeEmail(dom, email);
  const button = dom.find('button[type="submit"]');
  button.focus();
  await submit(dom);
  await dom.act(async () => {});
}

test('after a 2xx reply focus is on the h1, which already reads "Check your email", once', async () => {
  await withFetch(ok, () => withDom(async (dom) => {
    await mountForm(dom);
    const seen = recordH1Focus();
    await sendOk(dom);
    assert.equal(h1(dom).textContent, 'Check your email');
    isFocused(h1(dom), 'heading');
    assert.deepEqual(seen, ['Check your email']);
  }));
});

test('the sent view says to wait a minute before asking again, in the same words /login uses (#813)', async () => {
  // RETRO855 M13: two addresses of different lengths, and the WHOLE status line, so the
  // sentence cannot depend on what was typed.
  for (const email of [EMAIL, 'a@b.co']) {
    await withFetch(ok, () => withDom(async (dom) => {
      await mountForm(dom);
      await sendOk(dom, email);
      const text = dom.find('p[role="status"]').textContent.replace(/\s+/g, ' ').trim();
      assert.equal(text, `If an account exists for ${email}, a reset link is on its way. Open the link in this browser to continue. If you asked a moment ago, wait a minute before asking again.`);
      assert.ok(text.endsWith(' ' + ASK_AGAIN_WAIT), 'not the /login sentence');
      assert.ok(RESET_LINK_SENT.endsWith(' ' + ASK_AGAIN_WAIT), 'the /login line carries the same sentence');
    }));
  }
});

test('the "Check your email" heading has tabindex -1 (focusable by script, not a Tab stop)', async () => {
  await withFetch(ok, () => withDom(async (dom) => {
    await mountForm(dom);
    await sendOk(dom);
    assert.equal(h1(dom).getAttribute('tabindex'), '-1');
  }));
});

test('the sent view keeps its role="status" paragraph and the "Back to sign in" link', async () => {
  await withFetch(ok, () => withDom(async (dom) => {
    await mountForm(dom);
    await sendOk(dom);
    const status = dom.find('p[role="status"]');
    assert.ok(status, 'the status paragraph is gone');
    assert.ok(status.textContent.includes(EMAIL));
    const link = dom.find('a[href="/login"]');
    assert.ok(link && link.textContent === 'Back to sign in', 'the Back to sign in link is gone');
  }));
});

test('first render does not move focus', async () => {
  await withDom(async (dom) => {
    const seen = recordH1Focus();
    await mountForm(dom);
    isFocused(globalThis.document.body, 'first render');
    assert.deepEqual(seen, []);
    assert.equal(h1(dom).textContent, 'Reset password');
  });
});

test('the form-view "Reset password" heading is never focused, through typing, errors and sending', async () => {
  await withFetch(ok, () => withDom(async (dom) => {
    await mountForm(dom);
    const seen = recordH1Focus();
    await typeEmail(dom, 'not-an-email');
    await submit(dom);
    await sendOkFrom(dom);
    assert.ok(!seen.includes('Reset password'), `Reset password heading took focus: ${JSON.stringify(seen)}`);
    assert.deepEqual(seen, ['Check your email']);
  }));
});
async function sendOkFrom(dom) {
  await typeEmail(dom, EMAIL);
  await submit(dom);
  await dom.act(async () => {});
}

test('typing does not move focus', async () => {
  await withDom(async (dom) => {
    await mountForm(dom);
    const seen = recordH1Focus();
    const email = dom.find('input[type="email"]');
    email.focus();
    await dom.act(async () => { typeInto(email, EMAIL); });
    isFocused(email, 'email field');
    assert.deepEqual(seen, []);
  });
});

test('a client validation error does not move focus', async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return ok(); }, () => withDom(async (dom) => {
    await mountForm(dom);
    await typeEmail(dom, 'not-an-email');
    const seen = recordH1Focus();
    const email = dom.find('input[type="email"]');
    email.focus();
    await submit(dom);
    assert.ok(dom.find('[role="alert"]'), 'harness: a bad address shows an error');
    assert.equal(calls, 0, 'harness: nothing was sent');
    isFocused(email, 'email field');
    assert.deepEqual(seen, []);
    assert.equal(h1(dom).textContent, 'Reset password');
  }));
});

test('a non-ok reply shows the error, keeps the form and does not move focus', async () => {
  await withFetch(async () => ({ ok: false, status: 400, json: async () => ({ message: 'Enter a valid email.' }) }), () => withDom(async (dom) => {
    await mountForm(dom);
    await typeEmail(dom, EMAIL);
    const seen = recordH1Focus();
    const button = dom.find('button[type="submit"]');
    button.focus();
    await submit(dom);
    await dom.act(async () => {});
    assert.equal(dom.find('[role="alert"]')?.textContent, 'Enter a valid email.');
    assert.ok(dom.find('form'), 'the form stays');
    canSendAgain(dom);
    assert.equal(h1(dom).textContent, 'Reset password');
    isFocused(button, 'submit button');
    assert.deepEqual(seen, []);
  }));
});

test('a thrown fetch (offline) shows the offline error, keeps the form and does not move focus', async () => {
  await withFetch(async () => { throw new TypeError('Failed to fetch'); }, () => withDom(async (dom) => {
    await mountForm(dom);
    await typeEmail(dom, EMAIL);
    const seen = recordH1Focus();
    const button = dom.find('button[type="submit"]');
    button.focus();
    await submit(dom);
    await dom.act(async () => {});
    assert.ok(dom.find('[role="alert"]'), 'harness: offline shows an error');
    assert.ok(dom.find('form'), 'the form stays');
    canSendAgain(dom);
    assert.equal(h1(dom).textContent, 'Reset password');
    isFocused(button, 'submit button');
    assert.deepEqual(seen, []);
  }));
});

test('while the request is in flight the button is disabled and reads "Sending…", so a second press cannot send twice', async () => {
  // The reply is held open by a promise the test controls: no timers.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const held = async () => {
    calls += 1;
    await gate;
    return { ok: false, status: 400, json: async () => ({ message: 'Enter a valid email.' }) };
  };
  await withFetch(held, () => withDom(async (dom) => {
    // If an assertion fails first, the held reply is still released, so the test fails
    // at once instead of hanging (R3 residue from both reviewers).
    try {
      await mountForm(dom);
      await typeEmail(dom, EMAIL);
      assert.equal(dom.find('button[type="submit"]').disabled, false, 'harness: enabled before sending');
      await submit(dom);
      const button = dom.find('button[type="submit"]');
      assert.equal(calls, 1, 'harness: the request has started');
      assert.equal(button.disabled, true, 'the submit button is disabled while the request is in flight');
      assert.equal(button.textContent, 'Sending…');
      assert.equal(dom.find('[role="alert"]'), null, 'no error is shown while sending');
      await dom.act(async () => { release(); });
      await dom.act(async () => {});
      canSendAgain(dom);
    } finally {
      release();
    }
  }));
});

test('a retry after a failed send clears the old error, and posts the address as JSON to the reset endpoint', async () => {
  // The spaces typed round the address never reach the component: an email input strips them
  // itself (HTML value sanitization; happy-dom does the same). So this test does not pin the
  // component's own email.trim(): removing it changes nothing here or in a browser.
  // First reply fails; the second is held open by a promise the test controls: no timers.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return { ok: false, status: 400, json: async () => ({ message: 'Enter a valid email.' }) };
    await gate;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  await withFetch(impl, () => withDom(async (dom) => {
    // If an assertion fails first, the held reply is still released, so the test fails
    // at once instead of hanging (R3 residue from both reviewers).
    try {
      await mountForm(dom);
      await typeEmail(dom, `  ${EMAIL} `);
      await submit(dom);
      await dom.act(async () => {});
      assert.equal(dom.find('[role="alert"]')?.textContent, 'Enter a valid email.', 'harness: the first send fails');
      await submit(dom);
      assert.equal(calls.length, 2, 'harness: the retry has started');
      assert.equal(dom.find('[role="alert"]'), null, 'the old error is gone while the retry is in flight');
      for (const { url, init } of calls) {
        assert.equal(url, '/api/auth/reset-password-request');
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(init.body), { email: EMAIL });
      }
      await dom.act(async () => { release(); });
      await dom.act(async () => {});
      assert.equal(h1(dom).textContent, 'Check your email');
    } finally {
      release();
    }
  }));
});

test('a failed reply with no message shows the plain fallback line; the email field is a required email input', async () => {
  await withFetch(async () => ({ ok: false, status: 500, json: async () => { throw new SyntaxError('not json'); } }), () => withDom(async (dom) => {
    await mountForm(dom);
    const input = dom.find('input');
    assert.equal(input.getAttribute('type'), 'email');
    assert.equal(input.required, true);
    assert.equal(input.getAttribute('autocomplete'), 'email');
    await typeEmail(dom, EMAIL);
    await submit(dom);
    await dom.act(async () => {});
    assert.equal(dom.find('[role="alert"]')?.textContent, "We couldn't send a reset link. Please try again.");
    canSendAgain(dom);
  }));
});

test('focus moves once: later re-renders of the sent view do not pull it back to the heading', async () => {
  // A parent with its own state re-renders the real form (same props, same state) on each press.
  function Parent() {
    const [n, setN] = React.useState(0);
    return React.createElement('div', null,
      React.createElement('button', { 'data-testid': 'poke', onClick: () => setN(n + 1) }, `poke ${n}`),
      React.createElement(Form));
  }
  await withFetch(ok, () => withDom(async (dom) => {
    await dom.mount(React.createElement(Parent));
    await sendOk(dom);
    isFocused(h1(dom), 'heading');
    const seen = recordH1Focus();
    const poke = dom.find('[data-testid="poke"]');
    poke.focus();
    isFocused(poke, 'harness: the parent button has focus');
    await dom.act(async () => { poke.click(); });
    await dom.act(async () => { poke.click(); });
    assert.equal(poke.textContent, 'poke 2', 'harness: the parent re-rendered twice');
    assert.equal(h1(dom).textContent, 'Check your email');
    isFocused(poke, 'parent button');
    assert.deepEqual(seen, []);
  }));
});
