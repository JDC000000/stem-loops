// REAL-BROWSER GATE (28C PR-19, ASTRA): the home page's "Try the demo" text link.
//
// The real landing page (app/(landing)/page.tsx: hero, ToolForm, DemoLink, HomeDemo) with the real
// CSS (globals.css + landing.css), in real Chromium, at 320x568, 390x844, 1039x800 (link shown) and
// 1040x800, 1280x800 (link hidden: the demo card is already beside the form):
//   * shown: the link is ONE <a>, at least 44x44 CSS px, inside the screen, under the import form
//     (below its bottom edge, in the form's column) and above the demo card;
//   * hidden: display:none, no box, not reachable by Tab, not in the accessibility tree;
//   * it is not lime: neither its text colour nor its background is --accent;
//   * NO LAYOUT SHIFT: the form (#tool) and its lime button (#cta) have exactly the boxes they have
//     in the same page built with DemoLink rendering nothing;
//   * keyboard focus on it shows the visible focus ring (2px solid, the accent colour);
//   * a tap scrolls to the demo card, puts focus on its "Play the demo" button and sets #demo;
//   * a modified click (ctrl/cmd/shift/alt, middle button) is left to the browser: not prevented,
//     no scroll, no focus move.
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
const SHOWN = [[320, 568], [390, 844], [1039, 800]];
const HIDDEN = [[1040, 800], [1280, 800]];
const LIME = 'rgb(163, 230, 53)';

/** The real HomePage. `withoutLink` swaps DemoLink for a component that renders nothing. */
async function bundle({ withoutLink }) {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import HomePage from './src/app/(landing)/page.tsx';
        import './src/app/globals.css';
        import './src/styles/landing.css';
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
        if (withoutLink) {
          b.onLoad({ filter: /components\/landing\/DemoLink\.tsx$/ }, () => ({
            contents: 'export const DEMO_LINK_TEXT = ""; export function goToDemo() {} export function openDemo() {} export function DemoLink() { return null; }',
            loader: 'js',
          }));
        }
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

const boxes = (page) =>
  page.evaluate(() => {
    const box = (e) => {
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    };
    const links = [...document.querySelectorAll('[data-testid="home-demo-link"]')];
    const a = links[0];
    const cs = a ? getComputedStyle(a) : null;
    return {
      tool: box(document.getElementById('tool')),
      cta: box(document.getElementById('cta')),
      demo: box(document.getElementById('demo')),
      link: box(a),
      count: links.length,
      tag: a?.tagName ?? null,
      href: a?.getAttribute('href') ?? null,
      text: a?.textContent ?? null,
      color: cs?.color ?? null,
      bg: cs?.backgroundColor ?? null,
      parentBg: a ? getComputedStyle(a.parentElement).backgroundColor : null,
      display: a ? getComputedStyle(a.parentElement).display : null,
      visible: a ? a.checkVisibility() : null,
      vw: innerWidth,
    };
  });

let browser;
let shipped;
let bare;
test('Chromium launches and the real home page bundles, with and without the link', async () => {
  shipped = await bundle({ withoutLink: false });
  bare = await bundle({ withoutLink: true });
  browser = await chromium.launch(process.env.BROWSER_GATE_CHROME ? { executablePath: process.env.BROWSER_GATE_CHROME } : {});
  assert.ok(browser.isConnected());
});

const same = (a, b, what) => {
  for (const k of ['l', 't', 'w', 'h']) assert.ok(Math.abs(a[k] - b[k]) <= 0.5, `${what} moved or changed size: ${k} ${b[k]} -> ${a[k]}`);
};

for (const [w, h] of SHOWN) {
  test(`"Try the demo" @ ${w}x${h}: one 44px text link under the form, not lime, no form layout shift`, async () => {
    assert.ok(browser && shipped && bare, 'setup did not run');
    const a = await open(shipped, w, h);
    const z = await open(bare, w, h);
    try {
      const m = await boxes(a.page);
      const base = await boxes(z.page);
      if (LOG) console.log(`${w}x${h}`, JSON.stringify({ link: m.link, tool: m.tool, cta: m.cta, demo: m.demo, baseTool: base.tool, baseCta: base.cta }));
      assert.equal(m.count, 1, `expected ONE "Try the demo" link, saw ${m.count}`);
      assert.equal(m.tag, 'A', 'the demo link is not an <a>');
      assert.equal(m.href, '#demo');
      assert.equal(m.text, 'Try the demo');
      assert.ok(m.link.h >= 44 && m.link.w >= 44, `the link's touch target is ${m.link.w}x${m.link.h}, under 44x44`);
      assert.ok(m.link.l >= -0.5 && m.link.r <= m.vw + 0.5, `the link runs off the ${m.vw}px screen`);
      assert.ok(m.link.t >= m.tool.b - 0.5, `the link (top ${m.link.t}) is not under the form (bottom ${m.tool.b})`);
      assert.ok(m.link.l >= m.tool.l - 0.5 && m.link.r <= m.tool.r + 0.5, 'the link is not in the form\'s column');
      assert.ok(m.visible, 'the link is not visible');
      assert.ok(m.link.t - m.tool.b <= 16, `the link is ${m.link.t - m.tool.b}px below the form: not "by the form"`);
      assert.ok(m.link.b <= m.demo.t + 0.5, 'on a one-column page the link sits above the demo card');
      assert.notEqual(m.color, LIME, 'the link text is lime');
      assert.notEqual(m.bg, LIME, 'the link has a lime background');
      assert.notEqual(m.parentBg, LIME, 'the link sits on a lime background');
      // No layout shift: the form and its lime button are where they are without the link.
      same(m.tool, base.tool, 'the import form');
      same(m.cta, base.cta, 'the Play along button');
      assert.deepEqual(a.errors, [], 'the page threw');
    } finally {
      await a.ctx.close();
      await z.ctx.close();
    }
  });

  test(`"Try the demo" @ ${w}x${h}: keyboard focus shows the ring; a tap lands on "Play the demo"`, async () => {
    assert.ok(browser && shipped, 'setup did not run');
    const { ctx, page, errors } = await open(shipped, w, h);
    try {
      // Keyboard: Tab forward from the form's button until the link has focus.
      await page.focus('#cta');
      let on = false;
      for (let i = 0; i < 12 && !on; i++) {
        await page.keyboard.press('Tab');
        on = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'home-demo-link');
      }
      assert.ok(on, 'Tab from the form\'s button never reached the link');
      // landing.css's reduced-motion rule makes every transition 0.01ms, so the frame right after the
      // Tab can still show the start of the ring's change; read it once two frames have painted.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const ring = await page.evaluate(() => {
        const a = document.activeElement;
        const cs = getComputedStyle(a);
        return { fv: a.matches(':focus-visible'), style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), color: cs.outlineColor };
      });
      assert.ok(ring.fv, 'keyboard focus is not :focus-visible');
      assert.equal(ring.style, 'solid', `no visible focus ring (outline-style ${ring.style})`);
      assert.ok(ring.width >= 2, `the focus ring is ${ring.width}px`);
      assert.equal(ring.color, LIME, 'the focus ring is not the accent ring');

      // Tap: the page goes to the demo card and focus is on its Play button.
      await page.evaluate(() => { document.activeElement?.blur(); scrollTo(0, 0); });
      await page.click('[data-testid="home-demo-link"]');
      await page.waitForTimeout(200);
      const after = await page.evaluate(() => {
        const play = document.querySelector('[data-testid="home-demo-play"]');
        const r = play.getBoundingClientRect();
        return { focused: document.activeElement === play, top: r.top, bottom: r.bottom, vh: innerHeight, hash: location.hash };
      });
      assert.ok(after.focused, 'after the tap, focus is not on "Play the demo"');
      assert.equal(after.hash, '#demo', 'after the tap the URL does not say #demo');
      assert.ok(after.top >= 0 && after.bottom <= after.vh, `"Play the demo" is off screen after the tap (${after.top}-${after.bottom} of ${after.vh})`);
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
  test(`"Try the demo" @ ${w}x${h}: a modified click (new tab, middle button...) is left to the browser`, async () => {
    assert.ok(browser && shipped, 'setup did not run');
    const { ctx, page, errors } = await open(shipped, w, h);
    try {
      const mods = [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }];
      const seen = await page.evaluate((mods) => {
        const a = document.querySelector('[data-testid="home-demo-link"]');
        const out = [];
        for (const mod of mods) {
          scrollTo(0, 0);
          document.activeElement?.blur();
          let prevented = null;
          // Runs after React's root listener; it records the handler's choice, then stops the real
          // navigation (a new tab or window) so the page stays put for the next case.
          const spy = (e) => { prevented = e.defaultPrevented; e.preventDefault(); };
          document.addEventListener('click', spy);
          a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...mod }));
          document.removeEventListener('click', spy);
          out.push({ mod, prevented, y: scrollY, active: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName, hash: location.hash });
        }
        return out;
      }, mods);
      for (const s of seen) {
        assert.equal(s.prevented, false, `${JSON.stringify(s.mod)}: the click handler prevented the browser's default`);
        assert.equal(s.y, 0, `${JSON.stringify(s.mod)}: the page scrolled`);
        assert.notEqual(s.active, 'home-demo-play', `${JSON.stringify(s.mod)}: focus moved to "Play the demo"`);
        assert.equal(s.hash, '', `${JSON.stringify(s.mod)}: the handler changed the URL`);
      }
      assert.deepEqual(errors, [], 'the page threw');
    } finally {
      await ctx.close();
    }
  });
}

for (const [w, h] of HIDDEN) {
  test(`"Try the demo" @ ${w}x${h}: hidden (the demo card is beside the form), not focusable, no form layout shift`, async () => {
    assert.ok(browser && shipped && bare, 'setup did not run');
    const a = await open(shipped, w, h);
    const z = await open(bare, w, h);
    try {
      const m = await boxes(a.page);
      const base = await boxes(z.page);
      if (LOG) console.log(`${w}x${h}`, JSON.stringify({ link: m.link, display: m.display, tool: m.tool, cta: m.cta, demo: m.demo, baseTool: base.tool, baseCta: base.cta }));
      assert.equal(m.count, 1, 'the link should still be in the markup (shown by CSS below 1040px)');
      assert.equal(m.display, 'none', `the link's wrapper is display:${m.display}, not none`);
      assert.equal(m.visible, false, 'the link is visible');
      assert.ok(m.link.w === 0 && m.link.h === 0, `the hidden link still has a ${m.link.w}x${m.link.h} box`);
      // The demo card is beside the form: that is why the link is not needed here.
      assert.ok(m.demo.l >= m.tool.r, `the demo card (left ${m.demo.l}) is not beside the form (right ${m.tool.r})`);
      same(m.tool, base.tool, 'the import form');
      same(m.cta, base.cta, 'the Play along button');
      same(m.demo, base.demo, 'the demo card');
      // Not reachable by Tab, and not in the accessibility tree.
      await a.page.focus('#cta');
      for (let i = 0; i < 12; i++) {
        await a.page.keyboard.press('Tab');
        const id = await a.page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
        assert.notEqual(id, 'home-demo-link', `Tab reached the hidden link (step ${i + 1})`);
      }
      const tree = await a.page.locator('body').ariaSnapshot();
      assert.doesNotMatch(tree, /Try the demo/, '"Try the demo" is in the accessibility tree');
      assert.match(tree, /Play the demo/, 'sanity: the accessibility snapshot has no "Play the demo"');
      assert.equal(await a.page.getByRole('link', { name: 'Try the demo' }).count(), 0, 'a "Try the demo" link role is exposed');
      assert.deepEqual(a.errors, [], 'the page threw');
    } finally {
      await a.ctx.close();
      await z.ctx.close();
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

test('signed in, opened at 1180 and turned to 820 (the switch card is now hidden), then Back: focus is on "Play the demo", not the body', async () => {
  assert.ok(shipped, 'home page bundle (first test) failed');
  const { ctx, page, errors } = await openServed(shipped, 1180, 820);
  try {
    await page.evaluate(() => document.documentElement.classList.add('signed-in-hint'));
    await page.click('[data-testid="home-switch-line"] a');
    await page.waitForSelector('#demo[data-demo-state="open"]');
    await page.setViewportSize({ width: 820, height: 1180 });
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="home-switch"]')).display), 'none');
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
