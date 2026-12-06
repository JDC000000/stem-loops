// Pins the real lib/r2.ts presigned-URL behaviour by parsing real signed URLs (no network).
// csp-third-party-origins.test.mjs only asserts "has X-Amz-Signature" + CSP origin; every other
// test stubs this module. Here: default/explicit TTLs, bucket+key placement, the
// response-content-disposition sanitiser (regex class, 200 cut, ordering), PUT header binding,
// the play.chords key/TTL, and MinIO path-style vs R2 host. Fresh import per env case; env is
// restored after each. Signatures depend on X-Amz-Date, so signature comparisons only pair two
// URLs minted under a pinned Date (see withFixedDate); nothing asserts wall-clock bounds.
//
// R2_PRESIGN_SRC (optional) points the loader at another copy of r2.ts. It exists only so the
// mutation run can load mutated copies; unset, the real src/lib/r2.ts is loaded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { WEB, dataUrl } from './helpers/billing-harness.mjs';

const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const bare = (spec) => new URL(import.meta.resolve(spec)).href;

const ACCOUNT = 'acct123abc';
const BUCKET = 'stem-loops-prod';
const ENV_KEYS = ['R2_ACCOUNT_ID', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'MINIO_ENDPOINT'];

const retentionUrl = dataUrl(toJs(readFileSync(join(WEB, 'src/lib/retention.ts'), 'utf8')));
const { RETENTION_SEC } = await import(retentionUrl);

/** Load a fresh r2.ts under the given env, then restore env. Env is read at import time. */
async function loadR2(extraEnv = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  try {
    process.env.R2_ACCOUNT_ID = ACCOUNT;
    process.env.R2_BUCKET_NAME = BUCKET;
    process.env.R2_ACCESS_KEY_ID = 'AKIATESTTESTTESTTEST';
    process.env.R2_SECRET_ACCESS_KEY = 'secret-secret-secret-secret';
    delete process.env.MINIO_ENDPOINT;
    Object.assign(process.env, extraEnv);
    const file = process.env.R2_PRESIGN_SRC || join(WEB, 'src/lib/r2.ts');
    const js = toJs(readFileSync(file, 'utf8'))
      .replace(/from ['"]@aws-sdk\/client-s3['"]/, `from '${bare('@aws-sdk/client-s3')}'`)
      .replace(/from ['"]@aws-sdk\/s3-request-presigner['"]/, `from '${bare('@aws-sdk/s3-request-presigner')}'`)
      .replace(/from ['"]@\/lib\/retention['"]/, `from '${retentionUrl}'`);
    const mod = await import(dataUrl(js) + '#' + Math.random());
    return { mod };
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

/** Mint with R2_BUCKET_NAME set for the duration of the call, restoring env after. */
async function withBucket(fn) {
  const saved = process.env.R2_BUCKET_NAME;
  process.env.R2_BUCKET_NAME = BUCKET;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.R2_BUCKET_NAME; else process.env.R2_BUCKET_NAME = saved;
  }
}

/** Run fn with Date pinned so two signatures are comparable (no sleeps, no clock bounds). */
async function withFixedDate(fn) {
  const RealDate = Date;
  const fixed = new RealDate('2026-01-02T03:04:05.000Z').getTime();
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length === 0) super(fixed); else super(...a); }
    static now() { return fixed; }
  };
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}

const parse = (u) => new URL(u);
const param = (u, k) => parse(u).searchParams.get(k);
const dispo = (u) => param(u, 'response-content-disposition');

let shared;
const getR2 = async () => (shared ??= await loadR2());
const mintGet = async (...a) => { const { mod } = await getR2(); return withBucket(() => mod.mintSignedUrl(...a)); };
const mintPut = async (...a) => { const { mod } = await getR2(); return withBucket(() => mod.presignPut(...a)); };
const mintChords = async (...a) => { const { mod } = await getR2(); return withBucket(() => mod.mintPlayChordsSignedUrl(...a)); };

// ---------- 1. mintSignedUrl expiry + addressing ----------

test('mintSignedUrl: default expiry is RETENTION_SEC', async () => {
  assert.equal(RETENTION_SEC, 86400);
  const u = await mintGet('jobs/abc/stems/vocals.wav');
  assert.equal(param(u, 'X-Amz-Expires'), String(RETENTION_SEC));
});

test('mintSignedUrl: explicit expiresIn is honoured (and not the default)', async () => {
  const u = await mintGet('jobs/abc/stems/vocals.wav', undefined, 777);
  assert.equal(param(u, 'X-Amz-Expires'), '777');
});

test('mintSignedUrl: R2 host, bucket in the host (virtual-host, forcePathStyle false), key in the path', async () => {
  const u = parse(await mintGet('jobs/abc/stems/vocals.wav'));
  assert.equal(u.protocol, 'https:');
  assert.equal(u.hostname, `${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(u.pathname, '/jobs/abc/stems/vocals.wav');
});

// ---------- 2. filename -> response-content-disposition ----------

test('mintSignedUrl: plain filename gives exactly attachment; filename="<name>"', async () => {
  assert.equal(dispo(await mintGet('k', 'vocals.wav')), 'attachment; filename="vocals.wav"');
});

for (const [label, ch] of [['CR', '\r'], ['LF', '\n'], ['double quote', '"'], ['backslash', '\\']]) {
  test(`mintSignedUrl: ${label} in filename becomes '_'`, async () => {
    const d = dispo(await mintGet('k', `a${ch}b.wav`));
    assert.equal(d, 'attachment; filename="a_b.wav"');
  });
}

test('mintSignedUrl: every occurrence is replaced (global flag), mixed chars', async () => {
  const d = dispo(await mintGet('k', 'a\r\n"\\b"\\\r\nc'));
  assert.equal(d, 'attachment; filename="a____b____c"');
});

test('mintSignedUrl: header-injection filename is neutralised', async () => {
  const u = await mintGet('k', 'a.wav"\r\nSet-Cookie: x=1');
  const d = dispo(u);
  assert.equal(d, 'attachment; filename="a.wav___Set-Cookie: x=1"');
  assert.doesNotMatch(d, /[\r\n]/);
  assert.doesNotMatch(u, /%0[dD]|%0[aA]/);
  // exactly the two wrapping quotes, none inside
  assert.equal(d.split('"').length - 1, 2);
  assert.equal(d.split('\\').length - 1, 0);
});

test('mintSignedUrl: harmless punctuation (space, apostrophe, unicode) is left untouched', async () => {
  assert.equal(dispo(await mintGet('k', "My Song's é.wav")), "attachment; filename=\"My Song's é.wav\"");
});

test('mintSignedUrl: 199, 200 and 201 char names (cut to exactly 200)', async () => {
  const mk = (n) => 'x'.repeat(n);
  const name = (u) => /^attachment; filename="(.*)"$/.exec(dispo(u))[1];
  assert.equal(name(await mintGet('k', mk(199))), mk(199));
  assert.equal(name(await mintGet('k', mk(200))), mk(200));
  assert.equal(name(await mintGet('k', mk(201))), mk(200));
  assert.equal(name(await mintGet('k', mk(5000))).length, 200);
});

test('mintSignedUrl: cut keeps the FIRST 200 chars', async () => {
  const s = 'a'.repeat(100) + 'b'.repeat(100) + 'c'.repeat(50);
  assert.equal(dispo(await mintGet('k', s)), `attachment; filename="${'a'.repeat(100)}${'b'.repeat(100)}"`);
});

test('mintSignedUrl: bad char at positions 200 and 201 (sanitise/cut order)', async () => {
  // Note: replace() is 1 char -> 1 char, so sanitise-then-cut and cut-then-sanitise are
  // observably identical; this pins the output at the boundary, not the order itself.
  const at200 = 'a'.repeat(199) + '"' + 'tail';
  assert.equal(dispo(await mintGet('k', at200)), `attachment; filename="${'a'.repeat(199)}_"`);
  const at201 = 'a'.repeat(200) + '"' + 'tail';
  assert.equal(dispo(await mintGet('k', at201)), `attachment; filename="${'a'.repeat(200)}"`);
  // a cut never leaves a dangling backslash/CR that would escape the closing quote
  const bs = 'a'.repeat(199) + '\\' + 'tail';
  const d = dispo(await mintGet('k', bs));
  assert.equal(d, `attachment; filename="${'a'.repeat(199)}_"`);
  assert.doesNotMatch(d, /\\/);
});

test('mintSignedUrl: no filename (undefined or empty string) -> no response-content-disposition', async () => {
  for (const f of [undefined, '']) {
    const u = parse(await mintGet('jobs/abc/x.wav', f));
    assert.equal(u.searchParams.has('response-content-disposition'), false, JSON.stringify(f));
  }
});

// ---------- 3. presignPut ----------

test('presignPut: default expiry is 900 s, explicit honoured', async () => {
  assert.equal(param(await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234), 'X-Amz-Expires'), '900');
  assert.equal(param(await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234, 60), 'X-Amz-Expires'), '60');
});

test('presignPut: bucket host and key in the path', async () => {
  const u = parse(await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234));
  assert.equal(u.hostname, `${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(u.pathname, '/jobs/abc/input.mp3');
});

test('presignPut: SignedHeaders is exactly content-length;host (content-type is NOT signed by this SDK)', async () => {
  // CHARACTERISATION of what the SDK really does today: @aws-sdk/s3-request-presigner leaves
  // content-type out of SignedHeaders, so the code comment "bound to content-type AND
  // content-length" is only true for content-length. Pinned as-is so a change is noticed.
  const u = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234);
  // see #750; when #750 is fixed, invert these two assertions (content-type then appears in X-Amz-SignedHeaders and changes the signature)
  assert.deepEqual(param(u, 'X-Amz-SignedHeaders').split(';'), ['content-length', 'host']);
});

test('presignPut: contentLength changes the signature; contentType does not (same instant)', async () => {
  const sig = (u) => param(u, 'X-Amz-Signature');
  await withFixedDate(async () => {
    const base = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234);
    const again = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234);
    const len = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1235);
    const typ = await mintPut('jobs/abc/input.mp3', 'audio/wav', 1234);
    assert.equal(sig(again), sig(base), 'same inputs, same instant: deterministic');
    assert.notEqual(sig(len), sig(base), 'content-length is bound');
    // characterisation (see SignedHeaders test): content-type is not part of the signature
    // see #750; when #750 is fixed, invert these two assertions (content-type then appears in X-Amz-SignedHeaders and changes the signature)
    assert.equal(sig(typ), sig(base), 'content-type is not bound today');
  });
});

// ---------- known-answer signatures ----------
// Golden values were computed once from r2.ts, then re-derived independently with a scratch
// script that builds the same URL straight from @aws-sdk (S3Client + getSignedUrl) with the same
// fake creds, bucket, key and pinned date. They bind the signing key, bucket, key, expiry and
// (for PUT) the signed content-length VALUE, which the "differs" tests above cannot.
const GOLDEN_GET_SIG = 'ed2bc89551cd55074d9209d23012ba294f40633915e7edde0f32ee58cf99058b';
const GOLDEN_PUT_SIG = 'd45394ca38c8944274031db9726f1bcc756da784d9566f596e6e8d6f3d75db04';

test('known answer: GET signature under a pinned Date', async () => {
  await withFixedDate(async () => {
    const u = await mintGet('jobs/abc/stems/vocals.wav');
    assert.equal(param(u, 'X-Amz-Date'), '20260102T030405Z');
    assert.equal(param(u, 'X-Amz-Signature'), GOLDEN_GET_SIG);
  });
});

test('known answer: PUT signature (ContentLength 1234) under a pinned Date', async () => {
  await withFixedDate(async () => {
    const u = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234);
    assert.equal(param(u, 'X-Amz-Signature'), GOLDEN_PUT_SIG);
  });
});

test('presignPut: signed content-length equals the argument (golden for 1234, other lengths differ from it)', async () => {
  await withFixedDate(async () => {
    for (const n of [1233, 1235, 1234 * 2]) {
      const u = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', n);
      assert.notEqual(param(u, 'X-Amz-Signature'), GOLDEN_PUT_SIG, `length ${n} must not sign like 1234`);
    }
    const u = await mintPut('jobs/abc/input.mp3', 'audio/mpeg', 1234);
    assert.equal(param(u, 'X-Amz-Signature'), GOLDEN_PUT_SIG);
  });
});

// ---------- 4. play.chords ----------

test('playChordsR2Key and PLAY_CHORDS_SIGNED_URL_TTL_SEC are exact', async () => {
  const { mod } = await getR2();
  assert.equal(mod.playChordsR2Key('11111111-2222-4333-8444-555555555555'), 'jobs/11111111-2222-4333-8444-555555555555/play.chords.json');
  assert.equal(mod.playChordsR2Key('x'), 'jobs/x/play.chords.json');
  assert.equal(mod.PLAY_CHORDS_SIGNED_URL_TTL_SEC, 300);
});

test('mintPlayChordsSignedUrl: default 300, explicit honoured, bucket host + key in path', async () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const u = await mintChords(id);
  assert.equal(param(u, 'X-Amz-Expires'), '300');
  assert.equal(param(await mintChords(id, 42), 'X-Amz-Expires'), '42');
  const p = parse(u);
  assert.equal(p.hostname, `${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(p.pathname, `/jobs/${id}/play.chords.json`);
  assert.equal(p.searchParams.has('response-content-disposition'), false);
});

// ---------- 5. MINIO_ENDPOINT ----------

test('MINIO_ENDPOINT set: MinIO host, path-style (bucket in path, not host)', async () => {
  const { mod } = await loadR2({ MINIO_ENDPOINT: 'http://minio.local:9000' });
  const get = parse(await withBucket(() => mod.mintSignedUrl('jobs/abc/x.wav', 'x.wav')));
  assert.equal(get.protocol, 'http:');
  assert.equal(get.host, 'minio.local:9000');
  assert.equal(get.pathname, `/${BUCKET}/jobs/abc/x.wav`);
  const put = parse(await withBucket(() => mod.presignPut('jobs/abc/in.mp3', 'audio/mpeg', 5)));
  assert.equal(put.host, 'minio.local:9000');
  assert.equal(put.pathname, `/${BUCKET}/jobs/abc/in.mp3`);
  const ch = parse(await withBucket(() => mod.mintPlayChordsSignedUrl('j1')));
  assert.equal(ch.host, 'minio.local:9000');
  assert.equal(ch.pathname, `/${BUCKET}/jobs/j1/play.chords.json`);
});

test('MINIO_ENDPOINT unset: R2 account host, not path-style', async () => {
  const { mod } = await loadR2();
  const u = parse(await withBucket(() => mod.mintSignedUrl('jobs/abc/x.wav')));
  assert.equal(u.host, `${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.ok(!u.pathname.startsWith(`/${BUCKET}/`));
});

// Latent bug, see #751: `MINIO_ENDPOINT ?? <r2 host>` treats '' as set, so URLs go to the AWS
// default host. Desired behaviour is asserted and SKIPPED (not pinned as correct); un-skip when fixed.
test('MINIO_ENDPOINT empty string falls back to the R2 account host', { skip: 'latent bug #751' }, async () => {
  const { mod } = await loadR2({ MINIO_ENDPOINT: '' });
  const u = parse(await withBucket(() => mod.mintSignedUrl('jobs/abc/x.wav')));
  assert.equal(u.host, `${BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com`);
});

test('credential scope: auto region, s3 service, access key id from env', async () => {
  const cred = param(await mintGet('k'), 'X-Amz-Credential');
  const [akid, , region, service, term] = cred.split('/');
  assert.equal(akid, 'AKIATESTTESTTESTTEST');
  assert.equal(region, 'auto');
  assert.equal(service, 's3');
  assert.equal(term, 'aws4_request');
});

test('bucket comes from R2_BUCKET_NAME at call time', async () => {
  const { mod } = await getR2();
  const saved = process.env.R2_BUCKET_NAME;
  process.env.R2_BUCKET_NAME = 'other-bucket';
  try {
    assert.equal(parse(await mod.mintSignedUrl('k')).hostname, `other-bucket.${ACCOUNT}.r2.cloudflarestorage.com`);
  } finally {
    if (saved === undefined) delete process.env.R2_BUCKET_NAME; else process.env.R2_BUCKET_NAME = saved;
  }
});

test('env is restored after loading (no leak into neighbouring tests)', async () => {
  const before = process.env.MINIO_ENDPOINT;
  await loadR2({ MINIO_ENDPOINT: 'http://leak.test:1' });
  assert.equal(process.env.MINIO_ENDPOINT, before);
});
