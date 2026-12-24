// The bar over the waiting page's demo (WaitDemo.tsx WaitBar), RENDERED.
//
// 29B, design jury round 1 on 30B's package E: once the person's own song is ready the bar NAMES
// it (its title, or no name line at all when there is none, never "YouTube song" or a host), and
// its "Play it" is the screen's green primary button. While the song is being made the bar has only a
// quiet "Back" (1136 R1: the way out of the demo), and a failed song's "See why" stays the plain white pill: the green belongs to the one
// thing to do, and only "Play it" is that.
//
// HARNESS: the repo idiom (test/job-page-render.test.mjs): transpile the real WaitDemo.tsx into
// node_modules/.cache, point its imports at stubs, render with react-dom/server. The CSS module is
// stubbed so each class reads as its own name, so `styles.primary` shows up as "primary".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'wait-demo-bar-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};

const stubs = {
  '@/lib/demo-catalog': put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts'))),
  '@/lib/analytics': put('analytics.mjs', 'export const trackEvent = () => {};'),
  '@/components/landing/demo-loader': put(
    'demo-loader.mjs',
    `export const DEMO_ERROR = 'x'; export const pickDemoJob = () => null; export const warmUp = () => ({});`,
  ),
  '@/lib/ui/back-to-close': put('back-to-close.mjs', 'export const useBackToClose = () => {};'),
  './WaitDemo.module.css': put('styles.mjs', 'export default new Proxy({}, { get: (_, k) => String(k) });'),
};
let js = toJs(read('src/components/play/WaitDemo.tsx'));
for (const [spec, to] of Object.entries(stubs)) js = js.split(`from '${spec}'`).join(`from '${to}'`).split(`from "${spec}"`).join(`from "${to}"`);
writeFileSync(join(dir, 'WaitDemo.mjs'), js);

const UNRESOLVED = [...js.matchAll(/from ['"]([^'"]+)['"]/g)]
  .map((m) => m[1])
  .filter((s) => !s.startsWith('./') && s !== 'react' && s !== 'react/jsx-runtime');

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const W = await import(pathToFileURL(join(dir, 'WaitDemo.mjs')).href);

const bar = (state, songName) => renderToStaticMarkup(React.createElement(W.WaitBar, { state, songName, onGo: () => {} }));
const goButton = (html) => html.match(/<button [^>]*data-testid="wait-bar-go"[^>]*>/)?.[0] ?? null;
const nameLine = (html) => html.match(/<span [^>]*data-testid="wait-bar-name"[^>]*>([^<]*)<\/span>/)?.[1] ?? null;

test('every import WaitDemo has is stubbed, so the gates below run', () => {
  assert.deepEqual(UNRESOLVED, []);
});

test('29B: the ready bar says "Your song is ready" and names the song on its own line', () => {
  const html = bar({ kind: 'ready' }, 'Lucky Ticket');
  assert.match(html, /data-state="ready"/);
  assert.match(html, />Your song is ready</);
  assert.equal(nameLine(html), 'Lucky Ticket');
  // Inside the live region, so the name is heard with the words, not on a later change.
  const status = html.match(/<span [^>]*role="status"[^>]*>([\s\S]*?)<\/span><button/)?.[1] ?? '';
  assert.match(status, /Lucky Ticket/, 'the name is in the role="status" region');
});

test('29B: with no name yet the ready bar has no name line and still reads well', () => {
  for (const none of [null, '']) {
    const html = bar({ kind: 'ready' }, none);
    assert.equal(nameLine(html), null, `no empty name line (${JSON.stringify(none)})`);
    assert.match(html, />Your song is ready</);
    assert.doesNotMatch(html, /YouTube song|youtube\.com|null|undefined/);
  }
});

test('29B: "Play it" is the green primary button; "See why" on a failed song is not', () => {
  const ready = goButton(bar({ kind: 'ready' }, 'Lucky Ticket'));
  assert.ok(ready, 'the ready bar has its button');
  assert.match(bar({ kind: 'ready' }, 'x'), />Play it</);
  assert.match(ready, /class="go primary"/, '"Play it" carries .primary');
  const failed = goButton(bar({ kind: 'failed' }, 'Lucky Ticket'));
  assert.match(bar({ kind: 'failed' }, 'x'), />See why</);
  assert.match(failed, /class="go"/);
  assert.doesNotMatch(failed, /primary/, 'a failed song is not the green action');
  // And the class is what paints it green: .primary's pill is the accent, the plain pill is not.
  const css = read('src/components/play/WaitDemo.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.primary span\s*\{[^}]*background:\s*var\(--accent\)/);
  assert.match(css, /\.go span\s*\{[^}]*background:\s*var\(--text-primary\)/);
});

test('29B: a failed bar names the song too, and a waiting bar has no go button (only Back) and no name', () => {
  assert.equal(nameLine(bar({ kind: 'failed' }, 'Lucky Ticket')), 'Lucky Ticket');
  const waiting = bar({ kind: 'waiting', pct: 40 }, 'Lucky Ticket');
  assert.equal(goButton(waiting), null);
  assert.equal(nameLine(waiting), null);
  assert.match(waiting, /Getting your song ready/);
  assert.match(waiting, />40%</);
});

const backButton = (html) => html.match(/<button [^>]*data-testid="wait-bar-back"[^>]*>/)?.[0] ?? null;

test('1136 R1: the waiting bar has a quiet "Back" with a label that says where it goes; no other bar has one', () => {
  const waiting = bar({ kind: 'waiting', pct: 40 }, 'Lucky Ticket');
  const b = backButton(waiting);
  assert.ok(b, 'no Back in the waiting bar');
  assert.match(b, /aria-label="Back to the waiting page"/);
  assert.match(b, /class="go quiet"/);
  assert.match(waiting, /data-testid="wait-bar-back"[^>]*><span>Back<\/span><\/button>/);
  for (const kind of ['ready', 'failed', 'trouble']) assert.equal(backButton(bar({ kind }, 'Lucky Ticket')), null, kind);
  const css = read('src/components/play/WaitDemo.module.css');
  assert.match(css, /\.quiet span\s*\{[^}]*background:\s*none/, 'Back is filled like a primary');
});

test('1136 R1: a panel under the demo (stalled, signed out, not found) is not "Getting your song ready"', () => {
  const html = bar({ kind: 'trouble' }, 'Lucky Ticket');
  assert.doesNotMatch(html, /Getting your song ready/);
  assert.doesNotMatch(html, /%</);
  assert.match(html, /<strong class="line">Your song needs a look<\/strong>/);
  assert.match(goButton(html) ?? '', /class="go"/, '"See why" is not the plain pill');
  assert.match(html, /data-testid="wait-bar-go"[^>]*><span>See why<\/span>/);
  assert.match(html, /data-state="trouble"/);
  const css = read('src/components/play/WaitDemo.module.css');
  assert.match(css, /\.bar\[data-state='failed'\],\s*\.bar\[data-state='trouble'\]\s*\{/);
});

test('the player starts under the bar: the layer sets both variables and the player reads both', () => {
  const layer = read('src/components/landing/DemoPlayerLayer.module.css');
  const player = read('src/components/play/Player.module.css').match(/\.root\s*\{([^}]*)\}/)[1];
  for (const name of ['--player-top', '--player-safe-top']) {
    assert.match(layer, new RegExp(`${name}:`), `the layer sets ${name}`);
    assert.ok(player.includes(`var(${name},`), `the player reads ${name}`);
  }
});
