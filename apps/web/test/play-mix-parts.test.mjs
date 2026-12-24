// The mixer's order, and "the player set this mix themselves" (src/lib/play/mix-parts.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MIX_ORDER, readMixTouched, writeMixTouched } from '../src/lib/play/mix-parts.ts';
import { PARTS } from '../src/lib/play/presets.ts';
import { PLAYABLE_STEMS } from '../src/lib/play/types.ts';

const memory = () => {
  const m = new Map();
  return { m, sessionStorage: { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)) } };
};

test('the mixer lists every part once: the ones people choose first, in the order of the question', () => {
  assert.deepEqual([...MIX_ORDER], ['guitar', 'bass', 'keys', 'drums', 'vocals', 'other']);
  assert.deepEqual([...MIX_ORDER].sort(), [...PLAYABLE_STEMS].sort());
  assert.deepEqual(MIX_ORDER.slice(0, PARTS.length), [...PARTS]);
});

test('a mix the player set is remembered for that song in this tab only', () => {
  const scope = memory();
  assert.equal(readMixTouched('job-1', scope), false);
  writeMixTouched('job-1', scope);
  assert.equal(readMixTouched('job-1', scope), true);
  assert.equal(readMixTouched('job-2', scope), false);
  assert.deepEqual([...scope.m.keys()], ['sl.play.mixer.touched.job-1'], 'under the mixer prefix, so signing out clears it');
});

test('storage that is missing, blocked or full reads as "not set" and never throws', () => {
  const blocked = { get sessionStorage() { throw new Error('denied'); } };
  const full = { sessionStorage: { getItem() { throw new Error('x'); }, setItem() { throw new Error('quota'); } } };
  for (const scope of [null, {}, { sessionStorage: null }, blocked, full]) {
    assert.doesNotThrow(() => writeMixTouched('j', scope));
    assert.equal(readMixTouched('j', scope), false);
  }
});
