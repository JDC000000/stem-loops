// One-tap part names: where a name is kept and how it reaches the account
// (src/lib/play/part-name-sync.ts). Pure module, imported directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CLOCK_SLACK_MS, PART_NAMES_PENDING_KEY_PREFIX, partNamesKey } from '../src/lib/play/part-names.ts';
import { mergePartNames, openPartNames, parseAccountNames, sendPartName } from '../src/lib/play/part-name-sync.ts';

const JOB = 'job-1';
const QUEUE = PART_NAMES_PENDING_KEY_PREFIX + JOB;
const T = Date.parse('2026-12-23T12:00:00Z');
const fakeStorage = (init = {}) => {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), json: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null) };
};
const acc = (start_ms, name, updated = T) => ({ start_ms, name, updated });
const edit = (slot, name) => ({ slot, name, label: 'verse', confidence: 0.4 });
/** A sender that records calls and answers from `answers` (then 'ok'). */
const sender = (...answers) => {
  const sent = [];
  return Object.assign(async (job, slot, c) => { sent.push([job, slot, c.name]); return answers.length ? answers.shift() : 'ok'; }, { sent });
};

test('parseAccountNames: null unless the server sent a list; bad rows are dropped', () => {
  for (const raw of [undefined, null, {}, 'x', 1]) assert.equal(parseAccountNames(raw), null);
  assert.equal(parseAccountNames('unavailable'), 'unavailable');
  assert.deepEqual(parseAccountNames([]), []);
  assert.deepEqual(
    parseAccountNames([{ start_ms: 5, name: ' Verse ', updated_at: '2026-12-23T12:00:00Z' }, null, 7, { start_ms: -1, name: 'A' }, { start_ms: '5', name: 'A' }, { start_ms: 5, name: ' ' }, { start_ms: 9, name: 'B' }]),
    [acc(5, 'Verse'), acc(9, 'B', 0)],
  );
});

test('device-only song (demo, signed out, not the owner): saved here exactly as before, nothing is ever sent', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 0: 'Intro' } });
  const send = sender();
  const s = openPartNames({ jobId: JOB, account: null, storage: st, send });
  assert.equal(s.onAccount, false);
  assert.equal(s.save([edit('5000', 'Verse')]), true);
  assert.deepEqual(s.names(), { 0: 'Intro', 5000: 'Verse' });
  assert.equal(await s.flush(), true);
  assert.deepEqual(send.sent, []);
  assert.deepEqual(st.json(partNamesKey(JOB)), { 0: 'Intro', 5000: 'Verse' });
  assert.equal(st.m.has(QUEUE), false);
  s.save([edit('0', null), edit('5000', null)]);
  assert.equal(st.m.size, 0);
});

test('owned song: a name is kept on the device first, sent, then taken off the device', async () => {
  const st = fakeStorage();
  const send = sender();
  const s = openPartNames({ jobId: JOB, account: [acc(0, 'Intro')], storage: st, send, now: () => T });
  assert.equal(s.onAccount, true);
  assert.equal(s.save([edit('5000', 'Verse')]), true);
  assert.deepEqual(st.json(QUEUE), { 5000: { name: 'Verse', label: 'verse', confidence: 0.4, at: T } });
  assert.deepEqual(s.names(), { 0: 'Intro', 5000: 'Verse' });
  assert.equal(await s.flush(), true);
  assert.deepEqual(send.sent, [[JOB, '5000', 'Verse']]);
  assert.equal(st.m.size, 0);
  assert.equal(await s.flush(), true);
  assert.equal(send.sent.length, 1, 'sent once');
});

test('offline: the name stays, and is sent the next time the song is opened', async () => {
  const st = fakeStorage();
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send: sender('stop'), now: () => T });
  s.save([edit('5000', 'Verse'), edit('9000', 'Solo')]);
  assert.equal(await s.flush(), false);
  assert.deepEqual(Object.keys(st.json(QUEUE)), ['5000', '9000']);
  const send = sender();
  const again = openPartNames({ jobId: JOB, account: [], storage: st, send, now: () => T });
  assert.deepEqual(again.names(), { 5000: 'Verse', 9000: 'Solo' }, 'shown before it is sent');
  assert.equal(await again.flush(), true);
  assert.deepEqual(send.sent.map((x) => x[1]), ['5000', '9000']);
  assert.equal(st.m.size, 0);
});

test('a name given while another is being sent is sent too, the newest one last', async () => {
  const st = fakeStorage();
  let release;
  const sent = [];
  const send = (job, slot, c) => { sent.push([slot, c.name]); return new Promise((r) => { release = r; }); };
  let t = T;
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send, now: () => t++ });
  s.save([edit('0', 'Verse')]);
  const first = s.flush();
  await new Promise(setImmediate);
  s.save([edit('0', 'Chorus')]);
  assert.equal(s.flush(), first, 'one sender at a time');
  release('ok');
  await new Promise(setImmediate);
  assert.deepEqual(st.json(QUEUE)['0'].name, 'Chorus', 'the newer change is still waiting');
  assert.deepEqual(sent, [['0', 'Verse'], ['0', 'Chorus']]);
  release('ok');
  assert.equal(await first, true);
  assert.equal(st.m.size, 0);
});

test('the account names could not be read: a change waits with its date and wins the next time they can', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 0: 'Old intro', 9000: 'Old solo' }, [QUEUE]: { 7000: { name: 'Bridge', at: T } } });
  const send = sender();
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T + 60_000 });
  assert.equal(s.onAccount, true);
  assert.deepEqual(s.names(), { 0: 'Old intro', 7000: 'Bridge', 9000: 'Old solo' });
  assert.equal(st.json(partNamesKey(JOB))[0], 'Old intro', 'nothing is moved yet');
  assert.equal(s.save([edit('5000', 'Chorus'), edit('9000', null)]), true);
  assert.deepEqual(s.names(), { 0: 'Old intro', 5000: 'Chorus', 7000: 'Bridge' });
  assert.equal(await s.flush(), false);
  assert.deepEqual(send.sent, [], 'nothing is sent blind');
  assert.equal(st.json(QUEUE)[5000].at, T + 60_000);
  assert.equal(st.json(QUEUE)[9000].name, null, 'a name that was there at open is really removed');

  const again = openPartNames({ jobId: JOB, account: [acc(5000, 'Verse')], storage: st, send, now: () => T });
  assert.deepEqual(again.names(), { 0: 'Old intro', 5000: 'Chorus', 7000: 'Bridge' });
  assert.equal(await again.flush(), true);
  assert.deepEqual(send.sent.map((x) => x.slice(1)).sort(), [['0', 'Old intro'], ['5000', 'Chorus'], ['7000', 'Bridge']]);
  assert.equal(st.m.size, 0);
  assert.equal(await openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send }).flush(), true, 'nothing waiting');
});

test('Undo while the account names could not be read removes nothing from the account', async () => {
  const st = fakeStorage();
  const send = sender();
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T + 1 });
  s.save([edit('5000', 'Solo')]);
  s.save([edit('5000', null)]);
  assert.deepEqual([s.names(), st.m.size], [{}, 0]);
  const again = openPartNames({ jobId: JOB, account: [acc(5000, 'Hook')], storage: st, send });
  assert.equal(await again.flush(), true);
  assert.deepEqual([again.names(), send.sent], [{ 5000: 'Hook' }, []]);
});

test('a full song: a removal makes room, so the name that was refused is sent again', async () => {
  const send = sender('skip', 'ok', 'ok');
  const s = openPartNames({ jobId: JOB, account: [acc(9000, 'Outro')], storage: fakeStorage(), send, now: () => T });
  s.save([edit('5000', 'Verse'), edit('9000', null)]);
  assert.deepEqual([await s.flush(), s.full()], [true, false]);
  assert.deepEqual(send.sent.map((x) => x.slice(1)), [['5000', 'Verse'], ['9000', null], ['5000', 'Verse']]);
});

test('full(): only while the last flush left a name out because the song is full', async () => {
  const s = openPartNames({ jobId: JOB, account: [], storage: fakeStorage(), send: sender('stop', 'skip', 'stop'), now: () => T });
  s.save([edit('5000', 'Verse')]);
  assert.deepEqual([await s.flush(), s.full()], [false, false]);
  assert.deepEqual([await s.flush(), s.full()], [false, true]);
  assert.deepEqual([await s.flush(), s.full()], [false, false], 'offline again: not known to be full');
  assert.deepEqual([await s.flush(), s.full()], [true, false]);
});

test('one refused name does not hold back the others, and is kept', async () => {
  const st = fakeStorage();
  const send = sender('skip', 'ok');
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send, now: () => T });
  s.save([edit('0', 'A'), edit('5000', 'B')]);
  assert.equal(await s.flush(), false);
  assert.deepEqual(send.sent.map((x) => x[1]), ['0', '5000']);
  assert.deepEqual(Object.keys(st.json(QUEUE)), ['0']);
});

test('a name the server will never take is dropped; the others are still sent', async () => {
  const st = fakeStorage();
  const send = sender('invalid', 'ok');
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send, now: () => T });
  s.save([edit('0', 'A'), edit('5000', 'B')]);
  assert.equal(await s.flush(), true);
  assert.deepEqual(send.sent.map((x) => x[1]), ['0', '5000']);
  assert.equal(st.m.has(QUEUE), false);
});

test('the song is gone: everything waiting for it leaves the device, nothing for another song does', async () => {
  const other = `${PART_NAMES_PENDING_KEY_PREFIX}job-2`;
  const st = fakeStorage({ [other]: { 0: { name: 'Z', at: T } } });
  const send = sender('gone');
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send, now: () => T });
  s.save([edit('0', 'A'), edit('5000', 'B')]);
  assert.equal(await s.flush(), true);
  assert.equal(await s.flush(), true);
  assert.equal(send.sent.length, 1);
  assert.deepEqual([...st.m.keys()], [other]);
});

test('a change that lost on the server: the saved name is taken over, unless a newer change is waiting', async () => {
  const st = fakeStorage();
  let told = 0;
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send: sender({ kept: 'Theirs' }), now: () => T, onKept: () => { told += 1; assert.deepEqual(s.names(), { 0: 'Theirs' }); } });
  s.save([edit('0', 'Mine')]);
  assert.equal(await s.flush(), true);
  assert.deepEqual([s.names(), told, st.m.size], [{ 0: 'Theirs' }, 1, 0]);

  let t = T;
  const b = openPartNames({ jobId: JOB, account: [], storage: st, now: () => t++, onKept: () => { told += 1; },
    send: async (job, slot, c) => { if (c.name !== 'Mine') return 'ok'; b.save([edit('0', 'Newer')]); return { kept: 'Theirs' }; } });
  b.save([edit('0', 'Mine')]);
  assert.equal(await b.flush(), true);
  assert.deepEqual([b.names(), told, st.m.size], [{ 0: 'Newer' }, 1, 0]);
});

test('a name from before accounts, still unsent, loses to an account name saved since', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 10000: 'Old' } });
  const first = openPartNames({ jobId: JOB, account: [], storage: st, send: sender('stop'), now: () => T });
  assert.equal(await first.flush(), false);
  assert.equal(st.json(QUEUE)['10000'].at, 0);
  const again = openPartNames({ jobId: JOB, storage: st, send: sender(), account: [acc(10000, 'Chorus', T - 60_000)] });
  assert.deepEqual(again.names(), { 10000: 'Chorus' });
  assert.equal(st.m.has(QUEUE), false);
});

test('a sent change does not erase a newer waiting change another tab stored for the same part', async () => {
  const st = fakeStorage();
  const s = openPartNames({ jobId: JOB, account: [], storage: st, now: () => 1000,
    send: async () => { st.setItem(QUEUE, JSON.stringify({ 5000: { name: 'Other tab', at: 2000 } })); return 'ok'; } });
  s.save([edit('5000', 'Mine')]);
  assert.equal(await s.flush(), true);
  assert.equal(st.json(QUEUE)['5000'].name, 'Other tab');
});

test('two open tabs: sending from one never drops a name waiting in the other', async () => {
  const st = fakeStorage();
  const a = openPartNames({ jobId: JOB, account: [], storage: st, send: sender(), now: () => T });
  const b = openPartNames({ jobId: JOB, account: [], storage: st, send: sender('stop'), now: () => T });
  a.save([edit('0', 'A')]);
  b.save([edit('5000', 'B')]);
  assert.equal(await b.flush(), false);
  assert.equal(await a.flush(), true);
  assert.deepEqual(Object.keys(st.json(QUEUE)), ['5000']);
});

test('names from before accounts held them move over once; an account name for the same part wins', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 0: 'Old intro', 5470: 'Old verse', 20000: 'Solo', junk: 'x' } });
  const send = sender();
  const s = openPartNames({ jobId: JOB, account: [acc(0, 'Intro'), acc(5000, 'Verse')], storage: st, send, now: () => T });
  assert.deepEqual(s.names(), { 0: 'Intro', 5000: 'Verse', 20000: 'Solo' });
  assert.equal(st.m.has(partNamesKey(JOB)), false);
  assert.deepEqual(Object.keys(st.json(QUEUE)), ['20000']);
  assert.equal(await s.flush(), true);
  assert.deepEqual(send.sent, [[JOB, '20000', 'Solo']]);
  assert.equal(st.m.size, 0);
});

test('a moved-over name that never got sent still loses to an account name made meanwhile', () => {
  const queued = { 5000: { name: 'Old', at: 0 } };
  for (const updated of [T, 0]) assert.deepEqual(mergePartNames([acc(5000, 'New', updated)], queued, {}), { names: { 5000: 'New' }, queue: {} });
});

test('a waiting change beats an older account name and loses to one made later elsewhere', () => {
  const at = (d) => ({ 5000: { name: 'Mine', at: T + d } });
  assert.equal(mergePartNames([acc(5000, 'Theirs')], at(1), {}).names[5000], 'Mine');
  assert.equal(mergePartNames([acc(5000, 'Theirs')], at(-CLOCK_SLACK_MS), {}).names[5000], 'Mine', 'clocks a little apart');
  const lost = mergePartNames([acc(5000, 'Theirs')], at(-CLOCK_SLACK_MS - 1), {});
  assert.deepEqual(lost, { names: { 5000: 'Theirs' }, queue: {} });
});

test('a waiting change is sent under the account\'s own key, so a moved start leaves no second name', () => {
  const r = mergePartNames([acc(5000, 'Old')], { 5470: { name: 'New', at: T + 1 } }, {});
  assert.deepEqual([r.names, Object.keys(r.queue)], [{ 5000: 'New' }, ['5000']]);
});

test('a waiting removal: hides the account name, is dropped when there is nothing to remove, and is not undone by an old device name', () => {
  const gone = { 5000: { name: null, at: T + 1 } };
  const r = mergePartNames([acc(5000, 'Old')], gone, { 5000: 'Older' });
  assert.deepEqual(r, { names: {}, queue: gone });
  assert.deepEqual(mergePartNames([], gone, {}), { names: {}, queue: {} });
});

test('blocked storage: the name shows, save says it was not kept, and it is still sent', async () => {
  const boom = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } };
  for (const storage of [boom, null]) {
    const send = sender();
    const s = openPartNames({ jobId: JOB, account: [], storage, send });
    assert.equal(s.save([edit('0', 'A')]), false);
    assert.deepEqual(s.names(), { 0: 'A' });
    assert.equal(await s.flush(), true);
    assert.equal(send.sent.length, 1);
  }
});

test('a full disk: old device names are not deleted before the queue holds them', () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 0: 'Intro' } });
  st.setItem = () => { throw new Error('quota'); };
  const s = openPartNames({ jobId: JOB, account: [], storage: st, send: sender() });
  assert.deepEqual(s.names(), { 0: 'Intro' });
  assert.deepEqual(st.json(partNamesKey(JOB)), { 0: 'Intro' });
});

test('a damaged queue is ignored, entry by entry', () => {
  const st = fakeStorage({ [QUEUE]: { x: { name: 'A', at: 1 }, '-1': { name: 'A', at: 1 }, 1: null, 2: { name: 7, at: 1 }, 3: { name: ' ok ', at: 'soon' } } });
  assert.deepEqual(openPartNames({ jobId: JOB, account: [], storage: st, send: sender() }).names(), { 3: 'ok' });
  st.m.set(QUEUE, '{broken');
  assert.deepEqual(openPartNames({ jobId: JOB, account: [], storage: st, send: sender() }).names(), {});
});

test('sendPartName: PUT a name, DELETE a removal; what each answer means', async () => {
  const real = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => { calls.push([url, init.method, JSON.parse(init.body), init.keepalive]); return { ok: true, status: 200, json: async () => ({}) }; };
    assert.equal(await sendPartName('a b', '5000', { name: 'Solo', label: 'verse', confidence: 0.4, at: T }), 'ok');
    assert.equal(await sendPartName('a b', '5000', { name: null, at: T }), 'ok');
    assert.deepEqual(calls, [
      ['/api/jobs/a%20b/part-fixes', 'PUT', { start_ms: 5000, name: 'Solo', changed_at: T, model_label: 'verse', model_confidence: 0.4 }, true],
      ['/api/jobs/a%20b/part-fixes', 'DELETE', { start_ms: 5000, changed_at: T }, true],
    ]);
    for (const [status, want] of [[400, 'invalid'], [409, 'skip'], [401, 'stop'], [403, 'stop'], [404, 'gone'], [429, 'stop'], [500, 'stop'], [503, 'stop']]) {
      globalThis.fetch = async () => ({ ok: false, status, json: async () => ({ error_code: status === 404 ? 'NOT_FOUND' : 'X' }) });
      assert.equal(await sendPartName('a', '0', { name: 'A' }), want, String(status));
    }
    for (const json of [async () => JSON.parse('<html>'), async () => ({}), async () => null]) {
      globalThis.fetch = async () => ({ ok: false, status: 404, json });
      assert.equal(await sendPartName('a', '0', { name: 'A', at: T }), 'stop', "a 404 that is not the route's own");
    }
    for (const [name, body, want] of [['A', { kept: { name: 'B' } }, { kept: 'B' }], [null, { removed: false, kept: { name: 'B' } }, { kept: 'B' }], ['B', { kept: { name: 'B' } }, 'ok'], ['A', { kept: undefined }, 'ok'], ['A', null, 'ok']]) {
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => body });
      assert.deepEqual(await sendPartName('a', '0', { name, at: T }), want, JSON.stringify(body));
    }
    globalThis.fetch = async () => { throw new TypeError('offline'); };
    assert.equal(await sendPartName('a', '0', { name: 'A' }), 'stop');
  } finally {
    globalThis.fetch = real;
  }
});

test('Undo after a failed read leaves a queued name with its own date', async () => {
  const st = fakeStorage();
  const send = sender();
  openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T - 86_400_000 }).save([edit('5000', 'Old')]);
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T });
  s.save([edit('5000', 'Chorus')]);
  s.save([edit('5000', 'Old')]);
  const again = openPartNames({ jobId: JOB, account: [acc(5000, 'Verse')], storage: st, send });
  await again.flush();
  assert.deepEqual(send.sent, []);
});

test('Undo after a failed read keeps a removal that was waiting', async () => {
  const st = fakeStorage();
  const send = sender();
  openPartNames({ jobId: JOB, account: [acc(5000, 'Verse')], storage: st, send, now: () => T + 1e9 }).save([edit('5000', null)]);
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T + 2e9 });
  s.save([edit('5000', 'Chorus')]);
  s.save([edit('5000', null)]);
  await openPartNames({ jobId: JOB, account: [acc(5000, 'Verse')], storage: st, send }).flush();
  assert.equal(send.sent.length, 1);
  assert.equal(send.sent[0][2], null);
});

test('Undo while the names could not be read keeps a removal that was already waiting', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 9000: 'Outro' } });
  const send = sender();
  openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T + 1000 }).save([edit('9000', null)]);
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, send, now: () => T + 2000 });
  s.save([edit('9000', 'Solo')]);
  s.save([edit('9000', null)]);
  assert.equal(st.json(QUEUE)[9000].name, null);
  const again = openPartNames({ jobId: JOB, account: [acc(9000, 'Outro')], storage: st, send, now: () => T + 3000 });
  assert.equal(await again.flush(), true);
  assert.deepEqual([again.names(), send.sent], [{}, [[JOB, '9000', null]]]);
});

test('Undo after a failed read leaves an undated device name as it was, so it still loses to the account', async () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 5000: 'Old', 9000: 'Outro' } });
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, now: () => T });
  s.save([edit('5000', 'Chorus')]);
  assert.deepEqual(st.json(partNamesKey(JOB)), { 9000: 'Outro' });
  s.save([edit('5000', 'Old')]);
  assert.deepEqual([st.json(partNamesKey(JOB)), st.m.has(QUEUE)], [{ 5000: 'Old', 9000: 'Outro' }, false]);
  const send = sender();
  const again = openPartNames({ jobId: JOB, account: [acc(5000, 'Verse')], storage: st, send });
  await again.flush();
  assert.deepEqual(again.names(), { 5000: 'Verse', 9000: 'Outro' });
  assert.deepEqual(send.sent, [[JOB, '9000', 'Outro']]);
});

test('a full disk after a failed read: the old device name stays, and save says it was not kept', () => {
  const st = fakeStorage({ [partNamesKey(JOB)]: { 5000: 'Old', 9000: 'Outro' } });
  const set = st.setItem;
  st.setItem = (k, v) => { if (k === QUEUE) throw new Error('quota'); set(k, v); };
  const s = openPartNames({ jobId: JOB, account: 'unavailable', storage: st, now: () => T });
  assert.equal(s.save([edit('5000', 'Chorus')]), false);
  assert.deepEqual(st.json(partNamesKey(JOB)), { 5000: 'Old', 9000: 'Outro' });
});
