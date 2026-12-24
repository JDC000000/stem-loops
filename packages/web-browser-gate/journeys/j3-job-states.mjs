// J3 — job states as the UI shows them, each driven for real on the local stack:
//   queued (worker stopped) · unreachable (poll answers 5xx, then network failure) and self-heal ·
//   stalled panel (queued >90 min and active >11 min, reached by back-dating jobs.updated_at —
//   the panel keys off updated_at vs the server Date header, so no 90-minute wait) ·
//   spend brake engaged (job stays queued; what does the user see) then released ·
//   failed (Replicate mock answers `failed`) · degraded player (a done job, one stem fails to
//   load in the browser) · partial stem set (#490: 5 of 6 stems ends FAILED UPLOAD_FAILED and
//   the monthly song, or with the month used up the credit, comes back once) · Klangio at-cap tombstone (KLANGIO_MONTHLY_CAP=1).
// Needs JOURNEY_STACK_CMD (worker / stopworker / ctl) and JOURNEY_DB_URL.
import { Journey, mintUser, newContext, sleep, sql, stack, uploadViaLanding } from './lib.mjs';

export const id = 'j3-job-states';

async function panelText(page) {
  return (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
}

export default async function run() {
  const j = new Journey(id, 'Job states shown in the UI');
  const user = mintUser('j3');
  const { ctx, log } = await newContext({ user });
  const page = await ctx.newPage();
  try {
    // ── queued, worker stopped ───────────────────────────────────────────────
    stack('stopworker');
    const jid = await uploadViaLanding(page, j);
    await page.locator('[role="progressbar"]').waitFor({ timeout: 20_000 });
    await sleep(5000);
    const q = await panelText(page);
    j.check('queued: page shows the one status line "Getting your song ready · 0%" with the progress bar', /Getting your song ready · \d+%/.test(q) && !/Processing…/.test(q) && sql(`SELECT status FROM jobs WHERE id='${jid}'`) === 'queued', q.slice(0, 200));
    j.step('queued: copy shown to the user', 'info', q.slice(0, 200));
    await j.shot(page, 'queued-worker-stopped');

    // ── unreachable: poll answers 500 ───────────────────────────────────────
    await page.route(`**/api/jobs/${jid}`, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error_code":"INTERNAL_ERROR"}' }));
    const u500 = await page.locator('[data-testid="job-unreachable"]').waitFor({ timeout: 40_000 }).then(() => true, () => false);
    const t500 = await panelText(page);
    j.check('unreachable (5xx): panel shown, names the status and says it is our fault', u500 && /\(500\)/.test(t500) && /our fault/.test(t500), t500.slice(0, 300));
    await j.shot(page, 'unreachable-500');
    await page.unroute(`**/api/jobs/${jid}`);
    await page.route(`**/api/jobs/${jid}`, (r) => r.abort('internetdisconnected'));
    await page.getByRole('button', { name: 'Try again' }).click();
    const tNet = await page.waitForFunction(() => /connection/.test(document.querySelector('[data-testid="job-unreachable"]')?.textContent ?? ''), null, { timeout: 40_000 }).then(() => true, () => false);
    j.check('unreachable (network): panel says check your connection', tNet, (await panelText(page)).slice(0, 300));
    await j.shot(page, 'unreachable-network');
    await page.unroute(`**/api/jobs/${jid}`);
    const healed = await page.locator('[role="progressbar"]').waitFor({ timeout: 45_000 }).then(() => true, () => false);
    j.check('unreachable: page self-heals to the job when the server answers again (no click)', healed, (await panelText(page)).slice(0, 120));

    // ── stalled: queued for > 90 min ────────────────────────────────────────
    sql(`UPDATE jobs SET updated_at = now() - interval '95 minutes' WHERE id='${jid}'`);
    await page.reload();
    const sq = await page.locator('[data-testid="job-stalled"]').waitFor({ timeout: 20_000 }).then(() => true, () => false);
    const tsq = await panelText(page);
    j.check('stalled (queued > 90 min): "This is taking too long" panel with Check again', sq && /waiting in line for more than 90 minutes/.test(tsq), tsq.slice(0, 300));
    await j.shot(page, 'stalled-queued');
    // ── stalled: active stage quiet for > 11 min ────────────────────────────
    sql(`UPDATE jobs SET status='separating', updated_at = now() - interval '15 minutes' WHERE id='${jid}'`);
    await page.getByRole('button', { name: 'Check again' }).click();
    const sa = await page.waitForFunction(() => /stopped making progress/.test(document.querySelector('[data-testid="job-stalled"]')?.textContent ?? ''), null, { timeout: 20_000 }).then(() => true, () => false);
    j.check('stalled (active > 11 min): "stopped making progress" panel', sa, (await panelText(page)).slice(0, 300));
    await j.shot(page, 'stalled-active');
    sql(`UPDATE jobs SET status='queued', updated_at = now() WHERE id='${jid}'`);

    // ── spend brake engaged: worker running, job stays queued ───────────────
    sql(`UPDATE kill_switches SET enabled = true WHERE scope='spend_global'`);
    stack('worker');
    await page.reload();
    await sleep(15_000);
    const braked = sql(`SELECT status FROM jobs WHERE id='${jid}'`);
    const tb = await panelText(page);
    j.check('spend brake engaged: job stays queued while the worker runs', braked === 'queued', `db status=${braked}`);
    j.step('spend brake engaged: what the user sees (no reason given; stall panel only after 90 min)', 'info', tb.slice(0, 200));
    await j.shot(page, 'spend-brake-engaged');
    sql(`UPDATE kill_switches SET enabled = false WHERE scope='spend_global'`);
    const resumed = await page.locator('[data-testid="player"]').waitFor({ timeout: 180_000 }).then(() => true, () => false);
    j.check('spend brake released: the queued job resumes and reaches the player', resumed, sql(`SELECT status FROM jobs WHERE id='${jid}'`));

    // ── failed: Replicate answers `failed` ──────────────────────────────────
    stack('ctl', JSON.stringify({ status: 'failed' }));
    const fid = await uploadViaLanding(page, j);
    const failed = await page.locator('.jp-failed').waitFor({ timeout: 120_000 }).then(() => true, () => false);
    const tf = await panelText(page);
    const code = sql(`SELECT coalesce(error_code,'') FROM jobs WHERE id='${fid}'`);
    j.check('failed: failed panel shown with a way out', failed && /Something went wrong/.test(tf) && /Start a new song/.test(tf), `${code}: ${tf.slice(0, 250)}`);
    j.check('failed (provider outage, SEPARATION_FAILED): copy does not tell the user to change songs', !/different song|another file/i.test(tf.replace(/Start a new song( →)?/g, '')), tf.slice(0, 250));
    await j.shot(page, 'failed-separation');
    stack('ctl', JSON.stringify({ status: 'succeeded' }));

    // ── degraded: a done job whose `other` stem fails to load in the browser ──
    // #490 (Jon E2 = a): a 5-of-6 provider output no longer ends `done` (next step), so the
    // player's "a stem is missing" notice is reached the way it still happens: all six Opus
    // stems exist, one fails to load (lib/play/load-stems.ts: a 404 is `missing`, never thrown).
    // `other` is the stem the mock's `five` output drops. Uses the brake job (done, 6 stems).
    // A route also disables Chromium's HTTP cache, so the reload really re-fetches.
    // Q2: the brake job reached the player above, so the on-device stem cache (lib/play/
    // stem-cache.ts) holds all six of its stems and would correctly serve `other` without a GET.
    // This step is about a stem that fails to LOAD, so it starts from an empty stem cache.
    const otherOpus = (u) => u.pathname.endsWith(`/${jid}/_stems/play/other.opus`);
    await page.evaluate(() => globalThis.caches?.delete('sl-stems-v1'));
    await page.route(otherOpus, (r) => r.fulfill({ status: 404, contentType: 'text/plain', body: '' }));
    await page.goto(`/jobs/${jid}`);
    const dReady = await page.locator('[data-testid="player"][data-phase="ready"]').waitFor({ timeout: 60_000 }).then(() => true, () => false);
    const degraded = await page.locator('[data-testid="player-degraded"]').innerText().catch(() => '');
    const chans = await page.locator('section[aria-label="Mixer"] input[type="range"]:not([disabled])').count();
    j.check('degraded (one stem fails to load): player loads, says a stem is missing, 5 faders live', dReady && /not available for this song/.test(degraded) && chans === 5, `ready=${dReady} live faders=${chans} notice="${degraded}"`);
    await j.shot(page, 'degraded-stem-load-404');
    await page.unroute(otherOpus);

    // ── Q2 stem cache: a repeat open downloads only the stem that is not cached ──
    // The degraded load above stored the five stems it got (never the 404). Opening the song
    // again still fetches the manifest, reads those five from the device, and GETs only `other`.
    const stemGets = [];
    const onStemGet = (req) => {
      const m = /\/_stems\/play\/([a-z]+)\.opus$/.exec(new URL(req.url()).pathname);
      if (m) stemGets.push(m[1]);
    };
    page.on('request', onStemGet);
    await page.goto(`/jobs/${jid}`);
    const rReady = await page.locator('[data-testid="player"][data-phase="ready"]').waitFor({ timeout: 60_000 }).then(() => true, () => false);
    page.off('request', onStemGet);
    j.check('repeat open (Q2 stem cache): only the stem missing from the device is downloaded', rReady && stemGets.join(',') === 'other', `ready=${rReady} stem GETs=${stemGets.join(',') || 'none'}`);

    // ── #partial-load: a cached stem that fails to decode heals itself ──
    // Jon 2026-12-13 (iPhone): re-opens played drums only. Overwrite the cached `bass` with
    // same-size bytes that are not Ogg (the size header still matches, so the cache serves
    // them), re-open: the decode fails, the entry is purged, `bass` is downloaded ONCE, it
    // decodes, and all six faders are live with no "not available" notice.
    const corrupted = await page.evaluate(async (job) => {
      const c = await caches.open('sl-stems-v1');
      const key = (await c.keys()).find((k) => new URL(k.url).pathname.endsWith(`/${job}/bass`));
      if (!key) return 'no cached bass';
      const res = await c.match(key);
      const n = (await res.arrayBuffer()).byteLength;
      await c.put(key, new Response(new Uint8Array(n).fill(0x5a), { headers: { 'content-type': 'audio/ogg', 'x-sl-size': String(n) } }));
      return `ok ${n}`;
    }, jid);
    const healGets = [];
    const onHealGet = (req) => {
      const m = /\/_stems\/play\/([a-z]+)\.opus$/.exec(new URL(req.url()).pathname);
      if (m) healGets.push(m[1]);
    };
    page.on('request', onHealGet);
    await page.goto(`/jobs/${jid}`);
    const hReady = await page.locator('[data-testid="player"][data-phase="ready"]').waitFor({ timeout: 60_000 }).then(() => true, () => false);
    // the decode, purge and one re-download finish before `ready`; the store follows the decode
    await page.waitForTimeout(500);
    page.off('request', onHealGet);
    const hChans = await page.locator('section[aria-label="Mixer"] input[type="range"]:not([disabled])').count();
    const hNotice = await page.locator('[data-testid="player-degraded"]').count();
    const healedHead = await page.evaluate(async (job) => {
      const c = await caches.open('sl-stems-v1');
      const key = (await c.keys()).find((k) => new URL(k.url).pathname.endsWith(`/${job}/bass`));
      if (!key) return 'none';
      return new TextDecoder().decode((await (await c.match(key)).arrayBuffer()).slice(0, 4));
    }, jid);
    j.check(
      'heal (#partial-load): a cached stem that fails to decode is purged, downloaded once, and all 6 faders are live',
      corrupted.startsWith('ok') && hReady && hChans === 6 && hNotice === 0 && healGets.join(',') === 'bass' && healedHead === 'OggS',
      `corrupt=${corrupted} ready=${hReady} live faders=${hChans} degraded notice=${hNotice} stem GETs=${healGets.join(',') || 'none'} cached bass head=${healedHead}`,
    );

    // ── partial: provider returns 5 of 6 stems → FAILED, what it spent comes back once ───
    // #490: fewer than six playable stems fails the job UPLOAD_FAILED (failure_reason
    // partial_stem_set, a Sentry tag only) and gives back what the upload spent. A Free upload
    // spends a monthly song first and a held credit only once the month is used up (JON
    // 30B-UPLOADS), so both are driven, by one user who holds one credit throughout. The web
    // reads credits through a 30 s entitlement cache (lib/billing/entitlements.ts CACHE_TTL_MS);
    // wait it out, so the server knows of the credit while the first upload must not touch it.
    const entitlement = (col) => sql(`SELECT ${col} FROM entitlements WHERE user_id='${user.user_id}'`);
    sql(`INSERT INTO credit_adjustments (user_id, credits_delta, reason, provider, provider_event_id) VALUES ('${user.user_id}', 1, 'manual_grant', 'beta', 'w4-j3-partial-${user.user_id}')`);
    await sleep(31_000);
    stack('ctl', JSON.stringify({ output: 'five' }));
    // The job page shows the worker's stored sentence for UPLOAD_FAILED (lib/error-copy.ts
    // failedJobMessage: only SEPARATION_FAILED is overridden by ERROR_COPY). Worker copy:
    // apps/worker/src/worker/errors.py UploadFailedError.user_message, plus job_failure.py
    // ALLOWANCE_RETURNED_SENTENCE only when a monthly song came back.
    const PARTIAL_COPY = "We separated your stems but couldn't save them. Add the song again to retry.";
    const SONG_BACK = "This didn't count toward your monthly songs.";
    // The app takes 3 uploads per account per minute (lib/billing/rate-limit.ts). These steps are
    // quicker than that on a fast runner, so wait for room instead of running into the refusal.
    const burstRoom = async () => {
      const recent = () => Number(sql(`SELECT count(*) FROM usage_events WHERE user_id='${user.user_id}' AND kind='job_start_attempt' AND created_at >= now() - interval '61 seconds'`));
      for (let i = 0; i < 65 && recent() >= 3; i += 1) await sleep(1_000);
    };
    const partial = async (paidBy, copy) => {
      await burstRoom();
      const pid = await uploadViaLanding(page, j);
      const pFailed = await page.locator('.jp-failed').waitFor({ timeout: 180_000 }).then(() => true, () => false);
      const pRow = sql(`SELECT status || '|' || coalesce(error_code,'') FROM jobs WHERE id='${pid}'`);
      const pMsg = (await page.locator('.jp-failed p').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const tp = await panelText(page);
      const uploadAgain = await page.locator('[data-testid="job-upload-again"]').count();
      const pPlayer = await page.locator('[data-testid="player"]').count();
      j.check(`partial (5 stems), ${paidBy}: job ends failed UPLOAD_FAILED, not done`, pRow === 'failed|UPLOAD_FAILED', `db=${pRow}`);
      j.check(`partial (5 stems), ${paidBy}: failed panel with the "couldn't save them" copy and Upload again, no player`, pFailed && /Something went wrong/.test(tp) && pMsg === copy && uploadAgain === 1 && pPlayer === 0, `msg="${pMsg}" uploadAgain=${uploadAgain} player=${pPlayer}`);
      await j.shot(page, `partial-five-stems-failed-${paidBy.replace(/ /g, '-')}`);
      return {
        used: entitlement('jobs_used'),
        spent: sql(`SELECT count(*) FROM credit_consumption WHERE job_id='${pid}'`),
        refunds: sql(`SELECT count(*) FROM credit_adjustments WHERE provider='worker_job_failed' AND provider_event_id='${pid}'`),
        // "songs spent|songs given back" for this job
        songs: sql(`SELECT count(allowance_period_start) || '|' || count(*) FILTER (WHERE allowance_restored) FROM job_allowance_debits WHERE job_id='${pid}'`),
        credits: sql(`SELECT credits_remaining FROM v_credit_balance WHERE user_id='${user.user_id}'`),
      };
    };
    const usedBefore = entitlement('jobs_used');
    const bySong = await partial('paid by a monthly song', `${PARTIAL_COPY} ${SONG_BACK}`);
    j.check('partial (5 stems), songs left: it spent a monthly song, not the held credit, and the song comes back exactly once', bySong.songs === '1|1' && bySong.used === usedBefore && bySong.spent === '0' && bySong.refunds === '0' && bySong.credits === '1', `before=${usedBefore} ${JSON.stringify(bySong)}`);

    // the month used up: the same upload now spends the credit
    const quota = sql(`SELECT p.monthly_job_quota FROM plans p JOIN entitlements e ON e.plan_code = p.code WHERE e.user_id='${user.user_id}'`);
    sql(`UPDATE entitlements SET jobs_used = ${quota} WHERE user_id='${user.user_id}'`);
    const byCredit = await partial('paid by a credit', PARTIAL_COPY);
    j.check('partial (5 stems), month used up: the credit it spent comes back exactly once, and no song is counted', byCredit.spent === '1' && byCredit.refunds === '1' && byCredit.credits === '1' && byCredit.songs === '0|0' && byCredit.used === quota, `quota=${quota} ${JSON.stringify(byCredit)}`);
    sql(`UPDATE entitlements SET jobs_used = ${usedBefore} WHERE user_id='${user.user_id}'`);
    stack('ctl', JSON.stringify({ output: 'fixed' }));

    // ── Klangio at cap: tombstone copy ──────────────────────────────────────
    stack('worker', 'KLANGIO_MONTHLY_CAP=1');
    await burstRoom();
    const cid = await uploadViaLanding(page, j);
    const done = await page.locator('[data-testid="player"]').waitFor({ timeout: 180_000 }).then(() => true, () => false);
    // the message starts as "Loading chords…"; wait for the settled state
    await page.waitForFunction(() => {
      const t = document.querySelector('[data-testid="completed-job-message"]')?.textContent ?? '';
      return t && !/Loading chords/.test(t);
    }, null, { timeout: 30_000 }).catch(() => {});
    const msg = await page.locator('[data-testid="completed-job-message"]').innerText().catch(() => '');
    // First open, "What do you play?" still up: a person can read the reason now, not only after closing it.
    const inSight = await page.evaluate(() => {
      const e = document.querySelector('[data-testid="completed-job-message"]');
      if (!e) return false;
      const r = e.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + 5, r.top + r.height / 2);
      return !!at && e.contains(at) && r.top >= 0 && r.bottom <= innerHeight;
    });
    j.check('at cap: the reason is on the screen at first open, nothing over it', inSight, `card up=${await page.locator('[data-testid="start-card"]').count()}`);
    j.check('at cap: job still finishes with a player', done, cid);
    j.step('at cap: chord-area copy', 'info', msg);
    j.check('at cap: chord copy does not blame the track ("failed for this track")', msg.length > 0 && !/Loading chords/.test(msg) && !/failed for this track/i.test(msg), msg || '(no message)');
    j.check('at cap: the copy is the one for "not run", so the cap is what stopped it', /wasn\u2019t run for this song/.test(msg), msg || '(no message)');
    await j.shot(page, 'klangio-at-cap');
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
    await j.shot(page, 'abort');
  } finally {
    // restore: brake released, mocks default, worker default
    try {
      sql(`UPDATE kill_switches SET enabled = false WHERE scope='spend_global'`);
      stack('ctl', JSON.stringify({ status: 'succeeded' }));
      stack('worker');
    } catch (e) {
      j.note(`restore failed: ${e}`);
    }
    await ctx.close();
  }
  return j.result(log);
}
