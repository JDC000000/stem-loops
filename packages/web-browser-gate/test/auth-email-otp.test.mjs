// REAL-BROWSER GATE: no email with a non-ASCII space around it reaches signInWithOtp (#931).
//
// "Email me a one-time link" on /login sits outside the <form>, so the browser's email check
// never ran for it: an address with U+00A0 / U+3000 / U+2003 at either end went to
// signInWithOtp unchanged. LoginForm now asks the email field to validate (reportValidity())
// before sending, the same refusal the "Sign in" / "Send reset link" submit buttons get.
// happy-dom strips every space from an <input type="email">, so only real Chromium can pin it.
//
// Renders the real LoginForm (sign-in mode, email options opened), types each address with the
// keyboard, presses the one-time-link button and records what reached supabase.auth.signInWithOtp
// (the browser client is stubbed). For every case it checks the EXACT list of emails sent, that
// each equals its own .trim(), and, for a refused case, that the browser itself flagged the field
// (:invalid with a validation message), so "nothing sent" never passes vacuously.
// The same check covers "Resend confirmation email" (#938, the other button outside the form):
// a password sign-in refused as "email not confirmed" offers it behind hCaptcha (stubbed as
// solved, login-form-gate.mjs); the address is then retyped and what reached
// POST /api/auth/resend-confirmation is checked the same way.
// BROWSER_GATE_CHROME: a local Chrome binary for a box that cannot download Playwright's
// Chromium (same opt-in as auth-email-trim.test.mjs). It FAILS (never skips) without Chromium.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HCAPTCHA_TOKEN, bundleAuthForms, launchGateBrowser, openGatePage } from './login-form-gate.mjs';

const ADDR = 'listener@example.com';
// typed: what the keyboard types. sent: the exact emails that must reach signInWithOtp
// ([] = the browser must refuse, the field must be invalid).
const CASES = [
  { name: 'plain address', typed: ADDR, sent: [ADDR] },
  { name: 'ASCII spaces both ends', typed: `  ${ADDR}  `, sent: [ADDR] },
  { name: 'trailing no-break space U+00A0', typed: `${ADDR} `, sent: [] },
  { name: 'leading no-break space U+00A0', typed: ` ${ADDR}`, sent: [] },
  { name: 'trailing ideographic space U+3000', typed: `${ADDR}　`, sent: [] },
  { name: 'leading ideographic space U+3000', typed: `　${ADDR}`, sent: [] },
  { name: 'trailing em space U+2003', typed: `${ADDR} `, sent: [] },
  { name: 'trailing zero-width no-break space U+FEFF', typed: `${ADDR}﻿`, sent: [ADDR] },
];

const SUPABASE_STUB = `
  export function createBrowserClient() {
    return {
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: null } }),
        signInWithOtp: async ({ email }) => { (window.__otpCalls ||= []).push(email); return { error: null }; },
      },
    };
  }`;

let browser;
let built;
test('Chromium launches and the real LoginForm bundles', async () => {
  built = await bundleAuthForms({
    imports: `import LoginForm from './src/components/LoginForm.tsx';`,
    element: 'React.createElement(LoginForm, {})',
    supabaseStub: SUPABASE_STUB,
  });
  browser = await launchGateBrowser();
});

test('#931 /login "Email me a one-time link" never sends an email with spaces around it', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const c of CASES) {
    const { ctx, page, errors } = await openGatePage(browser, built, { initScript: 'window.__otpCalls=[];' });
    const tag = c.name;
    try {
      await page.goto('http://gate.test/');
      await page.getByRole('button', { name: 'Use email instead' }).click({ timeout: 30000 }).catch((e) => {
        throw new Error(`${tag}: LoginForm did not render (${errors.join(' | ') || e.message})`);
      });
      const field = page.locator('form input[type="email"]');
      await field.click();
      await page.keyboard.type(c.typed);
      await page.getByRole('button', { name: 'Email me a one-time link' }).click();
      if (c.sent.length) {
        await page.waitForFunction(() => window.__otpCalls.length > 0, null, { timeout: 5000 }).catch(() => {});
      } else {
        await page.waitForTimeout(400);
      }
      const state = await page.evaluate(() => {
        const el = document.querySelector('form input[type="email"]');
        return { calls: window.__otpCalls, valid: el.validity.valid, message: el.validationMessage, focused: document.activeElement === el };
      });
      if (JSON.stringify(state.calls) !== JSON.stringify(c.sent))
        f.push(`${tag}: reached signInWithOtp ${JSON.stringify(state.calls)}, expected ${JSON.stringify(c.sent)}`);
      for (const e of state.calls)
        if (typeof e !== 'string' || e !== e.trim()) f.push(`${tag}: an untrimmed email reached signInWithOtp: ${JSON.stringify(e)}`);
      if (!c.sent.length && (state.valid !== false || !state.message))
        f.push(`${tag}: nothing was sent, but the browser did not flag the field (valid=${state.valid}, message=${JSON.stringify(state.message)})`);
      // reportValidity() (not checkValidity()) focuses the refused field and shows the bubble;
      // the button click had moved focus off it, so focus back on the field means it was reported.
      if (!c.sent.length && !state.focused)
        f.push(`${tag}: refused, but the email field was not focused (reportValidity did not run; no bubble)`);
      if (errors.length) f.push(`${tag}: the page threw: ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(f, [], f.join('\n'));
});

// Resend path: sign-in is refused as unconfirmed, so LoginForm offers "Resend confirmation email".
const RESEND_SUPABASE_STUB = `
  export function createBrowserClient() {
    return {
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: null } }),
        signInWithPassword: async () => ({ data: null, error: { name: 'AuthApiError', code: 'email_not_confirmed', status: 400, message: 'Email not confirmed' } }),
        signInWithOtp: async ({ email }) => { (window.__otpCalls ||= []).push(email); return { error: null }; },
      },
    };
  }`;

test('#931/#938 /login "Resend confirmation email" never sends an email with spaces around it', async () => {
  assert.ok(browser, 'setup test did not run or failed');
  const resendBuilt = await bundleAuthForms({
    imports: `import LoginForm from './src/components/LoginForm.tsx';`,
    element: 'React.createElement(LoginForm, {})',
    supabaseStub: RESEND_SUPABASE_STUB,
    siteKey: 'gate-site-key',
  });
  const f = [];
  for (const c of CASES) {
    const posted = [];
    const { ctx, page, errors } = await openGatePage(browser, resendBuilt, {
      initScript: 'window.__otpCalls=[];',
      onRoute: (route, u) => {
        if (u.pathname !== '/api/auth/resend-confirmation' || route.request().method() !== 'POST') return undefined;
        try { posted.push(JSON.parse(route.request().postData() ?? '{}')); } catch { posted.push({ email: `<unparseable body: ${route.request().postData()}>` }); }
        return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
      },
    });
    const tag = `resend / ${c.name}`;
    try {
      await page.goto('http://gate.test/');
      await page.getByRole('button', { name: 'Use email instead' }).click({ timeout: 30000 }).catch((e) => {
        throw new Error(`${tag}: LoginForm did not render (${errors.join(' | ') || e.message})`);
      });
      const field = page.locator('form input[type="email"]');
      await field.click();
      await page.keyboard.type(ADDR);
      await page.locator('form input[type="password"]').fill('whatever-1');
      await page.locator('form').getByRole('button', { name: 'Sign in' }).click();
      const resend = page.getByRole('button', { name: 'Resend confirmation email' });
      await resend.waitFor({ timeout: 5000 }).catch(() => {
        throw new Error(`${tag}: no resend offer after an unconfirmed sign-in (${errors.join(' | ') || 'none'})`);
      });
      await field.fill('');
      await field.click();
      await page.keyboard.type(c.typed);
      const answered = c.sent.length
        ? page.waitForResponse((r) => r.url().endsWith('/api/auth/resend-confirmation'), { timeout: 5000 }).catch(() => {})
        : page.waitForTimeout(400);
      await resend.click({ timeout: 5000 });
      await answered;
      const state = await page.evaluate(() => {
        const el = document.querySelector('form input[type="email"]');
        return { otp: window.__otpCalls, valid: el.validity.valid, message: el.validationMessage, focused: document.activeElement === el };
      });
      const sent = posted.map((b) => b.email);
      // #938: open, the refusal is Chromium's bubble on the field; no error line is added.
      const shown = await page.locator('[role="alert"]:visible').allTextContents();
      if (shown.length) f.push(`${tag}: options open, but an error line is shown: ${JSON.stringify(shown)}`);
      if (JSON.stringify(sent) !== JSON.stringify(c.sent))
        f.push(`${tag}: reached resend-confirmation ${JSON.stringify(sent)}, expected ${JSON.stringify(c.sent)}`);
      for (const b of posted) {
        if (typeof b.email !== 'string' || b.email !== b.email.trim()) f.push(`${tag}: an untrimmed email reached resend-confirmation: ${JSON.stringify(b.email)}`);
        if (b.hcaptcha_token !== HCAPTCHA_TOKEN) f.push(`${tag}: resend posted hcaptcha_token ${JSON.stringify(b.hcaptcha_token)}`);
      }
      if (state.otp.length) f.push(`${tag}: unexpected signInWithOtp calls ${JSON.stringify(state.otp)}`);
      if (!c.sent.length && (state.valid !== false || !state.message))
        f.push(`${tag}: nothing was sent, but the browser did not flag the field (valid=${state.valid}, message=${JSON.stringify(state.message)})`);
      // reportValidity() (not checkValidity()) focuses the refused field and shows the bubble;
      // the button click had moved focus off it, so focus back on the field means it was reported.
      if (!c.sent.length && !state.focused)
        f.push(`${tag}: refused, but the email field was not focused (reportValidity did not run; no bubble)`);
      if (errors.length) f.push(`${tag}: the page threw: ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(f, [], f.join('\n'));
});

// #938: with the email options folded (Resend stays on screen, under Google) the field is hidden,
// so Chromium has nowhere to show its bubble. The refusal must be a visible line carrying
// Chromium's own message; nothing is posted; an accepted address is still posted once.
test('#938 /login folded email options: a refused Resend shows Chromium\'s message; nothing is posted', async () => {
  assert.ok(browser, 'setup test did not run or failed');
  const foldedBuilt = await bundleAuthForms({
    imports: `import LoginForm from './src/components/LoginForm.tsx';`,
    element: 'React.createElement(LoginForm, {})',
    supabaseStub: RESEND_SUPABASE_STUB,
    siteKey: 'gate-site-key',
  });
  const f = [];
  for (const c of [CASES[2], CASES[4], CASES[0]]) {
    const posted = [];
    const { ctx, page, errors } = await openGatePage(browser, foldedBuilt, {
      onRoute: (route, u) => {
        if (u.pathname !== '/api/auth/resend-confirmation' || route.request().method() !== 'POST') return undefined;
        try { posted.push(JSON.parse(route.request().postData() ?? '{}').email); } catch { posted.push('<unparseable body>'); }
        return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
      },
    });
    const tag = `folded resend / ${c.name}`;
    try {
      await page.goto('http://gate.test/');
      await page.getByRole('button', { name: 'Use email instead' }).click({ timeout: 30000 });
      const field = page.locator('form input[type="email"]');
      await field.fill(ADDR);
      await page.locator('form input[type="password"]').fill('whatever-1');
      await page.locator('form').getByRole('button', { name: 'Sign in' }).click();
      const resend = page.getByRole('button', { name: 'Resend confirmation email' });
      await resend.waitFor({ timeout: 5000 });
      await field.fill('');
      await field.click();
      await page.keyboard.type(c.typed);
      await page.getByRole('button', { name: 'Hide email options' }).click();
      const answered = c.sent.length
        ? page.waitForResponse((r) => r.url().endsWith('/api/auth/resend-confirmation'), { timeout: 5000 }).catch(() => {})
        : page.waitForTimeout(400);
      await resend.click({ timeout: 5000 });
      await answered;
      const alertsShown = await page.locator('[role="alert"]:visible').allTextContents();
      const state = await page.evaluate(() => ({
        message: document.querySelector('form input[type="email"]').validationMessage,
        folded: document.querySelector('[data-testid="login-email-toggle"]').getAttribute('aria-expanded') === 'false',
      }));
      if (JSON.stringify(posted) !== JSON.stringify(c.sent)) f.push(`${tag}: posted ${JSON.stringify(posted)}, expected ${JSON.stringify(c.sent)}`);
      if (!state.folded) f.push(`${tag}: the email options unfolded`);
      const want = c.sent.length ? [] : [state.message];
      if (!c.sent.length && !state.message) f.push(`${tag}: Chromium gave no validation message`);
      if (JSON.stringify(alertsShown) !== JSON.stringify(want)) f.push(`${tag}: visible alerts ${JSON.stringify(alertsShown)}, expected ${JSON.stringify(want)}`);
      if (errors.length) f.push(`${tag}: the page threw: ${errors.join(' | ')}`);
    } catch (e) {
      f.push(`${tag}: ${e.message}${errors.length ? ` (page errors: ${errors.join(' | ')})` : ''}`);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(f, [], f.join('\n'));
});

test('teardown', async () => {
  await browser?.close();
});
