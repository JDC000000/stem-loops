// Deleting songs, one or several, and finding them (JON 30V-DELETE): Download loops (the real
// LoopsView), the song library and "Your songs" on Play along (the real LibraryList / YourSongs),
// and the pick-up card that must not keep offering a deleted song. The server half is
// library-delete-pg.test.mjs. happy-dom only: no layout; packages/web-browser-gate measures that.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';

globalThis.__sdForgot = [];
globalThis.__sdPurged = [];
const graph = buildModuleGraph({
  name: 'songs-delete-several',
  entries: ['app/loops/LoopsView.tsx', 'components/library/LibraryList.tsx', 'components/landing/YourSongs.tsx', 'components/landing/PickUpCard.tsx'],
  overrides: {
    'lib/play/stem-cache.ts': 'export const noteStemRetention = async () => {}; export const purgeStemCacheJob = async (id) => { globalThis.__sdPurged.push(id); };',
    'components/LoopResults.tsx': 'export const LoopResults = () => null;',
    'lib/history.ts': 'export const getStoredHistoryEntries = () => []; export const getHistoryEntries = () => []; export const removeFromHistory = (id) => { globalThis.__sdForgot.push(id); };',
  },
});
const React = (await import('react')).default;
const { default: LoopsView, songFromLibrary } = await import(graph.url('app/loops/LoopsView.tsx'));
const { LibraryList } = await import(graph.url('components/library/LibraryList.tsx'));
const { YourSongs } = await import(graph.url('components/landing/YourSongs.tsx'));
const { PickUpCard } = await import(graph.url('components/landing/PickUpCard.tsx'));
const { listedSongs } = await import(graph.url('lib/library.ts'));
const { deleteSong, DELETE_REPEAT_GUARD_MS } = await import(graph.url('components/library/SongRemoval.tsx'));

let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const NOW = realNow();
const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const idOf = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NAMES = ['Zero Band - Alpha', 'One Band - Bravo', 'Two Band - Charlie', 'Three Band - Delta', 'Four Band - Echo', 'Five Band - Foxtrot', 'Six Band - Golf', 'Sigur Rós - Hoppípolla', 'Eight Band - India'];
/** Library rows, newest first: song n is n hours old. */
const row = (n, over = {}) => ({ id: idOf(n), title: NAMES[n], youtube_url: null, original_filename: null, video_id: null, bpm: 100, musical_key: 'A major', status: 'done', created_at: iso(NOW - (n + 1) * HOUR), expires_at: iso(NOW + 100 * HOUR), is_demo: false, ...over });
const rowsOf = (count) => Array.from({ length: count }, (_, n) => row(n));

const settle = async (dom) => {
  for (let i = 0; i < 6; i += 1) await dom.act(() => new Promise((r) => setTimeout(r, 0)));
};
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const all = (dom, id) => dom.findAll(`[data-testid="${id}"]`);
const click = async (dom, el) => {
  assert.ok(el, 'the control is there');
  await dom.act(() => el.click());
  await settle(dom);
};
const confirmIt = async (dom) => {
  skipped += DELETE_REPEAT_GUARD_MS + 50;
  await click(dom, q(dom, 'library-remove-confirm'));
};
const pickRow = (dom, name) => all(dom, 'pick-row').find((r) => r.textContent.includes(name));
const pick = (dom, name) => click(dom, pickRow(dom, name).querySelector('input'));
const bin = (dom, name) => all(dom, 'library-delete').find((b) => b.getAttribute('aria-label').includes(name));
const OK = { ok: true };
const REFUSED = { ok: false, message: 'We could not delete that song. Please try again.' };
const OFFLINE = { ok: false, offline: true, message: 'We couldn’t reach stem-loops. Check your connection and try again.' };
const SIGNED_OUT = { ok: false, signedOut: true, message: 'Sign in again to delete this song.' };

// ---------- Download loops ----------
async function loops(dom, rows, { answer = () => OK, wide = false, jobId = null, ...over } = {}) {
  const calls = { deleted: [], opened: [], urls: [] };
  const deps = {
    listSongs: () => [],
    listLibrary: async () => ({ kind: 'ok', songs: rows.map(songFromLibrary) }),
    fetchJob: async (id) => { calls.opened.push(id); return { kind: 'error' }; },
    fetchStemsState: async () => null,
    setUrl: (id) => calls.urls.push(id),
    replaceUrl: (id) => calls.urls.push(id),
    isWide: () => wide,
    now: () => NOW,
    deleteSong: async (id) => { calls.deleted.push(id); return answer(id, calls); },
    ...over,
  };
  calls.host = await dom.mount(React.createElement(LoopsView, { deps, initialJobId: jobId }));
  await settle(dom);
  return calls;
}
const loopTitles = (dom) => all(dom, 'lp-song').map((s) => s.querySelector('.lp-song-id').textContent);

test('Download loops: the bin asks, then deletes that song only; the note says so and has the focus', async () => {
  await withDom(async (dom) => {
    const calls = await loops(dom, rowsOf(3));
    const b = bin(dom, 'Bravo');
    assert.equal(b.closest('a'), null, 'beside the link, not inside it');
    await click(dom, b);
    assert.deepEqual(calls.deleted, [], 'nothing before the confirm');
    const sheet = q(dom, 'library-remove-sheet');
    assert.match(sheet.textContent, /Delete “One Band - Bravo”\?/);
    assert.match(sheet.textContent, /You don’t get the monthly song back\. This can’t be undone\./);
    // The second tap of a double tap lands here: ignored.
    await click(dom, q(dom, 'library-remove-confirm'));
    assert.deepEqual(calls.deleted, [], 'a double tap deletes nothing');
    await confirmIt(dom);
    assert.deepEqual(calls.deleted, [idOf(1)]);
    assert.deepEqual(loopTitles(dom), ['Alpha', 'Charlie']);
    const note = q(dom, 'library-removed-note');
    assert.equal(note.textContent, 'Deleted “One Band - Bravo”.');
    assert.equal(dom.document.activeElement === note, true, 'the focus is on the note');
  });
});

test('Download loops: a song that didn\'t finish has a bin; one in the making and a demo have none and can\'t be picked', async () => {
  await withDom(async (dom) => {
    await loops(dom, [row(0, { status: 'failed' }), row(1, { status: 'separating' }), row(2, { is_demo: true }), row(3)]);
    assert.deepEqual(all(dom, 'library-delete').map((b) => b.getAttribute('aria-label')), ['Delete song: Zero Band - Alpha, Didn’t finish', 'Delete song: Three Band - Delta']);
    await click(dom, q(dom, 'select-toggle'));
    assert.deepEqual(all(dom, 'pick-row').map((r) => r.querySelector('input') !== null), [true, false, false, true]);
    assert.equal(all(dom, 'library-delete').length, 0, 'no bins while picking');
  });
});

test('a song that did not finish: the sheet does not talk of sets or a monthly song; mixed picks do', async () => {
  await withDom(async (dom) => {
    await loops(dom, [row(0, { status: 'failed' }), row(1, { status: 'failed' }), row(2)]);
    const said = () => q(dom, 'library-remove-sheet').textContent;
    const close = async () => { skipped += 600; await click(dom, [...q(dom, 'library-remove-sheet').querySelectorAll('button')].at(-1)); };
    await click(dom, bin(dom, 'Alpha'));
    assert.match(said(), /It didn’t finish, so there is nothing to play\. Any free “Try again” goes too\. Your monthly song count stays the same\. This can’t be undone\./);
    assert.doesNotMatch(said(), /sets/);
    await close();
    await click(dom, q(dom, 'select-toggle'));
    await pick(dom, 'Alpha');
    await pick(dom, 'Bravo');
    await click(dom, q(dom, 'select-delete'));
    assert.match(said(), /They didn’t finish, so there is nothing to play\. Any free “Try again” goes too\./);
    assert.deepEqual([...q(dom, 'library-remove-names').querySelectorAll('li')].map((l) => l.textContent), ['Zero Band - Alpha · Didn’t finish', 'One Band - Bravo · Didn’t finish']);
    await close();
    await pick(dom, 'Charlie');
    await click(dom, q(dom, 'select-delete'));
    assert.match(said(), /they stop playing in your sets/);
  });
});

test('Song library: only lines without audio picked: the bar says Remove, as the sheet does', async () => {
  await withDom(async (dom) => {
    const entry = (n) => ({ entry_id: `e${n}`, state: 'expired', input_kind: 'upload', original_filename: `Old ${n}.wav`, title: `Old ${n}`, created_at: iso(NOW - 90 * HOUR) });
    const calls = [];
    await dom.mount(React.createElement(LibraryList, { songs: listedSongs([row(0, { status: 'failed' })], [], NOW, [entry(1), entry(2)]), deps: listDeps(calls) }));
    await settle(dom);
    assert.match(bin(dom, 'Alpha').getAttribute('aria-label'), /, Didn’t finish$/);
    await click(dom, bin(dom, 'Alpha'));
    assert.match(q(dom, 'library-remove-sheet').textContent, /It didn’t finish/);
    skipped += 600;
    await click(dom, [...q(dom, 'library-remove-sheet').querySelectorAll('button')].at(-1));
    await click(dom, q(dom, 'select-toggle'));
    assert.equal(q(dom, 'select-delete').textContent, 'Delete');
    await pick(dom, 'Old 1');
    assert.equal(q(dom, 'select-delete').textContent, 'Remove');
    await pick(dom, 'Old 2');
    assert.equal(q(dom, 'select-delete').textContent, 'Remove 2 songs');
    await click(dom, q(dom, 'select-delete'));
    assert.match(q(dom, 'library-remove-sheet').textContent, /Remove 2 songs from your library\?/);
    await confirmIt(dom);
    assert.deepEqual(calls, ['entry:e1', 'entry:e2']);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Removed 2 songs from your library.');
  });
});

test('Download loops: search from 8 songs, by title and artist, accents aside; picks outlive it and the sheet names them', async () => {
  await withDom(async (dom) => {
    await loops(dom, rowsOf(7));
    assert.equal(q(dom, 'library-search'), null, '7 songs: no search');
  });
  await withDom(async (dom) => {
    await loops(dom, rowsOf(8));
    assert.ok(q(dom, 'library-search'), '8 songs: a search');
  });
  await withDom(async (dom) => {
    const calls = await loops(dom, rowsOf(9));
    const type = async (t) => { await dom.act(() => setNativeValue(q(dom, 'library-search'), t)); await settle(dom); };
    await type('hoppipolla ros');
    assert.deepEqual(loopTitles(dom), ['Hoppípolla']);
    await type('zzz');
    assert.deepEqual(loopTitles(dom), []);
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    await type('');
    assert.equal(loopTitles(dom).length, 9);
    await click(dom, q(dom, 'select-toggle'));
    await pick(dom, 'Alpha');
    await type('bravo');
    await pick(dom, 'Bravo');
    assert.equal(q(dom, 'library-removed-note').textContent, '2 picked');
    await click(dom, q(dom, 'select-delete'));
    assert.deepEqual([...q(dom, 'library-remove-names').querySelectorAll('li')].map((l) => l.textContent), ['Zero Band - Alpha', 'One Band - Bravo']);
    await confirmIt(dom);
    assert.deepEqual(calls.deleted, [idOf(0), idOf(1)]);
  });
});

test('Download loops: several go one after another, with the count; Select ends; Delete does nothing with none picked', async () => {
  await withDom(async (dom) => {
    const waiting = [];
    const calls = await loops(dom, rowsOf(4), { answer: () => new Promise((r) => waiting.push(r)) });
    await click(dom, q(dom, 'select-toggle'));
    assert.equal(q(dom, 'library-removed-note').textContent, 'Pick the songs to delete.');
    assert.equal(q(dom, 'select-delete').getAttribute('aria-disabled'), 'true');
    await click(dom, q(dom, 'select-delete'));
    assert.equal(q(dom, 'library-remove-confirm'), null, 'nothing picked: no sheet');
    await pick(dom, 'Delta');
    assert.equal(q(dom, 'select-delete').getAttribute('aria-disabled'), null);
    await click(dom, q(dom, 'select-toggle')); // Cancel
    await click(dom, q(dom, 'select-toggle'));
    assert.equal(q(dom, 'library-removed-note').textContent, 'Pick the songs to delete.', 'Cancel forgot the pick');
    for (const n of ['Alpha', 'Bravo', 'Charlie']) await pick(dom, n);
    await pick(dom, 'Charlie'); // and off again
    await pick(dom, 'Delta');
    assert.equal(q(dom, 'select-delete').textContent, 'Delete 3 songs');
    await click(dom, q(dom, 'select-delete'));
    assert.match(q(dom, 'library-remove-sheet').textContent, /Delete 3 songs\?/);
    assert.match(q(dom, 'library-remove-sheet').textContent, /Their files are deleted.*Deleting doesn’t give monthly songs back\. This can’t be undone\./);
    await confirmIt(dom);
    assert.equal(q(dom, 'library-remove-confirm').textContent, 'Deleting 1 of 3…');
    assert.equal(q(dom, 'library-remove-confirm').getAttribute('aria-disabled'), 'true');
    await confirmIt(dom);
    assert.deepEqual(calls.deleted, [idOf(0)], 'one at a time, and a second press starts nothing');
    for (let i = 0; i < 3; i += 1) { await dom.act(() => waiting[i](OK)); await settle(dom); }
    assert.deepEqual(calls.deleted, [idOf(0), idOf(1), idOf(3)]);
    assert.equal(q(dom, 'library-remove-confirm'), null, 'closed');
    assert.deepEqual(loopTitles(dom), ['Charlie']);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Deleted 3 songs.');
  });
});

test('Download loops: one refusal does not stop the rest, and stays on the sheet and picked; offline and signed out stop at once', async () => {
  await withDom(async (dom) => {
    let refuse = true;
    const calls = await loops(dom, rowsOf(4), { answer: (id) => (refuse && id === idOf(1) ? REFUSED : OK) });
    await click(dom, q(dom, 'select-toggle'));
    for (const n of ['Alpha', 'Bravo', 'Charlie']) await pick(dom, n);
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    assert.deepEqual(calls.deleted, [idOf(0), idOf(1), idOf(2)]);
    const sheet = q(dom, 'library-remove-sheet');
    assert.equal(sheet.querySelector('[role="alert"]').textContent, 'Deleted 2 of 3. We could not delete that song. Please try again.');
    assert.deepEqual([...q(dom, 'library-remove-names').querySelectorAll('li')].map((l) => l.textContent), ['One Band - Bravo']);
    await dom.act(() => { skipped += 600; });
    await click(dom, [...sheet.querySelectorAll('button')].at(-1)); // Keep them
    assert.equal(q(dom, 'library-removed-note').textContent, '1 picked', 'still in Select, the one left still picked');
    refuse = false;
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    assert.deepEqual(calls.deleted.slice(3), [idOf(1)]);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Deleted “One Band - Bravo”.');
  });
  for (const stop of [OFFLINE, SIGNED_OUT]) {
    await withDom(async (dom) => {
      const calls = await loops(dom, rowsOf(4), { answer: (id) => (id === idOf(1) ? stop : OK) });
      await click(dom, q(dom, 'select-toggle'));
      for (const n of ['Alpha', 'Bravo', 'Charlie']) await pick(dom, n);
      await click(dom, q(dom, 'select-delete'));
      await confirmIt(dom);
      assert.deepEqual(calls.deleted, [idOf(0), idOf(1)], 'the third is not tried');
      const alert = q(dom, 'library-remove-sheet').querySelector('[role="alert"]');
      assert.ok(alert.textContent.startsWith(`Deleted 1 of 3. ${stop.message}`));
      assert.equal(alert.querySelector('a')?.getAttribute('href') ?? null, stop.signedOut ? '/login?return_to=/loops' : null);
      assert.deepEqual(all(dom, 'pick-row').length, 3, 'the two that are left are still listed');
    });
  }
});

test('several: "Stop" lets the song under way finish and sends no more; the rest stay picked', async () => {
  await withDom(async (dom) => {
    const waiting = [];
    const calls = await loops(dom, rowsOf(4), { answer: () => new Promise((r) => waiting.push(r)) });
    await click(dom, q(dom, 'select-toggle'));
    for (const n of ['Alpha', 'Bravo', 'Charlie']) await pick(dom, n);
    await click(dom, q(dom, 'select-delete'));
    const keep = () => q(dom, 'library-remove-keep');
    assert.equal(keep().textContent, 'Keep them');
    await confirmIt(dom);
    assert.equal(keep().textContent, 'Stop');
    assert.equal(keep().getAttribute('aria-disabled'), null);
    await click(dom, keep());
    assert.equal(keep().textContent, 'Stopping…');
    assert.equal(keep().getAttribute('aria-disabled'), 'true');
    assert.ok(q(dom, 'library-remove-confirm'), 'the sheet stays until the answer');
    await dom.act(() => waiting[0](OK));
    await settle(dom);
    assert.deepEqual(calls.deleted, [idOf(0)]);
    assert.equal(q(dom, 'library-remove-confirm'), null, 'closed');
    assert.equal(q(dom, 'library-removed-note').textContent, '2 picked');
    // The next run starts fresh, and its last song can't be stopped any more.
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    await dom.act(() => waiting[1](OK));
    await settle(dom);
    assert.deepEqual(calls.deleted, [idOf(0), idOf(1), idOf(2)]);
    assert.equal(keep().textContent, 'Keep them');
    assert.equal(keep().getAttribute('aria-disabled'), 'true');
    skipped += 600;
    await click(dom, keep());
    assert.equal(keep().textContent, 'Keep them', 'nothing left to stop');
    await dom.act(() => waiting[2](OK));
    await settle(dom);
    assert.deepEqual(loopTitles(dom), ['Delta']);
  });
});

test('several: leaving the page stops the run', async () => {
  await withDom(async (dom) => {
    const waiting = [];
    const calls = await loops(dom, rowsOf(3), { answer: () => new Promise((r) => waiting.push(r)) });
    await click(dom, q(dom, 'select-toggle'));
    for (const n of ['Alpha', 'Bravo']) await pick(dom, n);
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    await dom.rerender(calls.host, React.createElement('p', null, 'elsewhere'));
    await dom.act(() => waiting[0](OK));
    await settle(dom);
    assert.deepEqual(calls.deleted, [idOf(0)]);
  });
});

test('Download loops: Back never goes to a song deleted here, and a closing sheet follows nothing', async () => {
  await withDom(async (dom) => {
    let url;
    const calls = await loops(dom, rowsOf(4), { wide: true, jobId: idOf(0), subscribeUrl: (fn) => { url = fn; return () => {}; } });
    await click(dom, bin(dom, 'Alpha'));
    await confirmIt(dom);
    calls.urls.length = 0;
    calls.opened.length = 0;
    await dom.act(() => url(idOf(0)));
    await settle(dom);
    assert.deepEqual(calls.urls, [idOf(1)], 'the entry gets the address of the song that is open');
    assert.deepEqual(calls.opened, [], 'nothing is loaded');
    await dom.act(() => url(idOf(1)));
    await settle(dom);
    assert.deepEqual(calls.urls, [idOf(1)]);
    await dom.act(() => url(idOf(2)));
    await settle(dom);
    assert.deepEqual([...new Set(calls.opened)], [idOf(2)], 'Back to a song that is still here opens it');
  });
});

test('Download loops: after a delete the sheet\'s own step back does not take the focus to the song opened before', async () => {
  await withDom(async (dom) => {
    let url;
    await loops(dom, rowsOf(3), { subscribeUrl: (fn) => { url = fn; return () => {}; } });
    await click(dom, all(dom, 'lp-song').find((s) => s.textContent.includes('Alpha')));
    await dom.act(() => url(null));
    await settle(dom);
    assert.match(dom.document.activeElement.textContent, /Alpha/, 'back in the list: the row that was open');
    await click(dom, bin(dom, 'Bravo'));
    await confirmIt(dom);
    await dom.act(() => url(null));
    await settle(dom);
    assert.equal(dom.document.activeElement.textContent, 'Deleted “One Band - Bravo”.');
  });
});

test('a second partial run counts from the start; signed out wins over an earlier refusal; a new sheet starts clean', async () => {
  await withDom(async (dom) => {
    let round = 0;
    const calls = await loops(dom, rowsOf(4), {
      answer: (id) => {
        if (id === idOf(0)) return OK;
        if (id === idOf(1)) return round === 0 ? REFUSED : OK;
        return REFUSED;
      },
    });
    const alert = () => q(dom, 'library-remove-sheet').querySelector('[role="alert"]');
    await click(dom, q(dom, 'select-toggle'));
    for (const n of ['Alpha', 'Bravo', 'Charlie']) await pick(dom, n);
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    assert.match(alert().textContent, /^Deleted 1 of 3\. /);
    round = 1;
    await confirmIt(dom);
    assert.match(alert().textContent, /^Deleted 2 of 3\. /);
    skipped += 600;
    await click(dom, [...q(dom, 'library-remove-sheet').querySelectorAll('button')].at(-1));
    await click(dom, q(dom, 'select-delete'));
    assert.equal(alert(), null, 'the old error is not on a new sheet');
    assert.equal(calls.deleted.length, 5);
  });
  await withDom(async (dom) => {
    await loops(dom, rowsOf(4), { answer: (id) => (id === idOf(0) ? REFUSED : SIGNED_OUT) });
    await click(dom, q(dom, 'select-toggle'));
    for (const n of ['Alpha', 'Bravo']) await pick(dom, n);
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    const alert = q(dom, 'library-remove-sheet').querySelector('[role="alert"]');
    assert.ok(alert.textContent.startsWith(SIGNED_OUT.message));
    assert.ok(alert.querySelector('a'), 'with the link to sign in');
  });
});

test('Download loops: deleting the open song closes it; on a wide screen the next song that is LEFT opens', async () => {
  for (const wide of [false, true]) {
    await withDom(async (dom) => {
      const calls = await loops(dom, rowsOf(4), { wide, jobId: idOf(0) });
      await click(dom, q(dom, 'select-toggle'));
      await pick(dom, 'Alpha');
      await pick(dom, 'Bravo');
      await click(dom, q(dom, 'select-delete'));
      calls.opened.length = 0;
      await confirmIt(dom);
      assert.ok(calls.urls.includes(null), 'the address no longer names it');
      assert.deepEqual([...new Set(calls.opened)], wide ? [idOf(2)] : [], 'never a song that was about to go');
      assert.equal(dom.find('main').getAttribute('data-mode'), wide ? 'song' : 'list');
    });
  }
});

test('Download loops: another song deleted leaves the open one alone', async () => {
  await withDom(async (dom) => {
    const calls = await loops(dom, rowsOf(3), { wide: true, jobId: idOf(0) });
    calls.urls.length = 0;
    await click(dom, bin(dom, 'Charlie'));
    await confirmIt(dom);
    assert.deepEqual(calls.urls, []);
    assert.equal(dom.find('main').getAttribute('data-mode'), 'song');
  });
});

test('Download loops: the last song deleted shows the empty page, and says what went', async () => {
  await withDom(async (dom) => {
    await loops(dom, [row(0)]);
    assert.equal(q(dom, 'select-toggle'), null, 'one song: no Select');
    await click(dom, bin(dom, 'Alpha'));
    await confirmIt(dom);
    assert.equal(dom.find('main').getAttribute('data-empty'), 'true');
    assert.equal(q(dom, 'library-removed-note').textContent, 'Deleted “Zero Band - Alpha”.');
    assert.equal(dom.document.activeElement === q(dom, 'library-removed-note'), true);
  });
});

test('Download loops: a list read that was already on its way does not bring a deleted song back', async () => {
  await withDom(async (dom) => {
    const rows = [row(0), row(1), row(2, { status: 'separating' })];
    const answer = { kind: 'ok', songs: rows.map(songFromLibrary) };
    const late = [];
    const timers = [];
    let reads = 0;
    await loops(dom, rows, {
      listLibrary: () => ((reads += 1) === 1 ? Promise.resolve(answer) : new Promise((r) => late.push(() => r(answer)))),
      setTimer: (fn) => { timers.push(fn); return () => {}; },
    });
    // A song is in the making, so the list is read again on a timer; that read leaves before the delete.
    for (const t of timers.splice(0)) await dom.act(t);
    assert.equal(late.length, 1, 'the second read is on its way');
    await click(dom, bin(dom, 'Alpha'));
    await confirmIt(dom);
    await dom.act(late[0]);
    await settle(dom);
    assert.deepEqual(loopTitles(dom), ['Bravo', 'Charlie']);
  });
});

// ---------- the song library and Play along ----------
const listDeps = (calls, answer = () => OK) => ({
  remake: async () => ({ ok: false, message: 'x' }),
  remove: async (id) => { calls.push(`entry:${id}`); return answer(id); },
  deleteSong: async (id) => { calls.push(id); return answer(id); },
  go: () => {},
  lastOpened: () => ({}),
});
const libTitles = (dom) => all(dom, 'song-title').map((t) => t.textContent);

test('Song library: a song and an expired line picked together, each through its own route', async () => {
  await withDom(async (dom) => {
    const calls = [];
    const entry = { entry_id: 'e1', state: 'expired', input_kind: 'youtube', youtube_url: 'https://youtu.be/bbbbbbbbbbb', title: 'Old Tune', video_id: null, bpm: null, musical_key: null, created_at: iso(NOW - 90 * HOUR) };
    const songs = listedSongs([row(0), row(1), row(2, { status: 'separating' })], [], NOW, [entry]);
    await dom.mount(React.createElement(LibraryList, { songs, deps: listDeps(calls) }));
    await settle(dom);
    await click(dom, q(dom, 'select-toggle'));
    assert.equal(pickRow(dom, 'Charlie').querySelector('input'), null, 'in the making: not to be picked');
    assert.deepEqual(all(dom, 'pick-row').map((r) => r.querySelector('input')?.getAttribute('aria-label') ?? null), ['Zero Band - Alpha, 100 BPM · A major', 'One Band - Bravo, 100 BPM · A major', null, 'Old Tune, Audio expired']);
    await pick(dom, 'Alpha');
    await pick(dom, 'Bravo');
    await pick(dom, 'Bravo'); // and off again
    await pick(dom, 'Old Tune');
    assert.equal(q(dom, 'select-delete').textContent, 'Delete 2 songs');
    await click(dom, q(dom, 'select-delete'));
    assert.deepEqual([...q(dom, 'library-remove-names').querySelectorAll('li')].map((l) => l.textContent), ['Zero Band - Alpha', 'Old Tune · Audio expired']);
    await confirmIt(dom);
    assert.deepEqual(calls, [idOf(0), 'entry:e1']);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Deleted 2 songs.');
    assert.equal(q(dom, 'select-toggle'), null, 'one song left that can go: no Select');
  });
});

test('Song library: a list line that could not be removed: the sheet says how many were Removed, not Deleted', async () => {
  await withDom(async (dom) => {
    const entry = (n) => ({ entry_id: `e${n}`, state: 'expired', input_kind: 'upload', original_filename: `Old ${n}.wav`, title: `Old ${n}`, created_at: iso(NOW - 90 * HOUR) });
    await dom.mount(React.createElement(LibraryList, { songs: listedSongs([], [], NOW, [entry(1), entry(2)]), deps: listDeps([], (id) => (id === 'e2' ? REFUSED : OK)) }));
    await settle(dom);
    await click(dom, q(dom, 'select-toggle'));
    await pick(dom, 'Old 1');
    await pick(dom, 'Old 2');
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    assert.match(q(dom, 'library-remove-sheet').textContent, /Removed 1 of 2\./);
  });
});

test('Song library: one that could not be deleted stays picked, still in Select', async () => {
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LibraryList, { songs: listedSongs(rowsOf(3), []), deps: listDeps([], (id) => (id === idOf(0) ? REFUSED : OK)) }));
    await settle(dom);
    await click(dom, q(dom, 'select-toggle'));
    await pick(dom, 'Alpha');
    await pick(dom, 'Bravo');
    await click(dom, q(dom, 'select-delete'));
    await confirmIt(dom);
    skipped += 600;
    await click(dom, [...q(dom, 'library-remove-sheet').querySelectorAll('button')].at(-1));
    assert.equal(q(dom, 'library-removed-note').textContent, '1 picked');
    assert.equal(pickRow(dom, 'Alpha').querySelector('input').checked, true);
  });
});

test('Song library: Cancel forgets the picks and deletes nothing', async () => {
  await withDom(async (dom) => {
    const calls = [];
    await dom.mount(React.createElement(LibraryList, { songs: listedSongs(rowsOf(3), []), deps: listDeps(calls) }));
    await settle(dom);
    const toggle = q(dom, 'select-toggle');
    await click(dom, toggle);
    await pick(dom, 'Alpha');
    assert.equal(toggle.textContent, 'Cancel');
    await click(dom, toggle);
    assert.equal(all(dom, 'pick-row').length, 0);
    await click(dom, toggle);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Pick the songs to delete.');
    assert.deepEqual(calls, []);
  });
});

const withFetch = async (handler, body) => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const [status, json] = handler(String(url), init.method ?? 'GET');
    return { ok: status < 300, status, json: async () => json };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
};
const signIn = (dom) => { dom.document.cookie = 'sb-test-auth-token=x'; };

test('Play along: a visitor makes no request and sees nothing; a 401, an error or no songs show nothing', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [200, { songs: rowsOf(3) }], async (calls) => {
      await dom.mount(React.createElement(YourSongs));
      await settle(dom);
      assert.deepEqual(calls, []);
      assert.equal(q(dom, 'your-songs'), null);
    });
  });
  for (const answer of [[401, { error_code: 'AUTH_REQUIRED' }], [500, { songs: rowsOf(3) }], [200, { songs: [] }], [200, {}]]) {
    await withDom(async (dom) => {
      signIn(dom);
      await withFetch(() => answer, async (calls) => {
        await dom.mount(React.createElement(YourSongs));
        await settle(dom);
        assert.deepEqual(calls, ['GET /api/library']);
        assert.equal(q(dom, 'your-songs'), null);
      });
    });
  }
});

test('Play along: the newest five, search over all of them, a link to the rest; delete brings the next one up', async () => {
  await withDom(async (dom) => {
    signIn(dom);
    await withFetch((_u, m) => (m === 'DELETE' ? [200, { ok: true }] : [200, { songs: rowsOf(9) }]), async (calls) => {
      await dom.mount(React.createElement(YourSongs));
      await settle(dom);
      assert.deepEqual(libTitles(dom), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']);
      assert.equal(q(dom, 'library-sort'), null, 'no sort menu here');
      const link = q(dom, 'home-all-songs');
      assert.equal(link.textContent, 'All 9 songs');
      assert.equal(link.getAttribute('href'), '/history');
      await dom.act(() => setNativeValue(q(dom, 'library-search'), 'band'));
      assert.equal(libTitles(dom).length, 8, 'a search is not cut');
      assert.equal(q(dom, 'home-all-songs'), null);
      await dom.act(() => setNativeValue(q(dom, 'library-search'), ''));
      await click(dom, q(dom, 'select-toggle'));
      assert.equal(q(dom, 'home-all-songs'), null, 'no way to lose the picks');
      assert.equal(q(dom, 'home-search-hint').textContent, 'Search to pick from all 9 songs.');
      // A pick outlives a search, also one that hides it.
      await pick(dom, 'Bravo');
      await dom.act(() => setNativeValue(q(dom, 'library-search'), 'india'));
      await pick(dom, 'India');
      assert.equal(q(dom, 'library-removed-note').textContent, '2 picked');
      await click(dom, q(dom, 'select-delete'));
      assert.equal(q(dom, 'library-remove-names').querySelectorAll('li').length, 2);
      skipped += 600;
      await click(dom, [...q(dom, 'library-remove-sheet').querySelectorAll('button')].at(-1));
      await dom.act(() => setNativeValue(q(dom, 'library-search'), ''));
      await click(dom, q(dom, 'select-toggle'));
      assert.equal(q(dom, 'home-search-hint'), null);
      globalThis.__sdForgot.length = 0;
      globalThis.__sdPurged.length = 0;
      await click(dom, bin(dom, 'Alpha'));
      await confirmIt(dom);
      assert.deepEqual(calls.slice(1), [`DELETE /api/library/songs/${idOf(0)}`]);
      assert.deepEqual(globalThis.__sdForgot, [idOf(0)]);
      assert.deepEqual(globalThis.__sdPurged, [idOf(0)], 'the audio this browser kept goes too');
      assert.deepEqual(libTitles(dom), ['Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot']);
    });
  });
});

test('Play along: signed out meanwhile: the sheet says so and links to signing in', async () => {
  await withDom(async (dom) => {
    signIn(dom);
    await withFetch((_u, m) => (m === 'DELETE' ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in again to delete this song.' }] : [200, { songs: rowsOf(2) }]), async () => {
      await dom.mount(React.createElement(YourSongs));
      await settle(dom);
      await click(dom, bin(dom, 'Alpha'));
      await confirmIt(dom);
      const alert = q(dom, 'library-remove-sheet').querySelector('[role="alert"]');
      assert.match(alert.textContent, /^Sign in again to delete this song\./);
      assert.equal(alert.querySelector('a').getAttribute('href'), '/login');
      assert.equal(libTitles(dom).length, 2, 'the song stays');
    });
  });
});

test('Play along: five songs need no search and no link; all deleted, one line says how to start again', async () => {
  await withDom(async (dom) => {
    signIn(dom);
    await withFetch((_u, m) => (m === 'DELETE' ? [200, { ok: true }] : [200, { songs: rowsOf(5) }]), async () => {
      await dom.mount(React.createElement(YourSongs));
      await settle(dom);
      assert.equal(q(dom, 'library-search'), null);
      assert.equal(q(dom, 'home-all-songs'), null);
      await click(dom, q(dom, 'select-toggle'));
      assert.equal(q(dom, 'home-search-hint'), null, 'all five are here');
      for (const n of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']) await pick(dom, n);
      await click(dom, q(dom, 'select-delete'));
      await confirmIt(dom);
      assert.equal(q(dom, 'library-empty').textContent, 'No songs left. Paste one to start again.');
    });
  });
});

test('Play along: a page restored by Back reads the songs again', async () => {
  await withDom(async (dom) => {
    signIn(dom);
    let songs = rowsOf(3);
    await withFetch(() => [200, { songs }], async (calls) => {
      await dom.mount(React.createElement(YourSongs));
      await settle(dom);
      const show = async (persisted) => {
        const e = new dom.window.Event('pageshow');
        Object.defineProperty(e, 'persisted', { value: persisted });
        await dom.act(() => dom.window.dispatchEvent(e));
        await settle(dom);
      };
      songs = [row(3), row(4)];
      await click(dom, q(dom, 'select-toggle'));
      await show(false);
      assert.equal(calls.length, 1, 'an ordinary load reads once');
      await show(true);
      assert.deepEqual(libTitles(dom), ['Delta', 'Echo']);
      assert.equal(q(dom, 'select-toggle').textContent, 'Select', 'and starts the list afresh');
    });
  });
});

test('the pick-up card asks again after a delete, and goes when its song is gone', async () => {
  await withDom(async (dom) => {
    const A = idOf(0);
    let body = { song: { id: A, label: 'Zero Band - Alpha' }, minutes_this_week: 0 };
    let reads = 0;
    const store = { getItem: (k) => (k.includes('last') || k.includes('open') ? JSON.stringify({ [A]: 5 }) : null), setItem() {} };
    const deps = {
      cookie: () => 'sb-abc-auth-token=x', storage: () => store, part: () => 'bass', now: () => new Date(NOW),
      fetch: async () => { reads += 1; return { ok: true, json: async () => body }; },
    };
    await dom.mount(React.createElement(PickUpCard, { deps }));
    await settle(dom);
    assert.ok(q(dom, 'pick-up'), 'shown');
    assert.equal(reads, 1);
    body = { song: null, minutes_this_week: 0 };
    await withFetch(() => [404, { error_code: 'NOT_FOUND' }], () => dom.act(() => deleteSong(A)));
    await settle(dom);
    assert.equal(reads, 2);
    assert.equal(q(dom, 'pick-up'), null);
    // A refused delete changes nothing.
    await withFetch(() => [500, {}], async () => assert.equal((await deleteSong(A)).ok, false));
    await settle(dom);
    assert.equal(reads, 2);
  });
});
