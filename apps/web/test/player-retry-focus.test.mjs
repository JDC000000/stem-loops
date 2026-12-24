// Player — "Try again" KEEPS KEYBOARD FOCUS (issue #754, item 1).
//
// Pressing Try again unmounts the focused button (the notice drops its retry
// while loading), so focus used to fall to <body>. These tests mount the real
// Player over a fake fetch (same harness as play-player-effect.test.mjs) and
// read document.activeElement. The fetch stub here AWAITS the router, so a test
// can hold a load open with a gate and observe the `loading` phase without any
// timing. happy-dom has no layout or real focus ring: not browser-verified.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';

import { withDom } from './helpers/dom.mjs';


// ─── the module graph ────────────────────────────────────────────────────────

// The real module graph from Player.tsx (test/helpers/module-graph.mjs), with
// two stubs: ChordOverlay (pulls onnxruntime-web; reports its position) and
// report-failure (records what would go to Sentry). The loader, engine,
// device-support and background-audio are the REAL modules — stubbing the
// loader would test the stub, and it is the thing whose answers the effect is
// accused of discarding. Under happy-dom no pointer media query matches and
// deviceMemory is absent, so device-support picks the desktop path.
const graph = buildModuleGraph({
  name: 'player-retry-focus',
  entries: ['components/play/Player.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
   export const ChordOverlay = (props) =>
     createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec), 'data-retry': String(props.retryKey) });
   export default ChordOverlay;`,
    'lib/play/report-failure.ts': `export function reportDegradedLoad() {} export function reportStemFetchFailure(reason, summary) {
     (globalThis.__stemFetchReports ??= []).push({ reason, summary });
   }`,
  },
});
import { readFileSync } from 'node:fs';
const playerJs = readFileSync(graph.file('components/play/Player.tsx'), 'utf8');
const UNRESOLVED = [...playerJs.matchAll(/from ['"]([^'"]+)['"]/g)]
  .map((m) => m[1])
  .filter((spec) => !spec.startsWith('.'))
  .filter((spec) => spec !== 'react' && spec !== 'react/jsx-runtime');

const React = (await import('react')).default;
const Player = await import(graph.url('components/play/Player.tsx'));
// #814: the same graph with a Transport that renders no Play button, so the
// player's Play ref is null when the retry succeeds.
const noPlayGraph = buildModuleGraph({
  name: 'player-retry-focus-noplay',
  entries: ['components/play/Player.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
   export const ChordOverlay = (props) =>
     createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec) });
   export default ChordOverlay;`,
    'lib/play/report-failure.ts': `export function reportDegradedLoad() {} export function reportStemFetchFailure(reason, summary) {
     (globalThis.__stemFetchReports ??= []).push({ reason, summary });
   }`,
    'components/play/Transport.tsx': `import { createElement } from 'react';
   export const Transport = () => createElement('div', { 'data-testid': 'transport-stub' });`,
  },
});
const NoPlayPlayer = await import(noPlayGraph.url('components/play/Player.tsx'));
const { PLAYABLE_STEMS } = await import(graph.url('lib/play/types.ts'));
const { ROUTE_TRANSPORT_LATENCY_SEC } = await import(graph.url('lib/play/background-audio.ts'));

const {
  NO_STEMS_MESSAGE,
  ENCODE_FAILED_MESSAGE,
  FETCH_NETWORK_MESSAGE,
  FETCH_HTTP_MESSAGE,
  FETCH_BODY_MESSAGE,
  MANIFEST_UNREACHABLE_MESSAGE,
  MANIFEST_SERVER_ERROR_MESSAGE,
  GENERIC_LOAD_MESSAGE,
  LATENCY_RESAMPLE_MS,
  stemLoadMessage,
} = Player;

// ─── the stubbed world, installed ONCE before any withDom() ──────────────────
// Installed up front so the harness's post-install global snapshot contains
// them and teardown sees no drift. `hasWebAudio` only checks that a constructor
// EXISTS, and no scenario here reaches `engine.load`, so a bare class is enough.

// A minimal WORKING context, used only when a test sets `__audioMode = 'fake'`
// (the Story 8 phone-route tests, which need the engine to reach `ready` and
// play). Every call that matters to them is appended to `__audioLog`.
function workingContext(opts) {
  const log = globalThis.__audioLog;
  const param = () => ({
    value: 1,
    setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {}, setTargetAtTime() {}, cancelAndHoldAtTime() {},
  });
  const node = (kind) => ({ kind, connect(n) { return n; }, disconnect() {} });
  // `__fakeStart`: 'running' (default) or 'suspended' / 'suspended-silent' —
  // a FRESH page, where the first tap finds the context suspended and Chromium
  // reports outputLatency 0 until it runs. 'silent' = no statechange event.
  const fresh = globalThis.__fakeStart !== 'running';
  const stateListeners = [];
  const ctx = {
    sampleRate: opts?.sampleRate ?? 48000,
    currentTime: 1,
    state: fresh ? 'suspended' : 'running',
    outputLatency: fresh ? 0 : 0.032,
    baseLatency: 0.01,
    addEventListener(t, cb) { if (t === 'statechange' && globalThis.__fakeStart !== 'suspended-silent') stateListeners.push(cb); },
    removeEventListener(t, cb) { const i = stateListeners.indexOf(cb); if (i >= 0) stateListeners.splice(i, 1); },
    stateListeners,
    destination: node('destination'),
    sources: [],
    createGain() { return { ...node('gain'), gain: param() }; },
    createMediaStreamDestination() { log.push('ctx.createMediaStreamDestination'); return { ...node('stream-dest'), stream: { id: 's' } }; },
    createBufferSource() {
      const src = {
        ...node('source'), buffer: null, loop: false, loopStart: 0, loopEnd: 0, onended: null,
        start() { log.push('source.start'); },
        stop() {},
      };
      ctx.sources.push(src);
      return src;
    },
    createBuffer(c, length, sampleRate) { return fakeBuf(length, sampleRate); },
    async decodeAudioData() { return fakeBuf(120 * ctx.sampleRate, ctx.sampleRate); },
    resume() {
      log.push('ctx.resume');
      // Like a browser: the context starts running AFTER the tap, and only then
      // reports its real output latency.
      return Promise.resolve().then(() => {
        if (ctx.state === 'running') return;
        ctx.state = 'running';
        ctx.outputLatency = 0.032;
        for (const cb of stateListeners.slice()) cb();
      });
    },
    close() { return Promise.resolve(); },
  };
  globalThis.__audioContexts.push(ctx);
  return ctx;
}
function fakeBuf(length, sampleRate) {
  return { numberOfChannels: 1, length, sampleRate, duration: length / sampleRate, getChannelData: () => new Float32Array(0) };
}
class FakeAudioContext {
  constructor(opts) {
    // Recorded, then refused by default: the rate the engine ASKED for is the
    // observable (Story 8: phones ask for the light rate).
    globalThis.__audioContextRates.push(opts?.sampleRate);
    if (globalThis.__audioMode === 'fake') return workingContext(opts);
    throw new Error('no scenario in this file may construct an AudioContext');
  }
}
globalThis.AudioContext = FakeAudioContext;
globalThis.__audioContextRates = [];
globalThis.__audioMode = 'throw';
globalThis.__fakeStart = 'running';
globalThis.__audioLog = [];
globalThis.__audioContexts = [];
// Declared here, not inside a test: the harness fails a body that ADDS a
// global, so the array has to exist before the first withDom() snapshot.
globalThis.__stemFetchReports = [];

const JOB = 'job-effect-1';
const MANIFEST = `/api/jobs/${JOB}/stems`;
const STEM_ORIGIN = 'https://stems.example.test';

let serve = () => ({ status: 500 });
let requests = [];

globalThis.fetch = async (url) => {
  const href = String(url);
  requests.push(href);
  const a = await serve(href, requests.length);
  if (a instanceof Error) throw a;
  const status = a.status ?? 200;
  const bytes = a.bytes ?? null;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (k) => {
        const key = String(k).toLowerCase();
        if (key === 'content-length' && bytes) return String(bytes.byteLength);
        if (key === 'retry-after' && a.retryAfter !== undefined) return String(a.retryAfter);
        return null;
      },
    },
    // No `body`, so readBoundedBody takes its documented test-double path.
    body: null,
    arrayBuffer: async () => (bytes ? bytes.buffer : new ArrayBuffer(0)),
    json: async () => {
      if (a.badJson) throw new SyntaxError('Unexpected token');
      return a.body ?? { error_code: 'INTERNAL_ERROR', message: 'boom' };
    },
  };
};

/** A manifest body listing every playable stem, with `state`. */
const manifest = (state, stems = PLAYABLE_STEMS) => ({
  stems: stems.map((s) => ({ stem: s, signed_url: `${STEM_ORIGIN}/${JOB}/${s}.opus?sig=REDACTED` })),
  expected: PLAYABLE_STEMS.length,
  complete: stems.length === PLAYABLE_STEMS.length,
  state,
  expires_in_sec: 900,
});

const isManifest = (href) => href.endsWith('/stems');

/**
 * Route by URL: `onManifest` answers the manifest request, `onStem` answers
 * every presigned stem GET.
 */
const router = (onManifest, onStem = () => ({ status: 404 })) => (href, n) =>
  isManifest(href) ? onManifest(href, n) : onStem(href, n);

/** Mount the real Player and hand the body the rendered page. */
async function mountPlayer(server, body, props = {}, setup = null, Comp = Player.default) {
  return withDom(async (dom) => {
    serve = server;
    requests = [];
    globalThis.__stemFetchReports.length = 0;
    globalThis.__audioContextRates.length = 0;
    globalThis.__audioLog.length = 0;
    globalThis.__audioContexts.length = 0;
    const realSetTimeout = globalThis.setTimeout;
    const settle = () => dom.act(() => new Promise((r) => realSetTimeout(r, 0)));

    // Story 8.3 tests: adjust the freshly-installed window before the effect runs.
    const undo = setup ? setup() : null;
    const host = await dom.mount(React.createElement(Comp, { jobId: JOB, enabled: true, ...props }));
    // the load is async: drain the fetch -> json -> stem GETs -> setState chain
    await settle();
    await settle();

    const api = {
      dom,
      host,
      settle,
      serve: (fn) => {
        serve = fn;
      },
      text: () => host.textContent ?? '',
      banner: () => dom.find('[data-testid="player-banner"]')?.textContent ?? null,
      phase: () => dom.find('[data-testid="player"]')?.getAttribute('data-phase') ?? null,
      retry: () => dom.find('[data-testid="player-retry"]'),
      reports: () => globalThis.__stemFetchReports,
      /**
       * #551: a transient stem failure (network TypeError, 5xx) is now retried
       * with real backoff (~1.5 s worst case per stem, two waves of three), so
       * the two settles above no longer reach the outcome. Advance the window's
       * real timers until the effect leaves `loading`, or fail loudly.
       */
      // Bounded by simulated time (300 x 50 ms = 15 s of fake clock), never wall-clock.
      untilLoaded: async (maxSteps = 300) => {
        let steps = 0;
        while (dom.find('[data-testid="player"]')?.getAttribute('data-phase') === 'loading') {
          assert.ok(steps++ < maxSteps, 'the load never left `loading`');
          await dom.advance(50);
        }
      },
      get requests() {
        return requests;
      },
      click: async (sel) => {
        const el = dom.find(sel);
        assert.ok(el, `no element matched ${sel}`);
        await dom.act(async () => {
          el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        await settle();
        await settle();
      },
    };
    try {
      return await body(api);
    } finally {
      // A failed assertion before `release` would leave a gate pending and stall
      // the file; let every open load go so the failure reports at once.
      for (const g of openGates) g.release();
      openGates.clear();
      undo?.();
    }
  });
}

const sixBytes = () => new Uint8Array([1, 2, 3, 4, 5, 6]);

// ═══ scenarios ═══════════════════════════════════════════════════════════════

const FAIL = router(() => ({ status: 500 }));
const OK = router(() => ({ body: manifest('ready') }), () => ({ status: 200, bytes: sixBytes() }));
const NOTICE = '#player-notice-text';

/** A load the test holds open, then lets go of: no clock involved. */
const openGates = new Set();
function gated(answer) {
  let release;
  const open = new Promise((r) => { release = r; });
  const g = { release: () => { openGates.delete(g); release(); }, server: (href, n) => open.then(() => answer(href, n)) };
  openGates.add(g);
  return g;
}
const fakeAudio = () => {
  globalThis.__audioMode = 'fake';
  return () => { globalThis.__audioMode = 'throw'; };
};
const active = (p) => p.dom.window.document.activeElement;
const body = (p) => p.dom.window.document.body;
/** A focusable element outside the player, standing for "the user went elsewhere". */
function elsewhere(p) {
  const b = p.dom.window.document.createElement('button');
  b.setAttribute('data-testid', 'elsewhere');
  p.dom.window.document.body.appendChild(b);
  return b;
}
const release = async (p, g) => {
  await p.dom.act(async () => { g.release(); });
  await p.untilLoaded();
  await p.settle();
  await p.settle();
};

test('first load never moves focus (error and ready)', async () => {
  await mountPlayer(FAIL, async (p) => {
    assert.ok(p.retry());
    assert.equal(active(p), body(p), 'a first load stole focus onto the error notice or button');
  });
  await mountPlayer(OK, async (p) => {
    assert.equal(p.phase(), 'ready');
    assert.equal(active(p), body(p), 'a first load stole focus onto Play');
  }, {}, fakeAudio);
});

test('after Try again, while loading, focus is on the notice text (not <body>)', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    p.retry().focus();
    assert.equal(active(p), p.retry());
    await p.click('[data-testid="player-retry"]');
    assert.equal(p.phase(), 'loading');
    const text = p.dom.find(NOTICE);
    assert.ok(text);
    assert.equal(text.getAttribute('tabindex'), '-1');
    assert.equal(active(p), text);
    await release(p, g);
  });
});

test('retry fails again with Try again offered: focus lands on the NEW Try again button', async () => {
  await mountPlayer(FAIL, async (p) => {
    const oldBtn = p.retry();
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.phase(), 'load-error');
    const btn = p.retry();
    assert.ok(btn);
    assert.notEqual(btn, oldBtn);
    assert.equal(active(p), btn);
  });
});

test('retry fails with NO retry button: focus stays on the notice text', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(router(() => ({ body: manifest('encode_failed', []) })));
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.retry(), null, 'precondition: this outcome offers no Try again');
    assert.equal(active(p), p.dom.find(NOTICE));
    assert.equal(p.banner(), ENCODE_FAILED_MESSAGE);
  });
});

test('retry succeeds: focus moves to the Play button', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.phase(), 'ready');
    const play = p.dom.find('[data-testid="transport-play"]');
    assert.ok(play, 'precondition: the ready player has a Play button');
    assert.equal(active(p), play);
  }, {}, fakeAudio);
});

test('focus is not stolen: pressing with focus elsewhere moves nothing while loading', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    const other = elsewhere(p);
    other.focus();
    await p.click('[data-testid="player-retry"]');
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), other);
    await release(p, g);
    assert.equal(active(p), other, 'the failed retry took focus from the user');
  });
});

test('focus is not stolen: the user leaves the notice text during the load', async () => {
  // error end
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    assert.equal(active(p), p.dom.find(NOTICE));
    const other = elsewhere(p);
    other.focus();
    await release(p, g);
    assert.equal(p.phase(), 'load-error');
    assert.equal(active(p), other);
  });
  // no-retry end
  await mountPlayer(FAIL, async (p) => {
    const g = gated(router(() => ({ body: manifest('encode_failed', []) })));
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    const other = elsewhere(p);
    other.focus();
    await release(p, g);
    assert.equal(p.retry(), null);
    assert.equal(active(p), other);
  });
  // ready end
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    const other = elsewhere(p);
    other.focus();
    await release(p, g);
    assert.equal(p.phase(), 'ready');
    assert.equal(active(p), other);
  }, {}, fakeAudio);
});

test('retry succeeds after the user blurred to <body> mid-load: focus still goes to Play', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    active(p).blur();
    assert.equal(active(p), body(p));
    await release(p, g);
    assert.equal(active(p), p.dom.find('[data-testid="transport-play"]'));
  }, {}, fakeAudio);
});

/**
 * A press-less reload of the SAME song (#814 review): off, then on again, same
 * jobId. A new jobId would trip the per-song reset and hide a missing settle clear.
 */
async function reloadSame(p) {
  await p.dom.rerender(p.host, React.createElement(Player.default, { jobId: JOB, enabled: false }));
  await p.settle();
  assert.equal(p.phase(), 'idle', 'precondition: the same-song reload passes through idle');
  await p.dom.rerender(p.host, React.createElement(Player.default, { jobId: JOB, enabled: true }));
}

test('the pending flag is cleared once the retry settles: a later load moves nothing', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    const play = p.dom.find('[data-testid="transport-play"]');
    assert.equal(active(p), play);
    play.blur();
    assert.equal(active(p), body(p));
    // A new load of the SAME song WITHOUT a press (#814: a new jobId would reset the flag by itself).
    const g2 = gated(OK);
    p.serve(g2.server);
    await reloadSame(p);
    await p.settle();
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), body(p), 'a load nobody asked to retry took focus (loading)');
    await release(p, g2);
    assert.equal(p.phase(), 'ready');
    assert.equal(active(p), body(p), 'a load nobody asked to retry took focus (ready)');
  }, {}, fakeAudio);
});

test('the pending flag is cleared after a failed retry too', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    p.retry().blur();
    assert.equal(active(p), body(p));
    const g2 = gated(FAIL);
    p.serve(g2.server);
    await reloadSame(p);
    await p.settle();
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), body(p));
    await release(p, g2);
    assert.equal(p.phase(), 'load-error');
    assert.equal(active(p), body(p));
  });
});

test('retry ends in the calm no-stems note: focus stays on the notice text and the flag is cleared', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(router(() => ({ body: manifest('unavailable', []) })));
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.phase(), 'no-stems');
    assert.equal(active(p), p.dom.find(NOTICE));
    // flag cleared: a later press-less load (same song) does not pull focus back
    p.dom.find(NOTICE).blur();
    const g2 = gated(FAIL);
    p.serve(g2.server);
    await reloadSame(p);
    await p.settle();
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), body(p));
    await release(p, g2);
    assert.equal(active(p), body(p));
  });
});

const NOSTEMS_OR_ENCODE = router(() => ({ body: manifest('encode_failed', []) }));
const reload = (p, props) =>
  p.dom.rerender(p.host, React.createElement(Player.default, { jobId: 'job-effect-2', enabled: true, ...props }));

test('user left the notice text for <body> mid-load, retry ends with no button: focus returns to the notice text', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(NOSTEMS_OR_ENCODE);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    active(p).blur();
    assert.equal(active(p), body(p));
    await release(p, g);
    assert.equal(p.retry(), null);
    assert.equal(active(p), p.dom.find(NOTICE));
  });
});

test('a notice text the USER focused (not us) is not treated as ours on a later press', async () => {
  // #814 review: all on the SAME song. A new jobId would reset the ref by itself
  // and hide a missing settle clear of `focusedNotice`.
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    const text = p.dom.find(NOTICE);
    assert.ok(active(p) === text, 'precondition: we focused the notice text while loading');
    await release(p, g);
    assert.equal(p.phase(), 'load-error');
    assert.ok(active(p) === p.retry(), 'precondition: the settle moved focus to Try again');
    assert.ok(p.dom.find(NOTICE) === text, 'precondition: the same notice node survives the load');
    text.focus(); // the USER puts focus on the notice text now
    assert.ok(active(p) === text);
    const g2 = gated(FAIL);
    p.serve(g2.server);
    await p.click('[data-testid="player-retry"]'); // focus is on the text, not <body>
    await release(p, g2);
    assert.equal(p.phase(), 'load-error');
    assert.ok(active(p) === text, 'a second press moved focus the user had put on the notice text');
  });
});

test('retry ends in `unsupported`: focus on the notice text, and the flag is cleared', async () => {
  await mountPlayer(FAIL, async (p) => {
    const realCtx = globalThis.AudioContext;
    const realWebkit = globalThis.webkitAudioContext;
    try {
      globalThis.AudioContext = undefined;
      globalThis.webkitAudioContext = undefined;
      await p.click('[data-testid="player-retry"]');
      assert.equal(p.phase(), 'unsupported');
      assert.equal(active(p), p.dom.find(NOTICE));
    } finally {
      globalThis.AudioContext = realCtx;
      if (realWebkit === undefined) delete globalThis.webkitAudioContext;
      else globalThis.webkitAudioContext = realWebkit;
    }
    p.dom.find(NOTICE).blur();
    const g = gated(FAIL);
    p.serve(g.server);
    await reloadSame(p);
    await p.settle();
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), body(p), 'a press-less load took focus: the flag outlived `unsupported`');
    await release(p, g);
  });
});

test('a gap with no player (idle) is not a settle: the retry is still honoured when loading resumes', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    // the SAME song throughout: a new jobId ends the retry (#814, tested below)
    await reload(p, { jobId: JOB, enabled: false });
    await p.settle();
    assert.equal(p.phase(), 'idle');
    const g2 = gated(FAIL);
    p.serve(g2.server);
    await reload(p, { jobId: JOB });
    await p.settle();
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), p.dom.find(NOTICE));
    await release(p, g2);
  });
});

test('retry succeeds but there is no Play button to find: nothing is thrown and nothing moves', async () => {
  // #814: Play comes from a ref now; a Transport without one leaves it null.
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.phase(), 'ready');
    assert.ok(p.dom.find('[data-testid="transport-stub"]'), 'precondition: the stub Transport rendered');
    assert.equal(p.dom.find('[data-testid="transport-play"]'), null);
    assert.ok(active(p) === body(p), 'focus moved with no Play button');
  }, {}, fakeAudio, NoPlayPlayer.default);
});

// ═══ 26B fix round: review findings (preventScroll, open modal sheet) ═══════════

/** Record the options of every focus() call made inside the page. */
function spyFocus(p) {
  const proto = p.dom.window.HTMLElement.prototype;
  const real = proto.focus;
  const calls = [];
  proto.focus = function (opts) {
    calls.push({ el: this, opts });
    return real.call(this, opts);
  };
  return { calls, restore: () => { proto.focus = real; } };
}

test('every focus move passes preventScroll (the page must not jump on a phone)', async () => {
  await mountPlayer(FAIL, async (p) => {
    const spy = spyFocus(p);
    try {
      const g = gated(FAIL);
      p.serve(g.server);
      await p.click('[data-testid="player-retry"]');
      const text = p.dom.find(NOTICE);
      assert.equal(active(p), text);
      await release(p, g);
      assert.equal(active(p), p.retry());
      const moves = spy.calls.filter((c) => c.el === text || c.el === p.retry());
      assert.equal(moves.length, 2, 'expected one move to the text and one to the new button');
      for (const c of moves) assert.deepEqual(c.opts, { preventScroll: true });
    } finally {
      spy.restore();
    }
  });
  await mountPlayer(FAIL, async (p) => {
    const spy = spyFocus(p);
    try {
      const g = gated(OK);
      p.serve(g.server);
      await p.click('[data-testid="player-retry"]');
      await release(p, g);
      assert.equal(p.phase(), 'ready');
      const play = p.dom.find('[data-testid="transport-play"]');
      assert.equal(active(p), play);
      const moves = spy.calls.filter((c) => c.el === play);
      assert.equal(moves.length, 1);
      assert.deepEqual(moves[0].opts, { preventScroll: true });
    } finally {
      spy.restore();
    }
  }, {}, fakeAudio);
});

test('an open modal sheet blocks every move (loading and ready), even with focus on <body>', async () => {
  await mountPlayer(FAIL, async (p) => {
    const doc = p.dom.window.document;
    const sheet = doc.createElement('div');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    doc.body.appendChild(sheet);
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    assert.equal(p.phase(), 'loading');
    assert.equal(active(p), body(p), 'focus moved to the notice text behind a modal sheet');
    await release(p, g);
    assert.equal(p.phase(), 'ready');
    assert.equal(active(p), body(p), 'focus moved to Play behind a modal sheet');
  }, {}, fakeAudio);
  // a non-modal sheet (role=dialog, no aria-modal: how the Mix sheet renders) is not a modal: the move still happens
  await mountPlayer(FAIL, async (p) => {
    const doc = p.dom.window.document;
    const sheet = doc.createElement('div');
    sheet.setAttribute('role', 'dialog');
    doc.body.appendChild(sheet);
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    assert.equal(active(p), p.dom.find(NOTICE));
    await release(p, g);
  });
  // a retry that fails again while a modal is open: focus stays on <body>
  await mountPlayer(FAIL, async (p) => {
    const doc = p.dom.window.document;
    const sheet = doc.createElement('div');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    doc.body.appendChild(sheet);
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(active(p), body(p), 'focus moved after a failed retry behind a modal sheet');
  });
});

// ═══ #814: per-song reset and a ref for Play ══════════════════════════════════

test('#814 a retry still loading when the song changes does not carry over: the next song\'s ready moves nothing', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    assert.equal(p.phase(), 'loading');
    assert.ok(active(p) === p.dom.find(NOTICE));
    active(p).blur();
    assert.ok(active(p) === body(p));
    // set-list next while the retry is still loading
    const g2 = gated(OK);
    p.serve(g2.server);
    await reload(p);
    await p.settle();
    assert.equal(p.phase(), 'loading');
    await p.dom.act(async () => { g.release(); });
    await release(p, g2);
    assert.equal(p.phase(), 'ready');
    assert.ok(p.dom.find('[data-testid="transport-play"]'), 'precondition: the next song has a Play button');
    assert.ok(active(p) === body(p), 'the old song\'s retry moved focus to the next song\'s Play');
  }, {}, fakeAudio);
});

test('#814 the notice text we focused for the old song is not ours after the song changes', async () => {
  await mountPlayer(FAIL, async (p) => {
    const g = gated(FAIL);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    const text = p.dom.find(NOTICE);
    assert.ok(active(p) === text); // ours, for THIS song's retry
    const g2 = gated(FAIL);
    p.serve(g2.server);
    await reload(p);
    await p.settle();
    await p.dom.act(async () => { g.release(); });
    await release(p, g2);
    assert.equal(p.phase(), 'load-error');
    assert.ok(active(p) === text, 'precondition: focus is still on the notice text');
    // a press on the NEW song with focus on that text: the text is the user's now
    const g3 = gated(FAIL);
    p.serve(g3.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g3);
    assert.equal(p.phase(), 'load-error');
    assert.ok(active(p) === text, 'a press on the next song took focus off a notice text that was no longer ours');
  });
});

test('#814 retry succeeds: focus goes to THIS player\'s Play, not another transport-play earlier on the page', async () => {
  await mountPlayer(FAIL, async (p) => {
    const doc = p.dom.window.document;
    const decoy = doc.createElement('button');
    decoy.setAttribute('data-testid', 'transport-play');
    doc.body.insertBefore(decoy, doc.body.firstChild);
    const g = gated(OK);
    p.serve(g.server);
    await p.click('[data-testid="player-retry"]');
    await release(p, g);
    assert.equal(p.phase(), 'ready');
    const own = p.host.querySelector('[data-testid="transport-play"]');
    assert.ok(own && own !== decoy, 'precondition: the player has its own Play button');
    assert.ok(doc.querySelector('[data-testid="transport-play"]') === decoy, 'precondition: the decoy comes first');
    assert.ok(active(p) === own);
  }, {}, fakeAudio);
});

// QA R10 (29C, 12-24): "Try again" reaches the chords too: each press bumps the retryKey that every
// ChordOverlay hands to usePlayChords (which fetches again only after a failed load).
test('QA R10: Try again bumps the chords\' retryKey on every chord view', async () => {
  await mountPlayer(FAIL, async (p) => {
    const keys = () => [...p.dom.findAll('[data-testid="chord-overlay"]')].map((el) => el.getAttribute('data-retry'));
    const before = keys();
    assert.ok(before.length > 0, 'the chord views are on screen behind the notice');
    assert.ok(before.every((k) => k === '0'), 'starts at 0');
    p.serve(gated(FAIL).server);
    await p.click('[data-testid="player-retry"]');
    await p.settle();
    const after = keys();
    assert.equal(after.length, before.length);
    assert.ok(after.every((k) => k === '1'), `every chord view got the new key: ${after}`);
  });
});

test('QA R10: ChordOverlay hands its retryKey to the chord loader', () => {
  const src = readFileSync(new URL('../src/components/ChordOverlay.tsx', import.meta.url), 'utf8');
  assert.match(src, /usePlayChords\(chords \? null : \(jobId \?\? null\), retryKey\)/);
});
