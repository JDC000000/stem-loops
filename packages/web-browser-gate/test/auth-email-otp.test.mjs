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
// BROWSER_GATE_CHROME: a local Chrome binary for a box that cannot download Playwright's
// Chromium (same opt-in as auth-email-trim.test.mjs). It FAILS (never skips) without Chromium.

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
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import LoginForm from './src/components/LoginForm.tsx';
        import './src/app/globals.css';
        createRoot(document.getElementById('root')).render(React.createElement(LoginForm, {}));`,
      resolveDir: WEB,
      loader: 'js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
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
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
});

test('#931 /login "Email me a one-time link" never sends an email with spaces around it', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const f = [];
  for (const c of CASES) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.route('http://gate.test/**', async (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><main id="root"></main>' +
          '<script>window.__otpCalls=[];</script><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      return route.fulfill({ status: 404, body: '' });
    });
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
        return { calls: window.__otpCalls, valid: el.validity.valid, message: el.validationMessage };
      });
      if (JSON.stringify(state.calls) !== JSON.stringify(c.sent))
        f.push(`${tag}: reached signInWithOtp ${JSON.stringify(state.calls)}, expected ${JSON.stringify(c.sent)}`);
      for (const e of state.calls)
        if (typeof e !== 'string' || e !== e.trim()) f.push(`${tag}: an untrimmed email reached signInWithOtp: ${JSON.stringify(e)}`);
      if (!c.sent.length && (state.valid !== false || !state.message))
        f.push(`${tag}: nothing was sent, but the browser did not flag the field (valid=${state.valid}, message=${JSON.stringify(state.message)})`);
      if (errors.length) f.push(`${tag}: the page threw: ${errors.join(' | ')}`);
    } finally {
      await ctx.close();
    }
  }
  assert.deepEqual(f, [], f.join('\n'));
});

test('teardown', async () => {
  await browser?.close();
});
