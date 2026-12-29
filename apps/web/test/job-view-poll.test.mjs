// /jobs/[id] — THE POLLING EFFECT, MOUNTED AND DRIVEN.
//
// WHY THIS FILE EXISTS. `test/job-page-render.test.mjs` renders the real
// JobView but seeds `useState` positionally and shims `useEffect` to a no-op:
// it proves what each state RENDERS AS and nothing about how a state is
// REACHED. Review used that gap: mutations that gutted the effect body — never
// show the unreachable panel, reset the failure count on every poll, fire
// `unreachable` only on a literal 500 — survived the entire suite, because
// `poll()` is never executed anywhere in it.
//
// Here the real effect runs: real React, real `job-poll.ts`, a stubbed `fetch`
// and a VIRTUAL CLOCK, so a 95-minute scenario costs microseconds and every
// assertion is about what the user would actually see on the page.
//
// THE TWO REGRESSIONS THIS FILE PINS. Review measured both against the base
// branch, which did neither:
//   R2  a job queued behind another, stalled at the threshold and finishing
//       later: the page said "nothing has picked it up" and STOPPED POLLING
//       (fetch count frozen), so the finished track never appeared.
//   R3  five 500s then recovery: the page sat on "We can't get an update" until
//       the user clicked, where the previous version self-healed.
// Both are now "panel, not stop". A test that only asserts the panel appears
// cannot see either; every scenario below therefore keeps driving the clock
// PAST the panel and asserts on what happens next.
//
// WHAT THIS CANNOT COVER, per test/helpers/dom.mjs: layout, and real network
// semantics. The `fetch` here is a stub; CORS, redirects and streaming are not
// exercised. `readPoll`'s handling of real `Response` objects is covered in
// test/job-poll.test.mjs, which uses the real class.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-view-poll-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};

// ─── the module graph: everything EXCEPT the effect is a stub ────────────────
// `react` and `@/lib/job-poll` are the real ones. A stub of either would test
// the stub; the policy and the hook wiring are exactly what is under test.

const playerMod = put(
  'Player.mjs',
  `import { createElement } from 'react';
   export const seen = { props: null, renders: 0 };
   export default function Player(props) {
     seen.props = props;
     seen.renders += 1;
     // data-back: the back arrow's label (1136 R1: the waiting page's demo calls it "Back to your song").
     // The h1 stands in for the real player's title (1136 R1: the focus goes there after "Play it").
     return createElement('div', { 'data-testid': 'player', 'data-job-id': String(props.jobId), 'data-back': String(props.back?.label) },
       createElement('h1', { 'data-testid': 'player-title' }, String(props.title)));
   }`,
);
const loopResultsMod = put(
  'LoopResults.mjs',
  `import { createElement } from 'react';
   export function LoopResults() { return createElement('div', { 'data-testid': 'loop-results' }); }
   export default LoopResults;`,
);
const jobProgressMod = put(
  'JobProgress.mjs',
  `import { createElement } from 'react';
   export function JobProgress(props) {
     return createElement('div', { 'data-testid': 'job-progress', 'data-status': String(props.job?.status) });
   }
   export default JobProgress;`,
);
const linkMod = put(
  'next-link.mjs',
  `import { createElement } from 'react';
   export default function Link({ href, children, ...rest }) {
     return createElement('a', { href: String(href), ...rest }, children);
   }`,
);
const retentionRealMod = put('retention-real.mjs', toJs(read('src/lib/retention.ts')));
const retentionMod = put(
  'retention.mjs',
  `export { isDemoRow } from '${retentionRealMod}';`,
);
const chordOverlayMod = put(
  'ChordOverlay.mjs',
  `import { createElement } from 'react';
   export const ChordOverlay = () => createElement('div', { 'data-testid': 'chord-overlay' });
   export default ChordOverlay;`,
);
const jobPollMod = put('job-poll.mjs', toJs(read('src/lib/job-poll.ts')));
const errorCopyMod = put('error-copy.mjs', toJs(read('src/lib/error-copy.ts')));
// The REAL input-trim module (pure): the job page's "Using the first 5:00" line.
const inputTrimMod = put('input-trim.mjs', toJs(read('src/lib/input-trim.ts')));
const jobLabelMod = put('job-label.mjs', toJs(read('src/lib/job-label.ts')));
const jobRetryInfoMod = put('job-retry-info.mjs', toJs(read('src/lib/job-retry-info.ts')));
// The real processing heading (QA A-04), wired to the real job-label module.
// 30B package E: the real song-name and progress helpers (pure), and a WaitDemo stub.
const songTitleMod = put('song-title.mjs', toJs(read('src/lib/song-title.ts')));
const jobProgressLibMod = put('job-progress-lib.mjs', toJs(read('src/lib/job-progress.ts')));
const waitDemoMod = put(
  'WaitDemo.mjs',
  `import { createElement } from 'react';
   // WaitDemo stub (30B package E): its last props are kept for a test to read and drive; the card shows only when offered.
   export const seen = { props: null };
   export function WaitDemo(props) {
     seen.props = props;
     return props.offer ? createElement('div', { 'data-testid': 'wait-demo', 'data-state': props.state.kind, 'data-song': props.songName }) : null;
   }`,
);
const processingHeadingMod = put(
  'ProcessingHeading.mjs',
  toJs(read('src/components/ProcessingHeading.tsx')).replace(/from ['"]@\/lib\/job-label['"]/g, `from '${jobLabelMod}'`)
    .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`),
);
// The REAL demo catalog (pure data; Slice 2a): a demo song's title and artist come from it.
const demoCatalogMod = put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts')));

const jobViewJs = toJs(read('src/app/jobs/[id]/JobView.tsx'))
  .replace(/from ['"]@\/components\/play\/WaitDemo['"]/g, `from '${waitDemoMod}'`)
  .replace(/from ['"]@\/lib\/job-progress['"]/g, `from '${jobProgressLibMod}'`)
  .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`)
  .replace(/from ['"]@\/components\/play\/Player['"]/g, `from '${playerMod}'`)
  .replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${loopResultsMod}'`)
  .replace(/from ['"]@\/components\/JobProgress['"]/g, `from '${jobProgressMod}'`)
  .replace(/from ['"]next\/link['"]/g, `from '${linkMod}'`)
  .replace(/from ['"]@\/lib\/play\/early-manifest['"]/g, `from '${put('early-manifest.mjs', toJs(read('src/lib/play/early-manifest.ts')))}'`)
  .replace(/from ['"]@\/lib\/retention['"]/g, `from '${retentionMod}'`)
  .replace(/from ['"]@\/lib\/job-poll['"]/g, `from '${jobPollMod}'`)
  .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${errorCopyMod}'`)
  .replace(/from ['"]@\/lib\/use-page-title['"]/g, `from '${put('use-page-title.mjs', toJs(read('src/lib/use-page-title.ts')))}'`)
  .replace(/from ['"]@\/lib\/input-trim['"]/g, `from '${inputTrimMod}'`)
  .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${jobLabelMod}'`)
  .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${jobRetryInfoMod}'`)
  .replace(/from ['"]@\/components\/ProcessingHeading['"]/g, `from '${processingHeadingMod}'`)
  .replace(/from ['"]@\/lib\/demo-catalog['"]/g, `from '${demoCatalogMod}'`)
  .replace(/from ['"]@\/components\/ChordOverlay['"]/g, `from '${chordOverlayMod}'`);
writeFileSync(join(dir, 'JobView.mjs'), jobViewJs);

// Any specifier left unstubbed crashes the FILE at import, which node:test
// reports as `not ok 1 - test/job-view-poll.test.mjs` — indistinguishable from
// a kill while meaning the opposite. Named, so it cannot be mistaken.
const UNRESOLVED = [...jobViewJs.matchAll(/from ['"]([^'"]+)['"]/g)]
  .map((m) => m[1])
  .filter((spec) => !spec.startsWith('.'))
  .filter((spec) => spec !== 'react' && spec !== 'react/jsx-runtime');

const React = (await import('react')).default;
const JobViewMod = await import(pathToFileURL(join(dir, 'JobView.mjs')).href);
const JobView = JobViewMod.default;
const {
  SESSION_PROBE_URL,
  MAX_CONSECUTIVE_FAILURES,
  NOT_AVAILABLE_RECHECK_MS,
  POLL_MS,
  BACKOFF_POLL_MS,
  SLOW_POLL_MS,
  QUEUED_STALL_MS,
  POLL_FETCH_TIMEOUT_MS,
} =
  await import(pathToFileURL(join(dir, 'job-poll.mjs')).href);

// ─── the stubbed server ──────────────────────────────────────────────────────
// Installed on globalThis ONCE, before any withDom() call, so the harness's own
// post-install global snapshot contains it and teardown sees no drift. Each
// test swaps `answer`, never the property.

const SERVER_NOW = Date.parse('2026-11-12T12:00:00Z');
let answer = () => ({ status: 500 });
let fetches = [];
/**
 * #800: GET /api/auth/me, the session probe a signed-in 404 asks. Kept apart from the job
 * route so `fetches`, `fetchCount` and `answer(n)` still count JOB polls only. Default: a
 * live session (200), which is what a signed-in visitor normally has.
 */
let sessionAnswer = () => ({ status: 200 });
let probes = [];
/** The `init` each probe was sent with (retro of #870, N2: the probe must not be cached). */
let probeInits = [];
/** The `init` each job poll was sent with (1183 follow-up: it carries an abort signal). */
let fetchInits = [];
/** Virtual milliseconds since mount, for `date` headers that move with the clock. */
let clockRef = { now: 0 };

const OK_HEADERS = (offsetMs, extra = {}) => ({
  get: (k) => (String(k).toLowerCase() === 'date' ? new Date(SERVER_NOW + offsetMs).toUTCString() : extra[String(k).toLowerCase()] ?? null),
});

globalThis.fetch = async (url, init) => {
  const isProbe = String(url) === SESSION_PROBE_URL;
  const n = (isProbe ? probes : fetches).length + 1;
  (isProbe ? probes : fetches).push(String(url));
  if (isProbe) probeInits.push(init);
  else fetchInits.push(init);
  // Awaited, so a test can hold the session probe open (a Promise answer). Like a real fetch, an
  // aborted signal rejects the read (1183 follow-up: the read cap and the cleanup both abort).
  const signal = init?.signal;
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    const fail = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => {});
  const a = await Promise.race([isProbe ? sessionAnswer(n, clockRef.now) : answer(n, clockRef.now), aborted]);
  if (a instanceof Error) throw a;
  const status = a.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: OK_HEADERS(clockRef.now, a.headers),
    json: async () => {
      // A body that never arrives after the headers (1183 R1); a real body read rejects on abort too.
      if (a.stallBody) return new Promise(() => {});
      if (a.badJson) throw new SyntaxError('Unexpected token');
      return a.body ?? { error_code: 'INTERNAL_ERROR', message: 'boom' };
    },
  };
};

/** A job as the route would return it, `updated_at` fixed at mount time. */
const job = (status, over = {}) => ({
  id: 'job-poll-1',
  status,
  original_filename: 'slow.mp3',
  youtube_url: null,
  error_message_user: null,
  expires_at: null,
  updated_at: new Date(SERVER_NOW).toISOString(),
  events: [],
  loops: [],
  ...over,
});

// ─── the virtual clock ───────────────────────────────────────────────────────
// `dom.advance()` burns REAL time, so a 95-minute scenario is not reachable
// through it. This replaces the window's setTimeout for the duration of one
// body and restores it, so `JobView`'s own `setTimeout(poll, …)` lands in a
// queue the test drives. React is loaded BEFORE the swap (see `start`), because
// the scheduler captures `setTimeout` at module evaluation.

function makeClock(tick) {
  let seq = 0;
  const queue = new Map();
  const ref = { now: 0 };
  return {
    ref,
    set(fn, ms) {
      const id = ++seq;
      queue.set(id, { at: ref.now + (Number(ms) || 0), fn });
      return id;
    },
    clear(id) {
      queue.delete(id);
    },
    get pending() {
      return queue.size;
    },
    /** Run every callback due within `ms`, in time order, flushing React between. */
    async advance(dom, ms, settle) {
      const target = ref.now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of queue) if (!next || t.at < next[1].at) next = [id, t];
        if (!next || next[1].at > target) break;
        ref.now = next[1].at;
        queue.delete(next[0]);
        // `poll` is async; awaiting it, then draining on a real macrotask, is
        // what makes a scenario deterministic instead of racing the next step.
        // 1183 follow-up: a poll whose read never answers (until its cap fires, which is itself in
        // this queue) is not waited for past one real macrotask, or the clock could never reach the cap.
        await dom.act(async () => {
          const ran = next[1].fn();
          if (ran && typeof ran.then === 'function') await Promise.race([ran, new Promise((r) => tick(r))]);
        });
        await settle();
      }
      ref.now = target;
    },
  };
}

/**
 * Mount JobView under a virtual clock and hand the body a driver.
 *
 * `serve` is the stubbed server and is REQUIRED UP FRONT, because the effect
 * fires its first `fetch` during mount: a test that set it inside the body
 * would be asserting against whatever the previous test left behind.
 */
async function drive(serve, body, props = {}, session = () => ({ status: 200 })) {
  return withDom(async (dom) => {
    // Load React (and the scheduler, which captures `setTimeout` at module
    // evaluation) while the REAL timers are still installed.
    await dom.act(() => {});

    const clock = makeClock((r) => realSetTimeout(r, 0));
    clockRef = clock.ref;
    fetches = [];
    probes = [];
    probeInits = [];
    fetchInits = [];
    answer = serve;
    sessionAnswer = session;

    const savedSet = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
    const savedClear = Object.getOwnPropertyDescriptor(globalThis, 'clearTimeout');
    const realSetTimeout = savedSet.value;
    /**
     * Yield a real macrotask inside act(), which drains every microtask the
     * poll chain is sitting on (`fetch` -> `res.json()` -> `setState`). Without
     * it the first poll has not finished when the test looks, so its
     * `setTimeout` is not in the queue yet and `advance()` finds nothing to do.
     */
    const settle = () => dom.act(() => new Promise((r) => realSetTimeout(r, 0)));

    Object.defineProperty(globalThis, 'setTimeout', { ...savedSet, value: (fn, ms) => clock.set(fn, ms) });
    Object.defineProperty(globalThis, 'clearTimeout', { ...savedClear, value: (id) => clock.clear(id) });
    try {
      const host = await dom.mount(React.createElement(JobView, { id: 'job-poll-1', ...props }));
      await settle();
      const api = {
        dom,
        host,
        clock,
        /** Swap the stubbed server mid-scenario (a backend recovering, a job finishing). */
        serve: (fn) => {
          answer = fn;
        },
        /** Swap the session probe's answer mid-scenario (#800). */
        session: (fn) => {
          sessionAnswer = fn;
        },
        get probeCount() {
          return probes.length;
        },
        get probeInits() {
          return probeInits;
        },
        get fetchInits() {
          return fetchInits;
        },
        text: () => host.textContent ?? '',
        has: (sel) => dom.find(sel) !== null,
        get fetchCount() {
          return fetches.length;
        },
        get fetches() {
          return fetches;
        },
        settle,
        advance: (ms) => clock.advance(dom, ms, settle),
        click: async (sel) => {
          const el = dom.find(sel);
          assert.ok(el, `no element matched ${sel}`);
          await dom.act(async () => {
            el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
          });
          await settle();
        },
      };
      return await body(api);
    } finally {
      Object.defineProperty(globalThis, 'setTimeout', savedSet);
      Object.defineProperty(globalThis, 'clearTimeout', savedClear);
      clockRef = { now: 0 };
    }
  });
}

const MIN = 60_000;
const STALLED = '[data-testid="job-stalled"]';
const UNREACHABLE = '[data-testid="job-unreachable"]';
const PLAYER = '[data-testid="player"]';
const LAPSED = '[data-testid="job-session-lapsed"]';
const NOT_AVAILABLE = '[data-testid="job-not-available"]';
const PROGRESS = '[data-testid="job-progress"]';

// ═══ the harness, pinned first ═══════════════════════════════════════════════

test('every import JobView has is stubbed or real, so a new one cannot silently crash this file', () => {
  assert.deepEqual(UNRESOLVED, [], `unstubbed: ${UNRESOLVED.join(', ')}`);
});

test('the harness really runs the effect: a healthy job reaches the page from a fetch, not a seed', async () => {
  // If this fails, every assertion below is about a component that never
  // polled, and the whole file is vacuous.
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      assert.equal(p.fetchCount, 1, 'the effect did not call fetch on mount');
      assert.ok(p.has(PROGRESS), 'a healthy job does not render progress');
      // Design audit #8: the one status line belongs to JobProgress (stubbed here, tested in
      // job-progress-copy.test.mjs); the page adds no second status line of its own.
      assert.doesNotMatch(p.text(), /Processing…|Getting your song ready/);
      await p.advance(POLL_MS);
      assert.equal(p.fetchCount, 2, 'the effect did not re-arm its timer at POLL_MS');
      await p.advance(5 * POLL_MS);
      assert.equal(p.fetchCount, 7, 'the healthy poll cadence is not POLL_MS');
    },
  );
});

// ═══ unreachable: the panel appears, on ANY failure, after exactly 5 ═════════

test('five failed polls put the unreachable panel on the page', async () => {
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      assert.equal(p.has(UNREACHABLE), false, 'one failure is not an outage');
      assert.match(p.text(), /Loading…/, 'a failed first poll must not be rendered as a job');
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.equal(p.fetchCount, 5);
      assert.ok(p.has(UNREACHABLE), 'five consecutive failures did not reach the unreachable panel');
      assert.doesNotMatch(p.text(), /Processing…|Getting your song ready/, 'a failed poll is still being rendered as progress');
    },
  );
});

test('FOUR failed polls do NOT: the budget is 5, and nothing here reads the constant', async () => {
  // Deliberately written with literals. Every other sequence test loops to
  // MAX_CONSECUTIVE_FAILURES, so raising it to 50 keeps them green while the
  // user waits 200 s instead of 16 s for the page to admit anything is wrong.
  assert.equal(MAX_CONSECUTIVE_FAILURES, 5, 'the budget changed: this scenario was written for 5');
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < 3; i++) await p.advance(BACKOFF_POLL_MS);
      assert.equal(p.fetchCount, 4);
      assert.equal(p.has(UNREACHABLE), false, 'the page gave up after 4 failures, not 5');
      await p.advance(BACKOFF_POLL_MS);
      assert.equal(p.fetchCount, 5);
      assert.ok(p.has(UNREACHABLE), 'the page did not give up after 5 failures');
    },
  );
});

test('the failure count ACCUMULATES across polls: it is not reset each time round', async () => {
  // The mutation this exists for sets `failures = 0` at the top of every poll.
  // The panel then never appears, however long the outage lasts, and every test
  // that only drives five polls and asserts "no panel yet" still passes.
  await drive(
    () => ({ status: 503 }),
    async (p) => {
      for (let i = 0; i < 20; i++) await p.advance(BACKOFF_POLL_MS + SLOW_POLL_MS);
      assert.ok(p.fetchCount >= 20, `precondition: at least 20 polls happened, got ${p.fetchCount}`);
      assert.ok(
        p.has(UNREACHABLE),
        `after ${p.fetchCount} consecutive failed polls the page still shows no outage: the failure count is being reset`,
      );
    },
  );
});

test('a mid-outage success resets the budget, so a flapping backend never trips the panel', async () => {
  let n = 0;
  await drive(
    () => (++n % 4 === 0 ? { body: job('separating') } : { status: 500 }),
    async (p) => {
      for (let i = 0; i < 30; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.fetchCount > 20, 'precondition: the scenario actually polled');
      assert.equal(p.has(UNREACHABLE), false, 'a success every 4th poll must keep resetting the count');
    },
  );
});

test('unreachable is not a synonym for 500: a network rejection, a 502 and a bad body reach it too', async () => {
  // A mutation that fires `unreachable` only on `status === 500` survives every
  // other sequence test in this file, because they all use a 500.
  for (const [what, make] of [
    ['fetch rejected (offline / DNS / CORS)', () => new TypeError('Failed to fetch')],
    ['502 bad gateway', () => ({ status: 502 })],
    ['429 rate limited', () => ({ status: 429 })],
    ['200 whose body is not a job', () => ({ status: 200, body: { error_code: 'INTERNAL_ERROR' } })],
    ['200 that is not JSON at all', () => ({ status: 200, badJson: true })],
  ]) {
    await drive(make, async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.equal(p.fetchCount, 5, `${what}: the scenario did not reach 5 polls`);
      assert.ok(p.has(UNREACHABLE), `${what} never reached the unreachable panel`);
    });
  }
});

test('the panel says WHOSE fault it is: a 500 is ours, a rejected fetch may be the connection', async () => {
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      const t = p.text();
      assert.match(t, /\(500\)/, 'the status our server actually gave is not on the page');
      assert.doesNotMatch(t, /Check your connection/, "a 500 is being blamed on the user's connection");
    },
  );
  await drive(
    () => new TypeError('Failed to fetch'),
    async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.match(p.text(), /Check your connection/, 'a real network failure may say so');
    },
  );
});

test('#642: a 429 with Retry-After says to wait, waits that long, and never blames us or the connection', async () => {
  let n = 0;
  await drive(
    () => (++n === 1 ? { status: 429, headers: { 'retry-after': '45' } } : { body: job('separating') }),
    async (p) => {
      assert.ok(p.has(UNREACHABLE), 'told to wait 45 s: say so now, not after 45 s of "Loading…"');
      const panel = p.dom.find(UNREACHABLE);
      assert.match(panel.textContent, /Please wait a little: this page then checks again by itself\. Your song is not affected\./);
      assert.doesNotMatch(panel.textContent, /our fault|error \(429\)|Check your connection/);
      assert.equal(panel.querySelector('button'), null, 'no button that asks again at once');
      await p.advance(44_000);
      assert.equal(p.fetchCount, 1, 'asked again before Retry-After was over');
      await p.advance(1_000);
      assert.equal(p.fetchCount, 2);
      assert.equal(p.has(UNREACHABLE), false, 'the page heals by itself');
      assert.ok(p.has(PROGRESS));
    },
  );
});

test('#642: a short Retry-After over a song on screen just waits, with no panel', async () => {
  let n = 0;
  await drive(
    () => (++n === 2 ? { status: 429, headers: { 'retry-after': '10' } } : { body: job('separating') }),
    async (p) => {
      await p.advance(POLL_MS);
      assert.equal(p.fetchCount, 2);
      assert.ok(p.has(PROGRESS) && !p.has(UNREACHABLE));
      await p.advance(9_000);
      assert.equal(p.fetchCount, 2, 'waited for Retry-After, not the 4 s back-off');
      await p.advance(1_000);
      assert.equal(p.fetchCount, 3);
    },
  );
});

test('#649: only a 5xx is "our fault"; a 401 and a 429 with no Retry-After are not', async () => {
  for (const [status, ours, wait] of [[500, true, false], [401, false, false], [429, false, true]]) {
    await drive(
      () => ({ status }),
      async (p) => {
        for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
        const t = p.dom.find(UNREACHABLE).textContent;
        assert.equal(/our fault/.test(t), ours, `${status}: ${t}`);
        assert.equal(/Please wait a little/.test(t), wait, `${status}: ${t}`);
      },
    );
  }
});

// ═══ R3 — a short outage self-heals, WITHOUT a click ═════════════════════════

test('REGRESSION 3: five 500s then recovery heals the page on its own', async () => {
  // Base self-healed because it never stopped polling. The first version of this
  // feature returned from the effect on `unreachable`, so the panel stayed up
  // until the user clicked "Try again" — review measured 31 minutes of it.
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE), 'precondition: the outage panel is up');
      const atPanel = p.fetchCount;

      // the backend comes back. NOBODY CLICKS ANYTHING.
      p.serve(() => ({ body: job('done') }));
      await p.advance(SLOW_POLL_MS);

      assert.ok(p.fetchCount > atPanel, `the page stopped polling: fetch count frozen at ${atPanel}`);
      assert.equal(p.has(UNREACHABLE), false, 'the stale "we can\'t get an update" claim was never retracted');
      assert.ok(p.has(PLAYER), 'the finished track never appeared');
    },
  );
});

test('the slow poll keeps running for as long as the outage lasts, and stays slow', async () => {
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      const atPanel = p.fetchCount;
      await p.advance(10 * SLOW_POLL_MS);
      const after = p.fetchCount - atPanel;
      assert.ok(after >= 9, `expected ~10 slow polls in 10 intervals, got ${after}`);
      assert.ok(after <= 12, `the "slow" poll is not slow: ${after} polls in 10 intervals`);
    },
  );
});

test('"Try again" still works, so the manual path back is not the only path back', async () => {
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE));
      p.serve(() => ({ body: job('done') }));
      await p.click('[data-testid="job-unreachable"] button');
      assert.equal(p.has(UNREACHABLE), false);
      assert.ok(p.has(PLAYER));
    },
  );
});

// ═══ stalled: the panel, the threshold, and R2 ═══════════════════════════════

test('a job queued past the threshold gets the stall panel, and it names the queue', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      assert.equal(p.has(STALLED), false, 'a fresh queued job is not stalled');
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'a job queued past the threshold never reached the stall panel');
      assert.match(p.text(), /waiting in line for more than 90 minutes/);
      assert.equal(p.has(PROGRESS), false, 'a progress bar over a stalled job is the lie this replaced');
    },
  );
});

test('THE BETA BLOCKER: a job queued 21 minutes behind one other job is left alone', async () => {
  // The threshold was derived from `replicate_client.py`'s CODE DEFAULT of 55 s
  // and landed at 20 min. The deployed REPLICATE_DEADLINE is 300, so one job
  // ahead can hold the single worker for 74 min; on a ten-tester beta, queueing
  // behind one job is the NORMAL case and this panel fired on healthy jobs.
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(21 * MIN);
      assert.equal(p.has(STALLED), false, 'a healthy queued job is being called stalled');
      assert.ok(p.has(PROGRESS), 'a healthy queued job should still show progress');
      await p.advance(60 * MIN);
      assert.equal(p.has(STALLED), false, 'still healthy at 81 minutes: one job ahead can take 74');
    },
  );
});

test('REGRESSION 2: a job that stalls and THEN finishes still renders, unaided', async () => {
  // The scenario review measured on the PR: the page showed "nothing has picked
  // it up" and then stopped polling — fetch count frozen — so the track that
  // finished four minutes later never appeared at all.
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'precondition: the stall panel is up');
      const atPanel = p.fetchCount;

      // the worker gets to it and finishes. NOBODY CLICKS ANYTHING.
      p.serve(() => ({ body: job('done') }));
      await p.advance(4 * MIN);

      assert.ok(p.fetchCount > atPanel, `the page stopped polling: fetch count frozen at ${atPanel}`);
      assert.ok(p.has(PLAYER), 'the finished track never appeared');
      assert.equal(p.has(STALLED), false, 'the page still claims nothing has picked it up');
    },
  );
});

test('a stalled job that resumes WITHOUT finishing also retracts the claim', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED));
      // the worker claims it: fresh updated_at, active status
      p.serve((_n, now) => ({ body: job('separating', { updated_at: new Date(SERVER_NOW + now).toISOString() }) }));
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(STALLED), false, 'the stall claim outlived the thing it described');
      assert.ok(p.has(PROGRESS));
    },
  );
});

test('the stalled poll keeps running, so the panel is a notice and not a stop', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      const atPanel = p.fetchCount;
      await p.advance(5 * SLOW_POLL_MS);
      assert.ok(p.fetchCount >= atPanel + 4, `the stalled page stopped asking: ${atPanel} -> ${p.fetchCount}`);
    },
  );
});

test('an ACTIVE job gone quiet stalls on the reaper window, with its own sentence', async () => {
  await drive(
    // updated_at never moves while the status stays active: a wedged worker.
    () => ({ body: job('separating') }),
    async (p) => {
      await p.advance(12 * MIN);
      assert.ok(p.has(STALLED), 'an active job quiet for 12 min is past the 11 min reaper window');
      assert.match(p.text(), /stopped making progress more than 11 minutes ago/);
      assert.doesNotMatch(p.text(), /waiting in line/);
    },
  );
});

// ═══ the branches that must still stop ═══════════════════════════════════════

test('a done job stops the poll for good: nothing keeps asking about a finished track', async () => {
  await drive(
    () => ({ body: job('done') }),
    async (p) => {
      assert.ok(p.has(PLAYER));
      const at = p.fetchCount;
      await p.advance(20 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, at, 'a finished job is still being polled');
      assert.equal(p.clock.pending, 0, 'a timer is still armed over a finished job');
    },
  );
});

test('a signed-OUT page (demo) stops at the first 404 and says the job is gone', async () => {
  await drive(
    () => ({ status: 404, body: { error_code: 'NOT_FOUND' } }),
    async (p) => {
      assert.match(p.text(), /We couldn't find that song\./);
      assert.match(p.text(), /On Free, files are deleted after 7 days, so it may have expired\./, 'the missing-song line names Free\'s 7 days');
      assert.doesNotMatch(p.text(), /\bjob\b/i, 'a missing song still says job');
      assert.equal(p.has(UNREACHABLE), false, 'a 404 is "gone", not "unreachable"');
      assert.equal(p.has(LAPSED), false);
      assert.equal(p.fetchCount, 1, 'a signed-out 404 was re-asked');
      assert.equal(p.has(NOT_AVAILABLE), false, 'a signed-out page said "not available"');
      assert.doesNotMatch(p.text(), /Sign in again/);
      await p.advance(20 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, 1, 'a 404 job is still being polled');
      assert.equal(p.probeCount, 0, 'a signed-out page asked about a session it does not have');
    },
    { signedIn: false },
  );
});

// #800. Production defaults: NO props injected, so signedIn is JobView's own default (true).
// The route answers the SAME 404 for gone / not yours / no session; the probe tells them apart.
const NF = () => ({ status: 404, body: { error_code: 'NOT_FOUND' } });
const LIVE = () => ({ status: 200, body: { user_id: 'u-1', email: 'a@example.com' } });
const NO_SESSION = () => ({ status: 401, body: { error: 'unauthenticated' } });
const NOT_AVAILABLE_TEXT = "This song isn't available.It may have been deleted, or the link may be wrong or for another account.Go to your song library";

// #870 N1: the FIRST live-session 404 is re-polled once (the route's own getUser() can fail
// for a moment); only the SECOND shows the panel.
const notAvailableAfterRecheck = async (p) => {
  assert.equal(p.fetchCount, 1, 'more than one job poll before the re-check');
  assert.equal(p.probeCount, 1, 'the session was not probed exactly once');
  assert.equal(p.has(NOT_AVAILABLE), false, '"not available" on ONE 404: a transient auth error would stop the owner\'s song');
  assert.equal(p.has(LAPSED), false);
  assert.equal(p.has(UNREACHABLE), false);
  await p.advance(NOT_AVAILABLE_RECHECK_MS - 1);
  assert.equal(p.fetchCount, 1, 're-checked before NOT_AVAILABLE_RECHECK_MS');
  await p.advance(1);
  assert.equal(p.fetchCount, 2, 'did not re-check the 404 at NOT_AVAILABLE_RECHECK_MS');
  assert.equal(p.probeCount, 2, 'the second 404 was not probed');
  // Retro of #870, N2 (F4): the probe is never answered from a cache.
  for (const init of p.probeInits) assert.equal(init?.cache, 'no-store', 'the session probe may be cached');
  assert.ok(p.has(NOT_AVAILABLE), 'no "not available" panel after the SECOND 404 with a live session');
  const panel = p.dom.find(NOT_AVAILABLE);
  assert.equal(panel.getAttribute('role'), 'alert');
  assert.equal(panel.textContent, NOT_AVAILABLE_TEXT);
  assert.equal(p.dom.find(`${NOT_AVAILABLE} a`).getAttribute('href'), '/history');
  assert.equal(p.has(LAPSED), false, 'offered sign-in to a signed-in visitor');
  assert.doesNotMatch(p.text(), /Sign in|signed out|We couldn't find|On Free, files are deleted/);
  assert.equal(p.has(UNREACHABLE), false);
  // #892: a panel, not a stop. It keeps asking at SLOW_POLL_MS, one poll + one probe each
  // time, with no new re-check: a further live 404 keeps the panel.
  await p.advance(SLOW_POLL_MS - 1);
  assert.equal(p.fetchCount, 2, 'polled under the panel before SLOW_POLL_MS');
  await p.advance(1);
  assert.equal(p.fetchCount, 3, 'expected a third poll at SLOW_POLL_MS under the "not available" panel, but the panel stopped the poll');
  assert.equal(p.probeCount, 3, 'the slow poll\'s 404 was not probed');
  assert.ok(p.has(NOT_AVAILABLE), 'the panel dropped on a further live 404');
  await p.advance(NOT_AVAILABLE_RECHECK_MS);
  assert.equal(p.fetchCount, 3, 'a further live 404 under the panel started a fresh re-check');
  await p.advance(18 * SLOW_POLL_MS);
  assert.equal(p.fetchCount, 21, 'expected exactly one poll per SLOW_POLL_MS under the panel (21 after 18 more)');
  assert.equal(p.clock.pending, 1, 'expected exactly one slow-poll timer armed under the panel');
  return p.dom.find(NOT_AVAILABLE).outerHTML;
};

test('default props, signed in + GONE job: "This song isn\'t available" after one re-check, library link, keeps asking slowly', async () => {
  await drive(NF, notAvailableAfterRecheck, {}, LIVE);
});

test('default props, signed in: a TRANSIENT 404 (live session) then 200: no panel, polling continues (#870 N1)', async () => {
  await drive(
    (n) => (n === 1 ? NF() : { body: job('separating') }),
    async (p) => {
      assert.equal(p.has(NOT_AVAILABLE), false, '"not available" on a single 404');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.equal(p.fetchCount, 2);
      assert.equal(p.probeCount, 1, 'probed the session on a healthy poll');
      assert.equal(p.has(NOT_AVAILABLE), false, '"not available" over the owner\'s running song');
      assert.ok(p.has(PROGRESS), 'the running song did not come back');
      await p.advance(POLL_MS);
      assert.equal(p.fetchCount, 3, 'polling stopped after the re-check succeeded');
      // A later lone 404 is again only a re-check, not the panel: the flag reset on the 200.
      p.serve(NF);
      await p.advance(POLL_MS);
      assert.equal(p.has(NOT_AVAILABLE), false, 'the re-check flag outlived the 200 between two 404s');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
    },
    {},
    LIVE,
  );
});

test('default props, signed in: 404, 500, 404 is two separate re-checks, not "not available"', async () => {
  await drive(
    (n) => (n === 2 ? { status: 500 } : NF()),
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS); // 500
      await p.advance(BACKOFF_POLL_MS); // 404 again: only a re-check
      assert.equal(p.fetchCount, 3);
      assert.equal(p.has(NOT_AVAILABLE), false, 'a 5xx between two 404s counted as the re-check');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
    },
    {},
    LIVE,
  );
});

// ─── #892 / #894: "not available" recovers; a 404/5xx alternation still says unreachable ──

test('#892: two transient auth failures a second apart: the panel heals itself when the song answers', async () => {
  // separating, 404 (live), 404 (live), separating, done: the issue's scenario.
  await drive(
    (n) => (n === 2 || n === 3 ? NF() : n === 5 ? { body: job('done') } : { body: job('separating') }),
    async (p) => {
      assert.ok(p.has(PROGRESS), 'setup: progress should be up');
      await p.advance(POLL_MS + NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: two live 404s in a row show the panel');
      assert.equal(p.fetchCount, 3);
      await p.advance(SLOW_POLL_MS - 1);
      assert.equal(p.fetchCount, 3, 'polled under the panel before SLOW_POLL_MS');
      await p.advance(1);
      assert.equal(p.fetchCount, 4, 'the panel stopped the poll: only a reload could clear it');
      assert.equal(p.has(NOT_AVAILABLE), false, 'the song answered but "not available" stayed up');
      assert.ok(p.has(PROGRESS), 'the running song did not come back');
      await p.advance(POLL_MS);
      assert.ok(p.has(PLAYER), 'the finished song never reached the page');
      assert.equal(p.has(NOT_AVAILABLE), false);
      assert.equal(p.probeCount, 2, 'probed the session on a healthy poll');
      assert.equal(p.clock.pending, 0, 'a finished song kept polling');
    },
    {},
    LIVE,
  );
});

test('#892: a failed poll under "not available" leaves the panel up and keeps retrying; a lapsed session replaces it', async () => {
  await drive(
    NF,
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel should be up');
      p.serve(() => ({ status: 500 }));
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.fetchCount, 3);
      assert.ok(p.has(NOT_AVAILABLE), 'one 5xx took the panel down (it proves nothing)');
      assert.doesNotMatch(p.text(), /Loading/, 'a 5xx swapped the panel for "Loading…"');
      for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i++) await p.advance(BACKOFF_POLL_MS);
      assert.equal(p.fetchCount, 2 + MAX_CONSECUTIVE_FAILURES, 'stopped retrying under the panel');
      assert.ok(p.has(NOT_AVAILABLE), 'a run of 5xx took the panel down');
      // A re-check under the panel (5xx reset the flag) keeps it up too.
      p.serve(NF);
      await p.advance(SLOW_POLL_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'the re-check took the panel down');
      p.session(NO_SESSION);
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(LAPSED), 'a lapsed session did not replace "not available"');
      assert.equal(p.has(NOT_AVAILABLE), false);
    },
    {},
    LIVE,
  );
});

test('#894: 500, 404 (live), 500, 404 (live)... reaches "We can\'t get an update" and stays there', async () => {
  await drive(
    (n) => (n % 2 === 1 ? { status: 500 } : NF()),
    async (p) => {
      // 500 at 0; then 404 after BACKOFF, 500 after the 1 s re-check, and so on.
      for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i++) {
        assert.equal(p.has(UNREACHABLE), false, `unreachable after only ${i} 5xx`);
        await p.advance(BACKOFF_POLL_MS); // 404, live: a re-check only
        assert.equal(p.has(NOT_AVAILABLE), false, '"not available" between two 5xx');
        await p.advance(NOT_AVAILABLE_RECHECK_MS); // 500
      }
      assert.equal(p.fetchCount, 2 * MAX_CONSECUTIVE_FAILURES - 1);
      assert.ok(p.has(UNREACHABLE), 'a 404/5xx alternation never said it cannot get an update');
      assert.match(p.text(), /\(500\)/);
      await p.advance(SLOW_POLL_MS); // 404, live: re-check, claims nothing
      assert.ok(p.has(UNREACHABLE), 'a re-check retracted "can\'t get an update"');
      await p.advance(NOT_AVAILABLE_RECHECK_MS); // 500 again: still unreachable
      assert.ok(p.has(UNREACHABLE));
      assert.equal(p.has(NOT_AVAILABLE), false);
      const at = p.fetchCount;
      await p.advance(SLOW_POLL_MS - 1);
      assert.equal(p.fetchCount, at, 'the unreachable page did not slow down');
    },
    {},
    LIVE,
  );
});

// ─── review round 1 of #937 (sonnet B1/B2, fable B1/B2): every answer that must take the
// panel down is pinned, and so is the slow-poll timer being cancelled on an id change ──

test('#892: a song that finishes while "not available" is up replaces it with the player', async () => {
  // sonnet B1 (M11): `terminal` also stops the poll, so a missed retraction hides a finished,
  // paid-for song behind "This song isn't available" for good.
  await drive(
    (n) => (n === 1 ? { body: job('separating') } : n === 2 || n === 3 ? NF() : { body: job('done') }),
    async (p) => {
      await p.advance(POLL_MS + NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel up');
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(NOT_AVAILABLE), false, 'panel stuck after done');
      assert.ok(p.has(PLAYER), 'finished song hidden');
      assert.equal(p.clock.pending, 0);
    },
    {},
    LIVE,
  );
});

test('#892: a gone-looking song whose next answer is done shows the player, and stops', async () => {
  // fable B1 (a) (F3): the panel from the first two polls, then `done` directly.
  await drive(
    (n) => (n <= 2 ? NF() : { body: job('done') }),
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel up');
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(NOT_AVAILABLE), false, 'a done answer left "not available" up');
      assert.ok(p.has(PLAYER), 'the finished song is hidden behind "not available"');
      assert.equal(p.clock.pending, 0, 'a finished song kept polling');
    },
    {},
    LIVE,
  );
});

test('#892: a STALLED answer under "not available" replaces it with the stall panel', async () => {
  // fable B1 (b) (F4).
  await drive(
    NF,
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel up');
      p.serve((_n, now) => ({
        body: job('queued', { updated_at: new Date(SERVER_NOW + now - QUEUED_STALL_MS - MIN).toISOString() }),
      }));
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(NOT_AVAILABLE), false, 'a stalled answer left "not available" up');
      assert.ok(p.has(STALLED), 'the stalled job did not show its stall panel');
    },
    {},
    LIVE,
  );
});

test('#892: a lapsed session under "not available" takes its flag down, so a later 5xx shows neither panel', async () => {
  // fable B1 (c) (F2): the existing #892 test stops at LAPSED, where render order hides the
  // flag; a 5xx clears LAPSED but proves nothing, so a leaked flag would show here.
  await drive(
    NF,
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel up');
      p.session(NO_SESSION);
      await p.advance(SLOW_POLL_MS);
      assert.ok(p.has(LAPSED), 'setup: lapsed panel up');
      p.serve(() => ({ status: 500 }));
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(LAPSED), false, 'a 5xx left the lapsed panel up');
      assert.equal(p.has(NOT_AVAILABLE), false, 'the "not available" flag survived the lapsed answer');
    },
    {},
    LIVE,
  );
});

test('#892: lapsed then live again: no stale "not available" during the re-check', async () => {
  // sonnet B2 (M9): the first live 404 after a lapsed stretch is a re-check that claims nothing.
  await drive(
    NF,
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
      p.session(NO_SESSION);
      await p.advance(SLOW_POLL_MS);
      assert.ok(p.has(LAPSED));
      p.session(LIVE);
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(NOT_AVAILABLE), false, 'stale panel before re-check confirmed');
    },
    {},
    LIVE,
  );
});

test('#892: the slow-poll timer under "not available" is cancelled when the id changes', async () => {
  // fable B2 (F1): the timer must live in `timer.current`, or the old id is polled again
  // 30 s after the page moved on.
  await drive(
    NF,
    async (p) => {
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: panel up');
      p.serve(() => ({ body: job('done', { id: 'job-poll-9' }) }));
      const at = p.fetchCount;
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-9' }));
      await p.settle();
      assert.equal(p.clock.pending, 0, 'the old id\'s slow-poll timer survived the id change');
      await p.advance(2 * SLOW_POLL_MS);
      assert.deepEqual(
        p.fetches.slice(at).filter((u) => !/job-poll-9/.test(String(u))),
        [],
        'the old id was polled after the page moved on',
      );
    },
    {},
    LIVE,
  );
});

// ─── retro of #870 / #875 (fable): the re-check, pinned on every path it touches ──────

test('retro #870 B1: separating, 404 (live session), separating, separating, done: the song arrives, no panel', async () => {
  // The reviewer's scenario: one transient auth failure on the job poll while the probe
  // succeeds. Before #875 this showed "This song isn't available" and stopped for good.
  await drive(
    (n) => (n === 2 ? NF() : n === 5 ? { body: job('done') } : { body: job('separating') }),
    async (p) => {
      assert.ok(p.has(PROGRESS), 'setup: progress should be up');
      await p.advance(POLL_MS); // the 404, probe 200: a re-check only
      assert.equal(p.fetchCount, 2);
      assert.equal(p.probeCount, 1);
      assert.equal(p.has(NOT_AVAILABLE), false, '"not available" on one transient 404 over a running song');
      assert.equal(p.probeInits[0]?.cache, 'no-store', 'the session probe may be cached');
      await p.advance(NOT_AVAILABLE_RECHECK_MS); // separating again
      assert.equal(p.fetchCount, 3, 'the re-check poll did not run');
      assert.equal(p.has(NOT_AVAILABLE), false);
      assert.ok(p.has(PROGRESS), 'progress did not come back after the re-check');
      await p.advance(POLL_MS); // separating
      await p.advance(POLL_MS); // done
      assert.equal(p.fetchCount, 5, 'polling stopped before the song finished');
      assert.ok(p.has(PLAYER), 'the finished song never reached the page');
      assert.equal(p.has(NOT_AVAILABLE), false);
      await p.advance(60 * MIN);
      assert.equal(p.fetchCount, 5, 'a finished song kept polling');
      assert.equal(p.probeCount, 1, 'probed the session on a healthy poll');
      assert.equal(p.clock.pending, 0);
    },
    {},
    LIVE,
  );
});

test('retro #875 F5: the re-check flag is per run, so a new id during a re-check starts its own', async () => {
  await drive(
    NF,
    async (p) => {
      assert.equal(p.fetchCount, 1);
      assert.equal(p.has(NOT_AVAILABLE), false, 'setup: the first 404 is only a re-check');
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.fetchCount, 2, 'the new id was not fetched');
      assert.match(p.fetches.at(-1), /job-poll-2/);
      assert.equal(p.has(NOT_AVAILABLE), false, 'the re-check flag crossed an id change');
      await p.advance(NOT_AVAILABLE_RECHECK_MS - 1);
      assert.equal(p.fetchCount, 2, "the old id's re-check timer survived the id change");
      await p.advance(1);
      assert.equal(p.fetchCount, 3);
      assert.match(p.fetches.at(-1), /job-poll-2/);
      assert.ok(p.has(NOT_AVAILABLE), "no panel after the new id's own re-check");
    },
    {},
    LIVE,
  );
});

test('retro #875 F5: "Check again" also starts a fresh re-check', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'setup: stall panel should be up');
      p.serve(NF);
      const before = p.fetchCount;
      for (let i = 0; i < 31 && p.fetchCount === before; i++) await p.advance(1000);
      assert.equal(p.fetchCount, before + 1, 'setup: exactly one more poll (a live 404: re-check armed)');
      assert.equal(p.has(NOT_AVAILABLE), false);
      await p.click(`${STALLED} button`); // "Check again": a new effect run, which polls at once
      assert.equal(p.fetchCount, before + 2, '"Check again" did not poll');
      assert.equal(p.has(NOT_AVAILABLE), false, 'the re-check flag crossed "Check again"');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.equal(p.fetchCount, before + 3);
      assert.ok(p.has(NOT_AVAILABLE), 'no panel after the new run\'s own re-check');
    },
    {},
    LIVE,
  );
});

test('retro #875 F7: a stall panel survives the re-check of one live 404', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'setup: stall panel should be up');
      p.serve(NF);
      const before = p.fetchCount;
      for (let i = 0; i < 31 && p.fetchCount === before; i++) await p.advance(1000);
      assert.equal(p.fetchCount, before + 1, 'setup: exactly one more poll');
      assert.equal(p.probeCount, 1);
      assert.ok(p.has(STALLED), 'the re-check took down the stall panel');
      assert.equal(p.has(NOT_AVAILABLE), false);
      p.serve(() => ({ body: job('queued') }));
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(STALLED), 'the stall panel did not hold through the re-check');
      p.serve(NF);
      const again = p.fetchCount;
      for (let i = 0; i < 31 && p.fetchCount === again; i++) await p.advance(1000);
      assert.equal(p.fetchCount, again + 1, 'setup: exactly one more poll');
      assert.equal(p.has(NOT_AVAILABLE), false, 'the re-check flag survived a stalled step');
      assert.ok(p.has(STALLED));
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
    },
    {},
    LIVE,
  );
});

test('retro #875 F12: a lapsed step between two live 404s resets the re-check', async () => {
  await drive(
    NF,
    async (p) => {
      assert.equal(p.has(NOT_AVAILABLE), false, 'setup: first live 404 is a re-check');
      p.session(NO_SESSION);
      await p.advance(NOT_AVAILABLE_RECHECK_MS); // 404, no session
      assert.ok(p.has(LAPSED), 'setup: lapsed panel should be up');
      p.session(LIVE);
      await p.advance(SLOW_POLL_MS); // 404, live again
      assert.equal(p.fetchCount, 3);
      assert.equal(p.has(LAPSED), false);
      assert.equal(p.has(NOT_AVAILABLE), false, 'the re-check flag survived a lapsed step');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
    },
    {},
    LIVE,
  );
});

test("default props, signed in + SOMEONE ELSE'S job: the identical panel (never says which)", async () => {
  // The route's answer for another account's job is the same 404 NOT_FOUND as for a gone one
  // (test/job-access-routes.test.mjs); render both and compare the whole panel byte for byte.
  const gone = await drive(NF, notAvailableAfterRecheck, {}, LIVE);
  const theirs = await drive(NF, notAvailableAfterRecheck, { id: 'someone-elses-job' }, LIVE);
  assert.equal(theirs, gone, 'a not-yours job reads differently from a gone one');
});

test('default props, LAPSED session (probe 401): "Sign in again" at the first 404, back to this job', async () => {
  await drive(
    NF,
    async (p) => {
      assert.equal(p.fetchCount, 1);
      assert.equal(p.probeCount, 1);
      assert.ok(p.has(LAPSED), 'no sign-in prompt after a 404 with no session');
      const panel = p.dom.find(LAPSED);
      assert.equal(panel.getAttribute('role'), 'alert', 'the lapsed panel is not announced');
      assert.equal(
        panel.textContent,
        "You've been signed out.Sign in again to see this song. If it's still processing, it keeps going while you're signed out.Sign in again",
      );
      assert.equal(p.dom.find(`${LAPSED} a`).getAttribute('href'), '/login?return_to=%2Fjobs%2Fjob-poll-1');
      assert.equal(p.has(NOT_AVAILABLE), false, 'said "not available" when the session is the problem');
      assert.doesNotMatch(p.text(), /\bjob\b|track/);
    },
    {},
    NO_SESSION,
  );
});

test('LAPSED session with the page\'s sign-in link: "Sign in again" keeps the set the song was opened from', async () => {
  const signInHref = '/login?return_to=%2Fjobs%2Fjob-poll-1%3Fset%3Ddemo';
  await drive(
    NF,
    async (p) => {
      assert.ok(p.has(LAPSED), 'no sign-in prompt after a 404 with no session');
      assert.equal(p.dom.find(`${LAPSED} a`).getAttribute('href'), signInHref);
    },
    { signInHref },
    NO_SESSION,
  );
});

test('default props: the session probe FAILING claims nothing: retries, then the unreachable panel', async () => {
  for (const session of [() => ({ status: 503 }), () => new TypeError('fetch failed')]) {
    await drive(
      NF,
      async (p) => {
        assert.equal(p.has(LAPSED), false, 'offered sign-in without knowing the session is gone');
        assert.equal(p.has(NOT_AVAILABLE), false, 'said "not available" without knowing the session is live');
        await p.advance(BACKOFF_POLL_MS - 1);
        assert.equal(p.fetchCount, 1, 'rechecked early');
        await p.advance(1);
        assert.equal(p.fetchCount, 2, 'did not retry at BACKOFF_POLL_MS');
        for (let i = 2; i < MAX_CONSECUTIVE_FAILURES; i++) await p.advance(BACKOFF_POLL_MS);
        assert.ok(p.has(UNREACHABLE), 'a run of failed probes never said it cannot get an update');
        assert.equal(p.has(LAPSED), false);
        // The probe recovering resolves it once the re-check confirms (#894: a re-check alone
        // claims nothing, so it neither shows nor retracts a panel).
        p.session(LIVE);
        await p.advance(SLOW_POLL_MS);
        assert.equal(p.has(NOT_AVAILABLE), false, '"not available" before the re-check');
        assert.ok(p.has(UNREACHABLE), 'a re-check alone retracted "can\'t get an update"');
        await p.advance(NOT_AVAILABLE_RECHECK_MS);
        assert.ok(p.has(NOT_AVAILABLE));
        assert.equal(p.has(UNREACHABLE), false, 'the server answered, so "can\'t get an update" is stale');
      },
      {},
      session,
    );
  }
});

test('default props: the lapsed panel keeps polling at SLOW_POLL_MS, and the job appearing clears it', async () => {
  await drive(
    NF,
    async (p) => {
      const at = p.fetchCount;
      await p.advance(SLOW_POLL_MS - 1);
      assert.equal(p.fetchCount, at, 'polled before SLOW_POLL_MS');
      await p.advance(1);
      assert.equal(p.fetchCount, at + 1, 'stopped polling under the lapsed panel');
      p.serve(() => ({ body: job('separating') }));
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(LAPSED), false, 'panel not retracted when the job came back');
      assert.ok(p.has(PROGRESS));
    },
    {},
    NO_SESSION,
  );
});

test('default props: signing in elsewhere to a GONE job swaps the lapsed panel for "not available"', async () => {
  await drive(
    NF,
    async (p) => {
      assert.ok(p.has(LAPSED), 'setup: lapsed panel should be up');
      p.session(LIVE);
      await p.advance(SLOW_POLL_MS);
      assert.equal(p.has(LAPSED), false, 'lapsed panel left up under a live session');
      // Retro of #875, N1 (F12): the first live 404 after a lapsed stretch is only a re-check.
      assert.equal(p.has(NOT_AVAILABLE), false, '"not available" on the first live 404 after a lapsed session');
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
      const at = p.fetchCount;
      await p.advance(5 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, at + 5, 'the "not available" panel did not keep asking slowly (#892)');
      assert.ok(p.has(NOT_AVAILABLE));
    },
    {},
    NO_SESSION,
  );
});

// #641 (opus R1 B1): the lapsed panel must come down on EVERY outcome that is not another
// 404 with no session, not only on a healthy job.
const lapsed = (body) => drive(NF, async (p) => {
  assert.ok(p.has(LAPSED), 'setup: panel should be up');
  await body(p);
}, {}, NO_SESSION);

test('default props: the session coming back to a FAILED job clears the lapsed panel and stops', async () => {
  await lapsed(async (p) => {
    p.serve(() => ({ body: job('failed', { error_message_user: 'That file could not be read.' }) }));
    await p.advance(SLOW_POLL_MS);
    assert.equal(p.has(LAPSED), false, 'lapsed panel stuck over a failed job');
    assert.match(p.text(), /That file could not be read\./);
    const at = p.fetchCount;
    await p.advance(5 * SLOW_POLL_MS);
    assert.equal(p.fetchCount, at, 'terminal job kept polling');
  });
});

test('default props: a 5xx after the lapsed panel clears it (the run is broken) and keeps retrying', async () => {
  await lapsed(async (p) => {
    p.serve(() => ({ status: 500, body: { error_code: 'X' } }));
    await p.advance(SLOW_POLL_MS);
    assert.equal(p.has(LAPSED), false, 'lapsed panel left up after a 5xx');
    const at = p.fetchCount;
    await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.fetchCount, at + 1, 'polling stopped after the 5xx');
  });
});

test('default props: a STALLED job after the lapsed panel clears it and keeps polling', async () => {
  await lapsed(async (p) => {
    p.serve((_n, now) => ({
      body: job('queued', { updated_at: new Date(SERVER_NOW + now - QUEUED_STALL_MS - MIN).toISOString() }),
    }));
    await p.advance(SLOW_POLL_MS);
    assert.equal(p.has(LAPSED), false, 'lapsed panel left up over a stalled job');
    assert.ok(p.has(STALLED));
    const at = p.fetchCount;
    await p.advance(SLOW_POLL_MS);
    assert.equal(p.fetchCount, at + 1, 'polling stopped under the stall panel');
  });
});

test('default props: a healthy job, then a 404 with a live session: "not available" replaces progress', async () => {
  await drive(
    (n) => (n === 1 ? { body: job('separating') } : NF()),
    async (p) => {
      assert.ok(p.has(PROGRESS), 'setup: progress should be up');
      assert.equal(p.probeCount, 0, 'probed the session on a healthy poll');
      await p.advance(POLL_MS);
      // Retro of #875, N3 (F10): the running song stays on screen for the re-check second.
      assert.ok(p.has(PROGRESS), 'progress dropped during the re-check');
      assert.equal(p.has(NOT_AVAILABLE), false);
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE));
      assert.equal(p.has(PROGRESS), false, 'progress left beside "not available"');
    },
    {},
    LIVE,
  );
});

test('default props: a 404 retracts a stale unreachable panel, so ONE later 5xx does not bring it back', async () => {
  await drive(
    () => ({ status: 500 }),
    async (p) => {
      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES - 1; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE), 'setup: unreachable panel should be up');
      p.serve(NF);
      await p.advance(SLOW_POLL_MS); // 404, no session: the server answered
      assert.equal(p.has(UNREACHABLE), false, 'unreachable panel kept up after the server answered 404');
      assert.ok(p.has(LAPSED), 'setup: lapsed panel should be up');
      p.serve(() => ({ status: 500 }));
      await p.advance(SLOW_POLL_MS); // one 5xx: lapsed panel down
      assert.equal(p.has(LAPSED), false);
      assert.equal(p.has(UNREACHABLE), false, 'one 5xx brought the stale unreachable panel back');
      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES - 1; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE), 'a fresh run of 5xx no longer reaches the unreachable panel');
    },
    {},
    NO_SESSION,
  );
});

test('default props: stalled, then a signed-in 404 with no session: lapsed panel and no progress; a later 5xx restores the stall panel', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'setup: stall panel should be up');
      // Step to exactly the next poll each time, so a run of 5xx cannot reach the unreachable panel.
      const nextPoll = async () => {
        const before = p.fetchCount;
        for (let i = 0; i < 31 && p.fetchCount === before; i++) await p.advance(1000);
        assert.equal(p.fetchCount, before + 1, 'setup: exactly one more poll');
      };
      p.serve(NF);
      await nextPoll();
      assert.ok(p.has(LAPSED), 'a 404 with no session did not reach the lapsed panel');
      assert.equal(p.has(PROGRESS), false, 'a progress bar over a stalled job is the lie this replaced');
      p.serve(() => ({ status: 500, body: { error_code: 'X' } }));
      await nextPoll();
      assert.equal(p.has(LAPSED), false, 'lapsed panel left up after a 5xx');
      assert.ok(p.has(STALLED), 'a 5xx after the lapse dropped the stall panel');
      assert.equal(p.has(PROGRESS), false, 'a progress bar over a stalled job');
    },
    {},
    NO_SESSION,
  );
});

test('default props: a new id whose job is gone replaces a finished song with "not available", not its player', async () => {
  await drive(
    () => ({ body: job('done') }),
    async (p) => {
      assert.ok(p.has(PLAYER), 'setup: player should be up');
      p.serve(NF);
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      await p.advance(NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'no "not available" for the new id');
      assert.equal(p.has(PLAYER), false, "the previous song's player stayed up over a gone one");
    },
    {},
    LIVE,
  );
});

test('default props: "not available" retracts a stale unreachable panel, so a new id\'s first 5xx does not show it', async () => {
  await drive(
    NF,
    async (p) => {
      for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE), 'setup: unreachable panel should be up');
      p.session(LIVE);
      await p.advance(SLOW_POLL_MS + NOT_AVAILABLE_RECHECK_MS);
      assert.ok(p.has(NOT_AVAILABLE), 'setup: not-available panel should be up');
      p.serve(() => ({ status: 500 }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.has(UNREACHABLE), false, 'one 5xx on a new id brought back the stale unreachable panel');
    },
    {},
    () => ({ status: 503 }),
  );
});

test('default props: a probe that answers after the page moved to another id changes nothing', async () => {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  await drive(
    NF,
    async (p) => {
      assert.equal(p.probeCount, 1, 'setup: the probe should be in flight');
      p.serve(() => ({ body: job('separating', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.ok(p.has(PROGRESS), 'setup: the new id should show progress');
      release(LIVE());
      await p.settle();
      assert.equal(p.has(NOT_AVAILABLE), false, "the old id's late probe put 'not available' over the new song");
      assert.ok(p.has(PROGRESS));
    },
    {},
    () => held,
  );
});

test('default props: a new id starts fresh, so an old panel does not carry over past its first answer', async () => {
  await lapsed(async (p) => {
    p.serve(() => ({ body: job('separating', { id: 'job-poll-2' }) }));
    const at = p.fetchCount;
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
    await p.settle();
    assert.equal(p.fetchCount, at + 1, 'the new id was not fetched');
    assert.match(p.fetches.at(-1), /job-poll-2/);
    assert.equal(p.has(LAPSED), false, 'lapsed panel carried over to a healthy new id');
    p.serve(NF);
    p.session(LIVE);
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-3' }));
    await p.settle();
    await p.advance(NOT_AVAILABLE_RECHECK_MS);
    assert.ok(p.has(NOT_AVAILABLE), 'setup: not-available panel should be up');
    // Retro of #875, N4 (F6): a new id's first live 404 is only a re-check, so the OLD id's
    // panel must come down for it instead of standing in for the new id's answer.
    p.serve(NF);
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-5' }));
    await p.settle();
    assert.match(p.fetches.at(-1), /job-poll-5/);
    assert.equal(p.has(NOT_AVAILABLE), false, "the old panel stayed up during the new id's re-check");
    await p.advance(NOT_AVAILABLE_RECHECK_MS);
    assert.ok(p.has(NOT_AVAILABLE), "setup: the new id's own panel after its re-check");
    p.serve(() => ({ body: job('separating', { id: 'job-poll-4' }) }));
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-4' }));
    await p.settle();
    assert.equal(p.has(NOT_AVAILABLE), false, '"not available" carried over to a healthy new id');
    assert.ok(p.has(PROGRESS));
  });
});

test('a failed job renders its own reason and stops', async () => {
  await drive(
    () => ({ body: job('failed', { error_message_user: 'That file could not be read.' }) }),
    async (p) => {
      assert.match(p.text(), /That file could not be read\./);
      const at = p.fetchCount;
      await p.advance(20 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, at, 'a failed job is still being polled');
    },
  );
});

test('unmounting cancels the timer: no poll survives the page', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      await p.advance(POLL_MS);
      assert.ok(p.clock.pending > 0, 'precondition: a timer is armed');
      await p.dom.unmountAll();
      assert.equal(p.clock.pending, 0, 'the effect cleanup left a timer armed');
    },
  );
});

// ─── 1183 follow-up: a read that never answers ─────────────────────────────────
// Before, a poll whose fetch never settled stopped the page for good: no timer was armed until
// it answered. Each read now gives up after POLL_FETCH_TIMEOUT_MS and is an ordinary failed poll.

const never = () => new Promise(() => {});

test('1183: a read that never answers gives up at the cap and is tried again, as a failed poll', async () => {
  await drive(never, async (p) => {
    assert.equal(p.fetchCount, 1);
    assert.ok(p.fetchInits[0]?.signal, 'the poll was sent without an abort signal');
    assert.equal(p.fetchInits[0]?.cache, 'no-store');
    await p.advance(POLL_FETCH_TIMEOUT_MS - 1);
    assert.equal(p.fetchInits[0].signal.aborted, false, 'the read gave up before the cap');
    await p.advance(1);
    assert.equal(p.fetchInits[0].signal.aborted, true, 'the read did not give up at the cap');
    assert.match(p.text(), /Loading…/, 'a timed-out first read must not be rendered as a job');
    assert.equal(p.has(UNREACHABLE), false, 'one timed-out read is not an outage');
    await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.fetchCount, 2, 'a timed-out read was not tried again at the failed-poll pace');
  });
});

test('1183: timed-out reads count towards the outage panel, never a failed song, and a later answer heals it', async () => {
  await drive(never, async (p) => {
    for (let i = 0; i < 4; i++) await p.advance(POLL_FETCH_TIMEOUT_MS + BACKOFF_POLL_MS);
    await p.advance(POLL_FETCH_TIMEOUT_MS);
    assert.equal(p.fetchCount, 5);
    assert.ok(p.has(UNREACHABLE), 'five timed-out reads did not reach "We can\'t get an update"');
    assert.doesNotMatch(p.text(), /failed|didn.t work|went wrong with (?:your|this) song/i, `a timed-out read read as a failed song: ${p.text()}`);
    p.serve(() => ({ body: job('done') }));
    await p.advance(SLOW_POLL_MS);
    assert.ok(p.has(PLAYER), 'the page did not heal once the server answered');
    assert.equal(p.has(UNREACHABLE), false);
  });
});

test('1183: a timed-out read of a song on screen keeps the song and just tries again', async () => {
  await drive((n) => (n === 1 ? { body: job('separating') } : n === 2 ? never() : { body: job('separating') }), async (p) => {
    assert.ok(p.has(PROGRESS));
    await p.advance(POLL_MS + POLL_FETCH_TIMEOUT_MS);
    assert.ok(p.has(PROGRESS), 'the song left the page after one timed-out read');
    assert.equal(p.has(UNREACHABLE), false);
    await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.fetchCount, 3, 'no new read after the timed-out one');
  });
});

test('1183 R1: the cap covers the body too: headers then a body that never arrives is a failed read, tried again', async () => {
  await drive((n) => (n === 1 ? { stallBody: true } : { body: job('separating') }), async (p) => {
    assert.equal(p.fetchCount, 1);
    await p.advance(POLL_FETCH_TIMEOUT_MS - 1);
    assert.equal(p.fetchCount, 1, 'setup');
    assert.match(p.text(), /Loading…/);
    await p.advance(1);
    assert.equal(p.fetchInits[0].signal.aborted, true, 'the stalled body was not given up on at the cap');
    assert.equal(p.has(UNREACHABLE), false, 'one failed read is not an outage');
    await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.fetchCount, 2, 'the page stopped polling after a stalled body');
    assert.ok(p.has(PROGRESS), 'the next good read did not show the song');
  });
});

test('1183 R1: a timed-out body is a failed read like a network error, not a "bad body" from the server', async () => {
  // Five stalled bodies reach the outage panel with the connection wording, never "on our end"
  // (which a 200 with a bad body would get).
  const net = await drive(() => new TypeError('Failed to fetch'), async (q) => {
    for (let i = 0; i < 4; i++) await q.advance(BACKOFF_POLL_MS);
    return q.dom.find(UNREACHABLE)?.textContent;
  });
  const bad = await drive(() => ({ badJson: true }), async (q) => {
    for (let i = 0; i < 4; i++) await q.advance(BACKOFF_POLL_MS);
    return q.dom.find(UNREACHABLE)?.textContent;
  });
  assert.ok(net && bad && net !== bad, `setup: a network failure and a bad body must read differently (${net} / ${bad})`);
  await drive(() => ({ stallBody: true }), async (p) => {
    for (let i = 0; i < 4; i++) await p.advance(POLL_FETCH_TIMEOUT_MS + BACKOFF_POLL_MS);
    await p.advance(POLL_FETCH_TIMEOUT_MS);
    assert.equal(p.fetchCount, 5);
    assert.ok(p.has(UNREACHABLE), p.text());
    assert.equal(p.dom.find(UNREACHABLE)?.textContent, net, 'a timed-out read is not worded as a network failure');
  });
});

test('1183 R1: closing the page while a body is still arriving cancels it and its cap', async () => {
  await drive(() => ({ stallBody: true }), async (p) => {
    await p.settle();
    await p.dom.unmountAll();
    assert.equal(p.fetchInits[0].signal.aborted, true, 'the body read was not cancelled');
    assert.equal(p.clock.pending, 0, 'the read cap was left armed after the page closed');
    await p.advance(2 * SLOW_POLL_MS);
    assert.equal(p.fetchCount, 1);
  });
});

test('1183: closing the page with a read open cancels the read and its cap', async () => {
  await drive(never, async (p) => {
    assert.equal(p.fetchCount, 1);
    await p.dom.unmountAll();
    assert.equal(p.fetchInits[0].signal.aborted, true, 'the open read was not cancelled');
    assert.equal(p.clock.pending, 0, 'the read cap was left armed after the page closed');
    await p.advance(2 * SLOW_POLL_MS);
    assert.equal(p.fetchCount, 1, 'the page polled after it closed');
  });
});

test('1183: the session probe has the same cap: a probe that never answers is an unknown session, tried again', async () => {
  await drive(() => ({ status: 404 }), async (p) => {
    assert.equal(p.probeCount, 1);
    assert.ok(p.probeInits[0]?.signal, 'the probe was sent without an abort signal');
    await p.advance(POLL_FETCH_TIMEOUT_MS);
    assert.equal(p.probeInits[0].signal.aborted, true, 'the probe did not give up at the cap');
    assert.equal(p.has(LAPSED), false, 'an unanswered probe was read as a lapsed session');
    const at = p.fetchCount;
    await p.advance(SLOW_POLL_MS);
    assert.ok(p.fetchCount > at, 'the poll stopped after a probe that never answered');
  }, {}, never);
});

// ─── #939: the two post-await `if (stopped) return;` guards ─────────────────────────────
// An answer still in flight when the page unmounts or moves to another id must change nothing:
// no state for the old id, no timer armed by the old run, no later fetch of the old id.
// Each test holds exactly one await open (the job fetch, or the session probe) and releases it
// after the page has moved on, with an answer that WOULD change the page if it were applied.

const oldIdFetches = (p, from) => p.fetches.slice(from).filter((u) => /\/api\/jobs\/job-poll-1$/.test(String(u)));

test('#939: a job answer that lands after the id changed is dropped (guard after the job fetch)', async () => {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  await drive(
    (n) => (n === 1 ? held : { body: job('separating', { id: 'job-poll-2' }) }),
    async (p) => {
      assert.equal(p.fetchCount, 1, 'setup: the first job fetch is in flight');
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.ok(p.has(PROGRESS), 'setup: the new id shows progress');
      assert.equal(p.clock.pending, 1, 'setup: the new run armed one timer');
      release({ body: job('done') });
      await p.settle();
      assert.equal(p.has(PLAYER), false, "the old id's late answer put its player over the new song");
      assert.ok(p.has(PROGRESS), 'the new song is no longer on the page');
      assert.equal(p.clock.pending, 1, 'the old run changed the timers after the id changed');
      const at = p.fetchCount;
      await p.advance(2 * SLOW_POLL_MS);
      assert.deepEqual(oldIdFetches(p, at), [], 'the old id was polled after the page moved on');
    },
  );
});

test('#939: a job answer that lands after unmount is dropped (guard after the job fetch)', async () => {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  await drive(
    () => held,
    async (p) => {
      assert.equal(p.fetchCount, 1, 'setup: the first job fetch is in flight');
      await p.dom.unmountAll();
      assert.equal(p.clock.pending, 0, 'setup: nothing armed after unmount');
      release({ body: job('separating') });
      await p.settle();
      assert.equal(p.clock.pending, 0, 'a poll timer was armed after the page unmounted');
      await p.advance(2 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, 1, 'the job was polled after the page unmounted');
    },
  );
});

test('#939: a session probe that lands after the id changed is dropped (guard after the probe)', async () => {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  await drive(
    NF,
    async (p) => {
      assert.equal(p.probeCount, 1, 'setup: the probe is in flight');
      p.serve(() => ({ body: job('separating', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.ok(p.has(PROGRESS), 'setup: the new id shows progress');
      assert.equal(p.clock.pending, 1, 'setup: the new run armed one timer');
      // A lapsed session WOULD put "Sign in again" up and arm a slow poll for the old id.
      release(NO_SESSION());
      await p.settle();
      assert.equal(p.has(LAPSED), false, "the old id's late probe put 'Sign in again' over the new song");
      assert.ok(p.has(PROGRESS), 'the new song is no longer on the page');
      assert.equal(p.clock.pending, 1, 'the old run changed the timers after the id changed');
      const at = p.fetchCount;
      await p.advance(2 * SLOW_POLL_MS);
      assert.deepEqual(oldIdFetches(p, at), [], 'the old id was polled after the page moved on');
    },
    {},
    (n) => (n === 1 ? held : LIVE()),
  );
});

test('#939: a session probe that lands after unmount is dropped (guard after the probe)', async () => {
  let release;
  const held = new Promise((r) => {
    release = r;
  });
  await drive(
    NF,
    async (p) => {
      assert.equal(p.probeCount, 1, 'setup: the probe is in flight');
      await p.dom.unmountAll();
      release(NO_SESSION());
      await p.settle();
      assert.equal(p.clock.pending, 0, 'a poll timer was armed after the page unmounted');
      await p.advance(2 * SLOW_POLL_MS);
      assert.equal(p.fetchCount, 1, 'the job was polled after the page unmounted');
      assert.equal(p.probeCount, 1, 'the session was probed again after the page unmounted');
    },
    {},
    () => held,
  );
});

// ═══ design D13 R1: the page ANNOUNCES completion and failure ════════════════
// JobProgress unmounts at done/failed, so its static live region cannot say either.

const ANNOUNCE = '[data-testid="job-ready-announce"]';

test('D13: the ready sentence is pinned word for word', () => {
  assert.equal(JobViewMod.SONG_READY_ANNOUNCEMENT, 'Your song is ready.');
});

test('D13: a job that FLIPS to done is announced politely, from the SAME live node', async () => {
  await drive(
    () => ({ body: job('separating', { progress_pct: 10 }) }),
    async (p) => {
      const before = p.dom.find(ANNOUNCE);
      assert.ok(before, 'no live region while processing: the flip would mount a new one, which is not announced');
      assert.equal(before.getAttribute('role'), 'status');
      assert.equal(before.getAttribute('aria-live'), 'polite');
      assert.equal(before.textContent, '', 'nothing is announced while processing');

      // percent changes are NOT announced
      p.serve(() => ({ body: job('separating', { progress_pct: 60 }) }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'a percent change was announced');

      p.serve(() => ({ body: job('done') }));
      await p.advance(POLL_MS);
      assert.ok(p.has(PLAYER), 'precondition: the player mounted');
      const after = p.dom.find(ANNOUNCE);
      assert.equal(after.textContent, 'Your song is ready.');
      assert.equal(after, before, 'the live region was remounted; screen readers skip a region that arrives with its text');
    },
  );
});

test('D13: a page opened on an already-finished song announces nothing', async () => {
  await drive(
    () => ({ body: job('done') }),
    async (p) => {
      assert.ok(p.has(PLAYER));
      assert.equal(p.dom.find(ANNOUNCE).textContent, '');
    },
  );
});

test('D13: a job that FAILS while watched shows its failed panel as an alert, and is not called ready', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('failed', { error_message_user: 'nope' }) }));
      await p.advance(POLL_MS);
      const panel = p.dom.find('[data-testid="job-failed"]');
      assert.ok(panel, 'no failed panel');
      const alert = panel.querySelector('[role="alert"]');
      assert.ok(alert, 'failure is not announced');
      // 30B R2: the heading names the song that failed.
      assert.match(alert.textContent, /We couldn’t finish “slow\.mp3”/);
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'a failed song was announced as ready');
    },
  );
});

// ═══ #896: the ready flag is per job, and the failed alert is the reason only ══

test('#896: a page that watched song A finish, then gets already-finished song B, does not call B ready', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('done') }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'setup: A was announced');
      p.serve(() => ({ body: job('done', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B is on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'an already-finished B was announced as ready');
    },
  );
});

test('#896: a new id while A is still processing: an already-finished B is not called ready, a B that flips is', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      assert.ok(p.has(PROGRESS), 'setup: A is processing');
      p.serve(() => ({ body: job('done', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B is on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'B was called ready because A was seen processing');
      // C is watched from processing to done under the same mounted page: that IS announced.
      p.serve(() => ({ body: job('separating', { id: 'job-poll-3' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-3' }));
      await p.settle();
      assert.ok(p.has(PROGRESS), 'setup: C is processing');
      p.serve(() => ({ body: job('done', { id: 'job-poll-3' }) }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'C flipped to done while watched and was not announced');
    },
  );
});

test('#896: a new id while A is still processing: a B watched from processing to done is announced', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      assert.ok(p.has(PROGRESS), 'setup: A is processing');
      p.serve(() => ({ body: job('separating', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.ok(p.has(PROGRESS), 'setup: B is processing');
      p.serve(() => ({ body: job('done', { id: 'job-poll-2' }) }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B is on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'B flipped to done while watched and was not announced');
    },
  );
});

test('#896: A watched, B opens already done, back to A before A answers: B is not called ready', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('done', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B on the page');
      // A's answer never comes: the page still holds B (done) while the id prop is A again.
      p.serve(() => new Promise(() => {}));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B is still on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'B, never watched, was announced as ready');
    },
  );
});

test('#896: A watched to done, then B already done, then A again already done: A is not re-announced', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('done') }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'setup: A was announced');
      p.serve(() => ({ body: job('done', { id: 'job-poll-2' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-2', 'setup: B is on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'setup: B is silent');
      p.serve(() => ({ body: job('done') }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-1', 'setup: A is back on the page');
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'A did not change while watched this time, yet was announced as ready again');
    },
  );
});

test('#947: A watched to done, then B already FAILED, then A again already done: A is not re-announced', async () => {
  // The clear line runs for any finished job, not only a done one (#943 review mutant Y1).
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('done') }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'setup: A was announced');
      p.serve(() => ({ body: job('failed', { id: 'job-poll-2', error_message_user: 'nope' }) }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.ok(p.dom.find('[data-testid="job-failed"]'), 'setup: failed B is on the page');
      assert.equal(p.has(PLAYER), false, "setup: A's player is gone");
      assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'setup: failed B is silent');
      p.serve(() => ({ body: job('done') }));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-1', 'setup: A is back on the page');
      assert.equal(
        p.dom.find(ANNOUNCE).textContent,
        '',
        'an already-failed B did not clear the flag, so A (not watched this time) was announced as ready again',
      );
    },
  );
});

test('#896: A watched to done, id goes to B and back to A before either answers: the ready line does not churn', async () => {
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      p.serve(() => ({ body: job('done') }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'setup: A was announced');
      // Neither answer comes: the page keeps showing A, which was watched to done.
      p.serve(() => new Promise(() => {}));
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
      await p.settle();
      assert.equal(p.dom.find(PLAYER).getAttribute('data-job-id'), 'job-poll-1', 'setup: A is still on the page');
      // Clearing here and setting it again below would make a screen reader say A is ready twice.
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'the ready line cleared while A is still on the page');
      await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1' }));
      await p.settle();
      assert.equal(p.dom.find(ANNOUNCE).textContent, 'Your song is ready.', 'the ready line changed though A did not');
    },
  );
});

test('#896: the failed alert holds the heading and reason only, so the actions below are outside it', async () => {
  await drive(
    () => ({ body: job('failed', { error_message_user: 'That file could not be read.' }) }),
    async (p) => {
      const panel = p.dom.find('[data-testid="job-failed"]');
      assert.ok(panel, 'no failed panel');
      assert.equal(panel.getAttribute('role'), null, 'the whole panel (actions included) is the alert again');
      const alerts = panel.querySelectorAll('[role="alert"]');
      assert.equal(alerts.length, 1, 'expected exactly one alert inside the failed panel');
      const alert = alerts[0];
      assert.equal(alert.querySelector('h1')?.textContent, 'We couldn’t finish “slow.mp3”');
      assert.match(alert.textContent, /That file could not be read\./);
      assert.equal(alert.querySelectorAll('a, button').length, 0, 'an action is inside the alert');
      assert.ok(panel.querySelector('[data-testid="job-upload-again"]'), 'setup: the panel still has its action');
      assert.equal(alert.contains(panel.querySelector('[data-testid="job-upload-again"]')), false);
    },
  );
});

test('a demo page asks for the stem list while the job read is still out; any other page does not', async () => {
  for (const demo of [true, false]) {
    const list = [];
    // The job read (and the early list) never answer: only the requests matter.
    await drive(
      () => { list.push(fetches.at(-1)); return new Promise(() => {}); },
      async () => {
        assert.deepEqual(list.slice().sort(), demo ? ['/api/jobs/demo-early', '/api/jobs/demo-early/stems'] : ['/api/jobs/demo-early']);
      },
      { id: 'demo-early', demo },
    );
  }
});

// ═══ 1136 R1: the waiting page's demo, as JobView drives it ══════════════════

const WaitDemoStub = await import(pathToFileURL(join(dir, 'WaitDemo.mjs')).href);
test('1136 R1: a song that finishes while the demo is open does not take the screen; closing the demo opens it', async () => {
  await drive(() => ({ body: job('separating', { progress_pct: 10 }) }), async (p) => {
    assert.equal(WaitDemoStub.seen.props.offer, true);
    await p.dom.act(async () => WaitDemoStub.seen.props.onOpenChange(true));
    p.serve(() => ({ body: job('done') }));
    await p.advance(POLL_MS);
    assert.equal(p.has(PLAYER), false, 'the song took the screen from the open demo');
    assert.equal(WaitDemoStub.seen.props.state.kind, 'ready'); assert.equal(WaitDemoStub.seen.props.offer, false);
    await p.dom.act(async () => WaitDemoStub.seen.props.onOpenChange(false));
    assert.ok(p.has(PLAYER), 'closing the demo did not open the song');
  });
});

test('1136 R1: the demo card is not offered on the stalled or the unreachable page', async () => {
  await drive(
    () => ({ body: job('queued') }),
    async (p) => {
      assert.equal(WaitDemoStub.seen.props.offer, true, 'setup: a fresh queued song offers the demo');
      await p.advance(QUEUED_STALL_MS + MIN);
      assert.ok(p.has(STALLED), 'setup: no stall panel');
      assert.equal(WaitDemoStub.seen.props.offer, false, 'the demo is offered under the stall panel');
      assert.equal(p.has('[data-testid="wait-demo"]'), false);
    },
  );
  await drive(
    () => ({ body: job('separating') }),
    async (p) => {
      assert.equal(WaitDemoStub.seen.props.offer, true, 'setup: a song being made offers the demo');
      p.serve(() => ({ status: 500 }));
      await p.advance(POLL_MS);
      for (let i = 0; i < 4; i++) await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(UNREACHABLE), 'setup: no unreachable panel');
      assert.equal(WaitDemoStub.seen.props.offer, false, 'the demo is offered under the unreachable panel');
    },
  );
});

test('1136 R1: the demo layer names the player back arrow as it is told; a page with no label keeps the library', async () => {
  await drive(() => ({ body: job('done') }), async (p) => {
    assert.equal(p.dom.find(PLAYER).getAttribute('data-back'), 'Back to your song');
  }, { backLabel: 'Back to your song' });
  await drive(() => ({ body: job('done') }), async (p) => {
    assert.notEqual(p.dom.find(PLAYER).getAttribute('data-back'), 'Back to your song');
    assert.notEqual(p.dom.find(PLAYER).getAttribute('data-back'), 'undefined');
  });
});

test('1136 R1: the waiting page heading is the song, the artist is the line under it', async () => {
  await drive(() => ({ body: job('separating', { title: 'Queen - Bohemian Rhapsody (Official Video)' }) }), async (p) => {
    const h = p.dom.find('[data-testid="job-heading"]');
    assert.equal(h.textContent, 'Bohemian Rhapsody');
    assert.equal(h.nextElementSibling?.textContent, 'Queen');
  });
});

test('1136 R1: the demo layer itself never offers a demo song (one waiting page, one card)', async () => {
  await drive(() => ({ body: job('separating') }), async (p) => {
    assert.ok(p.has(PROGRESS), 'setup: the song is being made');
    assert.equal(p.has('[data-testid="wait-demo"]'), false, 'the demo layer offers a demo inside itself');
  }, { demo: true });
});

// ═══ 1136 R1 step 3: where the focus goes, and what the bar says, when the demo closes ═══════

const focused = (p) => p.dom.window.document.activeElement;
const openDemo = (p) => p.dom.act(async () => WaitDemoStub.seen.props.onOpenChange(true));
const closeDemo = (p) => p.dom.act(async () => WaitDemoStub.seen.props.onOpenChange(false));

test('1136 R1: "Play it" puts the focus on the song player heading, not nowhere', async () => {
  await drive(() => ({ body: job('separating') }), async (p) => {
    await openDemo(p);
    p.serve(() => ({ body: job('done') }));
    await p.advance(POLL_MS);
    await closeDemo(p);
    assert.ok(p.has(PLAYER), 'setup: the song did not open');
    assert.equal(focused(p), p.dom.find('[data-testid="player-title"]'), 'the focus is not on the player heading');
    assert.equal(focused(p).getAttribute('tabindex'), '-1', 'a focused heading must stay out of the tab order');
  });
});

test('1136 R1: "See why" puts the focus on the failed heading', async () => {
  await drive(() => ({ body: job('separating') }), async (p) => {
    await openDemo(p);
    p.serve(() => ({ body: job('failed', { error_message_user: 'That file could not be read.' }) }));
    await p.advance(POLL_MS);
    assert.equal(WaitDemoStub.seen.props.state.kind, 'failed');
    await closeDemo(p);
    const h = p.dom.find('[data-testid="job-failed"] h1');
    assert.ok(h, 'setup: no failed heading');
    assert.equal(focused(p), h, 'the focus is not on the failed heading');
  });
});

test('1136 R1: closing the demo onto the card leaves the focus where WaitDemo put it', async () => {
  await drive(() => ({ body: job('separating') }), async (p) => {
    await openDemo(p);
    const card = p.dom.find('[data-testid="wait-demo"]');
    card.setAttribute('tabindex', '-1');
    card.focus();
    await closeDemo(p);
    assert.equal(focused(p), card, 'the page took the focus from the card');
  });
});

test('1136 R1: stalled, signed out or not found under the open demo: the bar stops saying "Getting your song ready"', async () => {
  // Stalled.
  await drive(() => ({ body: job('queued') }), async (p) => {
    await openDemo(p);
    assert.equal(WaitDemoStub.seen.props.state.kind, 'waiting');
    await p.advance(QUEUED_STALL_MS + MIN);
    assert.ok(p.has(STALLED), 'setup: no stall panel');
    assert.equal(WaitDemoStub.seen.props.state.kind, 'trouble');
    await closeDemo(p);
    assert.equal(focused(p), p.dom.find(`${STALLED} h1`), '"See why" did not land on the stall heading');
  });
  // Signed out (#800: a 404 and no session).
  await drive(() => ({ body: job('separating') }), async (p) => {
    await openDemo(p);
    p.serve(NF);
    p.session(NO_SESSION);
    await p.advance(POLL_MS);
    assert.ok(p.has(LAPSED), 'setup: no signed-out panel');
    assert.equal(WaitDemoStub.seen.props.state.kind, 'trouble');
  });
  // Not found (a 404 with a live session, re-checked once).
  await drive(() => ({ body: job('separating') }), async (p) => {
    await openDemo(p);
    p.serve(NF);
    p.session(LIVE);
    await p.advance(POLL_MS);
    await p.advance(NOT_AVAILABLE_RECHECK_MS);
    assert.ok(p.has(NOT_AVAILABLE), 'setup: no "not available" panel');
    assert.equal(WaitDemoStub.seen.props.state.kind, 'trouble');
  });
});

// ═══ QA round 3 F1 + F2 (29C): a demo song's error states ═══════════════════
// A demo is a finished song: one failed read means it did not load. The page says so at once, in the
// demo's words (never "where your song is", never the Free 7-day line), offers Try again, and its way
// out says where it goes, as the player header does.
const DEMO_FAIL = '[data-testid="demo-load-failed"]';
const DEMO_BACK = '[data-testid="demo-back"]';
const DEMO_TRY = '[data-testid="demo-try-again"]';
// Job polls only: a demo also asks for its stem list once (early-manifest, cached per id across this
// file), so the raw fetch count depends on which tests ran before (R2: three tests failed alone).
const polls = (p) => p.fetches.filter((u) => /\/api\/jobs\/[^/]+$/.test(u)).length;

test('F1: a demo whose FIRST read fails says the demo did not load, at once, in the demo\'s words', async () => {
  for (const [serve, reason] of [
    [() => ({ status: 500 }), /on our end/],
    [() => new TypeError('Failed to fetch'), /Check your connection/],
    [() => ({ status: 404 }), /^The demo song didn’t load\.Please try again\.Try again/],
  ]) {
    await drive(serve, async (p) => {
      assert.equal(polls(p), 1);
      assert.ok(p.has(DEMO_FAIL), `one failed read did not reach the demo panel: ${p.text()}`);
      const t = p.text();
      assert.match(t, /The demo song didn’t load\./);
      assert.match(t, reason);
      assert.doesNotMatch(t, /your song|Loading…|deleted after|We couldn.t find|can.t get an update/i, `own-song words on a demo: ${t}`);
      assert.equal(p.has(UNREACHABLE), false);
      assert.ok(p.has(DEMO_TRY), 'no Try again');
    }, { demo: true, signedIn: false });
  }
});

test('F1: a 429 on a demo says to wait and offers no Try again', async () => {
  await drive(() => ({ status: 429, headers: { 'retry-after': '30' } }), async (p) => {
    assert.ok(p.has(DEMO_FAIL), p.text());
    assert.match(p.text(), /tries again by itself/);
    assert.equal(p.has(DEMO_TRY), false, 'Try again after a 429');
  }, { demo: true, signedIn: false });
});

test('F1: Try again asks again at once, and an answer clears the panel; the poll also heals by itself', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    assert.ok(p.has(DEMO_FAIL));
    p.serve(() => ({ body: job('done') }));
    const before = polls(p);
    await p.click(DEMO_TRY);
    assert.equal(polls(p), before + 1, 'Try again did not ask again');
    assert.equal(p.has(DEMO_FAIL), false, 'the panel stayed after the song came back');
    assert.ok(p.has(PLAYER), 'the player did not open after Try again');
  }, { demo: true, signedIn: false });
  await drive(() => ({ status: 500 }), async (p) => {
    p.serve(() => ({ body: job('done') }));
    await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.has(DEMO_FAIL), false, 'a later good answer did not clear the panel');
    assert.ok(p.has(PLAYER));
  }, { demo: true, signedIn: false });
});

test('F1 R1: Try again keeps the panel up ("Trying again…") until the answer; a second failure leaves it up', async () => {
  let release;
  await drive(() => ({ status: 500 }), async (p) => {
    p.serve(() => new Promise((r) => { release = r; }));
    await p.click(DEMO_TRY);
    assert.ok(p.has(DEMO_FAIL), 'the panel went away before the answer');
    const btn = p.dom.find(DEMO_TRY);
    assert.equal(btn.textContent, 'Trying again…');
    assert.equal(btn.getAttribute('aria-busy'), 'true');
    const n = polls(p);
    await p.click(DEMO_TRY);
    assert.equal(polls(p), n, 'a second press while trying asked again');
    release({ status: 503 });
    await p.settle();
    assert.ok(p.has(DEMO_FAIL));
    assert.equal(p.dom.find(DEMO_TRY).textContent, 'Try again');
  }, { demo: true, signedIn: false });
});

test('F1 R1: signed out, a 404 stops the poll; Try again then a good answer opens the player (missing is cleared)', async () => {
  await drive(() => ({ status: 404 }), async (p) => {
    assert.ok(p.has(DEMO_FAIL));
    await p.advance(10 * MIN);
    assert.equal(polls(p), 1, 'a signed-out 404 kept polling');
    p.serve(() => ({ body: job('done') }));
    await p.click(DEMO_TRY);
    assert.equal(p.has(DEMO_FAIL), false);
    assert.doesNotMatch(p.text(), /We couldn.t find/);
    assert.ok(p.has(PLAYER), `after Try again: ${p.text()}`);
  }, { demo: true, signedIn: false });
});

test('F1 R1: signed in, ONE demo 404 shows the demo panel at once, whatever the session probe says', async () => {
  for (const session of [() => ({ status: 200, body: { signed_in: true } }), () => ({ status: 500 }), () => new TypeError('Failed to fetch')]) {
    await drive(() => ({ status: 404 }), async (p) => {
      assert.equal(polls(p), 1);
      assert.ok(p.has(DEMO_FAIL), `one signed-in 404 is not the demo panel: ${p.text()}`);
      assert.doesNotMatch(p.text(), /Loading…/);
    }, { demo: true, signedIn: true }, session);
  }
});

test('F1 R1: a 500 then a 404 keeps the panel up throughout (no flicker back to Loading…)', async () => {
  let n = 0;
  await drive(() => (n++ === 0 ? { status: 500 } : { status: 404 }), async (p) => {
    for (let i = 0; i < 4; i++) {
      assert.ok(p.has(DEMO_FAIL), `poll ${polls(p)}: ${p.text()}`);
      await p.advance(BACKOFF_POLL_MS);
    }
  }, { demo: true, signedIn: true }, () => ({ status: 200, body: { signed_in: true } }));
});

test('F1: signed in, a demo 404 gets the demo panel, not "This song isn\'t available" or sign-in', async () => {
  await drive(() => ({ status: 404 }), async (p) => {
    for (let i = 0; i < 3; i++) await p.advance(BACKOFF_POLL_MS);
    assert.equal(p.has(NOT_AVAILABLE) || p.has(LAPSED), false, p.text());
    assert.ok(p.has(DEMO_FAIL), p.text());
  }, { demo: true, signedIn: true }, () => ({ status: 200, body: { signed_in: true } }));
});

test('F2: in the demo layer the way out is "← Back to home" and closes the layer, while loading and after a failure', async () => {
  let closed = 0;
  await drive(() => ({ status: 500 }), async (p) => {
    const back = p.dom.find(DEMO_BACK);
    assert.ok(back, 'no demo way back');
    assert.equal(back.tagName, 'BUTTON');
    assert.equal(back.textContent, '← Back to home');
    assert.doesNotMatch(p.text(), /Start a new song/);
    await p.click(DEMO_BACK);
    assert.equal(closed, 1, 'the way back did not close the layer');
  }, { demo: true, signedIn: false, onBack: () => { closed += 1; } });
  // Before the first answer (Loading…) too.
  await drive(() => new Promise(() => {}), async (p) => {
    assert.match(p.text(), /Loading…/);
    assert.equal(p.dom.find(DEMO_BACK)?.textContent, '← Back to home');
  }, { demo: true, signedIn: false, onBack: () => {} });
});

test('F2: the way back uses the header\'s label (over the waiting song, the library) and a link on /demo/<slug>', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    assert.equal(p.dom.find(DEMO_BACK).textContent, '← Back to your song');
  }, { demo: true, signedIn: true, backLabel: 'Back to your song', onBack: () => {} });
  await drive(() => ({ status: 500 }), async (p) => {
    assert.equal(p.dom.find(DEMO_BACK).textContent, '← Back to song library');
  }, { demo: true, signedIn: true, onBack: () => {} });
  await drive(() => ({ status: 500 }), async (p) => {
    const a = p.dom.find(DEMO_BACK);
    assert.equal(a.tagName, 'A');
    assert.equal(a.getAttribute('href'), '/');
    assert.equal(a.textContent, '← Back to home');
  }, { demo: true, signedIn: false });
});

test('F1/F2: a song that is NOT a demo keeps its own panels and "Start a new song"', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    assert.equal(p.has(DEMO_FAIL), false);
    assert.equal(p.has(DEMO_BACK), false);
    assert.match(p.text(), /Loading…/);
    assert.match(p.text(), /Start a new song/);
  });
});

test('F1 R2: Try again answered by a 429 (the button goes away) puts the focus on the panel heading, not <body>', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    p.dom.find(DEMO_TRY).focus();
    p.serve(() => ({ status: 429, headers: { 'retry-after': '30' } }));
    await p.click(DEMO_TRY);
    assert.equal(p.has(DEMO_TRY), false);
    assert.equal(focused(p), p.dom.find(`${DEMO_FAIL} h1`), `focus is on ${focused(p)?.tagName}`);
  }, { demo: true, signedIn: false });
});

test('F1 R2: when the song replaces the panel, a focus on Try again or on Back goes to the player heading', async () => {
  for (const from of [DEMO_TRY, DEMO_BACK]) {
    await drive(() => ({ status: 500 }), async (p) => {
      p.dom.find(from).focus();
      p.serve(() => ({ body: job('done') }));
      if (from === DEMO_TRY) await p.click(DEMO_TRY);
      else await p.advance(BACKOFF_POLL_MS);
      assert.ok(p.has(PLAYER), p.text());
      assert.equal(focused(p), p.dom.find('[data-testid="player-title"]'), `from ${from}, focus is on ${focused(p)?.tagName}`);
    }, { demo: true, signedIn: false, onBack: () => {} });
  }
});

test('F1 R2: a focus elsewhere on the page is left alone when the player arrives', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    const other = p.dom.window.document.createElement('button');
    p.dom.window.document.body.appendChild(other);
    other.focus();
    p.serve(() => ({ body: job('done') }));
    await p.advance(BACKOFF_POLL_MS);
    assert.ok(p.has(PLAYER));
    assert.equal(focused(p), other, 'the focus was taken from outside the demo');
    other.remove();
  }, { demo: true, signedIn: false });
});

test('1183: a click on an empty part of the page (focus to <body>, Try again still there) is left alone by the next poll and by the player arriving', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    const tryAgain = p.dom.find(DEMO_TRY);
    tryAgain.focus();
    assert.equal(focused(p), tryAgain, 'setup');
    // What a click on blank space does: the focus leaves to <body>, and no focusin follows.
    await p.dom.act(async () => {
      tryAgain.blur();
    });
    await p.settle();
    assert.equal(focused(p), p.dom.window.document.body, 'setup: the focus is on <body>');
    await p.advance(BACKOFF_POLL_MS);
    assert.ok(p.has(DEMO_FAIL), 'setup: the panel is still up after a second failed read');
    assert.equal(focused(p), p.dom.window.document.body, 'the next poll pulled the focus back after a click on the page');
    p.serve(() => ({ body: job('done') }));
    await p.advance(SLOW_POLL_MS);
    assert.ok(p.has(PLAYER), p.text());
    assert.equal(focused(p), p.dom.window.document.body, 'the player arriving pulled the focus after the person had moved it');
  }, { demo: true, signedIn: false });
});

test('1183 R1: a click on the page, then the player as the very next answer: the focus stays where the person put it', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    const tryAgain = p.dom.find(DEMO_TRY);
    tryAgain.focus();
    await p.dom.act(async () => {
      tryAgain.blur();
    });
    await p.settle();
    p.serve(() => ({ body: job('done') }));
    await p.advance(BACKOFF_POLL_MS);
    assert.ok(p.has(PLAYER), p.text());
    assert.equal(focused(p), p.dom.window.document.body, `the player arriving took the focus to ${focused(p)?.tagName}`);
  }, { demo: true, signedIn: false });
});

test('1183 R1: switching tab or window (a focusout that leaves Try again focused) is not a move: the player still gets the focus', async () => {
  await drive(() => ({ status: 500 }), async (p) => {
    const tryAgain = p.dom.find(DEMO_TRY);
    tryAgain.focus();
    // What another tab or window taking the focus looks like to the page: focusout, no relatedTarget,
    // and the control is still document.activeElement.
    await p.dom.act(async () => {
      tryAgain.dispatchEvent(new p.dom.window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    await p.settle();
    assert.equal(focused(p), tryAgain, 'setup: Try again is still the focused control');
    p.serve(() => ({ body: job('done') }));
    await p.advance(BACKOFF_POLL_MS);
    assert.ok(p.has(PLAYER), p.text());
    assert.equal(focused(p), p.dom.find('[data-testid="player-title"]'), `focus is on ${focused(p)?.tagName}`);
  }, { demo: true, signedIn: false });
});

test('1183 R1: forgetsDemoFocus forgets only a control the person left while it is still on the page', async () => {
  const { forgetsDemoFocus } = JobViewMod;
  await withDom(async (dom) => {
    const doc = dom.window.document;
    const kept = doc.createElement('button');
    doc.body.appendChild(kept);
    const other = doc.createElement('button');
    doc.body.appendChild(other);
    assert.equal(forgetsDemoFocus(kept, kept, doc.body), true, 'a click on the page');
    assert.equal(forgetsDemoFocus(kept, kept, other), true, 'the focus moved to another control');
    assert.equal(forgetsDemoFocus(kept, kept, kept), false, 'another tab or window took the focus');
    assert.equal(forgetsDemoFocus(other, kept, doc.body), false, 'a focusout from another control');
    assert.equal(forgetsDemoFocus(null, kept, doc.body), false);
    kept.remove();
    assert.equal(forgetsDemoFocus(kept, kept, doc.body), false, 'a control that was removed is kept, so the focus is put back');
    other.remove();
  });
});

test('1183: a focus moved to the panel heading takes tabindex -1 (out of the tab order), and the Try again it replaces is busy, not disabled, while it asks', async () => {
  let release;
  await drive((n) => (n === 1 ? { status: 500 } : new Promise((r) => { release = r; })), async (p) => {
    const tryAgain = p.dom.find(DEMO_TRY);
    tryAgain.focus();
    await p.click(DEMO_TRY);
    assert.equal(tryAgain.textContent, 'Trying again…');
    assert.equal(tryAgain.getAttribute('aria-busy'), 'true');
    assert.equal(tryAgain.getAttribute('aria-disabled'), 'true');
    assert.equal(tryAgain.hasAttribute('disabled'), false, 'a disabled button would drop the focus');
    assert.equal(focused(p), tryAgain, 'the busy button lost the focus');
    const asked = polls(p);
    await p.click(DEMO_TRY);
    assert.equal(polls(p), asked, 'a press while busy asked again');
    release({ status: 429, headers: { 'retry-after': '30' } });
    await p.settle();
    assert.equal(p.has(DEMO_TRY), false, 'setup: the 429 takes Try again away');
    const h = p.dom.find(`${DEMO_FAIL} h1`);
    assert.equal(focused(p), h, `focus is on ${focused(p)?.tagName}`);
    assert.equal(h.getAttribute('tabindex'), '-1', 'the focused heading joined the tab order');
  }, { demo: true, signedIn: false });
});

// ═══ "Play sooner": the player opens while the song is still being made ══════

const PlayerStub = await import(pathToFileURL(join(dir, 'Player.mjs')).href);
const player = () => PlayerStub.seen.props;
const early = (over = {}) => job('extracting', { playable: true, ...over });
/** What the song server has worked out by the end. */
const FOUND = {
  bpm: 120, musical_key: 'Bb major', loops: [{ stem: 'guitar', start_sec: 0, end_sec: 8 }],
  song_parts: [{ start_sec: 0, name: 'Verse 1' }], part_fixes: [{ start_sec: 0, name: 'Intro' }],
};
const ON_THE_WAY = 'Tempo and song parts are on the way.';

test('play sooner: with no `playable` the waiting page stays until the song is done, as before', async () => {
  for (const over of [{}, { playable: false }, { playable: 'yes' }]) {
    for (const status of ['extracting', 'uploading']) {
      await drive(() => ({ body: job(status, over) }), async (p) => {
        assert.equal(p.has(PLAYER), false, `the player opened for ${status} ${JSON.stringify(over)}`);
        assert.ok(p.has(PROGRESS));
        assert.equal(p.dom.find(ANNOUNCE).textContent, '');
      });
    }
  }
  // And a song that is done has a player with nothing left to say.
  await drive(() => ({ body: job('done', FOUND) }), async () => {
    assert.equal(player().finishing, null);
    assert.equal(player().bpm, 120);
    assert.equal(player().loopsHref, '/loops?job=job-poll-1');
  });
});

test('play sooner: the song opens when it is playable, and is the SAME player when it is done, with everything at once', async () => {
  await drive(() => ({ body: job('extracting') }), async (p) => {
    assert.equal(p.has(PLAYER), false, 'setup: not playable yet');
    const live = p.dom.find(ANNOUNCE);
    // The tempo may be on the row a moment before the rest: it must not come alone.
    p.serve(() => ({ body: early(FOUND) }));
    await p.advance(POLL_MS);
    const node = p.dom.find(PLAYER);
    assert.ok(node, 'a playable song did not open');
    assert.equal(p.has(PROGRESS), false);
    assert.deepEqual(player().finishing, { text: ON_THE_WAY });
    for (const k of ['bpm', 'musicalKey', 'loopsHref']) assert.equal(player()[k], null, `${k} came before the song was done`);
    for (const k of ['loops', 'songParts', 'partFixes']) assert.equal(player()[k], undefined, `${k} came before the song was done`);
    assert.equal(live.textContent, `You can play your song now. ${ON_THE_WAY}`);

    p.serve(() => ({ body: early({ status: 'uploading' }) }));
    await p.advance(3 * POLL_MS);
    assert.equal(live.textContent, `You can play your song now. ${ON_THE_WAY}`, 'said again');

    p.serve(() => ({ body: job('done', FOUND) }));
    await p.advance(POLL_MS);
    assert.equal(p.dom.find(PLAYER), node, 'the player was mounted again: the sound would stop');
    assert.equal(player().finishing, null);
    assert.deepEqual([player().bpm, player().musicalKey, player().loops, player().songParts, player().partFixes],
      [FOUND.bpm, FOUND.musical_key, FOUND.loops, FOUND.song_parts, FOUND.part_fixes]);
    assert.equal(p.dom.find(ANNOUNCE), live);
    assert.equal(live.textContent, 'Your song is ready.');
    const n = p.fetchCount;
    await p.advance(10 * POLL_MS);
    assert.equal(p.fetchCount, n, 'still asking after the song is done');
  });
});

test('play sooner: a page opened (or reloaded) on a playable song goes straight to the player', async () => {
  await drive(() => ({ body: early() }), async (p) => assert.ok(p.has(PLAYER)));
});

test('play sooner: a signed-out visitor waits as before', async () => {
  await drive(() => ({ body: early() }), async (p) => assert.equal(p.has(PLAYER), false), { signedIn: false });
});

test('play sooner: a song that goes back in the queue keeps its player and the quiet line', async () => {
  await drive(() => ({ body: early() }), async (p) => {
    const node = p.dom.find(PLAYER);
    for (const status of ['queued', 'downloading', 'separating', 'extracting']) {
      p.serve(() => ({ body: job(status) }));
      await p.advance(POLL_MS);
      assert.equal(p.dom.find(PLAYER), node, `the player went away at ${status}`);
      assert.deepEqual(player().finishing, { text: ON_THE_WAY });
    }
  });
});

test('play sooner: a failure keeps the sound and gives today\'s words; "What you can do" is today\'s failed page', async () => {
  const REASON = 'Something broke on our end. This didn\'t count toward your monthly songs.';
  await drive(() => ({ body: early() }), async (p) => {
    const node = p.dom.find(PLAYER);
    p.serve(() => ({ body: job('failed', { error_message_user: REASON }) }));
    await p.advance(POLL_MS);
    assert.equal(p.dom.find(PLAYER), node, 'the sound was cut');
    const { text, failed } = player().finishing;
    assert.equal(text, REASON);
    assert.equal(failed.heading, 'We couldn’t finish “slow.mp3”');
    assert.equal(failed.action, 'What you can do');
    assert.equal(p.dom.find(ANNOUNCE).textContent, '', 'said twice: the box in the player is an alert');
    await p.dom.act(async () => failed.onAction());
    assert.equal(p.has(PLAYER), false);
    const h = p.dom.find('[data-testid="job-failed"] h1');
    assert.equal(h.textContent, failed.heading);
    assert.ok(p.dom.find('[data-testid="job-failed"]').textContent.includes(REASON));
    assert.equal(p.dom.window.document.activeElement, h, 'the focus was lost');
  });
  // Opened after it failed: today's page at once.
  await drive(() => ({ body: job('failed', { playable: true, error_message_user: REASON }) }), async (p) => {
    assert.equal(p.has(PLAYER), false);
    assert.ok(p.has('[data-testid="job-failed"]'));
  });
});

test('play sooner: when nothing is heard, or the wait is too long, the line stops promising and the player stays', async () => {
  const says = async (p, text) => {
    assert.ok(p.has(PLAYER), `the player went away instead of: ${text}`);
    assert.equal(player().finishing.text, text);
    assert.equal(p.dom.find(ANNOUNCE).textContent, text);
  };
  // No answer, then an answer again.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(() => ({ status: 500 }));
    await p.advance(POLL_MS);
    assert.equal(player().finishing.text, ON_THE_WAY, 'one lost poll is not an outage');
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) await p.advance(BACKOFF_POLL_MS);
    await says(p, 'We can\'t get an update right now. You can keep playing.');
    p.serve(() => ({ body: job('done', FOUND) }));
    await p.advance(SLOW_POLL_MS);
    assert.equal(player().finishing, null, 'the page did not recover by itself');
  });
  // Stuck.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(() => ({ body: job('queued', { playable: undefined }) }));
    await p.advance(QUEUED_STALL_MS + MIN);
    await says(p, 'Tempo and song parts are taking longer than usual.');
  });
  // Signed out.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(NF);
    p.session(NO_SESSION);
    await p.advance(POLL_MS);
    await says(p, 'You\'ve been signed out.');
    assert.deepEqual(player().finishing.link, { href: '/login?return_to=%2Fjobs%2Fjob-poll-1', label: 'Sign in again' });
  });
  // Signed out, opened from a set: the page's own sign-in link, set kept.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(NF);
    p.session(NO_SESSION);
    await p.advance(POLL_MS);
    assert.deepEqual(player().finishing.link, { href: '/login?return_to=%2Fjobs%2Fjob-poll-1%3Fset%3Ddemo', label: 'Sign in again' });
  }, { signInHref: '/login?return_to=%2Fjobs%2Fjob-poll-1%3Fset%3Ddemo' });
  // Deleted somewhere else.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(NF);
    p.session(LIVE);
    await p.advance(POLL_MS);
    await p.advance(NOT_AVAILABLE_RECHECK_MS);
    await says(p, 'This song isn\'t available.');
  });
  // The page itself is signed out now, and the song answers 404: it stops asking, so it must stop promising.
  await drive(() => ({ body: early() }), async (p) => {
    p.serve(NF);
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1', signedIn: false }));
    await p.settle();
    const n = p.fetchCount;
    await p.advance(10 * SLOW_POLL_MS);
    assert.equal(p.fetchCount, n, 'setup: it still asks');
    await says(p, 'This song isn\'t available.');
  });
});

test('play sooner: a poll with no news does not render the player again', async () => {
  await drive(() => ({ body: early() }), async (p) => {
    await p.advance(POLL_MS);
    const [renders, polls] = [PlayerStub.seen.renders, p.fetchCount];
    await p.advance(5 * POLL_MS);
    assert.ok(p.fetchCount >= polls + 5, 'setup: no polls');
    assert.equal(PlayerStub.seen.renders, renders);
    p.serve(() => ({ body: job('done', FOUND) }));
    await p.advance(POLL_MS);
    assert.equal(player().bpm, 120, 'news did not reach the player');
  }, { backLabel: 'Back to your songs' });
});

test('play sooner: the box in the player leaves the next step to "What you can do"', async () => {
  const REASON = 'Something broke on our end.';
  const STEP = /YouTube links are off right now/;
  const link = { youtube_url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' };
  const retry = { action: 'none', options: { links: 'off', upload: 'free', upload_helps: true } };
  const serve = (body) => () => (fetches.at(-1).endsWith('/retry') ? { body: retry } : { body });
  await drive(serve(early(link)), async (p) => {
    p.serve(serve(job('failed', { ...link, error_message_user: REASON })));
    await p.advance(POLL_MS);
    await p.settle();
    assert.equal(player().finishing.text, REASON);
    await p.dom.act(async () => player().finishing.failed.onAction());
    assert.match(p.dom.find('[data-testid="job-failed"]').textContent, STEP);
  });
});

test('play sooner: the player stays only for the song it opened for', async () => {
  await drive(() => ({ body: early() }), async (p) => {
    assert.ok(p.has(PLAYER));
    p.serve(() => ({ body: job('extracting', { id: 'job-poll-2' }) }));
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-2' }));
    await p.settle();
    assert.equal(p.has(PLAYER), false, 'the next song opened before it was playable');
    // Back to the first, which has gone back in the queue meanwhile.
    p.serve(() => ({ body: job('queued') }));
    await p.dom.rerender(p.host, React.createElement(JobView, { id: 'job-poll-1' }));
    await p.settle();
    assert.equal(p.has(PLAYER), false, 'an earlier visit opened a song that cannot be played');
  });
});

test('play sooner: someone playing the demo is told the song is ready, and stays in the demo until they ask', async () => {
  await drive(() => ({ body: job('extracting') }), async (p) => {
    await openDemo(p);
    p.serve(() => ({ body: early() }));
    await p.advance(POLL_MS);
    assert.equal(WaitDemoStub.seen.props.state.kind, 'ready');
    assert.equal(p.has(PLAYER), false, 'the song opened under the demo');
    await closeDemo(p);
    assert.ok(p.has(PLAYER), '"Play it" did not open the song');
    assert.equal(focused(p), p.dom.find('[data-testid="player-title"]'));
  });
});

// ─── the browser tab (lib/use-page-title.ts) ─────────────────────────────────

const PLAIN = 'Play along · stem-loops';
const tabAfter = (serve, props, session, ms = 0) => {
  let tab;
  return drive(serve, async (p) => {
    if (ms) await p.advance(ms);
    tab = document.title;
  }, { ...props }, session).then(() => tab);
};
/** Every page starts with the server's plain title. */
const withPlainTitle = (serve) => (...a) => {
  if (document.title !== PLAIN) document.title = PLAIN;
  return serve(...a);
};

test('the tab names the open song, song first', async () => {
  const serve = withPlainTitle(() => ({ body: job('separating', { title: 'Ann Lee - Born Down (Official Audio)' }) }));
  assert.equal(await tabAfter(serve), 'Born Down · stem-loops');
});

test('the demo pages keep their own title; a demo song opened by its link has its real name', async () => {
  const { DEMO_SONGS } = await import(pathToFileURL(join(dir, 'demo-catalog.mjs')).href);
  const demo = { ...DEMO_SONGS[0], id: `${DEMO_SONGS[0].idPrefix}-0000-4000-8000-000000000001` };
  const serve = withPlainTitle(() => ({ body: job('done', { id: demo.id, title: 'MASTERED_v3 file', is_demo: true }) }));
  assert.equal(await tabAfter(serve, { id: demo.id, demo: true }), PLAIN);
  assert.equal(await tabAfter(serve, { id: demo.id, signedIn: false }), `${demo.title} · stem-loops`);
});

test('the tab stops naming a song the page says is not there', async () => {
  const gone = () => withPlainTitle((n) => (n === 1 ? { body: job('separating', { title: 'Born Down' }) } : { status: 404 }));
  const long = SLOW_POLL_MS + NOT_AVAILABLE_RECHECK_MS;
  assert.equal(await tabAfter(gone(), {}, () => ({ status: 200 }), long), PLAIN, 'not available');
  assert.equal(await tabAfter(gone(), {}, () => ({ status: 401 }), long), PLAIN, 'the session ended');
  assert.equal(await tabAfter(gone(), { signedIn: false }, undefined, long), PLAIN, 'missing');
});
