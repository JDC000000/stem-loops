// REAL-BROWSER GATE: the home page's one demo card, and the line a returning player gets instead.
//
// The real landing page (app/(landing)/page.tsx: hero, ToolForm, HomeDemo with HomeSwitch in it) with
// the real CSS (globals.css + landing.css + landing-color.css), in real Chromium. Checks:
//   * SIGNED OUT at 320, 390, 1040 and 1280 wide: the form first, then ONE card with the vocals switch
//     and "Play the full song"; from 1040 wide the card stands beside the form, level with the H1;
//   * SIGNED IN without a last song (html.signed-in-hint): the same card, no sales text, no
//     free-account line, and nothing of them left in the accessibility tree;
//   * SIGNED IN with a last song (html.pick-up-expected): one line, "Try a demo song", under the form,
//     no card, and on a computer the held space for the last song beside the form;
//   * no sideways scroll in any of these; every control of the card is 44 px high or more;
//   * the button, a small choice and the line open the player, and Back puts focus on the same one.
// (The "Try the demo" and "Open the full song" links this file was named for are gone: 2026-12-24.)
//
// FAILS (never skips) when Chromium or the bundle is missing. Measurements print with CHORD_GATE_LOG=1.
// BROWSER_GATE_CHROME: a local Chrome binary for a box that cannot download Playwright's Chromium.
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
const LOG = process.env.CHORD_GATE_LOG === '1';

/** The real HomePage. */
async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import HomePage from './src/app/(landing)/page.tsx';
        import './src/app/globals.css';
        import './src/styles/landing.css';
        import './src/styles/landing-color.css';
        createRoot(document.getElementById('root')).render(React.createElement(HomePage));`,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'home-demo-link-entry.js',
    },
    bundle: true, write: false, outdir: 'out', format: 'iife', jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
    plugins: [{
      name: 'home-demo-link-gate',
      setup(b) {
        // The player layer is fetched on the demo's Play tap; this gate never opens it.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'next-navigation', namespace: 'gate-stub' }));
        b.onResolve({ filter: /\/DemoPlayerLayer$/ }, () => ({ path: 'demo-layer', namespace: 'gate-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, (a) => ({
          contents: a.path === 'demo-layer' ? 'export default function Layer() { return null; }' : 'export function usePathname() { return "/"; }',
          loader: 'js',
        }));
      },
    }],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  const css = res.outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(js && css, 'esbuild produced no JS/CSS for the home page');
  return { js: js.text, css: css.text };
}

async function open(built, w, h) {
  const phone = w < 760;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setContent(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<style>${built.css}</style></head><body><div id="root"></div><script>${built.js}</script></body></html>`,
  );
  await page.waitForSelector('#cta', { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  return { ctx, page, errors };
}

let browser;
let shipped;
test('Chromium launches and the real home page bundles', async () => {
  shipped = await bundle();
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
});

const layout = (page) =>
  page.evaluate(() => {
    const box = (sel) => {
      const e = document.querySelector(sel);
      if (!e || !e.checkVisibility()) return null;
      const r = e.getBoundingClientRect();
      return { l: r.left, t: r.top + scrollY, r: r.right, b: r.bottom + scrollY };
    };
    return {
      hero: box('.hero-copy'),
      tool: box('#tool'),
      card: box('.demo-card'),
      sw: box('[data-testid="home-switch"]'),
      full: box('[data-testid="home-demo-play"]'),
      line: box('[data-testid="home-demo-line"]'),
      slot: box('.pick-up-slot'),
      low: [...document.querySelectorAll('#demo button')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44 && !b.closest('.switch-toggle')).map((b) => b.textContent),
      kicker: document.querySelector('.switch-kicker').innerText.trim(),
      over: document.scrollingElement.scrollWidth - innerWidth,
    };
  });
const hint = (page, ...cls) => page.evaluate((c) => document.documentElement.classList.add(...c), cls);
const SALES = [/What you get/, /Questions/, /Start free to play your own songs/];

for (const [w, h] of [[320, 568], [390, 844], [1040, 800], [1280, 800]]) {
  test(`home @ ${w}x${h}: the form first, one demo card; signed in the same card without the sales text; with a last song one line`, async () => {
    assert.ok(browser && shipped, 'setup did not run');
    const { ctx, page, errors } = await open(shipped, w, h);
    const wide = w >= 1040;
    const checkCard = (m, who) => {
      assert.ok(m.card && m.sw && m.full, `${who}: the card with the switch and the full song`);
      assert.ok(m.sw.t >= m.card.t && m.full.t >= m.sw.b && m.full.b <= m.card.b, `${who}: switch, then the full song, inside one card`);
      assert.equal(m.line, null, `${who}: the line and the card are both shown`);
      assert.equal(m.slot, null, `${who}: an empty slot takes room`);
      if (wide) {
        assert.ok(m.card.l >= m.tool.r, `${who}: the card (left ${m.card.l}) is not beside the form (right ${m.tool.r})`);
        assert.ok(Math.abs(m.card.t - m.hero.t) <= 1, `${who}: the card starts at ${m.card.t}, not level with the H1 (${m.hero.t})`);
        assert.ok(m.tool.t - m.hero.b <= 32, `${who}: a hole of ${m.tool.t - m.hero.b}px between the lead and the form`);
      } else {
        assert.ok(m.card.t >= m.tool.b, `${who}: on one column the card is under the form`);
        assert.ok(m.card.t - m.tool.b <= 32, `${who}: a hole of ${m.card.t - m.tool.b}px between the form and the card`);
      }
      assert.deepEqual(m.low, [], `${who}: controls under 44 px`);
      assert.ok(m.over <= 0, `${who}: the page scrolls sideways by ${m.over}px`);
    };
    try {
      const out = await layout(page);
      const outTree = await page.locator('body').ariaSnapshot();
      if (LOG) console.log(`${w}x${h} signed out`, JSON.stringify(out));
      checkCard(out, 'signed out');
      assert.match(out.kicker, /^Try it · no account needed$/i);
      for (const words of SALES) assert.match(outTree, words, `signed out: ${words} is missing`);

      await hint(page, 'signed-in-hint');
      const m = await layout(page);
      const tree = await page.locator('body').ariaSnapshot();
      if (LOG) console.log(`${w}x${h} signed in`, JSON.stringify(m));
      checkCard(m, 'signed in');
      assert.match(m.kicker, /^Demo song$/i);
      for (const words of [...SALES, /No account needed/i]) assert.doesNotMatch(tree, words, `signed in: ${words} is still there for a screen reader`);
      assert.match(tree, /Play the full song/, 'sanity: the accessibility snapshot has the demo card');

      await hint(page, 'pick-up-expected');
      const k = await layout(page);
      const lastTree = await page.locator('body').ariaSnapshot();
      if (LOG) console.log(`${w}x${h} last song`, JSON.stringify(k));
      assert.equal(k.card, null, 'with a last song the card is still shown');
      assert.ok(k.line && k.line.b - k.line.t >= 44 && k.line.b - k.line.t < 60, 'one line, 44 px to tap');
      assert.ok(k.line.t >= k.tool.b && k.line.t - k.tool.b <= 32 && Math.abs(k.line.l - k.tool.l) <= 1, 'the line stands right under the form');
      assert.ok(k.slot, 'the space for the last song is held');
      if (wide) assert.ok(k.slot.l >= k.tool.r && Math.abs(k.slot.t - k.hero.t) <= 1, 'the last song stands beside the form');
      else assert.ok(k.slot.t >= k.hero.b && k.slot.b <= k.tool.t, 'the last song stands above the form');
      assert.match(lastTree, /button "Try a demo song"/);
      assert.doesNotMatch(lastTree, /Lucky Ticket|Vocals on|Play the full song/, 'the hidden card is read out');
      assert.ok(k.over <= 0, `the page scrolls sideways by ${k.over}px`);
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
}

/** The real home page at a real origin, so GET /api/demos answers (the player layer is stubbed). */
async function openServed(built, w, h, { failSlow = false, slowMs = 0, motion = 'reduce', hash = '' } = {}) {
  const phone = w < 760;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: phone, hasTouch: phone, reducedMotion: motion });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', (route) => {
    if (route.request().url().endsWith('/api/demos')) {
      // A slow network that then drops: Play stays disabled for a few frames.
      if (failSlow) return new Promise((r) => setTimeout(r, 600)).then(() => route.abort());
      return new Promise((r) => setTimeout(r, slowMs)).then(() => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) }));
    }
    return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<style>${built.css}</style></head><body><div id="root"></div><script>${built.js}</script></body></html>`,
    });
  });
  await page.goto(`http://gate.test/${hash}`);
  await page.waitForSelector('#cta', { timeout: 30000 });
  return { ctx, page, errors };
}
const focused = (page) => page.evaluate(() => document.activeElement?.dataset?.testid ?? document.activeElement?.tagName);
const onScreen = (page, id) => page.evaluate((t) => {
  const b = document.querySelector(`[data-testid="${t}"]`).getBoundingClientRect();
  return b.top >= 0 && b.bottom <= innerHeight;
}, id);

for (const [w, h] of [[320, 568], [390, 844], [1180, 820]]) {
  for (const id of ['home-demo-play', 'home-demo-song-offline', 'home-demo-line']) {
    test(`${id} @ ${w}x${h}: opens the player; the browser's Back closes it, focus is back on it, on screen; the URL is left alone`, async () => {
      assert.ok(shipped, 'home page bundle (first test) failed');
      const { ctx, page, errors } = await openServed(shipped, w, h);
      try {
        if (id === 'home-demo-line') await hint(page, 'signed-in-hint', 'pick-up-expected');
        await page.click(`[data-testid="${id}"]`);
        await page.waitForSelector('#demo[data-demo-state="open"]');
        assert.equal(new URL(page.url()).hash, '');
        await page.goBack();
        await page.waitForSelector('#demo[data-demo-state="poster"]');
        await page.waitForTimeout(100);
        assert.equal(await focused(page), id);
        assert.ok(await onScreen(page, id), 'the button is on screen');
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    });
  }
}

test('an old /#demo link: the card is there to jump to; the player opens, Back closes it, focus is back on the button and the page has not moved', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page, errors } = await openServed(shipped, 390, 844, { hash: '#demo' });
  try {
    await page.evaluate(() => document.querySelector(location.hash).scrollIntoView());
    await page.click('[data-testid="home-demo-play"]');
    await page.waitForSelector('#demo[data-demo-state="open"]');
    const before = await page.evaluate(() => scrollY);
    assert.equal(new URL(page.url()).hash, '');
    await page.goBack();
    await page.waitForSelector('#demo[data-demo-state="poster"]');
    await page.waitForTimeout(100);
    assert.equal(await focused(page), 'home-demo-play');
    assert.equal(await page.evaluate(() => scrollY), before);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

for (const when of ['opening', 'open']) {
  test(`the held space closes while the demo is ${when}: the line is gone, and Back puts focus on the card's full-song button`, async () => {
    assert.ok(shipped, 'home page bundle (first test) failed');
    const { ctx, page } = await openServed(shipped, 390, 844, { slowMs: 600 });
    try {
      await hint(page, 'signed-in-hint', 'pick-up-expected');
      await page.click('[data-testid="home-demo-line"]');
      await page.waitForSelector(`#demo[data-demo-state="${when}"]`);
      await page.evaluate(() => document.documentElement.classList.remove('pick-up-expected'));
      await page.waitForSelector('#demo[data-demo-state="open"]');
      await page.goBack();
      await page.waitForSelector('#demo[data-demo-state="poster"]');
      await page.waitForTimeout(100);
      assert.equal(await focused(page), 'home-demo-play');
    } finally {
      await ctx.close();
    }
  });
}

for (const [w, h] of [[320, 568], [390, 844]]) {
  for (const id of ['home-demo-play', 'home-demo-line']) {
    test(`a slow load that fails (${id} @ ${w}x${h}): the error and the button are both on screen, and focus is on the button again, not the body`, async () => {
      assert.ok(shipped, 'home page bundle (first test) failed');
      const { ctx, page } = await openServed(shipped, w, h, { failSlow: true });
      try {
        if (id === 'home-demo-line') await hint(page, 'signed-in-hint', 'pick-up-expected');
        // The button at the very bottom of the screen: the message under the card starts off screen.
        await page.evaluate((t) => document.querySelector(`[data-testid="${t}"]`).scrollIntoView({ block: 'end' }), id);
        await page.click(`[data-testid="${id}"]`);
        await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
        await page.waitForTimeout(100);
        assert.equal(await focused(page), id);
        assert.ok(await onScreen(page, id), 'the button is on screen');
        assert.ok(await onScreen(page, 'home-demo-error'), 'the error is on screen');
      } finally {
        await ctx.close();
      }
    });
  }
}

test('a slow load that fails, without reduced motion, after the visitor scrolled away: focus returns to Play without moving the page', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page } = await openServed(shipped, 390, 844, { failSlow: true, motion: 'no-preference' });
  try {
    await page.evaluate(() => window.scrollTo(0, 300));
    await page.click('[data-testid="home-demo-play"]');
    await page.evaluate(() => window.scrollTo(0, 0));
    const before = await page.evaluate(() => scrollY);
    await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
    await page.waitForTimeout(400);
    assert.equal(await focused(page), 'home-demo-play');
    assert.equal(await page.evaluate(() => scrollY), before, 'the page stays where the visitor put it');
  } finally {
    await ctx.close();
  }
});

test('an old /#demo link, without reduced motion, and a load that fails: the error is on screen', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  for (const [w, h] of [[320, 568], [390, 844]]) {
    const { ctx, page } = await openServed(shipped, w, h, { failSlow: true, motion: 'no-preference', hash: '#demo' });
    try {
      // The button at the very bottom of the screen: the message under the card starts off screen.
      await page.evaluate(() => document.querySelector('[data-testid="home-demo-play"]').scrollIntoView({ block: 'end', behavior: 'instant' }));
      await page.click('[data-testid="home-demo-play"]');
      await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
      await page.waitForTimeout(600);
      assert.ok(await onScreen(page, 'home-demo-error'), `${w}x${h}: the error is on screen`);
    } finally {
      await ctx.close();
    }
  }
});

test('a slow load that fails while the visitor has moved focus elsewhere: focus stays where they put it', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page } = await openServed(shipped, 390, 844, { failSlow: true });
  try {
    await page.click('[data-testid="home-demo-play"]');
    await page.focus('#cta');
    await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'cta');
  } finally {
    await ctx.close();
  }
});

test('teardown', async () => {
  await browser?.close();
});
