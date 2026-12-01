// sendEmail time bound (#730). One call has a TOTAL budget (SEND_BUDGET_MS)
// across both attempts, the body reads and the retry pause. Tests use tiny
// budgets or a fake clock; none waits seconds.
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

test('production defaults: SEND_BUDGET_MS is 5000 and a signal is passed with no seam', async () => {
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

test('hanging fetch that honours the signal: times out, ok:false, no throw, one attempt', async () => {
  const s = setup();
  try {
    const calls = [];
    globalThis.fetch = abortOnly(calls);
    const { sendEmail } = await loadResend();
    const t0 = Date.now();
    const r = await sendEmail(INPUT, { budgetMs: 40 });
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.equal(calls.length, 1, 'timeout is terminal, no retry');
    assert.equal(calls[0].signal.aborted, true);
    assert.ok(Date.now() - t0 < 500);
  } finally {
    s.restore();
  }
});

test('fetch that never settles and ignores the signal: still bounded', async () => {
  const s = setup();
  try {
    const calls = [];
    globalThis.fetch = never(calls);
    const { sendEmail } = await loadResend();
    const t0 = Date.now();
    const r = await sendEmail(INPUT, { budgetMs: 40 });
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.ok(Date.now() - t0 < 500);
  } finally {
    s.restore();
  }
});

test('timeout path logs and captures to Sentry', async () => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    await sendEmail(INPUT, { budgetMs: 30 });
    assert.equal(globalThis.__sentry.length, 1);
    assert.match(globalThis.__sentry[0][0].message, timedOutMsg);
    assert.deepEqual(globalThis.__sentry[0][1].tags, { subsystem: 'emails', template: 'welcome' });
    assert.ok(s.logs.some((l) => /timed out/.test(l) && l.includes('tag=welcome')));
  } finally {
    s.restore();
  }
});

test('timeout path never throws even if Sentry throws', async () => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    // Sentry stub is a data URL; make it throw via a poisoned global push.
    globalThis.__sentry = { push() { throw new Error('sentry down'); } };
    const r = await sendEmail(INPUT, { budgetMs: 30 });
    assert.equal(r.ok, false);
  } finally {
    s.restore();
  }
});

test('body read of a 2xx that never finishes is inside the bound', async () => {
  const s = setup();
  try {
    globalThis.fetch = async () => ok({ json: () => new Promise(() => {}) });
    const { sendEmail } = await loadResend();
    const t0 = Date.now();
    const r = await sendEmail(INPUT, { budgetMs: 40 });
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.ok(Date.now() - t0 < 500);
  } finally {
    s.restore();
  }
});

test('body read of a 4xx that never finishes is inside the bound', async () => {
  const s = setup();
  try {
    globalThis.fetch = async () => ({ ...bad(422), text: () => new Promise(() => {}) });
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 40 });
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
  } finally {
    s.restore();
  }
});

test('budget is shared: attempt 2 gets only what attempt 1 and the pause left', async () => {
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
    const t0 = Date.now();
    // budget 1130, attempt 1 100, pause 1000 => 30 ms left for attempt 2.
    const r = await sendEmail(INPUT, { budgetMs: 1130, now: c.now, sleep: c.sleep });
    assert.equal(n, 2);
    assert.equal(r.ok, false);
    assert.match(r.error, timedOutMsg);
    assert.equal(signals[1].aborted, true);
    assert.ok(Date.now() - t0 < 500, 'attempt 2 aborted at ~30 ms, not a fresh full budget');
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

test('timeout result is never ok:true', async () => {
  const s = setup();
  try {
    globalThis.fetch = never([]);
    const { sendEmail } = await loadResend();
    const r = await sendEmail(INPUT, { budgetMs: 20 });
    assert.strictEqual(r.ok, false);
    assert.equal(r.id, undefined);
  } finally {
    s.restore();
  }
});
