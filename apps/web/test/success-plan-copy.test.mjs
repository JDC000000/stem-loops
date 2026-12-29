// JON 30B-AUDIT (Dec 24): the page after buying Pro said "New balance: 0 credits" to a new
// subscriber. Checkout adds &credits=20|60|180 to /success ONLY for a credit pack, so no valid
// credits param means a plan purchase: plain "your plan is active" copy and NO balance line.
// Renders the REAL app/success/page.tsx; only the session (getUser) and the balance fetch are stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'success-page-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

writeFileSync(join(dir, 'auth.mjs'), 'export const getUser = async () => globalThis.__success.user;');
writeFileSync(join(dir, 'fetch.mjs'),
  'export const serverGet = async (p) => { globalThis.__success.calls.push(p); return globalThis.__success.balance; };');
const src = ts.transpileModule(readFileSync(join(WEB, 'src/app/success/page.tsx'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText
  .replace(/from ['"]@\/lib\/auth\/supabase['"]/, "from './auth.mjs'")
  .replace(/from ['"]@\/lib\/billing\/server-fetch['"]/, "from './fetch.mjs'");
writeFileSync(join(dir, 'page.mjs'), src);
const { default: SuccessPage } = await import(pathToFileURL(join(dir, 'page.mjs')).href);

const USER = { id: 'u1', email: 'a@example.com' };
async function render(searchParams, { user = USER, balance = { ok: true, data: { credits_remaining: 0 } } } = {}) {
  globalThis.__success = { user, balance, calls: [] };
  const html = renderToStaticMarkup(await SuccessPage({ searchParams: Promise.resolve(searchParams) }));
  return { html, calls: globalThis.__success.calls };
}

test('a plan purchase (no credits param) says the plan is active and shows NO credit balance', async () => {
  for (const sp of [{ session_id: 'cs_test_1' }, { session_id: 'cs_test_1', credits: '999' }, { session_id: 'cs_test_1', credits: '' }]) {
    const { html, calls } = await render(sp);
    assert.match(html, /Thank you/);
    assert.match(html, /Your plan is active once the payment is confirmed\. It can take a minute\./);
    assert.doesNotMatch(html, /New balance/, `no "New balance: 0 credits" for ${JSON.stringify(sp)}`);
    assert.doesNotMatch(html, /credits/i, 'no credits wording at all on a plan purchase');
    assert.doesNotMatch(html, /balance/i, 'no balance wording on a plan purchase');
    assert.match(html, /<a href="\/account"[^>]*>Go to your account<\/a>/);
    assert.deepEqual(calls, [], 'the credit balance is not read for a plan purchase');
  }
});

test('a plan purchase does not name a plan the page cannot know', async () => {
  const { html } = await render({ session_id: 'cs_test_1' });
  assert.doesNotMatch(html, /\b(Pro|Studio)\b/);
});

test('a credit pack (20/60/180) keeps the credits copy and the balance line', async () => {
  for (const n of ['20', '60', '180']) {
    const { html, calls } = await render({ session_id: 'cs_test_1', credits: n }, { balance: { ok: true, data: { credits_remaining: 42 } } });
    assert.match(html, new RegExp(`Your ${n} credits appear on your account once the payment is confirmed\\.`));
    assert.match(html, /New balance: <strong>42<\/strong> credits/);
    assert.doesNotMatch(html, /Your plan is active/);
    assert.deepEqual(calls, ['/api/billing/credits/balance']);
  }
  const { html } = await render({ credits: '60' }, { balance: { ok: false } });
  assert.match(html, /Your balance may take a moment to update\. Check your account shortly\./);
  assert.doesNotMatch(html, /New balance/);
});

test('signed out: unchanged sign-in prompt, no balance read', async () => {
  const { html, calls } = await render({ session_id: 'cs_test_1' }, { user: null });
  assert.match(html, /Sign in to see your purchase\./);
  assert.deepEqual(calls, []);
  const pack = await render({ session_id: 'cs_test_1', credits: '60' }, { user: null });
  assert.match(pack.html, /Sign in to see your purchase\./);
  assert.doesNotMatch(pack.html, /New balance|credits/i);
  assert.deepEqual(pack.calls, [], 'signed out with a pack param: still no balance read');
});

test('QA F9: signed out, "Sign in" is the same full-size button as "Go to your account", to the same place as before', async () => {
  const out = (await render({ session_id: 'cs_test_1' }, { user: null })).html;
  const inn = (await render({ session_id: 'cs_test_1' })).html;
  const signIn = out.match(/<a href="([^"]*)" style="([^"]*)">Sign in<\/a>/);
  const account = inn.match(/<a href="\/account" style="([^"]*)">Go to your account<\/a>/);
  assert.ok(signIn, `no Sign in link: ${out}`);
  assert.ok(account, `no account button: ${inn}`);
  assert.equal(signIn[1], '/login?return_to=/account', 'the return address changed');
  assert.equal(signIn[2], account[1], 'Sign in does not look like the page\'s main button');
  // Pinned whole, so a change to the shared style (back to a text link, lime text on the fill)
  // is seen here too.
  assert.equal(signIn[2], 'display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border-radius:8px;background:var(--btn-primary-bg, var(--accent));color:var(--btn-primary-text, #000);text-decoration:none;font-weight:600');
});
