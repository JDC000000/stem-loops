// J17: one person shares a set, a friend without an account joins it.
//
//   owner: a set with one song -> Share -> Create link -> the link in the box
//   friend, signed out, on a phone: opens the link -> sees the set and its song, and the song's
//   chords -> "Get this set, free" -> Create account -> the email link in the same browser -> the set
//   is in the new account without another tap -> "What do you play?" -> their own copy, song and all
//   owner: turns the link off -> it opens nothing for the next person; the friend keeps the copy.
//
// SETUP: the owner's song is uploaded through the landing and processed by the stack's worker.
import { Journey, LOCALHOST_BASE, mintUser, newContext, sleep, sql, uploadViaLanding } from './lib.mjs';
import { installBotCheck } from './bot-check.mjs';
import { confirmSignUp, newEmail, submitSignUp } from './account-forms.mjs';

export const id = 'j17-share-set';
const SET = 'Friday band';

export default async function run() {
  const j = new Journey(id, 'Share a set by link; a new person joins it');
  j.session = 'owner by cookie (fake GoTrue); friend through the sign-up form';
  const owner = await newContext({ user: mintUser('j17-owner', LOCALHOST_BASE), baseURL: LOCALHOST_BASE });
  const friend = await newContext({ iphone: true, baseURL: LOCALHOST_BASE });
  await installBotCheck(friend.ctx);
  const page = await owner.ctx.newPage();
  const phone = await friend.ctx.newPage();
  const email = newEmail('j17');
  try {
    const jobId = await uploadViaLanding(page, j);
    let status = '';
    for (let i = 0; i < 90 && !['done', 'failed'].includes(status); i += 1) {
      await sleep(2000);
      status = sql(`SELECT status FROM jobs WHERE id='${jobId}'`);
    }
    j.check('setup: the song is processed by the worker', status === 'done', status);
    await page.goto('/sets');
    await page.locator('[data-testid="sets-new"]').click();
    await page.locator('[data-testid="sets-new-name"]').fill(SET);
    await page.locator('[data-testid="sets-create"]').click();
    await page.waitForURL(/\/sets\/[0-9a-f-]{36}$/, { timeout: 15_000 });
    const setUrl = page.url();
    await page.goto(`/jobs/${jobId}`);
    await page.locator('[data-testid="player-more"]').click();
    await page.locator('#player-menu [data-testid="player-add-to-set"]').click();
    await page.locator('[data-testid="player-add-last"]').click();
    await page.locator('[data-testid="set-toast"]').waitFor({ timeout: 10_000 });

    await page.goto(setUrl);
    await page.locator('[data-testid="set-item"]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-testid="set-share-top"]').click();
    const create = page.locator('[data-share="share"]');
    await create.waitFor({ timeout: 10_000 });
    j.check('a set has no link until its owner makes one', (await page.locator('#set-share-link').count()) === 0);
    await sleep(800); // the sheet ignores a tap that lands as it opens (SHARE_REPEAT_GUARD_MS)
    await create.click();
    const link = await page.locator('#set-share-link').inputValue({ timeout: 15_000 });
    await j.shot(page, 'owner-link');
    j.check('Create link gives a link to the set', link.startsWith(`${LOCALHOST_BASE}/s/`), link.replace(/\/s\/.*/, '/s/…'));

    await phone.goto(link);
    await phone.locator('[data-testid="shared-set"]').waitFor({ timeout: 20_000 });
    const seen = (await phone.locator('[data-testid="shared-set"]').innerText()).replace(/\s+/g, ' ');
    await j.shot(phone, 'friend-signed-out');
    j.check('signed out, the friend sees the set and its one song', seen.includes(SET) && (await phone.locator('[data-testid="shared-song"]').count()) === 1, seen);
    await phone.locator('[data-testid="shared-song"] a').tap();
    const chart = await phone.locator('[data-testid="shared-chart"]').waitFor({ timeout: 20_000 }).then(() => true, () => false);
    j.check('and can open the song\'s chords without an account', chart, phone.url().replace(/\/s\/.*/, '/s/…'));
    await phone.goto(link);

    await phone.locator('[data-testid="join-cta"]').tap();
    const said = await submitSignUp(phone, email);
    j.check('"Get this set, free" leads to Create account', said.includes('Check your email'), said);
    j.check('the email link signs the friend in', await confirmSignUp(phone, email));
    const part = phone.locator('[data-testid="set-part"]');
    const joined = await part.waitFor({ timeout: 20_000 }).then(() => true, () => false);
    await j.shot(phone, 'friend-joined');
    j.check('the set is added without another tap, and asks what they play', joined, new URL(phone.url()).pathname.replace(/\/s\/.*/, '/s/…'));
    await phone.locator('[data-testid="set-part-bass"]').tap();
    await phone.waitForURL(/\/sets\/[0-9a-f-]{36}$/, { timeout: 20_000 });
    await phone.locator('[data-testid="bandmate-title"]').waitFor({ timeout: 15_000 });
    const copyUrl = phone.url();
    await j.shot(phone, 'friend-copy');
    j.check('the friend has their own copy with the song in it', copyUrl !== setUrl && (await phone.locator('[data-testid="bandmate-title"]').innerText()).includes(SET) && (await phone.locator('[data-testid="bandmate-song"]').count()) === 1);
    await phone.goto('/sets');
    j.check('and it is in their set lists', await phone.getByText(SET).first().waitFor({ timeout: 15_000 }).then(() => true, () => false));

    await page.locator('[data-share="off"]').click();
    await page.locator('[data-share="confirm"]').waitFor();
    await sleep(800);
    await page.locator('[data-share="confirm"]').click();
    await page.locator('[data-testid="set-share-message"]').filter({ hasText: 'Link turned off' }).waitFor({ timeout: 15_000 });
    const stranger = await newContext({ baseURL: LOCALHOST_BASE });
    const late = await stranger.ctx.newPage();
    const res = await late.goto(link);
    j.check('turned off, the link opens nothing for the next person', res.status() === 404 && (await late.locator('[data-testid="shared-not-found"]').count()) === 1 && !(await late.locator('body').innerText()).includes(SET), String(res.status()));
    await stranger.ctx.close();
    await phone.goto(copyUrl);
    j.check('the friend keeps the copy', await phone.locator('[data-testid="bandmate-song"]').first().waitFor({ timeout: 15_000 }).then(() => true, () => false));
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort-owner');
    await j.shot(phone, 'abort-friend');
  } finally {
    await owner.ctx.close();
    await friend.ctx.close();
  }
  return j.result({ console: [...owner.log.console, ...friend.log.console], http: [...owner.log.http, ...friend.log.http] });
}
