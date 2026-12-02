import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressPct, STAGE_BANDS } from './job-progress.ts';

const ev = (stage, phase, pct) => ({ stage, phase, pct });
const STAGES = ['downloading', 'separating', 'extracting', 'uploading'];
const NEXT = { downloading: 'separating', separating: 'extracting', extracting: 'uploading' };
const STARTED = { downloading: 0, separating: 15, extracting: 70, uploading: 90 };

test('the exact band numbers', () => {
  assert.deepEqual(STAGE_BANDS, {
    downloading: [0, 15],
    separating: [15, 70],
    extracting: [70, 90],
    uploading: [90, 100],
  });
});

test('each stage: started shows its start figure', () => {
  for (const s of STAGES) assert.equal(progressPct(s, [ev(s, 'started', STARTED[s])]), STARTED[s], s);
});

test('gap, old status: stage completed (100) shows the band end, never 100', () => {
  for (const s of Object.keys(NEXT)) {
    const events = [ev(s, 'started', STARTED[s]), ev(s, 'completed', 100)];
    assert.equal(progressPct(s, events), STAGE_BANDS[s][1], s);
  }
});

test('gap, new status: only the old stage events shows the new band start', () => {
  for (const [old, next] of Object.entries(NEXT)) {
    const events = [ev(old, 'started', STARTED[old]), ev(old, 'completed', 100)];
    assert.equal(progressPct(next, events), STAGE_BANDS[next][0], next);
  }
});

test('the bar never goes down across a whole run, polled at every prefix', () => {
  const run = [];
  const seq = [];
  for (const s of STAGES) {
    run.push(ev(s, 'started', STARTED[s]));
    seq.push(progressPct(s, run));
    run.push(ev(s, 'completed', 100));
    seq.push(progressPct(s, run));
    const n = NEXT[s];
    if (n) seq.push(progressPct(n, run)); // the gap poll
  }
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] >= seq[i - 1], seq.join(','));
  assert.equal(seq[seq.length - 1], 100);
});

test('uploading completed is 100', () => {
  assert.equal(progressPct('uploading', [ev('uploading', 'started', 90), ev('uploading', 'completed', 100)]), 100);
});

test('queued with stale events from a dead run is 0', () => {
  for (const s of STAGES) assert.equal(progressPct('queued', [ev(s, 'started', STARTED[s])]), 0, s);
  assert.equal(progressPct('queued', [ev('uploading', 'completed', 100)]), 0);
});

test('a rerun: old run events then a new downloading started 0 is 0, not 15', () => {
  const events = [
    ev('downloading', 'started', 0),
    ev('downloading', 'completed', 100),
    ev('separating', 'started', 15),
    ev('downloading', 'started', 0),
  ];
  assert.equal(progressPct('downloading', events), 0);
});

test('failed and unknown statuses are 0, whatever the events say', () => {
  const events = [ev('separating', 'started', 40), ev('uploading', 'completed', 100)];
  assert.equal(progressPct('failed', events), 0);
  assert.equal(progressPct('mystery', events), 0);
  assert.equal(progressPct('', events), 0);
  assert.equal(progressPct('toString', events), 0);
});

test('done is 100 with or without events', () => {
  assert.equal(progressPct('done', []), 100);
  assert.equal(progressPct('done', undefined), 100);
  assert.equal(progressPct('done', [ev('separating', 'started', 15)]), 100);
});

test('empty, undefined and null events give the band start', () => {
  assert.equal(progressPct('separating', []), 15);
  assert.equal(progressPct('extracting', undefined), 70);
  assert.equal(progressPct('uploading', null), 90);
  assert.equal(progressPct('downloading', []), 0);
});

test('null, undefined, NaN and infinite pct count as none (band start)', () => {
  for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
    assert.equal(progressPct('separating', [ev('separating', 'progress', bad)]), 15, String(bad));
  }
  // and fall through to an older usable event of the same stage
  assert.equal(progressPct('separating', [ev('separating', 'progress', 40), ev('separating', 'progress', NaN)]), 40);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 40), ev('separating', 'progress', null)]), 40);
});

test('a null-pct completed event is not the newest usable one', () => {
  assert.equal(progressPct('separating', [ev('separating', 'progress', 40), ev('separating', 'completed', null)]), 40);
});

test('out-of-band pct is clamped low and high', () => {
  assert.equal(progressPct('separating', [ev('separating', 'progress', 3)]), 15);
  assert.equal(progressPct('separating', [ev('separating', 'progress', -50)]), 15);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 99)]), 70);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 70)]), 70);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 15)]), 15);
  assert.equal(progressPct('downloading', [ev('downloading', 'progress', 100)]), 15);
  assert.equal(progressPct('uploading', [ev('uploading', 'progress', 95)]), 95);
  assert.equal(progressPct('uploading', [ev('uploading', 'progress', 40)]), 90);
});

test('in-band pct is kept', () => {
  assert.equal(progressPct('separating', [ev('separating', 'progress', 42)]), 42);
  assert.equal(progressPct('extracting', [ev('extracting', 'progress', 80)]), 80);
});

test('uploading that has not completed is never 100 (pct 100 or more reads 99)', () => {
  assert.equal(progressPct('uploading', [ev('uploading', 'progress', 100)]), 99);
  assert.equal(progressPct('uploading', [ev('uploading', 'started', 250)]), 99);
});

test('fractional pct gives an integer and does not round up to the band end', () => {
  assert.equal(progressPct('separating', [ev('separating', 'progress', 42.6)]), 42);
  assert.equal(progressPct('uploading', [ev('uploading', 'progress', 99.7)]), 99);
  assert.equal(progressPct('downloading', [ev('downloading', 'progress', 14.9)]), 14);
});

test('newest wins within a stage (events arrive oldest first)', () => {
  assert.equal(progressPct('separating', [ev('separating', 'progress', 20), ev('separating', 'progress', 50)]), 50);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 50), ev('separating', 'progress', 20)]), 20);
});

test('a newer event of another stage hides an older figure of this stage (it is a previous run)', () => {
  // The worker sets the status before it writes the stage's events, so this stage has not
  // reported in the current run: the band start, not the old figure.
  assert.equal(progressPct('separating', [ev('separating', 'progress', 50), ev('extracting', 'started', 70)]), 15);
  assert.equal(progressPct('separating', [ev('separating', 'completed', 100), ev('downloading', 'completed', 100)]), 15);
  assert.equal(progressPct('extracting', [ev('extracting', 'completed', 100), ev('separating', 'completed', 100)]), 70);
  assert.equal(progressPct('uploading', [ev('uploading', 'completed', 100), ev('extracting', 'completed', 100)]), 90);
  // an event with no stage at all is also "another stage"
  assert.equal(progressPct('separating', [ev('separating', 'progress', 50), ev(undefined, 'started', 60)]), 15);
});

test('a same-stage event with no figure (separation cost row) is skipped, older same-stage figure is used', () => {
  assert.equal(progressPct('separating', [ev('separating', 'started', 15), ev('separating', 'cost', null)]), 15);
  assert.equal(progressPct('separating', [ev('separating', 'progress', 40), ev('separating', 'cost', null), ev('separating', 'cost', NaN)]), 40);
  // ...but the walk still stops at another stage behind the figureless rows
  assert.equal(progressPct('separating', [ev('separating', 'progress', 40), ev('downloading', 'completed', 100), ev('separating', 'cost', null)]), 15);
});

test('a requeued song: the old run reached uploading; every poll of the second run only goes up', () => {
  const run = [];
  for (const s of STAGES) run.push(ev(s, 'started', STARTED[s]), ev(s, 'completed', 100));
  const old = run.slice(0, 7); // died in uploading, after its started event
  const seen = [progressPct('queued', old)];
  const events = [...old];
  for (const s of STAGES) {
    seen.push(progressPct(s, events)); // status set, this run's started not written yet
    events.push(ev(s, 'started', STARTED[s]));
    seen.push(progressPct(s, events));
    events.push(ev(s, 'completed', 100));
    seen.push(progressPct(s, events)); // completed written, status not moved on yet
  }
  seen.push(progressPct('done', events));
  assert.deepEqual(seen, [0, 0, 0, 15, 15, 15, 70, 70, 70, 90, 90, 90, 100, 100]);
});

test('events of other stages are ignored', () => {
  assert.equal(progressPct('extracting', [ev('separating', 'progress', 60), ev('downloading', 'started', 0)]), 70);
  assert.equal(progressPct('separating', [ev(undefined, 'started', 60), ev(null, 'started', 60)]), 15);
});

test('the result is always an integer in 0..100, and 100 only when done or uploading completed', () => {
  const pcts = [undefined, null, NaN, -5, 0, 14.5, 15, 33.3, 70, 89.99, 90, 99.5, 100, 250];
  const phases = ['started', 'progress', 'completed', null, undefined];
  const statuses = [...STAGES, 'queued', 'failed', 'done', 'x'];
  for (const status of statuses)
    for (const stage of [...STAGES, 'queued'])
      for (const phase of phases)
        for (const pct of pcts) {
          const r = progressPct(status, [{ stage, phase, pct }]);
          assert.ok(Number.isInteger(r) && r >= 0 && r <= 100, `${status}/${stage}/${phase}/${pct} -> ${r}`);
          if (r === 100) {
            const ok = status === 'done' || (status === 'uploading' && stage === 'uploading' && phase === 'completed');
            assert.ok(ok, `${status}/${stage}/${phase}/${pct} -> 100`);
          }
        }
});
