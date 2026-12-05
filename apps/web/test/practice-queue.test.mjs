// The page queue for the practice events (lib/practice-queue.ts): synchronous enqueue, closed
// list, batches of 20 by navigator.sendBeacon to /api/events on pagehide, on the page becoming
// hidden and every 30 s, bounded, and never throwing. Timers, the beacon and the page hooks are
// captured, never slept on.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const graph = buildModuleGraph({ name: 'practice-queue', entries: ['lib/practice-queue.ts'] });
const PQ = await import(graph.url('lib/practice-queue.ts'));
const AL = await import(graph.url('lib/practice-allowlist.ts'));

function harness({ accept = () => true } = {}) {
  const beacons = [];
  const ticks = [];
  const hides = [];
  const q = PQ.createPracticeQueue({
    beacon: (url, body) => {
      const ok = accept(beacons.length);
      if (ok === 'throw') throw new Error('beacon blew up');
      beacons.push([url, JSON.parse(body), ok]);
      return ok;
    },
    setTick: (cb, ms) => { ticks.push({ cb, ms }); return () => {}; },
    onPageHide: (cb) => { hides.push(cb); },
  });
  const sent = () => beacons.filter(([, , ok]) => ok).flatMap(([, b]) => b.events);
  return { q, beacons, ticks, hides, sent };
}

test('constants: /api/events, every 30 s, at most 200 waiting, batches of 20', () => {
  assert.equal(PQ.EVENTS_URL, '/api/events');
  assert.equal(PQ.FLUSH_INTERVAL_MS, 30_000);
  assert.equal(PQ.MAX_QUEUE, 200);
  assert.equal(AL.MAX_EVENTS_PER_BATCH, 20);
});

test('enqueue only pushes: no beacon until a flush; the first event starts ONE 30 s tick and ONE pagehide hook', () => {
  const h = harness();
  assert.equal(h.ticks.length, 0, 'nothing runs on a page that never sends an event');
  h.q.enqueue('play_start', 'no');
  h.q.enqueue('loop_set', null);
  assert.equal(h.beacons.length, 0);
  assert.equal(h.q.size(), 2);
  assert.deepEqual(h.ticks.map((t) => t.ms), [30_000]);
  assert.equal(h.hides.length, 1);
});

test('the tick flushes, and pagehide flushes: body is exactly { events: [{ name, prop }] } to /api/events', () => {
  const h = harness();
  h.q.enqueue('play_minutes', 'yes');
  h.ticks[0].cb();
  assert.deepEqual(h.beacons, [['/api/events', { events: [{ name: 'play_minutes', prop: 'yes' }] }, true]]);
  assert.equal(h.q.size(), 0);
  h.q.enqueue('set_list_add', null);
  h.hides[0]();
  assert.deepEqual(h.beacons[1], ['/api/events', { events: [{ name: 'set_list_add', prop: null }] }, true]);
  h.q.flush();
  assert.equal(h.beacons.length, 2, 'an empty queue sends nothing');
});

test('a flush sends batches of at most 20, in order', () => {
  const h = harness();
  for (let i = 0; i < 45; i++) h.q.enqueue('speed_change', ['100', '90', '75'][i % 3]);
  h.q.flush();
  assert.deepEqual(h.beacons.map(([, b]) => b.events.length), [20, 20, 5]);
  assert.deepEqual(h.sent().map((e) => e.prop).slice(0, 4), ['100', '90', '75', '100']);
  assert.equal(h.q.size(), 0);
});

test('a refused beacon keeps that batch and the rest for the next flush (no loss, no duplicate)', () => {
  const h = harness({ accept: (n) => n !== 1 });
  for (let i = 0; i < 45; i++) h.q.enqueue('part_mute', 'drums');
  h.q.flush();
  assert.equal(h.sent().length, 20);
  assert.equal(h.q.size(), 25, 'the refused batch and the one after it stay');
  h.q.flush();
  assert.equal(h.sent().length, 45);
  assert.equal(h.q.size(), 0);
});

test('a beacon that throws is swallowed and loses nothing', () => {
  const h = harness({ accept: () => 'throw' });
  h.q.enqueue('chords_view', 'simple');
  assert.doesNotThrow(() => h.q.flush());
  assert.equal(h.q.size(), 1);
});

test('at most 200 wait: the oldest are kept, later ones dropped', () => {
  const h = harness();
  for (let i = 0; i < 205; i++) h.q.enqueue('play_minutes', i < 200 ? 'no' : 'yes');
  assert.equal(h.q.size(), 200);
  h.q.flush();
  assert.ok(h.sent().every((e) => e.prop === 'no'));
});

test('anything off the closed list is dropped before it is queued', () => {
  const h = harness();
  const id = '3f2b9c1e-8a7d-4e2f-9b1c-0d5e6f7a8b9c';
  h.q.enqueue('play_start', id);
  h.q.enqueue('play_minutes', 'https://stem-loops.com/jobs/x');
  h.q.enqueue('part_mute', 'My Song.mp3');
  h.q.enqueue('speed_change', '50');
  h.q.enqueue('loop_set', 'x');
  h.q.enqueue('play_start', null);
  h.q.enqueue('signup', null);
  h.q.enqueue('toString', null);
  h.q.enqueue('__proto__', null);
  assert.equal(h.q.size(), 0);
  assert.equal(h.ticks.length, 0, 'a dropped event starts nothing');
});

test('enqueue never throws, even if starting the tick fails', () => {
  const q = PQ.createPracticeQueue({
    beacon: () => true,
    setTick: () => { throw new Error('no timers'); },
    onPageHide: () => {},
  });
  assert.doesNotThrow(() => q.enqueue('loop_set', null));
});

test('production defaults: navigator.sendBeacon, setInterval 30 s, window pagehide, document hidden (nothing injected)', () => {
  const beacons = [];
  const listeners = [];
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { sendBeacon: (url, body) => { beacons.push([url, JSON.parse(body)]); return true; } },
    configurable: true,
  });
  const docListeners = [];
  globalThis.window = { addEventListener: (type, cb) => listeners.push([type, cb]) };
  globalThis.document = { visibilityState: 'visible', addEventListener: (type, cb) => docListeners.push([type, cb]) };
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const q = PQ.createPracticeQueue();
    q.enqueue('play_start', 'yes');
    assert.deepEqual(listeners.map(([t]) => t), ['pagehide']);
    mock.timers.tick(29_999);
    assert.equal(beacons.length, 0);
    mock.timers.tick(1);
    assert.deepEqual(beacons, [['/api/events', { events: [{ name: 'play_start', prop: 'yes' }] }]]);
    q.enqueue('loop_set', null);
    listeners[0][1]();
    assert.deepEqual(beacons[1], ['/api/events', { events: [{ name: 'loop_set', prop: null }] }]);
    // The page going out of sight flushes too (iOS may never fire pagehide for a discarded tab).
    assert.deepEqual(docListeners.map(([t]) => t), ['visibilitychange']);
    q.enqueue('chords_view', 'simple');
    docListeners[0][1](); // still visible (e.g. coming back): nothing sent
    assert.equal(beacons.length, 2);
    assert.equal(q.size(), 1);
    globalThis.document.visibilityState = 'hidden';
    docListeners[0][1]();
    assert.deepEqual(beacons[2], ['/api/events', { events: [{ name: 'chords_view', prop: 'simple' }] }]);
    assert.equal(q.size(), 0);
    assert.equal(listeners.length + docListeners.length, 2, 'one hook each, on the first event only');
  } finally {
    mock.timers.reset();
    delete globalThis.window;
    delete globalThis.document;
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
  }
});

test('production default without sendBeacon (old browser, server render): nothing sent, nothing thrown, kept', () => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    const q = PQ.createPracticeQueue({ setTick: () => () => {}, onPageHide: () => {} });
    q.enqueue('loop_set', null);
    assert.doesNotThrow(() => q.flush());
    assert.equal(q.size(), 1);
  } finally {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
  }
});

test('the page singleton is a real queue', () => {
  for (const k of ['enqueue', 'flush', 'size']) assert.equal(typeof PQ.practiceQueue[k], 'function', k);
});

test('a near-miss prop (a listed word with something around it) is dropped before it is queued (R2 A1)', () => {
  const h = harness();
  for (const [name, prop] of [
    ['play_start', 'no-3f2b9c1e'], ['play_minutes', 'yes1'], ['play_start', 'xno'],
    ['speed_change', '75x'], ['speed_change', '1000'], ['part_mute', 'drums/abc'], ['part_mute', 'kickdrums'],
    ['chords_view', 'simple!'], ['chords_view', 'detail'], ['play_start', ''],
  ]) h.q.enqueue(name, prop);
  assert.equal(h.q.size(), 0);
  assert.equal(h.ticks.length, 0, 'nothing queued, so no tick started');
  h.q.enqueue('part_mute', 'drums');
  assert.equal(h.q.size(), 1, 'the exact word is still queued');
});
