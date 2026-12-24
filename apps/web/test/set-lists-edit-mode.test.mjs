// Set list page, design audit #7 (2026-11-30): rows are read-only until "Edit".
//
// By default a row of an account's own set shows only its number, title and status: no drag
// handle, no ×. "Edit" switches every row to the reorder and remove controls (a tap on a song's
// name shows Up and Down under it; ↑ and ↓ on the name move it) and shows Rename and "Delete set";
// "Done" switches back. One button whose text changes, so focus stays on it; a hidden polite line says the mode;
// aria-controls names the list. Taking a song out moves focus to its Undo. Leaving Edit mode cancels
// a drag in progress. The Demo set has no Edit; an empty set has it (to rename or delete).
// The REAL module graph in happy-dom, fetch stubbed per test. Layout (titles no longer wrapping
// to three lines at 390 and 320) is checked in real Chromium:
// packages/web-browser-gate/test/set-list-rows.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom, setNativeValue } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({ name: 'set-lists-edit-mode', entries: ['components/setlists/SetListView.tsx'] });
const React = (await import('react')).default;
const { SetListView, UNDO_REPEAT_GUARD_MS } = await import(graph.url('components/setlists/SetListView.tsx'));

const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const items3 = () => [
  { item_id: 'a0000000-0000-4000-8000-000000000001', position: 0, source: 'link', title: 'Wonderwall', state: 'ready', job_id: 'j1' },
  { item_id: 'a0000000-0000-4000-8000-000000000002', position: 1, source: 'link', title: 'Creep', state: 'expired', job_id: null },
  { item_id: 'a0000000-0000-4000-8000-000000000003', position: 2, source: 'upload', title: 'my-take.wav', state: 'ready', job_id: 'j3' },
];

/** fetch stub over a server-side list: GET returns it, DELETE takes the item out of it. */
function stubServer(initial, { isDemo = false, deleteStatus = 200, hold = {}, patchStatus = 200, listDeleteStatus = 500 } = {}) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const calls = [];
  let items = initial;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body, keepalive: init.keepalive === true });
    // `hold[method]`: a promise the reply waits on (the server applies the change after it).
    if (hold[method]) await hold[method];
    let status = 200;
    let out = { ok: true };
    if (method === 'DELETE' && body === null) {
      status = listDeleteStatus; // DELETE of the whole list (no body)
    } else if (method === 'PATCH') {
      status = patchStatus;
    } else if (method === 'DELETE') {
      const there = items.some((it) => it.item_id === body.item_id);
      status = there ? deleteStatus : 404;
      if (status === 200) items = items.filter((it) => it.item_id !== body.item_id);
    } else if (method === 'PUT') {
      const byId = new Map(items.map((it) => [it.item_id, it]));
      if (body.order.length !== items.length || !body.order.every((x) => byId.has(x))) status = 409;
      else items = body.order.map((x, position) => ({ ...byId.get(x), position }));
    } else if (method === 'GET') {
      out = { list: { id: isDemo ? 'demo' : LIST, name: isDemo ? 'Demo set' : 'JAMS', is_demo: isDemo, items } };
    }
    return { ok: status >= 200 && status < 300, status, json: async () => out };
  };
  return { calls, restore: () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; } };
}

const rows = (dom) => [...dom.findAll('[data-testid="set-item"]')];
/** A promise and its resolve, to hold a request open. */
function gate() {
  let open;
  const promise = new Promise((r) => { open = r; });
  return { promise, open };
}
/** An injected Undo timer: records each request; `fire()` runs the latest one. */
function timers() {
  const jobs = [];
  const schedule = (fn, ms) => {
    const job = { fn, ms, cancelled: false };
    jobs.push(job);
    return () => { job.cancelled = true; };
  };
  return { jobs, schedule, last: () => jobs[jobs.length - 1] };
}
const deletes = (f) => f.calls.filter((c) => c.method === 'DELETE');
const ID = (i) => items3()[i].item_id;
const edit = (dom) => dom.find('[data-testid="set-edit"]');
const button = (dom, text) => [...dom.findAll('button')].find((b) => b.textContent === text);
const nameButton = (dom, id) => dom.find(`[data-item="${id}"] [data-move-toggle]`);
/** The Up or Down button of the n-th song row: tap its name first, unless they already show. */
const moveButton = async (dom, n, dir) => {
  if (!rows(dom)[n].querySelector('[data-move]')) await dom.act(() => rows(dom)[n].querySelector('[data-move-toggle]').click());
  return rows(dom)[n].querySelector(`[data-move="${dir}"]`);
};
const tapMove = async (dom, n, dir) => {
  const b = await moveButton(dom, n, dir);
  // A button disabled by its position would make a "nothing was sent" check pass for nothing.
  assert.equal(b.disabled, false, `${dir} is offered on row ${n}`);
  await dom.act(() => b.click());
};
/** A row's words in Edit mode, without the hidden "Move " and the control glyphs. */
const words = (r) => r.textContent.replace(/^Move |[↑↓×]/g, '');
const active = (dom) => dom.window.document.activeElement;
const click = (dom, el, detail) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail }));
const withNow = async (start, fn) => {
  const real = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    await fn((ms) => { now += ms; });
  } finally {
    Date.now = real;
  }
};

test('#7 default: each row is number, title and status only; no handle, no Up or Down, no ×; "Edit" controls the list', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      // UI audit 12-23: a playable row ends in a quiet "›" play mark (aria-hidden), not a chip.
      assert.deepEqual(rows(dom).map((r) => r.textContent), ['1Wonderwall›', '2CreepAudio expiredMake it again: CreepUses 1 of your monthly songs', '3my-take.wav›']);
      assert.equal(rows(dom)[0].querySelector('a').lastElementChild.getAttribute('aria-hidden'), 'true', 'the › is decorative');
      for (const [i, r] of rows(dom).entries()) {
        // Only the song whose audio is gone has one: the way to bring it back (add-songs.test.mjs).
        assert.deepEqual([...r.querySelectorAll('button')].map((b) => b.dataset.testid), i === 1 ? ['set-make-again'] : [], 'no other button in a row by default');
        assert.equal(r.querySelector('[data-testid="set-drag"]'), null, 'no drag handle by default');
      }
      assert.equal(dom.findAll('[data-move], [data-remove], [data-move-toggle]').length, 0);
      assert.equal(dom.find('[data-testid="set-edit-hint"]'), null);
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
      const notice = dom.find('[data-testid="set-notice"]');
      assert.deepEqual([notice.getAttribute('role'), notice.getAttribute('aria-live')], ['status', 'polite'], 'results are announced politely as a status');
      // Rename and "Delete set" are behind Edit; the keep-songs sentence is in the delete sheet
      // (checked in the delete test below), not under the list.
      assert.equal(button(dom, 'Rename'), undefined);
      assert.equal(dom.find('[data-testid="set-delete"]'), null);
      assert.doesNotMatch(dom.find('[data-testid="set-view"]').textContent, /never deletes songs/);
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
      assert.equal(line.textContent, 'Editing. Move songs, take them out, rename the set or delete it, then choose Done.');
      assert.equal(dom.find('[data-testid="set-items"]').dataset.editing, 'true');
      assert.equal(dom.findAll('[data-testid="set-drag"]').length, 3, 'a handle on every row');
      assert.ok(button(dom, 'Rename'), 'Rename shows in Edit');
      assert.equal(dom.find('[data-testid="set-delete"]').textContent, 'Delete set');
      assert.equal(dom.find('[data-move]'), null, 'no Up or Down until a name is tapped');
      for (const [i, r] of rows(dom).entries()) {
        const title = items3()[i].title;
        const name = r.querySelector('[data-move-toggle]');
        assert.deepEqual([...r.querySelectorAll('button')], [name, r.querySelector('[data-remove]')], 'the name and ×');
        assert.deepEqual([words(name), name.getAttribute('aria-expanded'), name.getAttribute('aria-keyshortcuts')], [`${i + 1}${title}${i === 1 ? 'Audio expired' : ''}`, 'false', 'ArrowUp ArrowDown']);
        assert.match(name.textContent, /^Move /, 'its accessible name says what it does');
        assert.equal(r.querySelector('[data-remove]').getAttribute('aria-label'), `Take ${title} out of this set`);
      }
      // A tap on a name shows Up and Down under that song only.
      for (const [i, it] of items3().entries()) {
        await dom.act(() => nameButton(dom, it.item_id).click());
        assert.equal(nameButton(dom, it.item_id).getAttribute('aria-expanded'), 'true');
        assert.deepEqual(
          [...dom.findAll('[data-move]')].map((x) => [x.closest('[data-item]').dataset.item, x.textContent, x.getAttribute('aria-label'), x.disabled]),
          [[it.item_id, '↑ Up', `Move ${it.title} up`, i === 0], [it.item_id, '↓ Down', `Move ${it.title} down`, i === 2]],
        );
      }
      await dom.act(() => nameButton(dom, ID(2)).click());
      assert.equal(dom.find('[data-move]'), null, 'a second tap closes them');
      await dom.act(() => nameButton(dom, ID(0)).click()); // left open for Done to close
      await dom.act(() => b.click());
      assert.equal(active(dom), b, 'focus stays on the button after Done');
      assert.equal(b.textContent, 'Edit');
      assert.equal(line.textContent, 'Done editing.');
      assert.equal(dom.find('[data-testid="set-items"]').dataset.editing, undefined);
      assert.equal(dom.findAll('[data-testid="set-drag"], [data-move], [data-remove], [data-move-toggle]').length, 0);
      assert.equal(button(dom, 'Rename'), undefined);
      assert.equal(dom.find('[data-testid="set-delete"]'), null);
      assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0, 'switching modes and tapping names send nothing');
      await dom.act(() => b.click());
      assert.equal(dom.find('[data-move]'), null, 'Edit again starts with none open');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 × turns the row into "Removed …" + Undo in place (focus on Undo); nothing is deleted until the Undo window ends', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      const ph = dom.find('[data-testid="set-item-removed"]');
      assert.equal(ph.dataset.item, ID(0));
      assert.equal(ph.textContent, 'Removed “Wonderwall”.Undo');
      assert.equal(dom.find('[data-testid="set-items"]').children[0], ph, 'in the same place');
      const u = dom.find('[data-testid="set-undo"]');
      assert.equal(active(dom), u, 'focus is on Undo, not on another ×');
      assert.equal(u.getAttribute('type'), 'button');
      assert.equal(dom.window.document.getElementById(u.getAttribute('aria-describedby')).textContent, 'Removed “Wonderwall”.');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
      assert.equal(deletes(f).length, 0, 'nothing deleted yet');
      assert.deepEqual(t.jobs.map((j) => j.ms), [6000]);
      // The window ends: one DELETE, the row goes, the result line, focus moves from Undo to Done.
      await dom.act(() => t.last().fn());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => [c.url, c.body, c.keepalive]), [[`/api/set-lists/${LIST}/songs`, { item_id: ID(0) }, false]]);
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null);
      assert.deepEqual(rows(dom).map(words), ['1CreepAudio expired', '2my-take.wav']);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Wonderwall out of this set. The song is still in your library.');
      assert.equal(active(dom), edit(dom));
      assert.equal(edit(dom).textContent, 'Done');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Undo puts the song back in its place with no request; focus returns to its ×; the timer then does nothing', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await withNow(500_000, async (advance) => {
        await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click());
        advance(UNDO_REPEAT_GUARD_MS);
        // A single mouse click or tap (detail 1) is an Undo once the double-tap guard has passed (#798).
        await dom.act(() => dom.find('[data-testid="set-undo"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 })));
      });
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.');
      assert.equal(active(dom).getAttribute('aria-label'), 'Take Creep out of this set');
      assert.equal(t.last().cancelled, true, 'the Undo timer is cancelled');
      await dom.act(() => t.last().fn()); // even if it fired late
      await dom.act();
      assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0, 'no request at all');
      assert.equal(rows(dom).length, 3);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 keyboard: Enter, Enter on × never takes out a second song (the second Enter is Undo); a third is the same song again', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      const x = rows(dom)[0].querySelector('[data-remove]');
      x.focus();
      for (let k = 0; k < 3; k += 1) await dom.act(() => active(dom).click()); // Enter on whatever has focus
      assert.deepEqual([...dom.findAll('[data-testid="set-item-removed"]')].map((r) => r.dataset.item), [ID(0)], 'only Wonderwall, pending');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
      assert.equal(active(dom), dom.find('[data-testid="set-undo"]'));
      await dom.act(() => t.last().fn());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Wonderwall out of this set. The song is still in your library.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 double click / double tap on ×: one take-out, one DELETE, no false error', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      const x = rows(dom)[1].querySelector('[data-remove]');
      // Two activations before any re-render (a fast double click in one task).
      await dom.act(() => { x.click(); x.click(); });
      assert.equal(t.jobs.length, 1, 'the repeat is ignored');
      // The second click of a double click or tap lands on Undo, where × was: detail 2, not an Undo.
      const u = dom.find('[data-testid="set-undo"]');
      await dom.act(() => u.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 2 })));
      assert.ok(dom.find('[data-testid="set-item-removed"]'), 'still taken out');
      assert.equal(t.last().cancelled, false);
      await dom.act(() => t.last().fn());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(1)], 'exactly one DELETE');
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Creep out of this set. The song is still in your library.');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(2)], 'no other song touched');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a second × sends the first take-out at once (one at a time); Done sends a pending one', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click()); // my-take.wav
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)], 'the first was sent when the second began');
      assert.equal(t.jobs[0].cancelled, true);
      assert.deepEqual([...dom.findAll('[data-testid="set-item-removed"]')].map((r) => r.dataset.item), [ID(2)]);
      assert.equal(active(dom), dom.find('[data-testid="set-undo"]'));
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, '', 'the earlier result line is cleared while Undo is offered');
      // The first song's timer firing late (it was cancelled) does not send the second one early.
      await dom.act(() => t.jobs[0].fn());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)]);
      assert.ok(dom.find('[data-testid="set-item-removed"]'), 'my-take.wav is still offered for Undo');
      await dom.act(() => edit(dom).click()); // Done
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0), ID(2)], 'Done sent the pending one');
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took my-take.wav out of this set. The song is still in your library.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 two fast × on a second song while a first is being sent: each song is deleted once, no false error', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      const x = rows(dom)[0].querySelector('[data-remove]'); // Creep
      await dom.act(() => { x.click(); x.click(); }); // the second lands while Wonderwall's DELETE is in flight
      await dom.act();
      assert.equal(t.jobs.length, 2, 'one Undo window per song');
      for (const j of t.jobs) await dom.act(() => j.fn());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0), ID(1)]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Creep out of this set. The song is still in your library.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 keyboard: ↓ and ↑ on a song\'s name move it (one PUT of the whole order each); focus stays on the name, the page does not scroll, a modifier does nothing', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      const puts = () => f.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.url, c.body]);
      const put = (...order) => ['PUT', `/api/set-lists/${LIST}/songs`, { order: order.map(ID) }];
      const press = async (key, init = {}) => {
        const e = await dom.keydown(key, { target: active(dom), ...init });
        await dom.act();
        return e;
      };
      nameButton(dom, ID(0)).focus();
      for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
        assert.equal((await press('ArrowDown', { [mod]: true })).defaultPrevented, false, `${mod}: left to the browser`);
      }
      assert.equal((await press('ArrowRight')).defaultPrevented, false);
      assert.deepEqual(puts(), []);
      assert.equal((await press('ArrowDown')).defaultPrevented, true, 'the page does not scroll');
      assert.deepEqual(puts(), [put(1, 0, 2)]);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(0), ID(2)]);
      assert.equal(active(dom), nameButton(dom, ID(0)), 'focus stays on its name');
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Moved Wonderwall down.');
      assert.equal((await press('ArrowUp')).defaultPrevented, true);
      assert.deepEqual(puts(), [put(1, 0, 2), put(0, 1, 2)]);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
      assert.equal(active(dom), nameButton(dom, ID(0)));
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Moved Wonderwall up.');
      assert.equal(dom.find('[data-move]'), null, 'the keys do not open Up and Down');
      // Already first: nothing is sent, and the page still does not scroll.
      assert.equal((await press('ArrowUp')).defaultPrevented, true);
      assert.equal(puts().length, 2);
      assert.equal(active(dom), nameButton(dom, ID(0)));
      // With its Up and Down open too, focus stays on the name, not on one of those buttons.
      await dom.act(() => active(dom).click());
      await press('ArrowDown');
      assert.deepEqual(puts()[2], put(1, 0, 2));
      assert.equal(active(dom), nameButton(dom, ID(0)));
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('an arrow key held down while a move is being saved: the repeats send nothing and say nothing', async () => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { PUT: g.promise } });
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      const press = async (repeat) => {
        const e = new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', repeat, bubbles: true, cancelable: true });
        await dom.act(() => nameButton(dom, ID(0)).dispatchEvent(e));
        return e;
      };
      const puts = () => f.calls.filter((c) => c.method === 'PUT').length;
      const notice = () => dom.find('[data-testid="set-notice"]').textContent;
      await press(false);
      const before = notice();
      assert.equal((await press(true)).defaultPrevented, true, 'the page does not scroll');
      assert.deepEqual([puts(), notice()], [1, before]);
      await press(false);
      assert.deepEqual([puts(), notice()], [1, 'Still saving. Try again.'], 'a press of its own is answered');
      await dom.act(async () => { g.open(); });
      await dom.act();
      await press(true);
      await dom.act();
      assert.equal(puts(), 2, 'saved: the next repeat moves it on');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Move while a take-out is pending: DELETE first, then one PUT of the order without that song', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      await moveButton(dom, 1, 'up');
      assert.equal(deletes(f).length, 0, 'tapping a name sends nothing: Undo is still offered');
      assert.ok(dom.find('[data-testid="set-undo"]'));
      await tapMove(dom, 1, 'up'); // my-take.wav up
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.body]), [
        ['DELETE', { item_id: ID(0) }],
        ['PUT', { order: [ID(2), ID(1)] }],
      ]);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(2), ID(1)]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Moved my-take.wav up.');
      assert.equal(active(dom).closest('[data-testid="set-item"]').dataset.item, ID(2), 'focus follows the moved song');
      // ↑ on Creep while my-take.wav (above it) is pending: the DELETE goes; Creep is then first,
      // so the move has nowhere to go and sends no PUT.
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // my-take.wav pending
      await tapMove(dom, 0, 'up'); // Creep
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method !== 'GET').map((c) => c.method), ['DELETE', 'PUT', 'DELETE']);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Move UP while the pending take-out is refused: no PUT, the error line stays', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await tapMove(dom, 1, 'up');
      await dom.act();
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method !== 'GET').map((c) => c.method), ['DELETE']);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Move DOWN while the take-out below is pending: the DELETE goes, no PUT to nowhere, no "Moved" line', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3().slice(0, 2)); // Wonderwall, Creep
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click()); // Creep pending
      nameButton(dom, ID(0)).focus();
      await tapMove(dom, 0, 'down'); // Wonderwall down: Creep is last, then gone
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.body]), [['DELETE', { item_id: ID(1) }]]);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0)]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Creep out of this set. The song is still in your library.');
      assert.equal(active(dom), edit(dom), 'one song left cannot move: focus goes to Done, not to the page');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a take-out that leaves one song while focus is on that song’s name: focus goes to Done; on its × it stays', async () => {
  for (const [on, want] of [['[data-move-toggle]', 'edit'], ['[data-remove]', 'same']]) {
    await withDom(async (dom) => {
      const f = stubServer(items3().slice(0, 2));
      const t = timers();
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click());
        const el = rows(dom)[0].querySelector(on);
        el.focus();
        await dom.act(() => t.last().fn());
        await dom.act();
        assert.equal(deletes(f).length, 1);
        assert.equal(active(dom), want === 'edit' ? edit(dom) : el, on);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('#7 a drag that starts while a take-out is pending sends the take-out and does not start', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      const h = rows(dom)[0].querySelector('[data-testid="set-drag"]');
      await dom.pointer('pointerdown', h, { clientX: 20, clientY: 126 });
      await dom.act();
      assert.equal(dom.findAll('[data-drag="true"]').length, 0, 'no drag');
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)]);
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a pending take-out is sent with keepalive when the page goes away (pagehide, unmount)', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
      assert.deepEqual(deletes(f).map((c) => [c.body.item_id, c.keepalive]), [[ID(0), true]]);
      assert.equal(t.jobs[0].cancelled, true);
      // Sent: Wonderwall's row is gone and no Undo is offered for it (review R2 of #611).
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null);
      assert.equal(dom.find('[data-testid="set-undo"]'), null);
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Creep
      await dom.unmountAll();
      assert.deepEqual(deletes(f).map((c) => [c.body.item_id, c.keepalive]), [[ID(0), true], [ID(1), true]], 'unmount sent it too');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 remove → pagehide → back/forward-cache pageshow: no Undo, the song is gone, the list is re-synced', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      assert.ok(dom.find('[data-testid="set-undo"]'), 'Undo is offered before the page goes');
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => [c.body.item_id, c.keepalive]), [[ID(0), true]]);
      // The page survived (bfcache): nothing may offer to take the sent DELETE back.
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'no "Removed" row after the DELETE went');
      assert.equal(dom.find('[data-testid="set-undo"]'), null, 'no Undo after the DELETE went');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'the song is shown as gone');
      const gets = () => f.calls.filter((c) => c.method === 'GET').length;
      const before = gets();
      const show = (persisted) => { const e = new dom.window.Event('pageshow'); Object.defineProperty(e, 'persisted', { value: persisted }); return e; };
      await dom.act(() => dom.window.dispatchEvent(show(false)));
      await dom.act();
      assert.equal(gets(), before, 'a plain pageshow (first load) does not reload');
      await dom.act(() => dom.window.dispatchEvent(show(true)));
      await dom.act();
      assert.equal(gets(), before + 1, 'a page restored from the cache re-syncs with the server');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'still gone after the re-sync');
      assert.equal(dom.find('[data-testid="set-undo"]'), null);
      assert.equal(deletes(f).length, 1, 'one DELETE in all');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a bfcache restore after a keepalive DELETE that never arrived brings the song back from the server', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
      await dom.act();
      assert.equal(rows(dom).length, 2);
      const e = new dom.window.Event('pageshow');
      Object.defineProperty(e, 'persisted', { value: true });
      await dom.act(() => dom.window.dispatchEvent(e));
      await dom.act();
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), items3().map((it) => it.item_id), 'the server still has it, so it is shown');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('Rename has a Cancel: it closes the sheet and sends nothing; an empty set offers Add songs', async () => {
  await withDom(async (dom) => {
    const f = stubServer([]);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(dom.find('[data-testid="set-add"]').textContent, '+ Add songs');
      await dom.act(() => edit(dom).click()); // Rename is in Edit
      const press = (text) => dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === text).click());
      await press('Rename');
      assert.ok(dom.find('#rename-set-name'));
      await press('Cancel');
      assert.equal(dom.find('#rename-set-name'), null);
      assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a rename in flight when the Undo window ends: the removed song stays gone and the new name shows', async () => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { PATCH: g.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Rename').click());
      const input = dom.find('#rename-set-name');
      assert.ok(input, 'the rename sheet is open');
      await dom.act(async () => { setNativeValue(input, 'Friday gig'); });
      await dom.act(() => input.closest('form').requestSubmit());
      assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1, 'the PATCH is in flight');
      await dom.act(() => t.last().fn()); // the Undo window ends while the PATCH is held
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)]);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
      await dom.act(() => g.open());
      await dom.act();
      assert.equal(dom.find('[data-testid="set-name"]').textContent, 'Friday gig');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'the stale list did not come back');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 while a take-out DELETE is in flight, ↑ ↓, × and a drag wait (no PUT, no new take-out); afterwards they work', async () => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { DELETE: g.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      await dom.act(() => t.last().fn()); // the DELETE goes out and is held
      await dom.act();
      assert.equal(deletes(f).length, 1);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
      // ↓ on Creep: the server still has Wonderwall, so a PUT now would be refused (409).
      await tapMove(dom, 0, 'down');
      await tapMove(dom, 1, 'up');
      await dom.act();
      assert.equal(f.calls.filter((c) => c.method === 'PUT').length, 0, 'no order is sent mid-DELETE');
      const notice = () => dom.find('[data-testid="set-notice"]').textContent;
      assert.equal(notice(), 'Still saving. Try again.', 'a move that has to wait says so');
      for (const [n, key] of [[0, 'ArrowDown'], [1, 'ArrowUp']]) {
        await dom.keydown(key, { target: rows(dom)[n].querySelector('[data-move-toggle]') });
      }
      await dom.act();
      assert.equal(f.calls.filter((c) => c.method === 'PUT').length, 0, 'the arrow keys wait too');
      const x = rows(dom)[0].querySelector('[data-remove]');
      assert.equal(x.disabled, true, '× is disabled mid-DELETE');
      await dom.act(() => x.click());
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'no new take-out mid-DELETE');
      rows(dom).forEach((r, i) => dom.stubRect(r, { top: 100 + 60 * i, height: 52, left: 0, width: 360 }));
      await dom.pointer('pointerdown', rows(dom)[0].querySelector('[data-testid="set-drag"]'), { clientX: 20, clientY: 126 });
      await dom.act();
      assert.equal(dom.findAll('[data-drag="true"]').length, 0, 'no drag mid-DELETE');
      await dom.pointer('pointerup', rows(dom)[0].querySelector('[data-testid="set-drag"]'), { clientX: 20, clientY: 126 });
      await dom.act(() => g.open());
      await dom.act();
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Wonderwall out of this set. The song is still in your library.');
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, false);
      await tapMove(dom, 0, 'down');
      await dom.act();
      assert.deepEqual(f.calls.filter((c) => c.method === 'PUT').map((c) => c.body.order), [[ID(2), ID(1)]]);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Moved Creep down.');
    } finally {
      g.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 Done on a one-song list with a take-out pending: the DELETE goes and focus stays on the button, not <body>', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3().slice(0, 1));
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      assert.ok(dom.find('[data-testid="set-undo"]'));
      edit(dom).focus(); // Tab from Undo to Done
      await dom.act(() => edit(dom).click());
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)]);
      assert.ok(dom.find('[data-testid="set-empty"]'));
      assert.notEqual(active(dom), dom.window.document.body, 'focus is not lost to <body>');
      assert.equal(active(dom), edit(dom), 'an empty set keeps Edit, to rename or delete it');
      assert.equal(edit(dom).textContent, 'Edit');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a refused DELETE says so and the song comes back as the server has it', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[1].querySelector('[data-remove]').click());
      await dom.act(() => t.last().fn());
      await dom.act();
      assert.equal(rows(dom).length, 3);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 a second × while the first take-out is refused: the second song stays, the error line stays, the first comes back', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      assert.deepEqual(rows(dom).map((r) => r.textContent.includes('Creep')), [true, false]);
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // × on Creep: sends Wonderwall, refused
      await dom.act();
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0)], 'only the first take-out was sent');
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'Creep did not go pending');
      assert.equal(t.jobs.length, 1, 'no Undo timer for Creep');
      assert.equal(rows(dom).length, 3, 'the list reloaded with Wonderwall back');
      assert.ok(rows(dom).some((r) => r.textContent.includes('Wonderwall')));
      assert.ok(rows(dom).some((r) => r.textContent.includes('Creep')));
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 the last song out: Done stays while editing the empty list; Done keeps focus on the button', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3().slice(0, 1));
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => t.last().fn());
      await dom.act();
      assert.ok(dom.find('[data-testid="set-empty"]'));
      assert.equal(active(dom), edit(dom));
      assert.equal(edit(dom).textContent, 'Done');
      await dom.act(() => edit(dom).click());
      assert.equal(active(dom), edit(dom), 'focus is not lost to <body>');
      assert.equal(edit(dom).textContent, 'Edit');
      assert.equal(edit(dom).getAttribute('aria-controls'), null, 'there is no list to name');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 production timer (nothing injected): Undo waits 6000 ms on setTimeout and Undo clears it', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const set = [];
    const cleared = [];
    globalThis.setTimeout = (fn, ms, ...a) => { const h = realSet(fn, ms, ...a); if (ms === 6000) set.push(h); return h; };
    globalThis.clearTimeout = (h) => { cleared.push(h); return realClear(h); };
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      assert.equal(set.length, 1, 'one 6000 ms timer');
      await dom.act(() => dom.find('[data-testid="set-undo"]').click());
      assert.ok(cleared.includes(set[0]), 'Undo cleared it');
      assert.equal(deletes(f).length, 0);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 in Edit mode a title is a button, not a link (a stray tap cannot leave mid-edit); Done brings the links back', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.deepEqual(rows(dom).map((r) => r.querySelector('a')?.getAttribute('href') ?? null), [`/jobs/j1?set=${LIST}`, null, `/jobs/j3?set=${LIST}`]);
      await dom.act(() => edit(dom).click());
      assert.equal(dom.find('[data-testid="set-items"] a'), null, 'no links while editing');
      assert.deepEqual(rows(dom).map((r) => r.querySelector('[data-move-toggle]').getAttribute('type')), ['button', 'button', 'button']);
      assert.deepEqual(rows(dom).map(words), ['1Wonderwall', '2CreepAudio expired', '3my-take.wav']);
      await dom.act(() => edit(dom).click());
      assert.deepEqual(rows(dom).map((r) => r.querySelector('a')?.getAttribute('href') ?? null), [`/jobs/j1?set=${LIST}`, null, `/jobs/j3?set=${LIST}`]);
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

test('#7 the Demo set has no Edit, Rename, Delete or mode line; an empty set keeps Edit for Rename and Delete', async () => {
  await withDom(async (dom) => {
    let f = stubServer(items3(), { isDemo: true });
    try {
      await dom.mount(React.createElement(SetListView, { id: 'demo' }));
      await dom.act();
      assert.equal(edit(dom), null);
      assert.equal(dom.find('[data-testid="set-mode-line"]'), null);
      assert.equal(button(dom, 'Rename'), undefined);
      assert.equal(dom.find('[data-testid="set-delete"]'), null);
      await dom.unmountAll();
      f.restore();
      f = stubServer([]);
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.ok(dom.find('[data-testid="set-empty"]'));
      assert.equal(edit(dom).textContent, 'Edit');
      await dom.act(() => edit(dom).click());
      assert.ok(button(dom, 'Rename'), 'Rename is still there');
      assert.ok(dom.find('[data-testid="set-delete"]'), 'and Delete set');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 the mode line is visually hidden, and Edit is a neutral 44px control (no lime)', () => {
  const css = read('src/components/setlists/SetLists.module.css');
  const sr = css.match(/\n\.srOnly \{([^}]*)\}/)[1];
  for (const rule of [/position: absolute;/, /width: 1px;/, /height: 1px;/, /overflow: hidden;/, /clip: rect\(0 0 0 0\);/]) assert.match(sr, rule);
  assert.doesNotMatch(css, /#a3e635|--accent/);
  // UI audit 12-23: Edit, Share and Rename are the kit's ghost pills in its action row
  // (components/ui/PageKit.module.css): a wrapping flex row whose pills never touch, 44px tall,
  // no lime (lime is only the row's one .primary: Play the set, and none while editing; the
  // classes on the buttons are checked in the next test).
  const kit = read('src/components/ui/PageKit.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = (sel) => [...kit.matchAll(new RegExp(`\\n${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`, 'g'))].map((m) => m[1]);
  const actions = rules('.actions');
  assert.equal(actions.length, 1, 'one .actions rule');
  assert.match(actions[0], /display: flex;/);
  assert.match(actions[0], /flex-wrap: wrap;/);
  assert.match(actions[0], /gap: 12px 8px;/, 'Rename and Edit do not touch');
  const shared = rules('.primary,\n.secondary,\n.danger');
  assert.equal(shared.length, 1);
  assert.match(shared[0], /min-height: var\(--touch-min\);/);
  const sec = rules('.secondary');
  assert.equal(sec.length, 1, 'one .secondary rule');
  assert.doesNotMatch(sec[0], /--accent|#a3e635/);
});


test('#7 lime is one button, Play the set; Edit, Done, Share and Rename stay neutral', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      const classes = () => [...dom.findAll('[data-testid="set-actions"] > *')].map((x) => [x.textContent, x.getAttribute('class')]);
      assert.deepEqual(classes(), [['Play the set', 'primary'], ['Share', 'secondary'], ['Edit', 'secondary']]);
      await dom.act(() => edit(dom).click());
      assert.deepEqual(classes(), [['Done', 'secondary'], ['Rename', 'secondary']]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P1: a double tap on Undo is one Undo; the second tap lands on × and does not take the song out again', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await withNow(700_000, async (advance) => {
        await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 1));
        advance(UNDO_REPEAT_GUARD_MS); // past the × → Undo guard (#798)
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1)); // tap 1 of the double tap: Undo
      });
      assert.equal(rows(dom).length, 3);
      // Tap 2 (detail 2) lands on the × that took Undo's place.
      await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 2));
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'not taken out again');
      assert.equal(rows(dom).length, 3);
      assert.equal(t.jobs.length, 1, 'only the first take-out ever scheduled a DELETE');
      assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P1: where the second tap is not counted (detail 1), a × tap right after Undo is still ignored; later, or by keyboard, it works', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await withNow(1_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        const x = () => rows(dom)[1].querySelector('[data-remove]');
        await dom.act(() => click(dom, x(), 1));
        advance(UNDO_REPEAT_GUARD_MS); // past the × → Undo guard (#798)
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        advance(100);
        await dom.act(() => click(dom, x(), 1)); // too soon: the tail of the double tap
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'ignored within the window');
        // Another song's × is not blocked by it.
        await dom.act(() => click(dom, rows(dom)[0].querySelector('[data-remove]'), 1));
        assert.equal(dom.find('[data-testid="set-item-removed"]').dataset.item, ID(0));
        advance(UNDO_REPEAT_GUARD_MS);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        advance(2000);
        await dom.act(() => click(dom, x(), 1)); // a deliberate tap later
        assert.equal(dom.find('[data-testid="set-item-removed"]').dataset.item, ID(1), 'allowed after the window');
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P2: a rename that finishes while a take-out DELETE is in flight does not re-enable ↑ ↓ × (per-operation busy)', async () => {
  await withDom(async (dom) => {
    const gDel = gate();
    const gRen = gate();
    const f = stubServer(items3(), { hold: { DELETE: gDel.promise, PATCH: gRen.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click()); // Wonderwall pending
      await dom.act(() => t.last().fn()); // DELETE out and held
      await dom.act();
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Rename').click());
      const input = dom.find('#rename-set-name');
      await dom.act(async () => { setNativeValue(input, 'Friday gig'); });
      await dom.act(() => input.closest('form').requestSubmit());
      await dom.act(() => gRen.open()); // the rename finishes first
      await dom.act();
      assert.equal(dom.find('[data-testid="set-name"]').textContent, 'Friday gig');
      assert.equal(deletes(f).length, 1, 'the DELETE is still held');
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, true, '× stays disabled');
      await tapMove(dom, 0, 'down');
      await dom.act();
      assert.equal(f.calls.filter((c) => c.method === 'PUT').length, 0, 'no order PUT mid-DELETE');
      await dom.act(() => gDel.open());
      await dom.act();
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, false);
    } finally {
      gDel.open();
      gRen.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P2: a held DELETE does not disable Save in the rename sheet, and a held rename does not disable ×', async () => {
  await withDom(async (dom) => {
    const gRen = gate();
    const gDel = gate();
    const f = stubServer(items3(), { hold: { PATCH: gRen.promise, DELETE: gDel.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => t.last().fn()); // the take-out DELETE goes out and is held
      await dom.act();
      assert.equal(deletes(f).length, 1);
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, true, 'song busy');
      await dom.act(() => [...dom.findAll('button')].find((b) => b.textContent === 'Rename').click());
      const input = dom.find('#rename-set-name');
      await dom.act(async () => { setNativeValue(input, 'Friday gig'); });
      const save = input.closest('form').querySelector('button[type="submit"]');
      assert.equal(save.disabled, false, 'a held DELETE does not disable Save');
      await dom.act(() => gDel.open()); // the DELETE finishes; now hold a rename instead
      await dom.act();
      await dom.act(() => input.closest('form').requestSubmit());
      assert.equal(save.disabled, true, 'Save waits for its own PATCH');
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, false, '× does not wait for a rename');
    } finally {
      gRen.open();
      gDel.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P1: the post-Undo × guard is exactly UNDO_REPEAT_GUARD_MS; a counted second tap (detail 2) is ignored at any time', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await withNow(2_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        const x = () => rows(dom)[1].querySelector('[data-remove]');
        const takeOutAndUndo = async () => {
          await dom.act(() => click(dom, x(), 1));
          advance(UNDO_REPEAT_GUARD_MS); // past the × → Undo guard (#798)
          await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        };
        assert.equal(UNDO_REPEAT_GUARD_MS, 500, 'the guard is 500 ms');
        await takeOutAndUndo();
        advance(499);
        await dom.act(() => click(dom, x(), 1));
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'still inside the window');
        advance(1); // exactly UNDO_REPEAT_GUARD_MS after Undo
        await dom.act(() => click(dom, x(), 1));
        assert.ok(dom.find('[data-testid="set-item-removed"]'), 'allowed once the window has passed');
        advance(UNDO_REPEAT_GUARD_MS);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        advance(10_000);
        await dom.act(() => click(dom, x(), 2)); // a counted second tap, long after Undo
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'detail 2 is never a take-out');
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P2: a refused rename re-enables Save (its own flag is cleared)', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { patchStatus: 400 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => button(dom, 'Rename').click());
      const input = dom.find('#rename-set-name');
      await dom.act(async () => { setNativeValue(input, 'Friday gig'); });
      await dom.act(() => input.closest('form').requestSubmit());
      await dom.act();
      assert.equal(input.closest('form').querySelector('button[type="submit"]').disabled, false);
      assert.equal(dom.find('[data-testid="set-name"]').textContent, 'JAMS', 'the name did not change');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R3 P2: Delete set in the confirm sheet waits for its own DELETE, then is usable again after a refusal', async () => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { DELETE: g.promise }, listDeleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => dom.find('[data-testid="set-delete"]').click());
      assert.match(dom.find('[data-testid="set-delete-sheet"]').textContent, /Deleting a set never deletes songs\./);
      const confirm = dom.find('[data-testid="set-delete-confirm"]');
      assert.equal(confirm.disabled, false);
      await dom.act(() => confirm.click());
      assert.equal(f.calls.filter((c) => c.method === 'DELETE').length, 1);
      assert.equal(confirm.disabled, true, 'disabled while the list DELETE is in flight');
      await dom.act(() => g.open());
      await dom.act();
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not delete that set. Please try again.');
      await dom.act(() => dom.find('[data-testid="set-delete"]').click());
      assert.equal(dom.find('[data-testid="set-delete-confirm"]').disabled, false, 'usable again after a refusal');
    } finally {
      g.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R4: an order PUT counts as a song operation; after a move, a held take-out DELETE still disables × and ↑ ↓', async () => {
  await withDom(async (dom) => {
    const gDel = gate();
    const f = stubServer(items3(), { hold: { DELETE: gDel.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await tapMove(dom, 0, 'down'); // one PUT, answered
      await dom.act();
      const puts = () => f.calls.filter((c) => c.method === 'PUT');
      assert.equal(puts().length, 1);
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => t.last().fn()); // the DELETE goes out and is held
      await dom.act();
      assert.equal(deletes(f).length, 1);
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, true, '× disabled mid-DELETE after a move');
      await tapMove(dom, 0, 'down');
      await dom.act();
      assert.equal(puts().length, 1, 'no second PUT mid-DELETE');
      await dom.act(() => gDel.open());
      await dom.act();
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, false, 'usable after the DELETE');
    } finally {
      gDel.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#7 review R4: while an order PUT is in flight, × and ↑ ↓ wait; afterwards they work', async () => {
  await withDom(async (dom) => {
    const gPut = gate();
    const f = stubServer(items3(), { hold: { PUT: gPut.promise } });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await tapMove(dom, 0, 'down'); // PUT held
      await dom.act();
      const puts = () => f.calls.filter((c) => c.method === 'PUT');
      assert.equal(puts().length, 1);
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, true, '× waits for the PUT');
      await tapMove(dom, 1, 'up');
      await tapMove(dom, 0, 'down');
      await dom.act();
      assert.equal(puts().length, 1, 'no second PUT while one is in flight');
      await dom.act(() => gPut.open());
      await dom.act();
      assert.equal(rows(dom)[0].querySelector('[data-remove]').disabled, false, '× usable after the PUT');
    } finally {
      gPut.open();
      f.restore();
      await dom.unmountAll();
    }
  });
});

// #798: iPhone may kill a hidden tab without ever firing pagehide, and Safari may report both taps
// of a double tap as detail 1.
const setVisibility = (dom, state) => {
  Object.defineProperty(dom.window.document, 'visibilityState', { value: state, configurable: true });
  return dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
};

test('#798 the page hidden (visibilitychange) sends a pending take-out once, with keepalive; a later pagehide, hide or unmount sends nothing more; shown again, the list reloads once', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    const gets = () => f.calls.filter((c) => c.method === 'GET').length;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      assert.equal(deletes(f).length, 0, 'nothing sent while visible');
      await dom.act(() => setVisibility(dom, 'hidden'));
      assert.deepEqual(deletes(f).map((c) => [c.url, c.body, c.keepalive]), [[`/api/set-lists/${LIST}/songs`, { item_id: ID(0) }, true]]);
      assert.equal(t.jobs[0].cancelled, true, 'the Undo timer is cancelled');
      assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'the row is gone');
      assert.equal(dom.find('[data-testid="set-undo"]'), null, 'no Undo is offered for a sent take-out');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
      await dom.act(() => setVisibility(dom, 'hidden'));
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
      assert.equal(deletes(f).length, 1, 'a second hide and a pagehide after it never send twice');
      const before = gets();
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act();
      assert.equal(gets(), before + 1, 'shown again after a hide that sent: the list is re-synced');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'as the server has it');
      await dom.act(() => setVisibility(dom, 'hidden'));
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act();
      assert.equal(gets(), before + 1, 'a hide that sent nothing does not reload');
      await dom.unmountAll();
      assert.equal(deletes(f).length, 1, 'unmount sends nothing more');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 hidden with a keepalive DELETE that never arrived: shown again, the song comes back from the server', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      assert.equal(rows(dom).length, 2);
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act();
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 Undo inside the window still cancels: a hide and a pagehide afterwards send nothing', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await withNow(3_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 1));
        advance(UNDO_REPEAT_GUARD_MS);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.');
        const gets = f.calls.filter((c) => c.method === 'GET').length;
        await dom.act(() => setVisibility(dom, 'hidden'));
        await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
        await dom.act(() => setVisibility(dom, 'visible'));
        await dom.act();
        assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0, 'no DELETE');
        assert.equal(f.calls.filter((c) => c.method === 'GET').length, gets, 'nothing sent, so no reload');
        assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 a double tap on × that Safari reports as detail 1, 1: the second tap on Undo is ignored for exactly UNDO_REPEAT_GUARD_MS; keyboard Undo is never held', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await withNow(4_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 1));
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1)); // tap 2, same instant
        assert.equal(dom.find('[data-testid="set-item-removed"]').dataset.item, ID(1), 'still taken out');
        advance(UNDO_REPEAT_GUARD_MS - 1);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        assert.equal(dom.find('[data-testid="set-item-removed"]').dataset.item, ID(1), 'still inside the guard');
        assert.equal(t.last().cancelled, false, 'the Undo window is still running');
        advance(1); // exactly UNDO_REPEAT_GUARD_MS after ×
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'a deliberate tap is an Undo');
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.');
        // Keyboard (detail 0) right after ×: an Undo at once.
        advance(10_000);
        await dom.act(() => click(dom, rows(dom)[0].querySelector('[data-remove]'), 0));
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 0));
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null, 'keyboard Undo is not held');
        assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 unmounted after a hide that sent a take-out: the page shown again does nothing (the listener is gone)', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      assert.equal(deletes(f).length, 1);
      await dom.unmountAll();
      const before = f.calls.length;
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act();
      assert.equal(f.calls.length, before, 'no reload from an unmounted list');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

// Review of #860 (opus FAIL 86): shown again after a hide that sent the take-out, the list must
// not reload before that keepalive DELETE settles, or a GET served first brings the song back.
const hiddenShownWithHeldDelete = async (deleteStatus, check) => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { DELETE: g.promise }, deleteStatus });
    const t = timers();
    const gets = () => f.calls.filter((c) => c.method === 'GET').length;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      assert.equal(deletes(f).length, 1);
      assert.equal(dom.find('[data-testid="set-undo"]'), null);
      assert.equal(
        dom.find('[data-testid="set-notice"]').textContent,
        'Took Wonderwall out of this set. The song is still in your library.',
        'the status line says why Undo went',
      );
      const before = gets();
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act();
      await dom.act();
      assert.equal(gets(), before, 'no reload while the DELETE is still in flight');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'the song does not come back meanwhile');
      await dom.act(() => g.open());
      await dom.act();
      assert.equal(gets(), before + 1, 'one reload once the DELETE has settled');
      await check(dom);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
};

test('#798 review: shown again while the hide-sent DELETE is held: no reload until it lands; then the song stays out', async () => {
  await hiddenShownWithHeldDelete(200, async (dom) => {
    assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
    assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Took Wonderwall out of this set. The song is still in your library.');
  });
});

test('#798 review: shown again while the hide-sent DELETE is held and then refused: the song comes back and the error shows', async () => {
  await hiddenShownWithHeldDelete(500, async (dom) => {
    assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
    assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
  });
});

// Review R3 of #860: the Undo that a hide takes away must not leave focus on <body>, and the
// focus held anywhere else must stay where it is.
for (const how of ['hide', 'pagehide']) {
  test(`#798 R3: Undo had focus when a ${how} sent the take-out: focus moves to Done, not <body>`, async () => {
    await withDom(async (dom) => {
      const f = stubServer(items3());
      const t = timers();
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
        assert.equal(active(dom), dom.find('[data-testid="set-undo"]'), 'Undo has focus');
        if (how === 'hide') await dom.act(() => setVisibility(dom, 'hidden'));
        else await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
        assert.equal(deletes(f).length, 1);
        assert.equal(dom.find('[data-testid="set-undo"]'), null);
        assert.equal(active(dom), edit(dom), 'focus is on Done');
        assert.equal(edit(dom).textContent, 'Done');
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  });
}

test('#798 R3: focus elsewhere when a hide sent the take-out: it stays where it was', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      const other = await moveButton(dom, 1, 'up');
      other.focus();
      await dom.act(() => setVisibility(dom, 'hidden'));
      assert.equal(deletes(f).length, 1);
      assert.equal(active(dom), other, 'focus is not pulled to Done');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 review: a bfcache restore while the pagehide DELETE is held waits for it, then reloads once', async () => {
  await withDom(async (dom) => {
    const g = gate();
    const f = stubServer(items3(), { hold: { DELETE: g.promise } });
    const t = timers();
    const gets = () => f.calls.filter((c) => c.method === 'GET').length;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
      const before = gets();
      const ev = new dom.window.Event('pageshow');
      Object.defineProperty(ev, 'persisted', { value: true });
      await dom.act(() => dom.window.dispatchEvent(ev));
      await dom.act();
      assert.equal(gets(), before, 'no reload while the DELETE is in flight');
      await dom.act(() => g.open());
      await dom.act();
      assert.equal(gets(), before + 1);
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 review: an Undo tap ignored inside the guard says so; a deliberate tap then puts the song back', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3());
    const t = timers();
    try {
      await withNow(5_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 1));
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, '');
        advance(UNDO_REPEAT_GUARD_MS - 1);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Tap Undo again to put Creep back.');
        assert.equal(dom.find('[data-testid="set-item-removed"]').dataset.item, ID(1));
        advance(1);
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 1));
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.');
        assert.equal(dom.find('[data-testid="set-item-removed"]'), null);
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 review: a hide-sent DELETE that cannot reach the server keeps the "could not reach" line; the reload still runs', async () => {
  await withDom(async (dom) => {
    let fail;
    const held = new Promise((_, rej) => { fail = rej; });
    held.catch(() => {});
    const f = stubServer(items3(), { hold: { DELETE: held } });
    const t = timers();
    const gets = () => f.calls.filter((c) => c.method === 'GET').length;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      const before = gets();
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act(() => fail(new TypeError('offline')));
      await dom.act();
      assert.equal(gets(), before + 1);
      assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not reach stem-loops. Check your connection and try again.');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(0), ID(1), ID(2)]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('#798 review: a refused keepalive DELETE is reported once; a later bfcache restore that sent nothing does not repeat it', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3(), { deleteStatus: 500 });
    const t = timers();
    const restore = () => {
      const ev = new dom.window.Event('pageshow');
      Object.defineProperty(ev, 'persisted', { value: true });
      return dom.window.dispatchEvent(ev);
    };
    try {
      await withNow(6_000_000, async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
        await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
        await dom.act(() => restore());
        await dom.act();
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'We could not take that song out. Please try again.');
        await dom.act(() => click(dom, rows(dom)[1].querySelector('[data-remove]'), 0));
        await dom.act(() => click(dom, dom.find('[data-testid="set-undo"]'), 0));
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.');
        advance(1);
        await dom.act(() => restore());
        await dom.act();
        assert.equal(dom.find('[data-testid="set-notice"]').textContent, 'Put Creep back.', 'the old refusal is not reported again');
        assert.equal(deletes(f).length, 1);
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

for (const order of ['visible-first', 'pageshow-first']) {
  test(`#798 review R2: a bfcache restore fires visibilitychange AND pageshow (${order}) with the DELETE held: no reload until it lands, then exactly one`, async () => {
    await withDom(async (dom) => {
      const g = gate();
      const f = stubServer(items3(), { hold: { DELETE: g.promise } });
      const t = timers();
      const gets = () => f.calls.filter((c) => c.method === 'GET').length;
      const restore = () => {
        const ev = new dom.window.Event('pageshow');
        Object.defineProperty(ev, 'persisted', { value: true });
        return dom.window.dispatchEvent(ev);
      };
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
        await dom.act();
        await dom.act(() => edit(dom).click());
        await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
        await dom.act(() => setVisibility(dom, 'hidden'));
        await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pagehide')));
        assert.equal(deletes(f).length, 1);
        const before = gets();
        if (order === 'visible-first') {
          await dom.act(() => setVisibility(dom, 'visible'));
          await dom.act(() => restore());
        } else {
          await dom.act(() => restore());
          await dom.act(() => setVisibility(dom, 'visible'));
        }
        await dom.act();
        await dom.act();
        assert.equal(gets(), before, 'no reload while the DELETE is in flight');
        assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)]);
        await dom.act(() => g.open());
        await dom.act();
        await dom.act();
        assert.equal(gets(), before + 1, 'exactly one reload once it has settled');
        assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(1), ID(2)], 'the song stays out');
        // A later restore that sent nothing reloads again (the shared resync was released).
        await dom.act(() => restore());
        await dom.act();
        assert.equal(gets(), before + 2);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  });
}

test('#798 review R2: a second take-out sent by a hide while the first is still held is waited for too; one reload after both', async () => {
  await withDom(async (dom) => {
    const gA = gate();
    const gB = gate();
    // The stub reads hold.DELETE twice per request (truthy check, then await): the n-th DELETE
    // gets gates[n] on both reads.
    let reads = 0;
    const f = stubServer(items3(), { hold: { get DELETE() { return [gA, gB][Math.floor(reads++ / 2)]?.promise; } } });
    const t = timers();
    const gets = () => f.calls.filter((c) => c.method === 'GET').length;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      const before = gets();
      await dom.act(() => setVisibility(dom, 'visible'));
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      await dom.act(() => setVisibility(dom, 'hidden'));
      await dom.act(() => setVisibility(dom, 'visible'));
      assert.deepEqual(deletes(f).map((c) => c.body.item_id), [ID(0), ID(1)]);
      await dom.act(() => gA.open());
      await dom.act();
      await dom.act();
      assert.equal(gets(), before, 'the second DELETE is still in flight: no reload');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(2)]);
      await dom.act(() => gB.open());
      await dom.act();
      await dom.act();
      assert.equal(gets(), before + 1, 'one reload after both');
      assert.deepEqual(rows(dom).map((r) => r.dataset.item), [ID(2)]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('the line after × names the song, not "artist - song" as it is stored', async () => {
  await withDom(async (dom) => {
    const f = stubServer(items3().map((it, i) => (i === 0 ? { ...it, title: 'Stevie Wonder - Superstition' } : it)));
    const t = timers();
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST, schedule: t.schedule }));
      await dom.act();
      await dom.act(() => edit(dom).click());
      await dom.act(() => rows(dom)[0].querySelector('[data-remove]').click());
      assert.equal(dom.find('[data-testid="set-item-removed"]').textContent, 'Removed “Superstition”.Undo');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});
