// #789: the evidence a stalled WebKit upload leaves behind. Fake page/context only; no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.JOURNEY_BASE_URL ??= 'http://127.0.0.1:3104';
process.env.JOURNEY_EVIDENCE_DIR ??= mkdtempSync(join(tmpdir(), 'diag-'));
const { attachLog, stripUrl, redactQueries, Journey } = await import('../journeys/lib.mjs');
const { makeDemo } = await import('../journeys/j9-demo-signed-out.mjs');

const failedReq = (method, url, errorText) => ({ method: () => method, url: () => url, failure: () => (errorText === undefined ? null : { errorText }) });

test('stripUrl keeps scheme/host/path only: no query, fragment or credentials', () => {
  assert.equal(stripUrl('http://127.0.0.1:54322/storage/v1/b/up.mp3?X-Amz-Signature=SECRET&X-Amz-Credential=K#f'), 'http://127.0.0.1:54322/storage/v1/b/up.mp3');
  assert.equal(stripUrl('http://user:pw@host:1/p?q=1'), 'http://host:1/p');
  assert.equal(stripUrl('not a url?token=SECRET'), 'not a url');
});

test('attachLog records requestfailed as "METHOD url — text", with no query string', () => {
  const page = new EventEmitter();
  const log = { console: [], http: [] };
  attachLog(page, log);
  page.emit('requestfailed', failedReq('PUT', 'http://127.0.0.1:54322/b/o.mp3?X-Amz-Signature=SECRET', 'net::ERR_FAILED'));
  page.emit('requestfailed', failedReq('POST', 'http://127.0.0.1:3104/api/jobs', undefined));
  assert.deepEqual(log.failed, ['PUT http://127.0.0.1:54322/b/o.mp3 — net::ERR_FAILED', 'POST http://127.0.0.1:3104/api/jobs — unknown']);
  assert.ok(!JSON.stringify(log).includes('SECRET'));
});

test('attachLog still records console errors and >=400 responses only', () => {
  const page = new EventEmitter();
  const log = { console: [], http: [], failed: [] };
  attachLog(page, log);
  page.emit('console', { type: () => 'error', text: () => 'boom' });
  page.emit('console', { type: () => 'log', text: () => 'fine' });
  const res = (status) => ({ status: () => status, request: () => ({ method: () => 'GET' }), url: () => 'http://h/x?X-Amz-Signature=S' });
  page.emit('response', res(200));
  page.emit('response', res(500));
  assert.deepEqual(log.console, ['boom']);
  assert.deepEqual(log.http, ['500 GET http://h/x?']);
  assert.deepEqual(log.failed, []);
});

function fakeCtx(log) {
  let closed = false;
  const page = {
    screenshot: async ({ path }) => { (page.shots ??= []).push(path); },
    locator: () => ({ first: () => ({ innerText: async () => 'Upload failed: network error' }) }),
  };
  return { ctx: { newPage: async () => page, close: async () => { closed = true; }, get closed() { return closed; } }, log, page };
}

test('makeDemo: an upload timeout keeps the log, shoots the page, saves its text, and rethrows', async () => {
  const j = new Journey('t-diag', 'diag');
  const log = { console: ['c'], http: [], failed: ['PUT http://h/p — net::ERR_FAILED'] };
  const f = fakeCtx(log);
  await assert.rejects(
    makeDemo(j, { mint: () => ({}), newContext: async () => f, upload: async () => { throw new Error('TimeoutError: page.waitForURL'); } }),
    /TimeoutError/,
  );
  assert.equal(f.page.shots.length, 1);
  assert.match(f.page.shots[0], /makedemo-timeout\.png$/);
  assert.equal(readFileSync(join(j.dir, 'makedemo-timeout.txt'), 'utf8'), 'Upload failed: network error');
  assert.equal(f.ctx.closed, true);
  const r = j.result();
  assert.deepEqual(r.setup_log.failed, log.failed);
  assert.deepEqual(r.failed_requests, []);
  assert.ok(r.notes.some((n) => /makeDemo failed: Error: TimeoutError/.test(n)));
});

test('console and pageerror text lose presigned query strings (public evidence)', () => {
  const page = new EventEmitter();
  const log = { console: [], http: [], failed: [] };
  attachLog(page, log);
  const u = 'http://127.0.0.1:54322/b/_input.mp3?X-Amz-Credential=test%2Fx&X-Amz-Signature=SECRET';
  page.emit('console', { type: () => 'error', text: () => `Refused to connect to ${u} because CSP` });
  page.emit('pageerror', new Error(`XMLHttpRequest cannot load ${u}`));
  assert.deepEqual(log.console, ['Refused to connect to http://127.0.0.1:54322/b/_input.mp3? because CSP', 'pageerror: Error: XMLHttpRequest cannot load http://127.0.0.1:54322/b/_input.mp3?']);
  assert.ok(!JSON.stringify(log).includes('SECRET'));
  assert.equal(redactQueries('no url here?x=1'), 'no url here?x=1');
});
