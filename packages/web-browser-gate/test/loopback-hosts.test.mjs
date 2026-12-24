// stack/loopback-hosts.cjs, as the journeys' web server loads it: calls to Stripe and hCaptcha reach the
// stand-in on this machine and never the network, other calls are untouched, and the page's policy gains the
// loopback mocks and nothing else.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SHIM = fileURLToPath(new URL('../stack/loopback-hosts.cjs', import.meta.url));
const run = promisify(execFile);

test('Stripe and hCaptcha go to the stand-in; the policy names the mocks; other hosts are left alone', async () => {
  const seen = [];
  const mock = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => { seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''} ${body}`); res.end('{"ok":true}'); });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const port = mock.address().port;
  const child = `
    import * as https from 'node:https';
    import { createServer } from 'node:http';
    const viaHttps = await new Promise((ok, no) => {
      const q = https.request({ host: 'api.stripe.com', port: '443', path: '/v1/customers?a=1', method: 'POST', headers: { authorization: 'Bearer k' }, agent: new https.Agent() }, (r) => { let b = ''; r.on('data', (d) => (b += d)).on('end', () => ok(b)); });
      q.on('error', no); q.write('x=1'); q.end();
    });
    const viaFetch = await (await fetch('https://hcaptcha.com/siteverify', { method: 'POST', body: 'response=t' })).text();
    const app = createServer((q, r) => { r.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; media-src 'self'; frame-src x"); r.setHeader('content-security-policy', r.getHeader('content-security-policy')); r.setHeader('X-Other', "connect-src 'self'"); r.end('app'); });
    await new Promise((r) => app.listen(0, '127.0.0.1', r));
    const page = await fetch('http://127.0.0.1:' + app.address().port);
    console.log(JSON.stringify({ viaHttps, viaFetch, body: await page.text(), csp: page.headers.get('content-security-policy'), other: page.headers.get('x-other') }));
    app.close(); app.closeAllConnections();`;
  try {
    const { stdout } = await run(process.execPath, ['--require', SHIM, '--input-type=module', '-e', child], {
      env: { PATH: process.env.PATH, STACK_PAY_PORT: String(port), STACK_GOTRUE_PORT: '54321', STACK_S3_PORT: '54322' }, timeout: 20_000,
    });
    const out = JSON.parse(stdout);
    assert.deepEqual([out.viaHttps, out.viaFetch, out.body], ['{"ok":true}', '{"ok":true}', 'app']);
    assert.deepEqual(seen, ['POST /v1/customers?a=1 Bearer k x=1', 'POST /siteverify  response=t']);
    assert.equal(out.csp, "default-src 'self'; connect-src http://127.0.0.1:54321 http://127.0.0.1:54322 'self'; media-src http://127.0.0.1:54321 http://127.0.0.1:54322 'self'; frame-src x");
    assert.equal(out.other, "connect-src 'self'");
  } finally {
    mock.close();
  }
});

test('without the stand-in\'s port the server does not start at all', async () => {
  await assert.rejects(run(process.execPath, ['--require', SHIM, '-e', '0'], { env: { PATH: process.env.PATH } }), /STACK_PAY_PORT is not set/);
});
