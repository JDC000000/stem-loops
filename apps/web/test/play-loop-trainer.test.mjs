// Loop trainer (29C): lib/play/loop-trainer.ts, the pure state machine.
// 75% -> 90% -> 100%, PASSES_PER_STEP loop wraps at each slow step.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ARM_SLACK_SEC,
  PASSES_PER_STEP,
  SEEK_GRACE_MS,
  STEPS,
  TRAINER_OFF,
  trainerAnnouncement,
  trainerNote,
  trainerPass,
  trainerRate,
  trainerReduce,
} from '../src/lib/play/loop-trainer.ts';

const LOOP = { startSec: 10, endSec: 20 };
const OTHER = { startSec: 30, endSec: 42 };
let t = 0;
const frame = (positionSec, over = {}) => ({ type: 'frame', positionSec, playing: true, speedPending: false, loop: LOOP, nowMs: (t += 100), ...over });
const run = (s, ...events) => events.reduce(trainerReduce, s);
/** One full pass: play to the end of the loop, then wrap to its start. */
const pass = (s, over = {}) => run(s, frame(15, over), frame(19.9, over), frame(10.05, over));
const started = () => run(TRAINER_OFF, { type: 'start', region: LOOP, positionSec: 10 });

test('constants: 75% -> 90% -> 100%, 3 passes each', () => {
  assert.deepEqual([...STEPS], [0.75, 0.9, 1]);
  assert.equal(PASSES_PER_STEP, 3);
});

/** What the Speed button shows while it climbs. */
const shown = (s) => `${trainerRate(s) * 100}% · ${trainerPass(s)}`;

test('the note says what the switch is doing, one step ahead', () => {
  assert.equal(trainerNote(started()), '75% now, loop 1 of 3. Then 90%.');
  assert.equal(trainerNote(pass(started())), '75% now, loop 2 of 3. Then 90%.');
  assert.equal(trainerNote(pass(pass(pass(pass(started()))))), '90% now, loop 2 of 3. Then 100%.');
});

test('off by default: no rate, no count; frames do nothing', () => {
  assert.equal(trainerRate(TRAINER_OFF), null);
  assert.equal(trainerPass(TRAINER_OFF), null);
  assert.equal(trainerNote(TRAINER_OFF), 'Starts at 75%, faster every 3 loops.');
  assert.equal(trainerReduce(TRAINER_OFF, frame(19)), TRAINER_OFF);
});

test('start needs a loop; it starts at 75%, pass 1 of 3', () => {
  assert.equal(trainerReduce(TRAINER_OFF, { type: 'start', region: null }), TRAINER_OFF);
  const s = started();
  assert.equal(s.on, true);
  assert.equal(trainerRate(s), 0.75);
  assert.equal(shown(s), '75% · 1 of 3');
});

test('3 wraps at 75% step up to 90%, 3 more finish at 100% (no count, keeps the rate)', () => {
  let s = started();
  s = pass(s);
  assert.equal(shown(s), '75% · 2 of 3');
  s = pass(s);
  assert.equal(shown(s), '75% · 3 of 3');
  const before = s;
  s = pass(s);
  assert.equal(trainerRate(s), 0.9);
  assert.equal(shown(s), '90% · 1 of 3');
  assert.equal(trainerAnnouncement(before, s), 'Up to 90%');
  s = pass(pass(s));
  assert.equal(shown(s), '90% · 3 of 3');
  const b2 = s;
  s = pass(s);
  assert.equal(s.finished, true);
  assert.equal(s.on, false);
  assert.equal(trainerRate(s), 1);
  assert.equal(trainerPass(s), null, 'finished: no count');
  assert.equal(trainerNote(s), 'Done, you are at 100%. Turn on to go again.');
  assert.equal(trainerAnnouncement(b2, s), 'Up to 100%');
  // Finished: more wraps change nothing.
  assert.equal(pass(s), s);
});

test('forward play and small backward jitter are not passes', () => {
  let s = run(started(), frame(11), frame(14), frame(13.9), frame(18));
  assert.equal(s.passes, 0);
});

test('a manual speed pick turns it off (and leaves the speed alone)', () => {
  const s = trainerReduce(pass(started()), { type: 'manualSpeed' });
  assert.equal(s, TRAINER_OFF);
  assert.equal(trainerRate(s), null);
});

test('clearing the loop turns it off (event or a frame with no loop)', () => {
  assert.equal(trainerReduce(started(), { type: 'loopCleared' }), TRAINER_OFF);
  assert.equal(trainerReduce(started(), frame(12, { loop: null })), TRAINER_OFF);
  assert.equal(trainerReduce(started(), { type: 'off' }), TRAINER_OFF);
});

test('looping a different part restarts at 75%, pass 1', () => {
  let s = pass(pass(pass(started())));
  assert.equal(trainerRate(s), 0.9);
  s = trainerReduce(s, frame(30, { loop: OTHER }));
  assert.equal(s.on, true);
  assert.equal(trainerRate(s), 0.75);
  assert.equal(shown(s), '75% · 1 of 3');
  assert.deepEqual(s.region, OTHER);
  // The jump to the new part is not a pass.
  assert.equal(s.passes, 0);
  assert.equal(trainerAnnouncement(pass(pass(started())), s), null, 'a restart is not a step-up');
});

test('a user seek resets this step\'s passes but keeps the step; its jump back is not a pass', () => {
  let s = pass(pass(pass(pass(started())))); // 90%, 1 pass done
  assert.equal(shown(s), '90% · 2 of 3');
  s = run(s, frame(18));
  s = trainerReduce(s, { type: 'seek', nowMs: t });
  assert.equal(shown(s), '90% · 1 of 3');
  // The seek's landing (a stale frame, then the jump back) inside the grace window.
  s = run(s, frame(18.1), frame(10.2));
  assert.equal(s.passes, 0);
  // After the grace window a real wrap counts again.
  t += SEEK_GRACE_MS;
  s = pass(s);
  assert.equal(shown(s), '90% · 2 of 3');
});

test('no pass while a speed change is pending, or while paused', () => {
  let s = pass(started(), { speedPending: true });
  assert.equal(s.passes, 0, 'pending');
  s = pass(s, { playing: false });
  assert.equal(s.passes, 0, 'paused');
  s = pass(s);
  assert.equal(s.passes, 1);
});

test('the wrap threshold is half the loop: a jump back just over it counts, just under it does not', () => {
  // LOOP is 10 s; both jumps land at the loop start.
  const over = run(started(), frame(15.2), frame(10.1));
  assert.equal(over.passes, 1, '5.1 s back');
  const under = run(started(), frame(14.9), frame(10.1));
  assert.equal(under.passes, 0, '4.8 s back');
});

test('a jump back that lands mid-loop (a lock-screen "back 10 s") is not a pass', () => {
  const s = run(started(), frame(19.5), frame(10 + ARM_SLACK_SEC + 0.5));
  assert.equal(s.passes, 0);
  // Nor does it spoil the next real wrap.
  assert.equal(run(s, frame(19.9), frame(10.05)).passes, 1);
});

test('turned on near the loop end: the partial first pass is not counted, the next full one is', () => {
  let s = run(TRAINER_OFF, { type: 'start', region: LOOP, positionSec: 19.8 });
  assert.equal(s.armed, false);
  s = run(s, frame(19.9), frame(10.05));
  assert.equal(s.passes, 0, 'the first wrap only arms');
  assert.equal(s.armed, true);
  s = pass(s);
  assert.equal(s.passes, 1);
  // Turned on within ARM_SLACK_SEC of the start: that pass counts.
  assert.equal(run(TRAINER_OFF, { type: 'start', region: LOOP, positionSec: 10 + ARM_SLACK_SEC - 0.1 }).armed, true);
  // No position yet: the first frame decides.
  const late = run(TRAINER_OFF, { type: 'start', region: LOOP }, frame(17));
  assert.equal(run(late, frame(19.9), frame(10.05)).passes, 0);
});

test('a seek to mid-loop: the next wrap only arms; a seek to the loop start counts the pass from there', () => {
  let s = run(pass(started()), frame(12));
  s = trainerReduce(s, { type: 'seek', nowMs: t });
  s = run(s, frame(16));
  t += SEEK_GRACE_MS;
  s = run(s, frame(19.9), frame(10.05));
  assert.equal(s.passes, 0, 'partial pass after a seek to 16 s');
  s = pass(s);
  assert.equal(s.passes, 1);
});
