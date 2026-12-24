/**
 * /loops (Story 6) — the real LoopsView, mounted in happy-dom and CLICKED.
 *
 * What is real: LoopsView itself, lib/loops/availability.ts and lib/retention.ts
 * (the 24-hour window and its copy). What is replaced, at the import seam:
 *   - <LoopResults>, by a recorder. It has its own mounted suite
 *     (test/loops-results-on-demand.test.mjs), including the disabled-after-24h
 *     gates; here the question is only whether THIS page mounts it, for which
 *     job, and with which `closed` reason.
 *   - lib/history, by a stub. The page's real reads go through `deps.listSongs`
 *     anyway; the stub only stops the module's `@/` import from failing to load.
 * Every outside-world call (job fetch, stems state, address bar, clock) goes
 * through `deps` and is COUNTED, so "nothing is fetched until a song is picked"
 * and "an old song is closed without a request" are read off counters, before
 * and after, not inferred.
 *
 * What this harness cannot see: layout and paint (helpers/dom.mjs header). The
 * phone-width screenshots in docs/design/screens-2026-11-14/loops/ are the
 * geometry evidence, and nothing here gates them.
 */

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { withDom, setNativeValue } from './helpers/dom.mjs';
import { withTZ } from './helpers/with-tz.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
// The LoopResults recorder writes here. Created at module scope, OUTSIDE any
// withDom(), so the harness's global-pollution check does not see it appear.
globalThis.__loopResultsMounts = [];
const real = (p) => pathToFileURL(join(WEB, p)).href;
async function loadLoopsModule() {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'loops-view-'));
  const stub = (name, src) => {
    const f = join(outDir, `${name}.mjs`);
    writeFileSync(f, src);
    return pathToFileURL(f).href;
  };
  const resultsUrl = stub(
    'loop-results',
    `import { jsx } from 'react/jsx-runtime';
     export function LoopResults(props) {
       globalThis.__loopResultsMounts.push(props);
       return jsx('div', {
         'data-testid': 'loop-results',
         'data-job': props.job.id,
         'data-closed': String(props.closed ?? ''),
       });
     }`,
  );
  const historyUrl = stub('history', `export const getStoredHistoryEntries = () => [];`);
  // 29C loops redesign: the loop-pack picture is markup only; stubbed so the loader stays TS-only.
  const previewUrl = stub('loop-pack-preview', `import { jsx } from 'react/jsx-runtime';
    export default function LoopPackPreview() { return jsx('figure', { 'data-testid': 'lp-preview' }); }`);

  const js = ts
    .transpileModule(readFileSync(join(WEB, 'src/app/loops/LoopsView.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${resultsUrl}'`)
    .replace(/from ['"]@\/lib\/history['"]/g, `from '${historyUrl}'`)
    .replace(/from ['"]@\/components\/loops\/LoopPackPreview['"]/g, `from '${previewUrl}'`)
    .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${real('src/lib/job-retry-info.ts')}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${real('src/lib/play/notation.ts')}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${real('src/lib/retention.ts')}'`)
    // DB-17: LoopsView no longer reads the switch itself (a client component cannot read the
    // server environment); the page passes it as the `chordsShown` prop (A4). Kept as a mapping
    // so an import creeping back is still resolved to the REAL switch.
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${real('src/lib/chords-claim.ts')}'`)
    .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${real('src/lib/job-label.ts')}'`)
    .replace(/from ['"]@\/lib\/loops\/availability['"]/g, `from '${real('src/lib/loops/availability.ts')}'`);
  // Guard: an import this loader does not know about would fail to resolve and
  // the suite would die before saying why. Name it instead.
  const unknown = [...js.matchAll(/from ['"](@\/[^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(unknown, [], `LoopsView imports ${unknown.join(', ')}, which this loader does not map`);
  const out = join(outDir, 'LoopsView.mjs');
  writeFileSync(out, js);
  return await import(pathToFileURL(out).href);
}
const loadLoopsView = async () => (await loadLoopsModule()).default;

// ── fixtures: literal times, never recomputed with the module's helpers ────
const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const FRESH = 'aaaaaaaa-1111-4111-8111-111111111111'; // started 2h ago
const OLD = 'bbbbbbbb-2222-4222-8222-222222222222'; // started 30h ago
const STRANGER = 'cccccccc-3333-4333-8333-333333333333'; // not in this browser's list

const loopRow = (id, cut) => ({ id, stem: 'drums', start_sec: 0, end_sec: 8, cut_at: cut ? 'x' : null });
const doneJob = (id, loops) => ({
  id,
  status: 'done',
  bpm: 120,
  musical_key: 'C major',
  original_filename: 'a-song.mp3',
  expires_at: '2026-11-15T10:00:00.000Z',
  loops,
});

function harness({ songs = [], jobs = {}, stems = 'ready' } = {}) {
  const calls = { fetchJob: [], fetchStemsState: [], setUrl: [] };
  const deps = {
    listSongs: () => songs,
    fetchJob: async (id) => {
      calls.fetchJob.push(id);
      return jobs[id] ?? { kind: 'not_found' };
    },
    fetchStemsState: async (id) => {
      calls.fetchStemsState.push(id);
      return stems;
    },
    setUrl: (id) => calls.setUrl.push(id),
    now: () => NOW,
  };
  return { calls, deps };
}

const SONGS = [
  { id: FRESH, at: NOW - 2 * HOUR },
  { id: OLD, at: NOW - 30 * HOUR },
];

async function settle(dom) {
  // fetchJob -> fetchStemsState -> setView: a few microtask turns.
  for (let i = 0; i < 5; i += 1) await dom.act(async () => {});
}

test('no songs on this browser: an empty state with a way to start one, and no request', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const empty = dom.find('[data-testid="lp-no-songs"]');
    assert.ok(empty, 'no empty state');
    assert.equal(empty.querySelector('a')?.getAttribute('href'), '/');
    assert.deepEqual(calls.fetchJob, []);
    assert.equal(dom.find('h1')?.textContent, 'Download loops');
  });
});

test('nothing is auto-selected: the list renders and no job is fetched until a song is picked', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job: doneJob(FRESH, [loopRow('a', false)]) } } });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const rows = dom.findAll('[data-testid="lp-song"]');
    assert.equal(rows.length, 2);
    assert.deepEqual(calls.fetchJob, [], 'a job was fetched before anyone picked one');
    assert.ok(!dom.find('[data-testid="lp-job"]'));
    // 29C: rows are links (aria-current on the open song), not toggle buttons.
    assert.ok(rows.every((r) => !r.hasAttribute('aria-current') && !r.hasAttribute('aria-pressed')));

    await dom.act(() => rows[0].click());
    await settle(dom);
    assert.deepEqual(calls.fetchJob, [FRESH]);
    assert.deepEqual(calls.setUrl, [FRESH], 'the address bar did not follow the pick');
    assert.equal(dom.findAll('[data-testid="lp-song"]')[0].getAttribute('aria-current'), 'true');
  });
});

// Jon, 2026-11-30: no per-song deletion countdown anywhere ("loops close in 22 hours" was one:
// the loops window closes when the song's audio is deleted). The row says open or closed only.
// D9 (audit #3): no running relative time on a song row, in any wording.
const NO_RUNNING_AGO = /\bsplit\b[^·]*\bago\b|\bago\b|just now/i;
// 29C: the row's state in plain words (LoopsView ROW_STATE_COPY). An open song not yet cut is
// "Ready to make loops"; a closed one "Expired"; a failed one "Didn’t finish".
const clockText = (row) => row.querySelector('[data-testid="lp-song-state"]')?.textContent;
const OPEN = 'Ready to make loops';
const CLOSED = 'Expired';
const FAILED = 'Didn’t finish';
const NO_COUNTDOWN = /close in|deleted|\bin \d[\d,]* (days?|hours?|minutes?)\b|in under a minute/i;

test('24h: the list marks a song older than 24 hours as closed and a fresh one open, with no time left shown', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const [fresh, old] = dom.findAll('[data-testid="lp-song"]');
    assert.equal(fresh.getAttribute('data-open'), 'true');
    assert.equal(clockText(fresh), OPEN);
    assert.doesNotMatch(fresh.textContent, NO_COUNTDOWN);
    assert.doesNotMatch(fresh.textContent, NO_RUNNING_AGO);
    assert.equal(old.getAttribute('data-open'), 'false');
    assert.equal(clockText(old), CLOSED);
    assert.doesNotMatch(old.textContent, NO_COUNTDOWN);
    assert.doesNotMatch(old.textContent, NO_RUNNING_AGO);
  });
});

test('24h: picking an old song shows Cut DISABLED with the plain reason, WITHOUT a request', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);

    assert.deepEqual(calls.fetchJob, [], 'an old song was fetched; the API can only answer 404');
    const closed = dom.find('[data-testid="lp-closed"]');
    assert.ok(closed, 'no closed state');
    assert.equal(closed.getAttribute('data-reason'), 'expired');
    // 29C (PA-5, CP-3): no dead Cut button. The primary is "Make this song again", then one sentence.
    assert.ok(!closed.querySelector('[data-testid="cut-loops"]'), 'a Make control is offered on a song past its window');
    const remake = closed.querySelector('[data-testid="remake-song"]');
    assert.equal(remake.textContent, 'Make this song again');
    assert.equal(remake.getAttribute('href'), '/');
    const why = dom.find('#lp-closed-why').textContent;
    assert.match(why, /time ran out/);
    assert.match(why, /counts as a new song/);
    assert.ok(!dom.find('[data-testid="loop-results"]'));
  });
});

test('a done job with uncut loops mounts LoopResults for THAT job, open, after one stems check', async () => {
  globalThis.__loopResultsMounts.length = 0;
  const LoopsView = await loadLoopsView();
  const job = doneJob(FRESH, [loopRow('a', false), loopRow('b', true)]);
  const { calls, deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job } } });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    const r = dom.find('[data-testid="loop-results"]');
    assert.ok(r, 'LoopResults not mounted');
    assert.equal(r.getAttribute('data-job'), FRESH);
    assert.equal(r.getAttribute('data-closed'), '');
    assert.deepEqual(calls.fetchStemsState, [FRESH]);
    const last = globalThis.__loopResultsMounts.at(-1);
    assert.equal(last.job.title, 'a-song.mp3', 'the zip is named after the song, as on the old job-page mount');
    assert.equal(dom.find('.lp-to-player')?.getAttribute('href'), `/jobs/${FRESH}`);
  });
});

test('a fully cut job costs no stems request', async () => {
  const LoopsView = await loadLoopsView();
  const job = doneJob(FRESH, [loopRow('a', true)]);
  const { calls, deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job } } });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    assert.ok(dom.find('[data-testid="loop-results"]'));
    assert.deepEqual(calls.fetchStemsState, []);
  });
});

test('Story 6.7: a job that kept no stems falls back to its loop view with Cut closed as no_stems', async () => {
  const LoopsView = await loadLoopsView();
  const job = doneJob(FRESH, [loopRow('a', false)]);
  const { deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job } }, stems: 'unavailable' });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    assert.equal(dom.find('[data-testid="loop-results"]')?.getAttribute('data-closed'), 'no_stems');
  });
});

test('a stems check that fails does NOT close the control (the server stays the authority)', async () => {
  const LoopsView = await loadLoopsView();
  const job = doneJob(FRESH, [loopRow('a', false)]);
  const { deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job } }, stems: null });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    assert.equal(dom.find('[data-testid="loop-results"]')?.getAttribute('data-closed'), '');
  });
});

test('a pasted link to a song this browser has never seen, answered 404, is closed as not_found', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const input = dom.find('#lp-paste-input');
    await dom.act(async () => {
      setNativeValue(input, `https://stem-loops.com/jobs/${STRANGER.toUpperCase()}`);
    });
    await dom.act(() =>
      dom.find('form.lp-paste').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })),
    );
    await settle(dom);
    assert.deepEqual(calls.fetchJob, [STRANGER], 'the pasted id was not lowercased or not used');
    assert.equal(dom.find('[data-testid="lp-closed"]')?.getAttribute('data-reason'), 'not_found');
    assert.ok(dom.find('[data-testid="remake-song"]'));
    assert.ok(!dom.find('[data-testid="cut-loops"]'));
    // 29C (CP-3): one short sentence. #357 still holds: it never says the song itself is deleted at 24 h.
    const closed = dom.find('[data-testid="lp-closed"]').textContent;
    assert.match(closed, /We couldn’t find this song: the link may be wrong, or the song was deleted\./);
    assert.doesNotMatch(closed, /songs are deleted 24 hours after they are split/);
    // A 404 may be a demo, unfinished, someone else's or mistyped song: no library promise.
    assert.doesNotMatch(closed, /library|title, BPM and key/i);
  });
});

test('a song in the list that the API no longer has is called expired, not "not found"', async () => {
  const LoopsView = await loadLoopsView();
  // In the list as 23h old (open by this browser's clock), but the server has swept it.
  const { deps } = harness({ songs: [{ id: FRESH, at: NOW - 23 * HOUR }] });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    assert.equal(dom.find('[data-testid="lp-closed"]')?.getAttribute('data-reason'), 'expired');
  });
});

test('pasting something that is not a song link says so and fetches nothing', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(async () => {
      setNativeValue(dom.find('#lp-paste-input'), 'https://youtube.com/watch?v=abc');
    });
    await dom.act(() =>
      dom.find('form.lp-paste').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })),
    );
    await settle(dom);
    assert.ok(dom.find('#lp-paste-error'), 'no error for a non-song link');
    assert.equal(dom.find('#lp-paste-input').getAttribute('aria-invalid'), 'true');
    assert.deepEqual(calls.fetchJob, []);
  });
});

test('a job still processing, one that failed, and one with no loops each say so, without LoopResults', async () => {
  const LoopsView = await loadLoopsView();
  for (const [job, expect] of [
    [{ ...doneJob(FRESH, []), status: 'separating' }, /Still splitting this song/],
    [{ ...doneJob(FRESH, []), status: 'failed' }, /didn’t finish splitting/],
    [doneJob(FRESH, []), /no steady beat/],
  ]) {
    const { deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job } } });
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
      await settle(dom);
      assert.match(dom.find('[data-testid="lp-job"]').textContent, expect, job.status);
      assert.ok(!dom.find('[data-testid="loop-results"]'), job.status);
    });
  }
});

test('a failed read offers Try again, and Try again really fetches again', async () => {
  const LoopsView = await loadLoopsView();
  const job = doneJob(FRESH, [loopRow('a', true)]);
  const { calls, deps } = harness({ songs: SONGS });
  let n = 0;
  deps.fetchJob = async (id) => {
    calls.fetchJob.push(id);
    n += 1;
    return n === 1 ? { kind: 'error' } : { kind: 'ok', job };
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    const alert = dom.find('.lp-error');
    assert.ok(alert, 'no error state');
    assert.match(alert.textContent, /on our end/);
    await dom.act(() => alert.querySelector('button').click());
    await settle(dom);
    assert.equal(calls.fetchJob.length, 2);
    assert.ok(dom.find('[data-testid="loop-results"]'));
  });
});

// ── Paid-plan library (Jon, 2026-11-15) ───────────────────────────────────
// Pro and Studio keep songs while subscribed + 30 days, so the loops window is per plan. The
// list merges this browser's history with GET /api/library (owner-scoped server-side); a
// library entry carries the SERVER's deadline, which is what decides open/closed.
const PAID_OLD = 'cccccccc-3333-4333-8333-333333333333'; // split 10 days ago, kept by the plan
const libraryDeps = (base, lib) => ({ ...base, listLibrary: async () => lib });

test('library: a subscriber\'s song older than 24 hours is listed OPEN, by the server deadline', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness({ songs: SONGS });
  const lib = {
    kind: 'ok',
    songs: [{ id: PAID_OLD, at: NOW - 10 * 24 * HOUR, expiresAtMs: NOW + 40 * 24 * HOUR, label: 'my-song.mp3' }],
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, lib) }));
    await settle(dom);
    const rows = dom.findAll('[data-testid="lp-song"]');
    assert.equal(rows.length, 3, 'library + browser entries, merged');
    const paid = rows.find((r) => r.textContent.includes('my-song.mp3'));
    assert.ok(paid, 'the library entry is labelled by its file name');
    assert.equal(paid.getAttribute('data-open'), 'true');
    assert.equal(clockText(paid), OPEN, 'a paid song 40 days from deletion says only "loops open"');
    assert.doesNotMatch(paid.textContent, NO_COUNTDOWN);
    // Free's browser-only old song keeps its 24-hour clock.
    // (the browser's own entries carry no label, so they read "Your song"; the closed one is the old one)
    const old = rows.find((r) => r.getAttribute('data-open') === 'false' && r.textContent.includes('Your song'));
    assert.equal(old.getAttribute('data-open'), 'false');
  });
});

test('library: picking a subscriber\'s old song FETCHES it (no 24 h short-circuit)', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({
    songs: [],
    jobs: { [PAID_OLD]: { kind: 'ok', job: { ...doneJob(PAID_OLD, [loopRow('a', false)]), expires_at: new Date(NOW + 40 * 24 * HOUR).toISOString() } } },
  });
  const lib = { kind: 'ok', songs: [{ id: PAID_OLD, at: NOW - 10 * 24 * HOUR, expiresAtMs: NOW + 40 * 24 * HOUR }] };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, lib) }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.deepEqual(calls.fetchJob, [PAID_OLD]);
    assert.ok(!dom.find('[data-testid="lp-closed"]'), 'a retained song must not be shown closed');
  });
});

test('library: when the library cannot be read, an old browser entry is asked of the server, not closed', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, { kind: 'error' }) }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);
    assert.deepEqual(calls.fetchJob, [OLD], 'the server decides when the 24 h clock may be a subscriber\'s');
  });
});

test('library: signed out behaves exactly as before (old browser song closed without a request)', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, { kind: 'signed_out' }) }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);
    assert.deepEqual(calls.fetchJob, []);
    assert.equal(dom.find('[data-testid="lp-closed"]')?.getAttribute('data-reason'), 'expired');
  });
});

// Design audit 2026-11-30, #15: the intro is ~40 words and states the retention rule once, with
// the "Download what you want to keep" data-safety line; the footer keeps only the rights line.
const INTRO_LEDE = 'Pick a song, choose the parts you want, and get one-bar WAV loops for your DAW.';
// 29C (CP-1): the retention rule is one quiet line under the list, not bold, not in the header.
const INTRO_NOTE =
  'Loops stay while your song does: 24 hours on Free, while you subscribe plus 30 days on Pro and Studio.';
const FOOT = 'Splitting a song does not change who owns it; see the terms.';

// #344: an anonymous job gets no library row, so no state may promise one; the copy is the
// same whatever the library read returned.
for (const [name, mk] of [
  ['signed in', (d) => libraryDeps(d, { kind: 'ok', songs: [] })],
  ['signed out', (d) => libraryDeps(d, { kind: 'signed_out' })],
  ['library unreadable', (d) => libraryDeps(d, { kind: 'error' })],
  ['no library dep', (d) => d],
]) {
  test(`copy (#15, #344): ${name}, a ~40-word intro with Free's exact 24 hours and "Download what you want to keep"`, async () => {
    const LoopsView = await loadLoopsView();
    const { deps } = harness();
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps: mk(deps) }));
      await settle(dom);
      const t = (sel) => dom.find(sel).textContent.replace(/\s+/g, ' ').trim();
      assert.equal(t('.lp-lede'), INTRO_LEDE);
      assert.equal(t('[data-testid="lp-window-note"]'), INTRO_NOTE);
      assert.equal(dom.find('[data-testid="lp-window-note"] strong'), null, 'the retention line is not bold');
      assert.equal(dom.findAll('.lp-head p').length, 1, 'one intro paragraph');
      // 26B (fable f15): the lede is shown too, not only present in the DOM.
      for (let el = dom.find('.lp-lede'); el; el = el.parentElement) {
        assert.equal(el.hidden, false, `<${el.tagName.toLowerCase()}> around the lede is hidden (${name})`);
        assert.doesNotMatch(el.getAttribute('style') ?? '', /display:\s*none|visibility:\s*hidden/);
        assert.notEqual(el.getAttribute('aria-hidden'), 'true');
      }
      // 26B (fable c9): the note is visible in every library state, not only present in the DOM.
      for (let el = dom.find('[data-testid="lp-window-note"]'); el; el = el.parentElement) {
        assert.equal(el.hidden, false, `<${el.tagName.toLowerCase()}> around the note is hidden (${name})`);
        assert.doesNotMatch(el.getAttribute('style') ?? '', /display:\s*none|visibility:\s*hidden/);
        assert.notEqual(el.getAttribute('aria-hidden'), 'true');
      }
      // 26B (fable c14): no stray copy paragraph directly under <main>, outside the header.
      assert.deepEqual([...dom.find('main.lp-wrap').children].filter((c) => c.tagName === 'P' && !c.classList.contains('lp-sr')).map((c) => c.textContent), []);
      assert.equal(t('.lp-foot'), FOOT);
      assert.equal(dom.find('.lp-foot a[href="/terms"]').textContent, 'terms');
      assert.doesNotMatch(t('.lp-foot') + t('.lp-head'), /song library|title, BPM and key|named by stem/);
    });
  });
}

// R2 (#609, V10): nothing is said between "Pick a song" and the songs. The picker section holds
// exactly the heading, the list (or the empty state) and the paste form, with no WAV or naming copy.
for (const [name, songs] of [['with songs', SONGS], ['no songs', []]]) {
  test(`R2 #609: the picker section (${name}) is the heading, the list and the paste form only`, async () => {
    const LoopsView = await loadLoopsView();
    const { deps } = harness({ songs });
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps }));
      await settle(dom);
      const sec = dom.find('section.lp-songs');
      const kids = [...sec.children].map((c) => c.tagName.toLowerCase() + (c.getAttribute('data-testid') ? `#${c.getAttribute('data-testid')}` : c.className ? `.${c.className}` : ''));
      // 29C: a hidden h2 names the list; the retention line and the "Have a song link?"
      // disclosure follow it. The empty state carries its own line, button and loop-pack picture.
      assert.deepEqual(kids, ['h2.lp-sr', songs.length ? 'ul#lp-song-list' : 'div#lp-no-songs', 'p#lp-window-note', 'details.lp-paste-box']);
      assert.equal(sec.querySelector('h2').textContent.trim(), 'Your songs');
      if (songs.length) assert.doesNotMatch(sec.textContent, /WAV|named by|24-bit|bars?\b/i);
    });
  });
}

// R1 (#609): the "Download what you want to keep" note stays on the page once a song is picked,
// which is when the user is about to download: a song with loops to cut, an all-cut song, and a
// closed (swept) song, both preselected and picked from the list.
for (const [name, opts, pick] of [
  ['ready, preselected', { songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job: doneJob(FRESH, [loopRow('a', false)]) } } }, null],
  ['all cut, preselected', { songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job: doneJob(FRESH, [loopRow('a', true)]) } } }, null],
  ['closed (swept), preselected', { songs: [{ id: FRESH, at: NOW - 23 * HOUR }] }, null],
  ['ready, picked from the list', { songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job: doneJob(FRESH, [loopRow('a', false)]) } } }, 0],
  ['old song, picked from the list', { songs: SONGS }, 1],
]) {
  test(`R1 #609: with a song open (${name}) the intro note is still on the page, exact`, async () => {
    const LoopsView = await loadLoopsView();
    const { deps } = harness(opts);
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps, initialJobId: pick === null ? FRESH : undefined }));
      await settle(dom);
      if (pick !== null) {
        await dom.act(() => dom.findAll('[data-testid="lp-song"]')[pick].click());
        await settle(dom);
      }
      assert.ok(dom.find('[data-testid="lp-closed"]') || dom.find('[data-testid="cut-loops"]') || dom.find('.lp-results, [data-testid="loop-results"]'), 'no song view opened');
      const note = dom.find('[data-testid="lp-window-note"]');
      assert.ok(note, 'the note left the page once a song was open');
      assert.equal(note.textContent.replace(/\s+/g, ' ').trim(), INTRO_NOTE);
      for (let el = note; el; el = el.parentElement) {
        assert.equal(el.hidden, false, `<${el.tagName.toLowerCase()}> around the note is hidden`);
        assert.doesNotMatch(el.getAttribute('style') ?? '', /display:\s*none|visibility:\s*hidden/);
        assert.notEqual(el.getAttribute('aria-hidden'), 'true');
      }
    });
  });
}

// DB-17 / QA C-12 review MF-2: the "no steady beat" note is a switched surface. Rendered, both ways,
// with the switch passed as the page passes it (app/loops/page.tsx: chordsShown={chordsLineShown()}).
for (const chordsOff of [false, true]) {
  test(`DB-17: a done job with no loops says the stems are in the player${chordsOff ? ', and no chords with the switch OFF' : ' and the chords too (switch ON)'}`, async () => {
    mkdirSync(join(WEB, 'node_modules/.cache'), { recursive: true });
    const LoopsView = await loadLoopsView();
    const { deps } = harness({ songs: SONGS, jobs: { [FRESH]: { kind: 'ok', job: doneJob(FRESH, []) } } });
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH, chordsShown: !chordsOff }));
      await settle(dom);
      const note = dom.find('[data-testid="lp-no-loops"]');
      assert.ok(note, 'no "no loops" note for a done job with no loops');
      const text = note.textContent.replace(/\s+/g, ' ');
      assert.match(text, /We found no steady beat in this song, so there are no bar-length loops to make\./);
      if (chordsOff) {
        assert.doesNotMatch(text, /chord/i, 'the switch is off but the note still claims chords');
        assert.match(text, /The stems are still in the player\./);
      } else {
        assert.match(text, /The stems and chords are still in the player\./);
      }
    });
  });
}

// R2 (PR #602): with no countdown, "loops open" is the only signal, so an idle page must flip it to
// "loops closed" at the deadline. One timer, to the next closing moment; a fake clock, no sleeps.
function timerDeps(base, clock) {
  const timers = [];
  const deps = {
    ...base,
    now: () => clock.ms,
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
  };
  const live = () => timers.filter((t) => t.live);
  return { deps, live };
}
const fire = async (dom, t) => {
  t.live = false;
  await dom.act(() => t.fn());
  await settle(dom);
};
const SOON = 'dddddddd-4444-4444-8444-444444444444'; // split 23h ago: closes 1h from NOW

test('idle page: "loops open" flips to "loops closed" at the closing moment, one timer at a time', async () => {
  const LoopsView = await loadLoopsView();
  const { deps: base } = harness();
  const clock = { ms: NOW };
  const songs = [
    // Labelled, and found by label: an unlabelled row's id slice is design-audit wording (#613).
    { id: FRESH, at: NOW - 2 * HOUR, label: `song ${FRESH}` }, // closes NOW + 22h
    { id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }, // closes NOW + 1h
    { id: OLD, at: NOW - 30 * HOUR, label: `song ${OLD}` }, // already closed: no timer for it
  ];
  const { deps, live } = timerDeps({ ...base, listSongs: () => songs }, clock);
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const row = (id) => dom.findAll('[data-testid="lp-song"]').find((r) => r.querySelector('.lp-song-id').textContent === `song ${id}`);
    assert.deepEqual(live().map((t) => t.ms), [HOUR], 'one timer, to the NEXT closing moment');
    assert.equal(clockText(row(SOON)), OPEN);

    // A timer that fires a millisecond early changes nothing and re-arms for that millisecond.
    clock.ms = NOW + HOUR - 1;
    await fire(dom, live()[0]);
    assert.equal(clockText(row(SOON)), OPEN);
    assert.deepEqual(live().map((t) => t.ms), [1]);

    clock.ms = NOW + HOUR;
    await fire(dom, live()[0]);
    assert.equal(clockText(row(SOON)), CLOSED, 'still "loops open" past the deadline');
    assert.equal(row(SOON).getAttribute('data-open'), 'false');
    assert.doesNotMatch(row(SOON).textContent, NO_COUNTDOWN);
    assert.equal(clockText(row(FRESH)), OPEN);
    assert.deepEqual(live().map((t) => t.ms), [21 * HOUR], 'then one timer to the next song');

    clock.ms = NOW + 22 * HOUR;
    await fire(dom, live()[0]);
    assert.equal(clockText(row(FRESH)), CLOSED);
    assert.deepEqual(live(), [], 'every song closed: no timer left');
  });
});

test('idle page with a song OPEN: the list still flips "loops open" to "loops closed" at the deadline', async () => {
  const LoopsView = await loadLoopsView();
  const { deps: base } = harness();
  const clock = { ms: NOW };
  const songs = [{ id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }]; // closes NOW + 1h
  const { deps, live } = timerDeps({ ...base, listSongs: () => songs }, clock);
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: SOON }));
    await settle(dom);
    const row = () => dom.find('[data-testid="lp-song"]');
    assert.equal(clockText(row()), OPEN);
    assert.deepEqual(live().map((t) => t.ms), [HOUR], 'a timer is armed even while a song is open');
    clock.ms = NOW + HOUR;
    await fire(dom, live()[0]);
    assert.equal(clockText(row()), CLOSED, 'the open pane left the list saying "loops open" past the deadline');
  });
});

// #821: the OPEN song's pane must turn Cut off at the same deadline the list flips, off the same
// idle timer (no second timer, no refetch). LoopResults is the recorder: `closed` is read off it.
const paneClosed = (dom) => dom.find('[data-testid="loop-results"]')?.getAttribute('data-closed');
const openPane = async ({ songs, stems = 'ready', lib = null }) => {
  const LoopsView = await loadLoopsView();
  const job = doneJob(SOON, [loopRow('a', false)]);
  const { calls, deps: base } = harness({ jobs: { [SOON]: { kind: 'ok', job } }, stems });
  const clock = { ms: NOW };
  const withLib = lib ? libraryDeps({ ...base, listSongs: () => songs }, lib) : { ...base, listSongs: () => songs };
  const { deps, live } = timerDeps(withLib, clock);
  return { LoopsView, calls, deps, live, clock };
};

test('#821 idle page with a song OPEN: its Cut turns off ("expired") at the deadline, not a millisecond before', async () => {
  const songs = [{ id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }]; // closes NOW + 1h
  const { LoopsView, calls, deps, live, clock } = await openPane({ songs });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: SOON }));
    await settle(dom);
    assert.equal(paneClosed(dom), '', 'the pane opened closed');
    assert.deepEqual(live().map((t) => t.ms), [HOUR]);

    clock.ms = NOW + HOUR - 1;
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), '', 'Cut turned off a millisecond early');

    clock.ms = NOW + HOUR;
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), 'expired', 'the open pane kept Cut live past its loops window');
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'ready', 'cut loops stay listed');
    assert.deepEqual(calls.fetchJob, [SOON], 'the deadline refetched the song');
    assert.deepEqual(live(), [], 'a second timer was armed');

  });
});

test('#821 a song with no stems that passes its deadline in the pane says "expired" (the stronger reason) from then', async () => {
  const songs = [{ id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }];
  const { LoopsView, deps, live, clock } = await openPane({ songs, stems: 'unavailable' });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: SOON }));
    await settle(dom);
    assert.equal(paneClosed(dom), 'no_stems');
    clock.ms = NOW + HOUR;
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), 'expired');
  });
});

test('#821 the pane follows the SERVER deadline of a library song, not 24 h from its split', async () => {
  // Another browser song closing at NOW + 1h gives the idle timer a render at split + 24 h.
  const songs = [{ id: FRESH, at: NOW - 23 * HOUR, label: `song ${FRESH}` }];
  const lib = { kind: 'ok', songs: [{ id: SOON, at: NOW - 23 * HOUR, expiresAtMs: NOW + 5 * HOUR, label: `song ${SOON}` }] };
  const { LoopsView, deps, live, clock } = await openPane({ songs, lib });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: SOON }));
    await settle(dom);
    assert.deepEqual(live().map((t) => t.ms), [HOUR]);
    clock.ms = NOW + HOUR; // past split + 24 h, before the server's deadline
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), '', 'a subscriber\'s song was closed at 24 h');
    assert.deepEqual(live().map((t) => t.ms), [4 * HOUR]);
    clock.ms = NOW + 5 * HOUR;
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), 'expired');
  });
});

test('#821 library unreadable: a browser-only song\'s 24 h clock does not close the open pane (the server decides)', async () => {
  const songs = [{ id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }];
  const { LoopsView, deps, live, clock } = await openPane({ songs, lib: { kind: 'error' } });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: SOON }));
    await settle(dom);
    assert.equal(paneClosed(dom), '');
    clock.ms = NOW + HOUR;
    await fire(dom, live()[0]);
    assert.equal(paneClosed(dom), '', 'an unauthoritative browser clock closed the pane');
  });
});

test('idle page: the timer is cancelled on unmount', async () => {
  const LoopsView = await loadLoopsView();
  const { deps: base } = harness({ songs: SONGS });
  const { deps, live } = timerDeps(base, { ms: NOW });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    assert.deepEqual(live().map((t) => t.ms), [22 * HOUR]);
    await dom.unmountAll();
    assert.deepEqual(live(), [], 'a timer outlived the page');
  });
});

test('idle page: a deadline past setTimeout\'s ceiling is reached in capped steps', async () => {
  const LoopsView = await loadLoopsView();
  const { deps: base } = harness();
  const lib = { kind: 'ok', songs: [{ id: PAID_OLD, at: NOW - 10 * 24 * HOUR, expiresAtMs: NOW + 40 * 24 * HOUR }] };
  const { deps, live } = timerDeps(libraryDeps(base, lib), { ms: NOW });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    // 40 days is past 2^31 - 1 ms; an uncapped setTimeout would fire at once, and keep firing.
    assert.deepEqual(live().map((t) => t.ms), [2 ** 31 - 1]);
  });
});

test('idle page: the production timer (no setTimer injected) is setTimeout, and its cancel clears it', async (t) => {
  const { scheduleTimer, MAX_TIMER_MS } = await loadLoopsModule();
  assert.equal(MAX_TIMER_MS, 2 ** 31 - 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ran = [];
  scheduleTimer(() => ran.push('a'), 1000);
  const cancel = scheduleTimer(() => ran.push('b'), 1000);
  cancel();
  t.mock.timers.tick(999);
  assert.deepEqual(ran, []);
  t.mock.timers.tick(1);
  assert.deepEqual(ran, ['a'], 'the timer did not run at its delay, or the cancel did not clear it');
});

// R3 (PR #602): every test above injects `setTimer`, so the default seam (`deps.setTimer ?? scheduleTimer`)
// in LoopsView itself was never run. Here nothing is injected: the page's own global setTimeout, replaced
// inside the harness by a manual queue (withDom installs the window's timers, so node's mock clock cannot
// reach them), must flip the idle page. No sleeps, no wall-clock bounds.
test('idle page: with NO setTimer injected, the mounted view flips "loops open" to "loops closed" via the default setTimeout', async () => {
  const LoopsView = await loadLoopsView();
  const { deps: base } = harness();
  const clock = { ms: NOW };
  const deps = { ...base, listSongs: () => [{ id: SOON, at: NOW - 23 * HOUR, label: `song ${SOON}` }], now: () => clock.ms };
  assert.equal('setTimer' in deps, false, 'this test must exercise the default seam');
  await withDom(async (dom) => {
    // React's scheduler captures setTimeout when it first loads: load it before the swap.
    await dom.act(() => {});
    const queue = [];
    const savedSet = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
    const savedClear = Object.getOwnPropertyDescriptor(globalThis, 'clearTimeout');
    Object.defineProperty(globalThis, 'setTimeout', {
      ...savedSet,
      value: (fn, ms) => queue.push({ fn, ms, live: true }),
    });
    Object.defineProperty(globalThis, 'clearTimeout', {
      ...savedClear,
      value: (id) => {
        if (queue[id - 1]) queue[id - 1].live = false;
      },
    });
    const live = () => queue.filter((q) => q.live);
    try {
      await dom.mount(React.createElement(LoopsView, { deps }));
      await settle(dom);
      const row = () => dom.findAll('[data-testid="lp-song"]').find((r) => r.querySelector('.lp-song-id').textContent === `song ${SOON}`);
      assert.equal(clockText(row()), OPEN);
      assert.deepEqual(live().map((q) => q.ms), [HOUR], 'the default seam armed one timer, to the closing moment');

      clock.ms = NOW + HOUR;
      await fire(dom, live()[0]);
      assert.equal(clockText(row()), CLOSED, 'the default timer never flipped the page');
      assert.equal(row().getAttribute('data-open'), 'false');
      assert.deepEqual(live(), [], 'every song closed: no timer left');
    } finally {
      Object.defineProperty(globalThis, 'setTimeout', savedSet);
      Object.defineProperty(globalThis, 'clearTimeout', savedClear);
    }
  });
});

// ── design audit #12: no raw URL, video ID or id slice in the picker or its heading ──
const YT_ID = 'dQw4w9WgXcQ';

test('#12 picker: a song with no label reads "Your song", never a slice of its id', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness({ songs: SONGS });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const rows = dom.findAll('[data-testid="lp-song"]');
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.querySelector('.lp-song-id').textContent, 'Your song');
      assert.doesNotMatch(r.textContent, /aaaaaaaa|bbbbbbbb|…/);
    }
  });
});

test('#12 songFromLibrary: a link song with no title is "YouTube song", a titled one keeps its title', async () => {
  const { songFromLibrary } = await loadLoopsModule();
  const at = '2026-11-14T10:00:00.000Z';
  const base = { id: FRESH, created_at: at, expires_at: '2026-11-15T10:00:00.000Z' };
  for (const url of [`https://www.youtube.com/watch?v=${YT_ID}`, `https://youtu.be/${YT_ID}`]) {
    const label = songFromLibrary({ ...base, youtube_url: url }).label;
    assert.equal(label, 'YouTube song', url);
    assert.doesNotMatch(label, /https?:|youtu|dQw4/);
  }
  assert.equal(songFromLibrary({ ...base, title: 'Lucky Ticket', youtube_url: `https://youtu.be/${YT_ID}` }).label, 'Lucky Ticket');
  assert.equal(songFromLibrary({ ...base, original_filename: 'my-song.mp3' }).label, 'my-song.mp3');
  assert.equal(songFromLibrary(base).label, 'Your song', 'no title, file or link: never the id');
});

test('#12 heading: the picked song is named by title, file or "YouTube song"; "Your song" while it loads; never an id', async () => {
  const LoopsView = await loadLoopsView();
  const picked = async (job) => {
    const { deps } = harness({ songs: [{ id: FRESH, at: NOW - 2 * HOUR }], jobs: { [FRESH]: { kind: 'ok', job } } });
    let text = '';
    await withDom(async (dom) => {
      await dom.mount(React.createElement(LoopsView, { deps }));
      await settle(dom);
      await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
      await settle(dom);
      text = dom.find('#lp-job-h').textContent;
    });
    return text;
  };
  const job = doneJob(FRESH, [loopRow('a', false)]);
  assert.equal(await picked({ ...job, title: 'Lucky Ticket' }), 'Lucky Ticket');
  assert.equal(await picked(job), 'a-song.mp3');
  assert.equal(await picked({ ...job, original_filename: null, youtube_url: `https://www.youtube.com/watch?v=${YT_ID}` }), 'YouTube song');
  assert.equal(await picked({ ...job, original_filename: null }), 'Your song');
  // While the song is still loading there is nothing to name it by yet.
  const never = { listSongs: () => [{ id: FRESH, at: NOW - 2 * HOUR }], fetchJob: () => new Promise(() => {}), fetchStemsState: async () => 'ready', setUrl() {}, now: () => NOW };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: never }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    const h = dom.find('#lp-job-h').textContent;
    assert.equal(h, 'Your song');
    assert.doesNotMatch(h, /aaaaaaaa|…/);
  });
});

test('#12 two untitled "YouTube song" rows are told apart: the added time is shown to the minute', async () => {
  const LoopsView = await loadLoopsView();
  const MIN = 60 * 1000;
  const A = NOW - (3 * 60 + 10) * MIN;
  const B = NOW - (3 * 60 + 40) * MIN;
  const { deps } = harness({ songs: [] });
  const lib = {
    kind: 'ok',
    songs: [
      { id: FRESH, at: A, expiresAtMs: NOW + 20 * HOUR, label: 'YouTube song' },
      { id: OLD, at: B, expiresAtMs: NOW + 20 * HOUR, label: 'YouTube song' },
    ],
  };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, lib) }));
    await settle(dom);
    const rows = dom.findAll('[data-testid="lp-song"]');
    assert.equal(rows.length, 2);
    const names = rows.map((r) => r.querySelector('.lp-song-id').textContent);
    assert.deepEqual(names, ['YouTube song', 'YouTube song']);
    const when = rows.map((r) => r.querySelector('[data-testid="lp-song-when"]').textContent.replace(/\s+/g, ' ').trim());
    // No running "N hours ago" (D9); the added time is what tells them apart, to the minute, in the visitor's own zone (pinned, not the machine's).
    assert.ok(when.every((w) => !NO_RUNNING_AGO.test(w)), when.join(' | '));
    assert.notEqual(when[0], when[1]);
    assert.match(when[0], /^Added [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s?[AP]M$/);
  });
  // 2026-11-14T08:50Z and 08:20Z, as three visitors in three zones read them (fixed offsets, so the
  // strings are literal and the same on a UTC runner and on a laptop).
  const flat = (t) => t.replace(/\s+/g, ' ').trim();
  for (const [zone, wantA, wantB] of [
    ['Asia/Kolkata', 'Nov 14, 2:20 PM', 'Nov 14, 1:50 PM'],
    ['Pacific/Honolulu', 'Nov 13, 10:50 PM', 'Nov 13, 10:20 PM'],
    ['UTC', 'Nov 14, 8:50 AM', 'Nov 14, 8:20 AM'],
  ]) {
    await withTZ(zone, () =>
      withDom(async (dom) => {
        await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, lib) }));
        await settle(dom);
        const when = dom.findAll('[data-testid="lp-song"]').map((r) => flat(r.querySelector('[data-testid="lp-song-when"]').textContent));
        assert.deepEqual(when, [`Added ${wantA}`, `Added ${wantB}`], zone);
      }),
    );
  }
});

test('D9: no row carries a running "split N ago", at any age; open/closed state is still stated', async () => {
  const LoopsView = await loadLoopsView();
  const MIN = 60 * 1000;
  const { deps } = harness({ songs: [] });
  const ids = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((p, i) => `${p}${'0'.repeat(6)}-0000-4000-8000-00000000000${i}`);
  // [age of the song, time left]; a negative time left is a closed row.
  const cases = [
    [(47 * 60 + 59) * MIN, (47 * 60 + 59) * MIN],
    [48 * 60 * MIN, 48 * 60 * MIN],
    [10 * 24 * 60 * MIN, 40 * 24 * 60 * MIN],
    [30 * 60 * MIN, -1 * MIN],
    [10 * MIN, 20 * 60 * MIN],
    [40 * 24 * 60 * MIN, -5 * 24 * 60 * MIN],
  ];
  const lib = { kind: 'ok', songs: cases.map(([age, left], i) => ({ id: ids[i], at: NOW - age, expiresAtMs: NOW + left, label: `song ${i}` })) };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps: libraryDeps(deps, lib) }));
    await settle(dom);
    const rows = dom.findAll('[data-testid="lp-song"]');
    assert.equal(rows.length, cases.length);
    cases.forEach(([, left], i) => {
      const row = rows.find((r) => r.querySelector('.lp-song-id').textContent === `song ${i}`);
      assert.ok(row, `song ${i}`);
      const text = row.textContent.replace(/\s+/g, ' ');
      assert.doesNotMatch(text, NO_RUNNING_AGO, text);
      assert.doesNotMatch(text, /\bsplit\b/i, text);
      const open = left > 0;
      assert.equal(row.getAttribute('data-open'), String(open), `song ${i} open=${open}`);
      assert.equal(clockText(row), open ? OPEN : CLOSED, text);
      assert.equal(row.getAttribute('data-state'), open ? 'make' : 'expired', `song ${i} state`);
    });
  });
});

test('a failed song reads "did not finish", never "loops open": at once from the library, and once picked from this browser', async () => {
  const mod = await loadLoopsModule();
  const row = (id, status) => mod.songFromLibrary({ id, status, created_at: new Date(NOW - HOUR).toISOString(), expires_at: new Date(NOW + HOUR).toISOString() });
  const { deps } = harness({ songs: [{ id: FRESH, at: NOW - 2 * HOUR }], jobs: { [FRESH]: { kind: 'ok', job: { ...doneJob(FRESH, []), status: 'failed' } } } });
  deps.listLibrary = async () => ({ kind: 'ok', songs: [row(OLD, 'failed'), row(STRANGER, 'done')] });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(mod.default, { deps }));
    await settle(dom);
    const said = () => dom.findAll('[data-testid="lp-song"]').map((r) => `${clockText(r)} ${r.getAttribute('data-open')}`);
    assert.deepEqual(said(), [`${FAILED} false`, `${OPEN} true`, `${OPEN} true`]);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[2].click());
    await settle(dom);
    assert.deepEqual(said(), [`${FAILED} false`, `${OPEN} true`, `${FAILED} false`]);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);
    assert.equal(said()[2], `${FAILED} false`, 'it is remembered after another pick');
  });
});

// ═══ 29C loops redesign: "Still splitting…" re-reads itself, and the empty right pane offers the next song ═══

test('29C ST-1: a song still splitting re-reads the library every 10 s until it is done', async () => {
  const { default: LoopsView, PROCESSING_POLL_MS } = await loadLoopsModule();
  const { deps: base } = harness();
  const clock = { ms: NOW };
  let reads = 0;
  let status = 'processing';
  const lib = () => ({
    kind: 'ok',
    songs: [{ id: FRESH, at: NOW - HOUR, expiresAtMs: NOW + 20 * HOUR, label: 'Fresh', processing: status === 'processing' }],
  });
  const { deps, live } = timerDeps({ ...base, listLibrary: async () => { reads += 1; return lib(); } }, clock);
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const state = () => dom.find('[data-testid="lp-song-state"]').textContent.trim();
    assert.equal(state(), 'Still splitting…');
    assert.equal(reads, 1);
    const poll = live().find((t) => t.ms === PROCESSING_POLL_MS);
    assert.ok(poll, 'no 10 s re-read while a song is splitting');
    status = 'done';
    await fire(dom, poll);
    assert.equal(reads, 2);
    assert.equal(state(), 'Ready to make loops');
    assert.equal(live().filter((t) => t.ms === PROCESSING_POLL_MS).length, 0, 'the poll stops once nothing is splitting');
  });
});

test('29C ST-1: the open song still splitting re-reads itself quietly and opens its parts when done', async () => {
  const { default: LoopsView, PROCESSING_POLL_MS } = await loadLoopsModule();
  const jobs = { [FRESH]: { kind: 'ok', job: { ...doneJob(FRESH, []), status: 'processing' } } };
  const { calls, deps: base } = harness({ songs: SONGS, jobs });
  const clock = { ms: NOW };
  const { deps, live } = timerDeps(base, clock);
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: FRESH }));
    await settle(dom);
    assert.ok(dom.find('[data-testid="lp-processing"]'));
    jobs[FRESH] = { kind: 'ok', job: doneJob(FRESH, [loopRow('a', false)]) };
    const poll = live().find((t) => t.ms === PROCESSING_POLL_MS);
    assert.ok(poll);
    await fire(dom, poll);
    assert.equal(calls.fetchJob.length, 2);
    assert.ok(!dom.find('[data-testid="lp-loading"]'), 'a poll must not blank the song to Loading');
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'ready');
  });
});

test('29C PA-1: with no song open, the right pane offers the newest song that has loops to get', async () => {
  const LoopsView = await loadLoopsView();
  const songs = [
    { id: STRANGER, at: NOW - HOUR, label: 'Broken — Band', failed: true },
    { id: FRESH, at: NOW - 2 * HOUR, label: 'Offline — The Royal Sundowners' },
    { id: OLD, at: NOW - 30 * HOUR, label: 'Old one' },
  ];
  const jobs = { [FRESH]: { kind: 'ok', job: doneJob(FRESH, [loopRow('a', false)]) } };
  const { calls, deps } = harness({ songs, jobs });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    assert.equal(dom.find('[data-testid="lp-pick-hint"] [data-testid="lp-preview"]'), null, 'no fake loop pack beside real songs');
    const next = dom.find('[data-testid="lp-next-song"]');
    assert.equal(next.textContent, 'Open Offline', 'the failed song is skipped; the title only, no artist');
    assert.equal(next.getAttribute('href'), `/loops?job=${FRESH}`);
    assert.deepEqual(calls.fetchJob, [], 'nothing is opened until asked');
    await dom.act(() => next.click());
    await settle(dom);
    assert.deepEqual(calls.setUrl, [FRESH]);
    assert.deepEqual(calls.fetchJob, [FRESH]);
  });
});

test('29C PA-1: when no song has loops to get, the right pane offers "Paste a song"', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness({ songs: [{ id: OLD, at: NOW - 30 * HOUR, label: 'Old one' }] });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const next = dom.find('[data-testid="lp-next-song"]');
    assert.equal(next.textContent, 'Paste a song');
    assert.equal(next.getAttribute('href'), '/');
  });
});
