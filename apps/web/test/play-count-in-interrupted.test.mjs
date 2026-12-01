// #695: the count-in click context resumes from every non-running, non-closed state
// (iOS 'interrupted'), and a failing resume() never costs the click.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClickSink } from '../src/lib/play/count-in.ts';

function withCtx(state, resume, fn) {
  const real = globalThis.AudioContext;
  const made = [];
  globalThis.AudioContext = class {
    constructor() {
      this.state = state;
      this.currentTime = 0;
      this.destination = {};
      this.resumed = 0;
      this.oscs = 0;
      made.push(this);
    }
    resume() { this.resumed += 1; return resume(); }
    createOscillator() {
      this.oscs += 1;
      return { frequency: {}, connect() {}, start() {}, stop() {} };
    }
    createGain() {
      const p = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
      return { gain: p, connect() {} };
    }
    close() { return Promise.resolve(); }
  };
  try { fn(made); } finally { if (real) globalThis.AudioContext = real; else delete globalThis.AudioContext; }
}

for (const state of ['suspended', 'interrupted', 'some-future-state']) {
  test(`state '${state}': resume() once per schedule, click still scheduled`, () => {
    withCtx(state, () => Promise.resolve(), (made) => {
      const sink = createClickSink();
      sink.schedule(0, true);
      assert.equal(made[0].resumed, 1);
      sink.schedule(0.5, false);
      assert.equal(made[0].resumed, 2);
      assert.equal(made[0].oscs, 2);
    });
  });
}

for (const state of ['running', 'closed']) {
  test(`state '${state}': resume() is not called`, () => {
    withCtx(state, () => Promise.resolve(), (made) => {
      const sink = createClickSink();
      sink.schedule(0, true);
      sink.schedule(0.5, false);
      assert.equal(made[0].resumed, 0);
    });
  });
}

test("resume() throwing synchronously does not throw out of schedule and the click is still scheduled", () => {
  withCtx('interrupted', () => { throw new Error('boom'); }, (made) => {
    const sink = createClickSink();
    assert.doesNotThrow(() => sink.schedule(0, true));
    assert.equal(made[0].resumed, 1);
    assert.equal(made[0].oscs, 1);
  });
});

test('resume() rejecting does not throw (no unhandled rejection) and the click is still scheduled', async () => {
  let unhandled = 0;
  const h = () => { unhandled += 1; };
  process.on('unhandledRejection', h);
  try {
    withCtx('interrupted', () => Promise.reject(new Error('nope')), (made) => {
      const sink = createClickSink();
      assert.doesNotThrow(() => sink.schedule(0, true));
      assert.equal(made[0].oscs, 1);
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0);
  } finally { process.off('unhandledRejection', h); }
});
