// Practice events for the KPI board (lib/practice-events.ts): WHEN each event fires, with
// what, and how a tester is kept from flooding them. The engine is a fake whose clock the
// test moves by hand (status, position, rate, loop); the wall clock, the settle timers and
// the heartbeat tick are captured, never slept on, so every case is deterministic.
//
// What leaves the page is pinned separately (test/practice-queue.test.mjs: the queue and the
// beacon; test/events-route.test.mjs: the route refusing anything off the closed list in
// lib/practice-allowlist.ts). Here every recorded event is ALSO checked against that list, so
// a new call that sends an id would fail in both places.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withoutComments } from './helpers/code-only.mjs';
import { WEB } from './helpers/billing-harness.mjs';

const graph = buildModuleGraph({
  name: 'practice-events',
  entries: ['lib/practice-events.ts'],
});
const PE = await import(graph.url('lib/practice-events.ts'));
const AL = await import(graph.url('lib/practice-allowlist.ts'));
const PQ = await import(graph.url('lib/practice-queue.ts'));

const DEMO_ID = '9c5ba587-0000-4000-8000-000000000000'; // lucky-ticket's prefix
const OWN_ID = '3f2b9c1e-8a7d-4e2f-9b1c-0d5e6f7a8b9c';

/** A fake page: wall clock, captured timers and tick, and a recorder in front of the real allowlist. */
function harness() {
  const sent = [];
  const timers = [];
  const ticks = [];
  let t = 1_000_000;
  const pe = PE.createPracticeEvents({
    track: (name, props) => {
      const v = Object.values(props);
      assert.ok(v.length <= 1 && AL.isAllowedEvent(name, v.length ? v[0] : null), `off-allowlist: ${name} ${JSON.stringify(props)}`);
      sent.push([name, props]);
    },
    now: () => t,
    setTimer: (cb, ms) => {
      const h = { cb, ms, live: true };
      timers.push(h);
      return () => { h.live = false; };
    },
    setTick: (cb, ms) => {
      const h = { cb, ms, live: true };
      ticks.push(h);
      return () => { h.live = false; };
    },
  });
  return {
    pe,
    sent,
    timers,
    ticks,
    advance: (ms) => { t += ms; },
    /** Fire every live settle timer (as if SETTLE_MS passed with no further change). */
    settle: () => {
      for (const h of timers.splice(0)) if (h.live) { h.live = false; h.cb(); }
    },
    names: () => sent.map(([n]) => n),
  };
}

/** A fake engine. `play(sec)` advances wall time and the audio clock together, 1 s per sample. */
function engine(h, hbDemo = 'no') {
  const s = { status: 'ready', positionSec: 0, playbackRate: 1, loop: null };
  const hb = h.pe.heartbeat(hbDemo, () => ({ ...s }));
  const feed = () => hb.sample({ ...s });
  return {
    s,
    hb,
    feed,
    start() { s.status = 'playing'; feed(); },
    pause() { s.status = 'paused'; feed(); },
    /** `sec` seconds of WALL time while the audio clock runs at the current rate. */
    play(sec, step = 1) {
      for (let i = 0; i < sec; i += step) {
        h.advance(step * 1000);
        s.positionSec += step * s.playbackRate;
        if (s.loop && s.positionSec >= s.loop.endSec) s.positionSec = s.loop.startSec + (s.positionSec - s.loop.endSec);
        feed();
      }
    },
    /** Wall time passes, the audio clock does not move (paused, or a suspended context). */
    idle(sec) {
      for (let i = 0; i < sec; i++) { h.advance(1000); feed(); }
    },
  };
}
const count = (h, name) => h.sent.filter(([n]) => n === name).length;

// ─── constants pinned ───────────────────────────────────────────────────────

test('limits are the ones in the PR body: 60 s minutes, 60 per page, 20 per event, 1.5 s settle, 60 s play_start gap, 1 s tick', () => {
  assert.equal(PE.HEARTBEAT_SEC, 60);
  assert.equal(PE.MINUTES_CAP, 60);
  assert.equal(PE.PER_EVENT_CAP, 20);
  assert.equal(PE.SETTLE_MS, 1500);
  assert.equal(PE.PLAY_START_GAP_MS, 60_000);
  assert.equal(PE.HEARTBEAT_TICK_MS, 1000);
  assert.equal(PE.CLOCK_SLACK_SEC, 0.25);
});

// ─── play_reach: how far into the song ──────────────────────────────────────

const reached = (h) => h.sent.filter(([n]) => n === 'play_reach').map(([, p]) => p.reach);

test('play_reach: each step once, at its second and not before; nothing after 60 s', () => {
  assert.deepEqual(PE.REACH_STEPS_SEC, [1, 10, 20, 30, 45, 60]);
  const h = harness();
  const e = engine(h);
  e.start();
  let at = 0;
  for (const step of PE.REACH_STEPS_SEC) {
    e.play(step - at - 1);
    const before = reached(h).length;
    assert.ok(!reached(h).includes(`own${step}`), `${step - 1} s is not ${step} s`);
    e.play(1);
    assert.equal(reached(h).length, before + 1);
    assert.equal(reached(h).at(-1), `own${step}`);
    at = step;
  }
  e.play(200);
  assert.equal(reached(h).length, 6);
});

test('play_reach adds up across a pause and a seek back in one song; paused time and a seek forward do not count', () => {
  const h = harness();
  const e = engine(h);
  e.start(); e.play(6);
  e.pause(); e.idle(30);
  e.s.positionSec = 100; e.start(); // moved while paused
  e.play(3);
  assert.deepEqual(reached(h), ['own1'], '9 s played');
  e.s.positionSec = 0; e.feed();
  e.play(1);
  assert.deepEqual(reached(h), ['own1', 'own10']);
});

test('play_reach: a short play stops at its last step; the next song starts over and a demo song says demo', () => {
  const h = harness();
  const a = engine(h);
  a.start(); a.play(12); a.hb.stop();
  const b = engine(h, 'yes');
  b.start(); b.play(1);
  assert.deepEqual(reached(h), ['own1', 'own10', 'demo1']);
});

test('play_reach: one late sample that passes several steps sends each of them', () => {
  const h = harness();
  const e = engine(h);
  e.start(); e.play(35, 35);
  assert.deepEqual(reached(h), ['own1', 'own10', 'own20', 'own30']);
});

test('play_reach: the first 20 songs a page, each with all its steps or none (short songs do not make room for a cut one)', () => {
  assert.equal(PE.REACH_SONGS_CAP, 20);
  const h = harness();
  const open = (sec) => { const e = engine(h); e.start(); e.play(sec); e.hb.stop(); };
  open(12); // 2 steps
  for (let i = 0; i < 19; i += 1) open(61);
  assert.equal(reached(h).length, 2 + 19 * 6);
  assert.equal(reached(h).at(-1), 'own60', 'song 20 is whole');
  open(61); open(61);
  assert.equal(reached(h).length, 2 + 19 * 6, 'song 21 and later send nothing');
});

// ─── heartbeat: real playback minutes ───────────────────────────────────────

test('play_minutes: one event per COMPLETED minute of playback, {demo} only, and not a second early', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(59);
  assert.equal(count(h, 'play_minutes'), 0, '59 s is not a minute');
  e.play(1);
  assert.deepEqual(h.sent.filter(([n]) => n === 'play_minutes'), [['play_minutes', { demo: 'no' }]]);
  e.play(119);
  assert.equal(count(h, 'play_minutes'), 2);
  e.play(1);
  assert.equal(count(h, 'play_minutes'), 3, 'three completed minutes');
  assert.equal(count(h, 'play_start'), 1, 'three minutes of continuous play is ONE start');
});

test('one late sample that covers two minutes sends both', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(120, 120);
  assert.equal(count(h, 'play_minutes'), 2);
});

test('a seek while paused is not credited when play resumes', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(50);
  e.pause();
  h.advance(30_000);
  e.s.positionSec += 30; // the seek bar moved while paused
  e.feed();
  h.advance(1000);
  e.start();
  e.play(9);
  assert.equal(count(h, 'play_minutes'), 0, '59 s really played');
  e.play(1);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('play_minutes carries demo: yes for a demo song (the job row is_demo, not a catalog prefix); the job id never leaves', () => {
  assert.equal(PE.demoFlag({ is_demo: true }), 'yes');
  assert.equal(PE.demoFlag({ is_demo: false }), 'no');
  assert.equal(PE.demoFlag({}), 'no', 'absent on an older body');
  assert.equal(PE.demoFlag(null), 'no');
  assert.equal(PE.demoFlag({ is_demo: 'true' }), 'no', 'only boolean true');
  const h = harness();
  const e = engine(h, PE.demoFlag({ is_demo: true }));
  e.start();
  e.play(60);
  assert.deepEqual(h.sent.filter(([n]) => n !== 'play_reach'), [['play_start', { demo: 'yes' }], ['play_minutes', { demo: 'yes' }]]);
  assert.ok(!JSON.stringify(h.sent).includes('9c5ba587'));
});

test('paused time does not count: wall time passes, the engine clock does not', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(30);
  e.pause();
  e.idle(600); // ten minutes paused
  assert.equal(count(h, 'play_minutes'), 0);
  e.start();
  e.play(29);
  assert.equal(count(h, 'play_minutes'), 0, '59 s played in total');
  e.play(1);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('hidden with the audio stopped (status still "playing", context suspended) does not count', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(30);
  e.idle(600); // the position is frozen: nothing is being heard
  assert.equal(count(h, 'play_minutes'), 0);
  e.play(30);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('frozen INSIDE a loop (status "playing", context suspended) does not count: a zero step is not a wrap', () => {
  for (const at of [11, 10, 13.999, 14]) {
    const h = harness();
    const e = engine(h);
    e.s.loop = { startSec: 10, endSec: 14 };
    e.s.positionSec = at;
    e.start();
    e.idle(600); // ten minutes with the position frozen at `at`
    assert.equal(count(h, 'play_minutes'), 0, `frozen at ${at}`);
    assert.equal(count(h, 'play_start'), 0, `frozen at ${at}: audio never started`);
  }
});

test('hidden AND playing counts, read by the tick alone (no engine frames while hidden)', () => {
  const h = harness();
  const e = engine(h);
  assert.equal(h.ticks.length, 1);
  assert.equal(h.ticks[0].ms, 1000);
  e.start();
  for (let i = 0; i < 60; i++) {
    h.advance(1000);
    e.s.positionSec += 1;
    h.ticks[0].cb(); // the heartbeat reads the engine itself
  }
  assert.equal(count(h, 'play_minutes'), 1);
});

test('a throttled tick (one sample a minute while hidden) still credits the whole minute', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(60, 60);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('slowed down: minutes are AUDIO minutes (song seconds / rate), so 75% still gives one per minute', () => {
  const h = harness();
  const e = engine(h);
  e.s.playbackRate = 0.75;
  e.start();
  e.play(59);
  assert.equal(count(h, 'play_minutes'), 0);
  e.play(1);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('an absent or bad rate reads as 1', () => {
  for (const r of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const h = harness();
    const e = engine(h);
    e.start();
    for (let i = 0; i < 60; i++) {
      if (i === 59) assert.equal(count(h, 'play_minutes'), 0, `rate ${r}: early minute`);
      h.advance(1000);
      e.s.positionSec += 1;
      e.hb.sample({ ...e.s, playbackRate: r });
    }
    assert.equal(count(h, 'play_minutes'), 1, `rate ${r}`);
  }
});

test('a loop keeps counting across every wrap', () => {
  const h = harness();
  const e = engine(h);
  e.s.loop = { startSec: 10, endSec: 14 };
  e.s.positionSec = 10;
  e.start();
  e.play(59, 0.5);
  assert.equal(count(h, 'play_minutes'), 0);
  e.play(1, 0.5);
  assert.equal(count(h, 'play_minutes'), 1, 'a 4 s loop played for 60 s is one minute');
});

// One rebased jump of the engine clock, from `from` to `to`, over `wallSec` seconds, inside a
// loop of 10..14. Returns how many seconds were credited, read back through the minute line.
function creditOfJump(from, to, wallSec = 5) {
  const h = harness();
  const e = engine(h);
  e.s.loop = { startSec: 10, endSec: 14 };
  e.s.positionSec = from;
  e.s.status = 'paused';
  e.feed();
  e.start(); // rebased at `from`, nothing credited
  h.advance(wallSec * 1000);
  e.s.positionSec = to;
  e.feed();
  e.s.loop = null; // from here on, plain playback
  for (let played = 0; played <= 60; played++) {
    if (count(h, 'play_minutes') === 1) return 60 - played;
    e.play(1);
  }
  return -1;
}

test('the loop fold: a wrap inside the loop is credited end-to-start; a jump from or to outside it is not', () => {
  assert.equal(creditOfJump(12, 11), 3, '12 -> 14 -> 11');
  assert.equal(creditOfJump(12, 10), 2, 'to exactly startSec is inside');
  assert.equal(creditOfJump(14, 11), 1, 'from exactly endSec is inside');
  assert.equal(creditOfJump(30, 11), 0, 'from outside the loop: a seek back, not a wrap');
  assert.equal(creditOfJump(12, 5), 0, 'to outside the loop: a seek back, not a wrap');
  assert.equal(creditOfJump(12, 13), 1, 'forward inside the loop: the plain difference');
  assert.equal(creditOfJump(12, 9), 0, 'back to just before the loop: not a wrap (folding would credit 1)');
  assert.equal(creditOfJump(15, 13), 0, 'from just after the loop: not a wrap (folding would credit 2)');
});

test('every credit is clamped to the wall time + 0.25 s: a wrap in a short sample, and a slack that is really there', () => {
  assert.equal(creditOfJump(10, 13, 2), 2, 'a 3 s move in 2 s of wall time: 2.25 credited, 2 whole seconds');
  // 2.25 (not 2.0): one more second than a no-slack clamp would give, read at the minute line.
  const h = harness();
  const e = engine(h);
  e.start();
  h.advance(2000);
  e.s.positionSec = 100;
  e.feed(); // 2.25 s
  e.play(57); // 59.25
  assert.equal(count(h, 'play_minutes'), 0);
  h.advance(750);
  e.s.positionSec += 0.75;
  e.feed(); // 60.0 exactly: needs the 0.25
  assert.equal(count(h, 'play_minutes'), 1);
});

test('a seek forward is not credited beyond the wall time (+0.25 s slack); a seek back credits nothing', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  h.advance(1000);
  e.s.positionSec += 120; // seek two minutes ahead during one second
  e.feed();
  assert.equal(count(h, 'play_minutes'), 0, 'a seek is not two minutes of practice');
  h.advance(1000);
  e.s.positionSec -= 50; // seek back
  e.feed();
  // 1.25 s credited so far. 58 s more is 59.25: still nothing; one more is a minute.
  e.play(58);
  assert.equal(count(h, 'play_minutes'), 0);
  e.play(1);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('the last stretch before a pause counts (the paused snapshot closes it)', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(59);
  h.advance(1000);
  e.s.positionSec += 1;
  e.pause(); // status paused, position where it stopped
  assert.equal(count(h, 'play_minutes'), 1);
});

test('a non-finite position is ignored (and does not reset the running total)', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  e.play(30);
  e.hb.sample({ ...e.s, positionSec: Number.NaN });
  e.play(30);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('play_minutes is capped at 60 per page, across songs', () => {
  const h = harness();
  const a = engine(h);
  a.start();
  a.play(40 * 60, 60);
  assert.equal(count(h, 'play_minutes'), 40);
  a.hb.stop();
  const b = engine(h); // the next song on the same page
  b.start();
  b.play(40 * 60, 60);
  assert.equal(count(h, 'play_minutes'), 60);
});

test('stop() ends the tick (and is safe twice); the tick reads through the given reader', () => {
  const h = harness();
  const e = engine(h);
  assert.equal(h.ticks[0].live, true);
  e.hb.stop();
  e.hb.stop();
  assert.equal(h.ticks[0].live, false);
});

test('R2 H1: a sample whose PREVIOUS snapshot was not playing credits nothing, even if this one is playing', () => {
  const h = harness();
  const e = engine(h);
  e.pause(); // paused at 0
  h.advance(30_000);
  e.s.positionSec = 30; // seeked while paused, and play resumes in the same snapshot
  e.start(); // prev paused -> this playing: 0 credit
  assert.equal(count(h, 'play_start'), 0);
  e.play(30); // 30 s really played
  assert.equal(count(h, 'play_minutes'), 0, 'only 30 s were played; the paused gap is not practice');
  assert.equal(count(h, 'play_start'), 1);
  e.play(30);
  assert.equal(count(h, 'play_minutes'), 1);
});

test('R2 H2: slowed down, the clamp is on AUDIO seconds: forward seeks at 75% credit 1.25 s each, not 1.25 / 0.75', () => {
  const h = harness();
  const e = engine(h);
  e.s.playbackRate = 0.75;
  e.start();
  const seekStep = () => { h.advance(1000); e.s.positionSec += 10; e.feed(); };
  for (let i = 0; i < 37; i++) seekStep(); // 46.25 s (1.25 each); 37 x 1.667 would be 61.7
  assert.equal(count(h, 'play_minutes'), 0);
  for (let i = 0; i < 11; i++) seekStep(); // 48 x 1.25 = 60
  assert.equal(count(h, 'play_minutes'), 1);
});

test('R2 H17: the CLOSING sample (ended, paused) is clamped too: a seek to the end while playing credits at most the wall time', () => {
  for (const status of ['ended', 'paused']) {
    const h = harness();
    const e = engine(h);
    e.start();
    e.play(58);
    h.advance(1000);
    e.hb.sample({ ...e.s, status, positionSec: 240 }); // 182 s of song in 1 s of wall time
    assert.equal(count(h, 'play_minutes'), 0, `${status}: 58 + 1.25 s, not 58 + 182`);
  }
});

// ─── play_start ─────────────────────────────────────────────────────────────

test('R2 H13: the 60 s play_start gap is per PAGE: a new heartbeat (next song, Retry) 1 s later is the same session', () => {
  const h = harness();
  const a = engine(h);
  a.start(); a.play(1);
  a.hb.stop();
  const b = engine(h); // the next song on the same page
  b.start(); b.play(1);
  assert.equal(count(h, 'play_start'), 1);
  b.pause(); b.idle(59); b.start(); b.play(1); // 61 s after the first
  assert.equal(count(h, 'play_start'), 2);
});

test('play_start fires when audio REALLY starts, not on the tap (a refused or primed play sends nothing)', () => {
  const h = harness();
  const e = engine(h);
  e.start();
  assert.equal(count(h, 'play_start'), 0, 'status playing but nothing heard yet');
  e.pause(); // the count-in prime: play() then pause() with the position unmoved
  e.start();
  e.idle(3); // iOS: "playing" but the context never ran
  assert.equal(count(h, 'play_start'), 0);
  e.play(1);
  assert.deepEqual(h.sent, [['play_start', { demo: 'no' }], ['play_reach', { reach: 'own1' }]]);
  e.play(10);
  assert.equal(count(h, 'play_start'), 1, 'once per start, not per frame');
});

test('play_start: pause/play within 60 s is the same session; after 60 s it is a new one', () => {
  const h = harness();
  const e = engine(h);
  e.start(); e.play(1);
  e.pause(); e.idle(5); e.start(); e.play(1);
  e.pause(); e.idle(5); e.start(); e.play(1);
  assert.equal(count(h, 'play_start'), 1);
  e.pause(); e.idle(50); e.start(); e.play(1); // 60 s since the first
  assert.equal(count(h, 'play_start'), 2);
});

test('play_start gap boundary: a start exactly 60 s after the last one counts, 59 s does not', () => {
  for (const [idle, want] of [[58, 1], [59, 2]]) {
    const h = harness();
    const e = engine(h);
    e.start(); e.play(1); // play_start at T
    e.pause(); e.idle(idle); e.start(); e.play(1); // next credit at T + idle + 1
    assert.equal(count(h, 'play_start'), want, `idle ${idle}`);
  }
});

test('play_start is capped at 20 per page', () => {
  const h = harness();
  const e = engine(h);
  for (let i = 0; i < 30; i++) {
    e.start(); e.play(1);
    e.pause(); e.idle(60);
  }
  assert.equal(count(h, 'play_start'), 20);
});

// ─── debounced controls ─────────────────────────────────────────────────────

test('speed_change: a burst settles to ONE event with the final rate, after 1.5 s of quiet', () => {
  const h = harness();
  h.pe.speed(0.9);
  h.pe.speed(0.75);
  h.pe.speed(1);
  h.pe.speed(0.75);
  assert.deepEqual(h.sent, [], 'nothing before the settle');
  assert.deepEqual(h.timers.map((t) => t.ms), [1500, 1500, 1500, 1500]);
  assert.deepEqual(h.timers.map((t) => t.live), [false, false, false, true], 'each change cancels the last');
  h.settle();
  assert.deepEqual(h.sent, [['speed_change', { rate: '75' }]]);
  for (const [r, p] of [[1, '100'], [0.9, '90']]) {
    h.sent.length = 0;
    h.pe.speed(r);
    h.settle();
    assert.deepEqual(h.sent, [['speed_change', { rate: p }]]);
  }
});

test('speed_change ignores a rate the player does not offer (nothing scheduled)', () => {
  const h = harness();
  for (const r of [0.5, 2, 0.8, Number.NaN]) h.pe.speed(r);
  assert.equal(h.timers.length, 0);
});

test('part_mute: only a part LEFT muted is sent, one per part; an unmute or a toggle back sends nothing', () => {
  const h = harness();
  h.pe.mute('vocals', true);
  h.pe.mute('vocals', false);
  h.pe.mute('drums', true);
  h.pe.mute('bass', false);
  h.settle();
  assert.deepEqual(h.sent, [['part_mute', { part: 'drums' }]]);
  h.sent.length = 0;
  h.pe.mute('vocals', true);
  h.pe.mute('guitar', true); // another part does not cancel vocals
  h.settle();
  assert.deepEqual(h.sent, [['part_mute', { part: 'vocals' }], ['part_mute', { part: 'guitar' }]]);
});

test('part_mute refuses a name that is not one of the six fixed stems', () => {
  const h = harness();
  h.pe.mute('My Vocals', true);
  h.pe.mute('piano', true);
  assert.equal(h.timers.length, 0);
});

test('loop_set: a set loop left on is one event; set then cleared inside the window is none', () => {
  const h = harness();
  h.pe.loopSet({ startSec: 1, endSec: 5 });
  h.pe.loopSet(null);
  h.settle();
  assert.deepEqual(h.sent, []);
  h.pe.loopSet({ startSec: 1, endSec: 5 });
  h.pe.loopSet({ startSec: 1, endSec: 9 }); // dragging the loop's edge
  h.pe.loopSet({ startSec: 1, endSec: 12 });
  h.settle();
  assert.deepEqual(h.sent, [['loop_set', {}]]);
});

test('set_list_add: a burst of adds is one event; no props', () => {
  const h = harness();
  h.pe.setListAdd();
  h.pe.setListAdd();
  h.pe.setListAdd();
  h.settle();
  assert.deepEqual(h.sent, [['set_list_add', {}]]);
});

test('R2 H3/H4: each debounced control settles under its OWN key: loop, speed, a part and set list in one window all arrive', () => {
  const h = harness();
  h.pe.loopSet({ startSec: 1, endSec: 5 });
  h.pe.speed(0.9);
  h.pe.mute('drums', true);
  h.pe.mute('bass', true);
  h.pe.setListAdd();
  h.settle();
  assert.deepEqual(h.sent, [
    ['loop_set', {}],
    ['speed_change', { rate: '90' }],
    ['part_mute', { part: 'drums' }],
    ['part_mute', { part: 'bass' }],
    ['set_list_add', {}],
  ]);
});

test('each debounced event is capped at 20 per page', () => {
  const h = harness();
  for (let i = 0; i < 30; i++) {
    h.pe.loopSet({ startSec: 0, endSec: 4 }); h.settle();
    h.pe.speed(0.9); h.settle();
    h.pe.mute('bass', true); h.settle();
    h.pe.setListAdd(); h.settle();
  }
  for (const n of ['loop_set', 'speed_change', 'part_mute', 'set_list_add']) assert.equal(count(h, n), 20, n);
});

test('the caps are per event: a capped loop_set does not stop speed_change', () => {
  const h = harness();
  for (let i = 0; i < 25; i++) { h.pe.loopSet({ startSec: 0, endSec: 4 }); h.settle(); }
  h.pe.speed(0.9); h.settle();
  assert.equal(count(h, 'speed_change'), 1);
});

// ─── chords_view ────────────────────────────────────────────────────────────

test('chords_view: once per song per page, with the view in use; the job id is only a memory key', () => {
  const h = harness();
  h.pe.chordsView(OWN_ID, 'simple');
  h.pe.chordsView(OWN_ID, 'detailed'); // switching view later is not a second "chords shown"
  h.pe.chordsView(DEMO_ID, 'detailed');
  assert.deepEqual(h.sent, [['chords_view', { mode: 'simple' }], ['chords_view', { mode: 'detailed' }]]);
  assert.ok(!JSON.stringify(h.sent).includes(OWN_ID.slice(0, 8)));
});

test('chords_view is capped at 20 songs per page', () => {
  const h = harness();
  for (let i = 0; i < 30; i++) h.pe.chordsView(`song-${i}`, 'simple');
  assert.equal(count(h, 'chords_view'), 20);
});

// ─── production defaults (nothing injected) ─────────────────────────────────

test('production defaults: the real page queue and sendBeacon, Date.now, setTimeout and setInterval (mocked timers, no sleeping)', () => {
  const beacons = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { sendBeacon: (url, body) => { beacons.push([url, JSON.parse(body)]); return true; } },
    configurable: true,
  });
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 5_000_000 });
  const q = PQ.practiceQueue;
  const total = () => beacons.reduce((n, [, b]) => n + b.events.length, 0) + q.size();
  try {
    assert.equal(total(), 0);
    const pe = PE.createPracticeEvents();
    pe.speed(0.9);
    mock.timers.tick(1499);
    assert.equal(total(), 0);
    mock.timers.tick(1);
    assert.equal(total(), 1, 'the settle fired and the default sender queued it');
    pe.speed(0.75);
    pe.speed(1); // the default setTimer's canceller really clears the first
    mock.timers.tick(1500);
    assert.equal(total(), 2);

    const s = { status: 'playing', positionSec: 0, playbackRate: 1, loop: null };
    const hb = pe.heartbeat('no', () => ({ ...s }));
    for (let i = 0; i < 61; i++) {
      s.positionSec += 1;
      mock.timers.tick(1000); // the default tick (setInterval 1000) samples; Date.now moves with it
    }
    assert.equal(total(), 10);
    hb.stop();
    s.positionSec += 600;
    mock.timers.tick(600_000); // also every 30 s flush of the queue
    assert.equal(q.size(), 0, 'the default flush tick sent everything');
    assert.ok(beacons.every(([url]) => url === '/api/events'));
    assert.deepEqual(beacons.flatMap(([, b]) => b.events), [
      { name: 'speed_change', prop: '90' },
      { name: 'speed_change', prop: '100' },
      { name: 'play_start', prop: 'no' },
      ...[1, 10, 20, 30, 45, 60].map((n) => ({ name: 'play_reach', prop: `own${n}` })),
      { name: 'play_minutes', prop: 'no' },
    ], 'the default canceller really stops the tick (no more minutes after stop)');
  } finally {
    mock.timers.reset();
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
});

test('queuePracticeEvent sends the one prop value (or null) and drops a two-prop event', () => {
  const before = PQ.practiceQueue.size();
  PE.queuePracticeEvent('loop_set', {});
  PE.queuePracticeEvent('part_mute', { part: 'bass' });
  assert.equal(PQ.practiceQueue.size(), before + 2);
  PE.queuePracticeEvent('part_mute', { part: 'bass', demo: 'no' });
  PE.queuePracticeEvent('part_mute', { part: 'My Song.mp3' });
  PE.queuePracticeEvent('loop_set', { a: 'x', b: 'y' }); // two props on a no-prop event: not sent as "none"
  assert.equal(PQ.practiceQueue.size(), before + 2, 'two props, or a value off the list: dropped');
  const sent = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: (u, b) => { sent.push(JSON.parse(b)); return true; } }, configurable: true });
  try {
    PQ.practiceQueue.flush();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
  assert.deepEqual(sent.flatMap((b) => b.events).slice(-2), [{ name: 'loop_set', prop: null }, { name: 'part_mute', prop: 'bass' }]);
});

test('the heartbeat never throws into the engine subscription: a throwing sender, a throwing reader', () => {
  let t = 0;
  let tick = null;
  const pe = PE.createPracticeEvents({
    track: () => { throw new Error('sender down'); },
    now: () => t,
    setTimer: () => () => {},
    setTick: (cb) => { tick = cb; return () => {}; },
  });
  const hb = pe.heartbeat('no', () => { throw new Error('engine gone'); });
  hb.sample({ status: 'playing', positionSec: 0, playbackRate: 1, loop: null });
  t += 1000;
  assert.doesNotThrow(() => hb.sample({ status: 'playing', positionSec: 1, playbackRate: 1, loop: null }), 'play_start would throw');
  assert.doesNotThrow(() => tick());
});

test('the page singleton is a real tracker', () => {
  for (const k of ['heartbeat', 'loopSet', 'speed', 'mute', 'chordsView', 'setListAdd']) {
    assert.equal(typeof PE.practiceEvents[k], 'function', k);
  }
});

// ─── wiring: the call sites ─────────────────────────────────────────────────

const src = (rel) => withoutComments(readFileSync(join(WEB, 'src', rel), 'utf8'));

test('Player feeds the heartbeat from the engine subscription and its own snapshot reader, and stops it on cleanup', () => {
  const p = src('components/play/Player.tsx');
  assert.match(p, /const practice = practiceEvents\.heartbeat\(demoFlag\(\{ is_demo: isDemo \}\), \(\) => engine\.getSnapshot\(\)\);/);
  assert.match(p, /engine\.subscribe\(\(s\) => \{\n\s+setSnapshot\(s\);\n\s+practice\.sample\(s\);/);
  assert.match(p, /\n\s+unsubscribe\(\);\n\s+practice\.stop\(\);/);
  assert.ok(p.indexOf('const practice = practiceEvents.heartbeat') > p.indexOf('const engine = createPlayEngine'));
});

test('the demo flag comes from the job row: JobView passes isDemoRow(job) to Player; no catalog list in the module', () => {
  assert.match(src('app/jobs/[id]/JobView.tsx'), /jobId=\{job\.id\}\n\s+isDemo=\{isDemoRow\(job\)\}/);
  assert.match(src('components/play/Player.tsx'), /isDemo = false,/);
  assert.ok(!/demo-catalog/.test(src('lib/practice-events.ts')), 'a catalog prefix list misses the journey demo song');
});

test('Player reports the user controls AFTER handing them to the engine: mute, loop, speed', () => {
  const p = src('components/play/Player.tsx');
  assert.match(p, /engineRef\.current\?\.setMute\(stem, muted\);\n\s+practiceEvents\.mute\(stem, muted\);/);
  assert.match(p, /engineRef\.current\?\.setLoop\(region\);\n\s+practiceEvents\.loopSet\(region\);/);
  // After the `if (!engine?.setPlaybackRate) return;` guard: no speed control, no event.
  assert.match(p, /if \(!engine\?\.setPlaybackRate\) return;\n\s+engine\.setPlaybackRate\(rate\);\n\s+writeSpeed\(jobId, rate\);\n\s+practiceEvents\.speed\(rate\);/);
  assert.equal((p.match(/practiceEvents\./g) ?? []).length, 4, 'heartbeat, mute, loopSet, speed: nothing else');
});

test('PlayerScreen sends chords_view only once the song HAS chords, with the mode in use', () => {
  const p = src('components/play/PlayerScreen.tsx');
  assert.match(p, /useEffect\(\(\) => \{\n\s+if \(hasChords\) practiceEvents\.chordsView\(jobId, chordMode\);\n\s+\}, \[hasChords, chordMode, jobId\]\);/);
  assert.equal((p.match(/practiceEvents\./g) ?? []).length, 1);
});

test('set_list_add fires only on a 2xx add (never on take-out or a failed POST)', () => {
  const a = src('components/setlists/AddToSetList.tsx');
  const add = a.slice(a.indexOf('async function addTo('), a.indexOf('async function takeOut('));
  assert.match(add, /method: 'POST'/);
  assert.match(add, /\n\s+if \(res\.ok\) practiceEvents\.setListAdd\(\);[ \t]*\n\s+return res\.ok;/);
  assert.equal((a.match(/practiceEvents\./g) ?? []).length, 1, 'only in addTo');
});

test('only lib/practice-events.ts calls the tracker with practice event names', () => {
  const names = ['play_start', 'play_minutes', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add'];
  for (const rel of ['components/play/Player.tsx', 'components/play/PlayerScreen.tsx', 'components/setlists/AddToSetList.tsx']) {
    const c = src(rel);
    for (const n of names) assert.ok(!c.includes(`'${n}'`), `${rel} names ${n} directly`);
  }
});
