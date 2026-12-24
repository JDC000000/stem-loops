// 29C set sharing step 2, the bandmate's screens (design v0.1 S3, S4, S5), built against a fixture
// until 30B's routes are live: ready, getting ready with minutes, chords only, and no chart.
// The REAL components are mounted under happy-dom with fetch stubbed per route.
//
// CANNOT COVER: the real sign-up round trip (/signup -> /login -> back to /s/<token>?join=1), the
// routes themselves (30B: set-share-join-pg.test.mjs), or how the chart draws (SharedChart's own).
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { CATCH_UP_COPY, JOIN_COPY } from '../src/lib/set-share-join.ts';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const graph = buildModuleGraph({
  name: 'set-share-bandmate',
  entries: ['components/set-share/JoinSet.tsx', 'components/set-share/BandmateSet.tsx', 'components/set-share/set-share-ui.ts'],
  overrides: {
    'components/share/SharedChart.tsx':
      'export function SharedChart(p) { globalThis.__charts?.add(p.api); return null; }',
  },
});
after(() => rmSync(graph.dir, { recursive: true, force: true }));
const React = (await import('react')).default;
const { JoinSet } = await import(graph.url('components/set-share/JoinSet.tsx'));
const { BandmateSet } = await import(graph.url('components/set-share/BandmateSet.tsx'));
const ui = await import(graph.url('components/set-share/set-share-ui.ts'));

const TOKEN = 'aB3_dE6-gH9jK2mN5pQ8rS1tU4vW7xYz';
const SET = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const MINE = '9e8d7c6b-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const ITEM = (n) => `a0000000-0000-4000-8000-00000000000${n}`;
const JOB = (n) => `b0000000-0000-4000-8000-00000000000${n}`;
/** The share sheet (mounted closed) reads once whether a link is on. Answered "off" and kept out of
 *  `calls`, which count what a tap spends; only this GET: a POST or DELETE there is still unexpected. */
const SHARE_READ = `GET /api/set-lists/${MINE}/share`;
const NO_LINK_ON = { ok: true, status: 200, json: async () => ({ share: null }) };
/** The fixture: one song in each state S5 must show. */
const FIXTURE = {
  id: MINE,
  name: 'Friday at the Fox',
  is_demo: false,
  items: [
    { item_id: ITEM(1), position: 1, source: 'link', title: 'Lucky Ticket', state: 'processing', job_id: JOB(1), eta_min: 1.4 },
    { item_id: ITEM(2), position: 2, source: 'link', title: 'Offline', state: 'expired', job_id: null, chart: true },
    { item_id: ITEM(3), position: 3, source: 'link', title: 'I’m Asking You', state: 'ready', job_id: JOB(3) },
    { item_id: ITEM(4), position: 4, source: 'upload', title: 'Song 4', state: 'unavailable', job_id: null },
  ],
};

function stubFetch(routes) {
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    if (key === SHARE_READ) return NO_LINK_ON;
    calls.push(key);
    const r = routes[key];
    if (!r) throw new Error(`unexpected fetch ${key}`);
    const [status, body] = typeof r === 'function' ? r() : r;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = prev; } };
}
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const qa = (dom, id) => [...dom.window.document.querySelectorAll(`[data-testid="${id}"]`)];
const tap = (dom, el) => dom.act(async () => { el.click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });

// ── back from sign-in on a set they already have, or a full one ───────────────
test('back from sign-in: an earlier joiner and the owner go straight to theirs; a full set joins nobody', async () => {
  for (const [props, want] of [
    [{ mine: { id: MINE, own: false } }, [`/sets/${MINE}`]],
    [{ mine: { id: SET, own: true } }, [`/sets/${SET}`]],
    [{ full: true }, []],
  ]) {
    await withDom(async (dom) => {
      const f = stubFetch({}); // any request throws, and is recorded
      const went = [];
      ui.markJoin(TOKEN);
      try {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, autoJoin: true, go: (h) => went.push(h), ...props }));
        await dom.act();
        assert.deepEqual([went, f.calls], [want, []]);
        assert.equal(ui.takeJoinMark(TOKEN), false, 'the mark is spent');
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('signed out on a full set: "Already joined? Sign in" leaves the mark, so they come back to their copy', async () => {
  await withDom(async (dom) => {
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: false, full: true }));
      const a = q(dom, 'full-signin');
      a.addEventListener('click', (e) => e.preventDefault());
      await tap(dom, a);
      assert.equal(ui.takeJoinMark(TOKEN), true);
    } finally {
      await dom.unmountAll();
    }
  });
});

// ── pure ──────────────────────────────────────────────────────────────────────
test('someone with a copy is told which songs it does not have; a copy with all of them says nothing', async () => {
  for (const [missing, want] of [
    [undefined, null],
    [[], null],
    [['Creep'], /^This set has 1 song we can’t find in your copy:Creep$/],
    [['Creep', 'Offline'], /^This set has 2 songs we can’t find in your copy:Creep, Offline$/],
    [['A', 'B', 'C', 'D', 'E'], /^This set has 5 songs we can’t find in your copy:A, B, C and 2 more$/],
  ]) {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, mine: { id: MINE, own: false }, missing }));
      const said = q(dom, 'copy-missing');
      if (want) assert.match(said.textContent, want);
      else assert.equal(said, null);
      assert.equal(q(dom, 'open-copy').getAttribute('href'), `/sets/${MINE}`);
      await dom.unmountAll();
    });
  }
});

test('S5 status: ready plays, getting ready says minutes, a copied chart says chords now, else nothing', () => {
  assert.deepEqual(FIXTURE.items.map((s) => ui.songStatus(s)), [
    { kind: 'getting-ready', chip: 'Ready in 2 min' },
    { kind: 'chords', chip: null },
    { kind: 'ready', chip: 'Ready' },
    { kind: 'none', chip: null },
  ]);
  assert.deepEqual(ui.songStatus({ ...FIXTURE.items[0], eta_min: undefined }), { kind: 'getting-ready', chip: 'Getting ready' });
  assert.equal(ui.gettingReadyLine(FIXTURE.items[0]), 'Lucky Ticket is getting ready. About 2 min.');
  assert.equal(ui.gettingReadyLine({ ...FIXTURE.items[0], title: 'Radiohead - Creep (Official Video)', eta_min: undefined }), 'Creep is getting ready.', 'the song’s own name');
  assert.equal(ui.firstGettingReady(FIXTURE.items).item_id, ITEM(1));
  // Green means play: the first song that can play, and none before one can.
  assert.deepEqual(ui.primaryAction(FIXTURE.items), { song: FIXTURE.items[2], label: 'Play the set' });
  assert.equal(ui.primaryAction([FIXTURE.items[0], FIXTURE.items[1], FIXTURE.items[3]]), null);
  assert.equal(ui.primaryAction([]), null);
  assert.equal(ui.yourSetLine('bass', 12), 'You play bass · 12 songs');
  assert.equal(ui.yourSetLine(null, 1), '1 song');
});

test('copy: no line about shared songs and free songs (Jon has not decided), no banned words', () => {
  const files = ['set-share-ui.ts', 'JoinSet.tsx', 'PartForSet.tsx', 'BandmateSet.tsx'].map((f) => readFileSync(join(WEB, 'src/components/set-share', f), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''));
  for (const src of files) {
    assert.doesNotMatch(src, /free songs|don.t use your|doesn.t count|won.t count/i);
    assert.doesNotMatch(src, /unlimited|youtube downloader|stem separator|\brip\b/i);
    assert.doesNotMatch(src, /--chord-now/);
  }
  const css = readFileSync(join(WEB, 'src/components/set-share/SetShare.module.css'), 'utf8');
  assert.deepEqual([...css.matchAll(/^\.([\w-]+)[^{]*\{[^}]*var\(--accent\)/gm)].map((m) => m[1]), ['primary'], 'lime is only on the one action');
  assert.equal(ui.signupWithJoin(TOKEN), `/signup?return_to=${encodeURIComponent(`/s/${TOKEN}?join=1`)}`);
});

// ── S3: join ──────────────────────────────────────────────────────────────────
test('S3 signed out: the lime action IS the way to sign-up, with "I have an account" under it; both come back and join', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({});
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'Friday at the Fox', songCount: 12, signedIn: false }));
      assert.equal(q(dom, 'join-cta').textContent, 'Get this set, free');
      assert.equal(q(dom, 'join-cta').getAttribute('href'), ui.signupWithJoin(TOKEN), 'one tap, no second block');
      assert.equal(q(dom, 'join-signin-link').textContent, 'I have an account');
      assert.equal(q(dom, 'join-lead'), null, 'the button makes the offer, no line over it');
      q(dom, 'join-cta').addEventListener('click', (e) => e.preventDefault());
      await tap(dom, q(dom, 'join-cta'));
      assert.equal(ui.takeJoinMark(TOKEN), true, 'the tap leaves the mark that joins on the way back');
      assert.equal(q(dom, 'join-signin-link').getAttribute('href'), ui.signinWithJoin(TOKEN));
      assert.deepEqual(f.calls, [], 'nothing is asked of the server while signed out');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S3 back from sign-up (?join=1): joins once by itself, asks S4, saves the part, opens the copy', async () => {
  await withDom(async (dom) => {
    const went = [];
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: [201, { set: { id: MINE, name: 'Friday at the Fox' }, joined: true, own: false }] });
    try {
      ui.markJoin(TOKEN); // left by the tap on "Sign up free" before the round trip
      await dom.act(async () => {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'Friday at the Fox', songCount: 12, signedIn: true, autoJoin: true, go: (h) => went.push(h) }));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      await dom.act();
      assert.deepEqual(f.calls, [`POST /api/s/${TOKEN}/join`]);
      assert.match(q(dom, 'set-part').textContent, /What do you play\?Songs in Friday at the Fox will open with your part taken out\./);
      assert.equal(dom.window.document.activeElement, q(dom, 'set-part-guitar'), 'focus moves to the first answer');
      await tap(dom, q(dom, 'set-part-bass'));
      assert.equal(dom.window.localStorage.getItem('sl.play.part.v1'), 'bass');
      assert.deepEqual(went, [`/sets/${MINE}`]);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S4 "Decide later" saves nothing; a remembered part or their own set skips S4', async () => {
  await withDom(async (dom) => {
    const went = [];
    let own = false;
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: () => [200, { set: { id: own ? SET : MINE, name: 'Friday at the Fox' }, joined: false, own }] });
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'Friday at the Fox', songCount: 3, signedIn: true, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'join-cta'));
      await tap(dom, q(dom, 'set-part-later'));
      assert.equal(dom.window.localStorage.getItem('sl.play.part.v1'), null);
      assert.deepEqual(went, [`/sets/${MINE}`]);
      await dom.unmountAll();
      own = true;
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'join-cta'));
      assert.deepEqual(went.at(-1), `/sets/${SET}`, 'the owner goes to their own set, no question');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S3 refusals: the route’s plain sentence shows; 401 leads with Sign in; a double tap joins once', async () => {
  await withDom(async (dom) => {
    let answer = [409, { error_code: 'SHARE_FULL', message: 'This set already has 6 bandmates, so no one else can join. You can still look at it here.' }];
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: () => answer });
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, go: () => {} }));
      await dom.act(() => { q(dom, 'join-cta').click(); q(dom, 'join-cta').click(); });
      await dom.act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
      assert.equal(f.calls.length, 1);
      assert.match(q(dom, 'join-error').textContent, /already has 6 bandmates/);
      answer = [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to save this set to your account.' }];
      await tap(dom, q(dom, 'join-cta'));
      // QA R8 (12-24): an expired session says so and leads with Sign in (they have an account), not sign-up.
      assert.equal(q(dom, 'join-signin-again').getAttribute('href'), ui.signinWithJoin(TOKEN), 'an expired session goes to sign-in, not an error');
      assert.equal(q(dom, 'join-signed-out').textContent, 'You were signed out. Sign in to add this set to your set lists.');
      assert.equal(q(dom, 'join-error'), null);
      assert.equal(q(dom, 'join-cta'), null, 'no sign-up button for someone who has an account');
      assert.equal(dom.window.document.activeElement, q(dom, 'join-signin-again'), 'focus is on the way in');
      assert.equal(q(dom, 'join-signed-out').getAttribute('role'), 'alert');
      ui.takeJoinMark(TOKEN);
      q(dom, 'join-signin-again').addEventListener('click', (e) => e.preventDefault());
      await tap(dom, q(dom, 'join-signin-again'));
      assert.equal(ui.takeJoinMark(TOKEN), true, 'the tap leaves the mark that joins the set on the way back from sign-in');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

// ── S5: the set in their account ──────────────────────────────────────────────
test('S5 renders the fixture: same order, a chip per song, the progress line, one lime action', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(BandmateSet, { list: FIXTURE, part: 'bass', go: () => {} }));
    // UI audit 12-23: the meta says it is their copy (the "Your set" kicker line above the title is gone).
    assert.equal(q(dom, 'bandmate-meta').textContent, 'Your copy · You play bass · 4 songs');
    assert.equal(q(dom, 'bandmate-progress').textContent, 'Lucky Ticket is getting ready. About 2 min.');
    assert.deepEqual(qa(dom, 'bandmate-song').map((li) => li.getAttribute('data-kind')), ['getting-ready', 'chords', 'ready', 'none']);
    // No "Chords now" on rows: one line under the name. Beside chords-only songs a ready row shows a
    // play mark (aria-hidden); "Ready" stays for screen readers (sr-only).
    assert.equal(q(dom, 'bandmate-hint').textContent, 'Songs marked ▶ play now. Open another to see if you can get its audio.'); // Song 4 is an upload with no audio (QA R3)
    assert.deepEqual(qa(dom, 'bandmate-chip').map((c) => c.textContent), ['Ready in 2 min', 'Ready']);
    const ready = qa(dom, 'bandmate-chip')[1];
    assert.deepEqual([...ready.children].map((c) => [c.tagName.toLowerCase(), c.getAttribute('aria-hidden'), c.textContent]), [['svg', 'true', ''], ['span', null, 'Ready']]);
    assert.equal(ready.children[1].className, 'srOnly');
    assert.equal(q(dom, 'bandmate-primary').textContent, 'Play the set');
    // Play at the top: the one lime action sits in the header action row, before the song list.
    assert.equal(q(dom, 'bandmate-primary').className, 'primary');
    assert.equal(greens(dom).length, 1, 'one lime action');
    assert.ok(q(dom, 'bandmate-primary').compareDocumentPosition(q(dom, 'bandmate-song')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'Play before the songs');
    await dom.unmountAll();
  });
});

/** The green buttons a person can see (the closed share sheet's "Create link" is hidden). */
const greens = (dom) => [...dom.findAll('.primary')].filter((e) => !e.closest('[hidden]'));

test('S5 no song can play: no green button; once one can, "Play the set" opens the first song that can play', async () => {
  const [making, chords, ready, none] = FIXTURE.items;
  const later = { item_id: ITEM(5), position: 5, source: 'link', title: 'Also ready', state: 'ready', job_id: JOB(5) };
  await withDom(async (dom) => {
    const went = [];
    const view = (items) => React.createElement(BandmateSet, { list: { ...FIXTURE, items }, part: null, go: () => assert.fail('it starts by itself, so it does not just open'), startSet: (id, h) => went.push([id, h]), onEdit: () => {} });
    const host = await dom.mount(view([making, chords, none]));
    assert.equal(q(dom, 'bandmate-share'), null, 'nothing to play yet, nothing to share');
    assert.equal(q(dom, 'bandmate-primary'), null);
    assert.deepEqual(greens(dom), [], 'green means play, and nothing can play yet');
    await dom.rerender(host, view([making, chords, ready, none, later]));
    assert.equal(q(dom, 'bandmate-primary').textContent, 'Play the set');
    assert.deepEqual(greens(dom), [q(dom, 'bandmate-primary')]);
    assert.ok(q(dom, 'bandmate-share'));
    await tap(dom, q(dom, 'bandmate-primary'));
    assert.deepEqual(went, [[JOB(3), `/jobs/${JOB(3)}?set=${MINE}`]]);
    await dom.unmountAll();
  });
});

test('S5 a song being made and one with chords only each have an arrow; the first says it is getting ready', async () => {
  const making = { item_id: ITEM(1), position: 1, source: 'link', title: 'Lucky Ticket', state: 'processing', job_id: JOB(1) };
  await withDom(async (dom) => {
    await dom.mount(React.createElement(BandmateSet, { list: { ...FIXTURE, items: [making, FIXTURE.items[1]] }, part: null, go: () => {} }));
    const rows = qa(dom, 'bandmate-song').map((li) => li.querySelector('button'));
    for (const row of rows) assert.deepEqual([row.lastElementChild.textContent, row.lastElementChild.getAttribute('aria-hidden')], ['›', 'true']);
    assert.equal(rows[0].querySelector('[data-testid="bandmate-chip"]').textContent, 'Getting ready');
    assert.equal(rows[1].querySelector('[data-testid="bandmate-chip"]'), null);
    assert.equal(q(dom, 'bandmate-hint').textContent, 'You can read the chords now. Open a song to get its audio.');
    await dom.unmountAll();
  });
});

test('S5 a row with nothing to play or read says why, in the list; a row with chords or audio does not', async () => {
  const items = [
    ...FIXTURE.items,
    { item_id: ITEM(5), position: 5, source: 'demo', title: 'Demo', state: 'unavailable', job_id: null },
    { item_id: ITEM(6), position: 6, source: 'link', title: 'Never had audio', state: 'expired', job_id: null },
  ];
  await withDom(async (dom) => {
    await dom.mount(React.createElement(BandmateSet, { list: { ...FIXTURE, items }, part: null, go: () => {} }));
    assert.deepEqual(qa(dom, 'bandmate-song').map((li) => li.querySelector('[data-testid="bandmate-gone"]')?.textContent ?? null), [
      null, null, null, 'No chords here right now.', 'This demo song isn’t available right now.', 'Its chords come with its audio.',
    ]);
    await dom.unmountAll();
  });
});

test('S5 taps: ready and getting-ready open the player; chords open the chart and make audio only on "Play along"', async () => {
  await withDom(async (dom) => {
    const went = [];
    const f = stubFetch({ [`POST /api/set-lists/${MINE}/items/${ITEM(2)}/audio`]: [201, { id: JOB(9), status: 'queued' }] });
    try {
      await dom.mount(React.createElement(BandmateSet, { list: FIXTURE, part: null, go: (h) => went.push(h) }));
      const rows = () => qa(dom, 'bandmate-song').map((li) => li.querySelector('button'));
      await tap(dom, rows()[2]);
      await tap(dom, rows()[0]);
      assert.deepEqual(went, [`/jobs/${JOB(3)}?set=${MINE}`, `/jobs/${JOB(1)}?set=${MINE}`]);
      await tap(dom, rows()[1]);
      assert.ok(q(dom, 'bandmate-chart'));
      assert.equal(q(dom, 'bandmate-chart-play').textContent, 'Get the audio');
      assert.deepEqual(f.calls, [], 'reading the chords spends nothing');
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.deepEqual(f.calls, [`POST /api/set-lists/${MINE}/items/${ITEM(2)}/audio`]);
      assert.equal(went.at(-1), `/jobs/${JOB(9)}?set=${MINE}`);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 a song being made whose chart reads: a tap shows the chords, and Play along goes to its player with no request', async () => {
  const item = { ...FIXTURE.items[0], chart: true };
  const list = { ...FIXTURE, items: [item] };
  for (const search of ['', `?song=${ITEM(1)}`]) {
    await withDom(async (dom) => {
      const went = [];
      const f = stubFetch({});
      globalThis.__charts = new Set();
      try {
        const host = await dom.mount(React.createElement(BandmateSet, { list, part: null, go: (h) => went.push(h), swap: () => assert.fail('the address opens the chords too') }));
        if (!search) {
          assert.equal(q(dom, 'bandmate-chip').textContent, 'Ready in 2 min');
          await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
        }
        assert.ok(q(dom, 'bandmate-chart'));
        assert.deepEqual([...globalThis.__charts], [`/api/set-lists/${MINE}/items/${ITEM(1)}/chords`]);
        assert.equal(q(dom, 'bandmate-no-chart'), null);
        assert.match(q(dom, 'bandmate-chart').textContent, /Lucky Ticket is getting ready\. About 2 min\./);
        assert.doesNotMatch(q(dom, 'bandmate-chart').textContent, /Uses 1 of your monthly songs/);
        assert.equal(q(dom, 'bandmate-chart-play').textContent, 'See how far it is');
        assert.deepEqual(went, []);
        await tap(dom, q(dom, 'bandmate-chart-play'));
        assert.deepEqual(went, [`/jobs/${JOB(1)}?set=${MINE}`]);
        assert.deepEqual(f.calls, []);
        // It became ready meanwhile (the page read the set again): nothing is getting ready any more.
        await dom.rerender(host, React.createElement(BandmateSet, { list: { ...list, items: [{ ...item, state: 'ready', chart: undefined }] }, part: null, go: (h) => went.push(h) }));
        assert.doesNotMatch(q(dom, 'bandmate-chart').textContent, /getting ready/);
      } finally { delete globalThis.__charts; f.restore(); await dom.unmountAll(); }
    }, { url: `http://localhost:3000/sets/${MINE}${search}` });
  }
});

test('S5 a demo set’s song says it does not count; any other song says it does', async () => {
  for (const [title, note] of [['So What · Miles Davis', /Demo songs don’t count toward your monthly songs\./], ['So What', /Uses 1 of your monthly songs, unless you already have it\./]]) {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(BandmateSet, { list: { ...FIXTURE, items: [{ item_id: ITEM(5), position: 0, source: 'link', title, state: 'expired', job_id: null }] }, part: null, go: () => {} }));
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      assert.match(q(dom, 'bandmate-chart').textContent, note);
      if (/Miles/.test(title)) assert.doesNotMatch(q(dom, 'bandmate-chart').textContent, /Uses 1 of/);
      await dom.unmountAll();
    });
  }
});

test('S5 an uploaded song: its view says why up front, with no Play along and no request', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({});
    try {
      await dom.mount(React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => assert.fail('must not navigate') }));
      await tap(dom, qa(dom, 'bandmate-song')[3].querySelector('button'));
      assert.equal(q(dom, 'bandmate-no-chart').textContent, 'No chords here right now.');
      assert.equal(q(dom, 'bandmate-no-link').textContent, 'This song has no link, so we can’t make its audio here. To play it, upload the song yourself and add it to this set. It goes in as a new song at the end, so you can then take this one out with “Edit”.');
      assert.equal(dom.window.document.querySelector('[data-testid="bandmate-chart-play"]'), null);
      // QA R3 (12-24): the line says to upload their own copy, so the way to do that is right under it.
      assert.equal(q(dom, 'bandmate-upload-own').getAttribute('href'), '/#tool');
      assert.equal(q(dom, 'bandmate-upload-own').textContent, 'Upload a song');
      assert.deepEqual(f.calls, []);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 a link song with no chart yet: a row tap only opens its view; Get the audio (one of their songs) makes it', async () => {
  const LINKED = { ...FIXTURE, items: [{ item_id: ITEM(5), position: 1, source: 'link', title: 'Song 5', state: 'expired', job_id: null }] };
  await withDom(async (dom) => {
    const went = [];
    const f = stubFetch({ [`POST /api/set-lists/${MINE}/items/${ITEM(5)}/audio`]: [409, { error_code: 'AT_CAPACITY', message: 'We’re busy. Try again in a minute.' }] });
    try {
      await dom.mount(React.createElement(BandmateSet, { list: LINKED, part: null, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      assert.deepEqual(f.calls, [], 'a plain row tap spends nothing');
      // UI audit 12-23: the button sits above the chart (or its "no chart yet" line), not under it.
      assert.match(q(dom, 'bandmate-chart').textContent, /Get the audio.*Uses 1 of your monthly songs, unless you already have it\.Its chords come with its audio\./);
      assert.ok(q(dom, 'bandmate-chart-play').compareDocumentPosition(q(dom, 'bandmate-no-chart')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'the button before the no-chart line');
      assert.equal(dom.window.document.activeElement.tagName, 'H1', 'focus moves to the song’s heading');
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.equal(f.calls.length, 1);
      assert.match(q(dom, 'bandmate-chart').textContent, /We’re busy\. Try again in a minute\./);
      assert.deepEqual(went, []);
      await tap(dom, q(dom, 'bandmate-back'));
      assert.equal(dom.window.document.activeElement, q(dom, 'bandmate-song').querySelector('button'), 'back: focus returns to the row');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 "Edit" hands over to the usual controls', async () => {
  await withDom(async (dom) => {
    let edited = 0;
    await dom.mount(React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => {}, onEdit: () => { edited += 1; } }));
    // UI audit 12-23: Edit sits in the header action row (title, meta, the one line about the songs,
    // then Play, Share and Edit), and "‹ Set lists" leads back, as on the owner's page.
    assert.equal(q(dom, 'bandmate-meta').nextElementSibling, q(dom, 'bandmate-hint'));
    const row = q(dom, 'bandmate-hint').nextElementSibling;
    assert.equal(q(dom, 'bandmate-edit').parentElement, row, 'Edit in the header action row, right under the title, meta and hint');
    assert.deepEqual([...row.children].map((c) => c.dataset.testid), ['bandmate-primary', 'bandmate-share', 'bandmate-edit']);
    assert.equal(q(dom, 'bandmate-edit').textContent, 'Edit');
    assert.equal(q(dom, 'bandmate-title').previousElementSibling, q(dom, 'bandmate-sets-back'), '"‹ Set lists" first');
    assert.equal(q(dom, 'bandmate-sets-back').textContent, '‹ Set lists');
    assert.equal(q(dom, 'bandmate-sets-back').getAttribute('href'), '/sets');
    await tap(dom, q(dom, 'bandmate-edit'));
    assert.equal(edited, 1);
    await dom.unmountAll();
  });
});

test('S3 ?join=1 is taken off the address before the join, so a passed-on copy cannot join again', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: [200, { set: { id: MINE, name: 'x' }, joined: false, own: false }] });
    try {
      dom.window.localStorage.setItem('sl.play.part.v1', 'keys');
      ui.markJoin(TOKEN);
      await dom.act(async () => {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, autoJoin: true, go: () => {} }));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      assert.equal(dom.window.location.href, `http://localhost:3000/s/${TOKEN}?x=1`);
      assert.deepEqual(f.calls, [`POST /api/s/${TOKEN}/join`]);
    } finally { f.restore(); await dom.unmountAll(); }
  }, { url: `http://localhost:3000/s/${TOKEN}?join=1&x=1` });
});

test('S5 the chart of a copied song is read from the member route, not the public share route', () => {
  const src = readFileSync(join(WEB, 'src/components/set-share/BandmateSet.tsx'), 'utf8');
  assert.match(src, /<SharedChart token="" itemId=\{song\.item_id\} api=\{itemChordsApi\(list\.id, song\.item_id\)\} goneText=\{CHART_GONE\} \/>/);
  const chart = readFileSync(join(WEB, 'src/components/share/SharedChart.tsx'), 'utf8');
  assert.match(chart, /fetch\(api \?\? sharedChordsApi\(token, itemId\)/);
});

test('S3 ?join=1 without this browser’s mark (a passed-on or typed address) joins nobody: the button shows', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({});
    try {
      await dom.act(async () => {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, autoJoin: true, go: () => {} }));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      assert.deepEqual(f.calls, [], 'no join without the mark');
      assert.equal(dom.window.location.href, `http://localhost:3000/s/${TOKEN}`);
      assert.equal(q(dom, 'join-cta').textContent, 'Add to my set lists');
    } finally { f.restore(); await dom.unmountAll(); }
  }, { url: `http://localhost:3000/s/${TOKEN}?join=1` });
});

test('?join=1 without this browser’s mark does not send an owner or an earlier joiner away: their link shows', async () => {
  for (const [mine, id] of [[{ id: SET, own: true }, 'open-own-set'], [{ id: MINE, own: false }, 'open-copy']]) {
    await withDom(async (dom) => {
      const f = stubFetch({});
      const went = [];
      try {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, mine, autoJoin: true, go: (h) => went.push(h) }));
        await dom.act();
        assert.deepEqual([went, f.calls], [[], []]);
        assert.equal(q(dom, id).getAttribute('href'), `/sets/${mine.id}`);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('every state of the join block is the one bar: the set page and the song page show it the same way', async () => {
  for (const [id, props] of [['join-bar', {}], ['have-copy', { mine: { id: MINE, own: false } }], ['set-full', { full: true }]]) {
    await withDom(async (dom) => {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, ...props }));
      assert.deepEqual(q(dom, id).className.split(' '), ['bar'], id);
      await dom.unmountAll();
    });
  }
});

test('a bandmate\u2019s song: green and "Play along" only when it plays now; getting or waiting for the audio is the quiet button', async () => {
  const at = (state, job_id, chart) => ({ item_id: ITEM(5), position: 0, source: 'link', title: 'Song 5', state, job_id, chart });
  for (const [song, label, green, note] of [
    [at('expired', null, true), 'Get the audio', false, 'Uses 1 of your monthly songs, unless you already have it.'],
    [at('processing', 'job-5', true), 'See how far it is', false, null],
    [at('ready', 'job-5', true), 'Play along', true, null],
  ]) {
    await withDom(async (dom) => {
      const went = [];
      const f = stubFetch({});
      try {
        // Opened while it had only chords; the list then learns the state under test.
        const el = (s) => React.createElement(BandmateSet, { list: { ...FIXTURE, items: [s] }, part: null, go: (h) => went.push(h) });
        const host = await dom.mount(el(at('expired', null, true)));
        await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
        await dom.rerender(host, el(song));
        const b = q(dom, 'bandmate-chart-play');
        assert.equal(b.textContent, label);
        assert.equal(b.className.split(' ').includes('primary'), green, `${label}: green`);
        assert.equal(b.querySelector('svg') !== null, green, `${label}: the play mark`);
        const row = b.parentElement;
        if (note) assert.ok(row.textContent.includes(note), row.textContent);
        else assert.doesNotMatch(row.textContent, /Uses 1 of your songs/, 'no price on something that costs nothing');
        // The chords come right after this one line.
        const chart = q(dom, 'shared-chart') ?? q(dom, 'shared-chart-message') ?? q(dom, 'bandmate-no-chart');
        if (chart) assert.ok(row.compareDocumentPosition(chart) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
        if (green) {
          await tap(dom, b);
          assert.deepEqual(went, [`/jobs/job-5?set=${MINE}`]);
          assert.ok(!f.calls.some((c) => c.startsWith('POST')), 'nothing is made or spent');
        }
      } finally { f.restore(); await dom.unmountAll(); }
    });
  }
});

test('S3 signed out with ?join=1 and a mark: no request; the link taps leave the mark, spent on first read', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({});
    try {
      ui.markJoin(TOKEN);
      await dom.act(async () => {
        await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: false, autoJoin: true, go: () => {} }));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      assert.deepEqual(f.calls, []);
      assert.equal(ui.takeJoinMark(TOKEN), false, 'the mark was spent by the visit');
      q(dom, 'join-signin-link').addEventListener('click', (e) => e.preventDefault());
      await tap(dom, q(dom, 'join-signin-link'));
      assert.equal(ui.takeJoinMark(TOKEN), true);
      assert.equal(ui.takeJoinMark(TOKEN), false, 'one use');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S3 busy: aria-disabled with a status line, two fast taps join once, and it stays busy once the set opens', async () => {
  await withDom(async (dom) => {
    const went = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: [200, { set: { id: MINE, name: 'x' }, joined: true, own: true }] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (...a) => { await gate; return inner(...a); };
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'join-cta'));
      assert.equal(q(dom, 'join-cta').getAttribute('aria-disabled'), 'true');
      assert.equal(q(dom, 'join-cta').hasAttribute('disabled'), false, 'still focusable');
      assert.equal(q(dom, 'join-status').textContent, ui.JOINING);
      await tap(dom, q(dom, 'join-cta'));
      await dom.act(async () => { release(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
      assert.deepEqual(f.calls, [`POST /api/s/${TOKEN}/join`]);
      assert.deepEqual(went, [`/sets/${MINE}`]);
      assert.equal(q(dom, 'join-cta').getAttribute('aria-disabled'), 'true', 'busy until the page goes');
      await dom.act(async () => {
        const e = new dom.window.Event('pageshow');
        Object.defineProperty(e, 'persisted', { value: true });
        dom.window.dispatchEvent(e);
      });
      assert.equal(q(dom, 'join-cta').hasAttribute('aria-disabled'), false, 'live again after a back to this page');
    } finally { globalThis.fetch = inner; f.restore(); await dom.unmountAll(); }
  });
});

test('S5 Play along: two fast taps make one request; it stays busy once the player opens', async () => {
  const LINKED = { ...FIXTURE, items: [{ item_id: ITEM(5), position: 1, source: 'link', title: 'Song 5', state: 'expired', job_id: null }] };
  await withDom(async (dom) => {
    const went = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const f = stubFetch({ [`POST /api/set-lists/${MINE}/items/${ITEM(5)}/audio`]: [201, { id: JOB(5), status: 'queued' }] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (...a) => { await gate; return inner(...a); };
    try {
      await dom.mount(React.createElement(BandmateSet, { list: LINKED, part: null, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      const row = q(dom, 'bandmate-chart-play').parentElement;
      assert.ok(row.textContent.includes(ui.GET_AUDIO_NOTE), 'the cost, before the tap');
      await tap(dom, q(dom, 'bandmate-chart-play'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.equal(q(dom, 'bandmate-status').textContent, ui.OPENING);
      assert.ok(!row.textContent.includes(ui.GET_AUDIO_NOTE), 'one line at a time: the cost gives way to what is happening');
      await dom.act(async () => { release(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
      assert.equal(f.calls.length, 1, 'one request');
      assert.equal(went.length, 1);
      assert.match(went[0], new RegExp(JOB(5)));
      assert.equal(q(dom, 'bandmate-chart-play').getAttribute('aria-disabled'), 'true');
    } finally { globalThis.fetch = inner; f.restore(); await dom.unmountAll(); }
  });
});

test('S5 a song that becomes ready while its view is open plays, with no request; a demo song with nothing to play has no Play along', async () => {
  const one = (item) => ({ ...FIXTURE, items: [item] });
  const WAITING = { item_id: ITEM(6), position: 1, source: 'link', title: 'Song 6', state: 'expired', job_id: null, chart: true };
  await withDom(async (dom) => {
    const went = [];
    const f = stubFetch({});
    try {
      const view = await dom.mount(React.createElement(BandmateSet, { list: one(WAITING), part: null, go: (h) => went.push(h) }));
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      await dom.rerender(view, React.createElement(BandmateSet, { list: one({ ...WAITING, state: 'ready', job_id: JOB(6) }), part: null, go: (h) => went.push(h) }));
      assert.ok(q(dom, 'bandmate-chart'), 'the view stays open on the fresh list');
      assert.equal(q(dom, 'bandmate-chart-play').textContent, 'Play along');
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.deepEqual(f.calls, []);
      assert.equal(went.length, 1);
      assert.match(went[0], new RegExp(JOB(6)));
      await dom.rerender(view, React.createElement(BandmateSet, { list: one({ item_id: ITEM(7), position: 1, source: 'demo', title: 'Demo', state: 'unavailable', job_id: null }), part: null, go: () => {} }));
      assert.ok(q(dom, 'bandmate-set'), 'the open song left the set: back to the list');
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      assert.equal(q(dom, 'bandmate-no-link').textContent, ui.DEMO_GONE);
      assert.equal(q(dom, 'bandmate-chart-play'), null);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 Play along, then Back and another song before the answer: the second song is not busy and the first answer opens nothing (#1039 H33)', async () => {
  const TWO = { ...FIXTURE, items: [
    { item_id: ITEM(5), position: 1, source: 'link', title: 'Song 5', state: 'expired', job_id: null },
    { item_id: ITEM(6), position: 2, source: 'link', title: 'Song 6', state: 'expired', job_id: null },
  ] };
  await withDom(async (dom) => {
    const went = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const f = stubFetch({ [`POST /api/set-lists/${MINE}/items/${ITEM(5)}/audio`]: [201, { id: JOB(5), status: 'queued' }] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (...a) => { await gate; return inner(...a); };
    try {
      await dom.mount(React.createElement(BandmateSet, { list: TWO, part: null, go: (h) => went.push(h) }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.equal(q(dom, 'bandmate-status').textContent, ui.OPENING);
      await tap(dom, q(dom, 'bandmate-back'));
      await tap(dom, qa(dom, 'bandmate-song')[1].querySelector('button'));
      assert.match(q(dom, 'bandmate-chart').textContent, /Song 6/);
      assert.equal(q(dom, 'bandmate-chart-play').hasAttribute('aria-disabled'), false, 'the second song is not busy');
      assert.equal(q(dom, 'bandmate-status').textContent, '');
      await dom.act(async () => { release(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
      assert.deepEqual(went, [], 'the first song’s answer opens nothing');
      assert.match(q(dom, 'bandmate-chart').textContent, /Song 6/);
    } finally { globalThis.fetch = inner; f.restore(); await dom.unmountAll(); }
  });
});

test('S5 status lines stay in the page while empty, so a screen reader hears what they say next (#1039 H33)', () => {
  const css = readFileSync(join(WEB, 'src/components/set-share/SetShare.module.css'), 'utf8');
  assert.doesNotMatch(css, /\.note:empty\s*\{[^}]*display:\s*none/);
});

// Each of these fails if one line of the stale-request guard (#1039 H33, #1071 R1) is taken out.
function gatedFetch(routes) {
  const gates = {};
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    if (key === SHARE_READ) return NO_LINK_ON;
    calls.push(key);
    const r = routes[key];
    if (!r) throw new Error(`unexpected fetch ${key}`);
    await new Promise((res) => { gates[key] = res; });
    if (r === 'throw') throw new Error('offline');
    const [status, body] = r;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, open: (key) => gates[key]?.(), restore: () => { globalThis.fetch = prev; } };
}
const AUDIO = (n) => `POST /api/set-lists/${MINE}/items/${ITEM(n)}/audio`;
const PAIR = { ...FIXTURE, items: [
  { item_id: ITEM(5), position: 1, source: 'link', title: 'Song 5', state: 'expired', job_id: null },
  { item_id: ITEM(6), position: 2, source: 'link', title: 'Song 6', state: 'expired', job_id: null },
] };
const drain = (dom) => dom.act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });

test('S5 stale guard: after Back, the next song can start its own Play along at once (settle frees the busy flag)', async () => {
  await withDom(async (dom) => {
    const f = gatedFetch({ [AUDIO(5)]: [201, { id: JOB(5) }], [AUDIO(6)]: [201, { id: JOB(6) }] });
    try {
      await dom.mount(React.createElement(BandmateSet, { list: PAIR, part: null, go: () => {} }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      await tap(dom, q(dom, 'bandmate-back'));
      await tap(dom, qa(dom, 'bandmate-song')[1].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      assert.deepEqual(f.calls, [AUDIO(5), AUDIO(6)], 'the second song’s tap is not swallowed');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 stale guard: a stale request that ends (well or badly) leaves the next song’s busy state and screen alone', async () => {
  for (const first of ['throw', [500, { message: 'Nope' }], [201, { id: JOB(5) }]]) {
    await withDom(async (dom) => {
      const went = [];
      const f = gatedFetch({ [AUDIO(5)]: first, [AUDIO(6)]: [201, { id: JOB(6) }] });
      try {
        await dom.mount(React.createElement(BandmateSet, { list: PAIR, part: null, go: (h) => went.push(h) }));
        await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
        await tap(dom, q(dom, 'bandmate-chart-play'));
        await tap(dom, q(dom, 'bandmate-back'));
        await tap(dom, qa(dom, 'bandmate-song')[1].querySelector('button'));
        await tap(dom, q(dom, 'bandmate-chart-play'));
        f.open(AUDIO(5));
        await drain(dom);
        assert.equal(q(dom, 'bandmate-error'), null, 'no error from the old song (catch guard)');
        assert.equal(q(dom, 'bandmate-chart-play').getAttribute('aria-disabled'), 'true', 'song 6 is still busy (finally guard)');
        assert.equal(q(dom, 'bandmate-status').textContent, ui.OPENING);
        assert.deepEqual(went, [], 'the old answer opens nothing');
        f.open(AUDIO(6));
        await drain(dom);
        assert.equal(went.length, 1);
        assert.match(went[0], new RegExp(JOB(6)));
      } finally { f.restore(); await dom.unmountAll(); }
    });
  }
});

test('S5 a stale answer that made the audio is kept: opening that song again plays it, with no second request', async () => {
  await withDom(async (dom) => {
    const went = [];
    const f = gatedFetch({ [AUDIO(5)]: [201, { id: JOB(5) }] });
    try {
      await dom.mount(React.createElement(BandmateSet, { list: PAIR, part: null, go: (h) => went.push(h) }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      await tap(dom, q(dom, 'bandmate-back'));
      f.open(AUDIO(5));
      await drain(dom);
      assert.deepEqual(went, []);
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      assert.equal(went.length, 1, 'the row now opens the player');
      assert.match(went[0], new RegExp(JOB(5)));
      assert.deepEqual(f.calls, [AUDIO(5)], 'no second request');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 a kept job the list later shows as failed or expired does not open: the chart does (#1071 R3)', async () => {
  await withDom(async (dom) => {
    const went = [];
    const f = gatedFetch({ [AUDIO(5)]: [201, { id: JOB(5) }] });
    try {
      const view = await dom.mount(React.createElement(BandmateSet, { list: PAIR, part: null, go: (h) => went.push(h) }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      await tap(dom, q(dom, 'bandmate-back'));
      f.open(AUDIO(5));
      await drain(dom);
      const failed = { ...PAIR, items: [{ ...PAIR.items[0], state: 'failed', job_id: JOB(5) }, PAIR.items[1]] };
      await dom.rerender(view, React.createElement(BandmateSet, { list: failed, part: null, go: (h) => went.push(h) }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      assert.deepEqual(went, [], 'no dead player');
      assert.ok(q(dom, 'bandmate-chart'), 'the chart opens');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 the open song leaves the set on a reload while Play along runs: back to the list, nothing busy, the answer opens nothing', async () => {
  await withDom(async (dom) => {
    const went = [];
    const f = gatedFetch({ [AUDIO(5)]: [201, { id: JOB(5) }] });
    try {
      const view = await dom.mount(React.createElement(BandmateSet, { list: PAIR, part: null, go: (h) => went.push(h) }));
      await tap(dom, qa(dom, 'bandmate-song')[0].querySelector('button'));
      await tap(dom, q(dom, 'bandmate-chart-play'));
      await dom.rerender(view, React.createElement(BandmateSet, { list: { ...PAIR, items: [PAIR.items[1]] }, part: null, go: (h) => went.push(h) }));
      await drain(dom);
      assert.ok(q(dom, 'bandmate-set'), 'back to the list');
      f.open(AUDIO(5));
      await drain(dom);
      assert.deepEqual(went, []);
      await tap(dom, q(dom, 'bandmate-song').querySelector('button'));
      assert.equal(q(dom, 'bandmate-chart-play').hasAttribute('aria-disabled'), false);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

// ── the phone's Back (lib/ui/back-to-close.ts) ────────────────────────────────
const settled = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 30)));
const depthOf = (dom) => dom.window.history.state?.sheetDepth ?? 0;
const pressBack = async (dom) => { await dom.act(() => { dom.window.history.back(); }); await settled(dom); };

test('S5 Back closes a song opened from the list; "Back to the set" leaves no spare Back; an entry left behind is stepped over', async () => {
  await withDom(async (dom) => {
    const el = React.createElement(React.StrictMode, null, React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => {} }));
    dom.window.history.replaceState({ __NA: true, sheetDepth: 0 }, '');
    dom.window.history.pushState({ __NA: true, sheetDepth: 1 }, ''); // left behind: Play along, then Back
    await dom.mount(el);
    await settled(dom);
    assert.equal(depthOf(dom), 0, 'stepped over, with no song open');
    const row = () => qa(dom, 'bandmate-song')[1].querySelector('button');
    for (const leave of [() => pressBack(dom), () => tap(dom, q(dom, 'bandmate-back'))]) {
      await tap(dom, row());
      await settled(dom);
      assert.ok(q(dom, 'bandmate-chart'));
      assert.equal(depthOf(dom), 1);
      await leave();
      await settled(dom);
      assert.ok(q(dom, 'bandmate-set'), 'the set is showing');
      assert.equal(depthOf(dom), 0);
      assert.equal(dom.window.document.activeElement, row(), 'focus is on the song’s row');
    }
    await dom.unmountAll();
  });
});

test('S5 /sets/<id>?song=<item> opens that song’s chords with no extra Back entry, Next goes on, and "Back to the set" clears the address', async () => {
  await withDom(async (dom) => {
    const mount = () => dom.mount(React.createElement(React.StrictMode, null, React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => {} })));
    dom.window.history.replaceState({ __NA: true, tree: 'kept' }, '');
    await mount();
    await settled(dom);
    assert.match(q(dom, 'bandmate-chart').querySelector('h1').textContent, /Offline/);
    assert.equal(depthOf(dom), 0, 'Back leaves this page for the one before it');
    assert.equal(q(dom, 'set-next').getAttribute('href'), `/jobs/${JOB(3)}?set=${MINE}`);
    assert.equal(q(dom, 'set-next-text').textContent, '2 of 4 · Friday at the Fox');
    await tap(dom, q(dom, 'bandmate-back'));
    await settled(dom);
    assert.equal(dom.window.document.activeElement, qa(dom, 'bandmate-song')[1].querySelector('button'));
    assert.equal(dom.window.location.href, `http://localhost:3000/sets/${MINE}?x=1`);
    assert.equal(dom.window.history.state.tree, 'kept');
    await dom.unmountAll();
    await mount();
    assert.ok(q(dom, 'bandmate-set'), 'the set again, not the song');
    await dom.unmountAll();
  }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(2)}&x=1` });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => {} }));
    await settled(dom);
    assert.ok(q(dom, 'bandmate-set'), 'a song that is not in the set opens the set');
    assert.equal(dom.window.location.search, '');
    await dom.unmountAll();
  }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(9)}` });
});

test('a full set that shows no chords promises none when the last seat goes during the tap', async () => {
  await withDom(async (dom) => {
    const f = stubFetch({ [`POST /api/s/${TOKEN}/join`]: () => [409, { error_code: 'SHARE_FULL', message: JOIN_COPY.SHARE_FULL }] });
    try {
      await dom.mount(React.createElement(JoinSet, { token: TOKEN, setName: 'x', songCount: 3, signedIn: true, chords: false, go: () => assert.fail('must not navigate') }));
      await tap(dom, q(dom, 'join-cta'));
      assert.equal(q(dom, 'join-error').textContent, 'This set already has 6 bandmates, so no one else can join. You can still look at it here.');
      assert.doesNotMatch(q(dom, 'join-error').textContent + ui.SET_FULL, /chord/i);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('S5 Back to /sets/<id>?song=<item> with audio stays on the song; a tap, a link or a reload goes on to the player', async () => {
  for (const [type, want] of [['back_forward', []], ['navigate', [`/jobs/${JOB(1)}?set=${MINE}`]], ['reload', [`/jobs/${JOB(1)}?set=${MINE}`]]]) {
    await withDom(async (dom) => {
      const swapped = [];
      const real = performance.getEntriesByType;
      performance.getEntriesByType = (kind) => (kind === 'navigation' ? [{ type }] : []);
      try {
        await dom.mount(React.createElement(React.StrictMode, null, React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => {}, swap: (h) => swapped.push(h) })));
        await settled(dom);
        assert.deepEqual(swapped, want, type);
        if (type === 'back_forward') assert.ok(q(dom, 'bandmate-chart-play'), 'the song, with its Play along');
      } finally {
        performance.getEntriesByType = real;
        await dom.unmountAll();
      }
    }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(1)}` });
  }
});

test('S5 /sets/<id>?song=<item> with audio opens the player in place of this address; a chords-only one stays, also when its audio comes', async () => {
  for (const n of [1, 3]) {
    await withDom(async (dom) => {
      const swapped = [];
      const el = React.createElement(BandmateSet, { list: FIXTURE, part: null, go: () => assert.fail('must not add to the history'), swap: (h) => swapped.push(h) });
      await dom.mount(React.createElement(React.StrictMode, null, el));
      await settled(dom);
      assert.deepEqual(swapped, [`/jobs/${JOB(n)}?set=${MINE}`]);
      await dom.unmountAll();
    }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(n)}` });
  }
  await withDom(async (dom) => {
    const swapped = [];
    let setList;
    const Host = () => {
      const [list, set] = React.useState(FIXTURE);
      setList = set;
      return React.createElement(BandmateSet, { list, part: null, go: () => {}, swap: (h) => swapped.push(h) });
    };
    await dom.mount(React.createElement(Host));
    await settled(dom);
    await dom.act(() => setList({ ...FIXTURE, items: FIXTURE.items.map((s) => (s.item_id === ITEM(2) ? { ...s, state: 'ready', job_id: JOB(2) } : s)) }));
    await settled(dom);
    assert.deepEqual(swapped, []);
    assert.ok(q(dom, 'bandmate-chart'));
    // Reading order: the heading, the audio button, the chords, then where they are in the set and Next,
    // as on the shared song page (design jury, 2026-12-24; it was right after the heading, #1039 H36).
    const page = q(dom, 'bandmate-chart');
    const place = (sel) => [...page.children].findIndex((e) => e.matches(sel) || e.querySelector(sel));
    const order = ['h1', '[data-testid="bandmate-chart-play"]', '[data-testid="set-next-row"]'].map(place);
    assert.ok(order[0] >= 0 && order.every((n, i) => i === 0 || n > order[i - 1]), `order: ${order}`);
    assert.equal(order.at(-1), page.children.length - 1, 'Next is the last thing on the page');
    // (The chart is a stub that draws nothing here, so its place is read from the source.)
    const src = readFileSync(new URL('../src/components/set-share/BandmateSet.tsx', import.meta.url), 'utf8');
    assert.ok(src.indexOf('<SharedChart ') > 0 && src.indexOf('<SharedChart ') < src.indexOf('<SetNextRow '), 'the chords come before Next');
    await dom.unmountAll();
  }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(2)}` });
});

test('a bandmate\u2019s song: the next song is named without "(chords only)", in the row and in the link name', async () => {
  const at = (n, title) => ({ item_id: ITEM(n), position: n, source: 'link', title, state: 'expired', job_id: null, chart: true });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(BandmateSet, { list: { ...FIXTURE, items: [at(1, 'Proud Mary'), at(2, 'Superstition')] }, part: null, go: () => {} }));
    await settled(dom);
    assert.equal(q(dom, 'set-next-text').textContent, 'Next: Superstition');
    assert.equal(q(dom, 'set-next').getAttribute('aria-label'), 'Next song: Superstition');
    assert.equal(q(dom, 'set-next').getAttribute('href'), `/sets/${MINE}?song=${ITEM(2)}`);
    await dom.unmountAll();
  }, { url: `http://localhost:3000/sets/${MINE}?song=${ITEM(1)}` });
});

// ── songs the owner added later (design set-catch-up v0.1, C1 to C4) ──────────
const NEW = { count: 2, titles: ['Mustang Sally', 'Brown Eyed Girl'], latest: '2026-12-23T10:00:00.000Z' };
const GROWN = { ...FIXTURE, from_share: true, new_from_owner: NEW };
const ADDED = [5, 6].map((n) => ({ item_id: ITEM(n), position: n, source: 'link', title: NEW.titles[n - 5], state: 'expired', job_id: null, chart: true }));
const CATCH_UP = `POST /api/set-lists/${MINE}/catch-up`;
/** The page: BandmateSet inside a parent that reads the set again when asked, as SetListView does. */
function catchUpPage(dom, { list = GROWN, after = { ...FIXTURE, items: [...FIXTURE.items, ...ADDED] } } = {}) {
  const page = { reloads: 0, onEdit: () => {}, hold: null };
  function Parent() {
    const [now, setNow] = React.useState(list);
    page.set = setNow;
    return React.createElement(BandmateSet, { list: now, part: 'bass', go: () => {}, onEdit: page.onEdit, onReload: async () => { page.reloads += 1; await page.hold; setNow(after); } });
  }
  return dom.mount(React.createElement(Parent)).then(() => page);
}
/** A POST whose answer the test gives when it wants. */
function heldPost() {
  const calls = [];
  const prev = globalThis.fetch;
  let answer;
  globalThis.fetch = (url, init = {}) => { if (`${init.method ?? 'GET'} ${url}` === SHARE_READ) return Promise.resolve(NO_LINK_ON); calls.push(`${init.method} ${url}`); return new Promise((ok, no) => { answer = { ok: (status, body) => ok({ ok: status < 300, status, json: async () => body }), no }; }); };
  return { calls, reply: (s, b) => answer.ok(s, b), drop: () => answer.no(new TypeError('offline')), restore: () => { globalThis.fetch = prev; } };
}
const flush = (dom, fn = () => {}) => dom.act(async () => { fn(); for (let i = 0; i < 20; i++) await Promise.resolve(); });
const active = (dom) => dom.window.document.activeElement;
const catchUpTest = (name, fn) => test(name, () => withDom(async (dom) => {
  const f = heldPost();
  dom.window.localStorage.clear();
  try { await fn(dom, f); } finally { f.restore(); dom.window.localStorage.clear(); await dom.unmountAll(); }
}));

test('catch-up words: one song, two songs, and more than the three titles shown', () => {
  assert.deepEqual([ui.newSongsTitle(1), ui.addSongs(1), ui.addedSongs(1)], ['1 song was added to the shared set', 'Add 1 song', 'Added 1 song to the end of your set.']);
  assert.deepEqual([ui.newSongsTitle(2), ui.addSongs(2)], ['2 songs were added to the shared set', 'Add 2 songs']);
  assert.equal(ui.newSongsList(['A', 'B'], 2), 'A, B');
  assert.equal(ui.newSongsList(['Radiohead - Creep', 'Lola'], 2), 'Creep, Lola', 'the songs’ own names');
  assert.equal(ui.newSongsList(['A', 'B', 'C'], 5), 'A, B, C and 2 more');
  assert.deepEqual([ui.addedUnseen(1), ui.addedUnseen(2)], ['Added 1 song. Reload the page to see it.', 'Added 2 songs. Reload the page to see them.']);
  assert.doesNotMatch(CATCH_UP_COPY.RATE_LIMITED, /you/i, 'the limit is shared: it blames nobody');
  for (const s of [ui.ADD_NO_ANSWER, ui.NOTHING_TO_ADD, ...Object.values(CATCH_UP_COPY)]) assert.doesNotMatch(s, /\u2014/);
});

catchUpTest('catch-up: the card shows above the list only when there are new songs', async (dom) => {
  const page = await catchUpPage(dom);
  const card = q(dom, 'catch-up');
  assert.match(card.textContent, /^2 songs were added to the shared setMustang Sally, Brown Eyed GirlAdd 2 songsNot now$/);
  assert.equal(dom.window.document.getElementById(card.getAttribute('aria-labelledby')).textContent, '2 songs were added to the shared set');
  assert.ok(card.compareDocumentPosition(dom.find('ol')) & 4, 'above the list');
  assert.equal(q(dom, 'catch-up-status').textContent, '', 'the status line is there, empty, before it speaks');
  await flush(dom, () => page.set(FIXTURE));
  assert.equal(q(dom, 'catch-up'), null);
});

catchUpTest('catch-up: one request however fast the taps; then the songs, "New", the line, and focus on the first new one', async (dom, f) => {
  const page = await catchUpPage(dom);
  const add = q(dom, 'catch-up-add');
  add.focus();
  await dom.act(async () => { add.click(); add.click(); });
  assert.deepEqual([add.textContent, add.getAttribute('aria-disabled'), add.getAttribute('aria-busy'), add.disabled], ['Adding…', 'true', 'true', false]);
  await tap(dom, add);
  await tap(dom, q(dom, 'catch-up-later'));
  assert.ok(q(dom, 'catch-up'), '"Not now" waits for the answer');
  assert.equal(ui.readNotNow(MINE), null);
  assert.deepEqual(f.calls, [CATCH_UP]);
  await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
  assert.equal(page.reloads, 1);
  assert.equal(q(dom, 'catch-up'), null);
  assert.equal(q(dom, 'catch-up-status').textContent, 'Added 2 songs to the end of your set.');
  assert.equal(q(dom, 'catch-up-status').getAttribute('role'), 'status');
  assert.equal(q(dom, 'bandmate-meta').textContent, 'Your copy · You play bass · 6 songs');
  assert.deepEqual(qa(dom, 'bandmate-song').map((li) => / New$/.test(li.querySelector('button [class*="rowTitle"]').textContent)), [false, false, false, false, true, true]);
  assert.equal(active(dom), qa(dom, 'bandmate-song')[4].querySelector('button'));
});

catchUpTest('catch-up: focus moves also when the tap left it on the page (Safari), never away from where the person went', async (dom, f) => {
  await catchUpPage(dom);
  active(dom)?.blur?.();
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
  assert.equal(active(dom), qa(dom, 'bandmate-song')[4].querySelector('button'));
  await dom.unmountAll();

  for (const [reply, at] of [[() => f.reply(200, { added: [ITEM(5)] }), 'bandmate-edit'], [() => f.drop(), 'bandmate-edit'], [() => f.drop(), 'catch-up-later']]) {
    await catchUpPage(dom);
    await tap(dom, q(dom, 'catch-up-add'));
    q(dom, at).focus();
    await flush(dom, reply);
    assert.equal(active(dom), q(dom, at));
    await dom.unmountAll();
  }
});

catchUpTest('catch-up: nothing is said and focus stays put until the set has been read again; then focus goes where it should at that moment', async (dom, f) => {
  for (const movedOn of [false, true]) {
    const page = await catchUpPage(dom);
    let release;
    page.hold = new Promise((ok) => { release = ok; });
    q(dom, 'catch-up-add').focus();
    await tap(dom, q(dom, 'catch-up-add'));
    await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
    assert.equal(page.reloads, 1);
    assert.deepEqual([q(dom, 'catch-up-status').textContent, q(dom, 'catch-up-add').textContent], ['', 'Adding…']);
    assert.equal(active(dom), q(dom, 'catch-up-add'));
    const row = qa(dom, 'bandmate-song')[2].querySelector('button');
    if (movedOn) row.focus();
    await flush(dom, release);
    assert.equal(q(dom, 'catch-up-status').textContent, 'Added 2 songs to the end of your set.');
    assert.equal(active(dom), movedOn ? row : qa(dom, 'bandmate-song')[4].querySelector('button'));
    await dom.unmountAll();
  }
});

catchUpTest('catch-up: a 404 reads the set again: the card goes, its message stays, and focus goes to the set’s name', async (dom, f) => {
  const page = await catchUpPage(dom, { after: FIXTURE });
  q(dom, 'catch-up-add').focus();
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(404, { error_code: 'NOT_FOUND', message: CATCH_UP_COPY.NOT_FOUND }));
  assert.equal(page.reloads, 1);
  assert.equal(q(dom, 'catch-up'), null);
  assert.equal(q(dom, 'catch-up-error').textContent, CATCH_UP_COPY.NOT_FOUND);
  assert.equal(q(dom, 'catch-up-status').textContent, '');
  assert.equal(active(dom), q(dom, 'bandmate-title'));
});

catchUpTest('catch-up: "Not now" after a failure takes the message away too', async (dom, f) => {
  await catchUpPage(dom);
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.drop());
  assert.ok(q(dom, 'catch-up-error'));
  await tap(dom, q(dom, 'catch-up-later'));
  assert.deepEqual([q(dom, 'catch-up'), q(dom, 'catch-up-error')], [null, null]);
  assert.equal(active(dom), q(dom, 'bandmate-title'));
});

catchUpTest('catch-up: a song opened while it runs stays open; the line and the songs are there on the way back', async (dom, f) => {
  await catchUpPage(dom);
  await tap(dom, q(dom, 'catch-up-add'));
  await tap(dom, qa(dom, 'bandmate-song')[1].querySelector('button'));
  await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
  assert.ok(q(dom, 'bandmate-chart'));
  assert.equal(active(dom).textContent, 'Offline');
  await tap(dom, q(dom, 'bandmate-back'));
  assert.equal(q(dom, 'catch-up-status').textContent, 'Added 2 songs to the end of your set.');
  assert.equal(active(dom), qa(dom, 'bandmate-song')[1].querySelector('button'));
});

catchUpTest('catch-up: nothing left to add says so, and focus goes to the set’s name', async (dom, f) => {
  await catchUpPage(dom, { after: FIXTURE });
  q(dom, 'catch-up-add').focus();
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(200, { added: [] }));
  assert.equal(q(dom, 'catch-up-status').textContent, 'There’s nothing new to add now.');
  assert.equal(active(dom), q(dom, 'bandmate-title'));
});

catchUpTest('catch-up: no answer, a refusal and a broken answer keep the card, say so, and put focus back on Add; a retry works', async (dom, f) => {
  const page = await catchUpPage(dom);
  const NO_ANSWER = 'We didn’t get an answer. Check your connection and try again.';
  for (const [reply, says] of [
    [() => f.drop(), NO_ANSWER],
    [() => f.reply(409, { error_code: 'SET_LIST_FULL', message: CATCH_UP_COPY.SET_LIST_FULL }), CATCH_UP_COPY.SET_LIST_FULL],
    [() => f.reply(502, null), NO_ANSWER],
    [() => f.reply(200, null), NO_ANSWER],
  ]) {
    await tap(dom, q(dom, 'catch-up-add'));
    assert.equal(q(dom, 'catch-up-error'), null, 'the old message goes when they try again');
    active(dom)?.blur?.();
    await flush(dom, reply);
    assert.equal(q(dom, 'catch-up-error').textContent, says);
    assert.equal(q(dom, 'catch-up-error').getAttribute('role'), 'alert');
    assert.deepEqual([q(dom, 'catch-up-add').textContent, q(dom, 'catch-up-add').getAttribute('aria-disabled')], ['Add 2 songs', null]);
    assert.equal(active(dom), q(dom, 'catch-up-add'));
  }
  assert.equal(page.reloads, 0);
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
  assert.equal(q(dom, 'catch-up'), null);
});

catchUpTest('catch-up: "Not now" hides the card, also next time, until the owner adds another; focus goes to the set’s name', async (dom, f) => {
  const page = await catchUpPage(dom);
  q(dom, 'catch-up-later').focus();
  await tap(dom, q(dom, 'catch-up-later'));
  assert.equal(q(dom, 'catch-up'), null);
  assert.equal(active(dom), q(dom, 'bandmate-title'));
  assert.deepEqual(f.calls, []);
  await dom.unmountAll();
  const again = await catchUpPage(dom);
  assert.equal(q(dom, 'catch-up'), null, 'remembered');
  await flush(dom, () => again.set({ ...GROWN, new_from_owner: { ...NEW, count: 3, latest: '2026-12-23T10:00:00.001Z' } }));
  assert.match(q(dom, 'catch-up').textContent, /^3 songs were added/);
  assert.equal(ui.readNotNow(SET), null, 'per set');
  assert.ok(page);
});

catchUpTest('catch-up: with storage blocked, "Not now" still holds for this visit', async (dom) => {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
  try {
    await catchUpPage(dom);
    await tap(dom, q(dom, 'catch-up-later'));
    assert.equal(q(dom, 'catch-up'), null);
  } finally {
    if (was) Object.defineProperty(globalThis, 'localStorage', was);
    else delete globalThis.localStorage;
  }
});

catchUpTest('catch-up: after a 404 nothing moves until the set has been read again', async (dom, f) => {
  const page = await catchUpPage(dom, { after: FIXTURE });
  let release;
  page.hold = new Promise((ok) => { release = ok; });
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(404, { error_code: 'NOT_FOUND', message: CATCH_UP_COPY.NOT_FOUND }));
  assert.deepEqual([q(dom, 'catch-up-error'), q(dom, 'catch-up-add').textContent], [null, 'Adding…']);
  await flush(dom, release);
  assert.equal(q(dom, 'catch-up'), null);
  assert.equal(active(dom), q(dom, 'bandmate-title'));
});

catchUpTest('catch-up: a failed add after an earlier add drops the earlier "Added" line and sends focus to Add', async (dom, f) => {
  const again = { ...GROWN, items: [...FIXTURE.items, ...ADDED], new_from_owner: { count: 1, titles: ['Later'], latest: '2026-12-23T11:00:00.000Z' } };
  await catchUpPage(dom, { after: again });
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.reply(200, { added: [ITEM(5), ITEM(6)] }));
  assert.equal(q(dom, 'catch-up-status').textContent, 'Added 2 songs to the end of your set.');
  active(dom).blur();
  await tap(dom, q(dom, 'catch-up-add'));
  await flush(dom, () => f.drop());
  assert.equal(q(dom, 'catch-up-status').textContent, '');
  assert.equal(active(dom), q(dom, 'catch-up-add'));
});


// ── QA R3 (29C, 2026-12-24): the line under the name promises audio only where a song can get it ──
test('QA R3: copyHint promises audio only when every readable song can get it, by the song view\'s own rule', () => {
  const song = (i, source, extra) => ({ item_id: `i${i}`, position: i, source, title: `S${i}`, job_id: null, state: 'unavailable', ...extra });
  const chordsLink = (i) => song(i, 'link', { state: 'expired', chart: true });
  const chordsUpload = (i) => song(i, 'upload', { chart: true });
  const ready = (i) => song(i, 'link', { state: 'ready', job_id: `j${i}` });
  const SOME_NOT = 'You can read the chords now. Open a song to see if you can get its audio.';
  const MIXED_SOME_NOT = 'Songs marked ▶ play now. Open another to see if you can get its audio.';
  assert.equal(ui.copyHint([chordsLink(0), chordsLink(1)]), 'You can read the chords now. Open a song to get its audio.');
  assert.equal(ui.copyHint([ready(0), chordsLink(1)]), 'Songs marked ▶ play now. Open another to get its audio.');
  assert.equal(ui.copyHint([chordsUpload(0), chordsUpload(1)]), SOME_NOT);
  assert.equal(ui.copyHint([chordsUpload(0)]), SOME_NOT);
  assert.equal(ui.copyHint([ready(0), chordsUpload(1)]), MIXED_SOME_NOT);
  assert.equal(ui.copyHint([chordsLink(0), chordsUpload(1)]), SOME_NOT);
  assert.equal(ui.copyHint([ready(0), chordsLink(1), chordsUpload(2)]), MIXED_SOME_NOT);
  // Round 1 review cases: the line and each song's view use one rule (cannotPlay), so they never disagree.
  const noChartLink = song(3, 'link', { state: 'expired', chart: false });
  assert.equal(ui.copyHint([noChartLink, chordsUpload(1)]), SOME_NOT, 'never says the set\'s songs were all uploaded');
  const demoChart = song(4, 'demo', { chart: true });
  assert.equal(ui.cannotPlay(demoChart), ui.DEMO_GONE);
  assert.equal(ui.copyHint([demoChart]), SOME_NOT, 'a demo song is not called an upload');
  // Round 2: an uploaded song with no chart still has no audio to get, so it counts too.
  const noChartUpload = song(6, 'upload', { chart: false });
  assert.equal(ui.copyHint([chordsLink(0), noChartUpload]), SOME_NOT);
  assert.equal(ui.copyHint([ready(0), chordsLink(1), noChartUpload]), MIXED_SOME_NOT);
  assert.equal(ui.copyHint([ready(0), noChartUpload]), null, 'no song to read: no line');
  const uploadWithJob = song(5, 'upload', { state: 'expired', job_id: 'j5', chart: true });
  assert.equal(ui.cannotPlay(uploadWithJob), null, 'an upload that still has its song can get its audio');
  assert.equal(ui.copyHint([uploadWithJob]), 'You can read the chords now. Open a song to get its audio.');
  for (const s of [ui.copyHint([chordsUpload(0)]), ui.copyHint([ready(0), chordsUpload(1)])]) assert.doesNotMatch(s, /uploaded|owner|from a link|the others/);
  assert.equal(ui.copyHint([ready(0), ready(1)]), null, 'nothing to say when every song plays');
  assert.equal(ui.copyHint([]), null);
});

test('QA R3: a copy of an all-upload set never says "Open a song to get its audio"', async () => {
  await withDom(async (dom) => {
    const list = { ...FIXTURE, items: [
      { item_id: 'u1', position: 0, source: 'upload', title: 'Take 1', job_id: null, state: 'unavailable', chart: true },
      { item_id: 'u2', position: 1, source: 'upload', title: 'Take 2', job_id: null, state: 'unavailable', chart: true },
    ] };
    await dom.mount(React.createElement(BandmateSet, { list, part: null, go: () => {} }));
    assert.equal(q(dom, 'bandmate-hint').textContent, 'You can read the chords now. Open a song to see if you can get its audio.');
    assert.doesNotMatch(q(dom, 'bandmate-set').textContent, /Open a song to get its audio/);
    await dom.unmountAll();
  });
});
