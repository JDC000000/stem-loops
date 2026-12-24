// GET /api/health for an outside uptime checker: 200 while songs are being processed, else 503. The real route and
// lib/service-health.ts; the song server is a local HTTP server, the database read is a stub. The SQL itself runs
// on real Postgres in health-queue-pg.test.mjs.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { buildModuleGraph } from './helpers/module-graph.mjs';

const graph = buildModuleGraph({
  name: 'health-route',
  entries: ['app/api/health/route.ts'],
  overrides: { 'lib/db.ts': 'export const db = { query: (t, p) => globalThis.__hr.query(t, p) };' },
  packages: {
    'next/server': `export class NextResponse {
      static json(body, init) { return { body, status: init.status, headers: init.headers }; } }`,
  },
});
const lib = await import(graph.url('lib/service-health.ts'));
const { GET } = await import(graph.url('app/api/health/route.ts'));

let reply; // what the song server does with a request
let hits = 0;
const server = createServer((req, res) => { hits += 1; reply(res); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_OK = `http://127.0.0.1:${server.address().port}/health`;
const answer = (status, body) => (res) => { res.writeHead(status); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
after(() => { server.closeAllConnections(); server.close(); });

const realNow = Date.now;
const realTimeout = AbortSignal.timeout;
const realError = console.error;
let clock = realNow();
let logged;
beforeEach(() => {
  clock += 10 * 60_000; // past every cache
  Date.now = () => clock;
  hits = 0;
  logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  reply = answer(200, { status: 'ok', sentry: 'on' });
  process.env.WORKER_HEALTH_URL = URL_OK;
  queue({ waited_s: null, running: false });
});
after(() => { Date.now = realNow; console.error = realError; });

function queue(row) {
  globalThis.__hr = { n: 0, query: async () => { globalThis.__hr.n += 1; return { rows: [row] }; } };
}
/** Song server and database limits shortened for the tests that wait for them. */
async function hurried(fn) {
  const realSet = globalThis.setTimeout;
  AbortSignal.timeout = (ms) => realTimeout.call(AbortSignal, ms === lib.PROBE_TIMEOUT_MS ? 60 : ms);
  globalThis.setTimeout = (f, ms, ...a) => realSet(f, ms === lib.PROBE_TIMEOUT_MS ? 60 : ms, ...a);
  try { return await fn(); } finally { AbortSignal.timeout = realTimeout; globalThis.setTimeout = realSet; }
}
const hang = () => {};

test('healthy: 200, and the body says only ok', async () => {
  const res = await GET();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('503 when the song server is not set, refuses, errors, redirects or is something else', async () => {
  const cases = [
    ['not set', undefined], ['blank', ' '], ['not a url', 'nope'], ['refused', 'http://127.0.0.1:9/health'],
    ['500', URL_OK, answer(500, { status: 'ok' })], ['502', URL_OK, answer(502, 'x')], ['not json', URL_OK, answer(200, '<html>')],
    ['other json', URL_OK, answer(200, { status: 'starting' })], ['null', URL_OK, answer(200, null)],
    ['redirect', URL_OK, (res) => { reply = answer(200, { status: 'ok' }); res.writeHead(302, { location: '/ok' }); res.end(); }],
  ];
  for (const [name, url, how] of cases) {
    clock += 10 * 60_000;
    if (url === undefined) delete process.env.WORKER_HEALTH_URL; else process.env.WORKER_HEALTH_URL = url;
    if (how) reply = how;
    queue({ waited_s: 1, running: true }); // a heartbeat does not excuse any of these
    const res = await GET();
    assert.equal(res.status, 503, name);
    assert.deepEqual(res.body, { ok: false }, name);
    assert.deepEqual(logged.splice(0), ['[health] not ok: song server'], name);
  }
});

test('no answer in time: 200 while a song in progress has a fresh heartbeat, else 503', async () => {
  reply = hang;
  queue({ waited_s: 5, running: true });
  assert.equal((await hurried(GET)).status, 200);
  clock += 10 * 60_000;
  queue({ waited_s: null, running: false });
  assert.equal((await hurried(GET)).status, 503);
});

test('the queue: 10 minutes with nothing in progress, 60 with songs in progress', async () => {
  for (const [waited_s, running, want] of [
    [600, false, 200], [601, false, 503], [601, true, 200], [1800, true, 200], [3600, true, 200], [3601, true, 503],
    [-900, false, 200], [null, false, 200], ['601', false, 503], ['x', true, 503],
  ]) {
    clock += 10 * 60_000;
    queue({ waited_s, running });
    assert.equal((await GET()).status, want, `${waited_s} ${running}`);
  }
});

test('a full queue is not an alarm, with one slot or two', () => {
  const songs = 19; // ahead of the last of the 20 that admission lets in
  for (const slots of [1, 2]) assert.equal(lib.verdict('up', { waited_s: Math.ceil(songs / slots) * 180, running: true }), null);
  assert.ok(lib.QUEUE_BUSY_LIMIT_S < 90 * 60);
});

test('a database error is 503, whether it rejects, throws, answers nothing or never answers', async () => {
  for (const query of [async () => { throw new Error('x'); }, () => { throw new Error('no url'); }, async () => ({ rows: [] }), () => new Promise(() => {})]) {
    clock += 10 * 60_000;
    globalThis.__hr = { query };
    const res = await hurried(GET);
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { ok: false });
    assert.deepEqual(logged.splice(0), ['[health] not ok: database']);
  }
});

test('one probe and one read per 20 s, shared by callers that arrive together', async () => {
  await Promise.all([GET(), GET(), GET()]);
  clock += lib.CACHE_MS - 1;
  await GET();
  assert.deepEqual([hits, globalThis.__hr.n], [1, 1]);
  clock += 1;
  await GET();
  assert.deepEqual([hits, globalThis.__hr.n], [2, 2]);
});

test('a read that hangs is not repeated on another connection for a minute', async () => {
  let n = 0;
  globalThis.__hr = { query: () => { n += 1; return new Promise(() => {}); } };
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await hurried(GET)).status, 503);
    clock += lib.CACHE_MS;
  }
  assert.equal(n, 1);
  assert.equal((await hurried(GET)).status, 503);
  assert.equal(n, 2);
});
