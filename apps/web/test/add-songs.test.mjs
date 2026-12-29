// "+ Add songs" and "Make it again" on /sets/[id] (30M, 2026-12-24): a set is filled without leaving
// it, and a song whose audio is gone comes back from its own row.
// The REAL module graph in happy-dom over a stubbed server that keeps the set, so "the list is right
// without a reload" is checked against what the server has. Layout: packages/web-browser-gate/test/set-list-rows.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom, setNativeValue } from './helpers/dom.mjs';
import { DEMO_PLAY_NOTE, DEMO_SETS, demoSetSongTitle } from '../src/lib/demo-sets.ts';
import { NO_LINK_MSG } from '../src/lib/set-share-join.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const graph = buildModuleGraph({
  name: 'add-songs',
  entries: ['components/setlists/SetListView.tsx'],
  overrides: { 'lib/practice-events.ts': 'export const practiceEvents = { setListAdd() { globalThis.__setAdds.n += 1; } };' },
});
const React = (await import('react')).default;
const { SetListView } = await import(graph.url('components/setlists/SetListView.tsx'));

const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const ITEM = (n) => `a0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const JOB = (n) => `b0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const NO_ANSWER = 'We could not reach stem-loops. Check your connection and try again.';
const items2 = () => [
  { item_id: ITEM(1), position: 0, source: 'link', title: 'Wonderwall', state: 'ready', job_id: JOB(1) },
  { item_id: ITEM(2), position: 1, source: 'link', title: 'Creep', state: 'expired', job_id: null },
];
const song = (n, title, over = {}) => ({
  id: JOB(n), title, original_filename: null, youtube_url: `https://www.youtube.com/watch?v=${n}`, video_id: null, bpm: 100, musical_key: 'A minor',
  status: 'done', created_at: new Date(Date.UTC(2026, 11, 30 - n)).toISOString(), expires_at: '2099-01-01T00:00:00Z', is_demo: false, ...over,
});
const LIBRARY = () => [song(1, 'Wonderwall'), song(3, 'Lola'), song(4, 'my-take', { youtube_url: null, title: null, original_filename: 'my-take.wav', status: 'separating', bpm: null, musical_key: null })];

globalThis.__setAdds = { n: 0 }; // made before any withDom(), which refuses new globals

const OFFLINE = Symbol('offline');
/**
 * A server that keeps the set. `on['METHOD path']` answers instead: [status, body], OFFLINE, or a
 * promise of either; `undefined` from it falls through to the normal answer.
 */
function server({ items = items2(), songs = LIBRARY(), entries = [], truncated = false, list = {}, on = {} } = {}) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const st = { items, songs, calls: [], next: 50, on };
  const base = `/api/set-lists/${LIST}`;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const key = `${method} ${url}`;
    st.calls.push({ key, body, keepalive: init.keepalive === true });
    const special = await on[key]?.(body);
    if (special === OFFLINE) throw new TypeError('Failed to fetch');
    let [status, out] = special ?? [200, {}];
    if (!special) {
      if (key === `GET ${base}`) out = { list: { id: LIST, name: 'JAMS', is_demo: false, ...list, items: st.items.map((it) => ({ ...it })) } };
      else if (key === `GET ${base}/share`) out = { share: null };
      else if (key === 'GET /api/library') out = { songs: st.songs, entries, truncated };
      else if (key === `POST ${base}/songs`) {
        const there = st.items.find((it) => it.job_id === body.job_id);
        const s = st.songs.find((x) => x.id === body.job_id);
        const item_id = there?.item_id ?? ITEM(st.next++);
        if (!there) st.items = [...st.items, { item_id, position: st.items.length, source: s.youtube_url ? 'link' : 'upload', title: s.title ?? s.original_filename, state: s.status === 'done' ? 'ready' : 'processing', job_id: s.id }];
        [status, out] = [there ? 200 : 201, { item_id, added: !there }];
      } else if (key === `DELETE ${base}/songs`) st.items = st.items.filter((it) => it.item_id !== body.item_id).map((it, position) => ({ ...it, position }));
      else if (key === `PUT ${base}/songs`) {
        if (body.order.length !== st.items.length) [status, out] = [409, { message: 'stale' }];
        else st.items = body.order.map((x, position) => ({ ...st.items.find((it) => it.item_id === x), position }));
      } else throw new Error(`unexpected ${key}`);
    }
    return { ok: status >= 200 && status < 300, status, json: async () => out };
  };
  st.sent = (key) => st.calls.filter((c) => c.key === key);
  st.restore = () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; };
  return st;
}
const POST = `POST /api/set-lists/${LIST}/songs`;
const PUT = `PUT /api/set-lists/${LIST}/songs`;
const DELETE = `DELETE /api/set-lists/${LIST}/songs`;
const GET = `GET /api/set-lists/${LIST}`;
const AUDIO = (n) => `POST /api/set-lists/${LIST}/items/${ITEM(n)}/audio`;

const gate = () => { let open; const promise = new Promise((r) => { open = r; }); return { promise, open }; };
const NEVER = () => () => {};
const id = (dom, x) => dom.find(`[data-testid="${x}"]`);
const active = (dom) => dom.window.document.activeElement;
/** A tap, and time for the requests behind it. */
const settle = async (dom) => { for (let i = 0; i < 4; i += 1) await dom.act(async () => { for (let k = 0; k < 20; k += 1) await Promise.resolve(); }); };
const tap = async (dom, el) => { el.focus(); await dom.act(async () => { el.click(); }); await settle(dom); };
const rows = (dom) => [...dom.findAll('[data-testid="set-item"]')];
const titles = (dom) => rows(dom).map((r) => r.querySelector('.rowTitle').textContent);
const picks = (dom) => [...dom.findAll('[data-testid="set-add-song"]')];
const pick = (dom, n) => dom.find(`[data-job="${JOB(n)}"]`);
const addBtn = (dom, n) => pick(dom, n).querySelector('[data-add]');
/** What a row of the sheet offers: the button's visible word, or "In this set". */
const offer = (r) => r.querySelector('[data-add]')?.firstChild.textContent ?? r.querySelector('.inSet').textContent;
const escape = (dom) => dom.act(() => { active(dom).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

/** Mount the set over `opts`' server and run `body`. */
const withSet = (opts, body) => withDom(async (dom) => {
  const f = server(opts);
  globalThis.__setAdds.n = 0;
  try {
    await dom.mount(React.createElement(SetListView, { id: opts.id ?? LIST, schedule: opts.schedule ?? NEVER }));
    await settle(dom);
    await body(dom, f);
  } finally {
    f.restore();
    await dom.unmountAll();
  }
});
const openSheet = (dom) => tap(dom, id(dom, 'set-add'));
const visibility = async (dom, state) => {
  Object.defineProperty(dom.window.document, 'visibilityState', { value: state, configurable: true });
  await dom.act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); });
};

// ── + Add songs ───────────────────────────────────────────────────────────────
test('add: a video title shows the song first and the artist under it, as in every other list', async () => {
  await withSet({ songs: [song(3, 'Radiohead - Creep (Official Video)')] }, async (dom) => {
    await openSheet(dom);
    const [row] = picks(dom);
    assert.equal(row.querySelector('.rowTitle').textContent, 'Creep');
    assert.equal(row.querySelector('.rowMeta').textContent, 'Radiohead · 100 BPM · A minor');
  });
});

test('add: the last row opens the library; Add puts songs at the end, the sheet stays, focus stays, and the list is what the server has', async () => {
  await withSet({}, async (dom, f) => {
    const row = id(dom, 'set-add');
    assert.equal(row.textContent, '+ Add songs');
    assert.ok(id(dom, 'set-items').compareDocumentPosition(row) & 4, 'after the list');
    assert.equal(f.sent('GET /api/library').length, 0, 'the library is read when it is asked for');
    await openSheet(dom);
    assert.equal(active(dom), id(dom, 'set-add-done'), 'focus moves into the sheet');
    assert.deepEqual(picks(dom).map((r) => [r.querySelector('.rowText').textContent, offer(r)]), [
      ['Lola100 BPM · A minor', 'Add'],
      ['my-take.wavProcessing', 'Add'],
      ['Wonderwall100 BPM · A minor', 'In this set'],
    ], 'what can go in comes first');
    assert.equal(id(dom, 'set-add-search'), null, 'no search for three songs');
    assert.equal(addBtn(dom, 3).textContent, 'Add Lola', 'the button says which song');
    await tap(dom, addBtn(dom, 3));
    assert.equal(offer(pick(dom, 3)), 'Added');
    assert.equal(active(dom), addBtn(dom, 3), 'the button keeps the focus');
    assert.equal(id(dom, 'set-add-said').textContent, 'Added Lola.');
    await tap(dom, addBtn(dom, 3)); // an added song's button does nothing
    await tap(dom, addBtn(dom, 4));
    assert.deepEqual(picks(dom).map((r) => r.dataset.job), [JOB(3), JOB(4), JOB(1)], 'nothing moves under the finger');
    assert.deepEqual(f.sent(POST).map((c) => c.body), [{ job_id: JOB(3) }, { job_id: JOB(4) }]);
    assert.equal(globalThis.__setAdds.n, 2);
    assert.equal(f.sent(GET).length, 1, 'no reload');
    await escape(dom);
    assert.equal(id(dom, 'set-add-sheet'), null);
    assert.equal(active(dom), id(dom, 'set-add'), 'focus goes back to the row');
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola', 'my-take.wav']);
    assert.deepEqual(titles(dom), f.items.map((it) => it.title));
    assert.deepEqual(rows(dom).slice(2).map((r) => [r.dataset.item, r.dataset.state, r.querySelector('a').getAttribute('href')]), [
      [ITEM(50), 'ready', `/jobs/${JOB(3)}?set=${LIST}`], [ITEM(51), 'processing', `/jobs/${JOB(4)}?set=${LIST}`],
    ]);
    await openSheet(dom);
    assert.deepEqual(picks(dom).map(offer), ['In this set', 'In this set', 'In this set'], 'opened again, it knows');
  });
});

test('add: two taps in the same moment send one request; taps on two songs go one after the other, in that order', async () => {
  const first = gate();
  await withSet({ on: { [POST]: (b) => (b.job_id === JOB(3) ? first.promise : undefined) } }, async (dom, f) => {
    await openSheet(dom);
    await dom.act(async () => { addBtn(dom, 3).click(); addBtn(dom, 3).click(); });
    await tap(dom, addBtn(dom, 4));
    assert.deepEqual([offer(pick(dom, 3)), offer(pick(dom, 4))], ['Adding…', 'Adding…']);
    assert.equal(addBtn(dom, 3).getAttribute('aria-disabled'), 'true');
    assert.equal(addBtn(dom, 3).hasAttribute('disabled'), false, 'a disabled button would drop the focus');
    assert.deepEqual(f.sent(POST).map((c) => c.body.job_id), [JOB(3)], 'the second waits');
    first.open(undefined);
    await settle(dom);
    assert.deepEqual(f.sent(POST).map((c) => c.body.job_id), [JOB(3), JOB(4)]);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola', 'my-take.wav']);
  });
});

test('add: a full set, a refusal without words and no connection each say so on the song; the next tap tries again', async () => {
  const FULL = 'A set list holds up to 200 songs.';
  const answers = [[409, { error_code: 'SET_LIST_FULL', message: FULL }], [403, null], OFFLINE, undefined];
  await withSet({ on: { [POST]: () => answers.shift() } }, async (dom, f) => {
    await openSheet(dom);
    for (const want of [FULL, 'We could not add that song. Please try again.', NO_ANSWER]) {
      await tap(dom, addBtn(dom, 3));
      const said = pick(dom, 3).querySelector('[data-testid="set-add-song-error"]');
      assert.deepEqual([said.textContent, said.getAttribute('role'), offer(pick(dom, 3))], [want, 'alert', 'Add']);
      assert.equal(active(dom), addBtn(dom, 3));
      assert.deepEqual([titles(dom), globalThis.__setAdds.n], [['Wonderwall', 'Creep'], 0], 'nothing was added');
    }
    await tap(dom, addBtn(dom, 3));
    assert.equal(id(dom, 'set-add-song-error'), null);
    assert.equal(offer(pick(dom, 3)), 'Added');
    assert.equal(f.sent(POST).length, 4);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
  });
});

test('add: a song the set already has (another tab, or a row shown as expired) is shown once, as the server has it', async () => {
  const answers = [[200, { item_id: ITEM(2), added: false }], [200, { item_id: ITEM(9), added: false }]];
  await withSet({ on: { [POST]: () => answers.shift() } }, async (dom) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3)); // the link of the expired Creep, pasted again since
    await tap(dom, addBtn(dom, 4)); // put in from another tab
    await escape(dom);
    assert.deepEqual(rows(dom).map((r) => [r.dataset.item, r.dataset.state]), [[ITEM(1), 'ready'], [ITEM(2), 'ready'], [ITEM(9), 'processing']]);
  });
});

test('add: search from 8 songs; no match says so', async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => song(i + 3, `Song ${i + 3}`));
  await withSet({ songs: many(7) }, async (dom) => {
    await openSheet(dom);
    assert.equal(picks(dom).length, 7);
    assert.equal(id(dom, 'set-add-search'), null);
  });
  await withSet({ songs: many(8), truncated: true }, async (dom) => {
    await openSheet(dom);
    const box = id(dom, 'set-add-search');
    assert.equal(box.getAttribute('aria-label'), 'Search your songs');
    const type = (v) => dom.act(() => { setNativeValue(box, v); box.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
    await type('song 9');
    assert.deepEqual(picks(dom).map((r) => r.dataset.job), [JOB(9)]);
    await type('zzz');
    assert.equal(picks(dom).length, 0);
    assert.equal(id(dom, 'set-add-no-match').textContent, 'No songs match “zzz”.');
    assert.match(id(dom, 'set-add-sheet').textContent, /Showing your newest 500 songs\./);
  });
});

test('add: only songs with audio, or on their way, are offered; with none there is "+ New song", where the library sends it', async () => {
  const gone = [{ entry_id: 'e1', youtube_url: 'https://www.youtube.com/watch?v=x', title: 'Old one', created_at: '2026-01-01T00:00:00Z' }];
  await withSet({ songs: [song(3, 'Lola'), song(5, 'Broken', { status: 'failed' }), song(6, 'Swept', { expires_at: '2020-01-01T00:00:00Z' })], entries: gone }, async (dom) => {
    await openSheet(dom);
    assert.deepEqual(picks(dom).map((r) => r.dataset.job), [JOB(3)]);
  });
  const historyHref = readFileSync(join(WEB, 'src/app/history/page.tsx'), 'utf8').match(/<a href="([^"]+)"[^>]*data-testid="history-new-song"/)[1];
  for (const [entries, want] of [[[], /^No songs in your library yet\./], [gone, /^No song in your library has audio right now\./]]) {
    await withSet({ songs: [], entries }, async (dom) => {
      await openSheet(dom);
      assert.match(id(dom, 'set-add-none').textContent, want);
      const a = id(dom, 'set-add-new-song');
      assert.deepEqual([a.textContent, a.getAttribute('href')], ['+ New song', historyHref]);
    });
  }
});

test('add: a library that can’t be read says why; Try again reads it again and focus stays in the sheet; signed out offers sign-in', async () => {
  const answers = [OFFLINE, [500, { message: 'Your library is temporarily unavailable.' }], undefined];
  await withSet({ on: { 'GET /api/library': () => answers.shift() } }, async (dom, f) => {
    await openSheet(dom);
    assert.equal(id(dom, 'set-add-error').textContent, 'We could not load your song library. Check your connection and try again.');
    await tap(dom, id(dom, 'set-add-retry'));
    assert.equal(id(dom, 'set-add-error').textContent, 'Your library is temporarily unavailable.');
    assert.equal(active(dom), id(dom, 'set-add-retry'));
    await dom.act(async () => { id(dom, 'set-add-retry').click(); id(dom, 'set-add-retry').click(); });
    await settle(dom);
    assert.equal(f.sent('GET /api/library').length, 3, 'two fast taps read once');
    assert.equal(picks(dom).length, 3);
    assert.equal(active(dom), id(dom, 'set-add-done'));
  });
  await withSet({ on: { 'GET /api/library': () => [401, { message: 'Sign in to see your library.', songs: [] }] } }, async (dom) => {
    await openSheet(dom);
    const p = id(dom, 'set-add-signed-out');
    assert.match(p.textContent, /^Sign in to see your library\./);
    assert.match(p.querySelector('a').getAttribute('href'), /^\/login\?return_to=/);
  });
});

test('add on an empty set: the one lime button; after the first song focus still has somewhere to go', async () => {
  await withSet({ items: [] }, async (dom) => {
    assert.equal(id(dom, 'set-empty').textContent, 'No songs yet.');
    assert.deepEqual([...dom.findAll('.primary')].map((b) => b.textContent), ['+ Add songs']);
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, id(dom, 'set-add-done'));
    assert.deepEqual(titles(dom), ['Lola']);
    assert.equal(active(dom), id(dom, 'set-add'), 'on the row that took the button’s place');
    assert.equal(id(dom, 'set-add').getAttribute('class'), 'addRow');
    assert.ok(id(dom, 'set-play'), 'and the set plays');
  });
});

test('add: never on the Example set; on a bandmate’s copy only in its Edit view, and the song is there after Done', async () => {
  await withSet({ id: 'demo', on: { 'GET /api/set-lists/demo': () => [200, { list: { id: 'demo', name: 'Example set', is_demo: true, items: items2() } }] } }, async (dom) => {
    assert.equal(rows(dom).length, 2);
    assert.equal(id(dom, 'set-add'), null);
    assert.equal(id(dom, 'set-make-again'), null, 'and nothing to make again');
  });
  await withSet({ list: { from_share: true } }, async (dom) => {
    assert.ok(id(dom, 'bandmate-set'));
    assert.equal(id(dom, 'set-add'), null);
    await tap(dom, id(dom, 'bandmate-edit'));
    assert.equal(id(dom, 'set-make-again'), null, 'in Edit a row has its name and ×');
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await escape(dom);
    await tap(dom, id(dom, 'set-edit'));
    assert.deepEqual([...dom.findAll('[data-testid="bandmate-song"]')].map((r) => r.querySelector('.rowTitle').textContent.trim()), ['Wonderwall', 'Creep', 'Lola']);
  });
});

// ── nothing Edit has pending is lost ──────────────────────────────────────────
test('add with a take-out pending: it is sent once, before the add; the song taken out stays out and can be put back from the sheet', async () => {
  const del = gate();
  await withSet({ on: { [DELETE]: () => del.promise } }, async (dom, f) => {
    await tap(dom, id(dom, 'set-edit'));
    await tap(dom, dom.find(`[data-item="${ITEM(1)}"] [data-remove]`));
    await openSheet(dom);
    assert.equal(f.sent(DELETE).length, 1);
    assert.equal(offer(pick(dom, 1)), 'Add', 'taken out, so it can go in again');
    await tap(dom, addBtn(dom, 3));
    assert.equal(f.sent(POST).length, 0, 'the add waits for the take-out');
    del.open(undefined);
    await settle(dom);
    assert.deepEqual(f.sent(POST).length, 1);
    await tap(dom, addBtn(dom, 1));
    await escape(dom);
    assert.deepEqual(titles(dom), ['Creep', 'Lola', 'Wonderwall']);
    assert.deepEqual(f.items.map((it) => it.title), titles(dom));
    assert.equal(f.sent(DELETE).length, 1);
    assert.equal(id(dom, 'set-edit').textContent, 'Done', 'still editing');
  });
});

test('add with a take-out that is refused: the song comes back and the added one is there too', async () => {
  await withSet({ on: { [DELETE]: () => [500, {}] } }, async (dom) => {
    await tap(dom, id(dom, 'set-edit'));
    await tap(dom, dom.find(`[data-item="${ITEM(1)}"] [data-remove]`));
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await escape(dom);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
    assert.equal(id(dom, 'set-notice').textContent, 'We could not take that song out. Please try again.');
  });
});

test('add while a new order is being saved: the order is saved first and kept; while an add is on its way, moves wait', async () => {
  const put = gate();
  const post = gate();
  await withSet({ on: { [PUT]: () => put.promise, [POST]: () => post.promise } }, async (dom, f) => {
    await tap(dom, id(dom, 'set-edit'));
    const name = () => dom.find(`[data-item="${ITEM(1)}"] [data-move-toggle]`);
    const down = () => dom.act(async () => { name().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
    await down();
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    assert.equal(f.sent(POST).length, 0);
    put.open(undefined);
    await settle(dom);
    assert.equal(f.sent(POST).length, 1);
    await escape(dom); // closed with the add on its way
    await down();
    await dom.act(async () => { name().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })); });
    assert.equal(f.sent(PUT).length, 1, 'an order without the new song would be refused');
    post.open(undefined);
    await settle(dom);
    assert.deepEqual(titles(dom), ['Creep', 'Wonderwall', 'Lola']);
    assert.deepEqual(f.items.map((it) => it.title), titles(dom));
    assert.equal(dom.find(`[data-item="${ITEM(1)}"] [data-remove]`).disabled, false, 'the controls are back');
  });
});

test('a page restored while an add is on its way reads the list only after it, so the new song is not lost', async () => {
  const post = gate();
  await withSet({ on: { [POST]: () => post.promise } }, async (dom, f) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await dom.act(async () => { dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true })); });
    await settle(dom);
    assert.equal(f.sent(GET).length, 1, 'not read yet');
    post.open(undefined);
    await settle(dom);
    assert.equal(f.sent(GET).length, 2);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
  });
});

test('an add tapped while a restored page is still reading the list waits for that read, so the read can’t wipe the new song', async () => {
  const read = gate();
  let reads = 0;
  await withSet({ on: { [GET]: () => (reads++ === 0 ? undefined : read.promise) } }, async (dom, f) => {
    await dom.act(async () => { dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true })); });
    await settle(dom);
    assert.equal(f.sent(GET).length, 2, 'the restore reads the list');
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    assert.equal(f.sent(POST).length, 0, 'the add waits for the read');
    read.open([200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items2() } }]);
    await settle(dom);
    assert.equal(f.sent(POST).length, 1);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
  });
});

test('"Make it again" tapped while a restored page is still reading the list waits for that read, so the row stays Processing', async () => {
  const read = gate();
  let reads = 0;
  await withSet({ on: { [GET]: () => (reads++ === 0 ? undefined : read.promise), [AUDIO(2)]: () => [201, { id: JOB(9), status: 'queued' }] } }, async (dom, f) => {
    await dom.act(async () => { dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true })); });
    await settle(dom);
    await tap(dom, id(dom, 'set-make-again'));
    assert.equal(f.sent(AUDIO(2)).length, 0, 'it waits for the read');
    read.open([200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items2() } }]);
    await settle(dom);
    assert.equal(f.sent(AUDIO(2)).length, 1);
    assert.equal(rows(dom)[1].dataset.state, 'processing');
  });
});

test('add: an add that fails after the sheet closed says so on the page; while any is on its way the page says that', async () => {
  const post = gate();
  await withSet({ on: { [POST]: () => post.promise } }, async (dom) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await escape(dom);
    assert.equal(id(dom, 'set-notice').textContent, 'Adding 2 songs…');
    await openSheet(dom);
    assert.deepEqual([offer(pick(dom, 3)), offer(pick(dom, 4))], ['Adding…', 'Adding…'], 'opened again, it knows');
    await escape(dom);
    post.open([409, { message: 'A set list holds up to 200 songs.' }]);
    await settle(dom);
    assert.equal(id(dom, 'set-notice').textContent, 'Lola and my-take.wav are not in this set. A set list holds up to 200 songs.');
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep']);
  });
});

test('add: leaving the page sends the adds that were still waiting, with keepalive', async () => {
  const post = gate();
  await withSet({ on: { [POST]: () => post.promise } }, async (dom, f) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    assert.deepEqual(f.sent(POST).map((c) => c.body.job_id), [JOB(3)]);
    await dom.act(async () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); });
    assert.deepEqual(f.sent(POST).map((c) => [c.body.job_id, c.keepalive]), [[JOB(3), true], [JOB(4), true]], 'the one on its way too');
    await dom.act(async () => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); });
    assert.equal(f.sent(POST).length, 2, 'left twice (hidden, then closed): sent once');
    post.open(undefined);
    await settle(dom);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola', 'my-take.wav'], 'a page that comes back has each once');
    assert.deepEqual(f.items.map((it) => it.title), titles(dom));
  });
});

test('add: hiding the page sends the waiting adds too (iPhone may never fire pagehide)', async () => {
  const post = gate();
  await withSet({ on: { [POST]: () => post.promise } }, async (dom, f) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await visibility(dom, 'visible');
    assert.equal(f.sent(POST).length, 1);
    await visibility(dom, 'hidden');
    assert.deepEqual(f.sent(POST).map((c) => [c.body.job_id, c.keepalive]), [[JOB(3), true], [JOB(4), true]]);
    post.open(undefined);
    await settle(dom);
  });
});

test('add: hidden while an order is being saved, the order goes first and is kept; the add follows it', async () => {
  const put = gate();
  await withSet({ on: { [PUT]: () => put.promise } }, async (dom, f) => {
    await tap(dom, id(dom, 'set-edit'));
    await dom.keydown('ArrowDown', { target: rows(dom)[0].querySelector('[data-move-toggle]') });
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await visibility(dom, 'hidden');
    await visibility(dom, 'visible');
    assert.equal(f.sent(POST).length, 0);
    put.open(undefined);
    await settle(dom);
    assert.deepEqual(titles(dom), ['Creep', 'Wonderwall', 'Lola']);
    assert.deepEqual(f.items.map((it) => it.title), titles(dom));
  });
});

test('add: adds a hidden page sent land in the server’s order, and the page that comes back shows that order, or stays as it is when it can’t be read', async () => {
  for (const readable of [true, false]) {
    const first = gate();
    let reads = 0;
    let posts = 0;
    await withSet({ on: { [POST]: () => (posts++ === 0 ? first.promise : undefined), [GET]: () => (reads++ === 0 || readable ? undefined : OFFLINE) } }, async (dom, f) => {
      await openSheet(dom);
      await tap(dom, addBtn(dom, 3)); // held
      await tap(dom, addBtn(dom, 4));
      await visibility(dom, 'hidden'); // my-take.wav overtakes Lola
      await visibility(dom, 'visible');
      assert.equal(f.sent(GET).length, 1, 'not read over an add on its way');
      first.open(undefined);
      await settle(dom);
      assert.equal(f.sent(GET).length, 2);
      assert.deepEqual(f.items.map((it) => it.title), ['Wonderwall', 'Creep', 'my-take.wav', 'Lola']);
      assert.deepEqual(titles(dom), readable ? ['Wonderwall', 'Creep', 'my-take.wav', 'Lola'] : ['Wonderwall', 'Creep', 'Lola', 'my-take.wav']);
      await visibility(dom, 'hidden');
      await visibility(dom, 'visible');
      await settle(dom);
      assert.equal(f.sent(GET).length, 2, 'nothing sent, nothing read');
    });
  }
});

test('add: while the page that came back reads the set, a move and a take-out wait, so the answer can’t undo them on screen', async () => {
  const first = gate();
  const read = gate();
  let reads = 0;
  let posts = 0;
  await withSet({ on: { [POST]: () => (posts++ === 0 ? first.promise : undefined), [GET]: () => (reads++ === 0 ? undefined : read.promise) } }, async (dom, f) => {
    const notice = () => id(dom, 'set-notice').textContent;
    await tap(dom, id(dom, 'set-edit'));
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await visibility(dom, 'hidden');
    await visibility(dom, 'visible');
    first.open(undefined);
    await settle(dom);
    await escape(dom);
    assert.equal(f.sent(GET).length, 2, 'the read is out');
    await dom.keydown('ArrowDown', { target: rows(dom)[0].querySelector('[data-move-toggle]') });
    await dom.act();
    assert.equal(notice(), 'Still saving. Try again.');
    assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, true);
    read.open(undefined);
    await settle(dom);
    assert.equal(notice(), '');
    await dom.keydown('ArrowDown', { target: rows(dom)[0].querySelector('[data-move-toggle]') });
    await settle(dom);
    assert.deepEqual(titles(dom), ['Creep', 'Wonderwall', 'my-take.wav', 'Lola']);
    assert.deepEqual(f.items.map((it) => it.title), titles(dom));
  });
});

test('add: "Still saving" over the words of a failed add gives them back when the read is done', async () => {
  const first = gate();
  const read = gate();
  let reads = 0;
  await withSet({ on: { [POST]: (b) => (b.job_id === JOB(3) ? first.promise : [409, { message: 'No.' }]), [GET]: () => (reads++ === 0 ? undefined : read.promise) } }, async (dom) => {
    const notice = () => id(dom, 'set-notice').textContent;
    await tap(dom, id(dom, 'set-edit'));
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await visibility(dom, 'hidden');
    await visibility(dom, 'visible');
    await escape(dom);
    first.open(undefined);
    await settle(dom);
    assert.equal(notice(), 'my-take.wav is not in this set. No.');
    await dom.keydown('ArrowDown', { target: rows(dom)[0].querySelector('[data-move-toggle]') });
    await dom.act();
    assert.equal(notice(), 'Still saving. Try again.');
    read.open(undefined);
    await settle(dom);
    assert.equal(notice(), 'my-take.wav is not in this set. No.');
  });
});

test('add: the page that came back reads the set once all its adds are answered', async () => {
  const first = gate();
  const last = gate();
  let posts = 0;
  await withSet({ songs: [...LIBRARY(), song(5, 'Angie')], on: { [POST]: (b) => { posts += 1; return posts === 1 ? first.promise : posts > 3 && b.job_id === JOB(5) ? last.promise : undefined; } } }, async (dom, f) => {
    await openSheet(dom);
    for (const k of [3, 4, 5]) await tap(dom, addBtn(dom, k));
    await visibility(dom, 'hidden');
    await visibility(dom, 'visible');
    first.open(undefined);
    await settle(dom);
    assert.equal(f.sent(GET).length, 1);
    last.open(undefined);
    await settle(dom);
    assert.equal(f.sent(GET).length, 2);
  });
});

test('a bandmate’s copy read again after "Add 1 song" stays the bandmate view, also when it reads as an ordinary set; when it can’t be read the offer goes', async () => {
  for (const answer of [[200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items2() } }], OFFLINE]) {
    let reads = 0;
    const copy = { from_share: true, new_from_owner: { count: 1, titles: ['Late'], latest: '2026-12-23T10:00:00.000Z' } };
    await withSet({ list: copy, on: { [GET]: () => (reads++ === 0 ? undefined : answer), [`POST /api/set-lists/${LIST}/catch-up`]: () => [200, { added: [] }] } }, async (dom) => {
      await tap(dom, id(dom, 'catch-up-add'));
      assert.equal(reads, 2);
      assert.ok(id(dom, 'bandmate-set'));
      assert.equal(id(dom, 'catch-up-add'), null);
    });
  }
});

test('add: a song that was sent by a hidden page and then failed is sent by the next one too', async () => {
  let held = gate();
  await withSet({ on: { [POST]: () => held.promise } }, async (dom, f) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await visibility(dom, 'hidden');
    assert.equal(f.sent(POST).length, 2);
    held.open([409, { message: 'No.' }]);
    await settle(dom);
    await visibility(dom, 'visible');
    await settle(dom);
    held = gate();
    const before = f.sent(POST).length;
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    assert.equal(f.sent(POST).length, before + 1);
    await visibility(dom, 'hidden');
    assert.deepEqual(f.sent(POST).slice(before).map((c) => c.body.job_id), [JOB(3), JOB(4)]);
    held.open(undefined);
    await settle(dom);
  });
});

test('add: no answer is not a refusal: the page says it does not know, and stops once the list has the song', async () => {
  await withSet({}, async (dom, f) => {
    const notice = () => id(dom, 'set-notice').textContent;
    const row = { item_id: ITEM(9), position: 2, source: 'link', title: 'Lola', state: 'ready', job_id: JOB(3) };
    f.on[POST] = (body) => {
      if (body.job_id === JOB(3)) f.items = [...f.items, row]; // it got there; the answer did not come back
      return OFFLINE;
    };
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await escape(dom);
    assert.equal(notice(), `We don’t know if Lola and my-take.wav got into this set. ${NO_ANSWER}`);
    await dom.act(async () => { dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true })); });
    await settle(dom);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
    assert.equal(notice(), `We don’t know if my-take.wav got into this set. ${NO_ANSWER}`);
  });
});

test('add: an answer that got lost on the way (504, a body cut off) is not a refusal either; next to one, each has its own words', async () => {
  for (const lost of [[504, null], [201, null]]) {
    await withSet({ on: { [POST]: (b) => (b.job_id === JOB(3) ? lost : [409, { message: 'No.' }]) } }, async (dom, f) => {
      await openSheet(dom);
      await tap(dom, addBtn(dom, 3));
      await tap(dom, addBtn(dom, 4));
      await escape(dom);
      const notice = () => id(dom, 'set-notice').textContent;
      assert.equal(notice(), `my-take.wav is not in this set. No. We don’t know if Lola got into this set. ${NO_ANSWER}`);
      // Lola turns out to be there; a later failure does not bring its name back.
      f.items = [...f.items, { item_id: ITEM(9), position: 2, source: 'link', title: 'Lola', state: 'ready', job_id: JOB(3) }];
      const readAgain = async () => { await dom.act(async () => { dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true })); }); await settle(dom); };
      await readAgain();
      assert.equal(notice(), 'my-take.wav is not in this set. No.');
      // The same with the sheet open all along.
      f.items = f.items.slice(0, 2);
      await readAgain();
      await openSheet(dom);
      await tap(dom, addBtn(dom, 3));
      f.items = [...f.items, { item_id: ITEM(9), position: 2, source: 'link', title: 'Lola', state: 'ready', job_id: JOB(3) }];
      await readAgain();
      await tap(dom, addBtn(dom, 4));
      await escape(dom);
      assert.equal(notice(), 'my-take.wav is not in this set. No.');
    });
  }
});

test('add: three failures are counted, with the latest reason', async () => {
  let n = 0;
  await withSet({ songs: [...LIBRARY(), song(5, 'Angie')], on: { [POST]: () => [409, { message: `Reason ${n += 1}.` }] } }, async (dom) => {
    await openSheet(dom);
    for (const k of [3, 4, 5]) await tap(dom, addBtn(dom, k));
    await escape(dom);
    assert.equal(id(dom, 'set-notice').textContent, '3 songs are not in this set. Reason 3.');
  });
});

test('add: a failure is told wherever they are: on the row of a sheet opened again, then on the page; adding the song takes the words away', async () => {
  let answer = gate();
  await withSet({ on: { [POST]: () => answer.promise } }, async (dom, f) => {
    const notice = () => id(dom, 'set-notice').textContent;
    const error = () => pick(dom, 3).querySelector('[data-testid="set-add-song-error"]')?.textContent ?? null;
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await escape(dom);
    assert.equal(notice(), 'Adding 1 song…');
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    answer.open([409, { message: 'No.' }]);
    await settle(dom);
    assert.equal(f.sent(POST).length, 1, 'the tap on "Adding…" sent nothing more');
    assert.deepEqual([offer(pick(dom, 3)), error()], ['Add', 'No.']);
    await escape(dom);
    assert.equal(notice(), 'Lola is not in this set. No.');

    // Opened again, what was said is said; the song goes in, and the page no longer denies it.
    await openSheet(dom);
    assert.equal(error(), null);
    answer = gate();
    await tap(dom, addBtn(dom, 3));
    await escape(dom);
    answer.open(undefined);
    await settle(dom);
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep', 'Lola']);
    assert.equal(notice(), '');
  });
});

test('add: a move that has to wait for an add says so over "Adding…"; then the add is over, and a failure is told', async () => {
  for (const [answer, said] of [[[409, { message: 'No.' }], 'Lola is not in this set. No.'], [undefined, '']]) {
    const post = gate();
    await withSet({ on: { [POST]: () => post.promise } }, async (dom) => {
      const notice = () => id(dom, 'set-notice').textContent;
      await tap(dom, id(dom, 'set-edit'));
      await openSheet(dom);
      await tap(dom, addBtn(dom, 3));
      await escape(dom);
      await dom.keydown('ArrowDown', { target: rows(dom)[0].querySelector('[data-move-toggle]') });
      await dom.act();
      assert.equal(notice(), 'Still saving. Try again.');
      post.open(answer);
      await settle(dom);
      assert.equal(notice(), said);
    });
  }
});

test('add on a bandmate’s copy: back in its own view the page still says what is on its way and what failed; "Add 1 song" there reads the set only after it', async () => {
  const post = gate();
  const slow = gate();
  let hold = false;
  const copy = { from_share: true, new_from_owner: { count: 1, titles: ['Late'], latest: '2026-12-23T10:00:00.000Z' } };
  await withSet({ list: copy, on: { [GET]: () => (hold ? slow.promise : undefined), [POST]: () => post.promise, [`POST /api/set-lists/${LIST}/catch-up`]: () => [200, { added: [] }] } }, async (dom, f) => {
    await tap(dom, id(dom, 'bandmate-edit'));
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    await tap(dom, addBtn(dom, 4));
    await escape(dom);
    await tap(dom, id(dom, 'set-edit'));
    const news = () => id(dom, 'bandmate-news').textContent;
    assert.equal(news(), 'Adding 2 songs…');
    const read = f.sent(GET).length;
    await tap(dom, id(dom, 'catch-up-add'));
    assert.equal(f.sent(GET).length, read, 'the read waits for the add');
    post.open([409, { message: 'No.' }]);
    await settle(dom);
    assert.equal(f.sent(GET).length, read + 1);
    assert.equal(news(), 'Lola and my-take.wav are not in this set. No.');
    // The owner's new song is one of them: listed now, so no longer said to be missing.
    f.items = [...f.items, { item_id: ITEM(3), position: 2, source: 'link', title: 'Lola', state: 'ready', job_id: JOB(3) }];
    await tap(dom, id(dom, 'catch-up-add'));
    assert.equal(news(), 'my-take.wav is not in this set. No.');
    // And an add tapped while that read is out waits for it.
    hold = true;
    await tap(dom, id(dom, 'catch-up-add'));
    await tap(dom, id(dom, 'bandmate-edit'));
    await openSheet(dom);
    const sent = f.sent(POST).length;
    await tap(dom, addBtn(dom, 4));
    assert.equal(f.sent(POST).length, sent);
    slow.open(undefined);
    await settle(dom);
    assert.equal(f.sent(POST).length, sent + 1);
  });
});

test('add: the tail of a double tap on "+ Add songs" does not close a short sheet or follow its link; a held Enter does not open it again', async () => {
  for (const [opts, link] of [[{ songs: [] }, 'set-add-new-song'], [{ songs: [], items: [] }, 'set-add-new-song'], [{ on: { 'GET /api/library': () => [401, { message: 'Sign in.' }] } }, null]]) {
    await withSet(opts, async (dom) => {
      const real = Date.now;
      let now = 1_000_000;
      Date.now = () => now;
      const held = (el) => {
        const e = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
        // Only what the page itself holds back: happy-dom must not follow the link.
        const stop = (x) => { stop.held = x.defaultPrevented; x.preventDefault(); };
        dom.window.document.addEventListener('click', stop, { once: true });
        el.dispatchEvent(e);
        return stop.held;
      };
      try {
        const enter = new dom.window.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
        id(dom, 'set-add').dispatchEvent(enter);
        assert.equal(enter.defaultPrevented, true);
        await openSheet(dom);
        const a = link ? id(dom, link) : id(dom, 'set-add-signed-out').querySelector('a');
        now += 499;
        const back = id(dom, 'set-add-sheet-backdrop');
        await dom.pointer('pointerdown', back, { pointerType: 'touch' });
        await dom.act(() => back.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 })));
        assert.ok(id(dom, 'set-add-sheet'), 'the sheet stays');
        assert.equal(held(a), true);
        now += 1;
        assert.equal(held(a), false);
      } finally {
        Date.now = real;
      }
    });
  }
});

test('add: a pointer tap in the first half second after the songs come up is the tail of the tap that opened the sheet; the keyboard is not held', async () => {
  await withSet({}, async (dom, f) => {
    const real = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    const point = async (el) => { await dom.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 })); }); await settle(dom); };
    try {
      await openSheet(dom);
      now += 499;
      await point(addBtn(dom, 3));
      assert.equal(f.sent(POST).length, 0);
      now += 1;
      await point(addBtn(dom, 3));
      assert.equal(f.sent(POST).length, 1);
      await escape(dom);
      await openSheet(dom);
      await tap(dom, addBtn(dom, 4)); // detail 0
      assert.equal(f.sent(POST).length, 2);
      const held = new dom.window.KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
      id(dom, 'set-add-done').dispatchEvent(held);
      assert.equal(held.defaultPrevented, true, 'a held Enter does not press Done');
    } finally {
      Date.now = real;
    }
  });
});

test('add: a set with 200 songs says once that it is full, and offers no Add', async () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ item_id: `x${i}`, position: i, source: 'link', title: `Song ${i}`, state: 'ready', job_id: `y${i}` }));
  await withSet({ items }, async (dom) => {
    await openSheet(dom);
    assert.equal(id(dom, 'set-add-full').textContent, 'This set is full: a set holds up to 200 songs. Take one out to add another.');
    assert.equal(dom.findAll('[data-add]').length, 0);
    assert.equal(picks(dom).length, 3, 'the songs still show');
  });
});

test('add: a link the set already plays under another job reads "In this set", not "Added"', async () => {
  await withSet({ on: { [POST]: () => [200, { item_id: ITEM(1), added: false }] } }, async (dom) => {
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    assert.equal(offer(pick(dom, 3)), 'In this set');
    assert.equal(id(dom, 'set-add-said').textContent, 'Lola is in this set already.');
    assert.deepEqual(titles(dom), ['Wonderwall', 'Creep']);
    assert.equal(globalThis.__setAdds.n, 0);
  });
});

test('an order dropped by a drag is saved before an add', async () => {
  const put = gate();
  await withSet({ on: { [PUT]: () => put.promise } }, async (dom, f) => {
    await tap(dom, id(dom, 'set-edit'));
    rows(dom).forEach((r, i) => dom.stubRect(r, { top: 100 + 60 * i, height: 52, left: 0, width: 360 }));
    const h = rows(dom)[0].querySelector('[data-testid="set-drag"]');
    await dom.pointer('pointerdown', h, { clientX: 20, clientY: 126 });
    await dom.pointer('pointermove', h, { clientX: 20, clientY: 200 });
    await dom.pointer('pointerup', h, { clientX: 20, clientY: 200 });
    await settle(dom);
    assert.equal(f.sent(PUT).length, 1, 'the drag sent its order');
    await openSheet(dom);
    await tap(dom, addBtn(dom, 3));
    assert.equal(f.sent(POST).length, 0);
    put.open(undefined);
    await settle(dom);
    assert.deepEqual(f.items.map((it) => it.title), ['Creep', 'Wonderwall', 'Lola']);
    assert.deepEqual(titles(dom), ['Creep', 'Wonderwall', 'Lola']);
  });
});

// ── Make it again ─────────────────────────────────────────────────────────────
test('make it again: the cost before the tap, one request for two fast taps, then the row reads Processing, opens the song and has the focus', async () => {
  const g = gate();
  await withSet({ on: { [AUDIO(2)]: () => g.promise } }, async (dom, f) => {
    const b = id(dom, 'set-make-again');
    assert.equal(b.textContent, 'Make it again');
    // QA F4: the name is one string with no space before the colon.
    assert.equal(b.getAttribute('aria-label'), 'Make it again: Creep');
    assert.equal(dom.window.document.getElementById(b.getAttribute('aria-describedby')).textContent, 'Uses 1 of your monthly songs');
    assert.equal(dom.findAll('[data-testid="set-make-again"]').length, 1, 'only on the song without audio');
    b.focus();
    await dom.act(async () => { b.click(); b.click(); });
    await tap(dom, b);
    assert.equal(b.firstChild.textContent, 'Starting…');
    assert.equal(b.getAttribute('aria-label'), 'Starting…: Creep', 'the name follows the busy label');
    assert.deepEqual([b.getAttribute('aria-disabled'), b.hasAttribute('disabled')], ['true', false]);
    g.open([201, { id: JOB(9), status: 'queued' }]);
    await settle(dom);
    assert.equal(f.sent(AUDIO(2)).length, 1);
    const row = rows(dom)[1];
    assert.deepEqual([row.dataset.state, row.querySelector('[data-testid="set-item-state"]').textContent], ['processing', 'Processing']);
    const a = row.querySelector('a');
    assert.equal(a.getAttribute('href'), `/jobs/${JOB(9)}?set=${LIST}`);
    assert.equal(active(dom), a);
    assert.equal(id(dom, 'set-make-again'), null);
    assert.equal(id(dom, 'set-notice').textContent, 'Making Creep again. It takes a few minutes.');
    assert.equal(f.sent(GET).length, 1, 'no reload');
  });
});

test('make it again: every refusal shows its own words on the row, and the next tap tries again', async () => {
  const QUOTA = 'You have used your songs for this month.';
  const answers = [[402, { error_code: 'FREE_MONTHLY_QUOTA_EXHAUSTED', message: QUOTA }], [409, { error_code: 'NO_LINK', message: 'x' }], [500, null], OFFLINE, [201, { id: JOB(9) }]];
  await withSet({ on: { [AUDIO(2)]: () => answers.shift() } }, async (dom, f) => {
    for (const want of [QUOTA, NO_LINK_MSG, 'We could not make this song again. Please try again.', NO_ANSWER]) {
      await tap(dom, id(dom, 'set-make-again'));
      const said = id(dom, 'set-make-again-error');
      assert.deepEqual([said.textContent, said.getAttribute('role')], [want, 'alert']);
      assert.equal(id(dom, 'set-make-again').firstChild.textContent, 'Make it again');
      assert.equal(active(dom), id(dom, 'set-make-again'));
      assert.equal(rows(dom)[1].dataset.state, 'expired');
    }
    await tap(dom, id(dom, 'set-make-again'));
    assert.equal(id(dom, 'set-make-again-error'), null);
    assert.equal(rows(dom)[1].dataset.state, 'processing');
    assert.equal(f.sent(AUDIO(2)).length, 5);
  });
});

test('make it again: a song they had already (200) shows as it is now; focus that has moved on is left alone', async () => {
  const g = gate();
  await withSet({ on: { [AUDIO(2)]: () => g.promise } }, async (dom, f) => {
    await tap(dom, id(dom, 'set-make-again'));
    id(dom, 'set-edit').focus();
    f.items = f.items.map((it) => (it.item_id === ITEM(2) ? { ...it, state: 'ready', job_id: JOB(8) } : it));
    g.open([200, { id: JOB(8) }]);
    await settle(dom);
    assert.equal(rows(dom)[1].dataset.state, 'ready');
    assert.equal(rows(dom)[1].querySelector('a').getAttribute('href'), `/jobs/${JOB(8)}?set=${LIST}`);
    assert.equal(active(dom), id(dom, 'set-edit'));
    assert.equal(id(dom, 'set-notice').textContent, 'Creep is ready.');
  });
});

test('make it again: a demo set’s song says it does not count; a gone upload asks for the file, with the link; Edit shows neither', async () => {
  const items = [
    { item_id: ITEM(1), position: 0, source: 'link', title: demoSetSongTitle(DEMO_SETS[0].songs[0]), state: 'expired', job_id: null },
    { item_id: ITEM(2), position: 1, source: 'upload', title: 'my-take.wav', state: 'unavailable', job_id: null },
    { item_id: ITEM(3), position: 2, source: 'demo', title: 'Offline', state: 'unavailable', job_id: null },
  ];
  await withSet({ items }, async (dom, f) => {
    assert.equal(id(dom, 'set-make-again-cost').textContent, DEMO_PLAY_NOTE);
    const up = dom.findAll('[data-testid="set-upload-again"]');
    assert.equal(up.length, 1);
    assert.equal(up[0].textContent, 'Upload the file again, then add it here.');
    assert.match(up[0].querySelector('a').getAttribute('aria-label'), /^Upload the file again: .+/);
    assert.equal(up[0].closest('[data-item]').dataset.item, ITEM(2));
    assert.equal(up[0].querySelector('a').getAttribute('href'), '/#tool');
    await tap(dom, id(dom, 'set-edit'));
    assert.equal(dom.findAll('[data-testid="set-make-again"], [data-testid="set-upload-again"]').length, 0);
    assert.equal(dom.findAll('[data-remove]').length, 3, 'taking a song out is Edit’s ×, as before');
    assert.equal(f.calls.filter((c) => !c.key.startsWith('GET')).length, 0);
  });
});

test('copy and size: no em dash in the new words, and the new row is a full touch target', () => {
  const css = readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8');
  const row = css.match(/\n\.addRow \{([^}]*)\}/)[1];
  assert.match(row, /width: 100%;/);
  assert.match(row, /min-height: 56px;/);
  assert.ok(!readFileSync(join(WEB, 'src/components/setlists/AddSongs.tsx'), 'utf8').includes('—'));
});
