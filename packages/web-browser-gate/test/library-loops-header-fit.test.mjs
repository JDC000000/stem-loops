// REAL-BROWSER GATE: the library and /loops headers are short (design audit 2026-11-30, #1 #11 #15).
//
// Before: on /history at 390 wide the 57-word retention paragraph ran to eight lines, and the
// tools (a visible "Search your songs" label, the box, three sort pills) took ~120 px more, so
// the first song started far down the screen. /loops had ~200 words of intro before "Pick a song".
// This renders the REAL /history page and the REAL signed-in /loops view (LoopsView) with the
// real CSS in real Chromium, the APIs answered here, at 390x844 and 360x800, and checks:
//   * /history: the retention note is the one-line sentence, at most two lines tall, visible on
//     the first screen under the song list; the search box has no visible <label> but the
//     accessible name "Search your songs"; the sort is one 44px menu named "Sort songs" (its
//     label is visually hidden) with exactly Recent and A–Z, at 16px so iOS does not zoom on
//     focus (UI audit 12-23); the first song row starts within FIRST_ROW_MAX px of the heading;
//   * /loops: the intro (lede + note) is at most LOOPS_INTRO_MAX_WORDS words, still says
//     "Download what you want to keep", and "Pick a song" starts within PICK_MAX px of the heading;
//   * neither page scrolls sideways.
// It FAILS (never skips) when Chromium or a page is missing.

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

// Measured on this change (top of the first row / "Pick a song" minus top of the h1):
// /history: 418 px (390 wide) and 438 px (360) before -> 273 px after;
// /loops:   246 px (390) and 288 px (360) before -> 204 px after; intro 80 -> 45 words.
// The bars sit between, so either long version fails.
const FIRST_ROW_MAX = 330;
const PICK_MAX = 225;
const LOOPS_INTRO_MAX_WORDS = 12;

// R1 (#609): a retention line must be SEEN, not only be in the DOM. In the page: the element and
// every ancestor are rendered (display, visibility, opacity, not hidden/aria-hidden), it has a
// non-zero box, its text paints in a colour that differs from the background behind it, and it
// renders at least one line. R2: and it is on screen and not clipped (see the end of SEEN).
const SEEN = `(sel) => {
  const el = document.querySelector(sel);
  if (!el) return { ok: false, why: 'missing' };
  for (let a = el; a && a.nodeType === 1; a = a.parentElement) {
    const cs = getComputedStyle(a);
    if (cs.display === 'none') return { ok: false, why: 'display:none on <' + a.tagName.toLowerCase() + '>' };
    if (cs.visibility !== 'visible') return { ok: false, why: 'visibility ' + cs.visibility };
    if (parseFloat(cs.opacity) < 0.5) return { ok: false, why: 'opacity ' + cs.opacity };
    if (a.hidden || a.getAttribute('aria-hidden') === 'true') return { ok: false, why: 'hidden attribute' };
  }
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return { ok: false, why: 'box ' + r.width + 'x' + r.height };
  const cs = getComputedStyle(el);
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
  const lines = Math.round(r.height / lh);
  if (lines < 1) return { ok: false, why: 'lines ' + lines };
  if (parseFloat(cs.fontSize) < 10) return { ok: false, why: 'font ' + cs.fontSize };
  // R3 (#609): EVERY TEXT RUN PAINTS. For each text node in the note (so a <strong> lead counts on
  // its own), the colour that actually fills the glyphs (-webkit-text-fill-color, which follows
  // \`color\` unless set) is read WITH its alpha, multiplied by every ancestor's opacity and any
  // filter: opacity(), blended over the background behind it, and must still differ from that
  // background by >= 60 in some channel. Any other filter, any clip-path, or a clip on the way up
  // fails outright. Colours are resolved through a 1x1 canvas, so rgb(), rgba(), oklch() etc. all
  // parse the same way. The hit test after the on-screen check catches a box painted over the text.
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const texts = [];
  const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = tw.nextNode(); t; t = tw.nextNode()) if (t.data.trim()) texts.push(t);
  if (!texts.length) return { ok: false, why: 'no text' };
  for (const t of texts) {
    const p = t.parentElement;
    const tag = '<' + p.tagName.toLowerCase() + '> "' + t.data.trim().slice(0, 30) + '"';
    let alpha = 1;
    for (let a = p; a && a.nodeType === 1; a = a.parentElement) {
      const ac = getComputedStyle(a);
      if (ac.display === 'none' || ac.visibility !== 'visible') return { ok: false, why: 'not rendered: ' + tag };
      alpha *= parseFloat(ac.opacity);
      if (ac.clipPath && ac.clipPath !== 'none') return { ok: false, why: 'clip-path ' + ac.clipPath + ' on <' + a.tagName.toLowerCase() + '>' };
      if (ac.clip && ac.clip !== 'auto' && ac.position !== 'static' && ac.position !== 'relative') return { ok: false, why: 'clip ' + ac.clip + ' on <' + a.tagName.toLowerCase() + '>' };
      if (ac.filter && ac.filter !== 'none') {
        const rest = ac.filter.replace(/opacity\\(([\\d.]+)(%?)\\)/g, (_, n, pc) => { alpha *= pc ? Number(n) / 100 : Number(n); return ''; }).trim();
        if (rest) return { ok: false, why: 'filter ' + ac.filter + ' on <' + a.tagName.toLowerCase() + '>' };
      }
    }
    const pc = getComputedStyle(p);
    let bg = null;
    for (let a = p; a; a = a.parentElement) { const b = rgba(getComputedStyle(a).backgroundColor); if (b[3] > 0) { bg = b; break; } }
    if (!bg) bg = rgba(getComputedStyle(document.documentElement).backgroundColor);
    if (bg[3] === 0) bg = [255, 255, 255, 1];
    const fill = rgba(pc.webkitTextFillColor || pc.color);
    const a = fill[3] * alpha;
    const seenRgb = fill.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a));
    const diff = Math.max(...seenRgb.map((v, i) => Math.abs(v - bg[i])));
    if (diff < 60) return { ok: false, why: 'text ' + tag + ' paints ' + pc.color + ' fill ' + (pc.webkitTextFillColor || '-') + ' x alpha ' + alpha.toFixed(2) + ' on rgb(' + bg.slice(0, 3).join(', ') + ')' };
  }
  // R2 (#609): ON SCREEN and NOT CLIPPED. From the top of the page, every rendered piece of the
  // note's text must sit inside the viewport and inside every ancestor that clips (overflow other
  // than visible), and the note must not overflow its own box. This catches left:-9999px,
  // text-indent:-9999px and a few-pixel sliver with overflow:hidden.
  window.scrollTo(0, 0);
  const rng = document.createRange();
  rng.selectNodeContents(el);
  const boxes = [...rng.getClientRects()].filter((b) => b.width > 0 && b.height > 0);
  if (!boxes.length) return { ok: false, why: 'no rendered text' };
  const W = document.documentElement.clientWidth, H = innerHeight;
  for (const b of boxes)
    if (b.left < -0.5 || b.right > W + 0.5 || b.top < -0.5 || b.bottom > H + 0.5)
      return { ok: false, why: 'text off screen at ' + [b.left, b.top, b.right, b.bottom].map(Math.round).join(',') };
  for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
    const ac = getComputedStyle(a);
    if (ac.overflowX === 'visible' && ac.overflowY === 'visible') continue;
    const ar = a.getBoundingClientRect();
    for (const b of boxes)
      if (b.left < ar.left - 0.5 || b.right > ar.right + 0.5 || b.top < ar.top - 0.5 || b.bottom > ar.bottom + 0.5)
        return { ok: false, why: 'text clipped by <' + a.tagName.toLowerCase() + '>' };
  }
  // R3 (#609): NOTHING COVERS IT. R4: at points every 3 px across, and at 30/50/70 % down, every
  // rendered line of every text run, the topmost element must be the text's OWN element or one of
  // its ancestors, and inside the note. So a box laid over the text from outside, the note sent
  // behind its parent's background with z-index:-1, and a child element inside the note covering
  // all or part of a line (it hit-tests as itself, which does not contain the text) all fail.
  // pointer-events:none is overridden for the probe, so a cover cannot hide from the hit test.
  const pe = document.createElement('style');
  pe.textContent = '*, *::before, *::after { pointer-events: auto !important; }';
  document.head.appendChild(pe);
  try {
    for (const t of texts) {
      const tr = document.createRange();
      tr.selectNodeContents(t);
      for (const b of tr.getClientRects()) {
        if (b.width < 1 || b.height < 1) continue;
        const xs = [];
        for (let x = b.left + 1; x < b.right - 1; x += 3) xs.push(x);
        xs.push(b.right - 1);
        for (const fy of [0.3, 0.5, 0.7])
          for (const x of xs) {
            const hitEl = document.elementFromPoint(x, b.top + b.height * fy);
            if (!hitEl || !(hitEl === el || el.contains(hitEl)) || !hitEl.contains(t))
              return { ok: false, why: 'text "' + t.data.trim().slice(0, 30) + '" covered at x=' + Math.round(x - b.left) + ' of ' + Math.round(b.width) + ' by <' + (hitEl ? hitEl.tagName.toLowerCase() + (hitEl.className ? '.' + String(hitEl.className).split(' ')[0] : '') : 'nothing') + '>' };
          }
      }
    }
  } finally {
    pe.remove();
  }
  // A ::before/::after hit-tests as its own element, so a painted pseudo laid over the text is
  // checked here: none on the note or inside it may be taken out of flow with a background.
  for (const x of [el, ...el.querySelectorAll('*')])
    for (const ps of ['::before', '::after']) {
      const pcs = getComputedStyle(x, ps);
      if (pcs.content === 'none' || pcs.content === 'normal') continue;
      if ((pcs.position === 'absolute' || pcs.position === 'fixed') && rgba(pcs.backgroundColor)[3] > 0)
        return { ok: false, why: ps + ' of <' + x.tagName.toLowerCase() + '> paints over the text' };
    }
  if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
    return { ok: false, why: 'overflows its box ' + el.scrollWidth + 'x' + el.scrollHeight + ' in ' + el.clientWidth + 'x' + el.clientHeight };
  return { ok: true, lines, text: el.innerText };
}`;
async function seen(page, sel) {
  return page.evaluate(`(${SEEN})(${JSON.stringify(sel)})`);
}

async function bundle(contents) {
  const res = await esbuild.build({
    stdin: { contents, resolveDir: WEB, loader: 'js' },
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
  return { js: js.text, css: res.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '' };
}

function songs() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  // Eight: search and sort show from eight songs (LibraryList TOOLS_FROM_SONGS).
  return [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
    id: `aaaaaaaa-0000-4000-8000-00000000000${i}`,
    title: `Song ${i}`,
    youtube_url: null,
    original_filename: null,
    status: 'done',
    created_at: iso(now - i * 60e3),
    expires_at: iso(now + 22 * 3600e3),
  }));
}

async function open(browser, built, w, h, api, extra = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
  // A session cookie, so a page that reads the library only when one may exist (QA-04) still reads it.
  await ctx.addCookies([{ name: 'sb-gate-auth-token', value: 'x', domain: 'gate.test', path: '/' }]);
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
    if (u.pathname === '/api/library') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(api) });
    if (u.pathname in extra) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(extra[u.pathname]) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  return { ctx, page, errors };
}

let browser;
let history;
let loops;
test('Chromium launches and the real /history and /loops views bundle', async () => {
  history = await bundle(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import HistoryPage from './src/app/history/page.tsx';
    import './src/app/globals.css';
    createRoot(document.getElementById('root')).render(React.createElement(HistoryPage));`);
  loops = await bundle(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import LoopsView from './src/app/loops/LoopsView.tsx';
    import './src/app/globals.css';
    import './src/styles/loops-page.css';
    createRoot(document.getElementById('root')).render(React.createElement(LoopsView, { initialJobId: null, chordsShown: true }));`);
  browser = await chromium.launch();
  assert.ok(browser.isConnected());
});

for (const [w, h] of [[390, 844], [360, 800]]) {
  test(`#1 #11 /history @ ${w}x${h}: one-line note, no visible search label, Recent and A–Z, songs start high`, async () => {
    assert.ok(browser && history, 'setup test did not run or failed');
    const { ctx, page, errors } = await open(browser, history, w, h, { songs: songs(), entries: [], truncated: false });
    try {
      await page.waitForSelector('li a[href^="/jobs/"]', { timeout: 30000 });
      const box = page.getByRole('searchbox', { name: 'Search your songs', exact: true });
      assert.equal(await box.count(), 1, 'no search box named "Search your songs"');
      // R2 (#609, A5): the box is enabled, editable and filters the list as you type.
      assert.equal(await box.isEnabled(), true, 'the search box is disabled');
      assert.equal(await box.isEditable(), true, 'the search box is not editable');
      await box.fill('song 2');
      await page.waitForFunction(() => document.querySelectorAll('li a[href^="/jobs/"]').length === 1, null, { timeout: 10000 });
      await box.fill('');
      await page.waitForFunction(() => document.querySelectorAll('li a[href^="/jobs/"]').length === 8, null, { timeout: 10000 });
      const m = await page.evaluate(() => {
        const note = document.querySelector('[data-testid="history-retention-note"]');
        const cs = getComputedStyle(note);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const top = document.querySelector('h1').getBoundingClientRect().top;
        const tools = document.querySelector('[data-testid="library-tools"]');
        return {
          note: note.textContent,
          noteLines: Math.round(note.getBoundingClientRect().height / lh),
          // The only <label> is the sort menu's; its words are visually hidden (1px clip).
          labels: [...tools.querySelectorAll('label')].map((l) => {
            const span = l.querySelector('span');
            const r = span?.getBoundingClientRect();
            return { id: l.dataset.testid, text: span?.textContent ?? null, hidden: !!r && r.width <= 1 && r.height <= 1 };
          }),
          searchLabelShown: /Search your songs/.test(tools.innerText),
          placeholder: document.querySelector('[data-testid="library-search"]').placeholder,
          sorts: [...document.querySelectorAll('[data-testid="library-sort"] select option')].map((o) => o.textContent),
          sortBox: (() => {
            const sel = document.querySelector('[data-testid="library-sort"] select');
            if (!sel) return null;
            const r = sel.getBoundingClientRect();
            return { h: r.height, font: parseFloat(getComputedStyle(sel).fontSize), value: sel.value, shown: sel.selectedOptions[0]?.textContent };
          })(),
          firstRow: document.querySelector('li').getBoundingClientRect().top - top,
          docOver: document.scrollingElement.scrollWidth - innerWidth,
        };
      });
      const tag = `${w}x${h}`;
      const f = [];
      if (m.note !== 'On Free, audio is deleted after 24 hours. Download what you want to keep.') f.push(`${tag}: note reads "${m.note}"`);
      if (m.noteLines > 2) f.push(`${tag}: the note runs to ${m.noteLines} lines, want at most 2`);
      const v = await seen(page, '[data-testid="history-retention-note"]');
      if (!v.ok) f.push(`${tag}: the retention note is not visible (${v.why})`);
      if (JSON.stringify(m.labels) !== JSON.stringify([{ id: 'library-sort', text: 'Sort songs', hidden: true }])) f.push(`${tag}: the tools' labels are ${JSON.stringify(m.labels)} (want only the sort menu's, visually hidden)`);
      if (m.searchLabelShown) f.push(`${tag}: "Search your songs" is shown as text in the tools`);
      if (m.placeholder !== 'Search your songs') f.push(`${tag}: placeholder is "${m.placeholder}"`);
      if (JSON.stringify(m.sorts) !== JSON.stringify(['Recent', 'A–Z'])) f.push(`${tag}: sorts are ${JSON.stringify(m.sorts)}`);
      if (await page.getByRole('combobox', { name: 'Sort songs', exact: true }).count() !== 1) f.push(`${tag}: no sort menu named "Sort songs"`);
      if (!m.sortBox || m.sortBox.h < 44) f.push(`${tag}: the sort menu is ${m.sortBox?.h}px tall, want >= 44`);
      if (m.sortBox && m.sortBox.font < 16) f.push(`${tag}: the sort menu text is ${m.sortBox.font}px; under 16px iOS zooms the page on focus`);
      if (m.sortBox?.value !== 'recent' || m.sortBox?.shown !== 'Recent') f.push(`${tag}: the sort menu starts at ${JSON.stringify(m.sortBox)}, want Recent`);
      if (m.firstRow > FIRST_ROW_MAX) f.push(`${tag}: the first song starts ${m.firstRow.toFixed(0)}px below the heading, want <= ${FIRST_ROW_MAX}`);
      if (m.docOver > 0) f.push(`${tag}: the page scrolls sideways by ${m.docOver}px`);
      console.log(`# ${tag} /history first row at +${m.firstRow.toFixed(0)}px, note ${m.noteLines} line(s)`);
      // R4 (#609, haiku P1/P2): pinned. An opaque child INSIDE the note, laid over all or part of
      // the text, must fail SEEN. Each cover is added to the real note, probed, then removed.
      for (const [name, css] of [
        ['P2 full', 'left:0;top:0;width:100%;height:100%'],
        ['P1 left 40%', 'left:0;top:0;width:40%;height:100%'],
        // P3/P4 are placed on line 1's measured text box (LINE:from:width as fractions of it), so
        // they cover text whatever the font metrics (CI fonts differ from this box's).
        ['P3 right 12% of line 1', 'LINE:0.88:0.12'],
        ['P4 middle 6% of line 1, pointer-events:none', 'LINE:0.47:0.06:pe'],
        // P5: a band over the top 40 % of the first line only (misses its middle); P6: 2 px at
        // the right end of the first line. Both are placed from the line's measured box.
        ['P5 top band of line 1', 'BAND'],
        ['P6 right 1.5px of line 1', 'EDGE'],
        // P7: no child; the note itself is sent behind its painted parent (z-index:-1). The top
        // element is then the parent, which contains the text but is not inside the note.
        ['P7 note behind its parent', 'BEHIND'],
      ]) {
        const why = await page.evaluate(async ([SEENSRC, css]) => {
          const note = document.querySelector('[data-testid="history-retention-note"]');
          const old = note.style.position;
          note.style.position = 'relative';
          const par = note.parentElement, oldBg = par.style.background;
          if (css === 'BEHIND') { note.style.zIndex = '-1'; par.style.background = '#0d0d0d'; css = 'display:none'; }
          const s = document.createElement('span');
          s.setAttribute('aria-hidden', 'true');
          if (css === 'BAND' || css === 'EDGE' || css.startsWith('LINE:')) {
            const tr = document.createRange();
            tr.selectNodeContents(note.firstChild);
            const l1 = tr.getClientRects()[0];
            const n = note.getBoundingClientRect();
            const [, fx, fw, pe] = css.split(':');
            css = css.startsWith('LINE:')
              ? `left:${l1.left - n.left + l1.width * Number(fx)}px;width:${l1.width * Number(fw)}px;top:${l1.top - n.top}px;height:${l1.height}px` + (pe ? ';pointer-events:none' : '')
              : css === 'BAND'
              ? `left:0;width:100%;top:${l1.top - n.top}px;height:${l1.height * 0.4}px`
              : `left:${l1.right - n.left - 1.5}px;width:1.5px;top:${l1.top - n.top}px;height:${l1.height}px`;
          }
          s.style.cssText = 'position:absolute;background:#0d0d0d;' + css;
          note.appendChild(s);
          try {
            const r = (0, eval)(`(${SEENSRC})`)('[data-testid="history-retention-note"]');
            return r.ok ? null : r.why;
          } finally {
            s.remove();
            note.style.position = old;
            note.style.zIndex = '';
            par.style.background = oldBg;
          }
        }, [SEEN, css]);
        if (!why || !/covered/.test(why)) f.push(`${tag}: ${name} cover inside the note is not caught (${why ?? 'passes'})`);
      }
      const clean = await seen(page, '[data-testid="history-retention-note"]');
      if (!clean.ok) f.push(`${tag}: after the pinned covers were removed, the note is not seen (${clean.why})`);
      assert.deepEqual(errors, [], 'the page threw');
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });

  test(`#15 /loops @ ${w}x${h}: a one-sentence intro, and "Download what you want to keep" under the list`, async () => {
    assert.ok(browser && loops, 'setup test did not run or failed');
    const now = Date.now();
    const id = 'dddddddd-0000-4000-8000-00000000000d';
    const song = { id, title: 'Loop song', youtube_url: null, original_filename: null, created_at: new Date(now - 3600e3).toISOString(), expires_at: new Date(now + 20 * 3600e3).toISOString() };
    const job = { id, status: 'done', bpm: 120, musical_key: 'C major', original_filename: 'loop-song.mp3', title: 'Loop song', created_at: song.created_at, expires_at: song.expires_at,
      loops: [{ id: 'l1', stem: 'drums', start_sec: 0, end_sec: 8, cut_at: null }] };
    const { ctx, page, errors } = await open(browser, loops, w, h, { songs: [song], entries: [], truncated: false },
      { [`/api/jobs/${id}`]: job, [`/api/jobs/${id}/stems`]: { state: 'ready' } });
    try {
      await page.waitForSelector('#lp-songs-h', { timeout: 30000 });
      const m = await page.evaluate(() => {
        const top = document.querySelector('h1').getBoundingClientRect().top;
        const intro = [...document.querySelectorAll('.lp-head p')].map((p) => p.innerText).join(' ');
        return {
          intro,
          words: intro.split(/\s+/).filter(Boolean).length,
          noteUnder: document.querySelector('[data-testid="lp-window-note"]').getBoundingClientRect().top >= document.querySelector('.lp-songs').getBoundingClientRect().bottom,
          pick: document.querySelector('#lp-songs-h').getBoundingClientRect().top - top,
          docOver: document.scrollingElement.scrollWidth - innerWidth,
        };
      });
      const tag = `${w}x${h}`;
      const f = [];
      if (!/^[^.]+\.$/.test(m.intro.trim())) f.push(`${tag}: the intro is not one sentence (${m.intro})`);
      if (!m.noteUnder) f.push(`${tag}: the note with "Download what you want to keep." is not under the list`);
      if (m.words > LOOPS_INTRO_MAX_WORDS) f.push(`${tag}: the intro is ${m.words} words, want <= ${LOOPS_INTRO_MAX_WORDS}`);
      if (m.pick > PICK_MAX) f.push(`${tag}: "Pick a song" starts ${m.pick.toFixed(0)}px below the heading, want <= ${PICK_MAX}`);
      const v = await seen(page, '[data-testid="lp-window-note"]');
      if (!v.ok) f.push(`${tag}: the /loops note is not visible (${v.why})`);
      else if (!/Download what you want to keep\./.test(v.text)) f.push(`${tag}: the visible note lacks the keep line`);
      // Pick the song: the note must still be seen while its loops are on screen.
      await page.locator('[data-testid="lp-song"]').first().click();
      await page.waitForSelector('[data-testid="cut-loops"]', { timeout: 30000 });
      const after = await seen(page, '[data-testid="lp-window-note"]');
      if (!after.ok) f.push(`${tag}: with a song picked, the /loops note is not visible (${after.why})`);
      else if (!/Download what you want to keep\./.test(after.text)) f.push(`${tag}: with a song picked, the visible note lacks the keep line`);
      if (m.docOver > 0) f.push(`${tag}: the page scrolls sideways by ${m.docOver}px`);
      console.log(`# ${tag} /loops "Pick a song" at +${m.pick.toFixed(0)}px, intro ${m.words} words`);
      assert.deepEqual(errors, [], 'the page threw');
      if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
    } finally {
      await ctx.close();
    }
  });
}

test('teardown', async () => {
  if (browser) await browser.close();
});
