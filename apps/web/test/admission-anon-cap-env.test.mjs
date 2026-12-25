// The signed-out compute-cost gate (ANON_JOB_MAX_IN_FLIGHT, ANON_JOB_DAILY_CAP,
// ANON_UPLOAD_DAILY_CAP) must never fail OPEN on a bad env value.
//
// Why: these three env vars cap what an anonymous visitor can make us spend on separation.
// A typo that parsed to NaN (every `>= NaN` is false: no cap) or 0 (refuse everyone) would
// silently open or close the door. positiveIntEnv() (private in admission.ts) accepts only
// plain positive safe integers and otherwise falls back to the default, warning once per
// variable name per process. This pins the defaults, the valid overrides, every bad-value
// fallback, and the warn-once-per-name behaviour.
//
// Instrument: the REAL admission.ts and error-copy.ts via ts.transpileModule + data URLs; only
// the database module is stubbed, and nothing here touches it (the stub throws if queried).
// The env readers are pure, so no SQL is exercised; checkAnonUploadDailyRate is not covered.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = (p) => join(WEB, 'src', p);
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
// admission.ts reports the spend thresholds; not this file's subject.
const SENTRY_URL = dataUrl('export const captureException = () => {}; export const captureMessage = () => {};');
const read = (p) => toJs(readFileSync(SRC(p), 'utf8'));

const dbStub = dataUrl(`
  export const db = { query: async () => { throw new Error('fake db: must not be queried'); } };
`);
const ERRCOPY = dataUrl(read('lib/error-copy.ts'));
const ADMISSION = dataUrl(
  read('lib/admission.ts')
    .replace(/from ['"]@sentry\/nextjs['"]/g, `from '${SENTRY_URL}'`)
    .replace(/from ['"]@\/lib\/db['"]/g, `from '${dbStub}'`)
    .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${ERRCOPY}'`),
);
// A fresh module instance per test, so the module-level warned set starts clean.
let fresh = 0;
const freshAdmission = () => import(ADMISSION + '#fresh' + ++fresh);

const KNOBS = [
  { name: 'ANON_JOB_MAX_IN_FLIGHT', fn: 'anonJobMaxInFlight', def: 2, konst: 'DEFAULT_ANON_JOB_MAX_IN_FLIGHT' },
  { name: 'ANON_JOB_DAILY_CAP', fn: 'anonJobDailyCap', def: 10, konst: 'DEFAULT_ANON_JOB_DAILY_CAP' },
  { name: 'ANON_UPLOAD_DAILY_CAP', fn: 'anonUploadDailyCap', def: 20, konst: 'DEFAULT_ANON_UPLOAD_DAILY_CAP' },
];

let savedEnv;
let origWarn;
let warns;
beforeEach(() => {
  savedEnv = {};
  for (const k of KNOBS) {
    savedEnv[k.name] = process.env[k.name];
    delete process.env[k.name];
  }
  origWarn = console.warn;
  warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
});
afterEach(() => {
  console.warn = origWarn;
  for (const k of KNOBS) {
    if (savedEnv[k.name] === undefined) delete process.env[k.name];
    else process.env[k.name] = savedEnv[k.name];
  }
});

test('constants: anon defaults, global default and Retry-After are pinned', async () => {
  const mod = await freshAdmission();
  assert.equal(mod.DEFAULT_ANON_JOB_MAX_IN_FLIGHT, 2);
  assert.equal(mod.DEFAULT_ANON_JOB_DAILY_CAP, 10);
  assert.equal(mod.DEFAULT_ANON_UPLOAD_DAILY_CAP, 20);
  assert.equal(mod.DEFAULT_MAX_IN_FLIGHT, 20);
  assert.equal(mod.AT_CAPACITY_RETRY_AFTER_S, 120);
});

test('unset env: each knob returns its default, silently', async () => {
  const mod = await freshAdmission();
  assert.equal(mod.anonJobMaxInFlight(), 2);
  assert.equal(mod.anonJobDailyCap(), 10);
  assert.equal(mod.anonUploadDailyCap(), 20);
  assert.deepEqual(warns, []);
});

test('valid overrides are honoured per knob, with all three set at once to distinct values', async () => {
  const mod = await freshAdmission();
  process.env.ANON_JOB_MAX_IN_FLIGHT = '3';
  process.env.ANON_JOB_DAILY_CAP = '7';
  process.env.ANON_UPLOAD_DAILY_CAP = '9';
  assert.equal(mod.anonJobMaxInFlight(), 3);
  assert.equal(mod.anonJobDailyCap(), 7);
  assert.equal(mod.anonUploadDailyCap(), 9);
  // And each alone leaves the other two on their defaults (no cross-wired variable names).
  for (const k of KNOBS) {
    for (const o of KNOBS) delete process.env[o.name];
    process.env[k.name] = '41';
    for (const o of KNOBS) assert.equal(mod[o.fn](), o === k ? 41 : o.def, `${k.name} set, reading ${o.fn}`);
  }
  assert.deepEqual(warns, []);
});

test('boundaries: 1 and Number.MAX_SAFE_INTEGER are valid', async () => {
  const mod = await freshAdmission();
  for (const k of KNOBS) {
    process.env[k.name] = '1';
    assert.equal(mod[k.fn](), 1, `${k.name}=1`);
    process.env[k.name] = String(Number.MAX_SAFE_INTEGER);
    assert.equal(mod[k.fn](), Number.MAX_SAFE_INTEGER, `${k.name}=MAX_SAFE_INTEGER`);
  }
  assert.deepEqual(warns, []);
});

test('surrounding whitespace is trimmed: " 5 " -> 5', async () => {
  const mod = await freshAdmission();
  for (const k of KNOBS) {
    for (const padded of [' 5 ', '\t5\n', '5 ', ' 5']) {
      process.env[k.name] = padded;
      assert.equal(mod[k.fn](), 5, `${k.name}=${JSON.stringify(padded)}`);
    }
  }
  assert.deepEqual(warns, []);
});

test('blank values ("", "   ") are the silent default, not a typo', async () => {
  const mod = await freshAdmission();
  for (const k of KNOBS) {
    for (const blank of ['', '   ']) {
      process.env[k.name] = blank;
      assert.equal(mod[k.fn](), k.def, `${k.name}=${JSON.stringify(blank)}`);
    }
  }
  assert.deepEqual(warns, []);
});

const BAD = [
  '0', '-3', '2.5', 'ten', '$10', '1e3', '0x10', '+4', '12abc', '00', '-0', 'NaN', 'Infinity', '1_000',
  '4 5',
  '5.0', '3.', '.5', '5,0', // decimal-looking: integral-valued, so isSafeInteger alone would accept them
  String(Number.MAX_SAFE_INTEGER + 1), // 9007199254740992
  '99999999999999999999',
];
// "00" passes the digits-only regex but Number("00") is 0, so it must still fall back (n > 0).

test('bad values fall back to the default for every knob, never NaN or 0', async () => {
  const mod = await freshAdmission();
  for (const k of KNOBS) {
    for (const bad of BAD) {
      process.env[k.name] = bad;
      const v = mod[k.fn]();
      assert.equal(v, k.def, `${k.name}=${JSON.stringify(bad)} must fall back to ${k.def}`);
    }
  }
});

test('every bad value warns (fresh instance per value) and names the variable', async () => {
  for (const k of KNOBS) {
    for (const bad of BAD) {
      const mod = await freshAdmission();
      warns.length = 0;
      process.env[k.name] = bad;
      assert.equal(mod[k.fn](), k.def, `${k.name}=${JSON.stringify(bad)}`);
      assert.equal(warns.length, 1, `${k.name}=${JSON.stringify(bad)} must warn`);
      assert.ok(warns[0].includes(k.name), warns[0]);
    }
  }
});

test('a bad value warns once per variable NAME; text names the variable and the fallback', async () => {
  const mod = await freshAdmission();
  const [a, b, c] = KNOBS;

  process.env[a.name] = 'ten';
  assert.equal(mod[a.fn](), a.def);
  assert.equal(warns.length, 1, 'first bad read of A warns');
  assert.ok(warns[0].includes(a.name), `warn mentions ${a.name}: ${warns[0]}`);
  assert.ok(warns[0].includes('"ten"'), 'warn shows the offending value');
  assert.match(warns[0], new RegExp(`using ${a.def}\\.`), 'warn states the fallback');

  process.env[a.name] = '$10'; // second bad read, same name, different bad value
  assert.equal(mod[a.fn](), a.def);
  assert.equal(mod[a.fn](), a.def);
  assert.equal(warns.length, 1, 'same name: no new warn');

  process.env[b.name] = '0'; // different name: its own first warn
  assert.equal(mod[b.fn](), b.def);
  assert.equal(warns.length, 2);
  assert.ok(warns[1].includes(b.name) && !warns[1].includes(a.name), warns[1]);
  assert.match(warns[1], new RegExp(`using ${b.def}\\.`));
  assert.equal(mod[b.fn](), b.def);
  assert.equal(warns.length, 2, 'B does not warn twice');

  process.env[c.name] = '-3';
  assert.equal(mod[c.fn](), c.def);
  assert.equal(warns.length, 3);
  assert.ok(warns[2].includes(c.name));
  assert.match(warns[2], new RegExp(`using ${c.def}\\.`));
  assert.equal(mod[a.fn](), a.def);
  assert.equal(warns.length, 3, 'A, B, C each warned exactly once');
});

test('warned state is per module instance and a valid value never warns, even after a bad one', async () => {
  const mod = await freshAdmission();
  const k = KNOBS[0];
  process.env[k.name] = 'ten';
  mod[k.fn]();
  assert.equal(warns.length, 1);
  process.env[k.name] = '6';
  assert.equal(mod[k.fn](), 6);
  assert.equal(warns.length, 1, 'valid read after bad: no warn');
  const mod2 = await freshAdmission();
  process.env[k.name] = 'ten';
  mod2[k.fn]();
  assert.equal(warns.length, 2, 'fresh instance has a clean warned set');
});
