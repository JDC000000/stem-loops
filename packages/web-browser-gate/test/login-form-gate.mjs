// Shared setup for the real-Chromium auth-form gates (#938): auth-email-trim.test.mjs and
// auth-email-otp.test.mjs. Not a test file itself (the package runs test/*.test.mjs only).
//
//   bundleAuthForms(): esbuild-bundles the real apps/web auth components with
//     @/lib/auth/supabase replaced by the caller's stub module, and returns { js, css }.
//     siteKey unset (default): NEXT_PUBLIC_HCAPTCHA_SITE_KEY is undefined, as on a fresh deploy,
//     and the real @hcaptcha/react-hcaptcha is bundled (it never renders outside sign-up).
//     siteKey set: the key is defined and @hcaptcha/react-hcaptcha is replaced by HCAPTCHA_STUB,
//     a widget that reports a solved challenge on mount, so the Resend path runs in Chromium.
//   launchGateBrowser(): Playwright's pinned Chromium, or BROWSER_GATE_CHROME (a local Chrome
//     binary for a box that cannot download Playwright's Chromium; CI leaves it unset).
//   openGatePage(): a fresh 390x844 context whose http://gate.test/ serves the bundle into
//     <main id="root">, after the caller's inline script; page errors are collected.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
export const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));

export const HCAPTCHA_TOKEN = 'gate-captcha-token';
const HCAPTCHA_STUB = `
  import { forwardRef, useEffect, useImperativeHandle } from 'react';
  const HCaptcha = forwardRef(function HCaptcha(props, ref) {
    useImperativeHandle(ref, () => ({ resetCaptcha() {} }));
    useEffect(() => { props.onVerify?.(${JSON.stringify(HCAPTCHA_TOKEN)}); }, []);
    return null;
  });
  export default HCaptcha;`;

// imports: import lines for the components (paths relative to apps/web).
// element: a JS expression for the React element to render (React is in scope).
export async function bundleAuthForms({ imports, element, supabaseStub, siteKey }) {
  // '' or null would wire the stub while the product treats the key as absent: refuse them.
  assert.ok(siteKey === undefined || (typeof siteKey === 'string' && siteKey !== ''), `siteKey must be unset or a non-empty string, got ${JSON.stringify(siteKey)}`);
  const stubs = { supabase: supabaseStub };
  if (siteKey !== undefined) stubs.hcaptcha = HCAPTCHA_STUB;
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        ${imports}
        import './src/app/globals.css';
        createRoot(document.getElementById('root')).render(${element});`,
      resolveDir: WEB,
      loader: 'js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY': siteKey === undefined ? 'undefined' : JSON.stringify(siteKey),
    },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    plugins: [{
      name: 'stub-auth-modules',
      setup(b) {
        b.onResolve({ filter: /^@\/lib\/auth\/supabase$/ }, () => ({ path: 'supabase', namespace: 'stub' }));
        if (stubs.hcaptcha)
          b.onResolve({ filter: /^@hcaptcha\/react-hcaptcha$/ }, () => ({ path: 'hcaptcha', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js', resolveDir: WEB }));
      },
    }],
    logLevel: 'silent',
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  // The stub is the only source of HCAPTCHA_TOKEN: it must be in a keyed bundle and never in a
  // no-key one (which has to match a fresh deploy, with the real widget).
  assert.equal(js.text.includes(HCAPTCHA_TOKEN), siteKey !== undefined,
    siteKey === undefined ? 'hCaptcha stub leaked into a bundle with no site key' : 'hCaptcha stub missing from a bundle with a site key');
  return { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
}

export async function launchGateBrowser() {
  const browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
  return browser;
}

// initScript: inline JS run before the bundle. onRoute(route, url): handle any other request
// (return its fulfil promise) or return undefined for a 404.
export async function openGatePage(browser, built, { initScript, onRoute } = {}) {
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
        `<script>${initScript ?? ''}</script><script src="/out.js"></script></body></html>` });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    const handled = onRoute?.(route, u);
    if (handled) return handled;
    return route.fulfill({ status: 404, body: '' });
  });
  return { ctx, page, errors };
}
