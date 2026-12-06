// "Forgot password" on /login must answer the same for a registered address that is
// rate-limited as for success and for an unknown address (issue #773).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendResetLink, RESET_LINK_SENT } from '../src/lib/auth/reset-link.ts';
import { MAGIC_LINK_SENT } from '../src/lib/auth/magic-link.ts';

const client = (result) => {
  const calls = [];
  return { calls, auth: { resetPasswordForEmail: async (email, opts) => { calls.push({ email, opts }); return result; } } };
};

test('passes the email and redirectTo through unchanged', async () => {
  const c = client({ error: null });
  await sendResetLink(c, 'Mixed.Case@b.co', 'https://x/auth/callback?next=/y');
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].email, 'Mixed.Case@b.co');
  assert.deepEqual(c.calls[0].opts, { redirectTo: 'https://x/auth/callback?next=/y' });
});

test('passes the email through untouched, surrounding spaces included (no trim)', async () => {
  const c = client({ error: null });
  await sendResetLink(c, ' a@b.co\u00a0', 'u');
  assert.equal(c.calls[0].email, ' a@b.co\u00a0');
});

test('success, a rate-limited registered address and an unknown address read the same', async () => {
  const ok = await sendResetLink(client({ error: null }), 'a@b.co', 'u');
  const limited = await sendResetLink(
    client({ error: { code: 'over_email_send_rate_limit', status: 429, message: 'email rate limit exceeded' } }), 'a@b.co', 'u');
  assert.equal(limited, ok);
  assert.equal(ok, RESET_LINK_SENT);
  assert.match(ok, /^If that email has an account, a reset link is on its way\./);
  assert.match(ok, /wait a minute before asking again\.$/);
  assert.doesNotMatch(ok, /—/);
});

test('over_request_rate_limit (per IP) still propagates, same object', async () => {
  const err = { code: 'over_request_rate_limit', status: 429, message: 'rate limited' };
  await assert.rejects(sendResetLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('a 429 with a different code still propagates', async () => {
  const err = { code: 'something_else', status: 429, message: 'nope' };
  await assert.rejects(sendResetLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('a 429 with no code still propagates', async () => {
  const err = { status: 429, message: 'Too many requests' };
  await assert.rejects(sendResetLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('an error with only a message still propagates', async () => {
  const err = { message: 'boom' };
  await assert.rejects(sendResetLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('exact copy, and both neutral lines end with the same wait sentence', () => {
  const wait = 'If you asked a moment ago, wait a minute before asking again.';
  assert.equal(RESET_LINK_SENT, `If that email has an account, a reset link is on its way. ${wait}`);
  assert.equal(MAGIC_LINK_SENT, `If an account exists for that address, a sign-in link is on its way. ${wait}`);
});

// The fold is keyed on the error CODE. The auth server words this error in more than one way
// ("email rate limit exceeded", "For security purposes, you can only request this after N
// seconds."), so a fold keyed on the text would let the #773 difference back in unseen.
test('the per-address limit is recognised by its code, whatever the message says', async () => {
  const ok = await sendResetLink(client({ error: null }), 'a@b.co', 'u');
  for (const message of ['For security purposes, you can only request this after 42 seconds.', 'anything else', '', undefined]) {
    const err = { code: 'over_email_send_rate_limit', status: 429, message };
    assert.equal(await sendResetLink(client({ error: err }), 'a@b.co', 'u'), ok, String(message));
  }
});

test('the rate-limit wording under another code, or under no code, still propagates', async () => {
  for (const code of ['over_request_rate_limit', 'unexpected_failure', undefined]) {
    const err = { code, status: 429, message: 'email rate limit exceeded' };
    await assert.rejects(sendResetLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err, String(code));
  }
});
