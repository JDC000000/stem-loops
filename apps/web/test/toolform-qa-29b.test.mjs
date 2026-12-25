// 29B QA (R1, R12, R9) on the home form (components/landing/ToolForm.tsx):
//   R1  a file picked or a link pasted BEFORE the page is interactive used to be cleared once React
//       took over. Now the form takes over what is already in its inputs, on mount. Tested by real
//       hydration: the server markup is put in the page, the "visitor" fills an input, then React hydrates.
//   R12 Back during "Sending file…" dropped the upload silently. Now a beforeunload prompt is armed
//       while the file itself is being sent, and only then.
//   R9  the out-of-songs answer (402) now gives a next step: the day the songs come back (from the
//       answer's own `resets_at`, when present) and a link to the Account page.
//
// Instrument: the REAL ToolForm in happy-dom (test/helpers/dom.mjs), an injected fetch, and
// lib/upload-client.ts replaced by a putToR2 the test holds open. Not covered: a real browser's
// prompt dialog, a real slow network, layout.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const GRAPH = buildModuleGraph({
  name: 'toolform-qa-29b',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
    'lib/upload-client.ts': `export async function putToR2(first, refresh, file, hooks) {
      const p = globalThis.__qa29bPut;
      p.hooks = hooks;
      hooks.onProgress(40);
      await new Promise((resolve) => { p.release = resolve; });
      return first;
    }`,
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;
const { renderToString } = await import('react-dom/server');
const { hydrateRoot } = await import('react-dom/client');

const JOB = '00000001-0000-4000-8000-000000000000';
const LINK = 'https://youtu.be/dQw4w9WgXcQ';

/** deps for a signed-in browser. `uploads` answers POST /api/uploads ({status, body} or 'ok'). */
function makeDeps(w, seen, uploads = 'ok') {
  return {
    fetch: async (u, init = {}) => {
      if (u === '/api/auth/me') return new w.Response('{}', { status: 200 });
      if (u === '/api/uploads' && init.method === 'POST') {
        seen.uploads += 1;
        if (uploads !== 'ok') return new w.Response(JSON.stringify(uploads.body), { status: uploads.status });
        return new w.Response(JSON.stringify({ jobId: JOB, key: `${JOB}/_input.mp3`, uploadUrl: `https://r2.test/${JOB}`, contentType: 'audio/mpeg' }), { status: 200 });
      }
      if (u === '/api/jobs' && init.method === 'POST') {
        if (seen.jobGate) await seen.jobGate;
        const sent = JSON.parse(init.body);
        seen.jobs.push(sent);
        if (seen.jobReply) return new w.Response(JSON.stringify(seen.jobReply.body), { status: seen.jobReply.status });
        return new w.Response(JSON.stringify({ id: sent.jobId ?? JOB, status: 'queued' }), { status: 201 });
      }
      throw new Error(`unexpected fetch ${u}`);
    },
    assign: (url) => seen.assigned.push(url),
    storage: () => w.localStorage,
    locks: () => null,
  };
}

const settle = async (dom) => { for (let i = 0; i < 10; i++) await dom.act(async () => { await Promise.resolve(); }); };
const submit = async (dom) => {
  await dom.act(async () => { dom.find('#tool').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await settle(dom);
};
const newSeen = () => ({ uploads: 0, jobs: [], assigned: [], jobReply: null });

/**
 * Put the SERVER markup in the page, let `early(dom)` act on it as a visitor would before the
 * scripts run, then hydrate it. The root is unmounted before the DOM goes away.
 */
async function hydrated(early, body) {
  return withDom(async (dom) => {
    const w = dom.window;
    w.document.cookie = 'sb-test-auth-token=x';
    const seen = newSeen();
    const el = React.createElement(ToolForm, { deps: makeDeps(w, seen) });
    const host = w.document.createElement('div');
    host.innerHTML = renderToString(el);
    w.document.body.appendChild(host);
    await early(dom);
    let root;
    await dom.act(async () => { root = hydrateRoot(host, el); });
    await settle(dom);
    try {
      return await body(dom, seen);
    } finally {
      await dom.act(async () => { root.unmount(); });
    }
  }, { url: 'http://localhost:3000/' });
}

test('R1: a link pasted before the page is interactive is kept after hydration, and Play along starts it', async () => {
  await hydrated(
    async (dom) => { dom.find('#source').value = LINK; },
    async (dom, seen) => {
      assert.equal(dom.find('#source').value, LINK, 'the box still holds the link');
      await submit(dom);
      assert.equal(dom.find('#source-error').hidden, true, 'no "Add a song first."');
      assert.equal(seen.jobs.length, 1);
      assert.equal(seen.jobs[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    },
  );
});

test('R1: a file picked before the page is interactive is kept after hydration (shown as picked) and is the one sent', async () => {
  globalThis.__qa29bPut = {};
  try {
    await hydrated(
      async (dom) => {
        const f = new dom.window.File([new Uint8Array(2048)], 'early.mp3', { type: 'audio/mpeg' });
        Object.defineProperty(dom.find('#file'), 'files', { configurable: true, value: [f] });
      },
      async (dom, seen) => {
        assert.equal(dom.find('#picked').hidden, false, 'the picked-file row shows');
        assert.equal(dom.find('#picked-name').textContent, 'early.mp3');
        await submit(dom);
        assert.equal(seen.uploads, 1, 'the early file is sent');
        await dom.act(async () => { globalThis.__qa29bPut.release(); });
        await settle(dom);
        assert.equal(seen.jobs[0].filename, 'early.mp3');
      },
    );
  } finally {
    delete globalThis.__qa29bPut;
  }
});

test('R1: an early file and an early link together: the file wins and the box is cleared', async () => {
  await hydrated(
    async (dom) => {
      dom.find('#source').value = LINK;
      const f = new dom.window.File([new Uint8Array(2048)], 'early.mp3', { type: 'audio/mpeg' });
      Object.defineProperty(dom.find('#file'), 'files', { configurable: true, value: [f] });
    },
    async (dom) => {
      assert.equal(dom.find('#picked-name').textContent, 'early.mp3');
      assert.equal(dom.find('#source').value, '', 'the link under the file is dropped');
    },
  );
});

test('R1: an empty form hydrates empty (nothing is invented)', async () => {
  await hydrated(async () => {}, async (dom) => {
    assert.equal(dom.find('#source').value, '');
    assert.equal(dom.find('#picked').hidden, true);
  });
});

/** A mounted (not hydrated) signed-in form with one picked file. */
async function mounted(uploads, body) {
  return withDom(async (dom) => {
    const w = dom.window;
    w.document.cookie = 'sb-test-auth-token=x';
    const seen = newSeen();
    globalThis.__qa29bPut = {};
    try {
      await dom.mount(React.createElement(ToolForm, { deps: makeDeps(w, seen, uploads) }));
      const input = dom.find('#file');
      Object.defineProperty(input, 'files', { configurable: true, value: [new w.File([new Uint8Array(1024)], 'song.mp3', { type: 'audio/mpeg' })] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle(dom);
      return await body(dom, seen);
    } finally {
      delete globalThis.__qa29bPut;
    }
  }, { url: 'http://localhost:3000/' });
}
const leave = (dom) => {
  const e = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(e);
  return e.defaultPrevented;
};

test('R12: leaving asks first only while the file is being sent; not before, not once the song has started', async () => {
  await mounted('ok', async (dom, seen) => {
    assert.equal(leave(dom), false, 'a picked file not yet sent: no prompt');
    await submit(dom);
    assert.match(dom.find('#cta').textContent, /Sending file/);
    assert.equal(leave(dom), true, 'while sending: the browser asks "leave this page?"');
    seen.jobGate = new Promise((r) => { seen.openJob = r; });
    await dom.act(async () => { globalThis.__qa29bPut.release(); });
    await settle(dom);
    assert.match(dom.find('#cta').textContent, /Starting/);
    assert.equal(leave(dom), false, 'file sent, job starting: no prompt');
    seen.openJob();
    await settle(dom);
    assert.deepEqual(seen.assigned, [`/jobs/${JOB}`], 'the song started');
    assert.equal(leave(dom), false, 'on the way to the waiting page: no prompt');
  });
});

test('R12: the prompt stays armed while the upload is retrying, and goes once it is through', async () => {
  await mounted('ok', async (dom, seen) => {
    await submit(dom);
    await dom.act(async () => { globalThis.__qa29bPut.hooks.onRetrying(); });
    assert.match(dom.find('#cta').textContent, /Trying again/);
    assert.equal(leave(dom), true, 'retrying: the file is still on its way');
    await dom.act(async () => { globalThis.__qa29bPut.release(); });
    await settle(dom);
    assert.deepEqual(seen.assigned, [`/jobs/${JOB}`]);
    assert.equal(leave(dom), false);
  });
});

test('R12: returnValue is set too (older Safari and Chrome ask only then)', async () => {
  await mounted('ok', async (dom) => {
    await submit(dom);
    const e = new dom.window.Event('beforeunload', { cancelable: true });
    let rv;
    Object.defineProperty(e, 'returnValue', { configurable: true, get: () => rv, set: (v) => { rv = v; } });
    dom.window.dispatchEvent(e);
    assert.equal(rv, '');
    await dom.act(async () => { globalThis.__qa29bPut.release(); });
    await settle(dom);
  });
});

test('R12: a failed upload start does not leave the prompt armed', async () => {
  await mounted({ status: 500, body: { error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end. Please try again.' } }, async (dom) => {
    await submit(dom);
    assert.match(dom.find('#cta').textContent, /Try again/);
    assert.equal(leave(dom), false);
  });
});

const QUOTA_402 = {
  status: 402,
  body: {
    error: 'monthly quota reached',
    code: 'quota_exceeded',
    resets_at: '2027-01-01T12:00:00.000Z',
    error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED',
    message: "You've used all your free songs this month. Your allowance resets at the start of next month.",
  },
};

test('R9: out of songs (402 from POST /api/uploads) says the reset day once and links to the plans', async () => {
  await mounted(QUOTA_402, async (dom, seen) => {
    await submit(dom);
    assert.equal(seen.uploads, 1);
    const msg = dom.find('#job-msg').textContent;
    assert.match(msg, /used all your free songs this month/);
    assert.match(msg, /You've used all your free songs this month\. You get more on January 1\. See plans\./, msg);
    assert.doesNotMatch(msg, /start of next month/, 'the day is said once');
    assert.equal(dom.find('#quota-plans').getAttribute('href'), '/pricing');
    assert.equal(dom.find('#quota-account'), null, 'one link');
    assert.match(dom.find('#cta').textContent, /Play along/, 'no "Try again" for a final refusal');
  });
});

test('R9: a 402 without a reset date still links to the plans, with no made-up date', async () => {
  const { resets_at, ...noDate } = QUOTA_402.body;
  await mounted({ status: 402, body: noDate }, async (dom) => {
    await submit(dom);
    assert.ok(dom.find('#quota-plans'));
    assert.match(dom.find('#job-msg').textContent, /Your allowance resets at the start of next month\. See plans\./, 'the whole sentence stays');
    assert.doesNotMatch(dom.find('#job-msg').textContent, /You get more on/);
  });
});

test('R9: a retriable refusal (500) gets neither the date nor a link', async () => {
  await mounted({ status: 500, body: { error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end. Please try again.', resets_at: '2027-01-01T12:00:00.000Z' } }, async (dom) => {
    await submit(dom);
    assert.equal(dom.find('#quota-account') ?? dom.find('#quota-plans'), null);
    assert.doesNotMatch(dom.find('#job-msg').textContent, /You get more on/);
  });
});

test('out of songs: a plan\'s used-up month also says its day once; other refusals are kept whole', async () => {
  const plan = "You've used this month's allowance on your plan. Your account page shows when the period ends.";
  await mounted({ status: 402, body: { ...QUOTA_402.body, error_code: 'ENTITLEMENT_UNAVAILABLE', message: plan } }, async (dom) => {
    await submit(dom);
    assert.match(dom.find('#job-msg').textContent, /allowance on your plan\. You get more on January 1\. See your songs/);
    assert.equal(dom.find('#quota-account').getAttribute('href'), '/account');
  });
  const credits = "You've used all your free songs this month. Your credits still work: upload the audio file instead.";
  await mounted({ status: 402, body: { ...QUOTA_402.body, message: credits } }, async (dom) => {
    await submit(dom);
    assert.match(dom.find('#job-msg').textContent, /Your credits still work: upload the audio file instead\. You get more on January 1\./);
  });
});
