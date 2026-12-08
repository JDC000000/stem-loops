// Issue #733: the seek line's keyboard steps. keySeekTarget (5 s arrows, 15 s pages, Home/End) was
// unit-tested but never called, so the browser's own step (song-length dependent) applied. REAL
// Transport mounted in happy-dom, REAL keydown events on the range input. The 150 ms key-burst and
// 500 ms settle timers are captured (never slept on) and fired by the test.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withDom } from './helpers/dom.mjs';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'transport-'));
writeFileSync(join(dir, 'css.mjs'), 'export default new Proxy({}, { get: (_, k) => String(k) });');
const js = ts
  .transpileModule(readFileSync(join(WEB, 'src/components/play/Transport.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  .outputText.replace(/from ['"]\.\/Transport\.module\.css['"]/, "from './css.mjs'");
writeFileSync(join(dir, 'Transport.mjs'), js);
const T = await import(pathToFileURL(join(dir, 'Transport.mjs')).href);
const React = (await import('react')).default;

const noop = () => {};
const DUR = 100;

/** Capture the component's 150 ms / 500 ms timers; everything else passes through. */
function captureTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers = []; // { fn, delay, cleared, fired }
  globalThis.setTimeout = (fn, delay, ...rest) => {
    if (delay === 150 || delay === 500) {
      const t = { fn, delay, cleared: false, fired: false, id: { captured: timers.length } };
      timers.push(t);
      return t.id;
    }
    return realSet(fn, delay, ...rest);
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
    else realClear(id);
  };
  return {
    timers,
    live: (delay) => timers.filter((t) => t.delay === delay && !t.cleared && !t.fired),
    restore() { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; },
  };
}

async function setup(dom, props = {}) {
  const seeks = [];
  const cap = captureTimers();
  const base = { status: 'ready', positionSec: 50, durationSec: DUR, onPlay: noop, onPause: noop, onSeek: (s) => seeks.push(s) };
  const el = (p) => React.createElement(T.Transport, { ...base, ...p });
  const host = await dom.mount(el(props));
  const input = () => dom.find('[data-testid="transport-seek"]');
  const key = (k, init = {}) => dom.keydown(k, { target: input(), ...init });
  const fire = (delay) => dom.act(async () => {
    const t = cap.live(delay);
    assert.equal(t.length, 1, `harness: exactly one live ${delay} ms timer`);
    t[0].fired = true;
    t[0].fn();
  });
  return { seeks, cap, input, key, fire, rerender: (p) => dom.rerender(host, el({ ...props, ...p })) };
}

const run = (body) => withDom(async (dom) => {
  const ctx = await setup(dom, body.props);
  try { await body(ctx, dom); } finally { ctx.cap.restore(); }
});
const withProps = (props, fn) => Object.assign(fn, { props });

const STEPS = [
  ['ArrowRight', 55], ['ArrowUp', 55], ['ArrowLeft', 45], ['ArrowDown', 45],
  ['PageUp', 65], ['PageDown', 35], ['Home', 0], ['End', 100],
];
for (const [k, want] of STEPS) {
  test(`${k} from 50 shows ${want}, calls onSeek(${want}) once after the 150 ms delay`, () => run(async ({ seeks, cap, input, key, fire }) => {
    const ev = await key(k);
    assert.equal(ev.defaultPrevented, true, 'handled key is preventDefault-ed');
    assert.equal(Number(input().value), want);
    assert.match(input().getAttribute('aria-valuetext'), new RegExp(`^${Math.floor(want / 60)}:${String(want % 60).padStart(2, '0')} of 1:40$`));
    assert.deepEqual(seeks, [], 'no seek before the delay');
    assert.equal(cap.live(150).length, 1);
    await fire(150);
    assert.deepEqual(seeks, [want]);
  }));
}

test('clamps at both ends', () => run(withProps({ positionSec: 98 }, async ({ seeks, key, fire, input }) => {
  await key('ArrowRight'); await key('PageUp');
  assert.equal(Number(input().value), 100);
  await fire(150);
  assert.deepEqual(seeks, [100]);
})));
test('clamps at zero', () => run(withProps({ positionSec: 3 }, async ({ seeks, key, fire, input }) => {
  await key('ArrowLeft'); await key('PageDown');
  assert.equal(Number(input().value), 0);
  await fire(150);
  assert.deepEqual(seeks, [0]);
})));

test('a burst of 3 Right presses (one event each) gives exactly one onSeek, +15', () => run(async ({ seeks, key, fire, cap, input }) => {
  await key('ArrowRight'); await key('ArrowRight'); await key('ArrowRight');
  assert.deepEqual(seeks, []);
  assert.equal(Number(input().value), 65);
  assert.equal(cap.live(150).length, 1, 'each press restarts the one burst timer');
  assert.equal(cap.timers.filter((t) => t.delay === 150).length, 3);
  await fire(150);
  assert.deepEqual(seeks, [65]);
}));

test('3 presses before React re-renders (one act) still add up to +15', () => run(async ({ seeks, key, fire, input }, dom) => {
  await dom.act(async () => {
    for (let i = 0; i < 3; i++) {
      input().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    }
  });
  assert.equal(Number(input().value), 65);
  await fire(150);
  assert.deepEqual(seeks, [65]);
}));

const burst = (dom, input, keys) => dom.act(async () => {
  for (const k of keys) input().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
});

test('End then ArrowLeft in one burst (one act) gives duration - 5, not the unclamped end', () => run(async ({ seeks, fire, input }, dom) => {
  await burst(dom, input, ['End', 'ArrowLeft']);
  assert.equal(Number(input().value), DUR - 5);
  assert.match(input().getAttribute('aria-valuetext'), /^1:35 of 1:40$/);
  await fire(150);
  assert.deepEqual(seeks, [DUR - 5]);
}));

test('Home then ArrowRight in one burst (one act) from a non-zero position gives 5, not position + 5', () => run(async ({ seeks, fire, input }, dom) => {
  await burst(dom, input, ['Home', 'ArrowRight']);
  assert.equal(Number(input().value), 5);
  await fire(150);
  assert.deepEqual(seeks, [5]);
}));

test('the base is the pending override, not the stale position prop', () => run(async ({ seeks, key, fire, input, rerender }) => {
  await key('ArrowRight');
  await rerender({ positionSec: 10 }); // engine position moves mid-burst
  assert.equal(Number(input().value), 55, 'override still shown');
  await key('ArrowRight');
  assert.equal(Number(input().value), 60);
  await fire(150);
  assert.deepEqual(seeks, [60]);
}));

test('a press after the burst committed but before the settle timer builds on the override and survives the settle', () => run(async ({ seeks, key, fire, cap, input }) => {
  await key('ArrowRight');
  await fire(150);
  assert.equal(cap.live(500).length, 1, 'commit arms the 500 ms settle');
  await key('ArrowRight');
  assert.equal(cap.live(500).length, 0, 'the settle timer is cancelled by the new press');
  assert.equal(Number(input().value), 60);
  await fire(150);
  assert.deepEqual(seeks, [55, 60]);
}));

test('a second burst after the settle has fired starts from the position prop', () => run(async ({ seeks, key, fire, input, rerender }) => {
  await key('ArrowRight');
  await fire(150);
  await fire(500);
  await rerender({ positionSec: 20 });
  assert.equal(Number(input().value), 20);
  await key('ArrowLeft');
  await fire(150);
  assert.deepEqual(seeks, [55, 15]);
}));

for (const [what, k, init] of [
  ['Tab', 'Tab', {}], ['a letter', 'a', {}], ['Enter', 'Enter', {}],
  ['Ctrl+ArrowRight', 'ArrowRight', { ctrlKey: true }],
  ['Meta+ArrowRight', 'ArrowRight', { metaKey: true }],
  ['Alt+ArrowRight', 'ArrowRight', { altKey: true }],
  ['Ctrl+Home', 'Home', { ctrlKey: true }],
]) {
  test(`${what} is left alone: no preventDefault, no override, no timer, no seek`, () => run(async ({ seeks, key, cap, input }) => {
    const ev = await key(k, init);
    assert.equal(ev.defaultPrevented, false);
    assert.equal(Number(input().value), 50);
    assert.equal(cap.timers.length, 0);
    assert.deepEqual(seeks, []);
  }));
}

test('Space on the seek line is the window play/pause handler\'s, not the seek keys\': no override, no timer, no seek', () => run(withProps({ status: 'ready' }, async ({ seeks, input, key, cap }) => {
  await key(' ');
  assert.equal(Number(input().value), 50);
  assert.equal(cap.timers.length, 0);
  assert.deepEqual(seeks, []);
})));

test('when not seekable (loading) a seek key does nothing at all', () => run(withProps({ status: 'loading' }, async ({ seeks, key, cap, input }) => {
  const ev = await key('ArrowRight');
  assert.equal(ev.defaultPrevented, false);
  assert.equal(cap.timers.length, 0);
  assert.deepEqual(seeks, []);
  assert.equal(Number(input().value), 50);
})));

test('pointer path unchanged: change after pointerdown, ONE onSeek on pointerup, no timer', () => run(async ({ seeks, cap, input }, dom) => {
  const el = input();
  await dom.act(async () => { el.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true })); });
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  for (const v of ['20', '30']) {
    await dom.act(async () => {
      set.call(el, v);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }
  assert.deepEqual(seeks, []);
  assert.equal(Number(input().value), 30);
  assert.equal(cap.timers.length, 0, 'a drag never starts the key-burst timer');
  await dom.act(async () => { el.dispatchEvent(new dom.window.PointerEvent('pointerup', { bubbles: true })); });
  assert.deepEqual(seeks, [30]);
}));

test('the browser-step path (onChange without pointer, e.g. VoiceOver) still commits one seek after the delay', () => run(async ({ seeks, cap, input, fire }, dom) => {
  const el = input();
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await dom.act(async () => { set.call(el, '70'); el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
  assert.deepEqual(seeks, []);
  await fire(150);
  assert.deepEqual(seeks, [70]);
}));

test('a key press does not set "holding": an onChange without pointer right after it still restarts the burst timer', () => run(async ({ seeks, cap, input, key, fire }, dom) => {
  await key('ArrowRight');
  const el = input();
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await dom.act(async () => { set.call(el, '70'); el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
  assert.equal(cap.timers.filter((t) => t.delay === 150).length, 2, 'onChange took the keyboard branch');
  await fire(150);
  assert.deepEqual(seeks, [70]);
}));
