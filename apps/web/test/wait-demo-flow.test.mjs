// WaitDemo driven in a DOM: open, cancel, fail, "Play it", focus.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (p) => ts.transpileModule(readFileSync(join(WEB, p), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
mkdirSync(join(WEB, 'node_modules/.cache'), { recursive: true });
const dir = mkdtempSync(join(WEB, 'node_modules/.cache', 'wait-demo-flow-'));
const put = (name, code) => (writeFileSync(join(dir, name), code), './' + name);
const stubs = {
  '@/lib/demo-catalog': put('catalog.mjs', toJs('src/lib/demo-catalog.ts')),
  '@/lib/analytics': put('analytics.mjs', 'export const trackEvent = () => {};'),
  '@/components/landing/demo-loader': put('loader.mjs', `export const DEMO_ERROR = 'demo-error'; export const pickDemoJob = () => 'demo-1'; export const warmUp = () => globalThis.__warm();`),
  '@/lib/ui/back-to-close': put('back.mjs', 'export const useBackToClose = (open, close) => { globalThis.__back = open ? close : null; };'),
  './WaitDemo.module.css': put('styles.mjs', 'export default new Proxy({}, { get: (_, k) => String(k) });'),
};
let js = toJs('src/components/play/WaitDemo.tsx');
for (const [spec, to] of Object.entries(stubs)) js = js.split(`from '${spec}'`).join(`from '${to}'`);
put('WaitDemo.mjs', js);
const React = (await import('react')).default;
const { WaitDemo } = await import(pathToFileURL(join(dir, 'WaitDemo.mjs')).href);

const Layer = ({ bar }) => React.createElement('div', { 'data-testid': 'layer' }, bar);
const PLAY = '[data-testid="wait-demo-play"]';
const GO = '[data-testid="wait-bar-go"]';
async function drive(warm, state, body) {
  globalThis.__warm = warm;
  globalThis.__back = null;
  await withDom(async (dom) => {
    const changes = [];
    await dom.mount(React.createElement(WaitDemo, { offer: true, state, songName: 'x', onOpenChange: (o) => changes.push(o) }));
    const click = (sel) => dom.act(async () => {
      dom.find(sel).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    await body({ dom, changes, click });
  });
}
const ok = () => ({ mod: Promise.resolve({ default: Layer }), demos: Promise.resolve([]) });

test('"Play it" closes the demo, tells the page, and gives the focus back to Play', async () => {
  await drive(ok, { kind: 'ready' }, async ({ dom, changes, click }) => {
    await click(PLAY);
    assert.ok(dom.find('[data-testid="layer"]'));
    assert.deepEqual(changes, [true]);
    await click(GO);
    assert.ok(!dom.find('[data-testid="layer"]'), 'layer still there');
    assert.deepEqual(changes, [true, false]);
    assert.ok(dom.window.document.activeElement === dom.find(PLAY), 'focus not on Play');
  });
});

test('Back while the demo loads cancels it', async () => {
  let release;
  const slow = () => ({ mod: new Promise((r) => (release = () => r({ default: Layer }))), demos: Promise.resolve([]) });
  await drive(slow, { kind: 'waiting', pct: 1 }, async ({ dom, changes, click }) => {
    await click(PLAY);
    assert.deepEqual(changes, [true], 'the page is told from the tap on');
    await dom.act(() => globalThis.__back());
    await dom.act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); });
    assert.ok(!dom.find('[data-testid="layer"]'), 'layer still there');
    assert.deepEqual(changes, [true, false]);
  });
});

test('a demo that fails to load gives the page back and says so', async () => {
  const bad = () => ({ mod: Promise.reject(new Error('x')), demos: Promise.resolve([]) });
  await drive(bad, { kind: 'waiting', pct: 1 }, async ({ dom, changes, click }) => {
    await click(PLAY);
    assert.deepEqual(changes, [true, false]);
    assert.match(dom.find('[role="alert"]').textContent, /demo-error/);
  });
});
