// REAL-BROWSER GATE: set list rows on a phone (design audit #7, 2026-11-30).
//
// Before: every row of an account's own list carried a drag handle plus three 44 px buttons
// (↑ ↓ ×). They took more than half the row at 390 wide, so "Rick Astley - Never Gonna Give You
// Up" wrapped to three lines. Now the rows are read-only until "Edit".
// This renders the REAL SetListView (src/components/setlists/SetListView.tsx) with the real CSS
// in real Chromium, its GET /api/set-lists/<id> answered here, at 390x844 and 320x568 (touch),
// and checks that:
//   * by default a row has no handle, and no button but "Make it again" (>= 44 px, inside the row) on
//     the song whose audio is gone; the long title takes most of the row and
//     at most two lines; the row number is visible; every row is a >= 44 px target;
//   * "Edit" is on the first screen and >= 44 px tall;
//   * after "Edit" (keyboard: focus + Enter), focus is still on the button, which now reads
//     "Done"; every row has a >= 44x44 handle, the song's name as a button and ×, all inside the
//     row; no title is a link or cut off; the status line never runs under × and is never clipped;
//     a tap on a name opens >= 44px Up and Down inside that row only;
//   * × then a second tap on the same spot leaves exactly one "Removed …" row with a >= 44 px
//     Undo inside it and no other song gone; Undo by keyboard puts the song back;
//   * after "Done" the controls are gone and focus is still on the button;
//   * the page never scrolls sideways;
//   * (separate case, 320x568) the action row stays on screen at 200 % page zoom, and a long title
//     with no spaces in the "Removed …" row breaks inside its column, never under Undo.
//   * (separate case, 390x844 and 320x568, with a phone share sheet) a double tap anywhere on the
//     way through the Share sheet never answers the next question: a link is turned off only by a
//     tap of its own on "Turn off link", and that tap never makes a new one. A held Enter neither.
// It FAILS (never skips) when Chromium or the page is missing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const RICK = 'Rick Astley - Never Gonna Give You Up';
// The row shows the song first and the artist on the line below (lib/song-title.ts).
const RICK_SONG = 'Never Gonna Give You Up';
const RICK_ARTIST = 'Rick Astley';
const ITEMS = [
  { item_id: 'a0000000-0000-4000-8000-000000000001', position: 0, source: 'link', title: RICK, state: 'ready', job_id: 'j1' },
  { item_id: 'a0000000-0000-4000-8000-000000000002', position: 1, source: 'link', title: 'Creep', state: 'expired', job_id: null },
  { item_id: 'a0000000-0000-4000-8000-000000000003', position: 2, source: 'upload', title: 'my-take.wav', state: 'ready', job_id: 'j3' },
];

let browser;
let built;
test('Chromium launches and the real SetListView bundles', async () => {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { SetListView } from './src/components/setlists/SetListView.tsx';
        import './src/app/globals.css';
        // The Undo window never ends here (review R3 of #611): the real 6 s timer made this gate
        // flake (1 run in 5) when a slow run let it fire mid-check. The production setTimeout
        // default is pinned in apps/web/test/set-lists-edit-mode.test.mjs ("production timer").
        const NEVER = () => () => {};
        createRoot(document.getElementById('root')).render(React.createElement(SetListView, { id: ${JSON.stringify(LIST)}, schedule: NEVER }));`,
      resolveDir: WEB,
      loader: 'js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS');
  built = { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
  browser = await chromium.launch();
  assert.ok(browser.isConnected());
});

/** Measure every row: title lines and width, buttons, handle, row number. */
const measure = () => {
  const rows = [...document.querySelectorAll('[data-testid="set-item"]')].map((li) => {
    const t = li.querySelector('[class*="rowTitle"]');
    const cs = getComputedStyle(t);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    const lr = li.getBoundingClientRect();
    const tr = t.getBoundingClientRect();
    const pos = li.querySelector('[class*="pos"]');
    const handle = li.querySelector('[data-testid="set-drag"]');
    const chip = li.querySelector('[data-testid="set-item-state"]');
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; };
    return {
      title: t.textContent,
      text: li.textContent,
      lines: Math.round(tr.height / lh),
      titleW: tr.width,
      titleB: tr.bottom,
      row: box(li),
      posVisible: !!pos && getComputedStyle(pos).display !== 'none' && pos.getBoundingClientRect().width > 0,
      buttons: [...li.querySelectorAll('button')].map((b) => ({
        kind: b.dataset.moveToggle !== undefined ? 'name' : b.dataset.remove !== undefined ? 'x' : (b.dataset.move ?? (b.getAttribute('aria-label') ? `${b.textContent} [${b.getAttribute('aria-label')}]` : b.textContent)),
        ...box(b),
      })),
      handle: handle ? box(handle) : null,
      titleCut: t.scrollHeight > t.clientHeight + 1 || t.scrollWidth > t.clientWidth + 1,
      chip: chip ? box(chip) : null,
      chipCut: chip ? chip.scrollWidth > chip.clientWidth + 1 || chip.scrollHeight > chip.clientHeight + 1 : false,
      links: li.querySelectorAll('a').length,
    };
  });
  const edit = document.querySelector('[data-testid="set-edit"]');
  return {
    rows,
    edit: edit ? { text: edit.textContent, focused: document.activeElement === edit, ...(() => { const r = edit.getBoundingClientRect(); return { h: r.height, b: r.bottom }; })() } : null,
    docOver: document.scrollingElement.scrollWidth - innerWidth,
    vh: innerHeight,
  };
};

for (const [w, h] of [[390, 844], [320, 568]]) {
  test(`#7 set list rows @ ${w}x${h}: read-only by default (title at most 2 lines); Edit shows 44px controls; focus stays on Edit/Done`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname !== 'gate.test') return route.abort();
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      if (u.pathname === `/api/set-lists/${LIST}` && route.request().method() === 'GET')
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: LIST, name: 'JAMS', is_demo: false, items: ITEMS } }) });
      return route.fulfill({ status: 404, body: '' });
    });
    const f = [];
    const tag = `${w}x${h}`;
    try {
      await page.goto('http://gate.test/');
      await page.waitForSelector('[data-testid="set-item"]', { timeout: 30000 });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Read mode.
      const r = await page.evaluate(measure);
      if (r.rows.length !== 3) f.push(`${tag}: ${r.rows.length} rows rendered, want 3`);
      const rick = r.rows.find((x) => x.title === RICK_SONG);
      if (!rick) f.push(`${tag}: the long title is not listed`);
      else {
        if (!rick.text.includes(RICK_ARTIST)) f.push(`${tag}: read mode: the artist is not on the row`);
        if (rick.lines > 2) f.push(`${tag}: read mode: "${RICK}" runs to ${rick.lines} lines, want at most 2`);
        if (rick.lines > 1 && rick.titleW < rick.row.w * 0.6) f.push(`${tag}: read mode: the title gets ${rick.titleW.toFixed(0)}px of a ${rick.row.w.toFixed(0)}px row`);
      }
      for (const x of r.rows) {
        // The visible label, then the name (aria-label) with the song title, so the label starts the name.
        const want = x.title === 'Creep' ? 'Make it again [Make it again: Creep]' : '';
        const got = x.buttons.map((b) => b.kind).join(' | ');
        if (got !== want) f.push(`${tag}: read mode: "${x.title}" has buttons "${got}", want "${want}"`);
        for (const b of x.buttons) {
          if (b.w < 44 || b.h < 44) f.push(`${tag}: read mode: "${b.kind}" is ${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
          if (b.x < x.row.x - 0.5 || b.r > x.row.r + 0.5 || b.b > x.row.b + 0.5) f.push(`${tag}: read mode: "${b.kind}" sticks out of its row`);
        }
        // "Make it again" has its own line: beside the name it would push the name out of the row.
        if (x.buttons.length && x.buttons[0].y < x.titleB) f.push(`${tag}: read mode: "Make it again" is not under the name (${x.buttons[0].y} < ${x.titleB})`);
        if (x.handle) f.push(`${tag}: read mode: "${x.title}" has a drag handle`);
        if (!x.posVisible) f.push(`${tag}: read mode: "${x.title}" shows no row number`);
        if (x.row.h < 44) f.push(`${tag}: read mode: "${x.title}" row is ${x.row.h.toFixed(1)}px tall`);
      }
      if (!r.edit || r.edit.text !== 'Edit') f.push(`${tag}: no "Edit" button (${JSON.stringify(r.edit)})`);
      else {
        if (r.edit.h < 44) f.push(`${tag}: "Edit" is ${r.edit.h.toFixed(1)}px tall`);
        if (r.edit.b > r.vh) f.push(`${tag}: "Edit" is below the first screen (bottom ${r.edit.b.toFixed(0)} of ${r.vh})`);
      }
      const add = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="set-add"]').getBoundingClientRect();
        const l = document.querySelector('[data-testid="set-items"]').getBoundingClientRect();
        return { h: b.height, wide: Math.abs(b.width - l.width) < 1, under: b.top >= l.bottom };
      });
      if (add.h < 44 || !add.wide || !add.under) f.push(`${tag}: "+ Add songs" is not a full-width row under the list (${JSON.stringify(add)})`);
      if (r.docOver > 0) f.push(`${tag}: read mode: the page scrolls sideways by ${r.docOver}px`);
      await page.screenshot({ path: process.env.SET_LIST_SHOTS ? join(process.env.SET_LIST_SHOTS, `${tag}-read.png`) : undefined });

      // Edit mode, from the keyboard.
      await page.focus('[data-testid="set-edit"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="set-drag"]', { timeout: 5000 });
      const e = await page.evaluate(measure);
      if (!e.edit || e.edit.text !== 'Done' || !e.edit.focused) f.push(`${tag}: after Edit, want focus on "Done" (${JSON.stringify(e.edit)})`);
      for (const x of e.rows) {
        const kinds = x.buttons.map((b) => b.kind).join(' ');
        if (kinds !== 'name x') f.push(`${tag}: edit mode: "${x.title}" buttons are "${kinds}", want "name x"`);
        for (const b of x.buttons) {
          if (b.w < 44 || b.h < 44) f.push(`${tag}: edit mode: "${x.title}" ${b.kind} is ${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
          if (b.x < x.row.x - 0.5 || b.r > x.row.r + 0.5) f.push(`${tag}: edit mode: "${x.title}" ${b.kind} sticks out of its row`);
        }
        const remove = x.buttons.find((b) => b.kind === 'x');
        if (x.chip && remove && x.chip.r > remove.x + 0.5) f.push(`${tag}: edit mode: "${x.title}" status runs under × (${x.chip.r.toFixed(1)} > ${remove.x.toFixed(1)})`);
        if (x.links) f.push(`${tag}: edit mode: "${x.title}" is still a link`);
        if (x.titleCut) f.push(`${tag}: edit mode: "${x.title}" the name is cut off`);
        if (x.chipCut) f.push(`${tag}: edit mode: "${x.title}" the status line is clipped`);
        if (!x.handle || x.handle.w < 44 || x.handle.h < 44) f.push(`${tag}: edit mode: "${x.title}" handle ${JSON.stringify(x.handle)}`);
        if (x.row.r > w + 0.5) f.push(`${tag}: edit mode: "${x.title}" row ends at ${x.row.r.toFixed(1)}px`);
      }
      if (e.docOver > 0) f.push(`${tag}: edit mode: the page scrolls sideways by ${e.docOver}px`);
      const editLines = e.rows.find((x) => x.title === RICK_SONG)?.lines;
      if (!e.rows.some((x) => x.title === 'Creep' && x.chip)) f.push(`${tag}: edit mode: no status line to check (check is vacuous)`);

      // A tap on a name opens Up and Down under that song only.
      await page.locator('[data-testid="set-item"]').nth(1).locator('[data-move-toggle]').tap();
      await page.waitForSelector('[data-testid="set-move-row"]', { timeout: 5000 });
      const open = await page.evaluate(measure);
      const moves = open.rows.map((x) => x.buttons.filter((b) => b.kind === 'up' || b.kind === 'down'));
      if (moves.map((m) => m.map((b) => b.kind).join(' ')).join('|') !== '|up down|') f.push(`${tag}: after a tap on Creep, Up and Down are ${JSON.stringify(moves)}`);
      for (const b of moves[1] ?? []) {
        const row = open.rows[1].row;
        if (b.w < 44 || b.h < 44) f.push(`${tag}: ${b.kind} is ${b.w.toFixed(1)}x${b.h.toFixed(1)}`);
        if (b.x < row.x - 0.5 || b.r > row.r + 0.5 || b.b > row.b + 0.5) f.push(`${tag}: ${b.kind} sticks out of its row`);
      }
      if (open.docOver > 0) f.push(`${tag}: with Up and Down open the page scrolls sideways by ${open.docOver}px`);
      await page.locator('[data-testid="set-item"]').nth(1).locator('[data-move-toggle]').tap();
      await page.waitForSelector('[data-testid="set-move-row"]', { state: 'detached', timeout: 5000 });
      await page.screenshot({ path: process.env.SET_LIST_SHOTS ? join(process.env.SET_LIST_SHOTS, `${tag}-edit.png`) : undefined });

      // × then a second tap on the same spot: Undo now sits where × was and the list does not
      // shift, so the second tap never takes out another song (review R1 of #611).
      const xBox = await page.locator('[data-testid="set-item"]').nth(1).locator('[data-remove]').boundingBox();
      await page.touchscreen.tap(xBox.x + xBox.width / 2, xBox.y + xBox.height / 2);
      await page.waitForSelector('[data-testid="set-undo"]', { timeout: 5000 });
      await page.touchscreen.tap(xBox.x + xBox.width / 2, xBox.y + xBox.height / 2);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const u = await page.evaluate(() => {
        const ph = document.querySelector('[data-testid="set-item-removed"]');
        const b = document.querySelector('[data-testid="set-undo"]');
        const pr = ph?.getBoundingClientRect();
        const br = b?.getBoundingClientRect();
        return {
          removed: [...document.querySelectorAll('[data-testid="set-item-removed"]')].map((e) => e.textContent),
          rows: document.querySelectorAll('[data-testid="set-item"]').length,
          undo: br ? { w: br.width, h: br.height, x: br.x, r: br.right, y: br.y, b: br.bottom } : null,
          row: pr ? { x: pr.x, r: pr.right, y: pr.y, b: pr.bottom } : null,
          docOver: document.scrollingElement.scrollWidth - innerWidth,
        };
      });
      if (JSON.stringify(u.removed) !== JSON.stringify(['Removed “Creep”.Undo'])) f.push(`${tag}: after × and a second tap, removed rows are ${JSON.stringify(u.removed)}`);
      if (u.rows !== 2) f.push(`${tag}: after × and a second tap, ${u.rows} song rows are left, want 2`);
      if (!u.undo || u.undo.w < 44 || u.undo.h < 44) f.push(`${tag}: Undo is ${JSON.stringify(u.undo)}`);
      else if (Math.abs(u.undo.r - (xBox.x + xBox.width)) > 1) f.push(`${tag}: Undo is not where × was (right edge ${u.undo.r.toFixed(1)} vs ${(xBox.x + xBox.width).toFixed(1)})`);
      else if (u.undo.x < u.row.x - 0.5 || u.undo.r > u.row.r + 0.5 || u.undo.y < u.row.y - 0.5 || u.undo.b > u.row.b + 0.5) f.push(`${tag}: Undo sticks out of its row`);
      if (u.docOver > 0) f.push(`${tag}: with Undo shown the page scrolls sideways by ${u.docOver}px`);
      await page.screenshot({ path: process.env.SET_LIST_SHOTS ? join(process.env.SET_LIST_SHOTS, `${tag}-undo.png`) : undefined });
      // Undo from the keyboard puts it back.
      await page.focus('[data-testid="set-undo"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="set-undo"]', { state: 'detached', timeout: 5000 });
      if ((await page.locator('[data-testid="set-item"]').count()) !== 3) f.push(`${tag}: Undo did not put the song back`);

      // Done.
      await page.focus('[data-testid="set-edit"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="set-drag"]', { state: 'detached', timeout: 5000 });
      const d = await page.evaluate(measure);
      if (!d.edit || d.edit.text !== 'Edit' || !d.edit.focused) f.push(`${tag}: after Done, want focus on "Edit" (${JSON.stringify(d.edit)})`);
      if (d.rows.some((x) => x.buttons.length !== (x.title === 'Creep' ? 1 : 0) || x.handle)) f.push(`${tag}: after Done, a row still has controls`);
      if (errors.length) f.push(`${tag}: page errors: ${errors.join(' | ')}`);
      // For the PR body: how many lines the long title takes in each mode.
      process.stdout.write(`# ${tag}: "${RICK}" read=${rick?.lines} lines, edit=${editLines} lines\n`);
    } finally {
      await ctx.close();
    }
    assert.deepEqual(f, []);
  });
}

// Two layout rules only a narrow phone shows (review R2 of #611, mutants C3 and C5):
//   * `.headActions { flex-wrap: wrap }`: Rename and Edit/Done wrap instead of running off the
//     screen. At 320 px they fit side by side at 100 %, so the check runs at Chrome-on-Android's
//     accessibility Page zoom of 200 % (CSS zoom 2 on <html>; a 160 CSS px layout), where they do not.
//   * `.removedText { overflow-wrap: anywhere }`: a long title with no spaces or hyphens (a file name) in the
//     "Removed …" row breaks inside its column; it never runs under Undo or off the row.
const LONG_FILE = 'my_very_long_upload_file_name_with_no_spaces_or_hyphens_at_all_final_mix.wav';
test('#7 @ 320x568: the header buttons stay on screen at 200 % page zoom; a long unbroken title in the Removed row stays in its row', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const ctx = await browser.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const items = [ITEMS[0], { ...ITEMS[2], item_id: 'a0000000-0000-4000-8000-000000000004', title: LONG_FILE }, { ...ITEMS[2], item_id: 'a0000000-0000-4000-8000-000000000005', title: 'gone.wav', state: 'unavailable', job_id: null }];
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/set-lists/${LIST}` && route.request().method() === 'GET')
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: LIST, name: 'JAMS', is_demo: false, items } }) });
    return route.fulfill({ status: 404, body: '' });
  });
  const f = [];
  const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  try {
    await page.goto('http://gate.test/');
    await page.waitForSelector('[data-testid="set-item"]', { timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);

    // C5: Edit, × on the long file name; the Removed row's text breaks inside its column.
    await page.focus('[data-testid="set-edit"]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="set-drag"]', { timeout: 5000 });
    await page.locator(`[data-item="${items[1].item_id}"] [data-remove]`).click();
    await page.waitForSelector('[data-testid="set-undo"]', { timeout: 5000 });
    await settle();
    const rm = await page.evaluate(() => {
      const li = document.querySelector('[data-testid="set-item-removed"]');
      const t = li.querySelector('[class*="removedText"]');
      const b = li.querySelector('[data-testid="set-undo"]');
      const lr = li.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(t);
      const ink = range.getBoundingClientRect();
      return {
        text: t.textContent,
        textOver: t.scrollWidth - t.clientWidth,
        inkRight: ink.right,
        undoX: br.x,
        rowRight: lr.right,
        undoInRow: br.x >= lr.x - 0.5 && br.right <= lr.right + 0.5,
        docOver: document.scrollingElement.scrollWidth - innerWidth,
      };
    });
    if (rm.text !== `Removed “${LONG_FILE}”.`) f.push(`removed row reads ${JSON.stringify(rm.text)}`);
    if (rm.textOver > 1) f.push(`the long title overflows its column by ${rm.textOver}px (no break inside the word)`);
    if (rm.inkRight > rm.undoX + 0.5) f.push(`the long title runs under Undo (text ends ${rm.inkRight.toFixed(1)}, Undo starts ${rm.undoX.toFixed(1)})`);
    if (!rm.undoInRow) f.push('Undo sticks out of the Removed row');
    if (rm.docOver > 0) f.push(`with the long Removed row the page scrolls sideways by ${rm.docOver}px`);

    // C3: Undo, Done, then 200 % page zoom in read mode. Undo by keyboard: a pointer tap on Undo
    // within UNDO_REPEAT_GUARD_MS of × is held as the tail of a double tap (#798).
    await page.focus('[data-testid="set-undo"]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="set-undo"]', { state: 'detached', timeout: 5000 });
    await page.focus('[data-testid="set-edit"]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="set-drag"]', { state: 'detached', timeout: 5000 });
    const starts = await page.evaluate(() => [...document.querySelectorAll('[data-testid="set-item"] [class*="rowTitle"]')].map((t) => t.getBoundingClientRect().x));
    if (starts.length < 2 || new Set(starts).size !== 1) f.push(`names, long and short, start at ${starts}`);
    await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
    await settle();
    const word = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="set-item-state"]');
      const range = document.createRange();
      range.selectNodeContents(t);
      return { text: t.textContent, lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size, right: range.getBoundingClientRect().right, row: t.closest('li').getBoundingClientRect().right };
    });
    if (word.text !== 'Unavailable' || word.lines !== 1 || word.right > word.row) f.push(`at 200 % zoom the state is cut or runs out of its row: ${JSON.stringify(word)}`);
    const header = () => page.evaluate(() => {
      // The header's one action row (components/ui/PageKit): Play the set, Share, Edit; in Edit
      // mode Done and Rename.
      const box = document.querySelector('[data-testid="set-actions"]');
      return {
        play: box.querySelector('[data-testid="set-play"]')?.textContent ?? null,
        buttons: [...box.querySelectorAll('button')].map((b) => b.textContent),
        outside: [...box.children].filter((el) => el.getBoundingClientRect().right > innerWidth + 0.5 || el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
        lines: new Set([...box.children].map((el) => Math.round(el.getBoundingClientRect().y))).size,
        boxOver: box.scrollWidth - box.clientWidth,
        docOver: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
      };
    });
    const checkHeader = (hd, mode, buttons) => {
      if (JSON.stringify(hd.buttons) !== JSON.stringify(buttons)) f.push(`${mode}: head buttons are ${JSON.stringify(hd.buttons)}`);
      if (hd.boxOver > 1 || hd.outside.length) f.push(`${mode}: at 200 % zoom the header overflows (${hd.boxOver}px, ${JSON.stringify(hd.outside)})`);
      if (hd.lines < 2) f.push(`${mode}: at 200 % zoom the header is still on one line (expected to wrap; check is vacuous otherwise)`);
      if (hd.docOver > 0) f.push(`${mode}: at 200 % zoom the page scrolls sideways by ${hd.docOver}px`);
    };
    const hd = await header();
    if (hd.play !== 'Play the set') f.push(`the header Play reads ${JSON.stringify(hd.play)}`);
    checkHeader(hd, 'read mode', ['Share', 'Edit']);
    await page.focus('[data-testid="set-edit"]');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-remove]', { timeout: 5000 });
    const under = await page.evaluate(() => [...document.querySelectorAll('[data-testid="set-item"]')].flatMap((row) => {
      const range = document.createRange();
      range.selectNodeContents(row.querySelector('[class*="rowText"]'));
      const right = range.getBoundingClientRect().right;
      const x = row.querySelector('[data-remove]').getBoundingClientRect().x;
      return right > x + 0.5 ? [`${row.textContent}: ${right} > ${x}`] : [];
    }));
    if (under.length) f.push(`in Edit at 200 % zoom words run under ×: ${under}`);
    if (errors.length) f.push(`page errors: ${errors.join(' | ')}`);
  } finally {
    await ctx.close();
  }
  assert.deepEqual(f, []);
});

// R1 review of PR 1111: the list is one card that clips its rows (overflow: hidden, for the
// rounded corners). The keyboard focus ring of a row must still be whole (drawn inside the row),
// the row being dragged keeps the selected look (#222 + a 2px white edge) and the drop line is
// not cut on the first or last row.
test('#7 @ 390x844: a focused row shows its whole ring inside the list; the dragged row is selected; the drop line is inside the list', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/set-lists/${LIST}` && route.request().method() === 'GET')
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: LIST, name: 'JAMS', is_demo: false, items: ITEMS } }) });
    return route.fulfill({ status: 404, body: '' });
  });
  const f = [];
  try {
    await page.goto('http://gate.test/');
    await page.waitForSelector('[data-testid="set-item"]', { timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    // Keyboard focus on the first and the last playable row (Tab, so :focus-visible applies).
    for (const idx of [0, 2]) {
      await page.evaluate((i) => {
        const links = [...document.querySelectorAll('[data-testid="set-item"] :is(a, button)')]; // every Tab stop
        const target = document.querySelectorAll('[data-testid="set-item"]')[i].querySelector('a');
        const before = links[links.indexOf(target) - 1] ?? document.querySelector('[data-testid="set-edit"]');
        before.focus();
      }, idx);
      await page.keyboard.press('Tab');
      const ring = await page.evaluate((i) => {
        const a = document.querySelectorAll('[data-testid="set-item"]')[i].querySelector('a');
        const list = document.querySelector('[data-testid="set-items"]');
        const cs = getComputedStyle(a);
        const lcs = getComputedStyle(list);
        const w = parseFloat(cs.outlineWidth) || 0;
        const off = parseFloat(cs.outlineOffset) || 0;
        const r = a.getBoundingClientRect();
        const l = list.getBoundingClientRect();
        const bw = parseFloat(lcs.borderLeftWidth) || 0;
        // The ring's outer edge: the link's box grown by offset + width.
        const grow = off + w;
        return {
          focused: document.activeElement === a && a.matches(':focus-visible'),
          style: cs.outlineStyle, w, clips: lcs.overflowX !== 'visible',
          inside: r.left - grow >= l.left + bw - 0.5 && r.right + grow <= l.right - bw + 0.5 && r.top - grow >= l.top + bw - 0.5 && r.bottom + grow <= l.bottom - bw + 0.5,
        };
      }, idx);
      if (!ring.focused) f.push(`row ${idx + 1}: the row link did not take keyboard focus`);
      if (ring.style === 'none' || ring.w < 2) f.push(`row ${idx + 1}: no 2px focus ring (${ring.style} ${ring.w}px)`);
      if (!ring.clips) f.push('the list no longer clips: this check is vacuous, update it');
      if (!ring.inside) f.push(`row ${idx + 1}: the focus ring reaches outside the list, which clips it`);
    }
    // Drag the first row down by a pointer (the handle is pointer-only).
    await page.click('[data-testid="set-edit"]');
    await page.waitForSelector('[data-testid="set-drag"]');
    const hb = await page.locator('[data-testid="set-drag"]').first().boundingBox();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 + 40, { steps: 5 });
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 + 200, { steps: 8 });
    await page.waitForSelector('[data-drop]', { timeout: 5000 });
    const d = await page.evaluate(() => {
      const row = document.querySelector('[data-drag="true"]');
      const drop = document.querySelector('[data-drop]');
      const list = document.querySelector('[data-testid="set-items"]');
      const cs = getComputedStyle(row);
      const after = getComputedStyle(drop, '::after');
      const dr = drop.getBoundingClientRect();
      const l = list.getBoundingClientRect();
      const top = after.top === 'auto' ? dr.bottom - parseFloat(after.bottom) - parseFloat(after.height) : dr.top + parseFloat(after.top);
      return {
        bg: cs.backgroundColor, shadow: cs.boxShadow,
        last: drop === list.lastElementChild, where: drop.dataset.drop,
        lineTop: top, lineBottom: top + parseFloat(after.height), listTop: l.top, listBottom: l.bottom,
      };
    });
    if (d.bg !== 'rgb(34, 34, 34)') f.push(`the dragged row's fill is ${d.bg}, want #222`);
    if (!/rgb\(255, 255, 255\) 0px 0px 0px 2px inset/.test(d.shadow)) f.push(`the dragged row has no 2px white edge: ${d.shadow}`);
    if (!d.last || d.where !== 'after') f.push(`the drop target is not after the last row (${d.where}, last=${d.last}); the end-of-list check is vacuous`);
    if (d.lineTop < d.listTop || d.lineBottom > d.listBottom) f.push(`the drop line (${d.lineTop.toFixed(1)}..${d.lineBottom.toFixed(1)}) is cut by the list (${d.listTop.toFixed(1)}..${d.listBottom.toFixed(1)})`);
    await page.mouse.up();
    if (errors.length) f.push(`page errors: ${errors.join(' | ')}`);
  } finally {
    await ctx.close();
  }
  assert.deepEqual(f, []);
});

// The Share sheet stands at the bottom of the screen, so one step's button takes the place of the
// last one's: the second tap of a double tap lands on it (review R1 of #1140: a double tap on "Turn
// off link" made a new public link). Real taps at one spot, 120 and 300 ms apart.
for (const [w, h] of [[390, 844], [320, 568]]) {
  test(`Share sheet @ ${w}x${h}: a double tap or a held Enter never makes or kills a link by itself`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    for (const gap of [120, 300]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
      await ctx.addInitScript(() => {
        window.shared = 0;
        Object.defineProperty(navigator, 'share', { value: async () => { window.shared += 1; }, configurable: true });
      });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      let on = false;
      let writes = [];
      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        const method = route.request().method();
        const json = (o) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
        if (u.hostname !== 'gate.test') return route.abort();
        if (u.pathname === '/')
          return route.fulfill({ contentType: 'text/html', body:
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
        if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
        if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
        if (u.pathname === `/api/set-lists/${LIST}/share`) {
          if (method !== 'GET') { writes.push(method); on = method === 'POST'; }
          return json({ share: on ? { path: '/s/abc' } : null, full: false });
        }
        if (u.pathname === `/api/set-lists/${LIST}`) return json({ list: { id: LIST, name: 'JAMS', is_demo: false, items: ITEMS } });
        return route.fulfill({ status: 404, body: '' });
      });
      const tag = `${w}x${h} gap ${gap}`;
      const later = () => page.waitForTimeout(650); // past the guard: the next tap is one of its own
      const at = async (sel) => {
        const b = await page.locator(sel).boundingBox();
        return [b.x + b.width / 2, b.y + b.height / 2];
      };
      const twice = async (sel) => {
        const [x, y] = await at(sel);
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(gap);
        const under = await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest('[data-share]')?.dataset.share ?? null, [x, y]);
        await page.touchscreen.tap(x, y);
        await later();
        return under;
      };
      const seen = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="set-share"] button[data-share]')].map((b) => b.dataset.share).join(' '));
      try {
        await page.goto('http://gate.test/');
        await page.waitForSelector('[data-testid="set-item"]', { timeout: 30000 });
        await page.evaluate(() => document.fonts.ready);
        await twice('[data-testid="set-share-top"]');
        if (writes.length) f.push(`${tag}: a double tap on Share sent ${writes}`);
        if (!(await page.locator('[data-testid="set-share"]').isVisible())) f.push(`${tag}: a double tap on Share left the sheet closed`);
        await page.locator('[data-share="share"]').tap();
        await page.waitForSelector('[data-share="off"]', { timeout: 5000 });
        await later();
        if (writes.join() !== 'POST') f.push(`${tag}: "Create link" sent ${writes}`);

        writes = [];
        await twice('[data-share="off"]');
        if (writes.length || !on) f.push(`${tag}: a double tap on "Turn off" sent ${writes}`);
        if ((await seen()) !== 'confirm keep') f.push(`${tag}: after a double tap on "Turn off" the sheet shows "${await seen()}"`);
        await twice('[data-share="keep"]');
        if (await page.evaluate(() => window.shared)) f.push(`${tag}: a double tap on "Keep it on" opened the phone's share sheet`);
        await page.locator('[data-share="off"]').tap();
        await later();
        const under = await twice('[data-share="confirm"]');
        // The check means something only while "Create link" does take that place.
        if (under !== 'share') f.push(`${tag}: the second tap on "Turn off link" lands on ${under}, not "Create link" (this check is vacuous, update it)`);
        if (writes.join() !== 'DELETE' || on) f.push(`${tag}: a double tap on "Turn off link" sent ${writes}, want one DELETE`);
        const said = await page.locator('[data-testid="set-share-message"]').textContent();
        if (!said.startsWith('Link turned off.')) f.push(`${tag}: after it the sheet says "${said}"`);

        // The keyboard: Enter held down on Share, then on "Turn off".
        const hold = async (sel) => {
          await page.focus(sel);
          for (let i = 0; i < 4; i += 1) await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
          await later();
        };
        writes = [];
        await page.locator('[data-testid="set-share"] [data-testid="share-close"]').tap();
        await hold('[data-testid="set-share-top"]');
        if (writes.length) f.push(`${tag}: Enter held on Share sent ${writes}`);
        await page.locator('[data-share="share"]').tap();
        await page.waitForSelector('[data-share="off"]', { timeout: 5000 });
        await later();
        writes = [];
        await page.locator('[data-share="off"]').tap();
        await later();
        await hold('[data-share="confirm"]');
        if (writes.join() !== 'DELETE') f.push(`${tag}: Enter held on "Turn off link" sent ${writes}, want one DELETE`);
        if (errors.length) f.push(`${tag}: page errors: ${errors.join(' | ')}`);
      } finally {
        await ctx.close();
      }
    }
    assert.deepEqual(f, []);
  });
}

test('an empty set in Edit @ 390x844: "Delete set" stands under the page\'s next step, not beside it', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'gate.test') return route.abort();
    if (u.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname === `/api/set-lists/${LIST}`)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: LIST, name: 'JAMS', is_demo: false, items: [] } }) });
    return route.fulfill({ status: 404, body: '' });
  });
  try {
    await page.goto('http://gate.test/');
    await page.locator('[data-testid="set-edit"]').tap();
    const del = await page.locator('[data-testid="set-delete"]').boundingBox();
    const next = await page.locator('[data-testid="set-empty"] ~ :is(a, button)').first().boundingBox();
    assert.ok(del.y >= next.y + next.height + 8, `Delete set starts at ${del.y}, the button above it ends at ${next.y + next.height}`);
  } finally {
    await ctx.close();
  }
});

// "+ Add songs" opens a sheet over itself, so the second tap of a double tap lands in it. With the
// songs there already, that is on an Add (review R1 of #1142).
for (const [w, h] of [[390, 844], [320, 568]]) {
  test(`+ Add songs @ ${w}x${h}: a double tap adds nothing and leaves the sheet open; a tap of its own adds; nothing scrolls sideways`, async () => {
    assert.ok(browser && built, 'setup test did not run or failed');
    const f = [];
    let onAdd = 0;
    // A full library; one song (a short sheet: the second tap is beside it); none ("+ New song" leaves the page).
    for (const [gap, count] of [[60, 12], [250, 12], [250, 1], [250, 0]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      const posts = [];
      const songs = Array.from({ length: count }, (_, i) => ({ id: `k${i}`, title: `Library song ${i}`, status: 'done', youtube_url: `https://youtu.be/${i}`, created_at: '2026-12-01T00:00:00Z', expires_at: '2099-01-01T00:00:00Z' }));
      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        const json = (o, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
        if (u.hostname !== 'gate.test') return route.abort();
        if (u.pathname === '/')
          return route.fulfill({ contentType: 'text/html', body:
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
        if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
        if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
        if (u.pathname === '/api/library') return json({ songs, entries: [], truncated: false });
        if (u.pathname === `/api/set-lists/${LIST}/songs`) { posts.push(route.request().postDataJSON().job_id); return json({ item_id: `n${posts.length}`, added: true }, 201); }
        if (u.pathname === `/api/set-lists/${LIST}`) return json({ list: { id: LIST, name: 'JAMS', is_demo: false, items: ITEMS } });
        return route.fulfill({ status: 404, body: '' });
      });
      const tag = `${w}x${h} gap ${gap} library ${count}`;
      try {
        await page.goto('http://gate.test/');
        await page.waitForSelector('[data-testid="set-add"]', { timeout: 30000 });
        await page.evaluate(() => document.fonts.ready);
        await page.locator('[data-testid="set-add"]').scrollIntoViewIfNeeded();
        const b = await page.locator('[data-testid="set-add"]').boundingBox();
        const at = [b.x + b.width - 40, b.y + b.height / 2];
        await page.touchscreen.tap(...at);
        await page.waitForTimeout(gap);
        if (await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-add]'), at)) onAdd += 1;
        await page.touchscreen.tap(...at);
        await page.waitForTimeout(700);
        if (posts.length) f.push(`${tag}: a double tap added ${posts}`);
        if (page.url() !== 'http://gate.test/') f.push(`${tag}: a double tap went to ${page.url()}`);
        if (!(await page.locator(`[data-testid="${count ? 'set-add-list' : 'set-add-new-song'}"]`).isVisible())) f.push(`${tag}: the sheet is not open`);
        const over = await page.evaluate(() => document.scrollingElement.scrollWidth - innerWidth);
        if (over > 0) f.push(`${tag}: with the sheet open the page scrolls sideways by ${over}px`);
        if (count === 0) continue;
        await page.locator('[data-add]').first().tap();
        await page.waitForTimeout(200);
        if (posts.join() !== 'k0') f.push(`${tag}: a tap on Add sent ${posts}, want k0`);
      } finally {
        await ctx.close();
      }
    }
    process.stdout.write(`# ${w}x${h}: ${onAdd} of 4 second taps stood on an Add button\n`);
    assert.deepEqual(f, []);
  });
}
test('the three actions @ 320x568: "Play the set" has a row to itself, Share and Edit share the next in equal parts; @ 390x844 all three are on one row', async () => {
  assert.ok(browser && built, 'setup test did not run or failed');
  for (const [w, h, want] of [[320, 568, 2], [390, 844, 1]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname !== 'gate.test') return route.abort();
      if (u.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<link rel="stylesheet" href="/out.css"></head><body><div id="root"></div><script src="/out.js"></script></body></html>' });
      if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
      if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
      if (u.pathname === `/api/set-lists/${LIST}`)
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ list: { id: LIST, name: 'JAMS', is_demo: false, items: ITEMS } }) });
      return route.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('http://gate.test/');
      await page.waitForSelector('[data-testid="set-play"]', { timeout: 30000 });
      const box = (id) => page.locator(`[data-testid="${id}"]`).boundingBox();
      const [row, play, share, edit] = [await box('set-actions'), await box('set-play'), await box('set-share-top'), await box('set-edit')];
      const rows = new Set([play, share, edit].map((b) => Math.round(b.y))).size;
      assert.equal(rows, want, `${w}px: the actions stand on ${rows} row(s): ${JSON.stringify({ play, share, edit })}`);
      assert.ok(edit.x + edit.width <= w + 0.5, `${w}px: Edit ends at ${edit.x + edit.width}`);
      if (want === 2) {
        assert.ok(Math.abs(play.width - row.width) <= 1, `Play is ${play.width} wide, the row ${row.width}`);
        assert.equal(Math.round(share.y), Math.round(edit.y));
        assert.ok(share.y >= play.y + play.height, 'Share and Edit are under Play');
        assert.ok(Math.abs(share.width - edit.width) <= 1, `Share ${share.width}, Edit ${edit.width}`);
      }
    } finally {
      await ctx.close();
    }
  }
});

test('close Chromium', async () => {
  await browser?.close();
});
