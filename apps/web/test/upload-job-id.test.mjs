// #895 item 4: src/lib/upload-job-id.ts, the account binding inside an upload jobId.
//
// The REAL module (helpers/upload-job-id.mjs inlines its one '@/lib/secret-env' import). The tag
// is recomputed here INDEPENDENTLY (node:crypto, the documented layout) so the format is pinned:
// key IP_HASH_KEY, message "upload-job-id:v1:<user_id>:<first 16 hex>", first 8 bytes of the
// HMAC-SHA256, RFC 4122 variant bits in the tag's first byte, version 4 in the nonce.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { UPLOAD_JOB_ID_URL } from './helpers/upload-job-id.mjs';

const { mintUploadJobId, isUploadJobIdFor } = await import(UPLOAD_JOB_ID_URL);

const A = 'abcdef11-1111-4111-8111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ENV_KEYS = ['IP_HASH_KEY', 'VERCEL_ENV', 'NODE_ENV'];
let saved;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.IP_HASH_KEY = 'test-key-895';
  delete process.env.VERCEL_ENV;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** The documented layout, computed without the module. */
function expectedTag(key, userId, nonceHex) {
  const t = createHmac('sha256', key).update(`upload-job-id:v1:${userId}:${nonceHex}`).digest().subarray(0, 8);
  t[0] = (t[0] & 0x3f) | 0x80;
  return t.toString('hex');
}
const hexOf = (id) => id.replace(/-/g, '');

test('mint: a lowercase version-4 UUID whose last 8 bytes are the documented tag for the account', () => {
  for (let i = 0; i < 200; i++) {
    const id = mintUploadJobId(A);
    assert.match(id, V4);
    const hex = hexOf(id);
    assert.equal(hex.slice(16), expectedTag('test-key-895', A, hex.slice(0, 16)), id);
  }
});

test('mint: fresh randomness per call (no repeats, nonce half varies)', () => {
  const ids = new Set();
  const nonces = new Set();
  for (let i = 0; i < 500; i++) {
    const id = mintUploadJobId(A);
    ids.add(id);
    nonces.add(hexOf(id).slice(0, 16));
  }
  assert.equal(ids.size, 500);
  assert.equal(nonces.size, 500);
});

test('verify: true for the account it was minted for, false for any other account', () => {
  for (let i = 0; i < 50; i++) {
    const id = mintUploadJobId(A);
    assert.equal(isUploadJobIdFor(id, A), true);
    assert.equal(isUploadJobIdFor(id, B), false);
    assert.equal(isUploadJobIdFor(id, ''), false);
    assert.equal(isUploadJobIdFor(id, A.toUpperCase()), false, 'the user id is compared exactly');
  }
});

test('verify: accepts the same id in upper case (UUID_RE in POST /api/jobs is case-insensitive)', () => {
  const id = mintUploadJobId(A);
  assert.equal(isUploadJobIdFor(id.toUpperCase(), A), true);
});

test('verify: an id built by hand to the documented layout passes (the check is the layout, not a lookup)', () => {
  const nonce = '0123456789ab4def';
  const hex = nonce + expectedTag('test-key-895', B, nonce);
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  assert.equal(isUploadJobIdFor(id, B), true);
  assert.equal(isUploadJobIdFor(id, A), false);
});

test('verify: keyed by IP_HASH_KEY: an id minted under another key is refused', () => {
  const id = mintUploadJobId(A);
  process.env.IP_HASH_KEY = 'rotated-key';
  assert.equal(isUploadJobIdFor(id, A), false);
  assert.equal(isUploadJobIdFor(mintUploadJobId(A), A), true);
});

test('verify: every single hex digit changed -> false', () => {
  const id = mintUploadJobId(A);
  for (let i = 0; i < id.length; i++) {
    if (id[i] === '-') continue;
    const d = id[i] === 'f' ? 'e' : 'f';
    assert.equal(isUploadJobIdFor(id.slice(0, i) + d + id.slice(i + 1), A), false, `digit ${i}`);
  }
});

test('verify: anything that is not a dashed 36-character UUID -> false, never a throw', () => {
  const id = mintUploadJobId(A);
  const bad = [
    hexOf(id), // no dashes (32 chars)
    `${id}0`, // 37
    id.slice(0, 35),
    `${id}-`, // 37 characters, the four dashes still in place
    `${hexOf(id).slice(0, 4)}-${hexOf(id).slice(4, 8)}-${hexOf(id).slice(8, 12)}-${hexOf(id).slice(12, 16)}-${hexOf(id).slice(16)}`.slice(0, 36), // 36 chars, dashes moved
    `${hexOf(id).slice(0, 8)}${hexOf(id).slice(8, 12)}-${hexOf(id).slice(12, 16)}-${hexOf(id).slice(16, 20)}-${hexOf(id).slice(20)}-`, // dashes shifted, same 32 hex
    id.slice(0, 8) + 'x' + id.slice(9), // non-dash at a dash position
    id.slice(0, 13) + 'x' + id.slice(14),
    id.slice(0, 18) + 'x' + id.slice(19),
    id.slice(0, 23) + 'x' + id.slice(24),
    id.slice(0, 9) + 'g' + id.slice(10), // non-hex
    id.slice(0, 9) + '-' + id.slice(10), // extra dash inside a group
    '',
    'not-a-uuid',
  ];
  for (const b of bad) assert.equal(isUploadJobIdFor(b, A), false, JSON.stringify(b));
  for (const b of [null, undefined, 42, {}, ['x']]) assert.equal(isUploadJobIdFor(b, A), false, String(b));
  assert.equal(isUploadJobIdFor(id, null), false);
  assert.equal(isUploadJobIdFor(id, undefined), false);
});

test('secret: production with IP_HASH_KEY unset refuses to mint (lib/secret-env.ts), it never falls back to the dev key', () => {
  delete process.env.IP_HASH_KEY;
  process.env.VERCEL_ENV = 'production';
  assert.throws(() => mintUploadJobId(A), /IP_HASH_KEY is not set/);
  assert.throws(() => isUploadJobIdFor('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', A), /IP_HASH_KEY is not set/);
});
