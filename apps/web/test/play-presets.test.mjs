// Practice presets, "Mute my part" and "Solo my part" (design v1.4, P1.3;
// DB-13 option (a); Phase A D5): src/lib/play/presets.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PARTS, PART_STORAGE_KEY,
  activePreset, mixLine, parsePart, presetBlocked, presetOps, readPart, resetOps, writePart,
} from '../src/lib/play/presets.ts';

const NAMES = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const stems = (over = {}) =>
  NAMES.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false, ...(over[name] ?? {}) }));
/** Apply ops the way PlayerScreen does, to a copy. */
const apply = (st, ops) =>
  st.map((s) => ops.filter((o) => o.stem === s.name).reduce((acc, o) => ({
    ...acc,
    ...('gain' in o ? { gain: o.gain } : {}),
    ...('muted' in o ? { muted: o.muted } : {}),
    ...('soloed' in o ? { soloed: o.soloed } : {}),
  }), s));

test('the parts a player can choose, in the order the question lists them', () => {
  assert.deepEqual([...PARTS], ['guitar', 'bass', 'keys', 'drums', 'vocals']);
});

test('"Full song" resets every level to 100%, unmuted, unsoloed; "Mute my part" sets mutes only and leaves every level (P1.3, kept)', () => {
  const base = stems({ keys: { soloed: true, gain: 0.3 }, drums: { muted: true, gain: 0.7 }, bass: { gain: 0.55 } });
  const full = apply(base, presetOps('full', 'bass', base));
  assert.ok(full.every((s) => !s.muted && !s.soloed && s.gain === 1), JSON.stringify(full));
  assert.equal(activePreset(full, 'bass'), 'full');
  const ops = presetOps('mine', 'bass', base);
  assert.ok(ops.every((o) => !('gain' in o)), 'Mute my part touches no level');
  const mine = apply(base, ops);
  assert.deepEqual(mine.filter((s) => s.muted).map((s) => s.name), ['bass']);
  assert.deepEqual(mine.map((s) => s.gain), base.map((s) => s.gain), 'every level as it was');
  assert.ok(mine.every((s) => !s.soloed));
  assert.equal(activePreset(mine, 'bass'), 'mine', 'levels are not part of Mute my part');
});

test('"Solo my part" solos the part, unmutes it and brings it to 100%, clears other solos, and leaves the silent stems as they were', () => {
  const base = stems({ keys: { soloed: true }, guitar: { muted: true, gain: 0.3 }, drums: { gain: 0.4, muted: true } });
  const ops = presetOps('solo', 'guitar', base);
  assert.deepEqual(ops.filter((o) => 'gain' in o), [{ stem: 'guitar', gain: 1 }], 'only the part is brought to 100%');
  const after = apply(base, ops);
  assert.deepEqual(after.filter((s) => s.soloed).map((s) => s.name), ['guitar']);
  assert.equal(after.find((s) => s.name === 'guitar').muted, false, 'a muted part is unmuted, or the solo is silence');
  assert.equal(after.find((s) => s.name === 'guitar').gain, 1);
  assert.deepEqual(after.find((s) => s.name === 'drums'), base.find((s) => s.name === 'drums'), 'drums untouched');
  assert.equal(activePreset(after, 'guitar'), 'solo');
  assert.equal(activePreset(after, 'bass'), 'custom', 'a solo that is not your part is custom');
  assert.equal(activePreset(after, null), 'custom');
});

test('a preset that already holds is a no-op (no engine calls)', () => {
  assert.deepEqual(presetOps('full', 'guitar', stems()), []);
  assert.deepEqual(presetOps('mine', 'guitar', stems({ guitar: { muted: true } })), []);
  assert.deepEqual(presetOps('solo', 'guitar', stems({ guitar: { soloed: true } })), []);
});

test('touching any control after a preset relabels the selection "Custom"', () => {
  const mine = apply(stems(), presetOps('mine', 'guitar', stems()));
  assert.equal(activePreset(mine, 'guitar'), 'mine');
  assert.equal(activePreset(apply(mine, [{ stem: 'drums', muted: true }]), 'guitar'), 'custom');
  assert.equal(activePreset(apply(mine, [{ stem: 'bass', soloed: true }]), 'guitar'), 'custom');
  assert.equal(activePreset(apply(mine, [{ stem: 'bass', gain: 0.3 }]), 'guitar'), 'mine', 'a level is not part of "Mute my part" (P1.3)');
  assert.equal(activePreset(apply(stems(), [{ stem: 'bass', gain: 0.3 }]), 'guitar'), 'custom', 'nor "Full song"');
  assert.equal(activePreset(apply(stems(), [{ stem: 'guitar', soloed: true }, { stem: 'bass', soloed: true }]), 'guitar'), 'custom', 'two solos');
  assert.equal(activePreset(apply(stems(), [{ stem: 'guitar', soloed: true }, { stem: 'guitar', muted: true }]), 'guitar'), 'custom', 'a muted solo is silence, not "Solo my part"');
});

test('a vocalist\'s "Mute my part" reads as that; with no part chosen only "Full song" can match', () => {
  const after = apply(stems(), presetOps('mine', 'vocals', stems()));
  assert.equal(activePreset(after, 'vocals'), 'mine');
  assert.equal(activePreset(after, null), 'custom');
  assert.equal(activePreset(stems(), null), 'full');
});

test('missing stems: presets act on the stems that exist; both part presets are disabled with a reason when the part is missing', () => {
  const st = stems({ other: { availability: 'unavailable', gain: 0.2 }, guitar: { availability: 'encode_failed', muted: true } });
  assert.ok(presetOps('full', 'bass', st).every((o) => o.stem !== 'other' && o.stem !== 'guitar'));
  assert.equal(activePreset(apply(st, presetOps('full', 'bass', st)), 'bass'), 'full');
  assert.equal(presetBlocked('mine', 'guitar', st), 'Guitar is not available for this song.');
  assert.equal(presetBlocked('solo', 'guitar', st), 'Guitar is not available for this song.');
  assert.equal(presetBlocked('mine', 'bass', st), null);
  assert.equal(presetBlocked('full', 'guitar', st), null, 'Full song is never blocked');
  assert.equal(presetBlocked('mine', null, st), null, 'not asked yet: the question comes first');
});

test('mixLine says who is playing: "Whole song", "Without guitar", "Only guitar", "Guitar 30%" or "Your own mix"', () => {
  const line = (over, part = null, coming = null) => mixLine(stems(over), part, coming);
  assert.equal(line({}), 'Whole song');
  assert.equal(mixLine([], null), 'Whole song');
  assert.equal(line({ guitar: { gain: 0.3 } }), 'Guitar 30%');
  assert.equal(line({ guitar: { gain: 0.554 } }), 'Guitar 55%');
  assert.equal(line({ guitar: { muted: true } }), 'Without guitar');
  assert.equal(line({ guitar: { muted: true, gain: 0.3 } }), 'Without guitar', 'muted wins over the level');
  assert.equal(line({ bass: { muted: true } }, 'guitar'), 'Without bass', 'also a part that is not yours');
  assert.equal(line({ guitar: { muted: true }, bass: { gain: 0.3 } }, 'guitar'), 'Without guitar', 'your part is off: another level does not hide that');
  assert.equal(line({ guitar: { soloed: true } }), 'Only guitar');
  assert.equal(line({ guitar: { soloed: true }, drums: { gain: 0.3 }, keys: { muted: true } }), 'Only guitar', 'the silent parts do not matter under one solo');
  assert.equal(line({ guitar: { soloed: true }, bass: { soloed: true } }), 'Your own mix');
  assert.equal(line({ guitar: { soloed: true, muted: true } }), 'Your own mix', 'a muted solo is silence, not "Only guitar"');
  assert.equal(line({ guitar: { gain: 0.3 }, vocals: { muted: true } }), 'Your own mix');
  assert.equal(line({ keys: { availability: 'unavailable', gain: 0, muted: true } }), 'Whole song', 'a missing part is not a change');
  assert.equal(line({}, 'bass', 'bass'), 'Without bass', 'what the next Play will do is said before it');
});

test('the part is remembered in localStorage, and storage failing never throws', () => {
  const mem = new Map();
  const ok = { localStorage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) } };
  assert.equal(readPart(ok), null);
  writePart('keys', ok);
  assert.equal(mem.get(PART_STORAGE_KEY), 'keys');
  assert.equal(readPart(ok), 'keys');
  const throwing = { localStorage: { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceeded'); } } };
  assert.equal(readPart(throwing), null);
  assert.doesNotThrow(() => writePart('bass', throwing));
  const getterThrows = Object.defineProperty({}, 'localStorage', { get() { throw new Error('blocked'); } });
  assert.equal(readPart(getterThrows), null);
  assert.doesNotThrow(() => writePart('bass', getterThrows));
  assert.equal(readPart(null), null);
  for (const v of ['other', 'GUITAR', '', null, 7]) assert.equal(parsePart(v), null, String(v));
});

test('design audit #6: the phone Reset is exactly "Full song", for any remembered part; empty once reset; missing stems untouched', () => {
  const base = stems({ keys: { soloed: true, gain: 0.3 }, drums: { muted: true, gain: 0.7 }, bass: { gain: 0.55 }, vocals: { muted: true }, other: { muted: true, gain: 0.4 } });
  for (const p of PARTS) assert.deepEqual(resetOps(base), presetOps('full', p, base), p);
  assert.deepEqual(resetOps(base), [
    { stem: 'drums', gain: 1 }, { stem: 'drums', muted: false },
    { stem: 'bass', gain: 1 },
    { stem: 'keys', soloed: false }, { stem: 'keys', gain: 1 },
    { stem: 'vocals', muted: false },
    { stem: 'other', gain: 1 }, { stem: 'other', muted: false },
  ]);
  // The LAST stem (Other) is covered on its own: a mix whose only change is on Other is not clean.
  assert.deepEqual(resetOps(stems({ other: { gain: 0.4 } })), [{ stem: 'other', gain: 1 }]);
  const after = apply(base, resetOps(base));
  assert.ok(after.every((s) => !s.muted && !s.soloed && s.gain === 1));
  assert.deepEqual(resetOps(after), [], 'nothing left to reset');
  assert.deepEqual(resetOps(stems()), [], 'a fresh mix has nothing to reset');
  // A gain that rounds to 100% counts as full (the faders show whole percent).
  assert.deepEqual(resetOps(stems({ bass: { gain: 0.996 } })), []);
  assert.deepEqual(resetOps(stems({ bass: { gain: 0.994 } })), [{ stem: 'bass', gain: 1 }]);
  const gone = stems({ guitar: { availability: 'unavailable', muted: true, gain: 0 } });
  assert.deepEqual(resetOps(gone), [], 'an unavailable stem is never touched');
});
