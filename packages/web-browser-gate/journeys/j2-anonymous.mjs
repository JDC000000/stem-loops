// J2 — the anonymous upload path, and what the UI shows when the user needs to sign in.
// Policy decided (Jon, 2026-12-07): uploads (#836) and song links (#841 round 2) require
// sign-in. A signed-out file is refused on the landing with the sign-in prompt and no jobs row;
// a signed-out direct POST /api/jobs for a link is 401 AUTH_REQUIRED (403 when links are off)
// and writes no row either.
import { Journey, newContext, sql, uploadViaLanding } from './lib.mjs';

export const id = 'j2-anonymous';
export default async function run() {
  const j = new Journey(id, 'Anonymous upload path and the sign-in wall');
  const { ctx, log } = await newContext();
  const page = await ctx.newPage();
  try {
    await page.goto('/');
    const landing = await j.text(page, 'landing');
    j.step('landing (signed out) mentions sign-in near the tool', /sign in|log in|account/i.test(landing) ? 'info' : 'info', (landing.match(/.{0,60}(sign in|log in|create an account).{0,60}/i) ?? ['(no sign-in copy)'])[0]);
    await j.shot(page, 'landing-signed-out');

    const before = Number(sql(`SELECT count(*) FROM jobs WHERE user_id IS NULL`));
    await uploadViaLanding(page, j, undefined, { expectJobPage: false });
    // Either the landing refuses (an error under the CTA), or it navigates to /jobs/<id> → /login.
    const outcome = await Promise.race([
      page.waitForURL(/\/login\?/, { timeout: 60_000 }).then(() => 'login'),
      page.locator('#job-msg.is-failed').waitFor({ timeout: 60_000 }).then(() => 'refused'),
    ]).catch(() => 'timeout');
    await j.shot(page, `after-submit-${outcome}`);
    const after = Number(sql(`SELECT count(*) FROM jobs WHERE user_id IS NULL`));
    const jobRow = sql(`SELECT id||' '||status FROM jobs WHERE user_id IS NULL ORDER BY created_at DESC LIMIT 1`);
    const msg = await page.locator('#job-msg').innerText().catch(() => '');
    j.check('signed out: the landing refuses the file with the create-account prompt', outcome === 'refused' && /Create a free account to upload a file\./.test(msg) && /Already have an account\? Sign in/.test(msg), `${outcome}: ${msg}`);
    j.check('signed out: no jobs row was created', after === before, `anonymous jobs ${before} -> ${after}; latest: ${jobRow}`);
    j.check('the prompt links to account creation and back to the form', (await page.locator('#upload-sign-up').getAttribute('href').catch(() => null)) === '/login?mode=signup&return_to=%2F%23tool');
    j.check('the prompt links to sign-in and back to the form', (await page.locator('#upload-sign-in').getAttribute('href').catch(() => null)) === '/login?return_to=%2F%23tool');
    j.check('the refusal is styled as a failure (#job-msg.is-failed)', (await page.locator('#job-msg.is-failed').count()) === 1);

    // #841 round 2: a signed-out direct API call for a LINK job writes nothing either.
    const linkBefore = Number(sql(`SELECT count(*) FROM jobs WHERE user_id IS NULL`));
    const api = await page.evaluate(async () => {
      const r = await fetch('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    });
    const linkAfter = Number(sql(`SELECT count(*) FROM jobs WHERE user_id IS NULL`));
    const refused = (api.status === 401 && api.body.error_code === 'AUTH_REQUIRED') || (api.status === 403 && api.body.error_code === 'DOWNLOAD_INVALID_URL');
    j.check('signed out: a direct link POST is refused (401 AUTH_REQUIRED; 403 if links are off)', refused, JSON.stringify(api));
    j.check('signed out: the link POST created no jobs row', linkAfter === linkBefore, `anonymous jobs ${linkBefore} -> ${linkAfter}`);
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort');
  } finally {
    await ctx.close();
  }
  return j.result(log);
}
