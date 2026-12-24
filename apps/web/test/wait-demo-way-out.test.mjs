// WaitDemo driven in a DOM (1136 R1 step 3): the way out of the demo while the song is being made.
// The bar covers the demo player's own back arrow, and an installed iOS app has no browser Back, so
// the waiting bar has a quiet "Back" that closes the demo the way the player's back does and gives the
// focus to "Play a demo song". Harness: the one in test/wait-demo-flow.test.mjs.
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
const dir = mkdtempSync(join(WEB, 'node_modules/.cache', 'wait-demo-way-out-'));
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
const { WaitDemo, WAIT_BAR_BACK, WAIT_BAR_BACK_LABEL } = await import(pathToFileURL(join(dir, 'WaitDemo.mjs')).href);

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
const BACK = '[data-testid="wait-bar-back"]';

test('the waiting bar has a quiet "Back" that says where it goes', async () => {
  await drive(ok, { kind: 'waiting', pct: 40 }, async ({ dom, click }) => {
    await click(PLAY);
    const back = dom.find(BACK);
    assert.ok(back, 'no Back in the waiting bar');
    assert.equal(back.tagName, 'BUTTON');
    assert.equal(back.getAttribute('type'), 'button');
    assert.equal(back.getAttribute('aria-label'), WAIT_BAR_BACK_LABEL);
    assert.equal(WAIT_BAR_BACK_LABEL, 'Back to the waiting page');
    assert.equal(back.textContent, WAIT_BAR_BACK);
    assert.equal(WAIT_BAR_BACK, 'Back');
    assert.match(back.className, /\bquiet\b/, 'Back is not the quiet style');
    assert.doesNotMatch(back.className, /\bprimary\b/, 'Back is a primary button');
    assert.equal(dom.find(GO), null, 'a second button in the waiting bar');
    await click(BACK); // closed again, so the browser Back is not left armed
  });
});

test('"Back" closes the demo the way the player back does and gives the focus to "Play a demo song"', async () => {
  await drive(ok, { kind: 'waiting', pct: 40 }, async ({ dom, changes, click }) => {
    await click(PLAY);
    assert.ok(dom.find('[data-testid="layer"]'), 'setup: the demo did not open');
    assert.equal(typeof globalThis.__back, 'function', 'setup: the browser Back is not armed');
    await click(BACK);
    assert.equal(dom.find('[data-testid="layer"]'), null, 'the demo is still open');
    assert.deepEqual(changes, [true, false], 'the page was not told the demo closed');
    assert.equal(globalThis.__back, null, 'the browser Back is still armed for a closed demo');
    assert.ok(dom.window.document.activeElement === dom.find(PLAY), 'focus not on Play');
  });
});

test('the ready, failed and trouble bars have no "Back": their own button closes the demo', async () => {
  for (const state of [{ kind: 'ready' }, { kind: 'failed' }, { kind: 'trouble' }]) {
    await drive(ok, state, async ({ dom, changes, click }) => {
      await click(PLAY);
      assert.equal(dom.find(BACK), null, `${state.kind}: a Back beside the bar's own button`);
      await click(GO);
      assert.equal(dom.find('[data-testid="layer"]'), null, `${state.kind}: the demo is still open`);
      assert.deepEqual(changes, [true, false]);
    });
  }
});

test('a demo that fails to load leaves the focus on "Play a demo song", and "Back" stays in the tab order', async () => {
  await drive(() => ({ mod: Promise.reject(new Error('x')), demos: Promise.resolve([]) }), { kind: 'waiting', pct: 40 }, async ({ dom, changes, click }) => {
    await click(PLAY); assert.deepEqual(changes, [true, false]);
    assert.ok(dom.window.document.activeElement === dom.find(PLAY), 'the focus left the button that failed');
  });
  await drive(ok, { kind: 'waiting', pct: 40 }, async ({ dom, click }) => {
    await click(PLAY);
    assert.equal(dom.find(BACK).getAttribute('tabindex'), null); assert.equal(dom.find(BACK).disabled, false);
    await click(BACK);
  });
});
