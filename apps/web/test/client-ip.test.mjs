// Pins lib/client-ip.ts: the spoof-resistant client-IP resolver behind every
// rate-limit / admission gate, and the keyed IP hash.
//
// The real module is loaded through a data-URL transpile (same approach as
// test/helpers/pure-libs.mjs), with '@/lib/secret-env' wired to the real
// src/lib/secret-env.ts. TRUSTED_PROXY_HOPS is read at module load, so every
// case loads a FRESH module instance with the env set, then restores the env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SECRET_ENV_URL } from './helpers/pure-libs.mjs';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'client-ip.ts');
const JS = ts
  .transpileModule(readFileSync(SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  .outputText.replace(/from ['"]@\/lib\/secret-env['"]/g, `from '${SECRET_ENV_URL}'`);

let n = 0;
const ENV_KEYS = ['TRUSTED_PROXY_HOPS', 'IP_HASH_KEY', 'VERCEL_ENV', 'NODE_ENV'];

// Run fn(mod) with `env` applied (undefined = delete), a fresh module instance, and the
// env + console.warn restored afterwards. Async so the dynamic import can be awaited.
async function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
    const url =
      'data:text/javascript;base64,' + Buffer.from(JS + `\n// instance ${++n}\n`).toString('base64');
    const mod = await import(url);
    return await fn(mod);
  } finally {
    console.warn = warn;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const req = (h = {}) => ({
  headers: { get: (k) => (Object.hasOwn(h, k.toLowerCase()) ? h[k.toLowerCase()] : null) },
});
const xff = (v, extra = {}) => req({ 'x-forwarded-for': v, ...extra });
const ipOf = (env, request) => withEnv(env, (m) => m.clientIp(request));

test('default hops (unset) = 1: rightmost XFF entry', async () => {
  assert.equal(await ipOf({}, xff('1.1.1.1, 2.2.2.2, 3.3.3.3')), '3.3.3.3');
  assert.equal(await ipOf({}, xff('9.9.9.9')), '9.9.9.9');
});

test('spoofed leftmost entries are ignored', async () => {
  assert.equal(await ipOf({}, xff('6.6.6.6, 6.6.6.7, 8.8.8.8')), '8.8.8.8');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, xff('6.6.6.6, 7.7.7.7, 8.8.8.8')), '7.7.7.7');
});

test('hops=2 and hops=3 pick the Nth entry from the right', async () => {
  const chain = xff('a, b, c, d');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '1' }, chain), 'd');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, chain), 'c');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '3' }, chain), 'b');
});

test('hops equal to chain length picks the leftmost (>= boundary)', async () => {
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, xff('a, b')), 'a');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '1' }, xff('a')), 'a');
});

test('invalid / zero / negative / non-numeric / empty hops fall back to 1', async () => {
  const chain = xff('a, b, c');
  for (const v of ['0', '-1', '-5', 'abc', '', ' ', 'NaN', 'Infinity']) {
    assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: v }, chain), 'c', `hops=${JSON.stringify(v)}`);
  }
});

test('numeric-prefix hops use parseInt semantics', async () => {
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2abc' }, xff('a, b, c')), 'b');
});

test('hops are parsed as base 10 (a two-digit value is not read in a smaller base)', async () => {
  const chain = xff('a, b, c, d, e, f, g, h, i, j, k');
  // base 10: hops=10 -> 10th from the right = 'b'; base 9 would give 9 -> 'c'; base 16 would give 16 -> fallthrough
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '10' }, chain), 'b');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '11' }, chain), 'a');
});

test('XFF shorter than hops falls through to x-real-ip', async () => {
  const r = xff('a, b', { 'x-real-ip': '4.4.4.4' });
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '3' }, r), '4.4.4.4');
});

test('XFF shorter than hops and no x-real-ip -> 0.0.0.0 sentinel', async () => {
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '3' }, xff('a, b')), '0.0.0.0');
});

test('whitespace around XFF entries is trimmed', async () => {
  assert.equal(await ipOf({}, xff('  1.1.1.1 ,   2.2.2.2   ')), '2.2.2.2');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, xff('\t1.1.1.1\t,\t2.2.2.2\t')), '1.1.1.1');
});

test('empty XFF entries are filtered before counting hops', async () => {
  assert.equal(await ipOf({}, xff('a,,b')), 'b');
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, xff('a,,b')), 'a');
  assert.equal(await ipOf({}, xff('a, b,')), 'b');
  // " , " has no real entries: falls through to x-real-ip / sentinel
  assert.equal(await ipOf({}, xff(' , ', { 'x-real-ip': '5.5.5.5' })), '5.5.5.5');
  assert.equal(await ipOf({}, xff(' , ')), '0.0.0.0');
  // filtering matters for the length check: 'a,,' is ONE entry, so hops=2 falls through
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '2' }, xff('a,,', { 'x-real-ip': '5.5.5.5' })), '5.5.5.5');
});

test('XFF absent or empty -> x-real-ip, trimmed', async () => {
  assert.equal(await ipOf({}, req({ 'x-real-ip': '7.7.7.7' })), '7.7.7.7');
  assert.equal(await ipOf({}, req({ 'x-real-ip': '  7.7.7.7  ' })), '7.7.7.7');
  assert.equal(await ipOf({}, xff('', { 'x-real-ip': '7.7.7.7' })), '7.7.7.7');
});

test('x-real-ip blank or absent -> 0.0.0.0 sentinel', async () => {
  assert.equal(await ipOf({}, req({})), '0.0.0.0');
  assert.equal(await ipOf({}, req({ 'x-real-ip': '' })), '0.0.0.0');
  assert.equal(await ipOf({}, req({ 'x-real-ip': '   ' })), '0.0.0.0');
  assert.equal(await ipOf({}, xff('', { 'x-real-ip': ' ' })), '0.0.0.0');
});

test('XFF wins over x-real-ip when long enough', async () => {
  assert.equal(await ipOf({}, xff('a, b', { 'x-real-ip': '4.4.4.4' })), 'b');
});

test('works with a real Headers object', async () => {
  const r = { headers: new Headers({ 'X-Forwarded-For': '1.1.1.1, 2.2.2.2' }) };
  assert.equal(await ipOf({}, r), '2.2.2.2');
});

const sha = (s) => createHash('sha256').update(s).digest('hex');

test('hashIp = sha256(key + ip) hex, 64 chars, deterministic', async () => {
  await withEnv({ IP_HASH_KEY: 'k1' }, (m) => {
    const h = m.hashIp('1.2.3.4');
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(h, sha('k1' + '1.2.3.4'));
    assert.equal(m.hashIp('1.2.3.4'), h);
    assert.notEqual(h, sha('1.2.3.4' + 'k1'), 'key must come first');
    assert.notEqual(h, sha('1.2.3.4'), 'key must be mixed in');
  });
});

test('hashIp: different ip -> different hash; different key -> different hash', async () => {
  const a = await withEnv({ IP_HASH_KEY: 'k1' }, (m) => [m.hashIp('1.2.3.4'), m.hashIp('1.2.3.5')]);
  const b = await withEnv({ IP_HASH_KEY: 'k2' }, (m) => m.hashIp('1.2.3.4'));
  assert.notEqual(a[0], a[1]);
  assert.notEqual(a[0], b);
  assert.equal(b, sha('k2' + '1.2.3.4'));
});

test('hashIp reads IP_HASH_KEY per call, not at module load', async () => {
  await withEnv({ IP_HASH_KEY: 'first' }, (m) => {
    const h1 = m.hashIp('1.1.1.1');
    process.env.IP_HASH_KEY = 'second';
    assert.equal(m.hashIp('1.1.1.1'), sha('second1.1.1.1'));
    assert.notEqual(h1, m.hashIp('1.1.1.1'));
  });
});

test('clientIpHashOf = hashIp(clientIp(request))', async () => {
  await withEnv({ IP_HASH_KEY: 'k1', TRUSTED_PROXY_HOPS: '2' }, (m) => {
    const r = xff('9.9.9.9, 1.2.3.4, 5.6.7.8');
    assert.equal(m.clientIpHashOf(r), sha('k1' + '1.2.3.4'));
    assert.equal(m.clientIpHashOf(req({})), sha('k1' + '0.0.0.0'));
  });
});

test('hashIp throws MissingSecretError when IP_HASH_KEY unset and VERCEL_ENV=production', async () => {
  await withEnv({ VERCEL_ENV: 'production' }, (m) => {
    assert.throws(() => m.hashIp('1.2.3.4'), { name: 'MissingSecretError', message: /IP_HASH_KEY/ });
    assert.throws(() => m.clientIpHashOf(req({})), { name: 'MissingSecretError' });
  });
  await withEnv({ VERCEL_ENV: 'production', IP_HASH_KEY: '   ' }, (m) => {
    assert.throws(() => m.hashIp('1.2.3.4'), { name: 'MissingSecretError' });
  });
});

test('clientIp itself does not need the secret (resolves in production without IP_HASH_KEY)', async () => {
  assert.equal(await ipOf({ VERCEL_ENV: 'production' }, xff('a, b')), 'b');
});

test('unset IP_HASH_KEY outside production uses the dev default "dev-key"', async () => {
  await withEnv({}, (m) => assert.equal(m.hashIp('1.2.3.4'), sha('dev-key1.2.3.4')));
  await withEnv({ VERCEL_ENV: 'preview', NODE_ENV: 'production' }, (m) =>
    assert.equal(m.hashIp('1.2.3.4'), sha('dev-key1.2.3.4')),
  );
});

test('env and console.warn are restored after each case', async () => {
  const before = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const warn = console.warn;
  await withEnv({ TRUSTED_PROXY_HOPS: '9', IP_HASH_KEY: 'x', VERCEL_ENV: 'production' }, () => {});
  assert.equal(console.warn, warn);
  for (const k of ENV_KEYS) assert.equal(process.env[k], before[k], k);
});

test('TRUSTED_PROXY_HOPS is fixed at module load, later env changes are ignored', async () => {
  const chain = xff('a, b, c');
  const prev = process.env.TRUSTED_PROXY_HOPS;
  try {
    // loaded with 2, env later 1 -> still 'b'
    assert.equal(
      await withEnv({ TRUSTED_PROXY_HOPS: '2' }, (m) => {
        process.env.TRUSTED_PROXY_HOPS = '1';
        return m.clientIp(chain);
      }),
      'b',
    );
    // loaded with 1, env later 2 -> still 'c'
    assert.equal(
      await withEnv({ TRUSTED_PROXY_HOPS: '1' }, (m) => {
        process.env.TRUSTED_PROXY_HOPS = '2';
        return m.clientIp(chain);
      }),
      'c',
    );
  } finally {
    if (prev === undefined) delete process.env.TRUSTED_PROXY_HOPS;
    else process.env.TRUSTED_PROXY_HOPS = prev;
  }
});

test('TRUSTED_PROXY_HOPS is parsed base 10: a hex string is not read as 2', async () => {
  assert.equal(await ipOf({ TRUSTED_PROXY_HOPS: '0x2' }, xff('a, b, c')), 'c');
});
