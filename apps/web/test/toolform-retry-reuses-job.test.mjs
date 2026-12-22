// #640: after a file reached storage, a lost or failed POST /api/jobs used to make "Try again"
// mint a new presign + jobId and send the whole file again, so a first POST that DID commit left
// one job running unseen and the retry started (and charged) a second. Now the form keeps the
// presign result of the sent file and Try again re-sends only POST /api/jobs with the SAME jobId
// and uploadKey (the server answers 200 with the job if it exists, #645). A different file, an
// UPLOAD_INVALID refusal, or a retry after SENT_UPLOAD_REUSE_MS gets a fresh presign + upload.
//
// Instrument: the REAL ToolForm in happy-dom (as toolform-picked-busy.test.mjs), an injected
// fetch and clock, and lib/upload-client.ts replaced by a recording putToR2 that resolves at
// once. Not covered: a real browser, a real R2 PUT.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const GRAPH = buildModuleGraph({
  name: 'toolform-retry-reuses-job',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
    'lib/upload-client.ts': `export async function putToR2(first, refresh, file, hooks) {
      const p = globalThis.__puts;
      let used = first;
      if (p.script) used = await p.script({ first, refresh, hooks });
      if (p.failNext) { p.failNext = false; throw new Error('The upload stopped.'); }
      if (p.onPut) p.onPut(); // e.g. move the injected clock while the file is "sending"
      p.list.push({ url: used.uploadUrl, name: file.name });
      return used;
    }`,
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm, SENT_UPLOAD_REUSE_MS } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;

const id = (n) => `0000000${n}-0000-4000-8000-000000000000`;

/**
 * Mount the form signed in. `jobsReplies` answers POST /api/jobs in order: 'lost' (fetch rejects,
 * the response never arrives), a status number (that status with `body`), or 'ok' (201 with the
 * jobId it was sent). `presignReplies` answers POST /api/uploads the same way; when it runs out
 * (or says 'ok') the presign succeeds. `injectNow: false` leaves deps.now unset (the production Date.now default).
 */
async function withForm({ jobsReplies, injectNow = true, presignReplies = [] }, body) {
  return withDom(async (dom) => {
    const w = dom.window;
    w.document.cookie = 'sb-test-auth-token=x';
    globalThis.__puts = { list: [], failNext: false };
    const seen = { presigns: 0, jobs: [], assigned: [] };
    const clock = { t: 1_000_000 };
    const replies = [...jobsReplies];
    const deps = {
      fetch: async (u, init = {}) => {
        if (u === '/api/auth/me') return new w.Response('{}', { status: 200 });
        if (u === '/api/uploads' && init.method === 'POST') {
          seen.presigns += 1;
          const r = presignReplies.shift() ?? 'ok';
          if (r === 'lost') throw new TypeError('network connection was lost');
          if (r !== 'ok') return new w.Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
          const jobId = id(seen.presigns);
          return new w.Response(JSON.stringify({ jobId, key: `${jobId}/_input.mp3`, uploadUrl: `https://r2.test/${jobId}`, contentType: 'audio/mpeg' }), { status: 200 });
        }
        if (u === '/api/jobs' && init.method === 'POST') {
          const sent = JSON.parse(init.body);
          seen.jobs.push(sent);
          const r = replies.shift();
          if (r === 'lost') throw new TypeError('network connection was lost');
          if (r === 'ok') return new w.Response(JSON.stringify({ id: sent.jobId, status: 'queued' }), { status: 201 });
          if (r === 'existing') return new w.Response(JSON.stringify({ id: sent.jobId, status: 'separating' }), { status: 200 });
          return new w.Response(JSON.stringify(r.body), { status: r.status });
        }
        throw new Error(`unexpected fetch ${u}`);
      },
      assign: (url) => { seen.assigned.push(url); },
      storage: () => w.localStorage,
      locks: () => null,
      ...(injectNow ? { now: () => clock.t } : {}),
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    const settle = async () => { for (let i = 0; i < 8; i++) await dom.act(async () => { await Promise.resolve(); }); };
    const input = dom.find('#file');
    const newFile = (name = 'song.mp3') => new w.File([new Uint8Array(1024)], name, { type: 'audio/mpeg' });
    // `pick(name)` picks a NEW File object; `pick(fileObject)` re-picks that exact object.
    const pick = async (nameOrFile = 'song.mp3') => {
      const file = typeof nameOrFile === 'string' ? newFile(nameOrFile) : nameOrFile;
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle();
      return file;
    };
    const submit = async () => {
      await dom.act(async () => { dom.find('#tool').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); });
      await settle();
    };
    const cta = () => dom.find('#cta').textContent;
    try {
      return await body({ pick, newFile, submit, cta, act: dom.act, settle, msg: () => dom.find('#job-msg').textContent, signIn: () => dom.find('#upload-sign-in'), seen, clock, puts: () => globalThis.__puts });
    } finally {
      delete globalThis.__puts; // withDom checks that no global is left behind
    }
  }, { url: 'http://localhost:3000/' });
}

const jobIds = (seen) => seen.jobs.map((j) => j.jobId);
const keys = (seen) => seen.jobs.map((j) => j.uploadKey);

test('lost POST /api/jobs response, then Try again: same jobId + uploadKey, no second presign, no second upload', async () => {
  await withForm({ jobsReplies: ['lost', 'existing'] }, async (c) => {
    await c.pick();
    await c.submit();
    assert.match(c.cta(), /Try again/, 'sanity: the first try failed');
    assert.equal(c.seen.presigns, 1);
    assert.equal(c.puts().list.length, 1);
    await c.submit();
    assert.equal(c.seen.presigns, 1, 'Try again must not presign again');
    assert.equal(c.puts().list.length, 1, 'Try again must not send the file again');
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
    assert.deepEqual(keys(c.seen), [`${id(1)}/_input.mp3`, `${id(1)}/_input.mp3`]);
    assert.deepEqual(c.seen.assigned, [`/jobs/${id(1)}`], 'opens the one job');
  });
});

test('500 from POST /api/jobs, then Try again: same jobId, no re-upload (twice in a row)', async () => {
  const e500 = { status: 500, body: { error_code: 'INTERNAL_ERROR', message: 'Something went wrong on our end. Please try again.' } };
  await withForm({ jobsReplies: [e500, 'lost', 'ok'] }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    await c.submit();
    assert.equal(c.seen.presigns, 1);
    assert.equal(c.puts().list.length, 1);
    assert.deepEqual(jobIds(c.seen), [id(1), id(1), id(1)]);
    assert.deepEqual(c.seen.assigned, [`/jobs/${id(1)}`]);
  });
});

test('a 429 refusal then Try again also keeps the jobId (no new song for a refused one)', async () => {
  const e429 = { status: 429, body: { error_code: 'RATE_LIMITED', message: 'Too many songs at once.' } };
  await withForm({ jobsReplies: [e429, 'ok'] }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
    assert.equal(c.puts().list.length, 1);
  });
});

test('a genuinely new song (another file picked after the failure) gets a new presign and jobId', async () => {
  await withForm({ jobsReplies: ['lost', 'ok'] }, async (c) => {
    await c.pick('one.mp3');
    await c.submit();
    await c.pick('two.mp3');
    await c.submit();
    assert.equal(c.seen.presigns, 2);
    assert.deepEqual(c.puts().list.map((p) => p.name), ['one.mp3', 'two.mp3']);
    assert.deepEqual(jobIds(c.seen), [id(1), id(2)]);
  });
});

test('same name, same size, NEW File object after a lost POST: a new presign and jobId (identity, not name)', async () => {
  await withForm({ jobsReplies: ['lost', 'ok'] }, async (c) => {
    const first = await c.pick('song.mp3');
    await c.submit();
    const second = await c.pick('song.mp3');
    assert.notEqual(first, second, 'sanity: two File objects');
    assert.equal(first.name, second.name);
    assert.equal(first.size, second.size);
    await c.submit();
    assert.equal(c.seen.presigns, 2, 'a re-picked same-name file is a new upload');
    assert.equal(c.puts().list.length, 2);
    assert.deepEqual(jobIds(c.seen), [id(1), id(2)]);
  });
});

test('after a job starts, the cache is cleared: the SAME File object sent again gets a new presign and jobId', async () => {
  await withForm({ jobsReplies: ['ok', 'ok'] }, async (c) => {
    const file = await c.pick('song.mp3');
    await c.submit();
    assert.deepEqual(c.seen.assigned, [`/jobs/${id(1)}`], 'sanity: the first job started');
    await c.pick(file);
    await c.submit();
    assert.equal(c.seen.presigns, 2, 'a started job must not leave its upload reference behind');
    assert.equal(c.puts().list.length, 2);
    assert.deepEqual(jobIds(c.seen), [id(1), id(2)]);
    assert.deepEqual(c.seen.assigned, [`/jobs/${id(1)}`, `/jobs/${id(2)}`]);
  });
});

test('UPLOAD_INVALID from POST /api/jobs: the next try sends the file again under a new jobId', async () => {
  const e400 = { status: 400, body: { error_code: 'UPLOAD_INVALID', message: 'Missing or invalid upload reference.' } };
  await withForm({ jobsReplies: [e400, 'ok'] }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    assert.equal(c.seen.presigns, 2);
    assert.equal(c.puts().list.length, 2);
    assert.deepEqual(jobIds(c.seen), [id(1), id(2)]);
  });
});

test('another 400 (not UPLOAD_INVALID) keeps the sent file: Try again reuses the jobId', async () => {
  const e400 = { status: 400, body: { error_code: 'INVALID_REQUEST', message: 'Request body must be valid JSON.' } };
  await withForm({ jobsReplies: [e400, 'ok'] }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    assert.equal(c.seen.presigns, 1);
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
  });
});

test('a 402 refusal then Try again also keeps the jobId: one presign, one upload (RETRO866 C10)', async () => {
  const e402 = { status: 402, body: { error_code: 'CREDIT_BALANCE_INSUFFICIENT', message: 'x' } };
  await withForm({ jobsReplies: [e402, 'existing'] }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
    assert.deepEqual(keys(c.seen), [`${id(1)}/_input.mp3`, `${id(1)}/_input.mp3`]);
    assert.equal(c.seen.presigns, 1);
    assert.equal(c.puts().list.length, 1);
  });
});

test('reuse window: 1 ms inside SENT_UPLOAD_REUSE_MS reuses; at the limit and long after, a fresh upload', async () => {
  assert.equal(SENT_UPLOAD_REUSE_MS, 60 * 60 * 1000);
  await withForm({ jobsReplies: ['lost', 'lost', 'lost', 'lost'] }, async (c) => {
    await c.pick();
    await c.submit();
    c.clock.t += SENT_UPLOAD_REUSE_MS - 1;
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)], 'inside the window');
    c.clock.t += 1; // exactly SENT_UPLOAD_REUSE_MS after the upload finished
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1), id(2)], 'at the limit: new upload');
    c.clock.t += 30 * 24 * 60 * 60 * 1000;
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1), id(2), id(3)], 'long after: new upload');
    assert.equal(c.puts().list.length, 3);
  });
});

test('the window is measured from when the upload finished, not from the first pick', async () => {
  await withForm({ jobsReplies: ['lost', 'lost'] }, async (c) => {
    await c.pick();
    c.clock.t += SENT_UPLOAD_REUSE_MS * 2; // a long wait before the first send
    await c.submit();
    c.clock.t += SENT_UPLOAD_REUSE_MS - 1;
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
  });
});

test('the window starts when the PUT ENDS, not when Send was pressed: a long upload does not eat it (RETRO866 C11)', async () => {
  await withForm({ jobsReplies: ['lost', 'lost'] }, async (c) => {
    await c.pick();
    const upload = SENT_UPLOAD_REUSE_MS / 2;
    c.puts().onPut = () => { c.clock.t += upload; }; // the PUT itself takes half the window
    await c.submit();
    c.puts().onPut = null;
    // Measured from the end of the PUT this is 1 ms inside the window; from the start of the
    // submit it would be well past it.
    c.clock.t += SENT_UPLOAD_REUSE_MS - 1;
    await c.submit();
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
    assert.equal(c.seen.presigns, 1);
    assert.equal(c.puts().list.length, 1);
  });
});

test('a failed upload (PUT) keeps nothing: the next try presigns and uploads again', async () => {
  await withForm({ jobsReplies: ['ok'] }, async (c) => {
    await c.pick();
    c.puts().failNext = true;
    await c.submit();
    assert.equal(c.seen.jobs.length, 0, 'no job POST after a failed upload');
    await c.submit();
    assert.equal(c.seen.presigns, 2);
    assert.deepEqual(jobIds(c.seen), [id(2)]);
  });
});

test('production clock (deps.now not injected): Try again still reuses the jobId', async () => {
  await withForm({ jobsReplies: ['lost', 'ok'], injectNow: false }, async (c) => {
    await c.pick();
    await c.submit();
    await c.submit();
    assert.equal(c.seen.presigns, 1);
    assert.deepEqual(jobIds(c.seen), [id(1), id(1)]);
  });
});

// Uploads recover: a retry can take a fresh permission, so a NEW jobId and key (lib/upload-client.ts).
test('the job is started with the jobId and key of the try that succeeded, and Try again reuses them', async () => {
  await withForm({ jobsReplies: ['lost', 'ok'] }, async (c) => {
    await c.pick();
    c.puts().script = async ({ refresh }) => { await refresh(); return refresh(); };
    await c.submit();
    await c.submit();
    assert.equal(c.seen.presigns, 3);
    assert.equal(c.puts().list.length, 1, 'Try again must not send the file again');
    assert.deepEqual(jobIds(c.seen), [id(3), id(3)]);
    assert.deepEqual(keys(c.seen), [`${id(3)}/_input.mp3`, `${id(3)}/_input.mp3`]);
    assert.deepEqual(c.seen.assigned, [`/jobs/${id(3)}`]);
  });
});

test('while waiting to retry the form says so in plain words, then shows progress again', async () => {
  await withForm({ jobsReplies: ['ok'] }, async (c) => {
    await c.pick();
    let go;
    let hooks;
    c.puts().script = async (a) => { hooks = a.hooks; hooks.onProgress(40); hooks.onRetrying(); await new Promise((r) => { go = r; }); return a.first; };
    await c.submit();
    assert.equal(c.cta(), 'Trying again\u2026');
    assert.equal(document.querySelector('[data-stage="sending"]').className, 'is-now', 'sending is still the step shown');
    assert.equal(c.msg(), 'The upload was interrupted. We\u2019re trying again. Keep this tab open.');
    await c.act(async () => hooks.onProgress(7));
    assert.equal(c.cta(), 'Sending file\u2026 7%');
    go();
    await c.settle();
    assert.deepEqual(jobIds(c.seen), [id(1)]);
  });
});

/** Run one refresh and hand back what it threw, rethrowing it as the real client does. */
const refreshOnce = (c) => {
  const got = {};
  c.puts().script = async ({ refresh }) => { try { return await refresh(); } catch (e) { got.e = e; throw e; } };
  return got;
};

test('a refresh refused with 402 is final and shows that answer', async () => {
  const e402 = { status: 402, body: { error_code: 'CREDIT_BALANCE_INSUFFICIENT', message: 'You have used your songs.' } };
  await withForm({ jobsReplies: [], presignReplies: ['ok', e402] }, async (c) => {
    await c.pick();
    const got = refreshOnce(c);
    await c.submit();
    assert.equal(got.e.retriable, false);
    assert.match(c.msg(), /couldn\u2019t start that song\. You have used your songs\./);
    assert.doesNotMatch(c.cta(), /Try again/);
    assert.equal(c.seen.jobs.length, 0);
  });
});

test('a refresh refused with 401 shows the sign-in prompt', async () => {
  await withForm({ jobsReplies: [], presignReplies: ['ok', { status: 401, body: { error_code: 'AUTH_REQUIRED' } }] }, async (c) => {
    await c.pick();
    const got = refreshOnce(c);
    await c.submit();
    assert.ok(!got.e.retriable);
    assert.ok(c.signIn());
  });
});

for (const [name, reply, status, message] of [
  ['a lost request', 'lost', 0, 'We couldn\u2019t reach stem-loops. Check your connection and try again.'],
  ['an answer cut off half way', { status: 200, body: '{"jobId":"0' }, 0, 'We couldn\u2019t reach stem-loops. Check your connection and try again.'],
  ['429', { status: 429, body: { message: 'Too many tries.' } }, 429, 'Too many tries.'],
  ['503', { status: 503, body: { message: 'We are full.' } }, 503, 'We are full.'],
  ['500', { status: 500, body: { message: 'Our end.' } }, 500, 'Our end.'],
]) {
  test(`a refresh that fails for now (${name}) is marked retriable; as the last try it says the upload did not finish`, async () => {
    await withForm({ jobsReplies: [], presignReplies: ['ok', reply] }, async (c) => {
      await c.pick();
      const got = refreshOnce(c);
      await c.submit();
      assert.equal(got.e.retriable, true);
      assert.equal(got.e.status, status);
      assert.equal(c.msg().trim(), `The upload didn\u2019t finish. ${message}`);
      assert.match(c.cta(), /Try again/);
    });
  });
}

test('a refresh refused with 400 or 403 is not retriable', async () => {
  for (const status of [400, 403]) {
    await withForm({ jobsReplies: [], presignReplies: ['ok', { status, body: { message: 'No.' } }] }, async (c) => {
      await c.pick();
      const got = refreshOnce(c);
      await c.submit();
      assert.equal(got.e.retriable, false);
    });
  }
});

test('a permission refresh refused by our own API: a gateway error may be asked again, a 403 may not', async () => {
  const got = [];
  const presignReplies = ['ok', { status: 502, body: '' }, { status: 504, body: '' }, { status: 403, body: { error_code: 'BAD_ORIGIN', message: 'x' } }];
  await withForm({ jobsReplies: ['ok'], presignReplies }, async (c) => {
    c.puts().script = async ({ first, refresh }) => {
      for (let i = 0; i < 3; i++) await refresh().catch((e) => got.push(e.retriable));
      return first;
    };
    await c.pick();
    await c.submit();
    assert.deepEqual(got, [true, true, false]);
  });
});

test('a final refusal of a permission refresh is shown as a refused start, not as a failed upload', async () => {
  const presignReplies = ['ok', { status: 403, body: { error_code: 'BAD_ORIGIN', message: 'Refused here.' } }];
  await withForm({ jobsReplies: [], presignReplies }, async (c) => {
    c.puts().script = async ({ refresh }) => refresh();
    await c.pick();
    await c.submit();
    assert.match(document.body.textContent, /We couldn\u2019t start that song\./);
    assert.doesNotMatch(document.body.textContent, /The upload didn\u2019t finish\./);
    assert.equal(c.seen.jobs.length, 0);
  });
});
