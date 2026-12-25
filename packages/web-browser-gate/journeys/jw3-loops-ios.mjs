// JW3: loops on the iPhone 15 profile (#811): make a song's loops, hear three of them, and get
// the ZIP. Meant for WebKit (JOURNEY_BROWSER=webkit); on Chromium (JOURNEY_SUITE=ios) it proves
// the journey's own logic only, like jw1.
//
// "Hear" is read from the page's audio, not from the button: a voice was started, its
// AudioContext runs and its clock moves (jw1's AUDIO_PROBE). The ZIP is opened and its WAVs are
// counted.
//
// SETUP: the journey's own user uploads a song, processed by the stack's worker.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { engineCheck } from './player-trace.mjs';
import { AUDIO_PROBE } from './jw1-player-ios.mjs';
import { ENGINE, getBrowser, Journey, mintUser, newContext, sleep, sql, uploadViaLanding } from './lib.mjs';

export const id = 'jw3-loops-ios';

const audio = (page) => page.evaluate(() => {
  const st = window.__jw;
  const c = st.ctxs[st.ctxs.length - 1];
  return { started: st.started, sounding: st.active, state: c?.state ?? null, time: c?.currentTime ?? 0, contexts: st.ctxs.length };
});

export default async function run() {
  const j = new Journey(id, `iPhone 15 profile (${ENGINE}): make loops, hear them, get the ZIP (#811)`);
  const { ctx, log } = await newContext({ user: mintUser('jw3'), iphone: true });
  await ctx.addInitScript(AUDIO_PROBE);
  const page = await ctx.newPage();
  try {
    const browser = await getBrowser();
    const ec = engineCheck(ENGINE, { name: browser.browserType().name(), version: browser.version() });
    j.check(ec.name, ec.ok, ec.detail);
    const jobId = await uploadViaLanding(page, j);
    let status = '';
    for (let i = 0; i < 90 && !['done', 'failed'].includes(status); i += 1) {
      await sleep(2000);
      status = sql(`SELECT status FROM jobs WHERE id='${jobId}'`);
    }
    j.check('setup: the song is processed by the worker', status === 'done', status);

    await page.goto(`/loops?job=${jobId}`);
    const make = page.locator('[data-testid="cut-loops"]');
    await make.waitFor({ timeout: 60_000 });
    await make.tap();
    // A phone may ignore a download that no tap started, so the page holds the ZIP and asks for one
    // more tap (zipLoops.ts, needsTap).
    const save = page.locator('[data-testid="zip-loops"]', { hasText: 'Save ZIP' });
    const held = await save.waitFor({ timeout: 240_000 }).then(() => true, () => false);
    j.check('one tap makes the loops and the ZIP is ready to save', held);
    const zip = held ? await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), save.tap()]).then(([d]) => d, () => null) : null;
    j.check('a tap on Save ZIP downloads it', !!zip && /\.zip$/.test(zip.suggestedFilename()), zip ? zip.suggestedFilename() : 'no download');
    if (zip) {
      const file = join(j.dir, 'loops.zip');
      await zip.saveAs(file);
      const names = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).trim().split('\n');
      const wavs = names.filter((n) => /\.wav$/i.test(n)).length;
      const made = Number(sql(`SELECT count(*) FROM loops WHERE job_id='${jobId}' AND cut_at IS NOT NULL`));
      j.check('the ZIP opens and holds every loop that was made', wavs > 0 && wavs === made, `${wavs} WAVs, ${made} loops made`);
    }
    const cards = page.locator('[data-testid="loop-card"]');
    await cards.first().waitFor({ timeout: 60_000 });
    await j.shot(page, 'loops');
    const total = Math.min(3, await cards.count());
    j.check('there are three loops to hear', total === 3, total);
    for (let i = 0; i < total; i += 1) {
      const b = cards.nth(i).locator('.play-btn');
      const before = await audio(page);
      await b.tap();
      const playing = await page.waitForFunction((el) => el.getAttribute('data-playing') === 'true', await b.elementHandle(), { timeout: 15_000 }).then(() => true, () => false);
      const a = await audio(page);
      await sleep(400);
      const z = await audio(page);
      j.check(`loop ${i + 1} of ${total} sounds after one tap`, playing && z.started > before.started && z.sounding > 0 && z.state === 'running' && z.time > a.time, { playing, ...z });
      if (playing) await b.tap();
      await page.waitForFunction((el) => el.getAttribute('data-playing') === 'false', await b.elementHandle(), { timeout: 5_000 }).catch(() => {});
      await page.waitForFunction(() => window.__jw.active === 0, null, { timeout: 5_000 }).catch(() => {});
      j.check(`loop ${i + 1} stops on a second tap`, (await b.getAttribute('data-playing')) === 'false' && (await audio(page)).sounding === 0);
    }
    j.check('no loop reports a loading fault', (await page.locator('.loop-card p[role="status"]').count()) === 0);
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort');
  } finally {
    await ctx.close();
  }
  return j.result(log);
}
