// /account/reset-password — which form renders (issue #722).
//
//   signed out                              → "email me a reset link" form, no note
//   signed in, recovery-link session        → "Set new password" form
//   signed in, latest sign-in <= 15 min old → "Set new password" form
//   signed in, stale / missing / garbled amr / claims not verifiable
//                                           → the email form + a one-line reason
//
// Renders the REAL page (transpiled) with the REAL gate and password-change
// helper; only the Supabase boundary and the two form components are stubbed
// (marker elements), so presence in the markup proves which form was mounted.
// The clock is node's mock timers: no sleeps, no wall-clock bounds.

import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'reset-password-page-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};

const supa = put(
  'supabase.mjs',
  `export async function getUser() { return globalThis.__page.user; }
   export async function getVerifiedAuthClaims() { return globalThis.__page.claims; }`,
);
const gate = put('gate.mjs', toJs(read('src/lib/auth/password-change-gate.ts')));
const change = put(
  'change.mjs',
  toJs(read('src/lib/auth/password-change.ts'))
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supa}'`)
    .replace(/from ['"]@\/lib\/auth\/password-change-gate['"]/g, `from '${gate}'`),
);
const setForm = put(
  'SetForm.mjs',
  `import { createElement } from 'react';
   export default function F() { return createElement('form', { 'data-form': 'set-new-password' }); }`,
);
const reqForm = put(
  'ReqForm.mjs',
  `import { createElement } from 'react';
   export default function F({ botCheck }) { return createElement('form', { 'data-form': 'email-reset-link', 'data-bot-check': String(botCheck) }); }`,
);
const captcha = put('captcha.mjs', toJs(read('src/lib/auth/captcha.ts')));
const page = put(
  'page.mjs',
  toJs(read('src/app/account/reset-password/page.tsx'))
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supa}'`)
    .replace(/from ['"]@\/lib\/auth\/password-change-gate['"]/g, `from '${gate}'`)
    .replace(/from ['"]@\/lib\/auth\/password-change['"]/g, `from '${change}'`)
    .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${captcha}'`)
    .replace(/from ['"]@\/components\/ResetPasswordSetForm['"]/g, `from '${setForm}'`)
    .replace(/from ['"]@\/components\/ResetPasswordRequestForm['"]/g, `from '${reqForm}'`),
);
const gateMod = await import(pathToFileURL(join(dir, gate)).href);
const Page = (await import(pathToFileURL(join(dir, page)).href)).default;

const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const NOW_S = NOW_MS / 1000;
after(() => mock.timers.reset());
const ago = (method, s) => ({ amr: [{ method, timestamp: NOW_S - s }] });

async function render({ user, claims }, { realClock = false } = {}) {
  globalThis.__page = { user, claims };
  mock.timers.reset();
  if (!realClock) mock.timers.enable({ apis: ['Date'], now: NOW_MS });
  const html = renderToStaticMarkup(await Page());
  mock.timers.reset();
  return html;
}
const ME = { user_id: 'u1', email: 'alice@example.com' };
const SET = 'data-form="set-new-password"';
const EMAIL = 'data-form="email-reset-link"';
const NOTE = 'data-testid="reset-needs-email"';

test('page: signed out → email form, no note, claims not needed', async () => {
  const html = await render({ user: null, claims: null });
  assert.ok(html.includes(EMAIL));
  assert.ok(!html.includes(SET));
  assert.ok(!html.includes(NOTE));
});

test('page: the email form shows the bot check only when AUTH_CAPTCHA_MODE is supabase', async () => {
  assert.ok((await render({ user: null, claims: null })).includes('data-bot-check="false"'));
  process.env.AUTH_CAPTCHA_MODE = 'supabase';
  try {
    assert.ok((await render({ user: null, claims: null })).includes('data-bot-check="true"'));
  } finally {
    delete process.env.AUTH_CAPTCHA_MODE;
  }
});

test('page: recovery-link session (old) → set-new-password form', async () => {
  const html = await render({ user: ME, claims: ago('recovery', 4 * 24 * 3600) });
  assert.ok(html.includes(SET));
  assert.ok(!html.includes(EMAIL));
  assert.ok(!html.includes(NOTE));
});

test('page: fresh sign-in 5 min ago → set-new-password form', async () => {
  const html = await render({ user: ME, claims: ago('password', 300) });
  assert.ok(html.includes(SET));
  assert.ok(!html.includes(EMAIL));
});

test('page: boundary — 15:00 old shows the set form, 15:01 shows the email form', async () => {
  assert.ok((await render({ user: ME, claims: ago('password', 900) })).includes(SET));
  const html = await render({ user: ME, claims: ago('password', 901) });
  assert.ok(html.includes(EMAIL));
  assert.ok(!html.includes(SET));
});

test('page: stale sign-in 2 h → email form + the one-line reason (exact copy)', async () => {
  const html = await render({ user: ME, claims: ago('password', 2 * 3600) });
  assert.ok(html.includes(EMAIL));
  assert.ok(!html.includes(SET));
  assert.ok(html.includes(NOTE));
  assert.ok(html.includes(gateMod.RECENT_SIGN_IN_PAGE_NOTE));
  assert.equal(
    gateMod.RECENT_SIGN_IN_PAGE_NOTE,
    'You signed in a while ago. For your security, we email a reset link before a password can be changed.',
  );
});

test('page: signed in, amr missing / garbled / claims unverifiable → email form + reason, never the set form', async () => {
  for (const claims of [null, {}, { amr: [] }, { amr: 'recovery' }, { amr: [{ method: 'password' }] }, { amr: [{ method: 'password', timestamp: 'x' }] }]) {
    const html = await render({ user: ME, claims });
    assert.ok(!html.includes(SET), JSON.stringify(claims));
    assert.ok(html.includes(EMAIL), JSON.stringify(claims));
    assert.ok(html.includes(NOTE), JSON.stringify(claims));
  }
});

test('page: production clock default — nothing injected', async () => {
  const nowS = Math.floor(Date.now() / 1000);
  const fresh = await render({ user: ME, claims: { amr: [{ method: 'password', timestamp: nowS - 300 }] } }, { realClock: true });
  assert.ok(fresh.includes(SET));
  const stale = await render({ user: ME, claims: { amr: [{ method: 'password', timestamp: nowS - 7200 }] } }, { realClock: true });
  assert.ok(stale.includes(EMAIL) && !stale.includes(SET));
});

test('page: signed out never shows the set form, even when verifiable fresh or recovery claims exist', async () => {
  for (const claims of [ago('password', 60), ago('recovery', 4 * 24 * 3600)]) {
    const html = await render({ user: null, claims });
    assert.ok(html.includes(EMAIL));
    assert.ok(!html.includes(SET));
    assert.ok(!html.includes(NOTE));
  }
});
