// 29C home switch, behaviour (PR #1054 round 1 findings). The REAL HomeSwitch is mounted under
// happy-dom (test/helpers/dom.mjs) with a fake AudioContext and a fetch whose two clip requests
// this file resolves by hand, so "still loading" is a state held open on purpose (no sleeps).
//
// CANNOT COVER: real decoding or sound, an iPhone's silent switch (only that the session type is
// set inside the tap), or sample-accurate sync (the fake only records what was scheduled).
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, rmSync } from 'node:fs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'home-switch-dom', entries: ['components/landing/HomeSwitch.tsx', 'components/landing/HomeDemo.tsx', 'components/landing/SignedInHint.tsx'],
  // The demo's player is not under test here, only what opens and closes it.
  overrides: {
    'components/landing/DemoPlayerLayer.tsx': `import { createElement } from 'react';
      export default function DemoPlayerLayer(p) { return createElement('button', { 'data-testid': 'demo-layer', 'data-job': p.jobId, onClick: p.onClose }, 'Back'); }`,
  } });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { HomeSwitch } = await import(graph.url('components/landing/HomeSwitch.tsx'));
const { HomeDemo } = await import(graph.url('components/landing/HomeDemo.tsx'));
const { SignedInHint } = await import(graph.url('components/landing/SignedInHint.tsx'));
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

test('the full demo player opening pauses the loop; Play again is the visitor\'s choice', async () => {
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

test('opening the full player while the clips load: the loop comes up paused, not playing off screen', async () => {
  await withDom(async (dom) => {
    const { ctxs, f } = await setup(dom);
    try {
      await tap(dom, 'home-switch-play');
      await dom.act(() => { dom.window.dispatchEvent(new dom.window.Event(DEMO_OPEN_EVENT)); });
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

/** The whole card, with a /api/demos this test answers, and a stubbed audio graph. */
async function wholeCard(body) {
  await withDom(async (dom) => {
    const prev = globalThis.fetch;
    const ctxs = fakeAudio(dom.window);
    const demos = [];
    globalThis.fetch = (url) => String(url) === '/api/demos'
      ? new Promise((resolve, reject) => { demos.push({
        ok: () => resolve({ ok: true, status: 200, json: async () => ({ demos: [{ id: 'demo-1', slug: 'lucky-ticket' }, { id: 'demo-2', slug: 'im-asking-you' }, { id: 'demo-3', slug: 'offline' }] }) }),
        none: () => resolve({ ok: true, status: 200, json: async () => ({ demos: [] }) }),
        fail: () => reject(new Error('offline')) }); })
      : Promise.resolve({ ok: true, status: 200, arrayBuffer: async () => ({ tag: url }) });
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const until = async (id) => { for (let i = 0; i < 40 && !q(dom, id); i++) await settle(); assert.ok(q(dom, id), id); };
    try {
      await dom.mount(React.createElement(HomeDemo));
      await body({ dom, ctxs, demos, settle, until });
    } finally { globalThis.fetch = prev; await dom.unmountAll(); }
  });
}
const WAYS_IN = [['home-demo-play', 'demo-1'], ['home-demo-song-im-asking-you', 'demo-2'], ['home-demo-song-offline', 'demo-3'], ['home-demo-line', 'demo-1']];

test('the full song, each small choice and the one line: one tap opens that song, pauses the chorus, and closing gives focus back to the same button', async () => {
  for (const [id, job] of WAYS_IN) {
    await wholeCard(async ({ dom, ctxs, demos, settle, until }) => {
      await tap(dom, 'home-switch-play');
      await settle();
      assert.equal(ctxs[0].state, 'running');
      await tap(dom, id);
      assert.equal(ctxs[0].state, 'suspended', `${id}: two songs at once`);
      assert.equal(demos.length, 1);
      for (const [other] of WAYS_IN) assert.ok(q(dom, other).disabled, `${other} can start a second open`);
      assert.match(q(dom, 'home-demo-play').textContent, /^Opening the player…$/);
      assert.match(q(dom, 'home-demo-line').textContent, /Opening the player…$/);
      demos[0].ok();
      await until('demo-layer');
      assert.equal(q(dom, 'demo-layer').dataset.job, job, id);
      await tap(dom, 'demo-layer');
      await settle();
      assert.ok(dom.document.activeElement === q(dom, id), `${id}: focus went elsewhere`);
      assert.equal(ctxs[0].state, 'suspended', 'the chorus stays paused after the player closes');
    });
  }
});

test('the chorus started while "Opening the player…" shows stops when the player opens: never two sounds', async () => {
  // Paused by the tap, then started again.
  await wholeCard(async ({ dom, ctxs, demos, settle, until }) => {
    await tap(dom, 'home-switch-play');
    await settle();
    await tap(dom, 'home-demo-play');
    await tap(dom, 'home-switch-play');
    assert.equal(ctxs[0].state, 'running', 'their choice, until the player is there');
    demos[0].ok();
    await until('demo-layer');
    assert.equal(ctxs[0].state, 'suspended');
    assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
  });
  // Started for the first time, and its clips arrive only after the player opened.
  await wholeCard(async ({ dom, ctxs, demos, settle, until }) => {
    const answer = globalThis.fetch;
    let clips;
    const held = new Promise((r) => { clips = r; });
    globalThis.fetch = async (url) => { if (String(url) !== '/api/demos') await held; return answer(url); };
    await tap(dom, 'home-demo-play');
    await tap(dom, 'home-switch-play');
    demos[0].ok();
    await until('demo-layer');
    clips();
    await settle();
    assert.equal(ctxs[0].sources.length, 2, 'sanity: the clips did arrive');
    assert.equal(ctxs[0].state, 'suspended');
  });
  // The sound was still coming back (a slow resume) when the player opened.
  await wholeCard(async ({ dom, ctxs, demos, settle, until }) => {
    await tap(dom, 'home-switch-play');
    await settle();
    await tap(dom, 'home-demo-play');
    let resumed;
    ctxs[0].resume = function () { return new Promise((r) => { resumed = () => { this.state = 'running'; r(); }; }); };
    await tap(dom, 'home-switch-play');
    demos[0].ok();
    await until('demo-layer');
    await dom.act(() => resumed());
    await settle();
    assert.equal(ctxs[0].state, 'suspended');
    assert.equal(q(dom, 'home-switch-play').getAttribute('aria-label'), 'Play the chorus');
  });
  // A player that never opens (no answer, or no demo in it) leaves the chorus alone.
  for (const no of ['fail', 'none']) await wholeCard(async ({ dom, ctxs, demos, settle }) => {
    await tap(dom, 'home-demo-play');
    await tap(dom, 'home-switch-play');
    await settle();
    demos[0][no]();
    await settle();
    assert.ok(q(dom, 'home-demo-error'));
    assert.equal(ctxs[0].state, 'running');
  });
});

test('the one line goes away while its demo opens or is open: focus lands on the card\u2019s full-song button, not on the body', async () => {
  for (const how of ['close', 'fail']) {
    await wholeCard(async ({ dom, demos, settle, until }) => {
      const line = q(dom, 'home-demo-line');
      await tap(dom, 'home-demo-line');
      // PickUpCard gave the held space up: display:none, so no boxes, and focus() on it does nothing.
      line.getClientRects = () => [];
      line.focus = () => {};
      if (how === 'close') {
        demos[0].ok();
        await until('demo-layer');
        await tap(dom, 'demo-layer');
      } else demos[0].fail();
      await settle();
      assert.ok(dom.document.activeElement === q(dom, 'home-demo-play'), how);
    });
  }
});

test('an old /#demo link: opening the player takes the hash off, and nothing else of the address', async () => {
  for (const [from, to] of [['/?a=1#demo', '/?a=1'], ['/#faq', '/#faq']]) {
    await wholeCard(async ({ dom, demos, until }) => {
      const at = () => dom.window.location.pathname + dom.window.location.search + dom.window.location.hash;
      dom.window.history.replaceState({ mine: 1 }, '', from);
      await tap(dom, 'home-demo-play');
      assert.equal(at(), to);
      demos[0].ok();
      await until('demo-layer');
      assert.equal(at(), to);
    });
  }
});

test('html.signed-in-hint is set before paint also when home is reached by a link inside the app, and goes after signing out', async () => {
  await withDom(async (dom) => {
    const has = () => dom.document.documentElement.classList.contains('signed-in-hint');
    dom.document.cookie = 'sb-test-auth-token=x';
    let atPaint = null;
    // A child's layout effect, like the browser's paint, comes after SignedInHint's own.
    const After = () => { React.useLayoutEffect(() => { atPaint = has(); }, []); return null; };
    const el = () => React.createElement(React.Fragment, null, React.createElement(SignedInHint), React.createElement(After));
    await dom.mount(el());
    assert.equal(atPaint, true, 'in the commit, not after it');
    await dom.unmountAll();
    dom.document.cookie = 'sb-test-auth-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
    await dom.mount(el());
    assert.equal(has(), false);
    await dom.unmountAll();
  });
  const layout = readFileSync(new URL('../src/app/(landing)/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /<SignedInHint \/>/);
});

test('a load that fails: the error shows, focus is back on the button that was tapped, and the same tap tries again', async () => {
  for (const id of ['home-demo-song-offline', 'home-demo-line']) {
    await wholeCard(async ({ dom, demos, settle, until }) => {
      await tap(dom, id);
      demos[0].fail();
      await settle();
      assert.ok(q(dom, 'home-demo-error'));
      assert.ok(dom.document.activeElement === q(dom, id), id);
      await tap(dom, id);
      assert.equal(q(dom, 'home-demo-error'), null);
      demos[1].ok();
      await until('demo-layer');
    });
  }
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
