// J12 — Phase B, B2: set lists (#322), at 390×844 and 360×800 portrait (touch).
//
//   signed in: /sets → "+ New set list" → "Create" (prefilled "Set list 1") → the empty list
//   → a processed song → ⋯ → "Add to Set list 1" (one tap) → a second song the same way
//   → /sets/<id> shows both (nav: Songs is the current section, aria-current="true"), read-only
//   (design audit #7: no handle, no ↑ ↓ × until "Edit") → Edit → tap a song's name → Move down /
//   Move up → drag song 1 below song 2 and back with the mouse, then again with real TOUCH events
//   (the page must not scroll; the order must persist) (B2 follow-up: one PUT per drop) → open song 1 → "Next song ›" (one tap)
//   → song 2, last in the list: no Next → Edit → delete the set (confirm says songs are kept)
//   signed out: /sets/demo → the Demo set, read-only.
//
// SETUP: two songs uploaded through the landing by the journey's own user and processed by
// the stack's worker (the J9 way). Writes nothing outside its own user's rows.
import { Journey, mintUser, newContext, sleep, sql, uploadViaLanding } from './lib.mjs';

export const id = 'j12-set-lists';

const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
];

async function processedSong(page, j) {
  const jobId = await uploadViaLanding(page, j);
  let status = '';
  for (let i = 0; i < 90 && !['done', 'failed'].includes(status); i += 1) {
    await sleep(2000);
    status = sql(`SELECT status FROM jobs WHERE id='${jobId}'`);
  }
  j.check('setup: the song is processed by the worker', status === 'done', `${jobId} status=${status}`);
  return status === 'done' ? jobId : null;
}

async function addFromPlayer(page, j, tag, jobId, listName) {
  await page.goto(`/jobs/${jobId}`);
  await page.locator('[data-testid="player"]').waitFor({ timeout: 30_000 });
  await page.locator('[data-testid="player-more"]').tap();
  // Design D6 (audit #2): ONE set-list item in ⋯; its sheet offers the last-used list first.
  const entry = page.locator('#player-menu [data-testid="player-add-to-set"]');
  await entry.waitFor({ timeout: 10_000 });
  const menuQuick = await page.locator('#player-menu [data-testid="player-add-last"]').count();
  j.check(`${tag}: the ⋯ menu has one "Add to set list…" and no quick add of its own`, (await entry.innerText()).trim() === 'Add to set list…' && menuQuick === 0, `quick in menu=${menuQuick}`);
  await j.shot(page, `${tag}-player-menu`, { fullPage: false });
  await entry.tap();
  const quick = page.locator('[data-testid="player-add-last"]');
  await quick.waitFor({ timeout: 10_000 });
  const label = (await quick.innerText()).trim();
  j.check(`${tag}: the set-list sheet offers "Add to ${listName}" first`, label === `Add to ${listName}`, label);
  await j.shot(page, `${tag}-player-set-sheet`, { fullPage: false });
  await quick.tap();
  const toast = await page.locator('[data-testid="set-toast"]').innerText({ timeout: 10_000 }).catch(() => '');
  j.check(`${tag}: the player says it was added`, toast === `Added to ${listName}.`, toast);
}

async function walk(j, vp, user, songs) {
  const tag = `${vp.width}x${vp.height}`;
  const { ctx, log } = await newContext({ user, viewport: vp, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  try {
    await page.goto('/sets');
    await page.locator('[data-testid="sets-new"]').waitFor({ timeout: 20_000 });
    // B2 follow-up: set lists have no nav item of their own; Song library ("Songs") is the current
    // section, aria-current="true" (not "page": the link goes to /history; review R1 S1).
    const navCurrent = await page.locator('a.sin-item[aria-current]').evaluateAll((els) => els.map((e) => [e.innerText.trim(), e.getAttribute('aria-current')]));
    j.check(`${tag}: on /sets the nav marks Songs as the current section`, JSON.stringify(navCurrent) === JSON.stringify([['Songs', 'true']]), JSON.stringify(navCurrent));
    await j.shot(page, `${tag}-01-sets-empty`, { fullPage: false });
    await page.locator('[data-testid="sets-new"]').tap(); // tap 1
    const prefill = await page.locator('[data-testid="sets-new-name"]').inputValue();
    j.check(`${tag}: the new list is prefilled "Set list 1"`, prefill === 'Set list 1', prefill);
    await j.shot(page, `${tag}-02-new-list-sheet`, { fullPage: false });
    await page.locator('[data-testid="sets-create"]').tap(); // tap 2
    await page.waitForURL(/\/sets\/[0-9a-f-]{36}$/, { timeout: 15_000 });
    const listId = page.url().split('/').pop();
    j.check(`${tag}: two taps made the list and opened it`, (await page.locator('[data-testid="set-name"]').innerText()) === 'Set list 1');

    for (const s of songs) await addFromPlayer(page, j, tag, s, 'Set list 1');

    await page.goto(`/sets/${listId}`);
    await page.locator('[data-testid="set-item"]').nth(1).waitFor({ timeout: 15_000 });
    j.check(`${tag}: the list shows both songs`, (await page.locator('[data-testid="set-item"]').count()) === 2);
    // Design audit #7: rows are read-only until "Edit"; Edit/Done keeps focus.
    const editControls = async () => (await page.locator('[data-move], [data-remove], [data-testid="set-drag"]').count());
    j.check(`${tag}: by default the rows have no handle and no ↑ ↓ ×`, (await editControls()) === 0, String(await editControls()));
    await j.shot(page, `${tag}-02b-read-only-rows`, { fullPage: false });
    const enterEdit = async () => {
      await page.locator('[data-testid="set-edit"]').waitFor({ timeout: 10_000 });
      await page.locator('[data-testid="set-edit"]').focus();
      await page.keyboard.press('Enter');
      await page.locator('[data-testid="set-drag"]').first().waitFor({ timeout: 10_000 });
    };
    await enterEdit();
    const doneFocus = await page.evaluate(() => [document.activeElement?.getAttribute('data-testid'), document.activeElement?.textContent]);
    j.check(`${tag}: Edit shows the controls and focus stays on "Done"`, JSON.stringify(doneFocus) === JSON.stringify(['set-edit', 'Done']), JSON.stringify(doneFocus));
    // A song's name shows its Up and Down, only for that song.
    const name = page.locator('[data-testid="set-item"]').first().locator('[data-move-toggle]');
    j.check(`${tag}: no Up or Down before a name is tapped`, (await page.locator('[data-move]').count()) === 0);
    await name.tap();
    const box = await page.locator('[data-move="down"]').first().boundingBox();
    j.check(`${tag}: Move down is at least 44×44`, box && box.width >= 44 && box.height >= 44, JSON.stringify(box));
    const first = await page.locator('[data-testid="set-item"]').first().getAttribute('data-item');
    await page.locator('[data-move="down"]').first().focus();
    await page.keyboard.press('Enter');
    await sleep(800);
    j.check(`${tag}: Move down by keyboard moved the song`, (await page.locator('[data-testid="set-item"]').nth(1).getAttribute('data-item')) === first);
    await j.shot(page, `${tag}-03-move-focus`, { fullPage: false });
    await page.locator(`[data-item="${first}"] [data-move="up"]`).focus();
    await page.keyboard.press('Enter');
    await sleep(800);
    await page.locator(`[data-item="${first}"] [data-move-toggle]`).tap(); // closes Up and Down again
    j.check(`${tag}: a second tap on the name hides Up and Down`, (await page.locator('[data-move]').count()) === 0);

    // Drag to reorder (B2 follow-up): drag song 1's handle below song 2; one PUT; then back.
    const dragTo = async (fromIdx, toIdx, shotName) => {
      const h = await page.locator('[data-testid="set-item"]').nth(fromIdx).locator('[data-testid="set-drag"]').boundingBox();
      const target = await page.locator('[data-testid="set-item"]').nth(toIdx).boundingBox();
      const x = h.x + h.width / 2;
      const dy = toIdx > fromIdx ? target.height * 0.8 : -target.height * 0.8;
      const puts = [];
      const onReq = (r) => r.method() === 'PUT' && r.url().endsWith(`/api/set-lists/${listId}/songs`) && puts.push(r);
      page.on('request', onReq);
      await page.mouse.move(x, h.y + h.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, target.y + target.height / 2 + dy, { steps: 10 });
      if (shotName) {
        j.check(`${tag}: mid-drag the row is marked as dragged`, (await page.locator('[data-drag="true"]').count()) === 1);
        await j.shot(page, shotName, { fullPage: false });
      }
      await page.mouse.up();
      await page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/set-lists/${listId}/songs`), { timeout: 10_000 }).catch(() => {});
      await sleep(500);
      page.off('request', onReq);
      return puts.length;
    };
    const dragHandle = await page.locator('[data-testid="set-drag"]').first().boundingBox();
    j.check(`${tag}: the drag handle is at least 44×44`, dragHandle && dragHandle.width >= 44 && dragHandle.height >= 44, JSON.stringify(dragHandle));
    const sent = await dragTo(0, 1, `${tag}-03b-mid-drag`);
    j.check(`${tag}: one drop sent one PUT`, sent === 1, String(sent));
    j.check(`${tag}: dragging song 1 below song 2 moved it`, (await page.locator('[data-testid="set-item"]').nth(1).getAttribute('data-item')) === first);
    await page.reload();
    await page.locator('[data-testid="set-item"]').nth(1).waitFor({ timeout: 15_000 });
    j.check(`${tag}: the dragged order is saved`, (await page.locator('[data-testid="set-item"]').nth(1).getAttribute('data-item')) === first);
    await j.shot(page, `${tag}-03c-after-drop`, { fullPage: false });
    await enterEdit(); // a reload starts read-only again
    await dragTo(1, 0, null);
    j.check(`${tag}: dragging it back restored the order`, (await page.locator('[data-testid="set-item"]').first().getAttribute('data-item')) === first);

    // TOUCH drag (review R1 S2): real touch events through CDP. The handle has touch-action:none
    // and takes pointer capture, so the page must not scroll while the finger moves.
    {
      const cdp = await ctx.newCDPSession(page);
      // Make the page scrollable and scroll it a little, so a touch move that DID pan the page
      // would show up as a change in scrollY (a finger moving down pans toward the top).
      await page.evaluate(() => {
        document.body.style.paddingBottom = '2000px';
        window.scrollTo(0, 40);
      });
      await sleep(200);
      const h = await page.locator('[data-testid="set-item"]').nth(0).locator('[data-testid="set-drag"]').boundingBox();
      const target = await page.locator('[data-testid="set-item"]').nth(1).boundingBox();
      const x = h.x + h.width / 2;
      const y0 = h.y + h.height / 2;
      const y1 = target.y + target.height * 0.85;
      const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
      const scroll0 = await page.evaluate(() => window.scrollY);
      const put = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/api/set-lists/${listId}/songs`), { timeout: 10_000 }).catch(() => null);
      await touch('touchStart', y0);
      const scrolls = [];
      for (let i = 1; i <= 10; i += 1) {
        await touch('touchMove', y0 + ((y1 - y0) * i) / 10);
        scrolls.push(await page.evaluate(() => window.scrollY));
      }
      const dragged = await page.locator('[data-drag="true"]').count();
      await touch('touchEnd', y1);
      const res = await put;
      await cdp.detach().catch(() => {});
      j.check(`${tag}: touch: the row was dragged`, dragged === 1, String(dragged));
      j.check(`${tag}: touch: window.scrollY did not change during the drag`, scrolls.every((v) => v === scroll0), JSON.stringify({ scroll0, scrolls }));
      j.check(`${tag}: touch: the drop saved`, !!res && res.ok(), String(res?.status()));
      await page.reload();
      await page.locator('[data-testid="set-item"]').nth(1).waitFor({ timeout: 15_000 });
      j.check(`${tag}: touch: the new order persists after a reload`, (await page.locator('[data-testid="set-item"]').nth(1).getAttribute('data-item')) === first);
      await enterEdit(); // a reload starts read-only again
      await dragTo(1, 0, null);
      j.check(`${tag}: touch: dragging back restored the order`, (await page.locator('[data-testid="set-item"]').first().getAttribute('data-item')) === first);
    }
    await page.locator('[data-testid="set-edit"]').tap(); // Done
    j.check(`${tag}: Done hides the controls again`, (await editControls()) === 0, String(await editControls()));

    await page.locator('[data-testid="set-item"] a').first().tap();
    await page.locator('[data-testid="set-next"]').waitFor({ timeout: 20_000 });
    const back = await page.locator('[data-testid="player"] header a').first().getAttribute('aria-label');
    j.check(`${tag}: the back link says "Back to Set list 1"`, back === 'Back to Set list 1', back);
    const head = await page.evaluate(() => ({ scroll: document.querySelector('[data-testid="player"]').scrollHeight - window.innerHeight }));
    j.check(`${tag}: with the set row, the player still fits one screen`, head.scroll <= 0, JSON.stringify(head));
    await j.shot(page, `${tag}-04-player-next-song`, { fullPage: false });
    await page.locator('[data-testid="set-next"]').tap(); // one tap
    await page.waitForURL(new RegExp(`/jobs/${songs[1]}\\?set=${listId}$`), { timeout: 15_000 }).catch(() => {});
    j.check(`${tag}: "Next song ›" opened song 2 in one tap`, page.url().includes(`/jobs/${songs[1]}?set=${listId}`), page.url());
    await page.locator('[data-testid="set-next-text"]').waitFor({ timeout: 15_000 });
    j.check(`${tag}: at the last song there is no Next`, (await page.locator('[data-testid="set-next"]').count()) === 0);

    await page.goto(`/sets/${listId}`);
    await enterEdit(); // Delete set is under the list, in Edit only
    await page.locator('[data-testid="set-delete"]').tap();
    const confirm = await page.locator('[data-testid="set-delete-sheet"]').innerText();
    j.check(`${tag}: the delete confirm says songs are kept`, /Deleting a set never deletes songs\./.test(confirm), confirm.replace(/\s+/g, ' '));
    await j.shot(page, `${tag}-05-delete-confirm`, { fullPage: false });
    const jobsBefore = sql(`SELECT count(*) FROM jobs WHERE user_id = (SELECT user_id FROM jobs WHERE id='${songs[0]}')`);
    await page.locator('[data-testid="set-delete-confirm"]').tap();
    await page.waitForURL(/\/sets$/, { timeout: 15_000 }).catch(() => {});
    const jobsAfter = sql(`SELECT count(*) FROM jobs WHERE user_id = (SELECT user_id FROM jobs WHERE id='${songs[0]}')`);
    j.check(`${tag}: deleting the list deleted no song`, jobsBefore === jobsAfter, `${jobsBefore} -> ${jobsAfter}`);
  } catch (e) {
    j.step(`${tag}: aborted`, 'fail', String(e).slice(0, 400));
    await j.shot(page, `${tag}-abort`);
  } finally {
    await ctx.close();
  }
  return log;
}

export default async function run() {
  const j = new Journey(id, 'Set lists: create in 2 taps, add from the player in 1, reorder, Next song, delete; Demo set signed out');
  const logs = { console: [], http: [] };
  try {
    const user = mintUser('j12-set-lists');
    const { ctx } = await newContext({ user });
    const page = await ctx.newPage();
    const songs = [];
    try {
      for (let i = 0; i < 2; i += 1) {
        const s = await processedSong(page, j);
        if (s) songs.push(s);
      }
    } finally {
      await ctx.close();
    }
    if (songs.length < 2) {
      j.step('walk', 'not-reached', 'two processed songs are needed');
      return j.result(logs);
    }
    for (const vp of VIEWPORTS) {
      const log = await walk(j, vp, user, songs);
      logs.console.push(...log.console);
      logs.http.push(...log.http);
    }

    const { ctx: anon, log } = await newContext({ viewport: VIEWPORTS[0], isMobile: true, hasTouch: true });
    const p = await anon.newPage();
    try {
      await p.goto('/sets/demo');
      await p.locator('[data-testid="set-view"][data-state="ok"]').waitFor({ timeout: 20_000 });
      j.check('signed out: /sets/demo shows the Example set', (await p.locator('[data-testid="set-name"]').innerText()) === 'Example set');
      j.check('signed out: the Example set has 3 rows and no edit controls', (await p.locator('[data-testid="set-item"]').count()) === 3 && (await p.locator('[data-move]').count()) === 0);
      const st = async (method) => (await p.request.fetch('/api/set-lists/demo', { method, failOnStatusCode: false, headers: { origin: new URL(p.url()).origin } })).status();
      j.check('signed out: GET /api/set-lists/demo is 200', (await st('GET')) === 200);
      for (const m of ['POST', 'PATCH', 'DELETE']) j.check(`${m} /api/set-lists/demo is 405`, (await st(m)) === 405);
      await j.shot(p, '390x844-06-demo-set-signed-out', { fullPage: false });
      logs.console.push(...log.console);
    } finally {
      await anon.close();
    }
  } catch (e) {
    j.step('journey aborted', 'fail', String(e).slice(0, 400));
  }
  return j.result(logs);
}
