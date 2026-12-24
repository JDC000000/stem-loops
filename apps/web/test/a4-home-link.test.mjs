// A4 (2026-11-21), Jon's J1 story: "on my mobile, take a YouTube link and put it in, and very
// quickly be able to listen and learn". Pins, on real modules, rendered markup and a MOUNTED form:
//   1. lib/pending-link.ts: the link carried through sign-in is canonical, nonce-bound, one-shot,
//      bounded in time, claimed atomically across tabs, and nothing in a URL is ever executed;
//   2. the home form, rendered: link box and a 44px Paste button first, no stem picker on any screen;
//   3. the home form, MOUNTED (happy-dom, real React effects; PR #332 round 2): the clipboard is
//      read 0 times before the Paste tap; a signed-out link goes to sign-in with 0 job POSTs; the
//      resume strips the marker, checks the session and starts exactly once; signed out, a wrong
//      nonce, or an unknown answer never starts anything; a plain home load only refills the box;
//      fail closed on a 5xx or blocked storage;
//   4. /login: Google first and largest, the email paths folded, exactly one lime action either
//      way, the waiting line with the allowance and "Not your song?", and the saved link cleared
//      on sign-out or on any sign-in that is not its own round trip.
// The real-browser side (taps, y positions, the round trip, the two-tab race) is the j10 journey
// (packages/web-browser-gate/journeys/j10-link-signin-first.mjs) and the PR's race report.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPage } from './helpers/render-landing-page.mjs';
import { loadLoginForm, loadLoginFormComponent } from './helpers/render-login-form.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import {
  IN_FLIGHT_MS, PENDING_LINK_KEY, PENDING_TTL_MS, claimPendingLink, clearPendingLink, hasResumeMarker, isPendingReturnTo,
  markInFlight, newNonce, pendingReturnTo, pendingSignInHref, resumeNonce, savePendingLink, takePendingLink,
} from '../src/lib/pending-link.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const code = (rel) => readFileSync(join(WEB, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const CANON = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const N1 = 'a'.repeat(32);
const N2 = 'b'.repeat(32);

/** A Storage-shaped map. */
const store = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};
/** A Web Locks stand-in that really serialises callbacks per name, as navigator.locks does. */
const serialLocks = () => {
  const tails = new Map();
  return {
    request(name, cb) {
      const prev = tails.get(name) ?? Promise.resolve();
      const run = prev.then(() => cb());
      tails.set(name, run.catch(() => {}));
      return run;
    },
  };
};
const T0 = 1_800_000_000_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1. lib/pending-link.ts ───────────────────────────────────────────────────────────────

test('pending link: saves only the CANONICAL form of a YouTube link, with a well-formed nonce', () => {
  const s = store();
  assert.equal(savePendingLink(s, 'youtu.be/dQw4w9WgXcQ?si=tracking', N1, T0), true);
  assert.deepEqual(JSON.parse(s.getItem(PENDING_LINK_KEY)), { url: CANON, at: T0, nonce: N1 });
  for (const bad of ['https://example.com/x', 'javascript:alert(1)', 'https://www.youtube.com/playlist?list=PL1', '', '   ']) {
    const t = store();
    assert.equal(savePendingLink(t, bad, N1, T0), false, bad);
    assert.equal(t.getItem(PENDING_LINK_KEY), null, bad);
  }
  for (const n of ['', 'abc', 'A'.repeat(32), 'g'.repeat(32), `${N1}x`]) assert.equal(savePendingLink(store(), CANON, n, T0), false, `nonce ${n}`);
  assert.equal(savePendingLink(null, CANON, N1, T0), false, 'no storage: the caller fails closed');
  // A storage that swallows writes is blocked storage, not a saved link.
  const sink = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  assert.equal(savePendingLink(sink, CANON, N1, T0), false);
  assert.match(newNonce(), /^[0-9a-f]{32}$/);
  assert.notEqual(newNonce(), newNonce());
});

test('pending link: taken ONCE, and only by its own nonce (null = a prefill take, never a start)', () => {
  const s = store();
  savePendingLink(s, CANON, N1, T0);
  assert.equal(takePendingLink(s, N2, T0 + 1000), null, 'another flow\'s nonce');
  assert.equal(s.getItem(PENDING_LINK_KEY), null, 'a wrong nonce still removes the entry');
  savePendingLink(s, CANON, N1, T0);
  assert.equal(takePendingLink(s, N1, T0 + 1000), CANON);
  assert.equal(takePendingLink(s, N1, T0 + 2000), null, 'a second read starts a second job');
  savePendingLink(s, CANON, N1, T0);
  assert.equal(takePendingLink(s, null, T0), CANON, 'prefill take');
  assert.equal(s.getItem(PENDING_LINK_KEY), null);
  const t = store();
  t.setItem(PENDING_LINK_KEY, 'not json');
  assert.equal(takePendingLink(t, null, T0), null);
  assert.equal(t.getItem(PENDING_LINK_KEY), null, 'a bad entry is not left behind');
  savePendingLink(t, CANON, N1, T0);
  clearPendingLink(t);
  assert.equal(t.getItem(PENDING_LINK_KEY), null);
});

test(`pending link: expires after ${PENDING_TTL_MS / 60000} minutes, and a future timestamp is refused`, () => {
  for (const [dt, want] of [[0, true], [PENDING_TTL_MS, true], [PENDING_TTL_MS + 1, false], [-1, false]]) {
    const s = store();
    savePendingLink(s, CANON, N1, T0);
    assert.equal(takePendingLink(s, N1, T0 + dt) !== null, want, `dt=${dt}`);
  }
});

test('pending link: a tampered entry never yields anything but a canonical YouTube URL', () => {
  for (const url of ['https://evil.example/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', `${CANON}&x=1`, 'javascript:alert(1)']) {
    const s = store();
    s.setItem(PENDING_LINK_KEY, JSON.stringify({ url, at: T0, nonce: N1 }));
    assert.equal(takePendingLink(s, N1, T0), null, url);
  }
  for (const e of [{ url: CANON, at: 'now', nonce: N1 }, { url: CANON, at: T0 }, { url: CANON, at: T0, nonce: 7 }]) {
    const s = store();
    s.setItem(PENDING_LINK_KEY, JSON.stringify(e));
    assert.equal(takePendingLink(s, N1, T0), null, JSON.stringify(e));
  }
});

test('pending link: the URL carries only a marker and an opaque nonce, never the link', () => {
  assert.equal(pendingReturnTo(N1), `/?resume=link&n=${N1}`);
  assert.equal(pendingSignInHref(N1), `/login?return_to=${encodeURIComponent(`/?resume=link&n=${N1}`)}`);
  assert.equal(resumeNonce(`?resume=link&n=${N1}`), N1);
  for (const q of ['?resume=link', `?resume=other&n=${N1}`, '?resume=link&n=zz', `?n=${N1}`, '']) assert.equal(resumeNonce(q), null, q);
  assert.equal(hasResumeMarker('?resume=link'), true);
  for (const q of ['', '?resume=1', '?resume=link2', '?x=resume=link']) assert.equal(hasResumeMarker(q), false, q);
  assert.equal(isPendingReturnTo(pendingReturnTo(N1)), true);
  for (const d of ['/account', '/?resume=link', '/jobs/x', `//evil/?resume=link&n=${N1}`]) assert.equal(isPendingReturnTo(d), false, d);
});

test('two tabs: under a Web Lock, two claims of one saved link start it ONCE (50 trials)', async () => {
  for (let i = 0; i < 50; i++) {
    const s = store();
    const locks = serialLocks();
    savePendingLink(s, CANON, N1, Date.now());
    const got = await Promise.all([claimPendingLink({ store: s, nonce: N1, locks }), claimPendingLink({ store: s, nonce: N1, locks })]);
    assert.deepEqual(got.filter(Boolean), [CANON], `trial ${i}: ${JSON.stringify(got)}`);
  }
});

test('the claim runs INSIDE the Web Lock: nothing is taken until the lock is granted', async () => {
  // One JS thread cannot race two tabs, so this proves the structure instead: the read-and-delete
  // happens only in the lock callback (in a browser, the lock is what serialises two tabs).
  const s = store();
  savePendingLink(s, CANON, N1, Date.now());
  const asked = [];
  let grant;
  const locks = { request: (name, cb) => { asked.push(name); return new Promise((res) => { grant = () => res(cb()); }); } };
  const p = claimPendingLink({ store: s, nonce: N1, locks });
  await wait(10);
  assert.deepEqual(asked, ['sl.pendingLink']);
  assert.ok(s.getItem(PENDING_LINK_KEY), 'the entry was taken before the lock was granted');
  grant();
  assert.equal(await p, CANON);
  assert.equal(s.getItem(PENDING_LINK_KEY), null);
});

test('two tabs, no Web Locks: the compare-and-delete fallback starts it ONCE (20 trials)', async () => {
  for (let i = 0; i < 20; i++) {
    const s = store();
    savePendingLink(s, CANON, N1, Date.now());
    const got = await Promise.all([claimPendingLink({ store: s, nonce: N1, locks: null }), claimPendingLink({ store: s, nonce: N1, locks: null })]);
    assert.deepEqual(got.filter(Boolean), [CANON], `trial ${i}: ${JSON.stringify(got)}`);
  }
});

test(`in-flight guard: the same link cannot be started twice within ${IN_FLIGHT_MS / 1000} s, even from a second entry`, async () => {
  const s = store();
  const locks = serialLocks();
  savePendingLink(s, CANON, N1, Date.now());
  assert.equal(await claimPendingLink({ store: s, nonce: N1, locks }), CANON);
  savePendingLink(s, CANON, N2, Date.now()); // e.g. a second paste-and-sign-in in another tab
  assert.equal(await claimPendingLink({ store: s, nonce: N2, locks }), null);
  assert.equal(markInFlight(s, CANON, Date.now() + IN_FLIGHT_MS), true, 'after the window it may start again');
});

// ── 2. the home form, rendered ───────────────────────────────────────────────────────────

// The link box renders only with the YouTube rollout gate on (lib/public-config.ts), as in
// production; the test render turns it on at its one definition.
const HOME = await renderPage('app/(landing)/page.tsx', {
  patch: (rel, src) => (rel === join('lib', 'public-config.ts')
    ? src.replace("process.env.NEXT_PUBLIC_ALLOW_YOUTUBE_INPUT === 'true'", 'true')
    : src),
});
const FORM = HOME.html.match(/<form\b[^>]*id="tool"[\s\S]*?<\/form>/)?.[0] ?? '';
const TOOL_SRC = code('src/components/landing/ToolForm.tsx');

test('home form: the link box and the Paste button share the first row; the file picker is one row down', () => {
  assert.ok(FORM, 'no tool form');
  const row = FORM.match(/<div class="source" id="source-wrap">([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.match(row, /<input id="source"/);
  assert.match(row, /<button type="button" id="paste-btn" class="btn btn-secondary btn-field btn-paste"[^>]*>Paste<\/button>/);
  assert.match(row, /id="paste-btn"[^>]*hidden=""/, 'server render: hidden until the clipboard read is known to exist');
  assert.ok(FORM.indexOf('id="paste-btn"') < FORM.indexOf('id="file-btn"') && FORM.indexOf('id="file-btn"') < FORM.indexOf('id="cta"'));
  assert.equal((FORM.match(/btn-primary/g) ?? []).length, 1, 'lime stays with Play along');
  const css = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8');
  assert.match(css, /\.btn-paste \{[^}]*min-width: 44px/);
  assert.match(css, /\.btn-field \{ height: var\(--h-field\)/);
});

test('home form: no stem picker on any screen: no toggle, no chips, no CSS that hides them, all six sent', () => {
  assert.ok(FORM.includes('id="source"'), 'sanity: the YouTube-enabled form rendered');
  assert.doesNotMatch(FORM, /options-toggle|Change/);
  const css = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(FORM, /<fieldset|type="checkbox"|data-stem=|id="options"|id="readout"/, 'a stem choice is in the form');
  assert.doesNotMatch(css, /\.options\b|\.chip(?:s|-face|-check)?\b|\.readout\b/, 'CSS of the removed picker is back');
  // Both POST /api/jobs bodies (file, link) send the whole list, with no width branch.
  // The mounted proof at 390 and 1440 px is toolform-no-stem-choice.test.mjs.
  assert.equal((TOOL_SRC.match(/stems: STEM_ORDER\b/g) ?? []).length, 2);
  assert.equal((TOOL_SRC.match(/\bstems:/g) ?? []).length, 2);
  assert.doesNotMatch(TOOL_SRC, /isPhone|PHONE_QUERY/);
});

test('home form: one short note under the button: the 5-minute rule before the spend, the account rule, the rights line', () => {
  // Design audit #9 shortened it; R1 kept the pre-spend length rule in a few words (a link's only
  // other trim notice is on the song page, after the song is spent).
  const notes = [...FORM.matchAll(/<p class="hint cta-note">([\s\S]*?)<\/p>/g)];
  assert.equal(notes.length, 1, 'exactly one note under the button');
  const note = notes[0][1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(note, 'Free account to play your own songs. Long songs: we use the first 5 minutes. Use audio you have the rights to.');
  assert.doesNotMatch(FORM, /trimmed on our end|Uses the first/, 'the long-form trim sentence is back under the button');
  assert.match(TOOL_SRC, /Long songs: we use the first \{MAX_TRACK_MIN\}&nbsp;minutes\./, 'the cap is not fed by the binding');
});

test('mounted: a started song says "song", never "job": the done panel and its link; no steps list', async () => {
  let panel = '';
  let steps;
  let link = '';
  const r = await mountForm({
    cookie: true,
    after: async (dom) => {
      await submit(dom, 'https://youtu.be/dQw4w9WgXcQ');
      panel = dom.find('#job').textContent.replace(/\s+/g, ' ').trim();
      steps = dom.findAll('#job ol, #job li').length;
      link = dom.find('.job-actions a')?.textContent ?? '';
    },
  });
  assert.equal(r.posts.length, 1);
  assert.match(panel, /Song started/);
  assert.match(panel, /Opening your song\. It opens in the player when it is ready\./);
  assert.equal(link.trim(), 'Open your song');
  // The form hands over to the song's page before any step could light, so it lists none.
  assert.equal(steps, 0);
  assert.doesNotMatch(panel, /\bjobs?\b/i);
});

test('the busy line says "Starting your song…" on all three paths (file sent, link, link after sign-in)', () => {
  assert.equal((TOOL_SRC.match(/Starting your song…/g) ?? []).length, 3);
  assert.doesNotMatch(TOOL_SRC, /Starting your job|start that job|Job started|Open your job|the job page|Job stages/);
});

test('home form: no helper line under the input while YouTube links work (the label, placeholder and file link say it)', () => {
  assert.ok(FORM.includes('id="source"'), 'sanity: the YouTube-enabled form rendered');
  assert.doesNotMatch(FORM, /id="source-help"|A public YouTube link, or an audio or video file|up to 200/);
  assert.match(FORM, /Link or file/);
  // The 200 MB cap is said where it bites: on the error for a file that is too large.
  assert.match(TOOL_SRC, /large: \['That file is over the 200 MB limit\./);
});

test('home form (26B, fable note 1): every aria-describedby id it renders exists in the form', () => {
  const ids = new Set([...FORM.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const refs = [...FORM.matchAll(/aria-describedby="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/));
  assert.ok(refs.includes('source-error'), 'sanity: the input is described by its error line');
  assert.deepEqual(refs.filter((r) => !ids.has(r)), [], 'aria-describedby points at an id that is not rendered');
});

test('home FAQ: the monthly allowance is disclosed for links and files, true to the code (every signed-in link job is metered)', () => {
  const yt = HOME.html.match(/<details id="faq-youtube">([\s\S]*?)<\/details>/)?.[1] ?? '';
  assert.match(yt.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), /The songs you add, from a link or a file, count toward your monthly songs\./);
  assert.doesNotMatch(yt, /just like an upload/, 'not true for a signed-out upload (anonymous caps)');
  // The code it describes: every signed-in link path bumps the monthly count. Since Phase B B0
  // the route hands every signed-in link to lib/jobs/create-link-job.ts, so the assertions
  // are on that hand-off and on each funding branch's bump there (comments stripped).
  const route = code('src/app/api/jobs/route.ts');
  assert.match(route, /if \(user\) \{\s*const r = await createAuthedLinkJob\(/);
  const lib = code('src/lib/jobs/create-link-job.ts');
  // trial branch: consume, INSERT, then one allowance unit
  assert.match(lib, /consumeTrialInTx\(client, user\.user_id\)[\s\S]*?client\.query\(AUTHED_INSERT_SQL[\s\S]*?await deps\.bumpJobsUsed\(client, user\.user_id\)/);
  // non-trial branch: paid bumps, free bumps under the cap
  assert.match(lib, /if \(linkPaid\) \{\s*await deps\.bumpJobsUsed\(client, user\.user_id\);\s*\} else if \(!\(await deps\.bumpJobsUsedWithinQuota\(client, user\.user_id, linkQuota\)\)\)/);
});

// ── 3. the home form, MOUNTED ────────────────────────────────────────────────────────────

const GRAPH = buildModuleGraph({
  name: 'a4-toolform',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    // The rollout gate on, as in production.
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    // No analytics network; the grace is instant.
    // #372: trackEvent records into globalThis.__a4Events so a dedupe hit can be checked.
    'lib/analytics.ts': 'export function trackEvent(n, p) { (globalThis.__a4Events ??= []).push([n, p]); } export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Mount the real form at `url` and return what it did. `me` is the /api/auth/me status (or
 * 'throw'); `cookie` sets a Supabase session cookie; `entry` pre-saves a pending link.
 */
async function mountForm({ url = 'http://localhost:3000/', me = 200, cookie = false, entry = null, storage = 'real', clip = null, after,
  job = { status: 201, body: { id: '11111111-1111-4111-8111-111111111111', status: 'queued' } } } = {}) {
  globalThis.__a4Events = [];
  return withDom(async (dom) => {
    const w = dom.window;
    const calls = { posts: [], assigns: [], me: 0, readText: 0 };
    if (cookie) w.document.cookie = 'sb-test-auth-token=x';
    if (entry) w.localStorage.setItem(PENDING_LINK_KEY, JSON.stringify(entry));
    // Spy on the REAL clipboard object the form reads (an instance property, not a prototype).
    const clipboard = w.navigator.clipboard;
    clipboard.readText = async () => { calls.readText += 1; return clip ?? ''; };
    const deps = {
      fetch: async (u, init = {}) => {
        if (u === '/api/auth/me') {
          calls.me += 1;
          if (me === 'throw') throw new TypeError('Failed to fetch');
          return new w.Response(JSON.stringify({}), { status: me });
        }
        if (u === '/api/jobs' && init.method === 'POST') {
          calls.posts.push(JSON.parse(init.body));
          return new w.Response(JSON.stringify(job.body), { status: job.status });
        }
        throw new Error(`unexpected fetch ${u}`);
      },
      assign: (u) => calls.assigns.push(u),
      storage: () => (storage === 'blocked' ? null : w.localStorage),
      locks: () => serialLocks(),
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    await dom.act(async () => { await sleep(30); });
    calls.readTextOnMount = calls.readText;
    if (after) await after(dom, calls);
    calls.search = w.location.search;
    calls.entry = w.localStorage.getItem(PENDING_LINK_KEY);
    calls.value = dom.find('#source')?.value;
    calls.events = globalThis.__a4Events;
    calls.error = `${dom.find('#job-msg')?.textContent ?? ''} ${dom.find('#source-error')?.textContent ?? ''}`;
    return calls;
  }, { url });
}
const submit = async (dom, value) => {
  const input = dom.find('#source');
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
  await dom.act(async () => {
    set.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await dom.act(async () => { dom.find('#tool').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await dom.act(async () => { await sleep(30); });
};

test('mounted: the clipboard is read 0 times before the Paste tap, once on the tap; a link fills and focuses the button', async () => {
  const r = await mountForm({
    clip: 'https://youtu.be/dQw4w9WgXcQ?si=x',
    after: async (dom, calls) => {
      assert.equal(calls.readText, 0, 'read on load');
      await dom.act(async () => { dom.find('#paste-btn').click(); await sleep(10); });
      assert.equal(calls.readText, 1);
      assert.equal(dom.window.document.activeElement?.id, 'cta');
    },
  });
  assert.equal(r.readTextOnMount, 0);
  assert.equal(r.value, 'https://youtu.be/dQw4w9WgXcQ?si=x');
  assert.equal(r.posts.length, 0, 'Paste never submits');
});

test('mounted: a signed-out LINK goes to sign-in first: 0 job POSTs, the link saved under the return_to nonce', async () => {
  const r = await mountForm({ after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
  assert.equal(r.posts.length, 0);
  assert.equal(r.assigns.length, 1);
  const href = new URL(r.assigns[0], 'http://x');
  assert.equal(href.pathname, '/login');
  const nonce = resumeNonce(new URL(href.searchParams.get('return_to'), 'http://x').search);
  assert.ok(nonce, `return_to carries a nonce: ${r.assigns[0]}`);
  assert.deepEqual({ ...JSON.parse(r.entry), at: 0 }, { url: CANON, at: 0, nonce });
  assert.equal(r.me, 0, 'no session cookie: no need to ask the server');
});

test('mounted: signed in (cookie + 200), the link starts here: 1 POST, no sign-in', async () => {
  const r = await mountForm({ cookie: true, after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].url, CANON);
  assert.deepEqual(r.assigns, ['/jobs/11111111-1111-4111-8111-111111111111']);
  assert.deepEqual(r.events, [['song_added', { source: 'link' }]], 'a NEW job (201) counts as a song added');
});

test('mounted (#372): a dedupe hit (200 { id, existing: true }) opens that job and does NOT count song_added', async () => {
  const id = '55555555-5555-4555-8555-555555555555';
  const r = await mountForm({
    cookie: true,
    job: { status: 200, body: { id, existing: true } },
    after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ'),
  });
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.assigns, [`/jobs/${id}`], 'opens the existing job exactly like a new one');
  assert.deepEqual(r.events, [], 'no song_added for a re-opened song');
});

test('mounted (#841 r2): signed in, but POST /api/jobs answers 401 AUTH_REQUIRED for the link: signed-out copy, link kept, Try again, no file prompt', async () => {
  let cta = null;
  let filePrompt = 'unset';
  const r = await mountForm({
    cookie: true,
    job: { status: 401, body: { error_code: 'AUTH_REQUIRED', message: 'Sign in to add a song link.' } },
    after: async (dom) => {
      await submit(dom, 'https://youtu.be/dQw4w9WgXcQ');
      cta = dom.find('#cta').textContent;
      filePrompt = dom.find('#upload-sign-in');
    },
  });
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.assigns, [], 'no job page, no navigation');
  assert.match(r.error, /You’re signed out\./);
  assert.match(r.error, /Your link stays in the box/);
  assert.doesNotMatch(r.error, /upload a file|couldn’t start that song/);
  assert.equal(filePrompt, null, 'the FILE sign-in prompt is not shown for a link');
  assert.equal(cta, 'Try again');
  assert.equal(r.value, 'https://youtu.be/dQw4w9WgXcQ', 'the link stays in the box');
  assert.deepEqual(r.events, [], 'no song_added');
});

test('mounted: a stale session cookie (the server says 401) is signed out: sign-in first, not an error', async () => {
  const r = await mountForm({ cookie: true, me: 401, after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
  assert.equal(r.posts.length, 0);
  assert.equal(r.me, 1);
  assert.equal(r.assigns.length, 1);
  assert.match(r.assigns[0], /^\/login\?return_to=/);
  assert.doesNotMatch(r.error, /couldn’t check/);
});

test('mounted: FAIL CLOSED — a 5xx or no answer from /api/auth/me, or blocked storage, starts no link job', async () => {
  for (const me of [500, 503, 'throw']) {
    const r = await mountForm({ cookie: true, me, after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
    assert.equal(r.posts.length, 0, `me=${me}`);
    assert.deepEqual(r.assigns, [], `me=${me}`);
    assert.match(r.error, /We couldn’t check whether you’re signed in\./, `me=${me}`);
  }
  const b = await mountForm({ storage: 'blocked', after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
  assert.equal(b.posts.length, 0);
  assert.deepEqual(b.assigns, []);
  assert.match(b.error, /blocking site storage/);
});

const resumeUrl = (n) => `http://localhost:3000/?resume=link&n=${n}`;
const fresh = (nonce = N1) => ({ url: CANON, at: Date.now(), nonce });

test('mounted resume: signed in, the matching nonce starts it ONCE; the marker is stripped and the entry gone', async () => {
  const r = await mountForm({ url: resumeUrl(N1), cookie: true, entry: fresh() });
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].url, CANON);
  assert.equal(r.search, '', `the marker is still in the address bar: ${r.search}`);
  assert.equal(r.entry, null);
  assert.equal(r.me, 1, 'the session is checked before anything starts');
});

test('mounted resume: NOT signed in (401) never starts it — the link goes back in the box', async () => {
  const r = await mountForm({ url: resumeUrl(N1), cookie: true, me: 401, entry: fresh() });
  assert.equal(r.posts.length, 0);
  assert.equal(r.value, CANON);
  assert.doesNotMatch(r.error, /couldn’t check/, 'a 401 is an answer (signed out), not an unknown');
  assert.equal(r.entry, null);
  assert.equal(r.search, '');
});

test('mounted resume: no session cookie never starts it, and never asks the server', async () => {
  const r = await mountForm({ url: resumeUrl(N1), cookie: false, entry: fresh() });
  assert.equal(r.posts.length, 0);
  assert.equal(r.me, 0);
  assert.equal(r.value, CANON);
});

test('mounted resume: a 5xx on the session check never starts it; the error offers a retry', async () => {
  const r = await mountForm({ url: resumeUrl(N1), cookie: true, me: 502, entry: fresh() });
  assert.equal(r.posts.length, 0);
  assert.equal(r.value, CANON);
  assert.match(r.error, /We couldn’t check whether you’re signed in\./);
});

test('mounted resume: another flow\'s nonce, or a marker with no nonce, starts nothing', async () => {
  const a = await mountForm({ url: resumeUrl(N2), cookie: true, entry: fresh(N1) });
  assert.equal(a.posts.length, 0);
  assert.equal(a.entry, null);
  const b = await mountForm({ url: 'http://localhost:3000/?resume=link', cookie: true, entry: fresh(N1) });
  assert.equal(b.posts.length, 0);
  assert.equal(b.search, '');
});

test('mounted: a plain home load (no marker) only refills the box — and clears the saved link', async () => {
  const r = await mountForm({ cookie: true, entry: fresh() });
  assert.equal(r.posts.length, 0);
  assert.equal(r.me, 0);
  assert.equal(r.value, CANON, 'Back from /login keeps the link in the box');
  assert.equal(r.entry, null, 'the link can never start later for whoever signs in next');
});

test('mounted: a replayed marker (entry already used) starts nothing', async () => {
  const r = await mountForm({ url: resumeUrl(N1), cookie: true, entry: null });
  assert.equal(r.posts.length, 0);
});

// ── 4. /login ─────────────────────────────────────────────────────────────────────────────

const limeCount = (html) => (html.match(/background:var\(--accent\)/g) ?? []).length;

test('/login: Google is first and largest, the email paths are folded, and there is one lime action', async () => {
  const render = await loadLoginForm();
  const html = render({});
  const google = html.indexOf('data-testid="login-google"');
  assert.ok(google > -1);
  assert.ok(google < html.indexOf('type="email"'), 'Google comes before the email field');
  assert.ok(google < html.indexOf('Email me a one-time link'));
  assert.match(html, /data-testid="login-google"[^>]*style="[^"]*min-height:56px/);
  assert.match(html, /aria-expanded="false" aria-controls="login-email"[^>]*>Use email instead</);
  assert.match(html, /<div id="login-email" hidden=""/);
  assert.equal(limeCount(html), 1, 'one lime action on the folded view');
  assert.match(html, /data-testid="login-google"[^>]*background:var\(--accent\)/, 'and it is Google');
});

test('/login: the email options open on a tap, and the lime moves to the email form', async () => {
  const { React: R, Form } = await loadLoginFormComponent();
  await withDom(async (dom) => {
    await dom.mount(R.createElement(Form, {}));
    await dom.act(() => dom.find('[data-testid="login-email-toggle"]').click());
    assert.equal(dom.find('#login-email').hidden, false);
    assert.equal(dom.find('[data-testid="login-email-toggle"]').getAttribute('aria-expanded'), 'true');
    // Read by the TEXT colour: every lime button (primaryButton) carries --text-inverse text.
    // (happy-dom keeps a stale `background` shorthand when React swaps style objects; Chromium
    // does not — the background swap is checked there, see the PR.)
    const lime = dom.findAll('button').filter((b) => /color: var\(--text-inverse\)/.test(b.getAttribute('style') ?? ''));
    assert.deepEqual(lime.map((b) => b.textContent.trim()), ['Sign in'], 'one lime action, the email form\'s own');
  });
});

test('/login: an email path or an error opens the email options from the start', async () => {
  const render = await loadLoginForm();
  for (const props of [{ initialMode: 'signup' }, { initialMode: 'reset' }, { initialError: 'auth_callback_failed' }]) {
    const html = render(props);
    assert.doesNotMatch(html, /<div id="login-email" hidden=""/, JSON.stringify(props));
    assert.equal(limeCount(html), 1, JSON.stringify(props));
  }
});

test('/login: a waiting link says so, with the allowance, and offers "Not your song?"; other visits do not', async () => {
  const render = await loadLoginForm();
  const html = render({ returnTo: pendingReturnTo(N1) });
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(text, /Sign in and your song starts straight away\. It uses 1 of your monthly songs\./);
  assert.match(html, /data-testid="login-link-drop"[^>]*>Not your song\? Sign in without it</);
  for (const returnTo of [undefined, '/account', '/jobs/477fb242-695a-4b29-9373-a26b9067a8fa', '/?resume=link', '/?resume=other']) {
    assert.doesNotMatch(render({ returnTo }), /login-link-waiting/, String(returnTo));
  }
});

test('/login: "Not your song?" clears the saved link and the marker; the sign-in then goes home', async () => {
  const { React: R, Form } = await loadLoginFormComponent();
  await withDom(async (dom) => {
    dom.window.localStorage.setItem(PENDING_LINK_KEY, JSON.stringify(fresh()));
    await dom.mount(R.createElement(Form, { returnTo: pendingReturnTo(N1) }));
    await dom.act(() => dom.find('[data-testid="login-link-drop"]').click());
    assert.equal(dom.window.localStorage.getItem(PENDING_LINK_KEY), null);
    assert.equal(dom.find('[data-testid="login-link-waiting"]'), null);
  });
});

test('/login: a different user signing in (not this round trip) or a sign-out clears the saved link', async () => {
  const { React: R, Form } = await loadLoginFormComponent();
  let cb = null;
  globalThis.__loginStub = { onAuth: (f) => { cb = f; } };
  try {
    for (const [props, event, kept] of [
      [{ returnTo: '/account' }, 'SIGNED_IN', false], // another person's ordinary sign-in on this device
      [{}, 'SIGNED_IN', false],
      [{ returnTo: pendingReturnTo(N1) }, 'SIGNED_OUT', false],
      [{ returnTo: pendingReturnTo(N1) }, 'SIGNED_IN', true], // its own round trip: the home form claims it
    ]) {
      await withDom(async (dom) => {
        dom.window.localStorage.setItem(PENDING_LINK_KEY, JSON.stringify(fresh()));
        await dom.mount(R.createElement(Form, props));
        assert.ok(cb, 'the form subscribed to auth changes');
        await dom.act(() => cb(event, null)); // null session: no navigation in this harness
        assert.equal(dom.window.localStorage.getItem(PENDING_LINK_KEY) !== null, kept, `${JSON.stringify(props)} ${event}`);
      });
    }
  } finally {
    delete globalThis.__loginStub;
  }
});

// #934, #945: SIGNED_OUT on /login is an INVOLUNTARY sign-out (a dead session; the Sign out button
// never reaches /login). It clears the account-linked state (lib/forget-local-state.ts, the real
// module through the harness) and, since #945 (Jon 2026-12-14), keeps the device-only data: custom
// part names and unsent buffered edits in every bucket. An ordinary sign-in still drops only the
// saved link: wiping in-flight marks there would defeat the double-start guard (pending-link.ts).
const ACCOUNT_LOCAL_934 = [
  [PENDING_LINK_KEY, JSON.stringify({ url: CANON, at: 1, nonce: 'a'.repeat(32) })],
  ['sl.linkStart:https://www.youtube.com/watch?v=aaaaaaaaaaa', '1700000000000'],
  ['sl.pendingLink.claim', 'tok@1700000000000'],
  ['sl.play.speed.v1.job-a', '0.75'],
  ['sl.play.transpose.v1.job-a', '2'],
  ['sl-last-opened', '{"job-a":1}'],
  ['sl.play.resume.v1', '{"job-a":{"at":47,"name":"Verse","saved":1}}'],
  ['sl.play.partNames.v1:job-a', '{"0":"Verse"}'],
  ['stem-loops-history', '[{"id":"x","at":1}]'],
  ['stem-loops-chord-edit-buffer', '[]'],
  ['stem-loops-chord-edit-buffer:u1', '[{"x":1}]'],
];
// #945: what an involuntary sign-out keeps (device-only), every edit bucket included.
const DEVICE_ONLY_945 = ['sl.play.partNames.v1:job-a', 'stem-loops-chord-edit-buffer', 'stem-loops-chord-edit-buffer:u1'];
const RESIDUE_934 = ['sl.linkStart:https://www.youtube.com/watch?v=aaaaaaaaaaa', 'sl.pendingLink.claim', 'sl.play.speed.v1.job-a', 'sl.play.transpose.v1.job-a', 'sl-last-opened', 'sl.play.resume.v1', 'sl.play.partNames.v1:job-a', 'stem-loops-history', 'stem-loops-chord-edit-buffer'];
const MIXER_934 = [['sl.play.mixer.v1.job-a', '{}'], ['sl.play.mixer.v1.job-b', '{}']];

test('/login (#934, #945): a SIGNED_OUT event clears saved link, residue, per-song settings, history, mixer memory; keeps part names and unsent edits; tells the other tabs', async () => {
  const { React: R, Form } = await loadLoginFormComponent();
  let cb = null;
  globalThis.__loginStub = { onAuth: (f) => { cb = f; } };
  try {
    for (const props of [{}, { returnTo: '/account' }, { returnTo: pendingReturnTo(N1) }]) {
      await withDom(async (dom) => {
        // #945: record the broadcast to the other tabs (happy-dom has no BroadcastChannel of its own).
        const posts = [];
        dom.window.BroadcastChannel = class { constructor(name) { this.name = name; } postMessage(m) { posts.push([this.name, m]); } close() {} };
        for (const [k, v] of ACCOUNT_LOCAL_934) dom.window.localStorage.setItem(k, v);
        dom.window.localStorage.setItem('sl.theme', 'dark');
        // The remembered address (lib/auth/remembered-email.ts) goes on SIGNED_OUT too.
        dom.window.localStorage.setItem('sl.loginEmail', JSON.stringify({ e: 'a@example.com', at: Date.now() }));
        for (const [k, v] of MIXER_934) dom.window.sessionStorage.setItem(k, v);
        dom.window.sessionStorage.setItem('sl.other', '1');
        await dom.mount(R.createElement(Form, props));
        assert.ok(cb, 'the form subscribed to auth changes');
        const left = (st) => Array.from({ length: st.length }, (_, i) => st.key(i)).sort();
        // Only SIGNED_OUT clears: a token refresh, the first session read and the other
        // non-sign-out events leave both storages exactly as they were.
        const before = [left(dom.window.localStorage), left(dom.window.sessionStorage)];
        for (const ev of ['INITIAL_SESSION', 'TOKEN_REFRESHED', 'USER_UPDATED', 'PASSWORD_RECOVERY']) {
          await dom.act(() => cb(ev, null));
          assert.deepEqual([left(dom.window.localStorage), left(dom.window.sessionStorage)], before, `${JSON.stringify(props)}: ${ev} changed local storage`);
        }
        assert.deepEqual(posts, [], 'a non-sign-out event told the other tabs');
        await dom.act(() => cb('SIGNED_OUT', null));
        assert.deepEqual(left(dom.window.localStorage), [...DEVICE_ONLY_945, 'sl.theme'].sort(), `${JSON.stringify(props)}: localStorage after SIGNED_OUT`);
        for (const k of DEVICE_ONLY_945) assert.equal(dom.window.localStorage.getItem(k), ACCOUNT_LOCAL_934.find(([n]) => n === k)[1], `${k} changed`);
        assert.deepEqual(posts, [['sl.signOut.v1', 'clear-mixer-memory']], 'the other tabs were not told');
        assert.deepEqual(left(dom.window.sessionStorage), ['sl.other'], `${JSON.stringify(props)}: the mixer memory survived SIGNED_OUT`);
      });
    }
  } finally {
    delete globalThis.__loginStub;
  }
});

test('/login (#934): an ordinary SIGNED_IN drops only the saved link; residue and mixer memory stay', async () => {
  const { React: R, Form } = await loadLoginFormComponent();
  let cb = null;
  globalThis.__loginStub = { onAuth: (f) => { cb = f; } };
  try {
    await withDom(async (dom) => {
      for (const [k, v] of ACCOUNT_LOCAL_934) dom.window.localStorage.setItem(k, v);
      for (const [k, v] of MIXER_934) dom.window.sessionStorage.setItem(k, v);
      await dom.mount(R.createElement(Form, { returnTo: '/account' }));
      await dom.act(() => cb('SIGNED_IN', null)); // null session: no navigation in this harness
      assert.equal(dom.window.localStorage.getItem(PENDING_LINK_KEY), null, 'the saved link survived a sign-in by someone else');
      for (const k of RESIDUE_934) assert.notEqual(dom.window.localStorage.getItem(k), null, `${k} was wiped on an ordinary sign-in`);
      for (const [k] of MIXER_934) assert.notEqual(dom.window.sessionStorage.getItem(k), null, `${k} was wiped on an ordinary sign-in`);
    });
  } finally {
    delete globalThis.__loginStub;
  }
});

test('/login (#934, #945): the SIGNED_OUT path uses the shared involuntary routine (no second clear routine)', () => {
  const src = code('src/components/LoginForm.tsx');
  assert.match(src, /^import \{ forgetAccountStateOnInvoluntarySignOut \} from '@\/lib\/forget-local-state';$/m);
  assert.match(src, /if \(event === 'SIGNED_OUT'\) forgetAccountStateOnInvoluntarySignOut\(\);/);
  assert.doesNotMatch(src, /clearPendingLinkResidue|clearPerJobPlaySettings|clearMixerMemory|clearHistory|clearAllPartNames|clearBufferedEdits|announceSignOutToOtherTabs/, 'a partial copy of the clear crept into LoginForm');
});

test('account deletion signs out and clears the saved link too', () => {
  // #659: the form clears through the shared lib/forget-local-state.ts (same clear as sign-out),
  // before it signs out; that helper is what clears the saved link.
  const src = code('src/components/DeleteAccountForm.tsx');
  assert.match(src, /forgetLocalUserState\(\);[\s\S]*auth\.signOut\(\{ scope: 'local' \}\)/);
  assert.match(code('src/lib/forget-local-state.ts'), /clearPendingLink\(window\.localStorage\);/);
});

// ── Beta QA S1/S2 (QW-1): a refused start shows the server's reason ─────────────────────────
const QUOTA_BODY = {
  error: 'monthly quota reached', code: 'quota_exceeded', resets_at: '2026-12-01T00:00:00Z',
  error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED',
  message: "You've used all your free songs this month. Your allowance resets at the start of next month.",
};
const ctaText = (dom) => dom.find('#cta')?.textContent ?? '';

test('mounted S1: a link refused for quota (402) shows the server sentence and offers no "Try again"', async () => {
  let cta = '';
  const r = await mountForm({
    cookie: true,
    job: { status: 402, body: QUOTA_BODY },
    after: async (dom) => { await submit(dom, 'https://youtu.be/dQw4w9WgXcQ'); cta = ctaText(dom); },
  });
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.assigns, []);
  assert.match(r.error, /We couldn’t start that song\./);
  assert.match(r.error, /You've used all your free songs this month\. Your allowance resets at the start of next month\./);
  assert.doesNotMatch(r.error, /on our end/);
  assert.doesNotMatch(cta, /Try again/, 'a 402 cannot pass by pressing again');
  assert.match(cta, /Play along/);
});

test('mounted S1: a 402 with no message (an older server) still gets the quota sentence by its code', async () => {
  const r = await mountForm({
    cookie: true,
    job: { status: 402, body: { error: 'monthly quota reached', code: 'quota_exceeded', resets_at: '' } },
    after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ'),
  });
  assert.match(r.error, /You've used all your free songs this month\./);
  assert.doesNotMatch(r.error, /on our end/);
});

test('mounted S2: the burst limit (429) shows the per-client sentence and keeps "Try again"', async () => {
  let cta = '';
  const r = await mountForm({
    cookie: true,
    job: { status: 429, body: { error: 'too many requests', code: 'rate_limit_burst', retry_after_s: 60, error_code: 'RATE_LIMITED', message: "You're sending requests too fast. Wait a minute and try again." } },
    after: async (dom) => { await submit(dom, 'https://youtu.be/dQw4w9WgXcQ'); cta = ctaText(dom); },
  });
  assert.match(r.error, /You're sending requests too fast\. Wait a minute and try again\./);
  assert.doesNotMatch(r.error, /on our end/);
  assert.match(cta, /Try again/, 'a rate limit passes with time');
});

test('mounted: an unnamed 500 still gets the generic line (the fallback is unchanged)', async () => {
  const r = await mountForm({ cookie: true, job: { status: 500, body: {} }, after: (dom) => submit(dom, 'https://youtu.be/dQw4w9WgXcQ') });
  assert.match(r.error, /Something went wrong on our end\. Please try again\./);
});

test('pending link (#889): clearPendingLink leaves the in-flight marks and the claim token (the 60 s guard)', () => {
  // An ENUMERABLE store (real localStorage always has length + key()): without them a scan folded into
  // clearPendingLink would run zero times here and the in-flight marks half of this test would be vacuous.
  const s = store(); s.key = (i) => [...s.m.keys()][i] ?? null; Object.defineProperty(s, 'length', { get: () => s.m.size });
  s.setItem(PENDING_LINK_KEY, '{}'); s.setItem('sl.linkStart:' + CANON, String(Date.now())); s.setItem('sl.pendingLink.claim', 't@1');
  clearPendingLink(s);
  assert.deepEqual([...s.m.keys()], ['sl.linkStart:' + CANON, 'sl.pendingLink.claim']);
  assert.equal(markInFlight(s, CANON, Date.now()), false, 'the guard still refuses a second start');
});
