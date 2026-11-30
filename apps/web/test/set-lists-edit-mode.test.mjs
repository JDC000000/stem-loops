// Set list page, design audit #7 (2026-11-30): rows are read-only until "Edit".
//
// By default a row of an account's own list shows only its number, title and status: no drag
// handle, no ↑ ↓ ×. "Edit" switches every row to the reorder and remove controls; "Done" switches
// back. One button whose text changes, so focus stays on it; a hidden polite line says the mode;
// aria-controls names the list. Taking a song out moves focus to the × now in its place. Leaving
// Edit mode cancels a drag in progress. The Demo set and an empty list have no Edit.
// The REAL module graph in happy-dom, fetch stubbed per test. Layout (titles no longer wrapping
// to three lines at 390 and 320) is checked in real Chromium:
// packages/web-browser-gate/test/set-list-rows.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({ name: 'set-lists-edit-mode', entries: ['components/setlists/SetListView.tsx'] });
const React = (await import('react')).default;
const { SetListView } = await import(graph.url('components/setlists/SetListView.tsx'));

const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const items3 = () => [
  { item_id: 'a0000000-0000-4000-8000-000000000001', position: 0, source: 'link', title: 'Wonderwall', state: 'ready', job_id: 'j1' },
  { item_id: 'a0000000-0000-4000-8000-000000000002', position: 1, source: 'link', title: 'Creep', state: 'expired', job_id: null },
  { item_id: 'a0000000-0000-4000-8000-000000000003', position: 2, source: 'upload', title: 'my-take.wav', state: 'ready', job_id: 'j3' },
];

/** fetch stub over a server-side list: GET returns it, DELETE takes the item out of it. */
function stubServer(initial, { isDemo = false, deleteStatus = 200 } = {}) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const calls = [];
  let items = initial;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body });
    let status = 200;
    let out = { ok: true };
    if (method === 'DELETE') {
      status = deleteStatus;
      if (status === 200) items = items.filter((it) => it.item_id !== body.item_id);
    } else if (method === 'GET') {
      out = { list: { id: isDemo ? 'demo' : LIST, name: isDemo ? 'Demo set' : 'JAMS', is_demo: isDemo, items } };
    }
    return { ok: status >= 200 && status < 300, status, json: async () => out };
  };
  return { calls, restore: () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; } };
}

const rows = (dom) => [...dom.findAll('[data-testid="set-item"]')];
const edit = (dom) => dom.find('[data-testid="set-edit"]');
const active = (dom) => dom.window.document.activeElement;

test('#7 default: each row is number, title and status only; no handle, no ↑ ↓ ×; "Edit" controls the list', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.deepEqual(rows(dom).map((r) => r.textContent), ['1Wonderwall', '2CreepAudio expired', '3my-take.wav']);
      for (const r of rows(dom)) {
        assert.equal(r.querySelectorAll('button').length, 0, 'no buttons in a row by default');
        assert.equal(r.querySelector('[data-testid="set-drag"]'), null, 'no drag handle by default');
      }
      assert.equal(dom.findAll('[data-move]').length + dom.findAll('[data-remove]').length, 0);
      // The row number is the visible .pos span (not hidden into a handle).
      assert.doesNotMatch(rows(dom)[0].querySelector('[aria-hidden="true"]').className, /posInHandle/);
      assert.equal(rows(dom)[0].querySelector('a').getAttribute('href'), `/jobs/j1?set=${LIST}`, 'a ready row still opens the player');
      const b = edit(dom);
      assert.equal(b.tagName, 'BUTTON');
      assert.equal(b.getAttribute('type'), 'button');
      assert.equal(b.textContent, 'Edit');
      assert.equal(b.getAttribute('aria-controls'), 'set-items-list');
      assert.equal(dom.find('[data-testid="set-items"]').id, 'set-items-list', 'aria-controls names the list');
      assert.equal(dom.find('[data-testid="set-items"]').dataset.editing, undefined);
      assert.equal(dom.find('[data-testid="set-mode-line"]').textContent, '', 'nothing is announced before a switch');
      // Rename, "Delete list" and the keep-songs sentence are not behind Edit.
      assert.ok([...dom.findAll('button')].some((x) => x.textContent === 'Rename'));
      assert.ok(dom.find('[data-testid="set-delete"]'));
      assert.match(dom.find('[data-testid="set-view"]').textContent, /Deleting a list never deletes songs\./);
      assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Edit → Done: controls appear and go; focus stays on the one button; a polite line says the mode', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      const b = edit(dom);
      b.focus();
      await dom.act(() => b.click()); // Enter/Space on a <button> is a click
      assert.equal(edit(dom), b, 'the same element (not remounted)');
      assert.equal(active(dom), b, 'focus stays on the button');
      assert.equal(b.textContent, 'Done');
      assert.equal(b.getAttribute('aria-controls'), 'set-items-list');
      const line = dom.find('[data-testid="set-mode-line"]');
      assert.equal(line.getAttribute('aria-live'), 'polite');
      assert.equal(line.textContent, 'Editing. Move songs or take them out, then choose Done.');
      assert.equal(dom.find('[data-testid="set-items"]').dataset.editing, 'true');
      assert.equal(dom.findAll('[data-testid="set-drag"]').length, 3, 'a handle on every row');
      for (const [i, r] of rows(dom).entries()) {
        const t = items3()[i].title;
        assert.deepEqual(
          [...r.querySelectorAll('button')].map((x) => [x.textContent, x.getAttribute('aria-label')]),
          [['↑', `Move ${t} up`], ['↓', `Move ${t} down`], ['×', `Take ${t} out of this list`]],
        );
      }
      await dom.act(() => b.click());
      assert.equal(active(dom), b, 'focus stays on the button after Done');
      assert.equal(b.textContent, 'Edit');
      assert.equal(line.textContent, 'Done editing.');
      assert.equal(dom.find('[data-testid="set-items"]').dataset.editing, undefined);
      assert.equal(dom.findAll('[data-testid="set-drag"]').length + dom.findAll('[data-move]').length + dom.findAll('[data-remove]').length, 0);
      assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0, 'switching modes sends nothing');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 taking songs out: the result line stays; focus goes to the × in its place, else the last ×, else Done', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      const x = (i) => rows(dom)[i].querySelector('[data-remove]');
      const label = () => active(dom).getAttribute('aria-label');
      // Take out the last: no row in its place, so the new last row's × (Creep).
      await dom.act(() => x(2).click());
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method === 'DELETE').map((c) => [c.url, c.body]), [[`/api/set-lists/${LIST}/songs`, { item_id: items3()[2].item_id }]]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took my-take.wav out of this list. The song is still in your library.');
      assert.equal(label(), 'Take Creep out of this list');
      // Take out the first: focus goes to the × now first (Creep).
      await dom.act(() => x(0).click());
      await dom.act();
      assert.equal(active(dom), x(0));
      assert.equal(label(), 'Take Creep out of this list');
      // The first again (same index twice running): the only one left goes, focus goes to Done,
      // which stays while editing an empty list.
      await dom.act(() => x(0).click());
      await dom.act();
      assert.ok(dom.find('[data-testid="set-empty"]'));
      assert.equal(active(dom), edit(dom));
      assert.equal(edit(dom).textContent, 'Done');
      // Done on the empty list hides the button; focus goes to Rename, never <body>.
      await dom.act(() => edit(dom).click());
      assert.equal(edit(dom), null, 'no Edit on an empty list');
      assert.equal(active(dom).textContent, 'Rename');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a refused take-out keeps the song, says so, and keeps focus on its ×', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click());
      await dom.act();
      assert.equal(rows(dom).length, 3);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
      assert.equal(active(dom).getAttribute('aria-label'), 'Take Creep out of this list');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 leaving Edit mode mid-drag cancels the drag: nothing is sent, the order is unchanged', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      rows(dom).forEach((r, i) => dom.stubRect(r, { top: 100 + 60 * i, height: 52, left: 0, width: 360 }));
      const h = rows(dom)[0].querySelector('[data-testid="set-drag"]');
      await dom.pointer('pointerdown', h, { clientX: 20, clientY: 126 });
      await dom.pointer('pointermove', h, { clientX: 20, clientY: 300 });
      assert.equal(dom.findAll('[data-drag="true"]').length, 1, 'the drag is under way');
      await dom.act(() => edit(dom).click()); // Done, from the keyboard
      assert.equal(dom.findAll('[data-drag="true"]').length, 0);
      assert.equal(dom.findAll('[data-drop]').length, 0, 'no landing line left behind');
      await dom.pointer('pointerup', h, { clientX: 20, clientY: 300 });
      await dom.act();
      assert.equal(f.calls.filter((c) => c.method === 'PUT').length, 0);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), items3().map((it) => it.item_id));
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 the Demo set and an empty list have no Edit (and no mode line on the Demo set)', async () => {
  await withDom(async (dom) => {
    let f = stubServer(items3(), { isDemo: true });
    try {
      await dom.mount(React.createElement(SetListView, { id: 'demo' }));
      await dom.act();
      assert.equal(edit(dom), null);
      assert.equal(dom.find('[data-testid="set-mode-line"]'), null);
      await dom.unmountAll();
      f.restore();
      f = stubServer([]);
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.ok(dom.find('[data-testid="set-empty"]'));
      assert.equal(edit(dom), null, 'nothing to edit');
      assert.ok([...dom.findAll('button')].some((x) => x.textContent === 'Rename'), 'Rename is still there');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 the mode line is visually hidden, and Edit/Done is a neutral 44px control (no lime)', () => {
  const css = read('src/components/setlists/SetLists.module.css');
  const sr = css.match(/\n\.srOnly \{([^}]*)\}/)[1];
  for (const rule of [/position: absolute;/, /width: 1px;/, /height: 1px;/, /overflow: hidden;/, /clip: rect\(0 0 0 0\);/]) assert.match(sr, rule);
  const head = css.match(/\n\.headActions \{([^}]*)\}/)[1];
  assert.match(head, /display: flex;/);
  assert.match(head, /gap: var\(--space-2\);/, 'Rename and Edit do not touch');
  const sec = css.match(/\n\.secondary \{([^}]*)\}/)[1];
  assert.match(sec, /min-height: var\(--touch-min\);/);
  assert.doesNotMatch(css, /#a3e635|--accent/);
});
