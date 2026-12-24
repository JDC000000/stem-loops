// Preloaded (NODE_OPTIONS=--require) into the stack's `next start`, never into a build or a deployment.
// The app is unchanged; two things about the machine it runs on are different:
//   1. requests to api.stripe.com and hcaptcha.com go to the stack's own stand-in
//      (mock_payments.py) on 127.0.0.1:$STACK_PAY_PORT, so nothing can reach the real ones;
//   2. the page's Content-Security-Policy also names the loopback sign-in and storage mocks. In
//      production those are https://*.supabase.co and https://*.r2.cloudflarestorage.com, which the
//      policy already allows. Playwright's bypassCSP does this job on Chromium only (#789).
'use strict';
const http = require('node:http');
const https = require('node:https');
const { syncBuiltinESMExports } = require('node:module');

const PORT = Number(process.env.STACK_PAY_PORT);
if (!Number.isInteger(PORT) || PORT < 1) throw new Error('loopback-hosts: STACK_PAY_PORT is not set');
const REROUTED = new Set(['api.stripe.com', 'hcaptcha.com']);

const realFetch = globalThis.fetch;
globalThis.fetch = function fetch(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!REROUTED.has(url.hostname)) return realFetch(input, init);
  const local = `http://127.0.0.1:${PORT}${url.pathname}${url.search}`;
  return realFetch(typeof input === 'string' || input instanceof URL ? local : new Request(local, input), init);
};

const realRequest = https.request;
https.request = function request(options, ...rest) {
  const host = options && typeof options === 'object' ? (options.hostname ?? options.host) : null;
  if (!REROUTED.has(host)) return realRequest.call(https, options, ...rest);
  const { path, method, headers } = options;
  return http.request({ host: '127.0.0.1', port: PORT, path, method, headers }, ...rest);
};
syncBuiltinESMExports();

const LOOPBACK = [process.env.STACK_GOTRUE_PORT, process.env.STACK_S3_PORT].map((p) => `http://127.0.0.1:${p}`).join(' ');
// Next can set the header twice on one response, so a policy that has the names already is left as it is.
const withLoopback = (csp) => (String(csp).includes(LOOPBACK) ? csp : String(csp).replace(/(^|; )(connect-src|media-src) /g, `$1$2 ${LOOPBACK} `));
const { setHeader } = http.ServerResponse.prototype;
http.ServerResponse.prototype.setHeader = function (name, value) {
  return setHeader.call(this, name, String(name).toLowerCase() === 'content-security-policy' ? withLoopback(value) : value);
};
