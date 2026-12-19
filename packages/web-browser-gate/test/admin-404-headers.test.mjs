// j14's header comparison (journeys/admin-404-headers.mjs). Pure; no browser, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ADMIN_DENIED_PATH,
  IGNORED_HEADERS,
  REWRITE_HEADER,
  REWRITTEN_PATH_HEADER,
  headerDiff,
  normaliseHeaders,
} from '../journeys/admin-404-headers.mjs';

const RW = 'http://127.0.0.1:3000/_admin-not-found';
const base = () => ({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate',
  'content-security-policy': "default-src 'self'",
  'x-frame-options': 'DENY',
  vary: 'RSC, Next-Router-State-Tree, Next-Router-Prefetch',
  'content-length': '19746',
  etag: '"abc"',
  date: 'Mon, 30 Nov 2026 20:00:00 GMT',
  connection: 'keep-alive',
  'keep-alive': 'timeout=5',
  'transfer-encoding': 'chunked',
});
const admin = (extra = {}) => ({ ...base(), [REWRITE_HEADER]: RW, ...extra });

test('the denied path matches apps/web/src/middleware.ts', () => {
  const mw = readFileSync(new URL('../../../apps/web/src/middleware.ts', import.meta.url), 'utf8');
  assert.match(mw, new RegExp(`export const ADMIN_DENIED_PATH = '${ADMIN_DENIED_PATH}';`));
  assert.equal(ADMIN_DENIED_PATH, '/_admin-not-found');
  assert.equal(REWRITE_HEADER, 'x-middleware-rewrite');
  assert.deepEqual([...IGNORED_HEADERS], ['date', 'connection', 'keep-alive', 'transfer-encoding']);
});

test('under /admin: identical headers (rewrite included) match; only the per-response ones are ignored', () => {
  const other = admin({ date: 'Tue, 01 Dec 2026 00:00:00 GMT', connection: 'close', 'keep-alive': 'timeout=9', 'transfer-encoding': 'identity' });
  assert.deepEqual(headerDiff(admin(), other), []);
});

test('under /admin: ANY other header difference is reported, rewrite and byte-derived ones included', () => {
  for (const k of ['content-type', 'cache-control', 'content-security-policy', 'x-frame-options', 'vary', 'content-length', 'etag']) {
    assert.deepEqual(headerDiff(admin(), admin({ [k]: 'other' })), [k], k);
  }
  assert.deepEqual(headerDiff(admin(), admin({ 'x-extra': '1' })), ['x-extra'], 'a header only on the missing path');
  assert.deepEqual(headerDiff(admin({ 'x-extra': '1' }), admin()), ['x-extra'], 'a header only on /admin/kpi');
  const noRw = admin();
  delete noRw[REWRITE_HEADER];
  assert.deepEqual(headerDiff(admin(), noRw), [REWRITE_HEADER], 'rewrite on /admin/kpi only');
  assert.deepEqual(headerDiff(admin(), admin({ [REWRITE_HEADER]: 'http://127.0.0.1:3000/_admin-not-found?x=1' })), [REWRITE_HEADER]);
});

test('outside /admin: the rewrite header to the denied path is the one allowed difference (plus length/etag)', () => {
  const miss = { ...base(), 'content-length': '19721', etag: '"def"' };
  assert.deepEqual(headerDiff(admin(), miss, { outsideAdmin: true }), []);
  assert.deepEqual(headerDiff(base(), miss, { outsideAdmin: true }), [], 'a host that strips the header: absent on both is fine');
  // Every other header still has to match.
  for (const k of ['content-type', 'cache-control', 'content-security-policy', 'x-frame-options', 'vary']) {
    assert.deepEqual(headerDiff(admin(), { ...miss, [k]: 'other' }, { outsideAdmin: true }), [k], k);
  }
});

test('the rewrite header must point at the denied path, on /admin/kpi, inside and outside /admin', () => {
  const bad = admin({ [REWRITE_HEADER]: 'http://127.0.0.1:3000/admin/kpi' });
  const [d] = headerDiff(bad, base(), { outsideAdmin: true });
  assert.match(d, /^x-middleware-rewrite \(not \/_admin-not-found: http:\/\/127\.0\.0\.1:3000\/admin\/kpi\)$/);
  assert.equal(headerDiff(bad, bad).length, 1, 'equal but wrong rewrite target under /admin is still reported');
  assert.equal(headerDiff(admin({ [REWRITE_HEADER]: '/_admin-not-found' }), base(), { outsideAdmin: true }).length, 0, 'a relative value');
  assert.equal(headerDiff(admin({ [REWRITE_HEADER]: 'http://[bad' }), base(), { outsideAdmin: true }).length, 1, 'unparsable value');
});

test('outside /admin: the rewrite header on the outside path itself is reported', () => {
  assert.deepEqual(headerDiff(admin(), admin(), { outsideAdmin: true }), [`${REWRITE_HEADER} (on the path outside /admin)`]);
});

test('Set-Cookie: names compared, values ignored; a missing or extra cookie is a difference', () => {
  const a = { 'set-cookie': 'sb-x-auth-token=AAA; Path=/\nother=1; Path=/' };
  assert.deepEqual(headerDiff(a, { 'set-cookie': 'other=2; Path=/\nsb-x-auth-token=BBB; Path=/' }), []);
  assert.deepEqual(headerDiff(a, { 'set-cookie': 'sb-x-auth-token=BBB; Path=/' }), ['set-cookie']);
  assert.deepEqual(headerDiff(a, {}), ['set-cookie']);
  assert.deepEqual(normaliseHeaders({ 'Set-Cookie': 'b=1\na=2\n', 'X-A': 1 }), { 'set-cookie': 'a b', 'x-a': '1' });
  assert.deepEqual(normaliseHeaders(undefined), {});
});

test('header names are compared case-insensitively', () => {
  assert.deepEqual(headerDiff({ 'Content-Type': 'text/html' }, { 'content-type': 'text/html' }), []);
  assert.deepEqual(headerDiff({ 'Content-Type': 'text/html' }, { 'content-type': 'text/x' }), ['content-type']);
});

test('j14 compares headers with headerDiff, outside /admin flagged by path', () => {
  const j14 = readFileSync(new URL('../journeys/j14-admin-404.mjs', import.meta.url), 'utf8');
  assert.match(j14, /import \{ headerDiff \} from '\.\/admin-404-headers\.mjs';/);
  assert.match(j14, /headerDiff\(admin\.headers, miss\.headers, \{ outsideAdmin: !path\.startsWith\('\/admin\/'\) \}\)/);
  assert.match(j14, /headers: h,/);
  assert.match(j14, /if \(hdrs\.length\) diff\.push\(`headers \[\$\{hdrs\.join\(', '\)\}\]`\);\n\s+j\.check\([^\n]*diff\.length === 0,/,
    'a header difference must fail the j14 check');
});

test('j14 also asks for the encoded spellings of /admin/kpi, each compared like /admin/kpi (#603 R8, fable S1)', () => {
  const j14 = readFileSync(new URL('../journeys/j14-admin-404.mjs', import.meta.url), 'utf8');
  const m = j14.match(/const ADMIN_PATHS = (\[[^\]]*\]);/);
  assert.ok(m, 'ADMIN_PATHS list missing');
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), ['/admin/kpi', '/%61dmin/kpi', '/admin%2Fkpi', '/%2Fadmin/kpi']);
  assert.match(j14, /for \(const \[mode, headers\] of MODES\) for \(const target of ADMIN_PATHS\) \{\n\s+const admin = await fetchShape\(ctx, target, headers\);/);
  assert.match(j14, /j\.check\(`\$\{who\}, \$\{mode\}: \$\{target\} is a 404`, admin\.status === 404,/);
  assert.match(j14, /j\.check\(`\$\{who\}, \$\{mode\}: \$\{target\} = \$\{path\}/);
});

test('Next 15: x-nextjs-rewritten-path follows the same rule as the rewrite header', () => {
  const adm = (x = {}) => admin({ [REWRITTEN_PATH_HEADER]: '/_admin-not-found', ...x });
  const miss = { ...base(), 'content-length': '19721', etag: '"def"' };
  assert.deepEqual(headerDiff(adm(), miss, { outsideAdmin: true }), []);
  assert.deepEqual(headerDiff(adm(), adm()), []);
  assert.deepEqual(headerDiff(adm(), admin()), [REWRITTEN_PATH_HEADER]);
  assert.equal(headerDiff(adm({ [REWRITTEN_PATH_HEADER]: '/admin/kpi' }), miss, { outsideAdmin: true }).length, 1);
  assert.deepEqual(headerDiff(adm(), { ...miss, [REWRITTEN_PATH_HEADER]: '/_admin-not-found' }, { outsideAdmin: true }),
    [`${REWRITTEN_PATH_HEADER} (on the path outside /admin)`]);
});
