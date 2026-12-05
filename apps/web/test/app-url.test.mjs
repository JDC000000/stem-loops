// Direct tests for lib/app-url.ts appOrigin(): the origin Stripe sends payers back to.
// Route-level coverage lives in test/billing-redirect-origin.test.mjs; this file pins the
// function itself (parsing, origin normalisation, rejection list, and the two once-per-process
// warnings). Each test imports a FRESH module copy so the module-level `warned` and
// `warnedDefault` flags start false. No clock, no sleeps.
//
// APP_URL_SRC (optional, test tooling only) points the import at another copy of app-url.ts.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.APP_URL_SRC
  ? resolve(process.env.APP_URL_SRC)
  : join(HERE, '..', 'src', 'lib', 'app-url.ts');
const SOURCE_JS = ts.transpileModule(readFileSync(SRC, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;

let n = 0;
async function fresh() {
  n += 1;
  const js = SOURCE_JS + `\n// fresh copy ${n}\n`;
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

const ENV_KEYS = ['APP_URL', 'VERCEL_ENV', 'VERCEL_PROJECT_PRODUCTION_URL'];
let savedEnv;
let savedWarn;
let warns;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  savedWarn = console.warn;
  warns = [];
  console.warn = (...args) => {
    warns.push(args);
  };
});

afterEach(() => {
  console.warn = savedWarn;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const DEFAULT = 'https://stem-loops.com';
const BAD_TEXT = `[app-url] APP_URL is not a usable https URL; using ${DEFAULT}.`;
const DEFAULT_DETAIL = `APP_URL is unset on a non-production deployment; Stripe redirects go to ${DEFAULT}.`;

async function originFor(value) {
  const { appOrigin } = await fresh();
  process.env.APP_URL = value;
  return appOrigin();
}

test('DEFAULT_APP_URL is the production origin', async () => {
  const m = await fresh();
  assert.equal(m.DEFAULT_APP_URL, DEFAULT);
});

test('unset, empty and whitespace-only APP_URL give the default', async () => {
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), DEFAULT);
  process.env.APP_URL = '';
  assert.equal(appOrigin(), DEFAULT);
  process.env.APP_URL = '   \t ';
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 0);
});

test('valid APP_URL values reduce to their origin', async () => {
  const cases = [
    ['https://staging.example.com', 'https://staging.example.com'],
    ['https://staging.example.com/a/b', 'https://staging.example.com'],
    ['https://staging.example.com/a?x=1', 'https://staging.example.com'],
    ['https://staging.example.com/#frag', 'https://staging.example.com'],
    ['https://staging.example.com/p?q=1#h', 'https://staging.example.com'],
    ['  https://staging.example.com/x \n', 'https://staging.example.com'],
    // String.trim strips NBSP and BOM; the URL parser strips only U+0000-U+0020.
    ['\u00a0https://staging.example.com/x\u00a0', 'https://staging.example.com'],
    ['\ufeffhttps://staging.example.com', 'https://staging.example.com'],
    // Trailing NBSP straight after the host: new URL() throws on it, so this pins trim's END.
    ['https://staging.example.com\u00a0', 'https://staging.example.com'],
    ['https://STAGING.Example.COM', 'https://staging.example.com'],
    ['https://example.com:443', 'https://example.com'],
    ['https://example.com:8443/x', 'https://example.com:8443'],
    ['https://user:pass@example.com/x', 'https://example.com'],
    ['http://localhost', 'http://localhost'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://localhost:3000/path?x=1', 'http://localhost:3000'],
    ['http://127.0.0.1', 'http://127.0.0.1'],
    ['http://127.0.0.1:3000/x', 'http://127.0.0.1:3000'],
    ['https://localhost:3000', 'https://localhost:3000'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(await originFor(input), expected, input);
  }
});

test('credentials never appear in the returned origin', async () => {
  const out = await originFor('https://user:pass@example.com');
  assert.equal(out, 'https://example.com');
  assert.ok(!out.includes('@'));
  assert.ok(!out.includes('pass'));
});

test('unusable APP_URL values are ignored and give the default', async () => {
  const bad = [
    'http://example.com',
    'http://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'http://evil.com/localhost',
    'http://127.0.0.2',
    'ftp://example.com',
    'ftp://localhost',
    'ftp://127.0.0.1',
    'ws://localhost:3000',
    'javascript:alert(1)',
    'data:text/html,hi',
    'not a url',
    '//evil.com',
    'stem-loops.com',
  ];
  for (const input of bad) {
    assert.equal(await originFor(input), DEFAULT, input);
  }
});

test('bad APP_URL warns exactly once per module instance, with the documented text', async () => {
  const { appOrigin } = await fresh();
  process.env.APP_URL = 'not a url';
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0], [BAD_TEXT]);
  process.env.APP_URL = 'http://example.com';
  assert.equal(appOrigin(), DEFAULT);
  process.env.APP_URL = 'ftp://x.com';
  assert.equal(appOrigin(), DEFAULT);
  process.env.APP_URL = 'not a url';
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 1);
  // A fresh module instance warns again (the flag is per instance).
  const other = await fresh();
  assert.equal(other.appOrigin(), DEFAULT);
  assert.equal(warns.length, 2);
});

test('no bad-URL warning for a valid or unset APP_URL', async () => {
  const { appOrigin } = await fresh();
  process.env.APP_URL = 'https://example.com';
  appOrigin();
  process.env.APP_URL = 'http://localhost:3000';
  appOrigin();
  delete process.env.APP_URL;
  appOrigin();
  process.env.APP_URL = '';
  appOrigin();
  assert.equal(warns.length, 0);
});

function parsedDefaultWarn(i = 0) {
  assert.equal(warns[i].length, 1);
  return JSON.parse(warns[i][0]);
}

test('default-used warning payload on a preview deployment', async () => {
  process.env.VERCEL_ENV = 'preview';
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 1);
  assert.deepEqual(parsedDefaultWarn(), {
    level: 'WARN',
    event: 'app_url_default_used',
    vercel_env: 'preview',
    detail: DEFAULT_DETAIL,
  });
});

test('default-used warning also fires for blank APP_URL on preview', async () => {
  process.env.VERCEL_ENV = 'preview';
  process.env.APP_URL = '  ';
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 1);
  assert.equal(parsedDefaultWarn().event, 'app_url_default_used');
});

test('default-used warning on development env', async () => {
  process.env.VERCEL_ENV = 'development';
  const { appOrigin } = await fresh();
  appOrigin();
  assert.equal(warns.length, 1);
  assert.equal(parsedDefaultWarn().vercel_env, 'development');
});

test('no default-used warning when VERCEL_ENV is unset (vercel_env would be null)', async () => {
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 0);
});

test('no default-used warning when VERCEL_ENV is empty', async () => {
  process.env.VERCEL_ENV = '';
  const { appOrigin } = await fresh();
  appOrigin();
  assert.equal(warns.length, 0);
});

test('no default-used warning when VERCEL_ENV is unset even if a production host differs', async () => {
  process.env.VERCEL_PROJECT_PRODUCTION_URL = 'staging.example.com';
  const { appOrigin } = await fresh();
  appOrigin();
  assert.equal(warns.length, 0);
});

test('production with the matching host does not warn (case and whitespace insensitive)', async () => {
  for (const host of ['stem-loops.com', 'STEM-Loops.COM', '  stem-loops.com  ', ' Stem-Loops.Com\n']) {
    warns.length = 0;
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_PROJECT_PRODUCTION_URL = host;
    const { appOrigin } = await fresh();
    assert.equal(appOrigin(), DEFAULT, host);
    assert.equal(warns.length, 0, JSON.stringify(host));
  }
});

test('production with a different host warns with vercel_env production', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_PROJECT_PRODUCTION_URL = 'stem-loops-staging.vercel.app';
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), DEFAULT);
  assert.equal(warns.length, 1);
  assert.deepEqual(parsedDefaultWarn(), {
    level: 'WARN',
    event: 'app_url_default_used',
    vercel_env: 'production',
    detail: DEFAULT_DETAIL,
  });
});

test('production with a different host in odd case still warns', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_PROJECT_PRODUCTION_URL = '  Other.Example.COM ';
  const { appOrigin } = await fresh();
  appOrigin();
  assert.equal(warns.length, 1);
});

test('production with the host unset or blank does not warn', async () => {
  process.env.VERCEL_ENV = 'production';
  const a = await fresh();
  a.appOrigin();
  assert.equal(warns.length, 0);
  process.env.VERCEL_PROJECT_PRODUCTION_URL = '   ';
  const b = await fresh();
  b.appOrigin();
  assert.equal(warns.length, 0);
});

test('default-used warning fires only once across repeated calls', async () => {
  process.env.VERCEL_ENV = 'preview';
  const { appOrigin } = await fresh();
  appOrigin();
  appOrigin();
  process.env.APP_URL = '';
  appOrigin();
  assert.equal(warns.length, 1);
});

test('a valid APP_URL on preview emits no default-used warning', async () => {
  process.env.VERCEL_ENV = 'preview';
  process.env.APP_URL = 'https://preview.example.com';
  const { appOrigin } = await fresh();
  assert.equal(appOrigin(), 'https://preview.example.com');
  assert.equal(warns.length, 0);
});

test('a bad APP_URL on preview emits the bad-URL warning, not the default-used one', async () => {
  process.env.VERCEL_ENV = 'preview';
  process.env.APP_URL = 'nope';
  const { appOrigin } = await fresh();
  appOrigin();
  assert.deepEqual(warns, [[BAD_TEXT]]);
});

test('the two warning flags are independent', async () => {
  process.env.VERCEL_ENV = 'preview';
  // bad first, then unset: both warn
  const a = await fresh();
  process.env.APP_URL = 'nope';
  a.appOrigin();
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0], [BAD_TEXT]);
  delete process.env.APP_URL;
  a.appOrigin();
  assert.equal(warns.length, 2);
  assert.equal(parsedDefaultWarn(1).event, 'app_url_default_used');
  // each now spent
  a.appOrigin();
  process.env.APP_URL = 'nope';
  a.appOrigin();
  assert.equal(warns.length, 2);

  // unset first, then bad: both warn
  warns.length = 0;
  delete process.env.APP_URL;
  const b = await fresh();
  b.appOrigin();
  assert.equal(warns.length, 1);
  assert.equal(parsedDefaultWarn(0).event, 'app_url_default_used');
  process.env.APP_URL = 'nope';
  b.appOrigin();
  assert.equal(warns.length, 2);
  assert.deepEqual(warns[1], [BAD_TEXT]);
});

test('APP_URL is read on every call', async () => {
  const { appOrigin } = await fresh();
  process.env.APP_URL = 'https://one.example.com/x';
  assert.equal(appOrigin(), 'https://one.example.com');
  process.env.APP_URL = 'https://two.example.com:8443';
  assert.equal(appOrigin(), 'https://two.example.com:8443');
  process.env.APP_URL = 'nope';
  assert.equal(appOrigin(), DEFAULT);
  delete process.env.APP_URL;
  assert.equal(appOrigin(), DEFAULT);
  process.env.APP_URL = 'http://localhost:3000';
  assert.equal(appOrigin(), 'http://localhost:3000');
});
