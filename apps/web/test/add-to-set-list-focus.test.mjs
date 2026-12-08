// "Add to set list" sheet keeps keyboard focus while a save is in flight (issue #723).
//
// The REAL SetListPicker inside the REAL Sheet is mounted under happy-dom (test/helpers/dom.mjs).
// fetch is stubbed; every non-GET request is a deferred promise this file resolves by hand, so
// "busy" is a state held open deterministically (no sleeps, no clocks). Focus is compared as a
// STRING (the row label / button text), never as an element: a failing assert.equal on a DOM
// element makes node inspect the whole happy-dom graph.
//
// CANNOT COVER: a real browser (where a control that becomes disabled really drops focus to <body>),
// a screen reader announcement, or a device. happy-dom does NOT blur a control that becomes
// disabled, so the focus and Escape asserts alone cannot fail for the reason in #723. The
// `hasAttribute('disabled') === false` asserts are what stand in for the browser's focus fixup:
// they fail if `disabled` is put back on a checkbox or on the Create button.
import { test, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { rmSync } from 'node:fs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'add-set-focus', entries: ['components/setlists/AddToSetList.tsx'] });
after(() => { rmSync(graph.dir, { recursive: true, force: true }); });
const React = (await import('react')).default;
const { SetListPicker } = await import(graph.url('components/setlists/AddToSetList.tsx'));

const JOB = 'job-1';
const mkList = (id, name, has_job) => ({ id, name, song_count: 0, updated_at: 'x', has_job });
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** fetch stub: GET answers at once from `server.lists`; everything else waits for settle(). */
function stubFetch(lists) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const server = { lists };
  const calls = [];
  const pending = [];
  globalThis.fetch = (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'GET') return Promise.resolve(resp(200, { lists: server.lists }));
    return new Promise((resolve) => pending.push({ key: `${method} ${url}`, resolve }));
  };
  return {
    server,
    calls,
    count: (key) => calls.filter((c) => c === key).length,
    pendingKeys: () => pending.map((p) => p.key),
    settle(key, status, body) {
      const i = pending.findIndex((p) => p.key === key);
      assert.notEqual(i, -1, `a pending request ${key}`);
      pending.splice(i, 1)[0].resolve(resp(status, body));
    },
    restore() { if (had) globalThis.fetch = real; else delete globalThis.fetch; },
  };
}

const SONGS = (id) => `/api/set-lists/${id}/songs`;
const LISTS = [mkList('a', 'JAMS', true), mkList('b', 'Gig', false)];

async function setup(dom, lists = LISTS.map((l) => ({ ...l }))) {
  const f = stubFetch(lists);
  const messages = [];
  let closed = 0;
  dom.window.document.cookie = 'sb-test-auth-token=x'; // signed in: open PR #593 makes load() read only with a session cookie
  await dom.mount(React.createElement(SetListPicker, {
    jobId: JOB, open: true, onClose: () => { closed += 1; }, onMessage: (t) => messages.push(t),
  }));
  await dom.act();
  return { f, messages, closed: () => closed };
}

const row = (dom, name) => dom.findAll('[data-testid="add-set-row"]').find((r) => r.textContent === name) ?? null;
const box = (dom, name) => row(dom, name)?.querySelector('input') ?? null;
const createBtn = (dom) => dom.find('[data-testid="add-set-create"]');
/** Where focus is, as a string. */
const at = (dom) => {
  const a = dom.window.document.activeElement;
  if (!a || a === dom.window.document.body) return 'BODY';
  if (a.getAttribute('type') === 'checkbox') return `checkbox:${a.closest('label')?.textContent}`;
  return (a.textContent ?? '').trim() || a.id || a.tagName;
};
const escape = (dom) => dom.act(() => {
  dom.window.document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});
/** A keyboard Space on a checkbox is a click. */
const space = (dom, input) => dom.act(() => { input.click(); });

test('ticking a checkbox: while the request is pending it keeps focus, is aria-disabled and not disabled', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { box(dom, 'Gig').focus(); });
      assert.equal(at(dom), 'checkbox:Gig');
      await space(dom, box(dom, 'Gig'));
      assert.deepEqual(f.pendingKeys(), [`POST ${SONGS('b')}`]);
      assert.equal(at(dom), 'checkbox:Gig', 'focus stayed on the ticked box');
      assert.equal(box(dom, 'Gig').hasAttribute('disabled'), false);
      assert.equal(box(dom, 'JAMS').hasAttribute('disabled'), false);
      assert.equal(box(dom, 'Gig').getAttribute('aria-disabled'), 'true');
      assert.equal(box(dom, 'JAMS').getAttribute('aria-disabled'), 'true', 'every box says unavailable while busy');
      assert.equal(box(dom, 'Gig').checked, false, 'a controlled box does not flip while busy');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('Escape during the pending request and after it settles closes the sheet', async () => {
  await withDom(async (dom) => {
    const { f, closed } = await setup(dom);
    try {
      await dom.act(() => { box(dom, 'Gig').focus(); });
      await space(dom, box(dom, 'Gig'));
      await escape(dom);
      assert.equal(closed(), 1, 'Escape while saving closes the sheet');
      f.server.lists = [mkList('a', 'JAMS', true), mkList('b', 'Gig', true)];
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 200, {}));
      await dom.act();
      await escape(dom);
      assert.equal(closed(), 2, 'Escape after saving closes the sheet');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('after the request settles the same box still has focus, is ticked and no longer aria-disabled', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { box(dom, 'Gig').focus(); });
      await space(dom, box(dom, 'Gig'));
      f.server.lists = [mkList('a', 'JAMS', true), mkList('b', 'Gig', true)];
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 200, {}));
      await dom.act();
      assert.equal(at(dom), 'checkbox:Gig');
      assert.equal(box(dom, 'Gig').checked, true, 'the list reloaded');
      assert.notEqual(box(dom, 'Gig').getAttribute('aria-disabled'), 'true');
      assert.notEqual(box(dom, 'JAMS').getAttribute('aria-disabled'), 'true');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('a second change while busy sends no second request; once idle a new one is sent', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await space(dom, box(dom, 'Gig'));
      await space(dom, box(dom, 'Gig'));
      await space(dom, box(dom, 'JAMS'));
      assert.equal(f.count(`POST ${SONGS('b')}`), 1);
      assert.equal(f.count(`DELETE ${SONGS('a')}`), 0, 'a different box is ignored too');
      assert.equal(f.calls.filter((c) => !c.startsWith('GET')).length, 1);
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 200, {}));
      await dom.act();
      await space(dom, box(dom, 'JAMS'));
      assert.equal(f.count(`DELETE ${SONGS('a')}`), 1, 'idle again: the next toggle goes through');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('tick sends POST, untick sends DELETE, messages are unchanged and the list reloads', async () => {
  await withDom(async (dom) => {
    const { f, messages } = await setup(dom);
    try {
      const gets = () => f.count('GET /api/set-lists?job=job-1');
      assert.equal(gets(), 1);
      await space(dom, box(dom, 'Gig'));
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 200, {}));
      await dom.act();
      assert.deepEqual(messages, ['Added to Gig.']);
      assert.equal(gets(), 2, 'reloaded after a save');
      await space(dom, box(dom, 'JAMS'));
      await dom.act(() => f.settle(`DELETE ${SONGS('a')}`, 200, {}));
      await dom.act();
      assert.deepEqual(messages, ['Added to Gig.', 'Taken out of JAMS.']);
      assert.equal(gets(), 3);
      await space(dom, box(dom, 'Gig'));
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 500, {}));
      await dom.act();
      assert.equal(messages[2], 'That did not work. Try again.');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('Create and add: focus stays on the button during and after; aria-disabled, not disabled', async () => {
  await withDom(async (dom) => {
    const { f, messages, closed } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).focus(); });
      await dom.act(() => { createBtn(dom).click(); });
      assert.deepEqual(f.pendingKeys(), ['POST /api/set-lists']);
      assert.equal(at(dom), 'Create and add');
      assert.equal(createBtn(dom).hasAttribute('disabled'), false);
      assert.equal(createBtn(dom).getAttribute('aria-disabled'), 'true');
      await escape(dom);
      assert.equal(closed(), 1, 'Escape while creating closes the sheet');
      await dom.act(() => f.settle('POST /api/set-lists', 201, { list: mkList('n', 'Set list 1', false) }));
      await dom.act();
      assert.deepEqual(f.pendingKeys(), [`POST ${SONGS('n')}`]);
      assert.equal(at(dom), 'Create and add', 'still focused while adding the song');
      f.server.lists = [...LISTS, mkList('n', 'Set list 1', true)];
      await dom.act(() => f.settle(`POST ${SONGS('n')}`, 200, {}));
      await dom.act();
      assert.equal(at(dom), 'Create and add');
      assert.notEqual(createBtn(dom).getAttribute('aria-disabled'), 'true');
      assert.deepEqual(messages, ['Added to Set list 1.']);
      assert.equal(box(dom, 'Set list 1')?.checked, true, 'list reloaded');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('a second submit while creating sends no second POST /api/set-lists', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).click(); });
      await dom.act(() => { createBtn(dom).click(); });
      await dom.act(() => { dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
      assert.equal(f.count('POST /api/set-lists'), 1);
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('the submit is still cancelled (preventDefault) while busy', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).click(); });
      let prevented = null;
      await dom.act(() => {
        const ev = new dom.window.Event('submit', { bubbles: true, cancelable: true });
        dom.find('form').dispatchEvent(ev);
        prevented = ev.defaultPrevented;
      });
      assert.equal(prevented, true, 'no page navigation from a busy submit');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('a toggle while create is busy is ignored, and a create while a toggle is busy is ignored', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).click(); });
      await space(dom, box(dom, 'Gig'));
      assert.equal(f.calls.filter((c) => c.startsWith('POST') || c.startsWith('DELETE')).length, 1, 'only the create request');
      for (const n of ['JAMS', 'Gig']) assert.equal(box(dom, n).getAttribute('aria-disabled'), 'true', `${n} box says unavailable while a create is busy`);
      await dom.act(() => f.settle('POST /api/set-lists', 500, { message: 'no' }));
      await dom.act();
      for (const n of ['JAMS', 'Gig']) assert.notEqual(box(dom, n).getAttribute('aria-disabled'), 'true', `${n} box available after the create settles`);
      await space(dom, box(dom, 'Gig'));
      assert.equal(createBtn(dom).getAttribute('aria-disabled'), 'true', 'Create and add says unavailable while a toggle is busy');
      await dom.act(() => { createBtn(dom).click(); });
      assert.equal(f.count('POST /api/set-lists'), 1, 'create ignored while a toggle is busy');
      assert.deepEqual(f.pendingKeys(), [`POST ${SONGS('b')}`]);
      f.server.lists = [mkList('a', 'JAMS', true), mkList('b', 'Gig', true)];
      await dom.act(() => f.settle(`POST ${SONGS('b')}`, 200, {}));
      await dom.act();
      assert.notEqual(createBtn(dom).getAttribute('aria-disabled'), 'true', 'Create and add available after the toggle settles');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('a failed create shows the server message and frees the button', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).click(); });
      await dom.act(() => f.settle('POST /api/set-lists', 400, { message: 'Name taken.' }));
      await dom.act();
      assert.match(dom.find('[role="alert"]').textContent, /Name taken\./);
      assert.notEqual(createBtn(dom).getAttribute('aria-disabled'), 'true');
      await dom.act(() => { createBtn(dom).click(); });
      assert.equal(f.count('POST /api/set-lists'), 2, 'free again');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});

test('an invalid name submitted while a create is pending is ignored: no alert, no second POST, none after it settles', async () => {
  await withDom(async (dom) => {
    const { f } = await setup(dom);
    try {
      await dom.act(() => { createBtn(dom).click(); });
      assert.deepEqual(f.pendingKeys(), ['POST /api/set-lists']);
      await dom.act(() => {
        const input = dom.find('#add-set-new');
        const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
        set.call(input, '');
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      assert.equal(dom.find('#add-set-new').value, '', 'the name field is cleared');
      await dom.act(() => { dom.find('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
      assert.equal(dom.findAll('[role="alert"]').length, 0, 'no validation error for an ignored submit');
      assert.equal(f.count('POST /api/set-lists'), 1);
      await dom.act(() => f.settle('POST /api/set-lists', 201, { list: mkList('n', 'Set list 1', false) }));
      await dom.act();
      f.server.lists = [...LISTS, mkList('n', 'Set list 1', true)];
      await dom.act(() => f.settle(`POST ${SONGS('n')}`, 200, {}));
      await dom.act();
      assert.equal(dom.findAll('[role="alert"]').length, 0, 'still no alert after the create settles');
    } finally { f.restore(); await dom.unmountAll(); }
  });
});
