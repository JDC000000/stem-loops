// serverGet tests: host/proto/cookie handling and never-throws contract. No real network:
// next/headers is stubbed via a data: URL module and global fetch is stubbed.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const stub =
  'export const headers = () => globalThis.__headers();\n' +
  'export const cookies = () => globalThis.__cookies();\n';
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(stub).toString('base64');
const src = readFileSync(join(WEB, 'src/lib/billing/server-fetch.ts'), 'utf8');
const js = ts
  .transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  .outputText.replace(/from ['"]next\/headers['"]/, `from '${stubUrl}'`);
assert.ok(js.includes(stubUrl), 'next/headers import must be rewritten');
const { serverGet } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const realFetch = globalThis.fetch;
let calls;
let hdrs;
let cookieStr;

beforeEach(() => {
  calls = [];
  hdrs = { host: 'example.com' };
  cookieStr = '';
  globalThis.__headers = () => ({ get: (n) => (n in hdrs ? hdrs[n] : null) });
  globalThis.__cookies = () => ({ toString: () => cookieStr });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete globalThis.__headers;
  delete globalThis.__cookies;
});

function stubFetch(impl) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return impl(url, init);
  };
}
const okRes = (body) => ({ ok: true, status: 200, json: async () => body });

test('x-forwarded-host is preferred over host', async () => {
  hdrs = { 'x-forwarded-host': 'fwd.example.com', host: 'internal:3000' };
  stubFetch(() => okRes({}));
  await serverGet('/api/x');
  assert.equal(calls[0].url, 'https://fwd.example.com/api/x');
});

test('host is used when x-forwarded-host is absent', async () => {
  hdrs = { host: 'plain.example.com' };
  stubFetch(() => okRes({}));
  await serverGet('/api/x');
  assert.equal(calls[0].url, 'https://plain.example.com/api/x');
});

test('no host at all returns status 0 and never calls fetch', async () => {
  hdrs = {};
  stubFetch(() => okRes({}));
  assert.deepEqual(await serverGet('/api/x'), { ok: false, status: 0 });
  assert.equal(calls.length, 0);
});

test('empty host string is treated as no host', async () => {
  hdrs = { host: '' };
  stubFetch(() => okRes({}));
  assert.deepEqual(await serverGet('/api/x'), { ok: false, status: 0 });
  assert.equal(calls.length, 0);
});

test('x-forwarded-proto is preferred over the default', async () => {
  hdrs = { host: 'example.com', 'x-forwarded-proto': 'http' };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].url, 'http://example.com/p');
});

test('x-forwarded-proto https wins even for localhost', async () => {
  hdrs = { host: 'localhost:3000', 'x-forwarded-proto': 'https' };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].url, 'https://localhost:3000/p');
});

test('proto defaults to http for a localhost host', async () => {
  hdrs = { host: 'localhost:3000' };
  stubFetch(() => okRes({}));
  await serverGet('/api/credits');
  assert.equal(calls[0].url, 'http://localhost:3000/api/credits');
});

test('proto defaults to https for a non-localhost host', async () => {
  hdrs = { host: 'stem-loops.com' };
  stubFetch(() => okRes({}));
  await serverGet('/api/credits');
  assert.equal(calls[0].url, 'https://stem-loops.com/api/credits');
});

test('localhost check is a prefix match (not contains, not equals)', async () => {
  hdrs = { host: 'mylocalhost.example.com' };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].url, 'https://mylocalhost.example.com/p');
  hdrs = { host: 'localhost.example.com' };
  await serverGet('/p');
  assert.equal(calls[1].url, 'http://localhost.example.com/p');
  hdrs = { host: 'localhos.example.com' };
  await serverGet('/p');
  assert.equal(calls[2].url, 'https://localhos.example.com/p');
  hdrs = { host: 'local.example.com' };
  await serverGet('/p');
  assert.equal(calls[3].url, 'https://local.example.com/p');
});

test('the proto default is decided by the chosen (forwarded) host', async () => {
  hdrs = { 'x-forwarded-host': 'localhost:1', host: 'prod.example.com' };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].url, 'http://localhost:1/p');
});

test('URL is proto://host + path exactly, query preserved', async () => {
  hdrs = { host: 'example.com' };
  stubFetch(() => okRes({}));
  await serverGet('/api/entitlements?x=1&y=2');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.com/api/entitlements?x=1&y=2');
});

test('non-empty cookie string is forwarded verbatim as the cookie header', async () => {
  cookieStr = 'sb-access=abc; sb-refresh=def';
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.deepEqual(calls[0].init.headers, { cookie: 'sb-access=abc; sb-refresh=def' });
});

test('empty cookie string sends no cookie key at all', async () => {
  cookieStr = '';
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.deepEqual(calls[0].init.headers, {});
  assert.equal('cookie' in calls[0].init.headers, false);
});

test('fetch is called with cache no-store', async () => {
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].init.cache, 'no-store');
});

test('ok response returns {ok:true,data}', async () => {
  stubFetch(() => okRes({ credits_remaining: 7 }));
  assert.deepEqual(await serverGet('/p'), { ok: true, data: { credits_remaining: 7 } });
});

test('ok response with falsy data (null) still returns ok:true', async () => {
  stubFetch(() => okRes(null));
  assert.deepEqual(await serverGet('/p'), { ok: true, data: null });
});

for (const status of [401, 404, 500]) {
  test(`non-ok ${status} returns {ok:false,status:${status}} and does not read json`, async () => {
    let jsonRead = false;
    stubFetch(() => ({
      ok: false,
      status,
      json: async () => {
        jsonRead = true;
        return {};
      },
    }));
    assert.deepEqual(await serverGet('/p'), { ok: false, status });
    assert.equal(jsonRead, false);
  });
}

test('fetch rejecting returns status 0 and does not throw', async () => {
  stubFetch(() => Promise.reject(new Error('network down')));
  assert.deepEqual(await serverGet('/p'), { ok: false, status: 0 });
});

test('res.json() rejecting returns status 0 (not the response status)', async () => {
  stubFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }));
  assert.deepEqual(await serverGet('/p'), { ok: false, status: 0 });
});

test('headers() throwing returns status 0 and fetch is never called', async () => {
  globalThis.__headers = () => { throw new Error('outside request scope'); };
  stubFetch(() => okRes({}));
  assert.deepEqual(await serverGet('/p'), { ok: false, status: 0 });
  assert.equal(calls.length, 0);
});

test('cookies() throwing returns status 0 and fetch is never called', async () => {
  globalThis.__cookies = () => { throw new Error('outside request scope'); };
  stubFetch(() => okRes({}));
  assert.deepEqual(await serverGet('/p'), { ok: false, status: 0 });
  assert.equal(calls.length, 0);
});

test('cookies() is read only after a host is found (no host short-circuits)', async () => {
  hdrs = {};
  let cookiesRead = false;
  globalThis.__cookies = () => { cookiesRead = true; return { toString: () => '' }; };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(cookiesRead, false);
});

// Characterization: `??` only falls through on null/undefined, not on an empty string.
test('empty x-forwarded-host is not replaced by host (?? not ||)', async () => {
  hdrs = { 'x-forwarded-host': '', host: 'example.com' };
  stubFetch(() => okRes({}));
  assert.deepEqual(await serverGet('/p'), { ok: false, status: 0 });
  assert.equal(calls.length, 0);
});

test('empty x-forwarded-proto is not replaced by the default (?? not ||)', async () => {
  hdrs = { host: 'example.com', 'x-forwarded-proto': '' };
  stubFetch(() => okRes({}));
  await serverGet('/p');
  assert.equal(calls[0].url, '://example.com/p');
});

// ── 26B fix round: survivors of the re-derived mutant set (trim, encodeURI, ok vs status) ──

test('header and cookie values are used verbatim (no trimming; the HTTP layer already trims)', async () => {
  hdrs = { 'x-forwarded-host': ' fwd.example.com ', 'x-forwarded-proto': ' https ' };
  cookieStr = 'sb=abc ';
  stubFetch(() => okRes({}));
  await serverGet('/api/x');
  assert.equal(calls[0].url, ' https :// fwd.example.com /api/x');
  assert.deepEqual(calls[0].init.headers, { cookie: 'sb=abc ' });
});

test('a whitespace-only host is not treated as "no host" (only null/empty short-circuits)', async () => {
  hdrs = { host: '  ' };
  stubFetch(() => okRes({ ok: 1 }));
  assert.deepEqual(await serverGet('/api/x'), { ok: true, data: { ok: 1 } });
  assert.equal(calls.length, 1);
});

test('the path is appended raw, not re-encoded (percent-escapes and spaces untouched)', async () => {
  stubFetch(() => okRes({}));
  await serverGet('/api/x?next=%2Faccount&q=a b');
  assert.equal(calls[0].url, 'https://example.com/api/x?next=%2Faccount&q=a b');
});

test('success is decided by res.ok, not by the status code (non-ok 3xx and ok with odd status)', async () => {
  let jsonRead = false;
  stubFetch(() => ({ ok: false, status: 304, json: async () => { jsonRead = true; return {}; } }));
  assert.deepEqual(await serverGet('/api/x'), { ok: false, status: 304 });
  assert.equal(jsonRead, false);
  stubFetch(() => ({ ok: true, status: 499, json: async () => ({ d: 1 }) }));
  assert.deepEqual(await serverGet('/api/x'), { ok: true, data: { d: 1 } });
});

test('Next 15: headers() and cookies() return Promises and both are awaited', async () => {
  globalThis.__headers = async () => ({ get: (n) => (n === 'host' ? 'example.com' : null) });
  globalThis.__cookies = async () => ({ toString: () => 'sb-x-auth-token=abc' });
  stubFetch(() => okRes({ n: 1 }));
  assert.deepEqual(await serverGet('/p'), { ok: true, data: { n: 1 } });
  assert.equal(calls[0].url, 'https://example.com/p');
  assert.deepEqual(calls[0].init.headers, { cookie: 'sb-x-auth-token=abc' });
});
