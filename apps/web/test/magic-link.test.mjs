// Magic link must not create accounts (bug 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendMagicLink, MAGIC_LINK_SENT } from '../src/lib/auth/magic-link.ts';

const client = (result) => {
  const calls = [];
  return { calls, auth: { signInWithOtp: async (a) => { calls.push(a); return result; } } };
};

test('passes shouldCreateUser:false so the OTP path cannot bypass signup captcha', async () => {
  const c = client({ error: null });
  const msg = await sendMagicLink(c, 'a@b.co', 'https://x/login');
  assert.equal(msg, MAGIC_LINK_SENT);
  assert.equal(c.calls[0].options.shouldCreateUser, false);
  assert.equal(c.calls[0].options.emailRedirectTo, 'https://x/login');
});

test('known and unknown addresses are indistinguishable to the caller (no enumeration)', async () => {
  const known = await sendMagicLink(client({ error: null }), 'known@b.co', 'u');
  const unknownByCode = await sendMagicLink(
    client({ error: { code: 'otp_disabled', message: 'Signups not allowed for otp' } }), 'new@b.co', 'u');
  const unknownByMessage = await sendMagicLink(
    client({ error: { message: 'Signups not allowed for otp' } }), 'new@b.co', 'u');
  assert.equal(unknownByCode, known);
  assert.equal(unknownByMessage, known);
  assert.match(known, /^If an account exists/);
  assert.doesNotMatch(known, /no account|not found|create/i);
});

test('a rate-limited REGISTERED address gets exactly the success and unknown-address line', async () => {
  const limited = await sendMagicLink(
    client({ error: { code: 'over_email_send_rate_limit', status: 429, message: 'email rate limit exceeded' } }), 'known@b.co', 'u');
  const ok = await sendMagicLink(client({ error: null }), 'known@b.co', 'u');
  const unknown = await sendMagicLink(client({ error: { code: 'otp_disabled' } }), 'new@b.co', 'u');
  assert.equal(limited, ok);
  assert.equal(limited, unknown);
  assert.equal(limited, MAGIC_LINK_SENT);
  assert.match(limited, /wait a minute before asking again\.$/);
  assert.doesNotMatch(limited, /\u2014/);
});

test('over_request_rate_limit (per IP, not per address) still propagates, same object', async () => {
  const err = { code: 'over_request_rate_limit', status: 429, message: 'rate limited' };
  await assert.rejects(sendMagicLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('a 429 with a different code still propagates', async () => {
  const err = { code: 'something_else', status: 429, message: 'nope' };
  await assert.rejects(sendMagicLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('a 429 with no code still propagates', async () => {
  const err = { status: 429, message: 'Too many requests' };
  await assert.rejects(sendMagicLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

test('an error with only a message still propagates', async () => {
  const err = { message: 'boom' };
  await assert.rejects(sendMagicLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err);
});

// The fold is keyed on the error CODE. The auth server words this error in more than one way
// ("email rate limit exceeded", "For security purposes, you can only request this after N
// seconds."), so a fold keyed on the text would let the #773 difference back in unseen.
test('the per-address limit is recognised by its code, whatever the message says', async () => {
  const ok = await sendMagicLink(client({ error: null }), 'a@b.co', 'u');
  for (const message of ['For security purposes, you can only request this after 42 seconds.', 'anything else', '', undefined]) {
    const err = { code: 'over_email_send_rate_limit', status: 429, message };
    assert.equal(await sendMagicLink(client({ error: err }), 'a@b.co', 'u'), ok, String(message));
  }
});

test('the rate-limit wording under another code, or under no code, still propagates', async () => {
  for (const code of ['over_request_rate_limit', 'unexpected_failure', undefined]) {
    const err = { code, status: 429, message: 'email rate limit exceeded' };
    await assert.rejects(sendMagicLink(client({ error: err }), 'a@b.co', 'u'), (e) => e === err, String(code));
  }
});
