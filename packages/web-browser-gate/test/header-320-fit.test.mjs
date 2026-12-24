// REAL-BROWSER GATE (#553): the site header's nav never covers the wordmark.
//
// At 320px the three phone items (Play · Songs · Sign in / Account) plus the 20px wordmark
// were wider than the bar, .sin-brand (min-width: 0) shrank under the wordmark and the first
// pill sat on it: wordmark right edge 133.6px, first pill left 114.8px (Sign in) / 104.4px
// (Account), the wordmark read "stem-loop". The fix is the `@media (max-width: 359px)` block
// in apps/web/src/styles/signed-in-nav.css that follows the "#553:" comment.
//
// WHAT IT CHECKS, in real Chromium with the real SignedInNav and the real CSS (globals.css +
// landing.css, so both the landing gutter and the app gutter are covered), signed out and
// signed in, on / and /loops (the product tag stacks under the wordmark there):
//   * at 320 and 340: the wordmark is not clipped, its box does not intersect any nav item,
//     every item is >= 44x44, and every item is inside the viewport. Run twice: in the system
//     font stack the site ships, and with a wider face (Inter, labels at 16px) that cannot fit
//     one row, to prove the wrap fallback, not just one font's metrics;
//   * at 360, 390 and 1280: every header box is IDENTICAL to the same tree rendered with the
//     #553 block cut out of the stylesheet, i.e. the fix changes nothing at 360px and wider.
//   * the product tag beside the wordmark (29C, Jon 2026-12-24): from 760px, where the full menu
//     and its current item show, it is display:none and the brand box is the wordmark alone (no
//     gap); below 760px it is unchanged: shown, stacked under the wordmark, on /loops only.
//
// It FAILS (does not skip) when Chromium, the component or the #553 block is missing.
// Measurements print with CHORD_GATE_LOG=1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const LOG = process.env.CHORD_GATE_LOG === '1';
const NAV_CSS = join(WEB, 'src/styles/signed-in-nav.css');
const MARK = '/* #553:';

const FONT_DIR = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const INTER =
  [400, 600, 700]
    .map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(data:font/woff2;base64,${readFileSync(join(FONT_DIR, `inter-latin-${w}-normal.woff2`)).toString('base64')}) format('woff2')}`)
    .join('') + '.sin-bar,.sin-bar *{font-family:GateInter,sans-serif !important}';
// A wider face than any this box or CI has (SF Pro on an iPhone SE is wider than Arial /
// Liberation Sans): Inter with the item labels at 16px. The row cannot fit, so this pass
// proves the wrap fallback (nav under the wordmark, never over it), not one font's metrics.
const WIDER = INTER + '.sin-item{font-size:16px !important}';

/** signed-in-nav.css with the #553 media block (marker comment + the @media that follows) removed. */
function withoutFix(src) {
  const at = src.indexOf(MARK);
  assert.ok(at >= 0, `the ${MARK} block is missing from signed-in-nav.css`);
  const open = src.indexOf('{', src.indexOf('@media', at));
  let depth = 0;
  let end = open;
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++;
    else if (src[end] === '}' && --depth === 0) break;
  }
  return src.slice(0, at) + src.slice(end + 1);
}

async function bundle({ strip }) {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import SignedInNav from './src/components/chrome/SignedInNav.tsx';
        import './src/app/globals.css';
        import './src/styles/landing.css';
        createRoot(document.getElementById('root')).render(
          React.createElement('div', { className: window.__landing ? 'sl-root' : '' },
            React.createElement(SignedInNav, { signedIn: window.__signed })));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'header-gate-entry.js',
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
    plugins: [
      {
        name: 'header-gate',
        setup(b) {
          b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'next-navigation', namespace: 'gate-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, () => ({ contents: 'export function usePathname() { return window.__path; }', loader: 'js' }));
          if (strip) b.onLoad({ filter: /signed-in-nav\.css$/ }, (a) => ({ contents: withoutFix(readFileSync(a.path, 'utf8')), loader: 'css' }));
        },
      },
    ],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  const css = res.outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(js && css, 'esbuild produced no JS/CSS for SignedInNav');
  return { js: js.text, css: css.text };
}

async function measure(browser, built, width, c, extraCss = '') {
  const ctx = await browser.newContext({ viewport: { width, height: 700 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.setContent(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${built.css}</style><style>${extraCss}</style></head>` +
        `<body style="margin:0"><div id="root"></div><script>window.__path=${JSON.stringify(c.path)};window.__signed=${JSON.stringify(c.signed)};window.__landing=${c.landing};</script>` +
        `<script>${built.js}</script></body></html>`,
    );
    await page.waitForSelector('.sin-item', { timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    const m = await page.evaluate(() => {
      const box = (e) => {
        const r = e.getBoundingClientRect();
        return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
      };
      const wm = document.querySelector('.sin-wordmark');
      const items = [...document.querySelectorAll('.sin-item')].filter((e) => getComputedStyle(e).display !== 'none');
      return {
        wm: box(wm),
        wmFont: getComputedStyle(wm).fontSize,
        wmPad: parseFloat(getComputedStyle(wm).paddingRight) + parseFloat(getComputedStyle(wm).paddingLeft),
        wmClipped: wm.scrollWidth > wm.clientWidth + 0.5,
        brand: box(document.querySelector('.sin-brand')),
        tag: (() => {
          const t = document.querySelector('.sin-product');
          return t ? { text: t.textContent, display: getComputedStyle(t).display, ...box(t) } : null;
        })(),
        items: items.map((e) => ({ text: e.textContent, pad: getComputedStyle(e).paddingLeft + ' ' + getComputedStyle(e).paddingRight, ...box(e) })),
        bar: box(document.querySelector('.sin-bar')),
        vw: innerWidth,
      };
    });
    assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
    return m;
  } finally {
    await ctx.close();
  }
}

const CASES = [null, true].flatMap((signed) =>
  [true, false].flatMap((landing) => ['/', '/loops'].map((path) => ({ signed, landing, path, name: `${signed ? 'signed in' : 'signed out'}, ${landing ? 'landing' : 'app'} gutter, ${path}` }))),
);
const overlaps = (a, b) => a.r > b.l + 0.5 && a.l < b.r - 0.5 && a.b > b.t + 0.5 && a.t < b.b - 0.5;

let browser;
let shipped;
let baseline;
test.before(async () => {
  browser = await chromium.launch();
  shipped = await bundle({ strip: false });
  baseline = await bundle({ strip: true });
  assert.notEqual(shipped.css, baseline.css, 'cutting the #553 block changed nothing: the gate would be vacuous');
});
test.after(async () => {
  await browser?.close();
});

for (const [font, extra] of [['system font', ''], ['wider labels', WIDER]]) {
  for (const width of [320, 340]) {
    test(`${width}px, ${font}: no nav item covers the wordmark`, async () => {
      let wrapped = 0;
      for (const c of CASES) {
        const m = await measure(browser, shipped, width, c, extra);
        if (LOG) console.log(JSON.stringify({ width, font, case: c.name, wm: m.wm, items: m.items.map((i) => [i.text, i.l, i.t, i.w, i.h]) }));
        assert.equal(m.items.length, 3, `${c.name}: expected the three phone items`);
        assert.equal(m.wmClipped, false, `${c.name}: wordmark clipped`);
        assert.ok(m.brand.w >= m.wm.w - 0.5, `${c.name}: brand ${m.brand.w}px narrower than the wordmark ${m.wm.w}px`);
        for (const it of m.items) {
          assert.ok(!overlaps(m.wm, it), `${c.name}: "${it.text}" [${it.l}..${it.r}] covers the wordmark [${m.wm.l}..${m.wm.r}]`);
          assert.ok(it.w >= 44 - 0.01 && it.h >= 44 - 0.01, `${c.name}: "${it.text}" is ${it.w}x${it.h}, under 44x44`);
          assert.ok(it.l >= -0.5 && it.r <= m.vw + 0.5, `${c.name}: "${it.text}" is off-screen`);
        }
        assert.ok(m.items.every((it) => it.t >= m.wm.t - 0.5), `${c.name}: a nav item sits above the wordmark (wrap-reverse)`);
        if (m.items.every((it) => it.t >= m.wm.b - 0.5)) wrapped++;
      }
      // Wider labels cannot fit beside the wordmark: the nav must wrap BELOW it (wrap-reverse would put it above).
      // At 320px the wider labels do not fit beside it in some cases (6 of 8 today); at 340px they all fit.
      if (font === 'wider labels' && width === 320) assert.ok(wrapped > 0, `320px, wider labels: the nav never wrapped under the wordmark (${wrapped}/${CASES.length})`);
    });
  }
}

for (const [font, extra] of [['system font', ''], ['wider labels', WIDER]]) {
  for (const width of [320, 340]) {
    test(`${width}px, ${font}: the wordmark is the same size as at 360px`, async () => {
      for (const c of CASES) {
        const ref = await measure(browser, shipped, 360, c, extra);
        const m = await measure(browser, shipped, width, c, extra);
        assert.equal(m.wmFont, ref.wmFont, `${c.name}: wordmark font-size ${m.wmFont} at ${width}px, ${ref.wmFont} at 360px`);
        assert.ok(Math.abs((m.wm.w - m.wmPad) - (ref.wm.w - ref.wmPad)) <= 0.5, `${c.name}: wordmark text box ${m.wm.w - m.wmPad}px wide at ${width}px, ${ref.wm.w - ref.wmPad}px at 360px (padding excluded: the #553 block drops the 8px right padding on purpose)`);
      }
    });
  }
}

test('system font, 320px: the bar stays one row (the trim, not the wrap fallback, does the work)', async () => {
  for (const c of CASES) {
    const m = await measure(browser, shipped, 320, c);
    assert.ok(m.items.every((it) => it.t < m.wm.b), `${c.name}: nav wrapped under the wordmark`);
    assert.ok(m.bar.h <= 66, `${c.name}: bar is ${m.bar.h}px tall`);
    // The block removes the 2px nav gap and the 2px outlined margin: the pills sit edge to edge.
    // Without this the dropped `.sin-nav { gap: 0 }` / `margin-left: 0` still fit and survived.
    for (let i = 1; i < m.items.length; i++) {
      const gap = m.items[i].l - m.items[i - 1].r;
      assert.ok(Math.abs(gap) <= 0.5, `${c.name}: "${m.items[i - 1].text}" and "${m.items[i].text}" are ${gap}px apart, expected 0 in the 320px band`);
    }
  }
});

test('the 320px band is exactly max-width 359px: 6px item padding at 359px and at 320px, the 10px phone padding at 360px', async () => {
  for (const c of CASES) {
    for (const [width, pad] of [[320, '6px 6px'], [359, '6px 6px'], [360, '10px 10px']]) {
      const m = await measure(browser, shipped, width, c);
      for (const it of m.items) assert.equal(it.pad, pad, `${c.name}: "${it.text}" padding at ${width}px`);
      assert.equal(m.wmPad, width === 360 ? 8 : 0, `${c.name}: wordmark horizontal padding at ${width}px`);
    }
  }
});

for (const width of [360, 390, 1280]) {
  test(`${width}px: the header is identical with and without the #553 block`, async () => {
    for (const c of CASES) {
      const a = await measure(browser, shipped, width, c);
      const b = await measure(browser, baseline, width, c);
      assert.deepEqual(a, b, `${c.name}: header layout changed at ${width}px`);
    }
  });
}

// 29C (Jon, 2026-12-24, "COMPUTER DESIGN - approved 'after'"): the page-name tag beside the wordmark
// is gone at computer widths and unchanged on a phone. 759/760 pin the breakpoint itself.
const TAG = { '/': 'Play along', '/loops': 'Download loops' };
for (const width of [760, 820, 899, 900, 1280, 1440]) {
  test(`${width}px: the product tag is hidden and leaves no gap beside the wordmark`, async () => {
    for (const c of CASES) {
      const m = await measure(browser, shipped, width, c);
      assert.equal(m.items.length, 5, `${c.name}: expected the full menu at ${width}px`);
      assert.ok(m.tag, `${c.name}: the tag is no longer in the markup (it must stay for the phone)`);
      assert.equal(m.tag.text, TAG[c.path], `${c.name}: tag text`);
      assert.equal(m.tag.display, 'none', `${c.name}: the tag shows at ${width}px`);
      assert.ok(Math.abs(m.brand.w - m.wm.w) <= 0.5, `${c.name}: brand ${m.brand.w}px wide, wordmark ${m.wm.w}px: a gap is left`);
      assert.ok(Math.abs(m.brand.l - m.wm.l) <= 0.5 && Math.abs(m.brand.t - m.wm.t) <= 0.5, `${c.name}: the wordmark moved inside the brand`);
      assert.ok(m.items.every((it) => it.t < m.wm.b), `${c.name}: the bar wrapped to two rows at ${width}px`);
    }
  });
}
for (const width of [320, 360, 390, 759]) {
  test(`${width}px: the phone keeps the /loops tag under the wordmark, and no tag on Play along pages`, async () => {
    for (const c of CASES) {
      const m = await measure(browser, shipped, width, c);
      assert.equal(m.items.length, 3, `${c.name}: expected the three phone items at ${width}px`);
      if (c.path === '/loops') {
        assert.equal(m.tag?.display, 'flex', `${c.name}: the /loops tag is not shown at ${width}px`);
        assert.ok(m.tag.w > 0 && m.tag.h > 0, `${c.name}: the /loops tag has no box`);
        assert.ok(m.tag.t >= m.wm.b - 0.5, `${c.name}: the /loops tag is not under the wordmark`);
      } else {
        assert.equal(m.tag?.display, 'none', `${c.name}: the Play along tag shows on a phone`);
      }
    }
  });
}
