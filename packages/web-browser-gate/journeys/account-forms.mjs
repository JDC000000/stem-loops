// Signing up and in as a person does: the form, the bot check and the email link.
import { mailTo, sleep } from './lib.mjs';
import { passBotCheck } from './bot-check.mjs';

export const PASSWORD = 'journey-Pass-4821';
export const newEmail = (tag) => `journey-${tag}-${Date.now().toString(36)}@example.test`;

/** The newest email of one kind to an address, or null after ten seconds without one. */
export async function lastMail(email, kind, after = 0) {
  for (let i = 0; i < 40; i += 1) {
    const mails = (await mailTo(email)).filter((m) => m.kind === kind);
    if (mails.length > after) return mails.at(-1);
    await sleep(250);
  }
  return null;
}

/** Fill in and send the Create account form on the page that shows it. Returns what the page then says. */
export async function submitSignUp(page, email, password = PASSWORD) {
  await page.getByRole('heading', { name: 'Create account' }).waitFor({ timeout: 15_000 });
  // The widget is drawn by the running page: what is typed before that can be lost when the page starts.
  await page.locator('[data-bot-check]').first().waitFor({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await passBotCheck(page, { required: true });
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const said = page.locator('[data-testid="signup-sent"] h1, [data-testid="signup-sent"] [role="status"], #login-email [role="status"], #login-email [role="alert"]').filter({ hasNotText: 'bot check above' });
  await said.first().waitFor({ timeout: 15_000 }).catch(() => {});
  return (await said.allInnerTexts()).join(' ');
}

/** Open "Use email instead". Pressed again if the first press came before the page was running. */
export async function openEmailOptions(page) {
  const toggle = page.locator('[data-testid="login-email-toggle"]');
  await toggle.waitFor({ timeout: 15_000 });
  for (let i = 0; i < 20 && (await toggle.getAttribute('aria-expanded')) !== 'true'; i += 1) {
    await toggle.click();
    await sleep(250);
  }
}

/** Sign in with a password on /login. The caller checks where the page went. */
export async function submitSignIn(page, email, password = PASSWORD) {
  await page.goto('/login?return_to=/account');
  await openEmailOptions(page);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await passBotCheck(page);
  await page.locator('#login-email form button[type="submit"]').click();
}

/** The sign-up email: its link opened, the button pressed. */
export async function confirmSignUp(page, email) {
  const mail = await lastMail(email, 'signup');
  if (!mail) return false;
  await page.goto(mail.link);
  await page.getByRole('button', { name: 'Confirm and sign in' }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/auth/') && !u.pathname.startsWith('/api/'), { timeout: 20_000 });
  return true;
}

/** Does /account open, signed in as this address? (Right after a sign-in the page may still be moving.) */
export async function isSignedInAs(page, email) {
  for (let i = 0; ; i += 1) {
    try {
      await page.goto('/account');
      return !/\/login/.test(page.url()) && (await page.locator('main').innerText()).includes(email);
    } catch (e) {
      if (i >= 3) throw e;
      await sleep(500);
    }
  }
}
