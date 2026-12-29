// #747: the /history list after Remove. (1) Removing the last row says the library is empty, not
// `No songs match “”.` (2) After a successful Remove, focus lands on a polite status line that says
// what happened; Cancel still returns focus to the row's Remove button.
// happy-dom only: no layout, not run in a browser or on a phone.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

const graph = buildModuleGraph({ name: 'library-empty-focus', entries: ['components/library/LibraryList.tsx'] });
const React = (await import('react')).default;
const { LibraryList, TOOLS_FROM_SONGS, DELETE_REPEAT_GUARD_MS } = await import(graph.url('components/library/LibraryList.tsx'));

const song = (n, label) => ({
  key: `entry:e${n}`, id: null, entryId: `e${n}`, label, meta: null, createdAtMs: 1000 - n, expiresAtMs: null,
  source: 'entry', isDemo: false, thumbUrl: null, state: 'expired', isUpload: false, searchText: label.toLowerCase(),
});
const ONE = [song(1, 'Never Gonna')];
const TWO = [song(1, 'Never Gonna'), song(2, 'Other Tune')];
// The search box is there from TOOLS_FROM_SONGS songs up.
const fill = (songs) => [...songs, ...Array.from({ length: TOOLS_FROM_SONGS - songs.length }, (_, i) => song(20 + i, `Filler ${i}`))];

// The sheet ignores presses just after it opens (a double tap on the bin): let that time go by.
let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const pastGuard = () => { skipped += DELETE_REPEAT_GUARD_MS + 50; };
const tick = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 0)));
const REFUSED = { ok: false, message: 'We could not remove that song. Please try again.' };
const deps = (remove) => ({ remake: async () => ({ ok: false, message: 'x' }), remove: async (id) => ((await remove(id)) ? { ok: true } : REFUSED), go: () => {}, lastOpened: () => ({}) });
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const rowRemove = (dom, n) => dom.find(`[data-testid="library-entry"][data-entry="e${n}"] [data-testid="library-remove"]`);
const mount = async (dom, songs, d, extra = {}) => {
  await dom.mount(React.createElement(LibraryList, d ? { songs, deps: d, ...extra } : { songs, ...extra }));
  await dom.act();
};
const openAndConfirm = async (dom, n) => {
  await dom.act(() => rowRemove(dom, n).click());
  pastGuard();
  await dom.act(() => q(dom, 'library-remove-confirm').click());
  await tick(dom);
};

test('removing the only row shows the empty-library sentence (pointing at + New song), not the no-match text', async () => {
  await withDom(async (dom) => {
    await mount(dom, ONE, deps(async () => true));
    await openAndConfirm(dom, 1);
    const empty = q(dom, 'library-empty');
    assert.ok(empty, 'empty-library sentence shown');
    // UI audit 12-23: the start link is the page header's "+ New song" (app/history/page.tsx,
    // pinned in library-ui.test.mjs); the empty panel names it instead of linking a second time.
    assert.match(empty.textContent, /^No songs left in your library\.Use \+ New song to paste a link or upload a file, then play along with its parts\.Play one of ours/);
    assert.equal(q(dom, 'library-empty-panel').textContent, 'No songs left in your library.Use + New song to paste a link or upload a file, then play along with its parts.');
    assert.equal(empty.querySelectorAll('a:not([data-demo])').length, 0, 'no second start link in the panel');
    assert.equal(empty.querySelectorAll('a[data-demo]').length, 3, 'the demo songs follow');
    assert.equal(q(dom, 'library-no-match') === null, true, 'no no-match text');
    assert.doesNotMatch(dom.document.body.textContent, /No songs match/);
  });
});

// R1 review (PR 1111, finding 4): the panel says "Use + New song"; when the page header shows no
// "+ New song" (app/history/page.tsx shows it only after a signed-in library read), the words are
// a real link to the same paste box, so the sentence never points at a button that is not there.
test('no "+ New song" in the header: the empty panel links to the paste box itself', async () => {
  await withDom(async (dom) => {
    await mount(dom, ONE, deps(async () => true), { newSongInHeader: false });
    await openAndConfirm(dom, 1);
    const panel = q(dom, 'library-empty-panel');
    assert.equal(panel.textContent, 'No songs left in your library.Use + New song to paste a link or upload a file, then play along with its parts.');
    const link = q(dom, 'library-empty-new-song');
    assert.ok(link && panel.contains(link), 'a start link in the panel');
    assert.equal(link.tagName, 'A');
    assert.equal(link.getAttribute('href'), '/#tool');
    assert.equal(link.textContent, '+ New song');
    assert.equal(link.style.minHeight, 'var(--touch-min)', 'a 44px tap target');
  });
});

test('the history page tells the list whether its header has "+ New song" (signed in only)', () => {
  const page = readFileSync(join(WEB, 'src/app/history/page.tsx'), 'utf8');
  assert.match(page, /\{signedIn \? \(\s*<a href="\/#tool" className=\{kit\.primary\} data-testid="history-new-song">/);
  assert.match(page, /<StarterSongs newSongInHeader=\{signedIn\} \/>/);
  assert.match(page, /<LibraryList songs=\{songs\} newSongInHeader=\{signedIn\} onEmptied=\{onEmptied\} \/>/);
});

test('a search that matches nothing while songs remain still says no match (not empty library)', async () => {
  await withDom(async (dom) => {
    await mount(dom, fill(TWO), deps(async () => true));
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'zzz'));
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});

test('after removing one row and searching for nothing, it is still the no-match text', async () => {
  await withDom(async (dom) => {
    await mount(dom, fill(TWO), deps(async () => true));
    await openAndConfirm(dom, 1);
    assert.equal(q(dom, 'library-empty') === null, true, 'songs are left');
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'zzz'));
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});

test('the removed-note region exists before any remove, is a polite status, focusable, and empty', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    const note = q(dom, 'library-removed-note');
    assert.ok(note, 'region rendered up front');
    assert.equal(note.getAttribute('role'), 'status');
    assert.equal(note.getAttribute('tabindex'), '-1');
    assert.equal(note.textContent, '');
  });
});

test('successful remove: the note names the title and has focus; the row is gone', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    const note = q(dom, 'library-removed-note');
    await openAndConfirm(dom, 1);
    assert.equal(q(dom, 'library-removed-note'), note, 'same live region node');
    assert.equal(note.textContent, 'Removed “Never Gonna” from your library.');
    assert.equal(dom.document.activeElement === note, true, 'focus is on the note');
    assert.equal(rowRemove(dom, 1) === null, true);
  });
});

test('successful remove of the last row: focus is on the note beside the empty-library text', async () => {
  await withDom(async (dom) => {
    await mount(dom, ONE, deps(async () => true));
    await openAndConfirm(dom, 1);
    const note = q(dom, 'library-removed-note');
    assert.equal(note.textContent, 'Removed “Never Gonna” from your library.');
    assert.equal(dom.document.activeElement === note, true);
  });
});

test('removing the last row while a search that matches it is typed: the box stays to the end, then the empty-library text, not no-match; focus on the note', async () => {
  await withDom(async (dom) => {
    const songs = fill(ONE);
    await mount(dom, songs, deps(async () => true));
    // Down to one song: a search box that is on the page is not taken away.
    for (const x of songs.slice(1)) await openAndConfirm(dom, x.entryId.slice(1));
    assert.equal(dom.findAll('[data-testid="library-entry"]').length, 1);
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'never'));
    assert.ok(rowRemove(dom, 1), 'row matches the search and is listed');
    await openAndConfirm(dom, 1);
    const empty = q(dom, 'library-empty');
    assert.ok(empty, 'empty-library sentence shown');
    assert.match(empty.textContent, /^No songs left in your library\.Use \+ New song to paste a link or upload a file, then play along with its parts\.Play one of ours/);
    assert.equal(empty.querySelectorAll('a:not([data-demo])').length, 0, 'no second start link in the panel');
    assert.equal(q(dom, 'library-no-match') === null, true, 'no no-match text');
    assert.doesNotMatch(dom.document.body.textContent, /No songs match/);
    const note = q(dom, 'library-removed-note');
    assert.equal(note.textContent, 'Removed “Never Gonna” from your library.');
    assert.equal(dom.document.activeElement === note, true, 'focus is on the note');
  });
});

test('Keep it returns focus to the row Remove button and leaves no note', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    const btn = rowRemove(dom, 1);
    await dom.act(() => btn.click());
    const keep = dom.find('[data-testid="library-remove-sheet"] [data-autofocus]');
    pastGuard();
    await dom.act(() => keep.click());
    assert.equal(dom.document.activeElement === btn, true, 'focus back on Remove');
    assert.equal(q(dom, 'library-removed-note').textContent, '');
  });
});

test('Escape returns focus to the row Remove button', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    const btn = rowRemove(dom, 1);
    await dom.act(() => btn.click());
    await dom.keydown('Escape', { target: dom.document.activeElement });
    assert.equal(dom.find('[data-testid="library-remove-sheet"] [data-autofocus]') === null, true, 'sheet closed');
    assert.equal(dom.document.activeElement === btn, true);
  });
});

test('Remove: a press just after the sheet opens is ignored, on its button and beside the sheet', async () => {
  await withDom(async (dom) => {
    const removed = [];
    await mount(dom, TWO, deps(async (id) => removed.push(id)));
    const beside = async () => {
      const el = q(dom, 'library-remove-sheet-backdrop');
      await dom.pointer('pointerdown', el, { pointerType: 'touch' });
      await dom.act(() => el.click());
    };
    await dom.act(() => rowRemove(dom, 1).click());
    await dom.act(() => q(dom, 'library-remove-confirm').click());
    await beside();
    await tick(dom);
    assert.deepEqual(removed, []);
    assert.ok(q(dom, 'library-remove-confirm'), 'the question is still there');
    pastGuard();
    await beside();
    assert.equal(q(dom, 'library-remove-confirm') === null, true, 'later, a tap beside it closes it');
    await openAndConfirm(dom, 1);
    assert.deepEqual(removed, ['e1'], 'and a press of its own removes the row');
  });
});

test('failed remove: no note, the sheet stays open with the alert, the row stays', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => false));
    await openAndConfirm(dom, 1);
    const sheet = dom.find('[data-testid="library-remove-sheet"]');
    assert.match(sheet.querySelector('[role="alert"]').textContent, /We could not remove that song\./);
    assert.equal(q(dom, 'library-removed-note').textContent, '');
    assert.ok(rowRemove(dom, 1), 'row still listed');
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});

test('opening the sheet again clears the previous note', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO.concat([song(3, 'Third')]), deps(async () => true));
    await openAndConfirm(dom, 1);
    assert.match(q(dom, 'library-removed-note').textContent, /^Removed “Never Gonna”/);
    await dom.act(() => rowRemove(dom, 2).click());
    assert.equal(q(dom, 'library-removed-note').textContent, '', 'cleared on open');
    pastGuard();
    await dom.act(() => q(dom, 'library-remove-confirm').click());
    await tick(dom);
    assert.equal(q(dom, 'library-removed-note').textContent, 'Removed “Other Tune” from your library.');
  });
});

test('production default deps (fetch stubbed): remove the only row -> DELETE, empty library, focus on the note', async () => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await withDom(async (dom) => {
      await mount(dom, ONE);
      await openAndConfirm(dom, 1);
      assert.deepEqual(calls, [{ url: '/api/library/e1', method: 'DELETE' }]);
      assert.ok(q(dom, 'library-empty'));
      assert.equal(q(dom, 'library-no-match') === null, true);
      const note = q(dom, 'library-removed-note');
      assert.equal(note.textContent, 'Removed “Never Gonna” from your library.');
      assert.equal(dom.document.activeElement === note, true);
    });
  } finally {
    globalThis.fetch = real;
  }
});

test('a library with a live (unremovable) row and a search with no match says no match, not empty library', async () => {
  const live = { ...song(9, 'Live Tune'), key: 'job-9', id: 'job-9', entryId: null, source: 'library', state: 'ready' };
  await withDom(async (dom) => {
    await mount(dom, fill([live]), deps(async () => true));
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'zzz'));
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});

// The demo sets under the list scroll a picked set's card into view in their own first effect
// (DemoSets.tsx). A list that sorted itself again after that moved the card off screen.
test('the list is in its final order when its neighbours run their first effect', async () => {
  const live = (n) => ({ ...song(n, `Tune ${n}`), key: `job-${n}`, id: `job-${n}`, entryId: null, source: 'library', state: 'ready' });
  await withDom(async (dom) => {
    const order = () => [...dom.document.querySelectorAll('[data-testid="song-title"]')].map((e) => e.textContent);
    let seen = null;
    const Below = () => {
      React.useEffect(() => { seen = order(); }, []);
      return null;
    };
    const d = { ...deps(async () => true), lastOpened: () => ({ 'job-3': 5000 }) };
    await dom.mount(React.createElement(React.Fragment, null, React.createElement(LibraryList, { songs: [live(1), live(2), live(3)], deps: d }), React.createElement(Below)));
    await tick(dom);
    assert.deepEqual(seen, ['Tune 3', 'Tune 1', 'Tune 2'], 'last opened first, from the first draw');
    assert.deepEqual(order(), seen, 'and it does not move after that');
  });
});

test('search and sort are there from 8 songs; under that the list starts right away', async () => {
  assert.equal(TOOLS_FROM_SONGS, 8);
  for (const [n, there] of [[1, false], [7, false], [8, true], [9, true]]) {
    await withDom(async (dom) => {
      await mount(dom, Array.from({ length: n }, (_, i) => song(i + 1, `Song ${i + 1}`)), deps(async () => true));
      for (const id of ['library-tools', 'library-search', 'library-sort']) assert.equal(q(dom, id) !== null, there, `${id} with ${n} songs`);
      assert.equal(dom.findAll('[data-testid="library-entry"]').length, n, 'every song is listed either way');
      assert.ok(q(dom, 'library-removed-note'), 'the live region is there either way');
    });
  }
});
