// sendEmail time bound (#730). One call has a TOTAL budget (SEND_BUDGET_MS)
// across both attempts, the body reads and the retry pause. Tests use a fake
// clock and mock timers; none waits and none asserts on wall-clock time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

const sentryStub = dataUrl(`
  export const captureException = (...a) => { (globalThis.__sentry ??= []).push(a); };
`);

async function loadResend() {
  let js = toJs(readFileSync(join(WEB, 'src/lib/emails/resend.ts'), 'utf8'));
  js = js.replace(/from ['"]@sentry\/nextjs['"]/g, `from '${sentryStub}'`);
  return await import(dataUrl(js) + '#' + Math.random());
}

const INPUT = {
  to: 'a@example.com',
  subject: 's',
  html: '<p>x</p>',
  tag: 'welcome',
  idempotencyKey: 'welcome:u-1',
};

function setup() {
  process.env.RESEND_API_KEY = 'k';
  delete process.env.RESEND_FROM;
  delete process.env.RESEND_SANDBOX;
  globalThis.__sentry = [];
  const logs = [];
  const orig = { warn: console.warn, error: console.error };
  console.warn = (m) => logs.push(String(m));
  console.error = (m) => logs.push(String(m));
  return {
    logs,
    restore: () => {
      console.warn = orig.warn;
      console.error = orig.error;
    },
  };
}

const ok = (extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({ id: 'em_1' }),
  text: async () => '',
  ...extra,
});
const bad = (status) => ({
  ok: false,
  status,
  json: async () => ({}),
  text: async () => 'err',
});
/** Settles only when the signal aborts. */
const abortOnly = (calls) => (url, init) => {
  calls.push(init);
  return new Promise((_, rej) => {
    init.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
};
/** Never settles, ignores the signal. */
const never = (calls) => (url, init) => {
  calls.push(init);
  return new Promise(() => {});
};
const fakeClock = () => {
  const c = { t: 0, slept: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.slept.push(ms);
    c.t += ms;
  };
  return c;
};
const timedOutMsg = /timed out/;

/** Let queued microtasks and immediates run. setImmediate is not mocked. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
/** Records every setTimeout delay and every handle passed to clearTimeout. */
function spyTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const set = [];
  const cleared = new Set();
  globalThis.setTimeout = (fn, ms, ...a) => {
    const h = realSet(fn, ms, ...a);
    set.push({ h, ms });
    return h;
  };
  globalThis.clearTimeout = (h) => {
    cleared.add(h);
    return realClear(h);
  };
  return {
    set,
    cleared,
    delays: () => set.map((x) => x.ms),
    allCleared: () => set.length > 0 && set.every((x) => cleared.has(x.h)),
    restore: () => {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}
/**
 * Start sendEmail under mock timers, prove it has NOT settled one tick before
 * the budget and HAS settled at the budget. Deterministic: no real waiting, and
 * if the bound is missing the assertion on `settled` fails (no hang).
 */
async function runToTimeout(t, sendEmail, budgetMs) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  let result;
  sendEmail(INPUT, { budgetMs, now: () => 0 }).then((v) => {
    settled = true;
    result = v;
  });
  await flush();
  assert.equal(settled, false, 'not settled before the budget');
  t.mock.timers.tick(budgetMs - 1);
  await flush();
  assert.equal(settled, false, 'not settled one ms before the budget');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, 'settled once the budget elapsed');
  return result;
}

test('SEND_BUDGET_MS is 5000 and a signal is passed with no seam', async () => {
  const s = setup();
  try {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(init);
      return ok();
    };
    const mod = await loadResend();
    assert.equal(mod.SEND_BUDGET_MS, 5000);
    const r = await mod.sendEmail(INPUT);
    assert.deepEqual(r, { ok: true, id: 'em_1', status: 200 });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].signal instanceof AbortSignal);
    assert.equal(calls[0].signal.aborted, false);
  } finally {
    s.restore();
  }
});

test('default budget in force is 5000 ms: timer delays and the retry boundary, no budgetMs injected', async () => {
  const s = setup();
  const spy = spyTimers();
  try {
    const { sendEmail } = await loadResend();
    // Case A: attempt 1 uses 3999 ms; 1001 left > 1000 pause, so it retries.
    const a = fakeClock();
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      if (n === 1) {
        a.t += 3999;
        return bad(503);
      }
      return ok();
    };
    const ra = await sendEmail(INPUT, { now: a.now, sleep: a.sleep });
    assert.equal(n, 2);
    assert.equal(ra.ok, true);
    assert.deepEqual(spy.delays(), [5000, 1], 'attempt 1 gets 5000, attempt 2 the remaining 1 ms');
    // Case B: attempt 1 uses 4000 ms; exactly the pause is left, so no retry.
    const b = fakeClock();
    let m = 0;
    globalThis.fetch = async () => {
      m++;
      b.t += 4000;
      return bad(503);
    };
    const rb = await sendEmail(INPUT, { now: b.now, sleep: b.sleep });
    assert.equal(m, 1);
    assert.equal(rb.ok, false);
    assert.match(rb.error, /timed out after 5000ms budget/);
  } finally {
    spy.restore();
    s.restore();
  }
});

test('every budget timer is cleared: success, 4xx, retry', async () => {
  const s = setup();
  const spy = spyTimers();
  try {
    const { sendEmail } = await loadResend();
    const c = fakeClock();
    globalThis.fetch = async () => ok();
    await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(spy.set.length, 1);
    assert.ok(spy.allCleared(), 'cleared after a successful send');

    spy.set.length = 0;
    spy.cleared.clear();
    globalThis.fetch = async () => bad(422);
    await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(spy.set.length, 1);
    assert.ok(spy.allCleared(), 'cleared after a 4xx');

    spy.set.length = 0;
    spy.cleared.clear();
    const seq = [bad(503), ok()];
    globalThis.fetch = async () => seq.shift();
    await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(spy.set.length, 2);
    assert.ok(spy.allCleared(), 'both timers cleared after a retry');
  } finally {
    spy.restore();
    s.restore();
  }
});

test('hanging fetch that honours the signal: times out, ok:false, no throw, one attempt', async (t) => {
  const s = setup();
  try {
    const calls = [];
    globalThis.fetch = abortOnly(calls);
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 40);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.equal(calls.length, 1, 'timeout is terminal, no retry');
    assert.equal(calls[0].signal.aborted, true);
  } finally {
    s.restore();
  }
});

test('fetch that never settles and ignores the signal: still bounded', async (t) => {
  const s = setup();
  try {
    const calls = [];
    globalThis.fetch = never(calls);
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 40);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.equal(calls[0].signal.aborted, true);
  } finally {
    s.restore();
  }
});

test('timeout path logs and captures to Sentry', async (t) => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 30);
    // First-attempt hang: no earlier error, so no "(last error: ...)" suffix.
    const exact = 'resend send timed out after 30ms budget';
    assert.equal(r.error, exact);
    assert.equal(globalThis.__sentry.length, 1);
    assert.equal(globalThis.__sentry[0][0].message, exact);
    assert.deepEqual(globalThis.__sentry[0][1].tags, { subsystem: 'emails', template: 'welcome' });
    assert.ok(s.logs.includes(`[emails] send ${exact} tag=welcome`));
  } finally {
    s.restore();
  }
});

test('timeout path never throws even if Sentry throws', async (t) => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    // Sentry stub is a data URL; make it throw via a poisoned global push.
    globalThis.__sentry = { push() { throw new Error('sentry down'); } };
    const r = await runToTimeout(t, sendEmail, 30);
    assert.equal(r.ok, false);
  } finally {
    s.restore();
  }
});

test('body read of a 2xx that never finishes is inside the bound', async (t) => {
  const s = setup();
  try {
    globalThis.fetch = async () => ok({ json: () => new Promise(() => {}) });
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 40);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('body read of a 4xx that never finishes is inside the bound', async (t) => {
  const s = setup();
  try {
    globalThis.fetch = async () => ({ ...bad(422), text: () => new Promise(() => {}) });
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 40);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('budget is shared: attempt 2 gets only what attempt 1 and the pause left', async (t) => {
  const s = setup();
  try {
    const c = fakeClock();
    const signals = [];
    let n = 0;
    globalThis.fetch = async (url, init) => {
      signals.push(init.signal);
      n++;
      if (n === 1) {
        c.t += 100; // attempt 1 took 100 ms of fake time
        return bad(503);
      }
      return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('x'))));
    };
    const { sendEmail } = await loadResend();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const spy = spyTimers();
    try {
      let result;
      // budget 1130, attempt 1 100, pause 1000 => 30 ms left for attempt 2.
      sendEmail(INPUT, { budgetMs: 1130, now: c.now, sleep: c.sleep }).then((v) => (result = v));
      await flush();
      assert.equal(n, 2);
      assert.deepEqual(spy.delays(), [1130, 30], 'attempt 2 timer is the remaining 30, not a fresh budget');
      t.mock.timers.tick(29);
      await flush();
      assert.equal(signals[1].aborted, false);
      assert.equal(result, undefined);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(signals[1].aborted, true);
      assert.equal(result.ok, false);
      assert.match(result.error, timedOutMsg);
    } finally {
      spy.restore();
    }
  } finally {
    s.restore();
  }
});

test('signal is passed on attempt 1 and on attempt 2', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(init.signal);
      return seen.length === 1 ? bad(500) : ok();
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(r.ok, true);
    assert.equal(seen.length, 2);
    assert.ok(seen[0] instanceof AbortSignal && seen[1] instanceof AbortSignal);
    assert.notEqual(seen[0], seen[1]);
  } finally {
    s.restore();
  }
});

test('pause that does not fit in the budget: no sleep, no retry, timed out', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(503));
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 800, now: c.now, sleep: c.sleep });
    assert.equal(n, 1);
    assert.deepEqual(c.slept, []);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.equal(r.status, 503);
  } finally {
    s.restore();
  }
});

test('pause equal to the remaining budget leaves nothing for a retry: no retry', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(503));
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 1000, now: c.now, sleep: c.sleep });
    assert.equal(n, 1);
    assert.deepEqual(c.slept, []);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('pause that overshoots the budget: no retry with zero budget left', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(503));
    const { sendEmail } = await loadResend();
    // Fits on paper (1500 > 1000) but the sleep runs 600 ms long.
    const r = await sendEmail(INPUT, {
      budgetMs: 1500,
      now: c.now,
      sleep: async (ms) => {
        c.slept.push(ms);
        c.t += ms + 600;
      },
    });
    assert.equal(n, 1, 'no second fetch with zero budget left');
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('pause leaves exactly 0 ms: no second fetch, timed out', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(503));
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, {
      budgetMs: 1500,
      now: c.now,
      sleep: async (ms) => {
        c.slept.push(ms);
        c.t += ms + 500; // clock lands exactly on the deadline
      },
    });
    assert.equal(c.t, 1500);
    assert.equal(n, 1, 'no second fetch with exactly 0 ms left');
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('network error on attempt 1 then pause past the budget: timed out, one attempt', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      throw new Error('ECONNRESET');
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 500, now: c.now, sleep: c.sleep });
    assert.equal(n, 1);
    assert.match(r.error, timedOutMsg);
    assert.match(r.error, /ECONNRESET/);
  } finally {
    s.restore();
  }
});

test('within budget: 5xx retried once with the pause, then succeeds', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    const seq = [bad(502), ok()];
    let n = 0;
    globalThis.fetch = async () => (n++, seq.shift());
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(r.ok, true);
    assert.equal(n, 2);
    assert.deepEqual(c.slept, [1000]);
  } finally {
    s.restore();
  }
});

test('within budget: 5xx twice gives the 5xx error, not a timeout', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(500));
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(n, 2);
    assert.equal(r.status, 500);
    assert.doesNotMatch(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('within budget: 4xx is not retried and never sleeps', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, bad(422));
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(n, 1);
    assert.deepEqual(c.slept, []);
    assert.equal(r.status, 422);
  } finally {
    s.restore();
  }
});

test('within budget: network error retried once, then ok:false with the network message', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      throw new Error('ECONNRESET');
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(n, 2);
    assert.deepEqual(c.slept, [1000]);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'ECONNRESET');
  } finally {
    s.restore();
  }
});

test('timeout result is never ok:true', async (t) => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    const r = await runToTimeout(t, sendEmail, 20);
    assert.strictEqual(r.ok, false);
    assert.equal(r.id, undefined);
  } finally {
    s.restore();
  }
});

// ── 26B fix round: survivors of the full mutant set ────────────────────────────

test('budgetMs of 0 is honoured (?? not ||): no fetch, timed out at once', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => (n++, ok());
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 0, now: c.now, sleep: c.sleep });
    assert.equal(r.ok, false);
    const exact = 'resend send timed out after 0ms budget';
    assert.equal(r.error, exact);
    assert.equal(n, 0);
    assert.equal(globalThis.__sentry.length, 1);
    assert.equal(globalThis.__sentry[0][0].message, exact);
    assert.ok(s.logs.includes(`[emails] send ${exact} tag=welcome`));
  } finally {
    s.restore();
  }
});

test('pauseMs is honoured, including 0 (?? not ||): the retry waits exactly the injected pause', async () => {
  for (const pauseMs of [0, 7]) {
    const s = setup();
    try {
      const c = fakeClock();
      const seq = [bad(503), ok()];
      globalThis.fetch = async () => seq.shift();
      const { sendEmail } = await loadResend();
      const r = await sendEmail(INPUT, { pauseMs, now: c.now, sleep: c.sleep });
      assert.equal(r.ok, true);
      assert.deepEqual(c.slept, [pauseMs]);
    } finally {
      s.restore();
    }
  }
});

test('a timeout is logged with console.error (not warn); a 4xx with console.warn', async (t) => {
  const s = setup();
  const errs = [];
  const warns = [];
  console.error = (m) => errs.push(String(m));
  console.warn = (m) => warns.push(String(m));
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    await runToTimeout(t, sendEmail, 30);
    assert.equal(warns.length, 0);
    assert.ok(errs.some((l) => /timed out/.test(l)));
    errs.length = 0;
    globalThis.fetch = async () => bad(422);
    await sendEmail(INPUT, { now: () => 0, sleep: async () => {} });
    assert.equal(errs.length, 0);
    assert.ok(warns.some((l) => /send failed resend 422/.test(l)));
  } finally {
    s.restore();
  }
});

test('5xx twice: one pause only, reported once (log + Sentry), not a timeout', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    globalThis.fetch = async () => bad(500);
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'resend 500: err');
    assert.deepEqual(c.slept, [1000]);
    assert.equal(globalThis.__sentry.length, 1);
    assert.equal(globalThis.__sentry[0][0].message, 'resend 500: err');
    assert.ok(s.logs.some((l) => l === '[emails] send failed resend 500: err tag=welcome'));
  } finally {
    s.restore();
  }
});

test('a long error body is cut to 500 characters in the error', async () => {
  const s = setup();
  try {
    globalThis.fetch = async () => ({ ...bad(422), text: async () => 'x'.repeat(800) });
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: () => 0, sleep: async () => {} });
    assert.equal(r.error, `resend 422: ${'x'.repeat(500)}`);
  } finally {
    s.restore();
  }
});

test('network error twice: reported once (console.error + Sentry with the original error)', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    const boom = new TypeError('fetch failed');
    globalThis.fetch = async () => { throw boom; };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.deepEqual(r, { ok: false, error: 'fetch failed' });
    assert.equal(globalThis.__sentry.length, 1);
    assert.equal(globalThis.__sentry[0][0], boom);
    assert.ok(s.logs.some((l) => l === '[emails] send network error fetch failed tag=welcome'));
  } finally {
    s.restore();
  }
});

// ---- 26B round 2: production defaults, what a timeout reports, log levels ----

test('production defaults (no now, no sleep, no budget injected): 503 then hang shares one 5000 ms budget', async (t) => {
  const s = setup();
  const errs = [];
  console.error = (m) => errs.push(String(m));
  try {
    let n = 0;
    globalThis.fetch = async (url, init) => {
      n++;
      if (n === 1) return bad(503);
      return new Promise(() => {}); // ignores the signal
    };
    const { sendEmail } = await loadResend();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const spy = spyTimers();
    try {
      let result;
      sendEmail(INPUT).then((v) => (result = v));
      await flush();
      // Default sleep: the 1000 ms pause is a real (mocked) timer, so attempt 2 has not started.
      assert.equal(n, 1, 'attempt 2 waits for the default pause');
      assert.deepEqual(spy.delays(), [5000, 1000]);
      t.mock.timers.tick(1000);
      await flush();
      assert.equal(n, 2);
      // Default clock: 1000 ms elapsed, so attempt 2 gets 4000, not a fresh 5000.
      assert.deepEqual(spy.delays(), [5000, 1000, 4000]);
      t.mock.timers.tick(3999);
      await flush();
      assert.equal(result, undefined);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(result.ok, false);
      assert.equal(result.status, 503);
      assert.equal(
        result.error,
        'resend send timed out after 5000ms budget (last error: resend 503: err)',
      );
      assert.deepEqual(errs, [
        '[emails] send resend send timed out after 5000ms budget (last error: resend 503: err) tag=welcome',
      ]);
    } finally {
      spy.restore();
    }
  } finally {
    s.restore();
  }
});

/** Assert a timed-out result after a 503 first attempt keeps status, last error, log and Sentry. */
function assertTimedOutAfter503(r, s) {
  const error = 'resend send timed out after 1130ms budget (last error: resend 503: err)';
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
  assert.equal(r.error, error);
  assert.ok(s.logs.some((l) => l === `[emails] send ${error} tag=welcome`));
  assert.equal(globalThis.__sentry.length, 1);
  assert.equal(globalThis.__sentry[0][0].message, error);
}

test('timeout at the catch site after a 503: status, last error, log and Sentry are kept', async (t) => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      return n === 1 ? bad(503) : new Promise(() => {});
    };
    const { sendEmail } = await loadResend();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    sendEmail(INPUT, { budgetMs: 1130, now: c.now, sleep: c.sleep }).then((v) => (result = v));
    await flush();
    t.mock.timers.tick(130);
    await flush();
    assertTimedOutAfter503(result, s);
  } finally {
    s.restore();
  }
});

test('timeout at the top-of-loop guard after a 503: status, last error, log and Sentry are kept', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      return bad(503);
    };
    const { sendEmail } = await loadResend();
    // The pause fits (1130 - 0 > 1000), but the sleep overshoots, so attempt 2 has no time left.
    const r = await sendEmail(INPUT, {
      budgetMs: 1130,
      now: c.now,
      sleep: async (ms) => {
        c.t += ms + 500;
      },
    });
    assert.equal(n, 1);
    assertTimedOutAfter503(r, s);
  } finally {
    s.restore();
  }
});

test('timeout at the pause check after a 503: status, last error, log and Sentry are kept', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    globalThis.fetch = async () => {
      c.t += 200;
      return bad(503);
    };
    const { sendEmail } = await loadResend();
    // 1130 - 200 = 930 left, pause 1000 does not fit.
    const r = await sendEmail(INPUT, { budgetMs: 1130, now: c.now, sleep: c.sleep });
    assert.deepEqual(c.slept, []);
    assertTimedOutAfter503(r, s);
  } finally {
    s.restore();
  }
});

test('timeout after a network error keeps the message and has no status', async () => {
  const s = setup();
  try {
    const c = fakeClock();
    globalThis.fetch = async () => {
      c.t += 200;
      throw new TypeError('fetch failed');
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 1130, now: c.now, sleep: c.sleep });
    assert.equal(r.ok, false);
    assert.equal(r.status, undefined);
    assert.equal(r.error, 'resend send timed out after 1130ms budget (last error: fetch failed)');
  } finally {
    s.restore();
  }
});

test('log levels: network error twice is console.error (not warn); 5xx twice is console.warn (not error)', async () => {
  const s = setup();
  const errs = [];
  const warns = [];
  console.error = (m) => errs.push(String(m));
  console.warn = (m) => warns.push(String(m));
  try {
    const c = fakeClock();
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const { sendEmail } = await loadResend();
    await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.deepEqual(warns, []);
    assert.deepEqual(errs, ['[emails] send network error fetch failed tag=welcome']);
    errs.length = 0;
    globalThis.fetch = async () => bad(500);
    await sendEmail(INPUT, { now: c.now, sleep: c.sleep });
    assert.deepEqual(errs, []);
    assert.deepEqual(warns, ['[emails] send failed resend 500: err tag=welcome']);
  } finally {
    s.restore();
  }
});

test('a 2xx whose body is not JSON is still ok:true and is sent once', async () => {
  const s = setup();
  try {
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      return ok({
        json: async () => {
          throw new SyntaxError('bad json');
        },
      });
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: () => 0, sleep: async () => {} });
    assert.deepEqual(r, { ok: true, id: undefined, status: 200 });
    assert.equal(n, 1);
  } finally {
    s.restore();
  }
});

test('a non-2xx whose body cannot be read keeps its status and is not treated as a network error', async () => {
  const s = setup();
  try {
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      return {
        ...bad(422),
        text: async () => {
          throw new Error('stream reset');
        },
      };
    };
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { now: () => 0, sleep: async () => {} });
    assert.deepEqual(r, { ok: false, status: 422, error: 'resend 422: ' });
    assert.equal(n, 1);
  } finally {
    s.restore();
  }
});
