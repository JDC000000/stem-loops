// REAL-BROWSER GATE: the home page's demo cards, and its "Open the full song" link.
//
// The real landing page (app/(landing)/page.tsx: hero, ToolForm, HomeSwitch, HomeDemo) with the
// real CSS (globals.css + landing.css + landing-color.css), in real Chromium. Checks:
//   * SIGNED OUT at 320, 390, 1040 and 1280 wide: both cards show, the switch card first, and the
//     sales text ("What you get", "Questions") is on the page;
//   * SIGNED IN (html.signed-in-hint, which the boot script sets before paint): one demo card, no
//     sales text, no free-account line, and nothing of it left in the accessibility tree; from
//     1040 wide the card is beside the form and level with the top of the hero;
//   * no sideways scroll in any of these;
//   * "Open the full song" opens the demo card's player, and focus comes back to it.
// (The "Try the demo" jump link this file was named for is gone: 2026-12-24 audit.)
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
      sw: box('[data-testid="home-switch"]'),
      demo: box('#demo'),
      kicker: document.querySelector('.demo-kicker').innerText.trim(),
      over: document.scrollingElement.scrollWidth - innerWidth,
    };
  });

for (const [w, h] of [[320, 568], [390, 844], [1040, 800], [1280, 800]]) {
  test(`home @ ${w}x${h}: signed out has the two cards and the sales text; signed in has one card and neither`, async () => {
    assert.ok(browser && shipped, 'setup did not run');
    const { ctx, page, errors } = await open(shipped, w, h);
    try {
      const out = await layout(page);
      const outTree = await page.locator('body').ariaSnapshot();
      if (LOG) console.log(`${w}x${h} signed out`, JSON.stringify(out));
      assert.ok(out.sw && out.demo, 'signed out: both demo cards are on the page');
      assert.ok(out.sw.b <= out.demo.t + 0.5, 'signed out: the switch card is above the demo card');
      assert.match(out.kicker, /^No account needed$/i);
      for (const words of [/What you get/, /Questions/, /account is free|free account/i, /Open the full song/]) assert.match(outTree, words, `signed out: ${words} is missing`);
      assert.ok(out.over <= 0, `signed out: the page scrolls sideways by ${out.over}px`);

      await page.evaluate(() => document.documentElement.classList.add('signed-in-hint'));
      const m = await layout(page);
      const tree = await page.locator('body').ariaSnapshot();
      if (LOG) console.log(`${w}x${h} signed in`, JSON.stringify(m));
      assert.equal(m.sw, null, 'signed in: the switch card is still shown');
      assert.ok(m.demo, 'signed in: the demo card is gone');
      assert.match(m.kicker, /^Demo songs$/i);
      for (const words of [/What you get/, /Questions/, /No account needed/i, /account is free|free account/i, /Open the full song/]) assert.doesNotMatch(tree, words, `signed in: ${words} is still there for a screen reader`);
      assert.match(tree, /Play the demo/, 'sanity: the accessibility snapshot has the demo card');
      if (w >= 1040) {
        assert.ok(m.demo.l >= m.tool.r, `signed in: the demo card (left ${m.demo.l}) is not beside the form (right ${m.tool.r})`);
        assert.ok(m.demo.t <= m.tool.t, `signed in: the demo card starts at ${m.demo.t}, under the top of the form (${m.tool.t}): a hole where the switch card was`);
      } else {
        assert.ok(m.demo.t >= m.tool.b, 'signed in: on one column the demo card is under the form');
      }
      assert.ok(m.over <= 0, `signed in: the page scrolls sideways by ${m.over}px`);
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
}

for (const [w, h] of [[320, 568], [390, 844]]) {
  test(`"Open the full song" @ ${w}x${h}: the card is scrolled to, and a failed load shows its error and the Play button on the first screen`, async () => {
    assert.ok(shipped, 'home page bundle (first test) failed');
    const { ctx, page, errors } = await open(shipped, w, h);
    try {
      // The page is about:blank here, so GET /api/demos fails: the error path, as on a dropped network.
      await page.click('[data-testid="home-switch-line"] a');
      await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
      const r = await page.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        return { vh: innerHeight, play: box('[data-testid="home-demo-play"]'), error: box('[data-testid="home-demo-error"]') };
      });
      if (LOG) console.log(w, h, JSON.stringify(r));
      assert.ok(r.play.top >= 0 && r.play.bottom <= r.vh, `Play on screen: ${r.play.top}..${r.play.bottom} of ${r.vh}`);
      assert.ok(r.error.top >= 0 && r.error.bottom <= r.vh, `error on screen: ${r.error.top}..${r.error.bottom} of ${r.vh}`);
      // Play was disabled while it held focus: focus is given back to it, not left on the body.
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid ?? document.activeElement?.tagName), 'home-demo-play');
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

/** The real home page at a real origin, so GET /api/demos answers (the player layer is stubbed). */
async function openServed(built, w, h, { failSlow = false, motion = 'reduce', path = '/' } = {}) {
  const phone = w < 760;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: phone, hasTouch: phone, reducedMotion: motion });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('http://gate.test/**', (route) => {
    if (route.request().url().endsWith('/api/demos')) {
      // A slow network that then drops: Play stays disabled for a few frames.
      if (failSlow) return new Promise((r) => setTimeout(r, 600)).then(() => route.abort());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<style>${built.css}</style></head><body><div id="root"></div><script>${built.js}</script></body></html>`,
    });
  });
  await page.goto(`http://gate.test${path}`);
  await page.waitForSelector('#cta', { timeout: 30000 });
  return { ctx, page, errors };
}
const focused = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a?.closest('[data-testid="home-switch-line"]') ? 'switch-link' : a?.dataset?.testid ?? a?.tagName;
});

for (const [w, h] of [[320, 568], [390, 844], [1180, 820]]) {
  test(`"Open the full song" @ ${w}x${h}: the browser's Back closes the player and focus is back on the link, on screen; the URL is left alone`, async () => {
    assert.ok(shipped, 'home page bundle (first test) failed');
    const { ctx, page, errors } = await openServed(shipped, w, h);
    try {
      await page.click('[data-testid="home-switch-line"] a');
      await page.waitForSelector('#demo[data-demo-state="open"]');
      assert.equal(new URL(page.url()).hash, '', 'no #demo in the URL');
      await page.goBack();
      await page.waitForSelector('#demo[data-demo-state="poster"]');
      await page.waitForTimeout(100);
      assert.equal(await focused(page), 'switch-link');
      const r = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="home-switch-line"] a').getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, vh: innerHeight };
      });
      assert.ok(r.top >= 0 && r.bottom <= r.vh, `link on screen: ${r.top}..${r.bottom} of ${r.vh}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
}

for (const via of ['link', 'play']) {
  test(`a slow load that fails (opened from the ${via}): focus is on "Play the demo" again, not the body`, async () => {
    assert.ok(shipped, 'home page bundle (first test) failed');
    const { ctx, page } = await openServed(shipped, 390, 844, { failSlow: true });
    try {
      await page.click(via === 'link' ? '[data-testid="home-switch-line"] a' : '[data-testid="home-demo-play"]');
      await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
      await page.waitForTimeout(100);
      assert.equal(await focused(page), 'home-demo-play');
    } finally {
      await ctx.close();
    }
  });
}

test('arriving at /#demo: "Open the full song" then Back still puts focus on the link, on screen', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page, errors } = await openServed(shipped, 390, 844, { path: '/#demo' });
  try {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('[data-testid="home-switch-line"] a');
    await page.waitForSelector('#demo[data-demo-state="open"]');
    await page.goBack();
    await page.waitForSelector('#demo[data-demo-state="poster"]');
    await page.waitForTimeout(100);
    assert.equal(await focused(page), 'switch-link');
    const r = await page.evaluate(() => {
      const b = document.querySelector('[data-testid="home-switch-line"] a').getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, vh: innerHeight };
    });
    assert.ok(r.top >= 0 && r.bottom <= r.vh, `link on screen: ${r.top}..${r.bottom} of ${r.vh}`);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('a slow load that fails, without reduced motion, after the visitor scrolled away: focus returns to Play without moving the page', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page } = await openServed(shipped, 390, 844, { failSlow: true, motion: 'no-preference' });
  try {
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

test('a slow load that fails while the visitor has moved focus elsewhere: focus stays where they put it', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page } = await openServed(shipped, 390, 844, { failSlow: true });
  try {
    await page.click('[data-testid="home-demo-play"]');
    await page.focus('.demo-song >> nth=1');
    const mine = await page.evaluate(() => document.activeElement?.textContent);
    await page.waitForSelector('[data-testid="home-demo-error"]', { timeout: 10000 });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), mine);
    assert.ok(mine && !/Play the demo/.test(mine), `focus was moved to a song button: ${mine}`);
  } finally {
    await ctx.close();
  }
});

test('signed in: the demo card opens the player, and Back puts focus on "Play the demo"', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page, errors } = await openServed(shipped, 390, 844);
  try {
    await page.evaluate(() => document.documentElement.classList.add('signed-in-hint'));
    await page.click('[data-testid="home-demo-play"]');
    await page.waitForSelector('#demo[data-demo-state="open"]');
    await page.goBack();
    await page.waitForSelector('#demo[data-demo-state="poster"]');
    await page.waitForTimeout(100);
    assert.equal(await focused(page), 'home-demo-play');
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test('teardown', async () => {
  await browser?.close();
});
