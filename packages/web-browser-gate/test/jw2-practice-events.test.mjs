// T2 (#605): jw2's beacon probe and its pure judge, run against fakes, so a WebKit run's
// verdicts are proved to read the real calls. The journey itself needs the loopback stack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.JOURNEY_BASE_URL ??= 'http://127.0.0.1:3104';
const { BEACON_PROBE, judgePracticeEvents, PRACTICE_PROPS } = await import('../journeys/jw2-practice-events-ios.mjs');

// A random uuid, NOT a catalog prefix: the journey's demo song is whatever row the stack flags is_demo.
const DEMO = 'e41c7a02-5b6d-4f08-9a13-7c2d8e0b64f1';
const body = (...events) => JSON.stringify({ events });
const good = () => ({
  beacons: [{ url: '/api/events', body: body({ name: 'play_start', prop: 'yes' }), ok: true }],
  rows: '1',
  demoId: DEMO,
  play: { before: 0, during: 2.9, paused1: 3.1, paused2: 3.1 },
});
const failing = (t) => judgePracticeEvents(t).filter((r) => !r.ok).map((r) => r.name);

test('BEACON_PROBE records url, body and the REAL return value, and passes both through', () => {
  const calls = [];
  let answer = true;
  globalThis.window = { navigator: { sendBeacon(u, d) { calls.push([u, d]); return answer; } } };
  try {
    BEACON_PROBE();
    assert.equal(window.navigator.sendBeacon('/api/events', '{"events":[]}'), true);
    answer = false;
    assert.equal(window.navigator.sendBeacon('/x', 'b'), false);
    assert.deepEqual(calls, [['/api/events', '{"events":[]}'], ['/x', 'b']]);
    assert.deepEqual(window.__jwBeacons, [
      { url: '/api/events', body: '{"events":[]}', ok: true },
      { url: '/x', body: 'b', ok: false },
    ]);
  } finally {
    delete globalThis.window;
  }
});

test('BEACON_PROBE: a throwing sendBeacon still throws to the page, and is recorded as not accepted', () => {
  globalThis.window = { navigator: { sendBeacon() { throw new Error('quota'); } } };
  try {
    BEACON_PROBE();
    assert.throws(() => window.navigator.sendBeacon('/api/events', 'x'), /quota/);
    assert.deepEqual(window.__jwBeacons, [{ url: '/api/events', body: 'x', ok: false }]);
  } finally {
    delete globalThis.window;
  }
});

test('judge: the good trace passes every check', () => {
  const r = judgePracticeEvents(good());
  assert.equal(r.length, 8);
  assert.deepEqual(failing(good()), []);
});

test('judge: each broken condition fails its own check', () => {
  const cases = [
    [(t) => { t.play.during = 0.5; }, 'Play really plays'],
    [(t) => { t.play.during = NaN; }, 'Play really plays'],
    [(t) => { t.play.paused2 = 3.3; }, 'Pause stops it'],
    [(t) => { t.beacons = []; }, 'every beacon the page sent went to /api/events'],
    [(t) => { t.beacons.push({ url: '/api/other', body: body(), ok: true }); }, 'every beacon the page sent went to /api/events'],
    [(t) => { t.beacons[0].ok = false; }, 'the browser accepted the beacon'],
    [(t) => { t.beacons[0].body = '{"events":[{"name":"play_start","prop":"yes"}],"user_id":"u"}'; }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = body({ name: 'play_start', prop: 'yes', job: DEMO }); }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = body({ name: 'play_start', prop: 'no-3f2b9c1e' }); }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = body({ name: 'signup', prop: null }); }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = 'not json'; }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = body(); }, 'each body is exactly'],
    [(t) => { t.beacons[0].body = JSON.stringify({ events: [{ name: 'play_start', prop: DEMO.slice(0, 8) }] }) + ' ' + DEMO; }, 'no body carries the job id'],
    [(t) => { t.beacons[0].body = body({ name: 'play_start', prop: 'no' }); }, 'a play_start for a demo song'],
    [(t) => { t.rows = '0'; }, 'the route stored it signed out'],
  ];
  for (const [mut, want] of cases) {
    const t = good();
    mut(t);
    const f = failing(t);
    assert.ok(f.some((n) => n.startsWith(want)), `${want}: failed=${JSON.stringify(f)}`);
  }
});

test('judge: ONE bad beacon among good ones fails its check, whichever position it takes (every, not some)', () => {
  const ok = () => ({ url: '/api/events', body: body({ name: 'play_minutes', prop: 'yes' }), ok: true });
  const first = good().beacons[0];
  for (const order of ['bad-first', 'bad-last']) {
    const place = (bad) => (order === 'bad-first' ? [bad, ok()] : [ok(), bad]);
    const refused = place({ ...ok(), ok: false });
    assert.ok(failing({ ...good(), beacons: refused }).some((n) => n.startsWith('the browser accepted the beacon')), `${order}: refused beacon`);
    const leaky = place({ ...ok(), body: body({ name: 'play_minutes', prop: 'yes' }) + ' ' + DEMO });
    assert.ok(failing({ ...good(), beacons: leaky }).some((n) => n.startsWith('no body carries the job id')), `${order}: job id in one body`);
    const bodyless = place({ ...ok(), body: null });
    assert.ok(failing({ ...good(), beacons: bodyless }).some((n) => n.startsWith('no body carries the job id')), `${order}: one body is not text`);
  }
  assert.deepEqual(failing({ ...good(), beacons: [first, { ...first }] }), [], 'all good beacons pass');
});

test('judge: boundaries (empty beacon list, missing demo id, wrong single key, 20 vs 21 events, mixed events)', () => {
  const names = (t) => failing(t);
  assert.ok(names({ ...good(), beacons: [] }).some((n) => n.startsWith('the browser accepted the beacon')), 'no beacon is not an accepted beacon');
  assert.ok(names({ ...good(), demoId: '' }).some((n) => n.startsWith('no body carries the job id')), 'no demo id cannot prove the id is absent');
  const one = { name: 'play_minutes', prop: 'yes' };
  const wrongKey = { ...good(), beacons: [{ url: '/api/events', body: JSON.stringify({ evts: [{ name: 'play_start', prop: 'yes' }] }), ok: true }] };
  assert.ok(names(wrongKey).some((n) => n.startsWith('each body is exactly')), 'a single key that is not "events"');
  const many = (n) => ({ ...good(), beacons: [{ url: '/api/events', body: body({ name: 'play_start', prop: 'yes' }, ...Array(n - 1).fill(one)), ok: true }] });
  assert.deepEqual(names(many(20)), [], '20 events is the most a body may carry');
  assert.ok(names(many(21)).some((n) => n.startsWith('each body is exactly')), '21 events is too many');
  const mixed = { ...good(), beacons: [{ url: '/api/events', body: body({ name: 'play_start', prop: 'yes' }, one, { name: 'loop_set', prop: null }), ok: true }] };
  assert.deepEqual(names(mixed), [], 'a play_start "yes" among other events still counts');
});

test('judge: checks stay independent (empty list, bad body first, play_minutes is not play_start)', () => {
  const empty = failing({ ...good(), beacons: [] });
  assert.ok(empty.some((n) => n.startsWith('no body carries the job id')), 'no beacon cannot prove the id is absent');
  assert.ok(empty.some((n) => n.startsWith('each body is exactly')), 'no beacon is not a well-shaped beacon');
  assert.ok(empty.some((n) => n.startsWith('the browser accepted the beacon')), 'no beacon is not an accepted beacon');
  // A bad body BEFORE a good play_start beacon must not hide the good one's events.
  for (const bad of ['x', '{"x":1}']) {
    const f = failing({ ...good(), beacons: [{ url: '/api/events', body: bad, ok: true }, good().beacons[0]] });
    assert.ok(f.some((n) => n.startsWith('each body is exactly')), `bad body ${bad} fails the shape check`);
    assert.ok(!f.some((n) => n.startsWith('a play_start')), `bad body ${bad} first: the later play_start still counts`);
  }
  // play_minutes "yes" is not a play_start "yes".
  const minutesOnly = { ...good(), beacons: [{ url: '/api/events', ok: true, body: body({ name: 'play_start', prop: 'no' }, { name: 'play_minutes', prop: 'yes' }) }] };
  assert.ok(failing(minutesOnly).some((n) => n.startsWith('a play_start')), 'play_minutes "yes" does not count as play_start');
});

test('the journey repeats the app closed list exactly (apps/web/src/lib/practice-allowlist.ts)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../apps/web/src/lib/practice-allowlist.ts'), 'utf8');
  const block = src.slice(src.indexOf('PRACTICE_EVENT_PROPS = {'), src.indexOf('} as const;'));
  const app = {};
  for (const m of block.matchAll(/^\s*([a-z_]+): (null|\[([^\]]*)\]),/gm)) {
    app[m[1]] = m[2] === 'null' ? null : [...m[3].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  }
  assert.deepEqual(app, { ...PRACTICE_PROPS });
});
