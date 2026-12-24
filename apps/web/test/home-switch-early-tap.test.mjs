// 29B R11: on a slow phone the home switch's Play shows about 4 s before the page's scripts run, and a
// tap in that window was lost. Now the landing's inline boot script remembers it (a class on <html>,
// lib/home-switch.ts SWITCH_EARLY_TAP_BOOT), and HomeSwitch, once mounted, starts as if tapped. If the
// browser still holds the sound back (an iPhone wants its own tap), the switch comes up paused with
// the clips loaded, never "playing" in silence.
//
// Instrument: the boot snippet run against happy-dom's document, and the REAL HomeSwitch mounted with
// a fake AudioContext and held clip fetches (as test/home-switch-dom.test.mjs). Not covered: a real
// slow network, a real iPhone's audio unlock.
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { SWITCH_EARLY_TAP_BOOT, SWITCH_EARLY_TAP_CLASS, SWITCH_FACTS } from '../src/lib/home-switch.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const graph = buildModuleGraph({ name: 'home-switch-early-tap', entries: ['components/landing/HomeSwitch.tsx'] });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { HomeSwitch } = await import(graph.url('components/landing/HomeSwitch.tsx'));

function fakeAudio(win, { unlocks = true, startMs = 0, hangs = false } = {}) {
  const made = [];
  class Param { constructor() { this.value = 1; } cancelScheduledValues() {} setValueAtTime(v) { this.value = v; } linearRampToValueAtTime(v) { this.value = v; } }
  class Ctx {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.sources = []; this.closed = false; made.push(this); }
    // `unlocks: false` is a browser that keeps the sound back without a tap of its own.
    resume() {
      // `startMs`: a real device that takes a moment to open; the context turns 'running' later.
      // `hangs`: a browser whose resume() never settles while it keeps the sound back.
      if (hangs) return new Promise(() => {});
      if (startMs) return new Promise((r) => setTimeout(() => { if (!this.closed) this.state = 'running'; r(); }, startMs));
      if (!this.closed && (unlocks || win.__inTap)) this.state = 'running';
      return Promise.resolve();
    }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve({ duration: 19.32 }); }
    createGain() { return { gain: new Param(), connect: (n) => n }; }
    get destination() { return {}; }
    createBufferSource() { const s = { connect: (g) => g, start: (at, off) => { s.started = [at, off]; } }; this.sources.push(s); return s; }
  }
  win.AudioContext = Ctx;
  return made;
}
function fakeFetch() {
  const waiting = [];
  const prev = globalThis.fetch;
  globalThis.fetch = (url) => new Promise((resolve) => waiting.push({ url, resolve }));
  return {
    waiting,
    async settle(dom) {
      await dom.act(async () => {
        for (const w of waiting.splice(0)) w.resolve({ ok: true, status: 200, arrayBuffer: async () => ({}) });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      await dom.act();
    },
    restore() { globalThis.fetch = prev; },
  };
}
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const line = (dom) => q(dom, 'home-switch-line').textContent;
const html = (dom) => dom.window.document.documentElement.classList;
const runBoot = (dom) => new dom.window.Function(SWITCH_EARLY_TAP_BOOT)();

test('boot snippet: a tap on a Play that is not ready yet is remembered; on a ready Play, or elsewhere, it is not', async () => {
  await withDom(async (dom) => {
    const d = dom.window.document;
    d.body.innerHTML = '<button data-testid="home-switch-play"><svg><path></path></svg></button><button id="other">x</button>';
    runBoot(dom);
    d.getElementById('other').click();
    assert.equal(html(dom).contains(SWITCH_EARLY_TAP_CLASS), false, 'another button');
    const play = q(dom, 'home-switch-play');
    play.setAttribute('data-ready', 'true');
    play.click();
    assert.equal(html(dom).contains(SWITCH_EARLY_TAP_CLASS), false, 'a ready Play is React\u2019s to handle');
    play.removeAttribute('data-ready');
    play.querySelector('path').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(html(dom).contains(SWITCH_EARLY_TAP_CLASS), true, 'a tap on the icon inside Play counts');
    html(dom).remove(SWITCH_EARLY_TAP_CLASS);
    d.body.innerHTML = '';
  });
});

test('the landing layout runs the boot snippet', () => {
  const src = readFileSync(join(WEB, 'src/app/(landing)/layout.tsx'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.match(src, /INLINE_BOOT\s*=[\s\S]*SWITCH_EARLY_TAP_BOOT[\s\S]*;\s*\n/);
  assert.match(src, /__html: INLINE_BOOT/);
});

test('mounted after an early tap: HomeSwitch starts loading by itself, then plays; Play is marked ready', async () => {
  await withDom(async (dom) => {
    const ctxs = fakeAudio(dom.window);
    const f = fakeFetch();
    try {
      html(dom).add(SWITCH_EARLY_TAP_CLASS);
      await dom.mount(React.createElement(HomeSwitch));
      assert.equal(html(dom).contains(SWITCH_EARLY_TAP_CLASS), false, 'the early tap is taken once');
      assert.equal(q(dom, 'home-switch-play').getAttribute('data-ready'), 'true');
      assert.equal(ctxs.length, 1, 'no second tap needed');
      assert.equal(f.waiting.length, 2);
      assert.equal(line(dom), 'Getting the band ready\u2026');
      await f.settle(dom);
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
    } finally { f.restore(); await dom.unmountAll(); delete dom.window.AudioContext; }
  });
});

test('mounted with no early tap: nothing loads until Play is tapped', async () => {
  await withDom(async (dom) => {
    const ctxs = fakeAudio(dom.window);
    const f = fakeFetch();
    try {
      await dom.mount(React.createElement(HomeSwitch));
      assert.equal(ctxs.length, 0);
      assert.equal(f.waiting.length, 0);
      assert.equal(line(dom), SWITCH_FACTS);
    } finally { f.restore(); await dom.unmountAll(); delete dom.window.AudioContext; }
  });
});

test('an early tap the browser will not let sound: comes up paused with the clips loaded, and the next tap plays at once', async () => {
  await withDom(async (dom) => {
    const ctxs = fakeAudio(dom.window, { unlocks: false });
    const f = fakeFetch();
    try {
      html(dom).add(SWITCH_EARLY_TAP_CLASS);
      await dom.mount(React.createElement(HomeSwitch));
      await f.settle(dom);
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus', 'not "Pause" over silence');
      assert.equal(line(dom), SWITCH_FACTS);
      dom.window.__inTap = true;
      await dom.act(() => { q(dom, 'home-switch-play').click(); });
      await dom.act();
      delete dom.window.__inTap;
      assert.equal(ctxs.length, 1, 'the loaded clips are reused');
      assert.equal(f.waiting.length, 0, 'nothing is fetched again');
      assert.equal(ctxs[0].state, 'running');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
    } finally { f.restore(); await dom.unmountAll(); delete dom.window.AudioContext; }
  });
});

test('a real tap on a device slow to start its sound (clips arrive first): it still plays, no second tap', async () => {
  await withDom(async (dom) => {
    const ctxs = fakeAudio(dom.window, { startMs: 30 });
    const f = fakeFetch();
    try {
      await dom.mount(React.createElement(HomeSwitch));
      await dom.act(() => { q(dom, 'home-switch-play').click(); });
      assert.equal(ctxs.length, 1);
      await f.settle(dom);
      assert.equal(ctxs[0].state, 'suspended', 'the clips came before the device opened');
      await dom.act(() => new Promise((r) => setTimeout(r, 80)));
      await dom.act();
      assert.equal(ctxs[0].state, 'running');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
    } finally { f.restore(); await dom.unmountAll(); delete dom.window.AudioContext; }
  });
});

test('an early tap where resume() never answers: after a short wait it comes up paused, not stuck loading', async () => {
  await withDom(async (dom) => {
    fakeAudio(dom.window, { hangs: true });
    const f = fakeFetch();
    try {
      html(dom).add(SWITCH_EARLY_TAP_CLASS);
      await dom.mount(React.createElement(HomeSwitch));
      await f.settle(dom);
      await dom.act(() => new Promise((r) => setTimeout(r, 450)));
      await dom.act();
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-busy'), null, 'no longer loading');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
    } finally { f.restore(); await dom.unmountAll(); delete dom.window.AudioContext; }
  });
});
