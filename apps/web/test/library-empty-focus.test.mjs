// #747: the /history list after Remove. (1) Removing the last row says the library is empty, not
// `No songs match “”.` (2) After a successful Remove, focus lands on a polite status line that says
// what happened; Cancel still returns focus to the row's Remove button.
// happy-dom only: no layout, not run in a browser or on a phone.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'library-empty-focus', entries: ['components/library/LibraryList.tsx'] });
const React = (await import('react')).default;
const { LibraryList } = await import(graph.url('components/library/LibraryList.tsx'));

const song = (n, label) => ({
  key: `entry:e${n}`, id: null, entryId: `e${n}`, label, meta: null, createdAtMs: 1000 - n, expiresAtMs: null,
  source: 'entry', isDemo: false, thumbUrl: null, state: 'expired', isUpload: false, searchText: label.toLowerCase(),
});
const ONE = [song(1, 'Never Gonna')];
const TWO = [song(1, 'Never Gonna'), song(2, 'Other Tune')];

const tick = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 0)));
const deps = (remove) => ({ remake: async () => ({ ok: false, message: 'x' }), remove, go: () => {}, lastOpened: () => ({}) });
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
const rowRemove = (dom, n) => dom.find(`[data-testid="library-entry"][data-entry="e${n}"] [data-testid="library-remove"]`);
const mount = async (dom, songs, d) => {
  await dom.mount(React.createElement(LibraryList, d ? { songs, deps: d } : { songs }));
  await dom.act();
};
const openAndConfirm = async (dom, n) => {
  await dom.act(() => rowRemove(dom, n).click());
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
    assert.match(empty.textContent, /^No songs left in your library\.Use \+ New song to paste a link, then play along with its parts\.Play one of ours/);
    assert.equal(q(dom, 'library-empty-panel').textContent, 'No songs left in your library.Use + New song to paste a link, then play along with its parts.');
    assert.equal(empty.querySelectorAll('a:not([data-demo])').length, 0, 'no second start link in the panel');
    assert.equal(empty.querySelectorAll('a[data-demo]').length, 3, 'the demo songs follow');
    assert.equal(q(dom, 'library-no-match') === null, true, 'no no-match text');
    assert.doesNotMatch(dom.document.body.textContent, /No songs match/);
  });
});

test('a search that matches nothing while songs remain still says no match (not empty library)', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'zzz'));
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});

test('after removing one of two rows and searching for nothing, it is still the no-match text', async () => {
  await withDom(async (dom) => {
    await mount(dom, TWO, deps(async () => true));
    await openAndConfirm(dom, 1);
    assert.equal(q(dom, 'library-empty') === null, true, 'one song is left');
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

test('removing the last row while a search that matches it is typed: empty-library text, not no-match; focus on the note', async () => {
  await withDom(async (dom) => {
    await mount(dom, ONE, deps(async () => true));
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'never'));
    assert.ok(rowRemove(dom, 1), 'row matches the search and is listed');
    await openAndConfirm(dom, 1);
    const empty = q(dom, 'library-empty');
    assert.ok(empty, 'empty-library sentence shown');
    assert.match(empty.textContent, /^No songs left in your library\.Use \+ New song to paste a link, then play along with its parts\.Play one of ours/);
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

test('a library with only a live (unremovable) row and a search with no match says no match, not empty library', async () => {
  const live = { ...song(9, 'Live Tune'), key: 'job-9', id: 'job-9', entryId: null, source: 'library', state: 'ready' };
  await withDom(async (dom) => {
    await mount(dom, [live], deps(async () => true));
    await dom.act(() => setNativeValue(q(dom, 'library-search'), 'zzz'));
    assert.match(q(dom, 'library-no-match').textContent, /No songs match “zzz”\./);
    assert.equal(q(dom, 'library-empty') === null, true);
  });
});
