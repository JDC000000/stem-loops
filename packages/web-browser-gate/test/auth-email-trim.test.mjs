// REAL-BROWSER GATE: no email with spaces around it reaches the password-reset call (#813 item 4).
//
// The happy-dom tests cannot pin this: happy-dom strips every kind of space from an
// <input type="email">, even U+00A0. Real Chromium strips only ASCII spaces (HTML value
// sanitisation) and turns the domain into its ASCII (IDNA) form, which drops U+FEFF. Any
// other space left at either end makes the field :invalid, so the browser refuses the
// submit before React's onSubmit runs. That is why LoginForm passes the email to the
// reset call without .trim(), and why ResetPasswordRequestForm's .trim() is a second guard.
//
// This renders the real LoginForm (reset mode, the "Forgot password?" form on /login) and
// the real ResetPasswordRequestForm (/reset-password) in real Chromium, types each address
// with the keyboard, presses the submit button, and records what reached the auth call:
//   * LoginForm: supabase.auth.resetPasswordForEmail (the browser client is stubbed);
//   * ResetPasswordRequestForm: the JSON body POSTed to /api/auth/reset-password-request.
// For every case it checks the EXACT list of emails that reached the call, that each one
// equals its own .trim(), and, for a refused case, that the browser itself refused it (the
// field is :invalid with a validation message), so "no call" never passes vacuously.
// A form that stops using the browser's email check (noValidate, type="text") fails here.
// Adding .trim() to LoginForm's reset call, or removing ResetPasswordRequestForm's, changes
// nothing a person can submit in Chromium (checked by mutation, #813): those two mutants are
// equivalent here, and this gate pins the browser behaviour that makes them so.
// It FAILS (never skips) when Chromium or the forms are missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));

const ADDR = 'listener@example.com';
// typed: what the keyboard types. sent: the exact emails that must reach the auth call
// ([] = the browser must refuse the submit).
const CASES = [
  { name: 'plain address', typed: ADDR, sent: [ADDR] },
  { name: 'ASCII spaces both ends', typed: `  ${ADDR}  `, sent: [ADDR] },
  { name: 'trailing no-break space U+00A0', typed: `${ADDR} `, sent: [] },
  { name: 'leading no-break space U+00A0', typed: ` ${ADDR}`, sent: [] },
  { name: 'trailing ideographic space U+3000', typed: `${ADDR}　`, sent: [] },
  { name: 'trailing em space U+2003', typed: `${ADDR} `, sent: [] },
  { name: 'trailing zero-width no-break space U+FEFF', typed: `${ADDR}﻿`, sent: [ADDR] },
];

const FORMS = [
  { name: '/login "Forgot password?" form (LoginForm, reset mode)', id: 'login', submitLabel: 'Send reset link' },
  { name: '/reset-password form (ResetPasswordRequestForm)', id: 'reset-request', submitLabel: 'Send reset link' },
];

// The browser client: records every auth call on window.__authCalls. Only what LoginForm
// touches in reset mode exists; anything else throws, so an unexpected call is loud.
const SUPABASE_STUB = `
  export function createBrowserClient() {
    const rec = (fn, email) => { (window.__authCalls ||= []).push({ fn, email }); };
    return {
      auth: {
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: null } }),
        resetPasswordForEmail: async (email) => { rec('resetPasswordForEmail', email); return { error: null }; },
        signInWithOtp: async ({ email }) => { rec('signInWithOtp', email); return { error: null }; },
        signInWithPassword: async ({ email }) => { rec('signInWithPassword', email); return { error: null }; },
      },
    };
  }`;

let browser;
let built;
test('Chromium launches and the real auth forms bundle', async () => {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import LoginForm from './src/components/LoginForm.tsx';
        import ResetPasswordRequestForm from './src/components/ResetPasswordRequestForm.tsx';
        import './src/app/globals.css';
        const el = window.__form === 'login'
          ? React.createElement(LoginForm, { initialMode: 'reset' })
          : React.createElement(ResetPasswordRequestForm);
        createRoot(document.getElementById('root')).render(el);`,
      resolveDir: WEB,
      loader: 'js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    // LoginForm reads the hCaptcha site key (sign-up only); unset here, as on a fresh deploy.
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY': 'undefined' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    plugins: [{
      name: 'stub-supabase',
      setup(b) {
        b.onResolve({ filter: /^@\/lib\/auth\/supabase$/ }, () => ({ path: 'supabase-stub', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: SUPABASE_STUB, loader: 'js' }));
      },
    }],
    logLevel: 'silent',
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  built = { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
  // BROWSER_GATE_CHROME: a local Chrome binary for a box that cannot download Playwright's
  // Chromium. CI leaves it unset and uses the pinned Chromium.
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
});

for (const form of FORMS) {
  test(`#813 item 4: ${form.name} never sends an email with spaces around it`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    for (const c of CASES) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await ctx.newPage();
      const errors = [];
      const posted = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('http://gate.test/**', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname === '/')
          return route.fulfill({ contentType: 'text/html', body:
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<link rel="stylesheet" href="/out.css"></head><body><main id="root"></main>' +
            `<script>window.__form=${JSON.stringify(form.id)};window.__authCalls=[];</script><script src="/out.js"></script></body></html>` });
        if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
        if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
        if (u.pathname === '/api/auth/reset-password-request' && route.request().method() === 'POST') {
          try { posted.push(JSON.parse(route.request().postData() ?? '{}').email); } catch { posted.push(`<unparseable body: ${route.request().postData()}>`); }
          return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
        }
        return route.fulfill({ status: 404, body: '' });
      });
      const tag = `${form.id} / ${c.name}`;
      try {
        await page.goto('http://gate.test/');
        // The form's first input is the email field, whatever its type attribute says.
        const field = page.locator('form input').first();
        await field.waitFor({ timeout: 30000 }).catch((e) => {
          throw new Error(`${tag}: the form did not render (${errors.join(' | ') || e.message})`);
        });
        await field.click();
        await page.keyboard.type(c.typed);
        await page.locator('form').getByRole('button', { name: form.submitLabel }).click();
        if (c.sent.length) {
          // The reset call is async: wait for it (or give up after 5 s and report what arrived).
          await page.waitForFunction(
            (id) => (id === 'login' ? (window.__authCalls ?? []).length > 0 : !!document.querySelector('[role="status"]')),
            form.id, { timeout: 5000 },
          ).catch(() => {});
        } else {
          await page.waitForTimeout(400);
        }
        const state = await page.evaluate(() => {
          const el = document.querySelector('form input');
          return {
            calls: window.__authCalls ?? [],
            valid: el ? el.validity.valid : null,
            message: el ? el.validationMessage : null,
          };
        });
        const sent = form.id === 'login'
          ? state.calls.filter((x) => x.fn === 'resetPasswordForEmail').map((x) => x.email)
          : posted;
        const other = state.calls.filter((x) => x.fn !== 'resetPasswordForEmail');
        if (JSON.stringify(sent) !== JSON.stringify(c.sent))
          f.push(`${tag}: reached the reset call ${JSON.stringify(sent)}, expected ${JSON.stringify(c.sent)}`);
        for (const e of sent)
          if (typeof e !== 'string' || e !== e.trim()) f.push(`${tag}: an untrimmed email reached the reset call: ${JSON.stringify(e)}`);
        if (other.length) f.push(`${tag}: unexpected auth calls ${JSON.stringify(other)}`);
        if (!c.sent.length && !sent.length && (state.valid !== false || !state.message))
          f.push(`${tag}: nothing was sent, but the browser did not refuse the field (valid=${state.valid}, message=${JSON.stringify(state.message)})`);
        if (errors.length) f.push(`${tag}: the page threw: ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    assert.deepEqual(f, [], f.join('\n'));
  });
}

test('teardown', async () => {
  await browser?.close();
});
