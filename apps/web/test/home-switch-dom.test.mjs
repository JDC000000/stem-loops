// 29C home switch, behaviour (PR #1054 round 1 findings). The REAL HomeSwitch is mounted under
// happy-dom (test/helpers/dom.mjs) with a fake AudioContext and a fetch whose two clip requests
// this file resolves by hand, so "still loading" is a state held open on purpose (no sleeps).
//
// CANNOT COVER: real decoding or sound, an iPhone's silent switch (only that the session type is
// set inside the tap), or sample-accurate sync (the fake only records what was scheduled).
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { rmSync } from 'node:fs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'home-switch-dom', entries: ['components/landing/HomeSwitch.tsx', 'components/landing/HomeDemo.tsx'],
  // The demo's player is not under test here, only what opens and closes it.
  overrides: {
    'components/landing/DemoPlayerLayer.tsx': `import { createElement } from 'react';
      export default function DemoPlayerLayer(p) { return createElement('button', { 'data-testid': 'demo-layer', onClick: p.onClose }, 'Back'); }`,
  } });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { HomeSwitch } = await import(graph.url('components/landing/HomeSwitch.tsx'));
const { HomeDemo } = await import(graph.url('components/landing/HomeDemo.tsx'));
const { DEMO_OPEN_EVENT, SWITCH_CHORDS } = await import('../src/lib/home-switch.ts');

/** A fake Web Audio graph that records what the component asks of it. */
function fakeAudio(win) {
  const made = [];
  class Param {
    constructor() { this.value = 1; this.events = []; }
    cancelScheduledValues() { this.events = []; }
    setValueAtTime(v) { this.value = v; this.events.push(['set', v]); }
    linearRampToValueAtTime(v) { this.value = v; this.events.push(['ramp', v]); }
  }
  class Ctx {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.sources = []; this.gains = []; this.closed = false; made.push(this); }
    resume() { if (!this.closed) this.state = 'running'; return Promise.resolve(); }
    suspend() { this.state = 'suspended'; return Promise.resolve(); }
    close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
    decodeAudioData(buf) { return Promise.resolve({ duration: 19.32, tag: buf.tag }); }
    createGain() { const g = { gain: new Param(), connect: (n) => n }; this.gains.push(g); return g; }
    get destination() { return {}; }
    createBufferSource() {
      const s = { connect: (g) => g, start: (at, off) => { s.started = [at, off]; } };
      this.sources.push(s);
      return s;
    }
  }
  win.AudioContext = Ctx;
  return made;
}

/** fetch for the two clips: each waits until settle(ok). */
function fakeFetch() {
  const waiting = [];
  const prev = globalThis.fetch;
  globalThis.fetch = (url) => new Promise((resolve) => waiting.push({ url, resolve }));
  return {
    waiting,
    async settle(dom, ok = true) {
      await dom.act(async () => {
        for (const w of waiting.splice(0)) w.resolve({ ok, status: ok ? 200 : 404, arrayBuffer: async () => ({ tag: w.url }) });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      await dom.act();
    },
    restore() { globalThis.fetch = prev; },
  };
}

const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const line = (dom) => q(dom, 'home-switch-line').textContent;
const tap = (dom, id) => dom.act(() => { q(dom, id).click(); });
const setHidden = (dom, hidden) => dom.act(() => {
  Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
});

async function setup(dom) {
  const ctxs = fakeAudio(dom.window);
  const f = fakeFetch();
  dom.window.navigator.audioSession = { type: 'auto' };
  await dom.mount(React.createElement(HomeSwitch, { chordsShown: true }));
  return { ctxs, f };
}

test('Play: marks the audio session as playback in the tap, loads both clips, then starts both at one time past the pad', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      assert.equal(dom.window.navigator.audioSession.type, 'playback', 'silent-switch fix, inside the tap');
      assert.equal(ctxs.length, 1);
      assert.equal(line(dom).startsWith('Getting the band ready'), true);
      await tap(dom, 'home-switch-play');
      assert.equal(ctxs.length, 1, 'a second tap while loading is the same request');
      assert.deepEqual(f.waiting.map((w) => w.url).sort(), ['/audio/home-switch/lucky-ticket-chorus-full.m4a', '/audio/home-switch/lucky-ticket-chorus-no-vocals.m4a']);
      await f.settle(dom);
      const [a, b] = ctxs[0].sources;
      assert.deepEqual(a.started, b.started, 'both clips start on the same audio time');
      assert.equal(a.started[1], 0.25);
      assert.equal(a.loop && b.loop, true);
      assert.deepEqual([a.loopStart, b.loopStart], [0.25, 0.25]);
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
      assert.match(line(dom), /^Vocals on: the whole band\./);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('the switch moves the sound between the clips, before Play and while playing', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-vocals-off');
      assert.equal(q(dom, 'home-switch-vocals-off').getAttribute('aria-pressed'), 'true');
      await tap(dom, 'home-switch-play');
      await f.settle(dom);
      const level = () => ctxs[0].gains.map((g) => g.gain.value); // [full band, band without vocals]
      assert.deepEqual(level(), [0, 1], 'off before Play: only the no-vocals clip is heard');
      assert.match(line(dom), /^Vocals off/);
      await tap(dom, 'home-switch-vocals-on');
      assert.deepEqual(level(), [1, 0]);
      assert.equal(ctxs[0].gains[0].gain.events.at(-1)[0], 'ramp', 'a short ramp, never a hard cut');
      assert.equal(q(dom, 'home-switch-vocals-on').getAttribute('aria-pressed'), 'true');
      assert.match(line(dom), /^Vocals on/);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('no chord is amber at the start: a clock just before the loop starts shows the first chord, not the last', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await f.settle(dom);
      const cur = dom.find('[data-testid="home-switch-chords"] li[aria-current="true"]');
      assert.equal(cur.textContent, 'A', `first chord, not ${SWITCH_CHORDS.at(-1)[1]}`);
      ctxs[0].currentTime = 0.05 + 2.6; // into the second chord
      await dom.nextFrame();
      assert.equal(dom.find('[data-testid="home-switch-chords"] li[aria-current="true"]').textContent, 'Em7');
      assert.equal(dom.findAll('[data-testid="home-switch-chords"] li[aria-current="true"]').length, 1);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('unmounting while the clips load closes the context and never starts a loop', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await dom.unmountAll();
      assert.equal(ctxs[0].closed, true, 'closed on unmount, mid-load');
      await f.settle(dom);
      assert.equal(ctxs[0].sources.length, 0, 'no source was started after unmount');
    } finally { f.restore(); }
  });
});

test('a tab hidden while loading comes up paused; hiding while playing pauses', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await setHidden(dom, true);
      await f.settle(dom);
      assert.equal(ctxs[0].state, 'suspended', 'never plays in a background tab');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
      await setHidden(dom, false);
      await tap(dom, 'home-switch-play');
      assert.equal(ctxs[0].state, 'running');
      await setHidden(dom, true);
      assert.equal(ctxs[0].state, 'suspended');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('the full demo player opening pauses the loop, and so does the "Open the full song" link', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await f.settle(dom);
      assert.equal(ctxs[0].state, 'running');
      await dom.act(() => { dom.window.dispatchEvent(new dom.window.Event(DEMO_OPEN_EVENT)); });
      assert.equal(ctxs[0].state, 'suspended');
      await tap(dom, 'home-switch-play');
      assert.equal(ctxs[0].state, 'running', 'Play again is the visitor\'s choice');
      await dom.act(() => { dom.find('[data-testid="home-switch-line"] a').click(); });
      assert.equal(ctxs[0].state, 'suspended');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('a failed load closes its context and shows the error; a retry works and leaves one context open', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await f.settle(dom, false);
      assert.equal(ctxs[0].closed, true, 'the failed context is closed');
      assert.match(line(dom), /didn’t load/);
      await tap(dom, 'home-switch-play');
      await f.settle(dom);
      assert.equal(ctxs.filter((c) => !c.closed).length, 1);
      assert.equal(ctxs[1].sources.length, 2);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('tapping "Open the full song" while the clips load: the loop comes up paused, not playing off screen', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await dom.act(() => { dom.find('[data-testid="home-switch-line"] a').click(); });
      await f.settle(dom);
      assert.equal(ctxs[0].sources.length, 2);
      assert.equal(ctxs[0].state, 'suspended');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('home demo: the browser Back closes the demo and stays on home; its own arrow leaves no spare Back', async () => {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const depth = () => dom.window.history.state?.sheetDepth ?? 0;
    const open = async () => { await tap(dom, 'home-demo-play'); for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle(); await settle(); };
    try {
      await dom.mount(React.createElement(HomeDemo));
      await open();
      assert.ok(q(dom, 'demo-layer'), 'demo open');
      assert.equal(depth(), 1);
      await dom.act(() => { dom.window.history.back(); });
      await settle();
      assert.equal(q(dom, 'demo-layer'), null, 'Back closed it');
      assert.ok(dom.document.activeElement === q(dom, 'home-demo-play'), 'focus is on the Play button');
      await open();
      assert.equal(depth(), 1);
      await tap(dom, 'demo-layer');
      await settle();
      assert.equal(q(dom, 'demo-layer'), null);
      assert.equal(depth(), 0, 'the arrow took the entry away');
    } finally { globalThis.fetch = prev; await dom.unmountAll(); }
  });
});

test('home demo: Back while the player is still opening cancels it, and the late answer opens nothing', async () => {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    const answers = [];
    globalThis.fetch = () => new Promise((resolve, reject) => answers.push({ resolve, reject }));
    const ok = { ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) };
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const depth = () => dom.window.history.state?.sheetDepth ?? 0;
    const back = async () => { await dom.act(() => { dom.window.history.back(); }); await settle(); };
    const start = async () => { await tap(dom, 'home-demo-play'); await settle(); assert.equal(depth(), 1); assert.ok(q(dom, 'home-demo-play').disabled); };
    try {
      await dom.mount(React.createElement(HomeDemo));
      for (const late of ['answer', 'failure']) {
        await start();
        await back();
        assert.equal(q(dom, 'home-demo-play').disabled, false, 'Play can be tapped again');
        assert.ok(dom.document.activeElement === q(dom, 'home-demo-play'), 'focus is on the Play button');
        if (late === 'answer') answers.pop().resolve(ok);
        else answers.pop().reject(new Error('offline'));
        await settle();
        assert.equal(q(dom, 'demo-layer'), null, `late ${late}: no player`);
        assert.equal(q(dom, 'home-demo-error'), null, `late ${late}: no error`);
        assert.equal(depth(), 0);
      }
      // A load that fails by itself shows the error and leaves no spare Back.
      await start();
      answers.pop().reject(new Error('offline'));
      await settle();
      assert.ok(q(dom, 'home-demo-error'));
      assert.equal(depth(), 0);
      // The entry made at the tap is the one the open player uses.
      await start();
      answers.pop().resolve(ok);
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      assert.ok(q(dom, 'demo-layer'));
      assert.equal(depth(), 1);
      await back();
      assert.equal(q(dom, 'demo-layer'), null);
      assert.equal(depth(), 0);
    } finally { globalThis.fetch = prev; await dom.unmountAll(); }
  });
});

test('"Open the full song" with the demo opening or open leaves it so: no new history entry, and Back still closes it', async () => {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    let answer;
    globalThis.fetch = () => new Promise((resolve) => { answer = resolve; });
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const link = () => dom.act(() => { dom.find('[data-testid="home-switch-line"] a').click(); });
    try {
      await dom.mount(React.createElement(React.Fragment, null, React.createElement(HomeSwitch), React.createElement(HomeDemo)));
      await tap(dom, 'home-demo-play');
      await settle();
      const entries = dom.window.history.length;
      await link();
      await settle();
      assert.ok(q(dom, 'home-demo-play').disabled, 'still opening');
      answer({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      await link();
      await settle();
      assert.ok(q(dom, 'demo-layer'), 'still open');
      // #1082 round 2: the link leaves the URL alone (with #demo, Back scrolled to the card and lost focus).
      assert.equal(dom.window.location.hash, '');
      assert.equal(dom.window.history.length, entries);
      assert.equal(dom.window.history.state?.sheetDepth, 1);
      await dom.act(() => { dom.window.history.back(); });
      await settle();
      assert.equal(q(dom, 'demo-layer'), null);
      // With no demo open it OPENS the demo player from that one tap (29C phone test 2: it used to
      // only scroll to the card, where "Play the demo" was one more tap).
      await link();
      assert.ok(q(dom, 'home-demo-play').disabled, 'the player is opening');
      answer({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      assert.ok(q(dom, 'demo-layer'), 'open, with no second tap');
    } finally { globalThis.fetch = prev; await dom.unmountAll(); }
  });
});

test('"Open the full song" (round 1): scrolls to the card first, so "Opening the player…" and an error show where the visitor looks; the link tries again after an error; closing gives focus back to the link', async () => {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    let pend;
    globalThis.fetch = () => new Promise((resolve, reject) => { pend = { resolve, reject }; });
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    try {
      await dom.mount(React.createElement(React.Fragment, null, React.createElement(HomeSwitch), React.createElement(HomeDemo)));
      const demo = dom.find('#demo');
      const scrolled = [];
      demo.scrollIntoView = (o) => { scrolled.push(o); };
      const link = dom.find('[data-testid="home-switch-line"] a');
      let last;
      const press = async (init) => {
        await dom.act(() => {
          last = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
          link.dispatchEvent(last);
        });
        return last;
      };

      // A modified click (new tab) is the browser's: nothing scrolls, nothing opens.
      const ctrl = await press({ ctrlKey: true });
      assert.equal(ctrl.defaultPrevented, false);
      assert.equal(scrolled.length, 0);
      assert.equal(demo.dataset.demoState, 'poster');

      const first = await press();
      assert.equal(first.defaultPrevented, true, 'the page does not follow #demo (a history entry would close the demo)');
      assert.equal(scrolled.length, 1, 'the card is scrolled to first');
      assert.equal(demo.dataset.demoState, 'opening');
      assert.match(q(dom, 'home-demo-play').textContent, /Opening the player/);

      // The load fails: the error is in the card the page scrolled to.
      pend.reject(new Error('offline'));
      await settle();
      assert.equal(demo.dataset.demoState, 'error');
      assert.ok(q(dom, 'home-demo-error'));

      // The same link tries again.
      const again = await press();
      assert.equal(again.defaultPrevented, true);
      assert.equal(scrolled.length, 2);
      assert.equal(demo.dataset.demoState, 'opening');
      pend.resolve({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      assert.ok(q(dom, 'demo-layer'));

      // Closing: focus goes back to the link, not to the card's Play (which would move the page).
      await tap(dom, 'demo-layer');
      await settle();
      assert.equal(dom.window.document.activeElement, link);

      // A tap on Play itself still returns focus to Play.
      await tap(dom, 'home-demo-play');
      pend.resolve({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) });
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      await tap(dom, 'demo-layer');
      await settle();
      assert.equal(dom.window.document.activeElement, q(dom, 'home-demo-play'));
    } finally { globalThis.fetch = prev; await dom.unmountAll(); }
  });
});

test('signed in, the window goes under 1040px and CSS hides the card: the chorus pauses (no Pause button left on screen)', async () => {
  await withDom(async (dom) => {
    const listeners = new Set();
    const real = dom.window.matchMedia?.bind(dom.window);
    dom.window.matchMedia = (query) => (query === '(max-width: 1039px)'
      ? { matches: false, media: query, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) }
      : real(query));
    const { ctxs, f } = await setup(dom);
    const cross = () => dom.act(async () => { for (const fn of [...listeners]) fn(); await Promise.resolve(); });
    try {
      await tap(dom, 'home-switch-play');
      await f.settle(dom);
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
      // Crossing the width with the card still shown (signed out) keeps it playing.
      await cross();
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Pause');
      // Signed in: landing.css hides the card under 1040px.
      q(dom, 'home-switch').style.display = 'none';
      await cross();
      assert.equal(ctxs[0].state, 'suspended');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
    } finally { f.restore(); await dom.unmountAll(); }
    assert.equal(listeners.size, 0, 'the listener goes with the card');
  });
});

test('hidden while the clips load: it comes up paused; and a browser with no matchMedia still mounts', async () => {
  await withDom(async (dom) => {
    dom.window.matchMedia = undefined;
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      q(dom, 'home-switch').style.display = 'none';
      await f.settle(dom);
      assert.equal(ctxs[0].state, 'suspended');
      assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('home demo: the player code and the demo ids are fetched once the card is on screen and the page is idle; never with data saving on', async () => {
  await withDom(async (dom) => {
    const prev = { fetch: globalThis.fetch, IO: globalThis.IntersectionObserver };
    const calls = [];
    let see;
    let idle;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }] }) };
    };
    globalThis.IntersectionObserver = class {
      constructor(cb) { see = (isIntersecting) => cb([{ isIntersecting }]); }
      observe() {}
      disconnect() {}
    };
    dom.window.requestIdleCallback = (cb) => { idle = cb; return 1; };
    dom.window.cancelIdleCallback = () => {};
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    try {
      await dom.mount(React.createElement(HomeDemo));
      see(false);
      assert.equal(idle, undefined, 'off screen: nothing');
      see(true);
      assert.deepEqual(calls, [], 'on screen but busy: nothing yet');
      idle();
      await settle();
      assert.deepEqual(calls, ['/api/demos'], 'the ids, and no audio');
      await tap(dom, 'home-demo-play');
      for (let i = 0; i < 40 && !q(dom, 'demo-layer'); i++) await settle();
      assert.ok(q(dom, 'demo-layer'));
      assert.deepEqual(calls, ['/api/demos'], 'the tap uses the answer it already has');
      await dom.unmountAll();

      see = undefined;
      Object.defineProperty(dom.window.navigator, 'connection', { configurable: true, value: { saveData: true } });
      await dom.mount(React.createElement(HomeDemo));
      assert.equal(see, undefined, 'data saving: the card is not watched');
      assert.equal(calls.length, 1);
    } finally {
      delete dom.window.navigator.connection;
      globalThis.fetch = prev.fetch;
      globalThis.IntersectionObserver = prev.IO;
      await dom.unmountAll();
    }
  });
});

/** HomeDemo with the pointer already over Play (so the ids are asked for early); `answers` are served in order. */
async function pointedDemo(answers, body) {
  await withDom(async (dom) => {
    const prev = { fetch: globalThis.fetch, timeout: AbortSignal.timeout };
    const calls = [];
    const limits = [];
    globalThis.fetch = (url, init) => { calls.push(String(url)); return answers.shift()(init); };
    AbortSignal.timeout = (ms) => { const c = new AbortController(); limits.push({ ms, end: () => c.abort(new DOMException('timed out', 'TimeoutError')) }); return c.signal; };
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const until = async (id) => { for (let i = 0; i < 40 && !q(dom, id); i++) await settle(); assert.ok(q(dom, id), id); };
    try {
      await dom.mount(React.createElement(HomeDemo));
      await dom.act(() => q(dom, 'home-demo-play').dispatchEvent(new dom.window.PointerEvent('pointerover', { bubbles: true })));
      assert.deepEqual(calls, ['/api/demos'], 'asked for before the tap');
      await settle();
      await body({ dom, calls, limits, settle, until });
    } finally {
      globalThis.fetch = prev.fetch;
      AbortSignal.timeout = prev.timeout;
      await dom.unmountAll();
    }
  });
}
const demosAnswer = (demos) => async () => ({ ok: true, status: 200, json: async () => ({ demos }) });
const hangs = ({ signal }) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));

test('home demo: an empty list fetched early is dropped, so the tap asks again and opens', async () => {
  await pointedDemo([demosAnswer([]), demosAnswer([{ id: 'demo-1', slug: 'lucky-ticket' }])], async ({ dom, calls, until }) => {
    await tap(dom, 'home-demo-play');
    await until('demo-layer');
    assert.equal(calls.length, 2);
  });
});

test('home demo: a list request that hangs ends after 10 s: the tap gets the error, and the next tap opens', async () => {
  await pointedDemo([hangs, demosAnswer([{ id: 'demo-1', slug: 'lucky-ticket' }])], async ({ dom, calls, limits, settle, until }) => {
    await tap(dom, 'home-demo-play');
    await settle();
    assert.equal(q(dom, 'home-demo').dataset.demoState, 'opening');
    assert.deepEqual(limits.map((l) => l.ms), [10_000]);
    limits[0].end();
    await until('home-demo-error');
    await tap(dom, 'home-demo-play');
    await until('demo-layer');
    assert.equal(calls.length, 2);
  });
});
