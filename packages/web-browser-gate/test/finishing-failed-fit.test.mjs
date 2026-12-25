// REAL-BROWSER GATE for "play sooner": a song that opened early and then failed keeps playing, so its
// failed box must leave the whole player usable. At 320x568 the box pushed Play and Speed off the bottom.
// Real Chromium, the real PlayerView and the real CSS (bundled as play-fit-951 does), with the words of
// every failure that can come after a song opened. It FAILS (does not skip) when Chromium is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextCss } from './next-css.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const esbuild = require('esbuild');

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(process.env.CHORD_GATE_SRC ?? join(HERE, '../../../apps/web'));
const FONTS = join(dirname(require.resolve('@fontsource/inter/package.json')), 'files');
const WEIGHTS = [400, 500, 600, 700];
const FONT_CSS =
  WEIGHTS.map((w) => `@font-face{font-family:GateInter;font-weight:${w};src:url(/font-${w}.woff2) format('woff2')}`).join('') +
  ":root{--font-sans:GateInter,sans-serif}";
const LOG = process.env.CHORD_GATE_LOG === '1';
const CHORDS = JSON.parse(readFileSync(join(WEB, 'test/fixtures/play-chords-3m33s.json'), 'utf8'));

const HEADING = 'We couldn’t finish “Lucky Ticket”';
const GIVEN_BACK = "This didn't count toward your monthly songs.";
const WORDS = {
  usual: `Something broke on our end. ${GIVEN_BACK}`,
  'no steady beat': `This song is too short or has no steady beat. Try a longer song with a clear beat. ${GIVEN_BACK}`,
  longest: "Something went wrong on our end. We've logged it — please try again. This didn't use one of your trial songs. We added a free upload to your account.",
};

async function bundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PlayerView } from './src/components/play/Player.tsx';
        import './src/app/globals.css';
        const noop = () => {};
        const o = window.__opts;
        createRoot(document.getElementById('root')).render(React.createElement(PlayerView, {
          jobId: 'finishing-gate', phase: { kind: 'ready' }, snapshot: o.snap, sections: [],
          lightAudio: true, onSpeed: noop, bpm: null, musicalKey: null, title: 'Lucky Ticket',
          finishing: { text: o.words, failed: { heading: o.heading, action: 'What you can do', onAction: () => { window.__asked = true; } } },
          onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
        }));
      `,
      resolveDir: WEB,
      loader: 'js',
      sourcefile: 'finishing-failed-entry.js',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    format: 'iife',
    jsx: 'automatic',
    tsconfig: join(WEB, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.onnx': 'empty', '.wasm': 'empty' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-sentry',
        setup(b) {
          b.onResolve({ filter: /^@sentry\/nextjs$/ }, () => ({ path: 'sentry-stub', namespace: 'gate-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'gate-stub' }, () => ({ contents: 'export function captureMessage() {}', loader: 'js' }));
        },
      },
    ],
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js'));
  assert.ok(js, 'esbuild produced no JS for PlayerView');
  return { js: js.text, css: nextCss(res) };
}

async function open(browser, built, [width, height], words) {
  const touch = width < 1024;
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const snap = {
    status: 'playing', positionSec: (CHORDS.segments[10].start_sec + CHORDS.segments[10].end_sec) / 2, durationSec: 213,
    stems: ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'].map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    loop: null, degraded: null, error: null,
  };
  await page.route('http://gate.test/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          `<link rel="stylesheet" href="/out.css"><style>${FONT_CSS}</style></head><body style="margin:0"><div id="root"></div>` +
          `<script>window.__opts=${JSON.stringify({ snap, words, heading: HEADING })};</script><script src="/out.js"></script></body></html>`,
      });
    const font = /^\/font-(\d+)\.woff2$/.exec(u.pathname);
    if (font) return route.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONTS, `inter-latin-${font[1]}-normal.woff2`)) });
    if (u.pathname === '/out.js') return route.fulfill({ contentType: 'text/javascript', body: built.js });
    if (u.pathname === '/out.css') return route.fulfill({ contentType: 'text/css', body: built.css });
    if (u.pathname.endsWith('/play-chords')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_url: '/signed.json', expires_in_sec: 60 }) });
    if (u.pathname === '/signed.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CHORDS) });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://gate.test/');
  await page.waitForSelector('[data-testid="playhead-now-name"]', { timeout: 30000 });
  await page.evaluate((ws) => Promise.all(ws.map((w) => document.fonts.load(`${w} 16px GateInter`))), WEIGHTS);
  await page.waitForTimeout(200);
  return { ctx, page, errors };
}

/** What someone playing needs: each on the screen, whole, and what a tap on its middle reaches. */
// On a computer the mixer stands beside the chords (no Mix button) and a mouse needs less than 44px.
const CONTROLS = ['transport-play', 'transport-speed', 'transport-seek', 'part-change', 'player-more', 'transport-restart', 'transport-mix', 'player-finishing-next'];
const MEASURE = (ids) => {
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  const player = q('player');
  const at = (el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height };
  };
  return {
    controls: ids.map((id) => {
      const el = q(id);
      if (!el) return { id, missing: true };
      const b = at(el);
      const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
      return { id, ...b, hit: !!hit && (el.contains(hit) || hit.contains(el)) };
    }),
    box: at(q('player-finishing')),
    words: at(q('player-finishing').querySelector('[role="alert"]')),
    wordsCut: q('player-finishing').scrollHeight > q('player-finishing').clientHeight + 1,
    said: q('player-finishing').querySelector('[role="alert"]').textContent,
    chords: at(q('player-harmony-track')),
    reading: Object.fromEntries(['playhead-now-name', 'phone-next-name', 'phone-line-current'].map((id) => [id, q(id) && at(q(id))])),
    nowPx: parseFloat(getComputedStyle(q('playhead-now-name')).fontSize),
    scroll: player.scrollHeight - player.clientHeight,
  };
};

let browser;
let built;

test('setup: bundle PlayerView and launch Chromium', async () => {
  built = await bundle();
  browser = await chromium.launch();
});

for (const vp of [[320, 568], [375, 667], [390, 844], [568, 320], [640, 360], [740, 360], [844, 390], [1280, 800]]) {
  for (const [name, words] of Object.entries(WORDS)) {
    test(`the failed box (${name}) @ ${vp.join('x')}: the whole player is on screen and can be used`, async () => {
      assert.ok(browser && built, 'setup test did not run or failed');
      const { ctx, page, errors } = await open(browser, built, vp, words);
      try {
        const m = await page.evaluate(MEASURE, vp[0] < 1024 ? CONTROLS : CONTROLS.filter((id) => id !== 'transport-mix'));
        if (LOG) console.log(vp.join('x'), name, JSON.stringify(m));
        if (process.env.CHORD_GATE_SHOTS) await page.screenshot({ path: `${process.env.CHORD_GATE_SHOTS}/${vp.join('x')}-${name.replaceAll(' ', '-')}.png` });
        const f = [];
        const whole = (b) => b.top >= -0.5 && b.left >= -0.5 && b.bottom <= vp[1] + 0.5 && b.right <= vp[0] + 0.5;
        for (const c of m.controls) {
          if (c.missing) f.push(`${c.id} is not there`);
          else if (!whole(c)) f.push(`${c.id} is cut off (${Math.round(c.top)}-${Math.round(c.bottom)} of ${vp[1]})`);
          else if (!c.hit) f.push(`something lies over ${c.id}`);
          else if (vp[0] < 1024 && (c.h < 44 || c.w < 44)) f.push(`${c.id} is ${c.w}x${c.h}, smaller than a finger`);
        }
        if (m.scroll > 0) f.push(`the player scrolls by ${m.scroll}px`);
        // The failure is said in full, and a screen reader also hears which song it was.
        if (!whole(m.words) || m.wordsCut) f.push('the words are cut');
        if (m.said !== `${HEADING} ${words}`) f.push(`the box says ${JSON.stringify(m.said)}`);
        // Someone is reading the chords: Now, Next and the row under them stay whole.
        for (const [what, b] of Object.entries(m.reading)) {
          if (!b) f.push(`${what} is not there`);
          else if (b.top < m.chords.top - 0.5 || b.bottom > m.chords.bottom + 0.5) f.push(`${what} is cut (${Math.round(b.top)}-${Math.round(b.bottom)} in ${Math.round(m.chords.top)}-${Math.round(m.chords.bottom)})`);
        }
        await page.click('[data-testid="player-finishing-next"]');
        if (!(await page.evaluate(() => window.__asked))) f.push('"What you can do" did nothing');
        if (errors.length) f.push(`page errors ${errors.join(' | ')}`);
        if (f.length) assert.fail(`GATE-FAIL ${f.length}:\n  ${f.join('\n  ')}`);
      } finally {
        await ctx.close();
      }
    });
  }
}

test('teardown', async () => {
  await browser?.close();
});
