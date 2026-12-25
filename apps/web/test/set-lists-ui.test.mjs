// The /sets pages (#322; Phase B, B2): SetListsIndex and SetListView from the REAL module
// graph in happy-dom, fetch stubbed per test. Layout and paint are out of reach here (no layout
// engine): the 390x844 / 360x800 screens are in docs/design/screens-2026-11-22/b2-set-lists/.
//
// AC 7: create = "+ New set list" (1) -> "Create" with "Set list 1" prefilled (2).
// AC 8: Move up / Move down are real buttons (keyboard-operable), >= 44px, and keep focus on
//       the moved song. They show under the song's name in Edit mode; the arrow keys on the name
//       move it too.
// AC 3: the delete confirm says deleting a set never deletes songs.
// AC 6: the Demo set, signed out, read-only, with "Unavailable" rows.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

/** A Supabase session cookie. Without one the page shows signed out and makes no request (QA-04, #555). */
const SESSION_COOKIE = 'sb-test-auth-token=x';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 'set-lists-ui',
  entries: ['components/setlists/SetListsIndex.tsx', 'components/setlists/SetListView.tsx', 'lib/play/auto-next.ts', 'app/sets/[id]/page.tsx'],
  packages: { 'next/navigation': 'const router = { push: (h) => globalThis.__setPagePush(h) }; export const useRouter = () => router;' },
});
const React = (await import('react')).default;
const { SetListsIndex } = await import(graph.url('components/setlists/SetListsIndex.tsx'));
const { SetListView } = await import(graph.url('components/setlists/SetListView.tsx'));
const auto = await import(graph.url('lib/play/auto-next.ts'));
const { default: SetPage } = await import(graph.url('app/sets/[id]/page.tsx'));

const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const NEW = '9e8d7c6b-5a49-4382-9172-6a5b4c3d2e1f';

function stubFetch(handler) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; } };
}
function stubAssign(dom) {
  const went = [];
  const loc = dom.window.location;
  const real = loc.assign;
  loc.assign = (u) => went.push(u);
  return { went, restore: () => { loc.assign = real; } };
}

test('AC 7: "+ New set list" (tap 1) opens a sheet prefilled "Set list 1"; "Create" (tap 2) makes it and opens it', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'POST'
      ? [201, { list: { id: NEW, name: 'Set list 1', song_count: 0, updated_at: 'x' } }]
      : [200, { lists: [], max_lists: 50 }]));
    const nav = stubAssign(dom);
    try {
      dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      assert.ok(dom.find('[data-testid="sets-empty"]'), 'empty state');
      assert.ok(dom.find('[data-testid="sets-demo"]'), 'the Demo set is listed');
      await dom.act(() => dom.find('[data-testid="sets-new"]').click()); // tap 1
      assert.equal(dom.find('[data-testid="sets-new-name"]').value, 'Set list 1');
      assert.equal(dom.window.document.activeElement, dom.find('[data-testid="sets-new-name"]'), 'the name field has focus');
      await dom.act(() => dom.find('[data-testid="sets-create"]').click()); // tap 2
      await dom.act();
      const post = f.calls.find((c) => c.method === 'POST');
      assert.deepEqual([post.url, post.body], ['/api/set-lists', { name: 'Set list 1' }]);
      assert.deepEqual(nav.went, [`/sets/${NEW}`]);
      // The sheet's Create is the view's one lime action.
      assert.match(dom.find('[data-testid="sets-create"]').getAttribute('style'), /var\(--accent\)/);
    } finally {
      nav.restore();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('index: two lists show with their counts; the next prefill skips a taken name', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { lists: [
      { id: LIST, name: 'Set list 1', song_count: 3, updated_at: 'x' },
      { id: NEW, name: 'JAMS', song_count: 1, updated_at: 'x' },
    ] }]);
    try {
      dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      // UI audit 12-23: each row ends in a quiet "›" mark, hidden from screen readers.
      assert.deepEqual([...dom.findAll('[data-testid="sets-row"]')].map((r) => r.textContent), ['Set list 13 songs›', 'JAMS1 song›']);
      assert.ok([...dom.findAll('[data-testid="sets-row"]')].every((r) => r.lastElementChild.getAttribute('aria-hidden') === 'true'), 'the › is decorative');
      await dom.act(() => dom.find('[data-testid="sets-new"]').click());
      assert.equal(dom.find('[data-testid="sets-new-name"]').value, 'Set list 2');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('index signed out: the Demo set is still there, with a sign-in line, no "+ New set list"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [401, {}]);
    try {
      dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      assert.ok(dom.find('[data-testid="sets-demo"]'));
      assert.ok(dom.find('[data-testid="sets-sign-in"]'));
      assert.equal(dom.find('[data-testid="sets-new"]'), null);
      assert.equal(dom.find('[data-testid="sets-back"]')?.getAttribute('href'), '/history', 'signed out, a link back to the songs (no tabs)');
      assert.equal(dom.find('[data-testid="library-tabs"]'), null, 'signed out, no Songs | Set lists tabs');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

const items3 = () => [
  { item_id: 'a0000000-0000-4000-8000-000000000001', position: 0, source: 'link', title: 'Wonderwall', state: 'ready', job_id: 'j1' },
  { item_id: 'a0000000-0000-4000-8000-000000000002', position: 1, source: 'link', title: 'Creep', state: 'expired', job_id: null },
  { item_id: 'a0000000-0000-4000-8000-000000000003', position: 2, source: 'upload', title: 'my-take.wav', state: 'ready', job_id: 'j3' },
];

test('AC 8: Move up / Move down are keyboard-operable buttons; the order is sent whole; focus follows the song', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'PUT' ? [200, { ok: true }] : [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items3() } }]));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      const rows = () => [...dom.findAll('[data-testid="set-item"]')];
      assert.deepEqual(rows().map((r) => r.dataset.state), ['ready', 'expired', 'ready']);
      assert.equal(rows()[1].querySelector('[data-testid="set-item-state"]').textContent, 'Audio expired');
      assert.equal(rows()[0].querySelector('a').getAttribute('href'), `/jobs/j1?set=${LIST}`);
      assert.equal(rows()[1].querySelector('a'), null, 'an expired song is not a link');
      await dom.act(() => dom.find('[data-testid="set-edit"]').click()); // design audit #7: Move lives in Edit mode
      const up = (i) => rows()[i].querySelector('[data-move="up"]');
      const down = (i) => rows()[i].querySelector('[data-move="down"]');
      const name = (i) => rows()[i].querySelector('[data-move-toggle]');
      assert.equal(dom.findAll('[data-move]').length, 0, 'closed until a name is tapped');
      await dom.act(() => name(0).click());
      assert.equal(up(0).disabled, true, 'the first song cannot move up');
      await dom.act(() => name(2).click());
      assert.equal(down(2).disabled, true, 'the last song cannot move down');
      assert.equal(dom.findAll('[data-move]').length, 2, 'one song at a time');
      assert.equal(name(1).tagName, 'BUTTON', 'the name opens Up and Down from the keyboard too');
      await dom.act(() => name(1).click());
      assert.equal(name(1).getAttribute('aria-expanded'), 'true');
      for (const b of [up(1), down(1)]) {
        assert.equal(b.tagName, 'BUTTON');
        assert.equal(b.getAttribute('type'), 'button');
        assert.match(b.getAttribute('aria-label'), /^Move Creep (up|down)$/);
      }
      down(1).focus();
      await dom.act(() => down(1).click()); // Enter/Space on a <button> is a click
      await dom.act();
      const put = f.calls.find((c) => c.method === 'PUT');
      assert.equal(put.url, `/api/set-lists/${LIST}/songs`);
      assert.deepEqual(put.body.order, [items3()[0].item_id, items3()[2].item_id, items3()[1].item_id]);
      assert.deepEqual(rows().map((r) => r.querySelector('[data-move-toggle]').textContent), ['Move 1Wonderwall', 'Move 2my-take.wav', 'Move 3CreepAudio expired']);
      const active = dom.window.document.activeElement;
      assert.equal(active.closest('[data-testid="set-item"]').dataset.item, items3()[1].item_id, 'focus stayed on Creep');
      assert.match(dom.find('[data-testid="set-notice"]').textContent, /Moved Creep down/);
      // The arrow keys on the name move the song straight away, and focus stays on its name.
      name(2).focus();
      await dom.act(() => name(2).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
      await dom.act();
      const puts = f.calls.filter((c) => c.method === 'PUT');
      assert.equal(puts.length, 2);
      assert.deepEqual(puts[1].body.order, items3().map((it) => it.item_id));
      assert.equal(dom.window.document.activeElement, name(1), 'focus on the moved song');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
  const css = read('src/components/setlists/SetLists.module.css');
  const btn = css.match(/\n\.iconBtn\s*\{([^}]*)\}/)[1];
  assert.match(btn, /min-width:\s*var\(--touch-min\);/);
  assert.match(btn, /min-height:\s*var\(--touch-min\);/);
  assert.match(btn, /border:\s*1\.5px solid var\(--border-control\);/);
  // Up and Down are the text buttons: as tall as a finger needs.
  assert.match(css.match(/\n\.secondary\s*\{([^}]*)\}/)[1], /min-height:\s*var\(--touch-min\);/);
});

test('AC 3: Delete set asks first and says deleting a set never deletes songs; confirming deletes and goes back', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [204, null] : [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items3() } }]));
    const nav = stubAssign(dom);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(dom.find('[data-testid="set-delete"]'), null, 'Delete lives in Edit');
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      // 30B: the line that stood under the list is gone; the confirm says it.
      assert.doesNotMatch(dom.find('[data-testid="set-view"]').textContent, /never deletes songs/);
      await dom.act(() => dom.find('[data-testid="set-delete"]').click());
      const sheet = dom.find('[data-testid="set-delete-sheet"]');
      assert.match(sheet.textContent, /Delete “JAMS”\?/);
      assert.match(sheet.textContent, /Deleting a set never deletes songs\./);
      assert.equal(f.calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing deleted before the confirm');
      await dom.act(() => dom.find('[data-testid="set-delete-confirm"]').click());
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.url), [`/api/set-lists/${LIST}`]);
      assert.deepEqual(nav.went, ['/sets']);
    } finally {
      nav.restore();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('30B: one Share and one Delete, each giving focus back; opening Share makes no link, "Create link" does', async () => {
  await withDom(async (dom) => {
    let on = false;
    const f = stubFetch((url, init) => {
      if (url.endsWith('/share')) {
        if (init.method === 'POST') on = true;
        return [200, { share: on ? { path: '/s/abc' } : null, full: false }];
      }
      return [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items3() } }];
    });
    const settle = () => dom.act(() => new Promise((r) => setTimeout(r, 50)));
    const posts = () => f.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/share')).length;
    const sheet = () => dom.find('[data-testid="set-share-sheet-backdrop"]');
    const close = () => dom.act(() => dom.find('[data-testid="set-share"] [data-testid="share-close"]').click());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      // Delete: the only one, in Edit mode, and it gets focus back.
      assert.equal(dom.find('[data-testid="set-delete-top"]'), null, 'the second Delete is gone');
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      await dom.act(() => dom.find('[data-testid="set-delete"]').click());
      assert.match(dom.find('[data-testid="set-delete-sheet"]').textContent, /Delete “JAMS”\?/);
      const keep = [...dom.findAll('[data-testid="set-delete-sheet"] button')].find((b) => b.textContent === 'Keep it');
      await dom.act(() => keep.click());
      await settle();
      assert.equal(dom.window.document.activeElement, dom.find('[data-testid="set-delete"]'), 'focus back on the Delete that opened it');
      assert.equal(f.calls.filter((c) => c.method === 'DELETE').length, 0);
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());

      // Share: the only one; the sheet says who sees what before there is a link.
      assert.equal(dom.findAll('[data-share="share"]').length, 1, 'nothing under the list: the sheet holds the one Create link');
      assert.equal(sheet().hidden, true);
      await dom.act(() => dom.find('[data-testid="set-share-top"]').click());
      await settle();
      assert.equal(sheet().hidden, false);
      assert.equal(posts(), 0, 'opening Share makes no link');
      assert.equal(dom.window.document.activeElement?.dataset.share, 'share', 'focus on Create link');
      await dom.act(() => dom.find('[data-share="share"]').click());
      await settle();
      assert.equal(posts(), 1, 'the link is turned on');
      assert.equal(dom.window.document.activeElement?.dataset.share, 'copy', 'focus on Copy link');
      await close();
      await settle();
      assert.equal(sheet().hidden, true);
      assert.equal(dom.window.document.activeElement, dom.find('[data-testid="set-share-top"]'), 'focus back on Share');
      // On again: the sheet opens on Copy link and posts nothing more.
      await dom.act(() => dom.find('[data-testid="set-share-top"]').click());
      await settle();
      assert.equal(posts(), 1);
      assert.equal(dom.window.document.activeElement?.dataset.share, 'copy');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('the set page itself: "Play the set" opens the player inside the app, once for a double tap, and never loads the page anew', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items3() } }]);
    const nav = stubAssign(dom);
    const pushed = [];
    globalThis.__setPagePush = (h) => pushed.push(h);
    try {
      await dom.mount(await SetPage({ params: Promise.resolve({ id: LIST }) }));
      await dom.act();
      const play = dom.find('[data-testid="set-play"]');
      const href = play.getAttribute('href');
      await dom.act(() => play.click());
      await dom.act(() => play.click());
      assert.deepEqual([pushed, nav.went], [[href], []]);
      // The player was opened and left (its request is gone): the next tap opens it again.
      auto.dropNext();
      await dom.act(() => play.click());
      assert.deepEqual(pushed, [href, href]);
    } finally {
      auto.dropNext();
      nav.restore();
      f.restore();
      await dom.unmountAll();
      delete globalThis.__setPagePush;
    }
  });
});

test('UI audit 12-23: one Play for the set (first song that can play), gone while editing; empty set offers Add songs', async () => {
  await withDom(async (dom) => {
    let items = items3().map((it, i) => (i === 0 ? { ...it, state: 'expired', job_id: null } : it));
    const f = stubFetch(() => [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items } }]);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      const play = dom.find('[data-testid="set-play"]');
      assert.ok(play, 'a Play action');
      // The first song cannot play, so Play goes to the first one that can (my-take.wav, job j3).
      assert.equal(play.textContent, 'Play the set');
      assert.match(play.getAttribute('href'), /j3/);
      // The tap opens that song in the app and asks it to start (lib/play/set-start.ts).
      const went = [];
      auto.setInAppGo((h) => went.push(h));
      await dom.act(() => play.click());
      assert.deepEqual(went, [play.getAttribute('href')]);
      assert.equal(auto.willStart('j3'), true);
      auto.dropNext();
      auto.setInAppGo(null);
      assert.equal(dom.findAll('[data-testid="set-play"]').length, 1);
      // The action row, in order: lime Play, then Share and Edit. Rename and Delete wait in Edit.
      const order = () => [...dom.find('[data-testid="set-actions"]').children].map((el) => el.textContent);
      assert.deepEqual(order(), ['Play the set', 'Share', 'Edit']);
      assert.equal(dom.find('[data-testid="set-delete"]'), null);
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      assert.equal(dom.find('[data-testid="set-play"]'), null, 'no Play while editing');
      // Share is hidden while editing too (the row is for editing then); it is back after Done.
      assert.equal(dom.find('[data-testid="set-share-top"]'), null, 'no Share while editing');
      assert.deepEqual(order(), ['Done', 'Rename']);
      // Delete sits apart: not in the action row, under the list.
      const del = dom.find('[data-testid="set-delete"]');
      assert.equal(del.textContent, 'Delete set');
      assert.ok(del.classList.contains('danger'));
      assert.equal(dom.find('[data-testid="set-actions"]').contains(del), false);
      assert.ok(dom.find('[data-testid="set-items"]').compareDocumentPosition(del) & 4, 'after the list');
      assert.equal(dom.find('[data-testid="set-empty"]'), null);
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      assert.ok(dom.find('[data-testid="set-share-top"]'), 'Share is back after Done');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { list: { id: LIST, name: 'Empty', is_demo: false, items: [] } }]);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(dom.find('[data-testid="set-play"]'), null, 'nothing to play');
      assert.equal(dom.find('[data-testid="set-share-top"]'), null, 'nothing to share');
      const add = dom.find('[data-testid="set-add"]');
      assert.deepEqual([add.textContent, add.getAttribute('class')], ['+ Add songs', 'primary'], 'its next step is the lime one');
      // An empty set can still be renamed and deleted, through Edit.
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      assert.ok(dom.find('[data-testid="set-rename"]'));
      assert.ok(dom.find('[data-testid="set-delete"]'));
      assert.deepEqual([...dom.findAll('.primary')].map((b) => b.textContent), ['+ Add songs'], 'and still one lime button: Done gives it up');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('UI audit 12-23: the index has "+ New set list" beside the title, the Songs tab as the way back, and no Example set once there is one of your own', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { lists: [{ id: LIST, name: 'JAMS', song_count: 1, updated_at: 'x' }] }]);
    try {
      dom.window.document.cookie = SESSION_COOKIE;
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      const main = dom.find('[data-testid="sets-index"]');
      const h1 = main.querySelector('h1');
      assert.ok(h1.parentElement.contains(dom.find('[data-testid="sets-new"]')), '+ New set list in the title row');
      const rows = [...dom.find('[data-testid="sets-list"]').children];
      assert.equal(rows.length, 1, 'own lists only');
      assert.equal(dom.find('[data-testid="sets-demo"]'), null, 'the Example set goes once there is a set of your own');
      assert.ok(rows[0].querySelector('[data-testid="sets-row"]'), 'own list first');
      // Signed in, the Songs | Set lists tabs right under the title are the way back to the songs.
      assert.equal(main.children[1]?.getAttribute('aria-label'), 'Library', 'the tabs follow the title row');
      assert.equal(dom.find('[data-testid="tab-songs"]').getAttribute('href'), '/history');
      assert.equal(main.querySelector('[data-testid="sets-back"]'), null, 'no extra back link when the tabs show');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('30B: the Example set does not flash up while the account\'s own sets are loading', async () => {
  await withDom(async (dom) => {
    const real = globalThis.fetch;
    globalThis.fetch = () => new Promise(() => {});
    try {
      dom.window.document.cookie = SESSION_COOKIE;
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      assert.equal(dom.find('[data-testid="sets-demo"]'), null);
    } finally {
      globalThis.fetch = real;
      await dom.unmountAll();
    }
  });
});

test('30B: a song that did not finish says so and opens its own page; one being made opens the page that says how far it is; in Edit neither is a link', async () => {
  await withDom(async (dom) => {
    const items = [
      { item_id: 'f1', position: 0, source: 'link', title: 'Creep', state: 'failed', job_id: null, failed_job_id: 'jf' },
      { item_id: 'p1', position: 1, source: 'link', title: 'Karma Police', state: 'processing', job_id: 'jp' },
    ];
    const f = stubFetch(() => [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items } }]);
    const row = (id) => dom.find(`[data-item="${id}"]`);
    const state = (id) => row(id).querySelector('[data-testid="set-item-state"]').textContent;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.deepEqual([state('f1'), state('p1')], ['Didn’t finish', 'Processing']);
      assert.equal(row('f1').querySelector('a').getAttribute('href'), '/jobs/jf', 'its own page, not the set\'s player');
      assert.equal(row('p1').querySelector('a').getAttribute('href'), `/jobs/jp?set=${LIST}`);
      assert.equal(dom.find('[data-testid="set-play"]'), null, 'neither can play');
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      assert.equal(dom.findAll('[data-testid="set-items"] a').length, 0);
      assert.equal(state('f1'), 'Didn’t finish');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('AC 6: the Demo set view is read-only (no move, remove, rename or delete) and shows "Unavailable" rows', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url) => (url === '/api/set-lists/demo' ? [200, { list: { id: 'demo', name: 'Demo set', is_demo: true, items: [
      { item_id: 'im-asking-you', position: 0, source: 'demo', title: 'I’m Asking You', state: 'ready', job_id: 'd1' },
      { item_id: 'offline', position: 1, source: 'demo', title: 'Offline', state: 'unavailable', job_id: null },
      { item_id: 'lucky-ticket', position: 2, source: 'demo', title: 'Lucky Ticket', state: 'ready', job_id: 'd3' },
    ] } }] : [404, {}]));
    try {
      await dom.mount(React.createElement(SetListView, { id: 'demo' }));
      await dom.act();
      assert.equal(f.calls[0].url, '/api/set-lists/demo');
      assert.equal(dom.find('[data-testid="set-name"]').textContent, 'Demo set');
      assert.equal(dom.findAll('[data-move]').length, 0);
      assert.equal(dom.find('[data-testid="set-delete"]'), null);
      assert.equal(dom.find('[data-testid="set-delete-top"]'), null);
      assert.equal(dom.find('[data-testid="set-share-top"]'), null);
      assert.ok(![...dom.findAll('button')].some((b) => /Rename|Take/.test(b.textContent + (b.getAttribute('aria-label') ?? ''))));
      const states = [...dom.findAll('[data-testid="set-item"]')].map((r) => [r.dataset.state, r.querySelector('[data-testid="set-item-state"]')?.textContent ?? null]);
      assert.deepEqual(states, [['ready', null], ['unavailable', 'Unavailable'], ['ready', null]]);
      assert.equal(dom.find('[data-testid="set-item"] a').getAttribute('href'), '/jobs/d1?set=demo');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('the set-list pages do not take a full viewport under the signed-in bar (no page scroll, review R1)', () => {
  const page = read('src/components/setlists/SetLists.module.css').match(/\n\.page\s*\{([^}]*)\}/)[1].replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(page, /min-height:\s*100d?vh/);
});

test("a list that is not the caller's reads as not found", async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [404, { error_code: 'NOT_FOUND' }]);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(dom.find('[data-testid="set-view"]').dataset.state, 'not_found');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

// R1 review (PR 1111): the owner's and the bandmate's lists are one card that clips its rows
// (overflow: hidden, for the rounded corners). So the keyboard focus ring is drawn inside the row,
// the dragged row keeps its selected look (#222 + a 2px white edge) over the hairline and hover
// rules, and the drop line sits on the row's own edge. Scoped to .surface, which the public
// /s/<token> page takes too (30B: its rows open the same way). CSS contract (happy-dom applies no CSS); the real layout is measured
// by packages/web-browser-gate/test/set-list-rows.test.mjs.
test('R1 1111: the set list surface keeps the focus ring, the dragged row and the drop line visible', () => {
  const css = read('src/components/setlists/SetLists.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const one = (sel) => {
    const all = [...css.matchAll(new RegExp(`\\n${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`, 'g'))];
    assert.equal(all.length, 1, `one rule for ${sel}`);
    return all[0][1];
  };
  assert.match(one('.list.surface'), /overflow: hidden;/);
  assert.match(one('.surface .rowLink:focus-visible'), /outline-offset: -2px;/);
  const dragged = one('.surface > .row.dragging');
  assert.match(dragged, /background: var\(--bg-selected\);/);
  assert.match(dragged, /box-shadow: inset 0 0 0 2px var\(--text-primary\);/);
  // Later than the hairline and hover rules of the same specificity, so it wins over both.
  assert.ok(css.indexOf('\n.surface > .row.dragging {') > css.indexOf('\n.surface > .row + .row {'));
  assert.ok(css.indexOf('\n.surface > .row.dragging {') > css.indexOf('\n.surface > .row:hover {'));
  assert.match(one(".surface > .row[data-drop='before']::after"), /top: 0;/);
  assert.match(one(".surface > .row[data-drop='after']::after"), /bottom: 0;/);
  // Every list that gets the surface says so, the public shared set included.
  for (const f of ['src/components/setlists/SetListsIndex.tsx', 'src/components/setlists/SetListView.tsx', 'src/components/set-share/BandmateSet.tsx']) {
    assert.match(read(f), /\$\{(styles|setStyles)\.list\} \$\{(styles|setStyles)\.surface\}/, f);
  }
  assert.match(read('src/app/s/[token]/page.tsx'), /\$\{styles\.list\} \$\{styles\.surface\}/);
  // The library's list clips the same way (styles/stem-color.css).
  const lib = read('src/styles/stem-color.css');
  assert.match(lib, /\.jp-list > li > a\.jp-row:focus-visible \{ outline-offset: -2px; \}/);
});

// ── QA R5 / R7 / R13 (29C, 2026-12-24): failures that "try again" can't fix say what to do instead ──
const listGet = () => [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: items3() } }];
const openDelete = async (dom) => {
  await dom.act(() => dom.find('[data-testid="set-edit"]').click());
  await dom.act(() => dom.find('[data-testid="set-delete"]').click());
  await dom.act(() => dom.find('[data-testid="set-delete-confirm"]').click());
  await dom.act();
};

test('QA R5: deleting a set that is already gone (404) goes to Set lists, not "Please try again"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [404, { error_code: 'NOT_FOUND', message: 'Not found.' }] : listGet()));
    const nav = stubAssign(dom);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await openDelete(dom);
      assert.deepEqual(nav.went, ['/sets']);
      assert.doesNotMatch(dom.find('[data-testid="set-view"]').textContent, /Please try again/);
    } finally { nav.restore(); f.restore(); await dom.unmountAll(); }
  });
});

test('QA R5: deleting after the session ended (401) says so, with a Sign in link back to this set', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }] : listGet()));
    const nav = stubAssign(dom);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await openDelete(dom);
      assert.deepEqual(nav.went, []);
      const line = dom.find('[data-testid="set-signed-out"]');
      assert.equal(line.getAttribute('role'), 'alert');
      assert.match(line.textContent, /^You were signed out, so that change wasn’t saved\.Sign in$/);
      assert.equal(line.querySelector('a').getAttribute('href'), `/login?return_to=/sets/${LIST}`);
      assert.doesNotMatch(dom.find('[data-testid="set-notice"]').textContent, /Please try again/);
    } finally { nav.restore(); f.restore(); await dom.unmountAll(); }
  });
});

test('QA R7: renaming after the session ended (401) shows the Sign in line in the rename sheet', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'PATCH' ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }] : listGet()));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Rename').click());
      const form = dom.find('#rename-set-name').closest('form');
      await dom.act(() => form.requestSubmit());
      await dom.act();
      const line = form.querySelector('[data-testid="set-signed-out"]');
      assert.ok(line, 'the line is in the sheet, where they are looking');
      assert.equal(line.querySelector('a').textContent, 'Sign in');
      assert.equal(form.querySelector('[role="alert"]:not([data-testid])'), null, 'no bare "Sign in to change your set lists." line');
      assert.equal(dom.findAll('[data-testid="set-signed-out"]').length, 1, 'said once: not again on the page behind the sheet');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('QA R7: after a delete 401, the rename sheet opens clean (a new try, not "that change wasn’t saved")', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }] : listGet()));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      await dom.act(() => dom.find('[data-testid="set-delete"]').click());
      await dom.act(() => dom.find('[data-testid="set-delete-confirm"]').click());
      await dom.act();
      assert.ok(dom.find('[data-testid="set-signed-out"]'));
      await dom.act(() => dom.find('[data-testid="set-rename"]').click());
      await dom.act();
      assert.equal(dom.findAll('[data-testid="set-signed-out"]').length, 0);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('QA R7: once a change is saved again (signed in in another tab), "wasn’t saved" goes', async () => {
  await withDom(async (dom) => {
    let status = 401;
    const f = stubFetch((url, init) => (init.method === 'PATCH'
      ? (status === 401 ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }] : [200, { list: { id: LIST, name: 'Saturday gig' } }])
      : listGet()));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Rename').click());
      const form = dom.find('#rename-set-name').closest('form');
      await dom.act(() => form.requestSubmit());
      await dom.act();
      assert.ok(dom.find('[data-testid="set-signed-out"]'));
      status = 200;
      await dom.act(() => form.requestSubmit());
      await dom.act();
      assert.equal(dom.findAll('[data-testid="set-signed-out"]').length, 0, 'no "that change wasn’t saved" after a change that was saved');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('QA R13: a move refused as STALE_ORDER says the set already shows the saved order (no "Reload it")', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'PUT'
      ? [409, { error_code: 'STALE_ORDER', message: 'This list changed in another tab. Reload it and try again.' }]
      : listGet()));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-edit"]').click());
      const row = dom.findAll('[data-testid="set-item"]')[0];
      await dom.act(() => row.querySelector('[data-move-toggle]').click());
      await dom.act(() => dom.findAll('[data-testid="set-item"]')[0].querySelector('[data-move="down"]').click());
      await dom.act();
      const notice = dom.find('[data-testid="set-notice"]').textContent;
      assert.equal(notice, 'This set changed in another tab. It now shows the saved order, so move the song again.');
      assert.doesNotMatch(notice, /Reload/);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('QA R7: turning a share link on or off after the session ended says so, with a Sign in link', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (/\/share$/.test(url) && init.method === 'POST'
      ? [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }]
      : /\/share$/.test(url) ? [200, { url: null }] : listGet()));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-share-top"]').click());
      await dom.act();
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Create link').click());
      await dom.act();
      const said = dom.find('[data-testid="set-share-message"]');
      assert.match(said.textContent, /^You were signed out, so the link wasn’t changed\.Sign in$/);
      assert.equal(said.querySelector('a').getAttribute('href'), `/login?return_to=/sets/${LIST}`);
      // Round 1 review: the link goes with its sentence. Close and open again: the line is empty, no lone "Sign in".
      await dom.act(() => dom.find('[data-testid="share-close"]').click());
      await dom.act();
      await dom.act(() => dom.find('[data-testid="set-share-top"]').click());
      await dom.act();
      const again = dom.find('[data-testid="set-share-message"]');
      assert.equal(again.textContent, '');
      assert.equal(again.querySelector('a'), null);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

// A read that fails offers "Try again" in place, and says our end only when our server answered.
for (const [name, comp, api, ok, loaded] of [
  ['/sets', () => React.createElement(SetListsIndex), '/api/set-lists', { lists: [] }, '[data-testid="sets-empty"]'],
  [
    '/sets/<id>',
    () => React.createElement(SetListView, { id: LIST }),
    `/api/set-lists/${LIST}`,
    { list: { id: LIST, name: 'Friday', updated_at: 'x', items: [] } },
    '[data-testid="set-name"]',
  ],
]) {
  test(`${name}: a failed load has "Try again"; it loads the page and gives the title the focus`, async () => {
    await withDom(async (dom) => {
      let answer = () => [500, {}];
      const f = stubFetch((url) => (url === api ? answer() : [200, {}]));
      try {
        dom.window.document.cookie = SESSION_COOKIE;
        await dom.mount(comp());
        await dom.act();
        const btn = () => dom.find('[data-testid="sets-retry"]');
        const said = () => btn().previousElementSibling.textContent;
        assert.match(said(), /This is on our end\.$/);
        const asked = () => f.calls.filter((c) => c.url === api).length;
        assert.equal(asked(), 1);
        btn().focus();
        answer = () => { throw new TypeError('Failed to fetch'); };
        await dom.act(() => btn().click());
        await dom.act();
        assert.equal(asked(), 2, 'it asks again');
        assert.equal(said(), 'We could not reach stem-loops. Check your connection and try again.', 'no answer: not "our end"');
        assert.equal(dom.window.document.activeElement, btn(), 'still failed: focus stays on the button');
        assert.equal(btn().textContent, 'Try again');
        // A slow answer: more presses while it is asked start nothing more.
        const real = globalThis.fetch;
        let arrive;
        const slow = new Promise((r) => { arrive = r; });
        globalThis.fetch = async (url, init) => {
          const res = await real(url, init);
          if (String(url) === api) await slow;
          return res;
        };
        answer = () => [200, ok];
        await dom.act(() => btn().click());
        assert.equal(btn().textContent, 'Trying…');
        assert.equal(btn().getAttribute('aria-disabled'), 'true');
        await dom.act(() => btn().click());
        assert.equal(asked(), 3, 'one press, one read');
        globalThis.fetch = real;
        await dom.act(() => arrive());
        await dom.act();
        assert.ok(dom.find(loaded), 'loaded without leaving the page');
        assert.equal(btn(), null);
        assert.equal(dom.window.document.activeElement, dom.find('main h1'), 'the title has the focus');
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  });
}
