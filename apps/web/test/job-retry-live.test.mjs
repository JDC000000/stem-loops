// Phase B B3 (#321): the failed box's retry EFFECTS, mounted with real React in happy-dom
// (helpers/dom.mjs) and a stubbed fetch: GET /api/jobs/:id/retry is asked for a signed-in link
// job, a RATE_LIMITED cooldown asks again when it ends (review R1 should-fix 4), and a 429 from
// POST keeps the button (C-1). The rendered states themselves are in job-retry-view.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
const cache = join(WEB, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'job-retry-live-'));
const put = (name, code) => {
  writeFileSync(join(dir, name), code);
  return './' + name;
};
const el = (name, testid) =>
  put(`${name}.mjs`, `import { createElement } from 'react';
   export function ${name}() { return createElement('div', { 'data-testid': '${testid}' }); }
   export default ${name};`);
// #778 review round 1: the poll is 2 s in the app; 0.5 s here so a processing job flips to
// failed BEFORE the 1.5 s test cap of the processing phase's read (see the cap-leak test).
const POLL_SRC = 'POLL_MS = 2000';
const pollSrc = toJs(read('src/lib/job-poll.ts'));
if (!pollSrc.includes(POLL_SRC)) throw new Error(`job-poll no longer has "${POLL_SRC}": update this harness`);
const pollJs = pollSrc.replace(POLL_SRC, 'POLL_MS = 500');
// 30B package E: the real song-name and progress helpers (pure), and a WaitDemo stub.
const songTitleMod = put('song-title.mjs', toJs(read('src/lib/song-title.ts')));
const jobProgressLibMod = put('job-progress-lib.mjs', toJs(read('src/lib/job-progress.ts')));
const waitDemoMod = put(
  'WaitDemo.mjs',
  `import { createElement } from 'react';
   // WaitDemo stub (30B package E): its last props are kept for a test to read and drive; the card shows only when offered.
   export const seen = { props: null };
   export function WaitDemo(props) {
     seen.props = props;
     return props.offer ? createElement('div', { 'data-testid': 'wait-demo', 'data-state': props.state.kind, 'data-song': props.songName }) : null;
   }`,
);
const js = toJs(read('src/app/jobs/[id]/JobView.tsx'))
  .replace(/from ['"]@\/components\/play\/WaitDemo['"]/g, `from '${waitDemoMod}'`)
  .replace(/from ['"]@\/lib\/job-progress['"]/g, `from '${jobProgressLibMod}'`)
  .replace(/from ['"]@\/lib\/song-title['"]/g, `from '${songTitleMod}'`)
  .replace(/from ['"]@\/components\/play\/Player['"]/g, `from '${el('Player', 'player')}'`)
  .replace(/from ['"]@\/components\/JobProgress['"]/g, `from '${el('JobProgress', 'job-progress')}'`)
  .replace(/from ['"]next\/link['"]/g, `from '${put('next-link.mjs', `import { createElement } from 'react';
    export default function Link({ href, children, ...rest }) { return createElement('a', { href: String(href), ...rest }, children); }`)}'`)
  .replace(/from ['"]@\/lib\/play\/early-manifest['"]/g, `from '${put('early-manifest.mjs', toJs(read('src/lib/play/early-manifest.ts')))}'`)
  .replace(/from ['"]@\/lib\/retention['"]/g, `from '${put('retention.mjs', `export const isDemoRow = () => false;`)}'`)
  .replace(/from ['"]@\/lib\/job-poll['"]/g, `from '${put('job-poll.mjs', pollJs)}'`)
  .replace(/from ['"]@\/lib\/error-copy['"]/g, `from '${put('error-copy.mjs', toJs(read('src/lib/error-copy.ts')))}'`)
  .replace(/from ['"]@\/lib\/use-page-title['"]/g, `from '${put('use-page-title.mjs', toJs(read('src/lib/use-page-title.ts')))}'`)
  .replace(/from ['"]@\/lib\/input-trim['"]/g, `from '${put('input-trim.mjs', toJs(read('src/lib/input-trim.ts')))}'`)
  .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${put('job-label.mjs', toJs(read('src/lib/job-label.ts')))}'`)
  .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${put('job-retry-info.mjs', toJs(read('src/lib/job-retry-info.ts')))}'`)
  .replace(/from ['"]@\/components\/ProcessingHeading['"]/g, `from '${el('ProcessingHeading', 'heading')}'`)
  .replace(/from ['"]@\/lib\/demo-catalog['"]/g, `from '${put('demo-catalog.mjs', toJs(read('src/lib/demo-catalog.ts')))}'`);
// #778: the hung-read cap is 15 s in the app; 1.5 s here so a test can wait it out.
const CAP_SRC = 'RETRY_INFO_PENDING_CAP_MS = 15_000';
if (!js.includes(CAP_SRC)) throw new Error(`JobView no longer has "${CAP_SRC}": update this harness`);
writeFileSync(join(dir, 'JobView.mjs'), js.replace(CAP_SRC, 'RETRY_INFO_PENDING_CAP_MS = 1_500'));

const React = (await import('react')).default;
const JobViewMod = await import(pathToFileURL(join(dir, 'JobView.mjs')).href);
const JobView = JobViewMod.default;
// #966 R1: a /retry answer this slow (plus a margin) must still be kept; the app has no per-try
// limit, this is only how long the test's slow answer takes.
const TRY_MS = 160;

const ID = '22222222-2222-4222-8222-222222222222';
const JOB = {
  id: ID, status: 'failed', input_kind: 'youtube', youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  original_filename: null, error_code: 'FETCH_PROXY_FAILED', error_message_user: 'Something went wrong on our end.',
  updated_at: new Date().toISOString(), events: [], loops: [], expires_at: null,
};
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => new Date().toUTCString() }, json: async () => body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Installed once, outside withDom (whose teardown refuses a changed globalThis.fetch).
let current = { serve: () => res(500, {}), calls: [] };
globalThis.fetch = async (url, init = {}) => {
  current.calls.push(`${init.method ?? 'GET'} ${url}`);
  return current.serve(String(url), init.method ?? 'GET');
};

async function mount(dom, serve) {
  const calls = [];
  current = { serve, calls };
  await dom.mount(React.createElement(JobView, { id: ID }));
  return calls;
}
async function waitFor(dom, sel, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (dom.find(sel)) return dom.find(sel);
    await dom.act(() => sleep(50));
  }
  return null;
}

test('a cooldown answer re-checks when the cooldown ends, and the button then appears', async () => {
  await withDom(async (dom) => {
    let retryGets = 0;
    const calls = await mount(dom, (url) => {
      if (url.endsWith('/retry')) {
        retryGets += 1;
        return res(200, retryGets === 1 ? { action: 'cooldown', retry_after_s: 1, retry_of: null } : { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
      }
      return res(200, JOB);
    });
    assert.ok(await waitFor(dom, '[data-testid="job-retry-cooldown"]'), 'the cooldown state is shown first');
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
    assert.ok(await waitFor(dom, '[data-testid="job-retry"]', 5000), 'after the cooldown the box asked again and offers the retry');
    assert.equal(calls.filter((c) => c.endsWith('/retry')).length, 2);
  });
});

test('C-1: a 429 from POST shows the reason and keeps the button', async () => {
  await withDom(async (dom) => {
    await mount(dom, (url, method) => {
      if (url.endsWith('/retry') && method === 'POST') return res(429, { error_code: 'RATE_LIMITED', message: 'Slow down please.' });
      if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
      return res(200, JOB);
    });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    assert.ok(b);
    await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    const note = await waitFor(dom, '[data-testid="job-retry-note"]');
    assert.equal(note?.textContent, 'Slow down please.');
    assert.ok(dom.find('[data-testid="job-retry"]'), 'the button is still offered');
  });
});

test('a 429 RETRY_LIMIT hides the button and says the limit', async () => {
  await withDom(async (dom) => {
    await mount(dom, (url, method) => {
      if (url.endsWith('/retry') && method === 'POST') return res(429, { error_code: 'RETRY_LIMIT', message: 'limit' });
      if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 1, charge: 'free', retry_of: null });
      return res(200, JOB);
    });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.ok(await waitFor(dom, '[data-testid="job-retry-limit"]'));
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
  });
});

// Beta QA S1 (QW-1): "Try this song again" refused for quota used to read "We couldn't start that
// just now. Wait a moment and try again." The reason is shown, and the button goes (a 402 cannot
// pass by pressing again); "Start a new song" stays.
const QUOTA_SENTENCE = "You've used all your free songs this month. Your allowance resets at the start of next month.";
for (const [name, body] of [
  ['with the server sentence', { error: 'monthly quota reached', code: 'quota_exceeded', resets_at: '', error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED', message: QUOTA_SENTENCE }],
  ['from an older server (code only)', { error: 'monthly quota reached', code: 'quota_exceeded', resets_at: '' }],
]) {
  test(`S1: a 402 quota refusal on retry ${name} shows the quota reason and hides the button`, async () => {
    await withDom(async (dom) => {
      await mount(dom, (url, method) => {
        if (url.endsWith('/retry') && method === 'POST') return res(402, body);
        if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 2, charge: 'charged', retry_of: null });
        return res(200, JOB);
      });
      const b = await waitFor(dom, '[data-testid="job-retry"]');
      await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      const note = await waitFor(dom, '[data-testid="job-retry-note"]');
      assert.equal(note?.textContent, QUOTA_SENTENCE);
      assert.equal(dom.find('[data-testid="job-retry"]'), null, 'no retry button for a 402');
      assert.ok([...dom.window.document.querySelectorAll('a')].some((a) => a.textContent === 'Start a new song'));
    });
  });
}

test('S2: a burst 429 with no message (older server) gets the per-client sentence, button kept', async () => {
  await withDom(async (dom) => {
    await mount(dom, (url, method) => {
      if (url.endsWith('/retry') && method === 'POST') return res(429, { error: 'too many requests', code: 'rate_limit_burst', retry_after_s: 60 });
      if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
      return res(200, JOB);
    });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    const note = await waitFor(dom, '[data-testid="job-retry-note"]');
    assert.equal(note?.textContent, "You're adding songs too fast. Wait a minute, then try again.");
    assert.ok(dom.find('[data-testid="job-retry"]'));
  });
});

// #778 (remaining part): while processing, GET /retry answers `none`. When the job flips to
// failed, that stale `none` used to stay until the new read answered, so "Start a new song" was
// the primary fill for a moment and then "Try this song again" took its place.
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const startLinkIn = (root) =>
  [...root.querySelectorAll('a')].filter((a) => a.textContent === 'Start a new song');
/**
 * Every "Start a new song" box action that was ever on the page, even for one commit. The
 * observer's callback runs after React's whole flush, so a link added and removed within it is
 * gone from its added parent by then: the REMOVED nodes (which keep their subtree) catch it.
 */
function watchStartLinks(dom) {
  const seen = [];
  const mo = new dom.window.MutationObserver((records) => {
    for (const r of records) {
      for (const n of [...r.addedNodes, ...r.removedNodes]) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'A' && n.textContent === 'Start a new song') seen.push(n.className);
        seen.push(...startLinkIn(n).map((a) => a.className));
      }
    }
  });
  mo.observe(dom.window.document.body, { childList: true, subtree: true });
  return { seen, stop: () => mo.disconnect() };
}
const PROCESSING = { ...JOB, status: 'separating', error_code: null, error_message_user: null };

test('#778: processing → failed: no action shows until the failed job\'s retry facts arrive, then the retry', async () => {
  await withDom(async (dom) => {
    let polls = 0;
    let retryGets = 0;
    const held = deferred();
    const watch = watchStartLinks(dom);
    await mount(dom, (url) => {
      if (url.endsWith('/retry')) {
        retryGets += 1;
        // While processing the route says none (not failed); the failed job's read is held.
        return retryGets === 1 ? res(200, { action: 'none', retry_of: null }) : held.promise;
      }
      polls += 1;
      return res(200, polls === 1 ? { ...PROCESSING, updated_at: new Date().toISOString() } : { ...JOB, updated_at: new Date().toISOString() });
    });
    assert.ok(await waitFor(dom, '[data-testid="job-progress"]'), 'processing first');
    assert.ok(await waitFor(dom, '[data-testid="job-failed"]', 6000), 'then failed');
    const box = dom.find('[data-testid="job-failed"]');
    assert.ok(dom.find('[data-testid="job-retry-pending"]'), 'waiting for the retry facts');
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
    assert.deepEqual(startLinkIn(box), [], 'no Start a new song while the facts are pending');
    assert.deepEqual(watch.seen, [], 'Start a new song was never on the page, not even for one commit');
    assert.equal(retryGets, 2, 'the failed job asked again');
    await dom.act(async () => { held.resolve(res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null })); await sleep(0); });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    assert.ok(b, 'the retry appears once the answer arrives');
    assert.equal(b.className, 'jp-primary');
    assert.equal(dom.find('[data-testid="job-retry-pending"]'), null);
    watch.stop();
    assert.deepEqual(watch.seen, ['jp-back'], 'Start a new song only ever appeared below the retry, as the secondary link');
  });
});

test('#778: a failed job whose retry read says 404 ends the wait with "Start a new song" as the primary', async () => {
  await withDom(async (dom) => {
    await mount(dom, (url) => (url.endsWith('/retry') ? res(404, {}) : res(200, JOB)));
    assert.ok(await waitFor(dom, '[data-testid="job-failed"] a.jp-primary'));
    const box = dom.find('[data-testid="job-failed"]');
    assert.deepEqual(startLinkIn(box).map((a) => a.className), ['jp-primary']);
    assert.equal(dom.find('[data-testid="job-retry-pending"]'), null);
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
  });
});

test('#778: a retry read that never answers stops hiding the actions after the cap', async () => {
  await withDom(async (dom) => {
    const t0 = Date.now();
    await mount(dom, (url) => (url.endsWith('/retry') ? new Promise(() => {}) : res(200, JOB)));
    assert.ok(await waitFor(dom, '[data-testid="job-retry-pending"]'), 'pending first');
    assert.ok(await waitFor(dom, '[data-testid="job-failed"] a.jp-primary', 5000), 'Start a new song after the cap');
    assert.ok(Date.now() - t0 >= 1400, 'not before the cap');
    assert.equal(dom.find('[data-testid="job-retry-pending"]'), null);
  });
});

test('#778: the cap only ends a PENDING wait: a cooldown re-check that hangs keeps the cooldown answer', async () => {
  await withDom(async (dom) => {
    let retryGets = 0;
    await mount(dom, (url) => {
      if (url.endsWith('/retry')) {
        retryGets += 1;
        return retryGets === 1 ? res(200, { action: 'cooldown', retry_after_s: 1, retry_of: null }) : new Promise(() => {});
      }
      return res(200, JOB);
    });
    assert.ok(await waitFor(dom, '[data-testid="job-retry-cooldown"]'));
    const end = Date.now() + 4000;
    while (retryGets < 2 && Date.now() < end) await dom.act(() => sleep(50));
    assert.equal(retryGets, 2, 'the cooldown re-check was sent');
    await dom.act(() => sleep(2200)); // past the 1.5 s test cap
    assert.ok(dom.find('[data-testid="job-retry-cooldown"]'), 'the cooldown answer is still shown');
    assert.equal(dom.find('[data-testid="job-retry-pending"]'), null);
  });
});

// #912: with no per-try limit a read can still answer after the cap. That late `eligible` must
// not put "Try this song again" in the place of "Start a new song" (the #778 swap after a 15 s hang).
test('#912: a late eligible answer after the cap leaves "Start a new song" as the primary', async () => {
  await withDom(async (dom) => {
    const held = deferred();
    const watch = watchStartLinks(dom);
    await mount(dom, (url) => (url.endsWith('/retry') ? held.promise : res(200, JOB)));
    assert.ok(await waitFor(dom, '[data-testid="job-retry-pending"]'), 'pending first');
    const start = await waitFor(dom, '[data-testid="job-failed"] a.jp-primary', 5000);
    assert.equal(start?.textContent, 'Start a new song', 'the cap put Start a new song up');
    await dom.act(async () => { held.resolve(res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null })); await sleep(0); });
    await dom.act(() => sleep(300));
    assert.equal(dom.find('[data-testid="job-retry"]'), null, 'no "Try this song again" swapped in after the cap');
    assert.deepEqual(startLinkIn(dom.find('[data-testid="job-failed"]')).map((a) => a.className), ['jp-primary'], 'Start a new song is still the primary');
    watch.stop();
    assert.ok(!watch.seen.includes('jp-back'), 'Start a new song was never moved down to the secondary place');
  });
});

test('#966 R1: a /retry slower than the per-try limit but well under the cap still offers "Try this song again"', async () => {
  await withDom(async (dom) => {
    const slowMs = TRY_MS + 150;
    assert.ok(slowMs < JobViewMod.RETRY_INFO_PENDING_CAP_MS / 2);
    await mount(dom, async (url) => {
      if (!url.endsWith('/retry')) return res(200, JOB);
      await sleep(slowMs);
      return res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
    });
    assert.ok(await waitFor(dom, '[data-testid="job-retry"]', 3000), 'a healthy answer after ' + slowMs + ' ms was thrown away');
  });
});

// Review round 1 (27B, sonnet B1 / fable B1): the processing phase's effect starts a cap timer
// too. Its cleanup must cancel it at the flip; otherwise it fires ~1 s into the failed phase's
// wait and puts "Start a new song" up as the primary while the failed job's read is still out,
// and "Try this song again" would replace it when the read answers: the #778 flash again.
test('#778: the processing phase\'s cap is cancelled at the flip, so it cannot end the failed job\'s wait early', async () => {
  await withDom(async (dom) => {
    let polls = 0;
    let flipAt = 0;
    const startsAt = [];
    const mo = new dom.window.MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if ((n.tagName === 'A' && n.textContent === 'Start a new song') || startLinkIn(n).length) startsAt.push(Date.now());
        }
      }
    });
    mo.observe(dom.window.document.body, { childList: true, subtree: true });
    await mount(dom, (url) => {
      // Both reads hang: the processing phase's (so it never clears its own cap) and the failed job's.
      if (url.endsWith('/retry')) return new Promise(() => {});
      polls += 1;
      if (polls === 1) return res(200, { ...PROCESSING, updated_at: new Date().toISOString() });
      if (!flipAt) flipAt = Date.now();
      return res(200, { ...JOB, updated_at: new Date().toISOString() });
    });
    assert.ok(await waitFor(dom, '[data-testid="job-failed"]', 3000), 'flipped to failed');
    assert.ok(flipAt > 0);
    assert.ok(dom.find('[data-testid="job-retry-pending"]'), 'waiting for the failed job\'s facts');
    // Past the processing phase's cap (about flip + 1.0 s), before the failed phase's (flip + 1.5 s).
    while (Date.now() < flipAt + 1250) await dom.act(() => sleep(25));
    assert.ok(dom.find('[data-testid="job-retry-pending"]'), 'still waiting after the old phase\'s cap time');
    assert.deepEqual(startLinkIn(dom.find('[data-testid="job-failed"]')), [], 'no Start a new song yet');
    assert.deepEqual(startsAt, [], 'Start a new song was never on the page before the failed phase\'s own cap');
    // The failed phase's own cap still ends the wait.
    assert.ok(await waitFor(dom, '[data-testid="job-failed"] a.jp-primary', 3000), 'Start a new song after the failed phase\'s cap');
    mo.disconnect();
    assert.ok(startsAt[0] - flipAt >= 1450, `Start a new song came ${startsAt[0] - flipAt} ms after the flip, before the failed phase's 1.5 s cap`);
    assert.equal(dom.find('[data-testid="job-retry-pending"]'), null);
  });
});

// Review round 1 (27B): the retry key holds the id too. If the same JobView is given another id
// (a client navigation that keeps the instance), the previous job's facts must not stay on the
// failed box: they would offer "Try this song again" for the new id on the old job's word.
test('#778: a new id on the same JobView drops the previous job\'s retry facts and waits for its own', async () => {
  await withDom(async (dom) => {
    const ID2 = '33333333-3333-4333-8333-333333333333';
    const held = deferred();
    current = {
      calls: [],
      serve: (url) => {
        if (url.endsWith(`/${ID}/retry`)) return res(200, { action: 'eligible', retries_left: 2, charge: 'free', retry_of: null });
        if (url.endsWith(`/${ID2}/retry`)) return held.promise;
        if (url.includes(ID2)) return res(200, { ...JOB, id: ID2, updated_at: new Date().toISOString() });
        return res(200, { ...JOB, updated_at: new Date().toISOString() });
      },
    };
    const host = await dom.mount(React.createElement(JobView, { id: ID }));
    assert.ok(await waitFor(dom, '[data-testid="job-retry"]'), 'the first job offers its retry');
    await dom.rerender(host, React.createElement(JobView, { id: ID2 }));
    assert.ok(dom.find('[data-testid="job-retry-pending"]'), 'the new id waits for its own facts');
    assert.equal(dom.find('[data-testid="job-retry"]'), null, 'no retry offered on the previous job\'s facts');
    await dom.act(() => sleep(100));
    assert.ok(current.calls.some((c) => c === `GET /api/jobs/${ID2}/retry`), 'the new id asked for its facts');
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
    await dom.act(async () => { held.resolve(res(200, { action: 'eligible', retries_left: 1, charge: 'free', retry_of: null })); await sleep(0); });
    assert.ok(await waitFor(dom, '[data-testid="job-retry"]'), 'then the new id\'s own answer');
  });
});

test('30B: a used-up trial does not say the month is used up: "Try another link" stays', async () => {
  await withDom(async (dom) => {
    const options = { upload_helps: false, upload: 'none', credits: 0, links: 'ok', resets_at: null, paid: false, can_buy: false };
    await mount(dom, (url, method) => {
      if (url.endsWith('/retry') && method === 'POST') return res(402, { error_code: 'TRIAL_EXHAUSTED', message: 'Your trial songs are used up.' });
      if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 1, charge: 'charged', retry_of: null, options });
      return res(200, JOB);
    });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await waitFor(dom, '[data-testid="job-retry-note"]');
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
    assert.ok(dom.find('[data-testid="job-another-link"]'));
  });
});

test('30B: a 402 also takes "Try another link" away: the songs ran out since the facts were read', async () => {
  await withDom(async (dom) => {
    const options = { upload_helps: false, upload: 'none', credits: 0, links: 'ok', resets_at: null, paid: false, can_buy: false };
    await mount(dom, (url, method) => {
      if (url.endsWith('/retry') && method === 'POST') return res(402, { code: 'quota_exceeded', message: "You've used all your free songs this month." });
      if (url.endsWith('/retry')) return res(200, { action: 'eligible', retries_left: 1, charge: 'free', retry_of: null, options });
      return res(200, JOB);
    });
    const b = await waitFor(dom, '[data-testid="job-retry"]');
    // 30B R2: with "Try this song again" on screen there is no "Try another link" (one step); with no
    // upload either, the box's quiet second step is "Go to your songs", so the page adds no other (29B).
    assert.equal(dom.find('[data-testid="job-another-link"]'), null, 'setup: one step beside the retry');
    assert.equal(dom.find('[data-testid="job-go-to-songs"]')?.className, 'jp-back', 'setup: the library is the quiet step');
    await dom.act(async () => { b.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    assert.equal((await waitFor(dom, '[data-testid="job-go-to-songs"].jp-primary'))?.textContent, 'Go to your songs');
    assert.equal(dom.find('[data-testid="job-another-link"]'), null);
    assert.equal(dom.find('[data-testid="job-failed-songs"]'), null, 'two links to the library');
    assert.equal(dom.find('[data-testid="job-retry"]'), null);
  });
});
