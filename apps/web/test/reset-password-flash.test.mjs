// Password reset -> /account shows a one-time "Password updated" message (issue #713).
//
// The REAL ResetPasswordSetForm and the REAL FlashBanner are transpiled and mounted under
// happy-dom (test/helpers/dom.mjs). Only the form's own imports that need nothing are real too
// (password-rules, login-errors, form-styles, PasswordField). Nothing here reads source with a
// regex: every assertion presses, submits or reads what a user would get.
//
// CANNOT COVER: a real browser navigation (location.assign is stubbed to record its argument),
// layout, or that /account is where the banner is mounted in a real page (the root layout mounts
// it; web-analytics.test.mjs renders that layout).

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom, setNativeValue } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src, jsx = false) =>
  ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
      ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'reset-flash-'));
const put = (name, code) => { writeFileSync(join(dir, name), code); return './' + name; };
const lib = (name, path) => put(name, toJs(read(path)));

const rules = lib('password-rules.mjs', 'src/lib/auth/password-rules.ts');
const errors = lib('login-errors.mjs', 'src/lib/auth/login-errors.ts');
const styles = lib('form-styles.mjs', 'src/lib/ui/form-styles.ts');
const field = put('PasswordField.mjs', toJs(read('src/components/PasswordField.tsx'), true));
const formJs = toJs(read('src/components/ResetPasswordSetForm.tsx'), true)
  .replace(/from ['"]@\/lib\/auth\/login-errors['"]/g, `from '${errors}'`)
  .replace(/from ['"]@\/lib\/ui\/form-styles['"]/g, `from '${styles}'`)
  .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rules}'`)
  .replace(/from ['"]@\/components\/PasswordField['"]/g, `from '${field}'`);
assert.deepEqual([...formJs.matchAll(/from ['"](@\/[^'"]+)['"]/g)].map((m) => m[1]), [], 'an @/ import was left unresolved');
writeFileSync(join(dir, 'ResetPasswordSetForm.mjs'), formJs);
writeFileSync(join(dir, 'FlashBanner.mjs'), toJs(read('src/components/FlashBanner.tsx'), true));

const React = (await import('react')).default;
const Form = (await import(pathToFileURL(join(dir, 'ResetPasswordSetForm.mjs')).href)).default;
const Banner = (await import(pathToFileURL(join(dir, 'FlashBanner.mjs')).href)).default;

const GOOD = 'correct horse 9';

/** Mount the form, type the two passwords, submit once. Returns what happened. */
async function submitForm({ password = GOOD, confirm = GOOD, fetchImpl }) {
  const out = { assigned: [], fetches: [], alert: null, status: null, button: null };
  await withDom(async (dom) => {
    Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: (u) => { out.assigned.push(u); } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (...a) => { out.fetches.push(a); return fetchImpl(...a); };
    try {
      await dom.mount(React.createElement(Form));
      const [pw, cf] = dom.findAll('input[type="password"]');
      assert.ok(pw && cf, 'both password fields are rendered');
      await dom.act(async () => { setNativeValue(pw, password); setNativeValue(cf, confirm); });
      await dom.act(async () => {
        dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      out.alert = dom.find('[role="alert"]')?.textContent ?? null;
      out.status = dom.find('[role="status"]')?.textContent ?? null;
      const b = dom.find('button[type="submit"]');
      out.button = b ? { text: b.textContent, disabled: b.disabled } : null;
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  return out;
}

const ok = async () => ({ ok: true, status: 200, json: async () => ({}) });

test('a successful submit posts the password then navigates to exactly /account?flash=password_updated', async () => {
  const r = await submitForm({ fetchImpl: ok });
  assert.equal(r.fetches.length, 1, 'the password was posted once');
  assert.equal(r.fetches[0][0], '/api/auth/reset-password-confirm');
  assert.equal(r.fetches[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(r.fetches[0][1].body), { password: GOOD });
  assert.deepEqual(r.assigned, ['/account?flash=password_updated']);
  assert.equal(r.alert, null);
  assert.match(r.status, /Password updated/);
  assert.deepEqual(r.button, { text: 'Saved', disabled: true });
});

test('a non-ok response shows its message and does not navigate', async () => {
  const r = await submitForm({ fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) }) });
  assert.equal(r.fetches.length, 1);
  assert.deepEqual(r.assigned, []);
  assert.equal(r.alert, 'Link expired.');
  // After a failure the user can try again: not stuck on "Saving…" (busy) or "Saved" (done).
  assert.deepEqual(r.button, { text: 'Set new password', disabled: false });
  assert.equal(r.status, null, 'no success line after a failure');
});

test('a non-ok response with an unreadable body falls back to the generic message and does not navigate', async () => {
  const r = await submitForm({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new Error('bad json'); } }) });
  assert.deepEqual(r.assigned, []);
  assert.match(r.alert, /couldn't update your password/);
});

test('a password failing the rules is refused before any request and does not navigate', async () => {
  const r = await submitForm({ password: 'short1', confirm: 'short1', fetchImpl: ok });
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(r.assigned, []);
  assert.match(r.alert, /at least 10 characters/);
});

test('mismatched passwords are refused before any request and do not navigate', async () => {
  const r = await submitForm({ confirm: 'another horse 9', fetchImpl: ok });
  assert.equal(r.fetches.length, 0);
  assert.deepEqual(r.assigned, []);
  assert.equal(r.alert, "Passwords don't match.");
});

test('a thrown fetch shows an error and does not navigate', async () => {
  const r = await submitForm({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  assert.equal(r.fetches.length, 1);
  assert.deepEqual(r.assigned, []);
  assert.ok(r.alert, 'an error is shown');
  assert.deepEqual(r.button, { text: 'Set new password', disabled: false });
});

/**
 * Drive ONE mounted form through several submits (#887): each step sets the two fields and
 * submits, and the screen is read after it. Fields are set natively, as the user would type them.
 */
async function submitTwice(steps, fetchImpls) {
  const out = { assigned: [], screens: [] };
  await withDom(async (dom) => {
    Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: (u) => { out.assigned.push(u); } });
    const realFetch = globalThis.fetch;
    let i = 0;
    globalThis.fetch = async (...a) => fetchImpls[i++](...a);
    try {
      await dom.mount(React.createElement(Form));
      const [pw, cf] = dom.findAll('input[type="password"]');
      for (const { password, confirm } of steps) {
        await dom.act(async () => { setNativeValue(pw, password); setNativeValue(cf, confirm); });
        await dom.act(async () => {
          dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        });
        out.screens.push({
          alerts: dom.findAll('[role="alert"]').map((n) => n.textContent),
          status: dom.find('[role="status"]')?.textContent ?? null,
        });
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  return out;
}

test('#887 a server error from the first try is gone once the second try succeeds', async () => {
  const r = await submitTwice(
    [{ password: GOOD, confirm: GOOD }, { password: GOOD, confirm: GOOD }],
    [async () => ({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) }), ok],
  );
  assert.deepEqual(r.screens[0].alerts, ['Link expired.'], 'harness: the first try shows its error');
  assert.deepEqual(r.screens[1].alerts, [], 'the stale error is still on screen after a successful retry');
  assert.match(r.screens[1].status, /Password updated/, 'the success line only shows when no error is held');
  assert.deepEqual(r.assigned, ['/account?flash=password_updated']);
});

test('#887 a "passwords do not match" error is gone once the corrected form is submitted', async () => {
  const r = await submitTwice(
    [{ password: GOOD, confirm: 'another horse 9' }, { password: GOOD, confirm: GOOD }],
    [ok],
  );
  assert.deepEqual(r.screens[0].alerts, ["Passwords don't match."], 'harness: the mismatch is shown first');
  assert.deepEqual(r.screens[1].alerts, [], 'the stale mismatch is still on screen after the corrected submit');
  assert.match(r.screens[1].status, /Password updated/);
});

test('#887 a rules error is replaced, not stacked, by the next try failing on the server', async () => {
  const r = await submitTwice(
    [{ password: 'short1', confirm: 'short1' }, { password: GOOD, confirm: GOOD }],
    [async () => ({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) })],
  );
  assert.match(r.screens[0].alerts[0], /at least 10 characters/);
  assert.deepEqual(r.screens[1].alerts, ['Link expired.']);
});

test('#887 an offline error from the first try is gone once the second try succeeds', async () => {
  const r = await submitTwice(
    [{ password: GOOD, confirm: GOOD }, { password: GOOD, confirm: GOOD }],
    [async () => { throw new TypeError('Failed to fetch'); }, ok],
  );
  assert.equal(r.screens[0].alerts.length, 1, 'harness: the offline error is shown first');
  assert.deepEqual(r.screens[1].alerts, []);
  assert.deepEqual(r.assigned, ['/account?flash=password_updated']);
});

test('#887 while the request is in flight the button says Saving and is disabled; after a failure it is back', async () => {
  let release;
  const out = { during: null, after: null };
  await withDom(async (dom) => {
    Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => new Promise((r) => { release = () => r({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) }); });
    try {
      await dom.mount(React.createElement(Form));
      const [pw, cf] = dom.findAll('input[type="password"]');
      await dom.act(async () => { setNativeValue(pw, GOOD); setNativeValue(cf, GOOD); });
      await dom.act(async () => {
        dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      const b = dom.find('button[type="submit"]');
      out.during = { text: b.textContent, disabled: b.disabled };
      await dom.act(async () => { release(); });
      const a = dom.find('button[type="submit"]');
      out.after = { text: a.textContent, disabled: a.disabled };
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  assert.deepEqual(out.during, { text: 'Saving…', disabled: true });
  assert.deepEqual(out.after, { text: 'Set new password', disabled: false });
});

test('#887 the old error is gone while the unedited retry is still in flight', async () => {
  let release; let n = 0;
  const out = { first: null, during: null };
  await withDom(async (dom) => {
    Object.defineProperty(dom.window.location, 'assign', { configurable: true, value: () => {} });
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => (n++ === 0
      ? Promise.resolve({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) })
      : new Promise((r) => { release = () => r({ ok: false, status: 400, json: async () => ({ message: 'Link expired.' }) }); }));
    try {
      await dom.mount(React.createElement(Form));
      const [pw, cf] = dom.findAll('input[type="password"]');
      await dom.act(async () => { setNativeValue(pw, GOOD); setNativeValue(cf, GOOD); });
      const submit = () => dom.act(async () => {
        dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await submit();
      out.first = dom.findAll('[role="alert"]').map((x) => x.textContent);
      await submit();
      out.during = dom.findAll('[role="alert"]').map((x) => x.textContent);
      await dom.act(async () => { release(); });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  assert.deepEqual(out.first, ['Link expired.'], 'harness: the first try shows its error');
  assert.deepEqual(out.during, [], 'the old error is still on screen while the retry is in flight');
});

/** Mount FlashBanner at `url`; returns what shows and what replaceState was told. */
async function bannerAt(url, after) {
  const out = { calls: [], statusText: null, message: null, finalUrl: null };
  await withDom(async (dom) => {
    const real = dom.window.history.replaceState.bind(dom.window.history);
    dom.window.history.replaceState = (...a) => { out.calls.push(a); return real(...a); };
    await dom.mount(React.createElement(Banner));
    out.statusText = dom.find('[role="status"]')?.textContent ?? null;
    // The message alone (the banner's <span>, without the × of Dismiss), pinned exactly.
    out.message = dom.find('[role="status"] > span')?.textContent ?? null;
    out.finalUrl = dom.window.location.pathname + dom.window.location.search + dom.window.location.hash;
    if (after) await after(dom, out);
  }, { url });
  return out;
}

const ORIGIN = 'http://localhost:3000';

test('?flash=password_updated shows "Password updated" in a status element; the flash param is gone, other params and the hash stay', async () => {
  const r = await bannerAt(`${ORIGIN}/account?a=1&flash=password_updated&b=2#section`);
  assert.equal(r.message, 'Password updated');
  assert.equal(r.finalUrl, '/account?a=1&b=2#section');
  assert.equal(r.calls.length, 1);
});

test('?flash=password_updated alone leaves a clean /account address', async () => {
  const r = await bannerAt(`${ORIGIN}/account?flash=password_updated`);
  assert.equal(r.message, 'Password updated');
  assert.equal(r.finalUrl, '/account');
});

test('?flash=account_deleted still shows "Account deleted"', async () => {
  const r = await bannerAt(`${ORIGIN}/?flash=account_deleted`);
  assert.equal(r.message, 'Account deleted');
  assert.equal(r.finalUrl, '/');
});

for (const key of ['nope', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
  test(`unknown or prototype key "${key}" shows nothing but the param is still stripped`, async () => {
    const r = await bannerAt(`${ORIGIN}/account?x=1&flash=${key}#h`);
    assert.equal(r.statusText, null);
    assert.equal(r.finalUrl, '/account?x=1#h');
    assert.equal(r.calls.length, 1);
  });
}

test('no flash param: nothing rendered and replaceState is not called', async () => {
  const r = await bannerAt(`${ORIGIN}/account?x=1#h`);
  assert.equal(r.statusText, null);
  assert.equal(r.calls.length, 0);
  assert.equal(r.finalUrl, '/account?x=1#h');
});

test('an empty ?flash= is left alone: nothing rendered and replaceState is not called', async () => {
  const r = await bannerAt(`${ORIGIN}/account?flash=#h`);
  assert.equal(r.statusText, null);
  assert.equal(r.calls.length, 0);
  assert.equal(r.finalUrl, '/account?flash=#h');
});

test('Dismiss removes the banner', async () => {
  await bannerAt(`${ORIGIN}/account?flash=password_updated`, async (dom, out) => {
    assert.equal(out.message, 'Password updated');
    const btn = dom.find('button[aria-label="Dismiss"]');
    assert.ok(btn, 'a Dismiss button is on the banner');
    await dom.act(async () => { btn.click(); });
    // Compare a primitive: a failing assert.equal on a DOM element makes node inspect the whole
    // happy-dom graph (2+ GB, SIGKILL, no test name).
    assert.equal(dom.find('[role="status"]') === null, true, 'banner should be gone after Dismiss');
  });
});

test('the address the form sends the user to is one FlashBanner shows a message for (the two cannot drift)', async () => {
  const r = await submitForm({ fetchImpl: ok });
  assert.equal(r.assigned.length, 1);
  const target = r.assigned[0];
  assert.ok(target.startsWith('/account?'), 'it lands on /account');
  const b = await bannerAt(ORIGIN + target);
  assert.equal(b.message, 'Password updated', `FlashBanner does not say "Password updated" for ${target}`);
  assert.equal(b.finalUrl, '/account', 'and the param is stripped afterwards');
});
