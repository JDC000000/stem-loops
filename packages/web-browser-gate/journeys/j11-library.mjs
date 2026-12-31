// J11 — Phase B, B1: the song library keeps every song (migration 043), at 390×844 and 360×800
// portrait (touch).
//
//   signed in: /history lists two EXPIRED songs (a link and an upload; library_entries rows
//   written here by SQL, the shape the worker's retention sweep writes) → each row: title 16 px,
//   "BPM · key" 13 px, "Audio expired", no amber → the link offers "Make it again"
//   (>= 44 px), the upload "Upload again" → search narrows / "No songs match" → sort
//   control (Recent / A–Z) → Remove asks first and removes → Re-make is ONE tap to the
//   job page (360×800; the POST is checked and answered by the journey, as j10 does).
//   The search and the sort show from eight songs (LibraryList TOOLS_FROM_SONGS), so the user also
//   has six other expired songs; with two songs the journey checks there are no tools.
//   A song that still plays has a bin beside its link (>= 44 px): it asks first, then the song is gone
//   from the list and its page, with no "Audio expired" row left behind (JON 30B-DELETE).
//   Delete, one or several (JON 30V-DELETE), on Play along, Download loops and the library: search,
//   the bin on a song that didn't finish, "Select" with its bar staying on screen, a double tap that
//   deletes nothing, a lost connection half way, and what the database says afterwards.
//   signed out: /history says "Sign in to see your library."
//
// Writes nothing outside its own user's rows.
import { randomUUID } from 'node:crypto';
import { Journey, mintUser, newContext, sql } from './lib.mjs';

export const id = 'j11-library';

/** The confirm sheet ignores taps for 500 ms after it opens (LibraryList DELETE_REPEAT_GUARD_MS). */
const DELETE_GUARD_MS = 600;

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
];

function seedEntries(userId, tag, width) {
  const v = `j11${tag}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '').slice(0, 11).padEnd(11, 'x');
  const link = sql(
    `INSERT INTO library_entries (user_id, input_kind, youtube_url, title, video_id, bpm, musical_key)
     VALUES ('${userId}', 'youtube', 'https://www.youtube.com/watch?v=${v}', 'Lucky Ticket (live take ${width})', '${v}', 102, 'A major')
     RETURNING id`,
  );
  const upload = sql(
    `INSERT INTO library_entries (user_id, input_kind, original_filename, title)
     VALUES ('${userId}', 'upload', 'band rehearsal.wav', 'band rehearsal') RETURNING id`,
  );
  // psql -At prints the RETURNING row and then the command tag ("INSERT 0 1"): keep the id.
  const first = (out) => out.split('\n')[0].trim();
  return { link: first(link), upload: first(upload) };
}

/** A finished upload that still plays. */
function seedPlaying(userId) {
  const id = randomUUID();
  sql(
    `INSERT INTO jobs (id, input_kind, upload_r2_key, original_filename, status, client_ip_hash, client_fingerprint, user_id, loop_length_bars, title, bpm, musical_key)
     VALUES ('${id}', 'upload', '${id}/_input.mp3', 'wrong take.mp3', 'done', 'j11', '', '${userId}', 4, 'Wrong take', 96, 'E minor')`,
  );
  return id;
}

/** Six more expired songs: with the two above that makes eight, from where search and sort show. */
function seedSix(userId) {
  sql(
    `INSERT INTO library_entries (user_id, input_kind, original_filename, title)
     SELECT '${userId}', 'upload', 'practice take ' || n || '.wav', 'practice take ' || n FROM generate_series(1, 6) AS n`,
  );
}

async function walk(j, vp, user) {
  const tag = `${vp.width}x${vp.height}`;
  const ids = seedEntries(user.user_id, tag.replace('x', ''), vp.width);
  const playing = seedPlaying(user.user_id);
  const { ctx, log } = await newContext({ user, viewport: vp, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  try {
    await page.goto('/history');
    const row = page.locator(`[data-testid="library-entry"][data-entry="${ids.link}"]`);
    await row.waitFor({ timeout: 20_000 });
    const m = await row.evaluate((el) => {
      const px = (q) => parseFloat(getComputedStyle(el.querySelector(q)).fontSize);
      const b = el.querySelector('[data-testid="library-remake"]').getBoundingClientRect();
      const colors = [...el.querySelectorAll('*')].map((n) => getComputedStyle(n).color + getComputedStyle(n).backgroundColor);
      return {
        title: px('[data-testid="song-title"]'),
        meta: px('[data-testid="song-meta"]'),
        metaText: el.querySelector('[data-testid="song-meta"]').textContent,
        chip: el.querySelector('[data-testid="song-status"]').textContent,
        btn: { h: b.height, w: b.width, text: el.querySelector('[data-testid="library-remake"]').textContent },
        amber: colors.some((c) => /rgb\(2(4[5-9]|5\d), 1(5\d|6\d|7\d), (\d|1\d|2\d)\)/.test(c)),
        hscroll: document.scrollingElement.scrollWidth - innerWidth,
      };
    });
    j.check(`${tag}: expired title is 16 px`, m.title === 16, String(m.title));
    j.check(`${tag}: "BPM · key" is 13 px`, m.meta === 13 && m.metaText === '102 BPM · A major', JSON.stringify([m.meta, m.metaText]));
    j.check(`${tag}: says "Audio expired"`, m.chip === 'Audio expired', m.chip);
    j.check(`${tag}: Re-make reads "Make it again" and is >= 44 px tall`, m.btn.text === 'Make it again' && m.btn.h >= 44, JSON.stringify(m.btn));
    j.check(`${tag}: no amber on the row`, !m.amber);
    j.check(`${tag}: no sideways scroll`, m.hscroll <= 0, String(m.hscroll));
    // Jon, 2026-11-30: no per-song deletion countdown on any row ("deleted in 356 days"). The
    // page's plan note ("… are deleted 7 days after you start it") is not a countdown and stays.
    // A regression guard only: the rows seeded here are expired and never showed a countdown; the
    // live-row claim is carried by test/history-demo-row.test.mjs (fable 26C note).
    const libText = await page.locator('main').innerText();
    j.check(`${tag}: no "deleted in" countdown on the library`, !/\bdeleted in\b/i.test(libText), (libText.match(/.{0,40}deleted.{0,40}/i) ?? [''])[0]);
    const up = page.locator(`[data-testid="library-entry"][data-entry="${ids.upload}"]`);
    j.check(`${tag}: the upload offers "Upload again", not Re-make`, (await up.locator('[data-testid="library-upload-again"]').count()) === 1 && (await up.locator('[data-testid="library-remake"]').count()) === 0);
    await j.shot(page, `${tag}-01-library-expired`, { fullPage: false });

    if (vp === VIEWPORTS[0]) {
      j.check(`${tag}: two songs, so no search box and no sort`, (await page.locator('[data-testid="library-tools"]').count()) === 0);
      seedSix(user.user_id);
      await page.reload();
      await row.waitFor({ timeout: 20_000 });
    }
    await page.locator('[data-testid="library-search"]').fill(`lucky ${vp.width}`);
    j.check(`${tag}: search "lucky ${vp.width}" leaves the one match`, (await page.locator('[data-testid="library-entry"]').count()) === 1);
    await j.shot(page, `${tag}-02-search-hit`, { fullPage: false });
    await page.locator('[data-testid="library-search"]').fill('zzzz');
    j.check(`${tag}: no match says so`, (await page.locator('[data-testid="library-no-match"]').count()) === 1);
    await j.shot(page, `${tag}-03-search-none`, { fullPage: false });
    await page.locator('[data-testid="library-search"]').fill('');
    // UI audit 12-23: the sort is one menu (a <select> named "Sort songs"), not two pills.
    const sortMenu = page.getByRole('combobox', { name: 'Sort songs', exact: true });
    await sortMenu.selectOption('az');
    j.check(`${tag}: A–Z is chosen`, (await sortMenu.inputValue()) === 'az' && (await sortMenu.locator('option:checked').textContent()) === 'A–Z');
    await j.shot(page, `${tag}-04-sort`, { fullPage: false });

    await up.locator('[data-testid="library-remove"]').tap();
    await page.locator('[data-testid="library-remove-sheet"]').waitFor({ timeout: 10_000 });
    await j.shot(page, `${tag}-05-remove-confirm`, { fullPage: false });
    await page.waitForTimeout(DELETE_GUARD_MS);
    await page.locator('[data-testid="library-remove-confirm"]').tap();
    await up.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
    j.check(`${tag}: Remove deleted the entry`, sql(`SELECT count(*) FROM library_entries WHERE id = '${ids.upload}'`) === '0');

    const song = page.locator(`a[href="/jobs/${playing}"]`);
    const bin = page.getByRole('button', { name: 'Delete song: Wrong take', exact: true });
    const box = await bin.boundingBox();
    const link = await song.boundingBox();
    j.check(`${tag}: the bin is >= 44 px and beside the song's link`, !!box && box.width >= 44 && box.height >= 44 && box.x >= link.x + link.width - 1, JSON.stringify([box, link]));
    await bin.tap();
    await page.locator('[data-testid="library-remove-sheet"]').waitFor({ timeout: 10_000 });
    j.check(`${tag}: nothing is deleted before the confirm`, sql(`SELECT user_id IS NOT NULL FROM jobs WHERE id = '${playing}'`) === 't');
    await j.shot(page, `${tag}-06-delete-confirm`, { fullPage: false });
    await page.waitForTimeout(DELETE_GUARD_MS);
    await page.locator('[data-testid="library-remove-confirm"]').tap();
    await song.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
    await page.reload();
    await row.waitFor({ timeout: 20_000 });
    j.check(`${tag}: the deleted song stays gone after a reload, with no expired row`, (await song.count()) === 0 && !(await page.locator('main').innerText()).includes('Wrong take'));
    const answer = await page.evaluate((id) => fetch(`/api/jobs/${id}`).then((r) => r.status), playing);
    j.check(`${tag}: its page answers "not found"`, answer === 404, String(answer));

    if (vp.width === 360) {
      // The request is checked and answered here (the j10 way): the stack's worker must not
      // fetch YouTube. Its real server path (gates, charge, race) is library-remake-pg.test.mjs.
      const posts = [];
      await page.route('**/api/library/remake', async (route) => {
        posts.push(route.request().postDataJSON());
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', status: 'queued' }) });
      });
      await page.route('**/jobs/11111111-1111-4111-8111-111111111111', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>job</title>' }));
      await row.locator('[data-testid="library-remake"]').tap(); // one tap
      await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/, { timeout: 20_000 }).catch(() => {});
      j.check(`${tag}: Re-make is one tap to the job page`, /\/jobs\/[0-9a-f-]{36}$/.test(page.url()) && posts.length === 1 && posts[0]?.entry_id === ids.link, `${page.url()} ${JSON.stringify(posts)}`);
    }
  } catch (e) {
    j.step(`${tag}: aborted`, 'fail', String(e).slice(0, 400));
    await j.shot(page, `${tag}-abort`);
  } finally {
    await ctx.close();
  }
  return log;
}

const LISTS = [
  { path: '/', name: 'Play along', link: 'a.jp-row', shown: 5 },
  { path: '/loops', name: 'Download loops', link: '[data-testid="lp-song"]', shown: 9 },
  { path: '/history', name: 'Song library', link: 'a.jp-row', shown: 9 },
];

/** Nine songs, newest first; the 2nd didn't finish and the 3rd is in the making. Returns their ids. */
function seedNine(userId) {
  return Array.from({ length: 9 }, (_, i) => {
    const id = randomUUID();
    const status = i === 1 ? 'failed' : i === 2 ? 'separating' : 'done';
    sql(
      `INSERT INTO jobs (id, input_kind, upload_r2_key, original_filename, status, error_code, client_ip_hash, client_fingerprint, user_id, loop_length_bars, title, created_at)
       VALUES ('${id}', 'upload', '${id}/_input.mp3', 'x.mp3', '${status}', ${status === 'failed' ? "'EXTRACTION_FAILED'" : 'NULL'}, 'j11', '', '${userId}', 4, 'Tune number ${i + 1}', now() - interval '${i + 1} minutes')`,
    );
    return id;
  });
}

/** Download loops on a computer: a song is open by itself. Deleting it opens the next one, and Back
 *  leaves the page, never for the deleted song. */
async function walkWideBack(j) {
  const user = mintUser('j11-delete-wide');
  seedNine(user.user_id);
  const { ctx, log } = await newContext({ user, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const at = (id) => page.locator(`[data-testid="${id}"]`);
  try {
    await page.goto('/history');
    await page.goto('/loops');
    await page.waitForURL(/job=/, { timeout: 20_000 });
    const first = page.url();
    const name = (await page.locator('[data-testid="lp-song"][aria-current="true"] .lp-song-id').innerText()).trim();
    await page.getByRole('button', { name: new RegExp(`^Delete song: ${name}\\b`) }).click();
    await at('library-remove-sheet').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(DELETE_GUARD_MS);
    await at('library-remove-confirm').click();
    await at('library-remove-sheet').waitFor({ state: 'hidden', timeout: 15_000 });
    await page.waitForTimeout(800); // the sheet's own step back
    j.check('/loops wide: the next song is open', /job=/.test(page.url()) && page.url() !== first, page.url());
    await page.goBack();
    await page.waitForTimeout(800);
    j.check('/loops wide: Back leaves the page, not for the deleted song', new URL(page.url()).pathname === '/history', page.url());
  } catch (e) {
    j.step('/loops wide: aborted', 'fail', String(e).slice(0, 300));
  } finally {
    await ctx.close();
  }
  return log.http;
}

async function walkDelete(j, list) {
  const tag = list.name;
  const user = mintUser(`j11-delete${list.path.replace('/', '-')}`);
  const ids = seedNine(user.user_id);
  const owned = () => sql(`SELECT string_agg(title, ',' ORDER BY title) FROM jobs WHERE user_id = '${user.user_id}'`).replaceAll('Tune number ', '');
  const usedSql = `SELECT coalesce(max(jobs_used), 0) FROM entitlements WHERE user_id = '${user.user_id}'`;
  const used = sql(usedSql);
  const { ctx, log } = await newContext({ user, viewport: VIEWPORTS[1], isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const at = (id) => page.locator(`[data-testid="${id}"]`);
  const open = async () => {
    await page.goto(list.path);
    await at('select-toggle').waitFor({ timeout: 20_000 });
  };
  const pick = async (...ns) => {
    for (const n of ns) await page.getByRole('checkbox', { name: new RegExp(`^Tune number ${n}\\b`) }).tap();
  };
  const gone = () => at('library-remove-sheet').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {});
  try {
    await open();
    j.check(`${tag}: ${list.shown} songs listed`, (await page.locator(list.link).count()) === list.shown, String(await page.locator(list.link).count()));
    j.check(`${tag}: no sideways scroll`, (await page.evaluate(() => document.scrollingElement.scrollWidth - innerWidth)) <= 0);
    await at('library-search').fill('number 8');
    j.check(`${tag}: search finds a song from the whole library`, (await page.locator(list.link).count()) === 1);
    await at('library-search').fill('');

    // The bin on the song that didn't finish.
    const bin = page.getByRole('button', { name: /^Delete song: Tune number 2/ });
    const box = await bin.boundingBox();
    j.check(`${tag}: the bin is >= 44 px`, !!box && box.width >= 44 && box.height >= 44, JSON.stringify(box));
    j.check(`${tag}: a song in the making has no bin`, (await page.getByRole('button', { name: /^Delete song: Tune number 3/ }).count()) === 0);
    await bin.tap();
    await at('library-remove-sheet').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(DELETE_GUARD_MS);
    await at('library-remove-confirm').tap();
    await gone();
    j.check(`${tag}: the song that didn't finish is deleted, only it`, owned() === '1,3,4,5,6,7,8,9', owned());

    // Several. The bar must stay on screen over a scrolled list, with nothing over it.
    await at('select-toggle').tap();
    await pick(1, 4, 5);
    await page.evaluate(() => { const r = [...document.querySelectorAll('[data-testid="pick-row"]')]; window.scrollBy(0, r.at(-1).getBoundingClientRect().top - 120); });
    await page.waitForTimeout(200);
    const bar = await at('select-delete').evaluate((el) => {
      const b = el.getBoundingClientRect();
      const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return { y: b.y, inView: b.y >= 0 && b.bottom <= innerHeight, onTop: el === top || el.contains(top), text: el.textContent };
    });
    j.check(`${tag}: "Delete 3 songs" stays in reach on a scrolled list`, bar.inView && bar.onTop && bar.text === 'Delete 3 songs', JSON.stringify(bar));
    await j.shot(page, `${list.path.slice(1) || 'home'}-select`, { fullPage: false });
    await at('select-delete').tap();
    await at('library-remove-sheet').waitFor({ timeout: 10_000 });
    await at('library-remove-confirm').tap(); // at once: the second tap of a double tap
    await page.waitForTimeout(300);
    j.check(`${tag}: a double tap deletes nothing`, owned() === '1,3,4,5,6,7,8,9', owned());
    await j.shot(page, `${list.path.slice(1) || 'home'}-confirm`, { fullPage: false });

    // The connection drops after the first song.
    let sent = 0;
    await page.route('**/api/library/songs/*', (route) => ((sent += 1) === 1 ? route.continue() : route.abort()));
    await page.waitForTimeout(DELETE_GUARD_MS);
    await at('library-remove-confirm').tap();
    const alert = page.locator('[data-testid="library-remove-sheet"] [role="alert"]');
    await alert.waitFor({ timeout: 15_000 });
    j.check(`${tag}: a lost connection stops there and says so`, sent === 2 && /^Deleted 1 of 3\. We couldn’t reach stem-loops/.test(await alert.innerText()) && owned() === '3,4,5,6,7,8,9', `${sent} ${owned()}`);
    await page.unroute('**/api/library/songs/*');
    await at('library-remove-confirm').tap();
    await gone();
    j.check(`${tag}: again deletes the two that were left`, owned() === '3,6,7,8,9', owned());
    j.check(`${tag}: it says how many went`, (await at('library-removed-note').innerText()) === 'Deleted 3 songs.', await at('library-removed-note').innerText());
    j.check(`${tag}: the focus is on that line, not lost`, await at('library-removed-note').evaluate((el) => el === document.activeElement));
    await open();
    const text = await page.locator('main').innerText();
    j.check(`${tag}: gone after a reload`, !/Tune number [1245]\b/.test(text) && /Tune number 3/.test(text));
    j.check(`${tag}: the monthly count did not change`, sql(usedSql) === used);
    const files = sql(`SELECT count(*) FROM jobs WHERE id IN ('${[ids[0], ids[1], ids[3], ids[4]].join("','")}') AND user_id IS NULL AND expires_at <= now()`);
    j.check(`${tag}: the four songs are handed to the clean-up`, Number(files) + (4 - Number(sql(`SELECT count(*) FROM jobs WHERE id IN ('${[ids[0], ids[1], ids[3], ids[4]].join("','")}')`))) === 4, files);
  } catch (e) {
    j.step(`${tag}: aborted`, 'fail', String(e).slice(0, 400));
    await j.shot(page, `${list.path.slice(1) || 'home'}-abort`);
  } finally {
    await ctx.close();
  }
  return log;
}

export default async function run() {
  const j = new Journey(id, 'Song library: expired rows with Re-make / Upload again, search, sort, Remove; signed-out prompt');
  const logs = { console: [], http: [] };
  try {
    const user = mintUser('j11-library');
    for (const vp of VIEWPORTS) {
      const log = await walk(j, vp, user);
      logs.console.push(...log.console);
      logs.http.push(...log.http);
    }
    for (const list of LISTS) await walkDelete(j, list);
    logs.http.push(...await walkWideBack(j));
    const { ctx, log } = await newContext({ viewport: VIEWPORTS[0], isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    try {
      await p.goto('/history');
      await p.locator('[data-testid="history-sign-in"]').waitFor({ timeout: 20_000 });
      j.check('signed out: /history asks to sign in', /Sign in to see your library\./.test(await p.locator('[data-testid="history-sign-in"]').innerText()));
      await j.shot(p, '390x844-06-signed-out', { fullPage: false });
      logs.console.push(...log.console);
    } finally {
      await ctx.close();
    }
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  }
  return j.result(logs);
}
