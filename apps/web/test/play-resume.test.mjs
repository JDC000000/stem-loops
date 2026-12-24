// "Continue where you stopped" (src/lib/play/resume.ts): one place per song, in this browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RESUME_KEY, RESUME_MAX, readResume, writeResume } from '../src/lib/play/resume.ts';

const memory = (raw) => {
  const m = new Map(raw === undefined ? [] : [[RESUME_KEY, raw]]);
  let writes = 0;
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { writes += 1; m.set(k, String(v)); }, get writes() { return writes; } };
};

test('a place comes back for its own song only, and a new one replaces it', () => {
  const s = memory();
  assert.equal(readResume('a', s), null);
  writeResume('a', { atSec: 47.25, name: 'Chorus 1' }, s, 10);
  writeResume('b', { atSec: 9, name: 'Verse 1' }, s, 11);
  assert.deepEqual(readResume('a', s), { atSec: 47.25, name: 'Chorus 1' });
  writeResume('a', { atSec: 90, name: 'Bridge' }, s, 12);
  assert.deepEqual(readResume('a', s), { atSec: 90, name: 'Bridge' });
  assert.deepEqual(readResume('b', s), { atSec: 9, name: 'Verse 1' });
  assert.equal(readResume('c', s), null);
});

test('null, or the very start, forgets the place; the other songs keep theirs', () => {
  for (const point of [null, { atSec: 0, name: 'Intro' }]) {
    const s = memory();
    writeResume('a', { atSec: 47, name: 'Chorus' }, s, 1);
    writeResume('b', { atSec: 9, name: 'Verse' }, s, 2);
    writeResume('a', point, s, 3);
    assert.equal(readResume('a', s), null);
    assert.equal(readResume('b', s).atSec, 9);
  }
});

test('nothing is written when nothing changed (it is called at every section and pause)', () => {
  const s = memory();
  writeResume('a', null, s, 1);
  assert.equal(s.writes, 0, 'nothing to forget');
  writeResume('a', { atSec: 9, name: 'Verse' }, s, 1);
  writeResume('a', { atSec: 9, name: 'Verse' }, s, 2);
  assert.equal(s.writes, 1);
  writeResume('a', { atSec: 9, name: 'Verse 1' }, s, 3);
  assert.equal(s.writes, 2, 'a renamed section is a change');
});

test(`at most ${RESUME_MAX} songs are kept: the ones saved longest ago go first`, () => {
  const s = memory();
  for (let i = 0; i < RESUME_MAX; i += 1) writeResume(`j${i}`, { atSec: 5, name: 'V' }, s, 1000 - i);
  writeResume('new', { atSec: 5, name: 'V' }, s, 2000);
  assert.equal(Object.keys(JSON.parse(s.m.get(RESUME_KEY))).length, RESUME_MAX);
  assert.equal(readResume(`j${RESUME_MAX - 1}`, s), null, 'the oldest is gone');
  assert.ok(readResume('j0', s) && readResume('new', s));
});

test('damaged, foreign or blocked storage reads as "no place" and never throws', () => {
  for (const raw of ['', '{', 'null', '[]', '7', '{"a":null}', '{"a":{"at":-4,"name":"V","saved":1}}', '{"a":{"at":0,"name":"V","saved":1}}', '{"a":{"at":"9","name":"V","saved":1}}', '{"a":{"at":9,"saved":1}}', '{"a":{"at":9,"name":"V"}}'])
    assert.equal(readResume('a', memory(raw)), null, raw);
  const mixed = memory('{"a":{"at":9,"name":"V","saved":1},"b":4}');
  assert.equal(readResume('a', mixed).atSec, 9, 'one bad entry does not lose the others');
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.equal(readResume('a', blocked), null);
  assert.doesNotThrow(() => writeResume('a', { atSec: 9, name: 'V' }, blocked));
  assert.doesNotThrow(() => writeResume('a', { atSec: 9, name: 'V' }, null));
  assert.equal(readResume('a', null), null);
});
