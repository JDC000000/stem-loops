// 11-29 prod QA, S3 bundle (#555): the items a DOM-less or happy-dom test can reach.
//   QA-04  signed out (no session cookie): the player's ⋯ menu, /history and /sets make NO
//          request to /api/set-lists or /api/library (each could only answer 401, which the
//          browser logs as a console error), and still show their signed-out state.
//   QA-07  /demo/<not a demo> is a 404 whose title is the 404's title (one constant), not "Play along: demo song".
//   QA-09  at the end of the song, ⟲ goes to 0:00 and is named for it.
// The layout items (QA-03, QA-05, QA-06, QA-08) are in real Chromium:
// packages/web-browser-gate/test/s3-player-polish.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 's3-polish-qa',
  entries: [
    'components/play/Player.tsx',
    'components/play/Transport.tsx',
    'components/setlists/AddToSetList.tsx',
    'components/setlists/SetListsIndex.tsx',
    'app/history/page.tsx',
    'lib/play/sections.ts',
    'lib/session-hint.ts',
    'components/chrome/SignedInNav.tsx',
  ],
  overrides: {
    'components/ChordOverlay.tsx': `export const ChordOverlay = () => null; export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
  },
  packages: {
    'next/navigation': 'export const usePathname = () => "/";',
  },
});

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const Player = await import(graph.url('components/play/Player.tsx'));
const T = await import(graph.url('components/play/Transport.tsx'));
const { SetListMenuItem, SetListPicker } = await import(graph.url('components/setlists/AddToSetList.tsx'));
const { SetListsIndex } = await import(graph.url('components/setlists/SetListsIndex.tsx'));
const { default: HistoryPage } = await import(graph.url('app/history/page.tsx'));
const S = await import(graph.url('lib/play/sections.ts'));
const H = await import(graph.url('lib/session-hint.ts'));
const Nav = await import(graph.url('components/chrome/SignedInNav.tsx'));

const SESSION = 'sb-abcd-auth-token=x';

/** Stub fetch and console.error for one body; returns what was asked and logged. */
async function watch(handler, body) {
  const realFetch = globalThis.fetch;
  const realError = console.error;
  const calls = [];
  const errors = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    const [status, json] = handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => json };
  };
  console.error = (...a) => errors.push(a.map(String).join(' '));
  try {
    await body();
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
  return { calls, errors };
}
const settle = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 0)));
const LISTS = [200, { lists: [{ id: 'l1', name: 'JAMS', song_count: 1, updated_at: 'x', has_job: false }] }];

// ═══ QA-04 ═══════════════════════════════════════════════════════════════════════════════

test('QA-04 hasSessionCookie: a Supabase auth cookie with a value (plain or chunked), nothing else; SignedInNav re-exports the same function', () => {
  for (const yes of ['sb-abcd-auth-token=x', 'a=1; sb-abcd-auth-token.0=x', 'a=1;sb-x-y-auth-token=base64-eyJ']) assert.equal(H.hasSessionCookie(yes), true, yes);
  for (const no of ['', 'sl-history=abc', 'sb-abcd-auth-token=', 'sb-abcd-auth-token-code-verifier=x', 'xsb-a-auth-token=1', 'a=sb-x-auth-token=1'])
    assert.equal(H.hasSessionCookie(no), false, no);
  assert.equal(Nav.hasSessionCookie, H.hasSessionCookie);
});

test('QA-04 mayBeSignedIn: false only when the cookie is readable and holds no session; unreadable = ask the server', () => {
  assert.equal(H.mayBeSignedIn(() => ''), false);
  assert.equal(H.mayBeSignedIn(() => 'sl-history=1'), false);
  assert.equal(H.mayBeSignedIn(() => SESSION), true);
  assert.equal(H.mayBeSignedIn(() => { throw new Error('SecurityError'); }), true, 'a throwing cookie getter falls back to the server');
  // The production default reads document.cookie. Under node there is no document at all:
  // the read throws, and the hint must not turn that into "signed out".
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(H.mayBeSignedIn(), true);
});

test('QA-04 mayBeSignedIn() with no argument reads the real document.cookie', async () => {
  await withDom(async (dom) => {
    assert.equal(H.mayBeSignedIn(), false, 'no cookie yet');
    dom.window.document.cookie = SESSION;
    assert.equal(H.mayBeSignedIn(), true, 'the session cookie is seen');
  });
});

test('QA-04 player ⋯ menu signed out: no GET /api/set-lists, no console error; the checklist says to sign in', async () => {
  await withDom(async (dom) => {
    const w = await watch(() => [401, {}], async () => {
      let opened = 0;
      await dom.mount(React.createElement(SetListMenuItem, { itemClassName: 'i', onClose() {}, onOpenPicker: () => (opened += 1) }));
      await settle(dom);
      assert.equal(dom.find('[data-testid="player-add-last"]'), null, 'no "Add to <list>" signed out');
      assert.ok(dom.find('[data-testid="player-add-to-set"]'), '"Add to set list…" is still offered');
      await dom.act(() => dom.find('[data-testid="player-add-to-set"]').click());
      assert.equal(opened, 1, 'it opens the checklist');
      await dom.unmountAll();
      await dom.mount(React.createElement(SetListPicker, { jobId: 'job-1', open: true, onClose() {}, onMessage() {} }));
      await settle(dom);
      assert.match(dom.find('[data-testid="add-set-sign-in"]').textContent, /Set lists belong to an account\. Sign in to make one\./);
      assert.equal(dom.find('[data-testid="player-add-last"]'), null, 'no quick add signed out');
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls, [], 'signed out, nothing is requested');
    assert.deepEqual(w.errors, []);
  });
});

test('QA-04 player ⋯ menu WITH a session cookie still reads the lists (and a stale cookie\'s 401 still says sign in)', async () => {
  await withDom(async (dom) => {
    dom.window.document.cookie = SESSION;
    let status = 200;
    const w = await watch((url) => (status === 200 ? LISTS : [401, {}]), async () => {
      // D6 (audit #2): the menu entry reads nothing; the sheet reads the lists and offers the quick add.
      await dom.mount(React.createElement(SetListMenuItem, { itemClassName: 'i', onClose() {}, onOpenPicker() {} }));
      await settle(dom);
      assert.equal(dom.find('[data-testid="player-add-last"]'), null);
      await dom.unmountAll();
      await dom.mount(React.createElement(SetListPicker, { jobId: 'job-1', open: true, onClose() {}, onMessage() {} }));
      await settle(dom);
      assert.equal(dom.find('[data-testid="player-add-last"]').textContent, 'Add to JAMS');
      await dom.unmountAll();
      status = 401;
      await dom.mount(React.createElement(SetListPicker, { jobId: 'job-1', open: true, onClose() {}, onMessage() {} }));
      await settle(dom);
      assert.ok(dom.find('[data-testid="add-set-sign-in"]'));
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls.map((c) => c.url), ['/api/set-lists?job=job-1', '/api/set-lists?job=job-1']);
  });
});

test('QA-04 /history signed out: no GET /api/library, no console error, "Sign in to see your library"', async () => {
  await withDom(async (dom) => {
    const w = await watch(() => [401, {}], async () => {
      await dom.mount(React.createElement(HistoryPage));
      await settle(dom);
      assert.match(dom.find('[data-testid="history-sign-in"]').textContent, /Sign in to see your library\./);
      // Signed out: no Songs | Set lists tabs and no "+ New song" (both need an account).
      assert.equal(dom.find('[data-testid="library-tabs"]'), null);
      assert.equal(dom.find('[data-testid="history-new-song"]'), null);
      assert.equal(dom.find('h1').textContent, 'Song library');
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.errors, []);
  });
});

// Jon's rule: users never lose their songs. Signed out, /history still lists THIS browser's
// songs (localStorage) — the early return for "no session cookie" must come after they are read.
test('QA-04 /history signed out WITH songs on this browser: they are listed, nothing is requested', async () => {
  const ID = 'bbbbbbbb-0000-4000-8000-00000000000b';
  await withDom(async (dom) => {
    dom.window.localStorage.setItem('stem-loops-history', JSON.stringify([{ id: ID, at: Date.now() - 60_000 }]));
    const w = await watch(() => [401, {}], async () => {
      await dom.mount(React.createElement(HistoryPage));
      await settle(dom);
      assert.ok(dom.find(`a[href="/jobs/${ID}"]`), "this browser's song is listed signed out");
      assert.equal(dom.find('[data-testid="history-sign-in"]'), null, 'not the empty "Sign in" state');
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.errors, []);
  });
});

test('QA-04 /history with a session cookie reads the library', async () => {
  await withDom(async (dom) => {
    dom.window.document.cookie = SESSION;
    const w = await watch(() => [200, { songs: [], entries: [], truncated: false }], async () => {
      await dom.mount(React.createElement(HistoryPage));
      await settle(dom);
      // UI audit 12-23: the title reads "Song library" either way; the signed-in header adds
      // "+ New song" and the Songs | Set lists switch.
      assert.equal(dom.find('h1').textContent, 'Song library');
      assert.ok(dom.find('[data-testid="history-new-song"]'), 'the signed-in header (+ New song)');
      assert.ok(dom.find('[data-testid="library-tabs"]'), 'the signed-in Songs | Set lists switch');
      await dom.unmountAll();
    });
    // 27C S3: plus the effective plan, so a paid viewer sees no Free retention note.
    assert.deepEqual(w.calls.map((c) => c.url), ['/api/library', '/api/entitlements']);
  });
});

test('QA-04 /sets signed out: no GET /api/set-lists, no console error; the Demo set and the signed-out state show', async () => {
  await withDom(async (dom) => {
    const w = await watch(() => [401, {}], async () => {
      await dom.mount(React.createElement(SetListsIndex));
      await settle(dom);
      assert.ok(dom.find('[data-testid="sets-demo"]'), 'the Demo set is listed signed out');
      assert.equal(dom.findAll('[data-testid="sets-row"]').length, 0);
      assert.match(dom.find('[data-testid="sets-index"]').textContent, /[Ss]ign in/);
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.errors, []);
  });
});

test('QA-04 /sets with a session cookie reads the lists', async () => {
  await withDom(async (dom) => {
    dom.window.document.cookie = SESSION;
    const w = await watch(() => LISTS, async () => {
      await dom.mount(React.createElement(SetListsIndex));
      await settle(dom);
      assert.equal(dom.findAll('[data-testid="sets-row"]').length, 1);
      await dom.unmountAll();
    });
    assert.deepEqual(w.calls.map((c) => c.url), ['/api/set-lists']);
  });
});

// ═══ QA-07 ═══════════════════════════════════════════════════════════════════════════════

test('QA-07 /demo/<not a demo>: the 404 keeps the 404 page\'s own title (noindex), never "Play along: demo song"', async () => {
  // Since #598 (#595) the page's generateMetadata titles EVERY slug it 404s (resolveDemo fails);
  // the behaviour through the page is pinned in demo-songs.test.mjs ("#595 every slug the page
  // 404s ..."). Here: that title is ONE constant, equal to app/not-found.tsx's, used by the page.
  const { demoMetadata, DEMO_NOT_FOUND_TITLE } = await import(pathToFileURL(join(WEB, 'src/lib/seo/demo-pages.ts')).href);
  const notFoundTitle = read('src/app/not-found.tsx').match(/title:\s*'([^']+)'/)?.[1];
  assert.equal(notFoundTitle, 'Page not found');
  assert.equal(DEMO_NOT_FOUND_TITLE, notFoundTitle);
  const page = read('src/app/demo/[slug]/page.tsx');
  assert.match(page, /if \(!\(await resolveDemo\(params\.slug\)\)\) return \{ title: DEMO_NOT_FOUND_TITLE, robots: \{ index: false, follow: false \} \};/);
  assert.doesNotMatch(page, /'Page not found'|"Page not found"/, 'a second copy of the 404 title in the page');
  // demoMetadata runs only for a slug that RENDERS: a demo reached by its job id or a case
  // variant is a real page, so it is noindex but NOT titled as a 404.
  for (const slug of ['Lucky-Ticket', '32f99278-0000-4000-8000-000000000000']) {
    const m = demoMetadata(slug);
    assert.equal(m.title, 'Play along: demo song', slug);
    assert.deepEqual(m.robots, { index: false, follow: false }, slug);
  }
  assert.equal(demoMetadata('lucky-ticket').title, 'Play along to Lucky Ticket', 'a catalog slug keeps its title');
});

// ═══ QA-09 ═══════════════════════════════════════════════════════════════════════════════

const SECS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
  { startSec: 66, endSec: 120, label: 'verse' },
];

test('QA-09 restartTarget: ended -> 0:00; a loop still wins; not ended keeps the section rule; the default is "not ended"', () => {
  assert.equal(S.restartTarget(SECS, null, 120, true), 0, 'at the end: the top of the song');
  assert.equal(S.restartTarget(SECS, null, 70, true), 0, 'ended wherever the playhead reads');
  assert.equal(S.restartTarget(SECS, { startSec: 9, endSec: 66 }, 120, true), 9, 'a loop on: its start, ended or not');
  assert.equal(S.restartTarget(SECS, { startSec: 5, endSec: 5 }, 120, true), 0, 'an invalid loop is ignored');
  assert.equal(S.restartTarget(SECS, null, 120, false), 66, 'not ended: the start of the last section, as before');
  assert.equal(S.restartTarget(SECS, null, 120), 66, 'the parameter defaults to not ended');
});

test('QA-09 restartLabel: "the song" only when ended with no loop on', () => {
  assert.equal(T.RESTART_SONG_LABEL, 'Back to the start of the song');
  assert.equal(T.restartLabel('ended', false), 'Back to the start of the song');
  assert.equal(T.restartLabel('ended', true), 'Back to the start of this section');
  for (const st of ['idle', 'loading', 'ready', 'playing', 'error']) assert.equal(T.restartLabel(st, false), 'Back to the start of this section', st);
});

const tr = (p) =>
  renderToStaticMarkup(React.createElement(T.Transport, { status: 'ready', positionSec: 0, durationSec: 120, onPlay() {}, onPause() {}, onSeek() {}, onRestart() {}, ...p }));
const restartOf = (h) => h.match(/<button[^>]*data-testid="transport-restart"[^>]*>/)[0];

test('QA-09 Transport: ⟲ is named (aria-label and title) for the song once ended, for the section otherwise or while looping', () => {
  const end = restartOf(tr({ status: 'ended', positionSec: 120 }));
  assert.match(end, /aria-label="Back to the start of the song"/);
  assert.match(end, /title="Back to the start of the song"/);
  assert.match(restartOf(tr({ status: 'ended', positionSec: 120, loopBand: { startSec: 9, endSec: 66 } })), /aria-label="Back to the start of this section"/);
  const endLoop = restartOf(tr({ status: 'ended', positionSec: 120, loopBand: { startSec: 9, endSec: 66 } }));
  assert.match(endLoop, /title="Back to the start of this section"/, 'ended with a loop on: the tooltip names the section too');
  assert.match(restartOf(tr({ status: 'playing', positionSec: 50 })), /aria-label="Back to the start of this section"[^>]*title="Back to the start of this section"|title="Back to the start of this section"[^>]*aria-label="Back to the start of this section"/);
});

test('QA-09 through the player: at the end, ⟲ seeks to 0 and says so; mid-song it still goes to the section start', async () => {
  const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
  const props = (status, positionSec, seeks, loop = null) => ({
    jobId: 'job-1', phase: { kind: 'ready' }, sections: SECS, title: 'Lucky Ticket', bpm: 100, musicalKey: 'A major',
    snapshot: {
      status, positionSec, durationSec: 120, loop, degraded: null, error: null,
      stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
    },
    onPlay() {}, onPause() {}, onSeek: (t) => seeks.push(t), onGain() {}, onMute() {}, onSolo() {}, onLoop: (r) => loops.push(r),
  });
  const loops = [];
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  try {
    await withDom(async (dom) => {
      const seeks = [];
      await dom.mount(React.createElement(Player.PlayerView, props('ended', 120, seeks)));
      const restart = dom.find('[data-testid="transport-restart"]');
      assert.equal(restart.getAttribute('aria-label'), 'Back to the start of the song');
      await dom.act(() => restart.click());
      assert.deepEqual(seeks, [0], 'ended: the top of the song, not the last section (66)');
      await dom.unmountAll();
      await dom.mount(React.createElement(Player.PlayerView, props('ready', 120, seeks)));
      await dom.act(() => dom.find('[data-testid="transport-restart"]').click());
      assert.deepEqual(seeks, [0, 66], 'paused at the end but not ended: the section rule');
      await dom.unmountAll();
      // Ended with a loop on (the screen's run matches the engine's loop, Part 2 → Part 3):
      // the loop wins — ⟲ goes to its start and is named for the section.
      await dom.mount(React.createElement(Player.PlayerView, props('ended', 120, seeks, { startSec: 9, endSec: 66 })));
      const r = dom.find('[data-testid="transport-restart"]');
      assert.equal(r.getAttribute('aria-label'), 'Back to the start of this section');
      assert.equal(r.getAttribute('title'), 'Back to the start of this section');
      await dom.act(() => r.click());
      assert.deepEqual(seeks, [0, 66, 9], 'ended inside a loop: the loop start, not 0:00');
      await dom.unmountAll();
    });
  } finally {
    delete globalThis.matchMedia;
  }
});
