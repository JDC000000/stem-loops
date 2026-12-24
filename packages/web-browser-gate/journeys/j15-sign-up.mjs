// J15: a new person makes an account and gets back into it, through the real forms.
//
//   Create account (bot check, "Check your email") -> the email link opened in ANOTHER browser (a
//   phone's mail app) -> "Confirm and sign in" -> signed in there -> sign out -> a wrong password is
//   refused -> the right one signs in -> forgotten password: the email link, a new password, the old
//   one stops working -> delete the account -> its password no longer signs in.
import { Journey, LOCALHOST_BASE, newContext, sql } from './lib.mjs';
import { installBotCheck, passBotCheck } from './bot-check.mjs';
import { isSignedInAs, lastMail, newEmail, openEmailOptions, submitSignIn, submitSignUp } from './account-forms.mjs';

export const id = 'j15-sign-up';
const NEW_PASSWORD = 'journey-Second-7390';

export default async function run() {
  const j = new Journey(id, 'Sign up, confirm by email, sign in by password, reset it, delete the account');
  j.session = 'made through the sign-up and sign-in forms (fake GoTrue, stand-in bot check)';
  const email = newEmail('j15');
  const first = await newContext({ baseURL: LOCALHOST_BASE });
  const second = await newContext({ iphone: true, baseURL: LOCALHOST_BASE });
  for (const { ctx } of [first, second]) await installBotCheck(ctx);
  const page = await first.ctx.newPage();
  const phone = await second.ctx.newPage();
  const signedInAs = (p) => isSignedInAs(p, email);
  const refusal = async (p) => (await p.locator('#login-email [role="alert"]').first().innerText({ timeout: 15_000 }).catch(() => '')).trim();
  try {
    await page.goto('/signup');
    const submit = page.getByRole('button', { name: 'Create account', exact: true });
    await submit.waitFor({ timeout: 15_000 });
    j.check('Create account waits for the bot check', await submit.isDisabled());
    const said = await submitSignUp(page, email);
    await j.shot(page, 'signed-up');
    j.check('after Create account the page says to check the email', said.includes('Check your email to confirm your account.'), said);
    const bare = await page.evaluate(async (e) => (await fetch('/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: e, password: 'journey-Pass-4821', hcaptcha_token: 'not-a-human-answer' }) })).status, newEmail('j15-bot'));
    j.check('the server refuses a sign-up with a wrong bot check answer', bare >= 400 && bare < 500, bare);

    await submitSignIn(page, email);
    j.check('before the email is confirmed the password does not sign in', (await refusal(page)) !== '' && !(await signedInAs(page)));

    const mail = await lastMail(email, 'signup');
    j.check('a confirmation email was sent', !!mail);
    await phone.goto(mail.link);
    await j.shot(phone, 'confirm-page');
    j.check('opening the link does not sign in by itself', (await second.ctx.cookies()).every((c) => !c.name.includes('auth-token') || c.name.includes('verifier')));
    await phone.getByRole('button', { name: 'Confirm and sign in' }).click();
    await phone.waitForURL((u) => !/^\/(auth|api)\//.test(u.pathname), { timeout: 20_000 });
    j.check('the link works in another browser: signed in there', await signedInAs(phone), phone.url());
    await j.shot(phone, 'account-on-the-phone');
    j.check('the new account is on the Free plan', /Plan\s+Free/.test((await phone.locator('main').innerText()).replace(/\s+/g, ' ')));

    await phone.goto(mail.link);
    await phone.getByRole('button', { name: 'Confirm and sign in' }).click();
    const spent = await phone.waitForURL(/\/login\?error=auth_signup_link_failed/, { timeout: 20_000 }).then(() => true, () => false);
    j.check('the same link a second time says it did not work', spent, phone.url());

    await submitSignIn(page, email, 'not-the-Password-1');
    const wrong = await refusal(page);
    j.check('a wrong password is refused with a message', wrong !== '' && /\/login/.test(page.url()), wrong);
    await j.shot(page, 'wrong-password');
    await submitSignIn(page, email);
    const inNow = await page.waitForURL(/\/account$/, { timeout: 20_000 }).then(() => true, () => false);
    j.check('the right password signs in and goes where the person was going', inNow && (await signedInAs(page)), page.url());

    // Forgotten password: asked for and finished in the same browser.
    await first.ctx.clearCookies();
    await page.goto('/login?mode=signin');
    await openEmailOptions(page);
    await page.getByRole('button', { name: 'Forgot password?' }).click();
    await page.getByLabel('Email', { exact: true }).fill(email);
    await passBotCheck(page);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    const reset = await lastMail(email, 'recovery');
    j.check('a reset email was sent', !!reset);
    await page.goto(reset.link);
    await page.waitForURL(/\/account\/reset-password/, { timeout: 20_000 });
    for (const f of await page.locator('input[type="password"]').all()) await f.fill(NEW_PASSWORD);
    await j.shot(page, 'reset-password');
    await page.locator('main form button[type="submit"]').click();
    await page.waitForFunction(() => !document.querySelector('main form') || !location.pathname.includes('reset-password'), null, { timeout: 20_000 }).catch(() => {});
    await j.shot(page, 'reset-done');
    await first.ctx.clearCookies();
    await submitSignIn(page, email);
    j.check('the old password no longer signs in', (await refusal(page)) !== '' && !(await signedInAs(page)));
    await submitSignIn(page, email, NEW_PASSWORD);
    await page.waitForURL(/\/account$/, { timeout: 20_000 }).catch(() => {});
    j.check('the new password signs in', await signedInAs(page), page.url());

    // Delete, then try to come back.
    await page.getByRole('link', { name: 'Delete account' }).click();
    await page.waitForURL(/\/account\/delete/);
    await page.locator('input[type="email"]').fill(email);
    await page.getByRole('button', { name: /Permanently delete/ }).click();
    const gone = await page.waitForURL(/flash=account_deleted/, { timeout: 30_000 }).then(() => true, () => false);
    j.check('the account is deleted from the page', gone, page.url());
    j.check('and marked deleted in the database', sql(`SELECT count(*) FROM public.users u JOIN auth.users a USING (id) WHERE a.email='${email}' AND u.deleted_at IS NULL`) === '0');
    await submitSignIn(page, email, NEW_PASSWORD);
    j.check('its password no longer signs in', (await refusal(page)) !== '' && !(await signedInAs(page)));
    await j.shot(page, 'deleted-sign-in');
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort');
    await j.shot(phone, 'abort-phone');
  } finally {
    await first.ctx.close();
    await second.ctx.close();
  }
  return j.result({ console: [...first.log.console, ...second.log.console], http: [...first.log.http, ...second.log.http] });
}
