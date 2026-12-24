// Set share links in the browser: the owner's "Share this set" controls, the public chart, the
// two /s/ pages, and the places a share token must never reach (Referer, caches, Sentry,
// analytics). The server rules are in set-share-pg.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { maskJobIds, scrubEvent, beforeBreadcrumb } from '../src/lib/sentry-options.ts';
import { SHARE_MEMBER_LIMIT } from '../src/lib/set-share-join.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const React = (await import('react')).default;

const graph = buildModuleGraph({
  name: 'set-share-ui',
  entries: ['components/setlists/ShareSet.tsx', 'components/setlists/SetListView.tsx', 'components/share/SharedChart.tsx', 'app/s/[token]/page.tsx', 'app/s/[token]/[item]/page.tsx', 'app/s/[token]/not-found.tsx', 'app/s/layout.tsx', 'middleware.ts', 'lib/analytics.ts', 'lib/r2.ts'],
  overrides: {
    'lib/auth/supabase.ts': 'export const getUser = async () => globalThis.__sharedViewer ?? null;',
    'components/chrome/SignedInChrome.tsx': 'export default function C() { return null; }',
    'lib/set-share-server.ts': 'export const getSharedSet = async (t) => { globalThis.__sharedAsked.push(t); return globalThis.__sharedSet; };',
    'lib/set-share-join-server.ts': 'export const getSharedViewer = async (u, t) => { globalThis.__viewerAsked.push([u, t]); if (globalThis.__viewerFails) throw new Error("db down"); return globalThis.__sharedMine ?? { mine: null, seat: false }; };',
  },
  packages: {
    'next/headers': 'export const headers = async () => new Headers({ "x-forwarded-for": globalThis.__shareIp ?? "198.51.100.1" });',
    'next/navigation': 'export const notFound = () => { throw Object.assign(new Error("404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); };',
    'next/server': `export class NextResponse { constructor() { this.headers = new Headers(); this.cookies = { getAll: () => [], set() {} }; } static next() { return new NextResponse(); } static rewrite() { return new NextResponse(); } }`,
    '@supabase/ssr': 'export const createServerClient = () => ({ auth: { getUser: async () => ({ data: { user: null }, error: null }) } });',
    '@vercel/analytics': 'export const track = () => {};',
  },
});
const { ShareSet, SHARE_REPEAT_GUARD_MS } = await import(graph.url('components/setlists/ShareSet.tsx'));
const { SetListView } = await import(graph.url('components/setlists/SetListView.tsx'));
const { SharedChart } = await import(graph.url('components/share/SharedChart.tsx'));
// The same shared chart, with the chart component replaced by one that records what it is given.
const chartGraph = buildModuleGraph({
  name: 'set-share-ui-chart-props',
  entries: ['components/share/SharedChart.tsx'],
  overrides: { 'components/ChordOverlay.tsx': 'export function ChordOverlay(p) { globalThis.__chartProps.push(p); return null; }' },
});
const { SharedChart: SharedChartProps } = await import(chartGraph.url('components/share/SharedChart.tsx'));
const SetPage = (await import(graph.url('app/s/[token]/page.tsx'))).default;
const SongPage = (await import(graph.url('app/s/[token]/[item]/page.tsx'))).default;
const layout = await import(graph.url('app/s/layout.tsx'));
const ui = await import(graph.url('components/set-share/set-share-ui.ts'));

const LIST = '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
const TOKEN = 'aB3_dE6-gH9jK2mN5pQ8rS1tU4vW7xYz';
const ITEM = (n) => `a0000000-0000-4000-8000-00000000000${n}`;
const NOTE = 'Anyone with this link can see this set’s name, its song names as shown here, and their chords, keys and sections. They can’t change your set.';

function stubFetch(handler) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const [status, body] = handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { if (had) globalThis.fetch = real; else delete globalThis.fetch; } };
}
/** navigator.clipboard / navigator.share for one test. */
function stubNavigator(props) {
  const nav = globalThis.navigator;
  const before = Object.keys(props).map((k) => [k, Object.getOwnPropertyDescriptor(nav, k)]);
  for (const [k, value] of Object.entries(props)) Object.defineProperty(nav, k, { value, configurable: true });
  return () => { for (const [k, d] of before) { if (d) Object.defineProperty(nav, k, d); else delete nav[k]; } };
}
const byShare = (dom, k) => dom.find(`[data-share="${k}"]`);
const byId = (dom, id) => dom.find(`[data-testid="${id}"]`);
const click = (dom, el) => dom.act(async () => { el.click(); });
const sheetOpen = (dom) => !byId(dom, 'set-share-sheet').closest('[hidden]');
const closeShare = (dom) => click(dom, dom.find('[data-testid="set-share"] [data-testid="share-close"]'));
/** ShareSet on its own, with its sheet open (closed, it is hidden and nobody can tap it). */
const openShare = (props) => React.createElement(ShareSet, { open: true, onClose: () => {}, listId: LIST, name: 'JAMS', ...props });
const API = `/api/set-lists/${LIST}/share`;

// ── owner ──────────────────────────────────────────────────────────────────

test('share, copy, send, then turn off with a confirm in the page; focus is never lost', async () => {
  await withDom(async (dom) => {
    let on = false;
    const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }];
    const f = stubFetch((u, init) => {
      if (!u.endsWith('/share')) return [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items } }];
      if (init.method === 'POST') on = true;
      if (init.method === 'DELETE') on = false;
      return [200, { share: on ? { path: `/s/${TOKEN}` } : null }];
    });
    const copied = [];
    const sent = [];
    const undo = stubNavigator({ clipboard: { writeText: async (t) => copied.push(t) }, share: async (d) => sent.push(d) });
    const active = () => dom.window.document.activeElement.getAttribute('data-share');
    const said = () => dom.find('[data-testid="set-share-message"]').textContent;
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(byId(dom, 'set-share-top').textContent, 'Share');
      byId(dom, 'set-share-top').focus();
      await click(dom, byId(dom, 'set-share-top'));
      assert.ok(sheetOpen(dom));
      assert.equal(active(), 'share', 'focus moves into the sheet, on "Create link"');
      assert.equal(byShare(dom, 'share').textContent, 'Create link');
      assert.equal(dom.find('#set-share-title').textContent, 'Share this set');
      assert.ok(dom.find('[data-testid="set-share"]').textContent.includes(NOTE));
      await dom.act(() => byShare(dom, 'share').click());
      await dom.act();
      const url = `${dom.window.location.origin}/s/${TOKEN}`;
      assert.equal(dom.find('#set-share-link').value, url);
      assert.equal(active(), 'copy');
      assert.equal(byShare(dom, 'copy').getAttribute('class'), 'secondary', 'lime is for playing and the way in');
      await dom.act(() => byShare(dom, 'copy').click());
      await dom.act();
      assert.deepEqual(copied, [url]);
      assert.equal(said(), 'Link copied.');
      await dom.act(() => byShare(dom, 'send').click());
      assert.deepEqual(sent, [{ title: 'JAMS', url }]);
      await dom.act(() => byShare(dom, 'off').click());
      assert.equal(active(), 'keep');
      assert.ok(!f.calls.includes(`DELETE ${API}`), 'nothing is turned off before the confirm');
      await dom.act(() => byShare(dom, 'keep').click());
      assert.equal(active(), 'off');
      await dom.act(() => byShare(dom, 'off').click());
      await dom.act(() => byShare(dom, 'confirm').click());
      await dom.act();
      assert.equal(active(), 'said', 'never on "Create link": a second Enter would make a new link');
      assert.equal(said(), 'Link turned off. It no longer opens this set.');
      assert.deepEqual(f.calls.filter((c) => c.endsWith('/share')), [`GET ${API}`, `POST ${API}`, `DELETE ${API}`]);
      await closeShare(dom);
      assert.ok(!sheetOpen(dom));
      assert.equal(dom.window.document.activeElement, byId(dom, 'set-share-top'), 'closed: focus is back on Share');
    } finally {
      undo();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a live link shows at once; no share sheet, no Send button; a failed turn-off keeps the link and says so', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((_u, init) => (init.method === 'DELETE' ? [500, { message: 'We could not turn off this link. Please try again.' }] : [200, { share: { path: `/s/${TOKEN}` } }]));
    const undo = stubNavigator({ share: undefined, clipboard: undefined });
    try {
      await dom.mount(openShare({ hasSongs: false }));
      await dom.act();
      assert.ok(byShare(dom, 'copy'), 'a set emptied after sharing can still be turned off');
      assert.equal(byShare(dom, 'send'), null);
      await dom.act(() => byShare(dom, 'copy').click()); // no clipboard: the link is selected instead
      await dom.act();
      assert.equal(dom.find('[data-testid="set-share-message"]').textContent, 'Copy the selected link.');
      await dom.act(() => byShare(dom, 'off').click());
      await dom.act(() => byShare(dom, 'confirm').click());
      await dom.act();
      assert.match(dom.find('[data-testid="set-share-message"]').textContent, /could not turn off/);
      assert.ok(dom.find('#set-share-link'));
    } finally {
      undo();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('turning the link off on a set with no songs: there is no Share button to go to, so the message takes focus', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((_u, init) => [200, { share: init.method === 'DELETE' ? null : { path: `/s/${TOKEN}` } }]);
    try {
      await dom.mount(openShare({ hasSongs: false }));
      await dom.act();
      await dom.act(() => byShare(dom, 'off').click());
      await dom.act(() => byShare(dom, 'confirm').click());
      await dom.act();
      assert.equal(byShare(dom, 'share'), null);
      const said = dom.find('[data-testid="set-share-message"]');
      assert.equal(said.textContent, 'Link turned off. It no longer opens this set.');
      assert.equal(dom.window.document.activeElement, said);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

/** A pointer's click (detail 1), with a clock the test moves. */
const tap = (dom, el) => dom.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 })); });
const withClock = async (fn) => {
  const real = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await fn((ms) => { now += ms; });
  } finally {
    Date.now = real;
  }
};

test('a double tap never answers the next question: Share, "Turn off", "Turn off link" and "Keep it on" each hold the tap that follows', async () => {
  await withDom(async (dom) => {
    let on = false;
    const f = stubFetch((u, init) => {
      if (!u.endsWith('/share')) return [200, { list: { id: LIST, name: 'JAMS', is_demo: false, items: [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }] } }];
      if (init.method === 'POST') on = true;
      if (init.method === 'DELETE') on = false;
      return [200, { share: on ? { path: `/s/${TOKEN}` } : null }];
    });
    const sent = [];
    const undo = stubNavigator({ share: async (d) => sent.push(d) });
    const writes = () => f.calls.filter((c) => !c.startsWith('GET')).map((c) => c.split(' ')[0]);
    try {
      await withClock(async (advance) => {
        await dom.mount(React.createElement(SetListView, { id: LIST }));
        await dom.act();
        advance(5000);
        await tap(dom, byId(dom, 'set-share-top'));
        advance(SHARE_REPEAT_GUARD_MS - 1);
        await tap(dom, byShare(dom, 'share'));
        assert.deepEqual(writes(), [], 'the second tap on Share makes no link');
        advance(1);
        await tap(dom, byShare(dom, 'share'));
        await dom.act();
        assert.deepEqual(writes(), ['POST'], 'a tap of its own does');

        advance(5000);
        await tap(dom, byShare(dom, 'off'));
        advance(300);
        await tap(dom, byShare(dom, 'confirm'));
        assert.deepEqual(writes(), ['POST'], 'the second tap on "Turn off" does not confirm it');
        await tap(dom, byShare(dom, 'keep'));
        advance(300);
        await tap(dom, byShare(dom, 'send'));
        assert.deepEqual(sent, [], 'the second tap on "Keep it on" does not open the phone\'s share sheet');
        advance(SHARE_REPEAT_GUARD_MS);
        await tap(dom, byShare(dom, 'send'));
        assert.equal(sent.length, 1);

        await tap(dom, byShare(dom, 'off'));
        advance(SHARE_REPEAT_GUARD_MS);
        await tap(dom, byShare(dom, 'confirm'));
        await dom.act();
        advance(300);
        await tap(dom, byShare(dom, 'share'));
        await dom.act();
        assert.deepEqual(writes(), ['POST', 'DELETE'], 'the second tap on "Turn off link" makes no new link');
        assert.equal(byId(dom, 'set-share-message').textContent, 'Link turned off. It no longer opens this set.');
      });
    } finally {
      undo();
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a link that turns out to be on just before a tap: that tap, meant for "Create link", shares nothing', async () => {
  await withDom(async (dom) => {
    let answer;
    const had = globalThis.fetch;
    globalThis.fetch = () => new Promise((r) => { answer = () => r({ ok: true, status: 200, json: async () => ({ share: { path: `/s/${TOKEN}` } }) }); });
    const sent = [];
    const undo = stubNavigator({ share: async (d) => sent.push(d) });
    try {
      await withClock(async (advance) => {
        await dom.mount(openShare({ hasSongs: true }));
        await dom.act();
        advance(5000);
        await dom.act(async () => { answer(); });
        await dom.act();
        advance(SHARE_REPEAT_GUARD_MS - 1);
        await tap(dom, byShare(dom, 'send'));
        assert.deepEqual(sent, []);
        advance(1);
        await tap(dom, byShare(dom, 'send'));
        assert.equal(sent.length, 1);
      });
    } finally {
      undo();
      globalThis.fetch = had;
      await dom.unmountAll();
    }
  });
});

test('a held Enter or Space does nothing in the sheet; one press works', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { share: null }]);
    const key = (k, repeat) => {
      const e = new dom.window.KeyboardEvent('keydown', { key: k, repeat, bubbles: true, cancelable: true });
      byShare(dom, 'share').dispatchEvent(e);
      return e.defaultPrevented;
    };
    try {
      await dom.mount(openShare({ hasSongs: true }));
      await dom.act();
      // The browser turns an unprevented keydown into the click: that is what is held back here.
      assert.deepEqual([key('Enter', true), key(' ', true), key('Enter', false), key(' ', false), key('a', true)], [true, true, false, false, false]);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a double tap on Share leaves the sheet open; later a tap beside it closes it', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, { share: null }]);
    let closed = 0;
    const beside = async () => {
      const b = byId(dom, 'set-share-sheet-backdrop');
      await dom.act(async () => { b.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true })); });
      await tap(dom, b);
    };
    try {
      await withClock(async (advance) => {
        await dom.mount(openShare({ hasSongs: true, onClose: () => { closed += 1; } }));
        advance(300);
        await beside();
        assert.equal(closed, 0);
        advance(SHARE_REPEAT_GUARD_MS);
        await beside();
        assert.equal(closed, 1);
      });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a link found on after the sheet opened: focus goes from "Create link" to "Copy link"', async () => {
  await withDom(async (dom) => {
    const had = globalThis.fetch;
    let answer;
    globalThis.fetch = () => new Promise((r) => { answer = () => r({ ok: true, status: 200, json: async () => ({ share: { path: `/s/${TOKEN}` } }) }); });
    try {
      await dom.mount(openShare({ hasSongs: true }));
      assert.equal(dom.window.document.activeElement, byShare(dom, 'share'));
      await dom.act(async () => { answer(); });
      await dom.act();
      assert.equal(dom.window.document.activeElement, byShare(dom, 'copy'));
    } finally {
      globalThis.fetch = had;
      await dom.unmountAll();
    }
  });
});

test('QA R7: a turn-off refused with 401 after the sheet was closed says the link is still on, with Sign in (no "Please try again")', async () => {
  await withDom(async (dom) => {
    const had = globalThis.fetch;
    let answer;
    const items = [{ item_id: ITEM(2), position: 0, source: 'link', title: 'Offline', state: 'ready', job_id: 'j2' }];
    globalThis.fetch = (url, init = {}) => {
      if (init.method === 'DELETE') return new Promise((resolve) => { answer = () => resolve({ ok: false, status: 401, json: async () => ({ error_code: 'AUTH_REQUIRED', message: 'Sign in to change your set lists.' }) }); });
      const body = String(url).endsWith('/share') ? { share: { path: `/s/${TOKEN}` } } : { list: { id: LIST, name: 'X', is_demo: false, items } };
      return Promise.resolve({ ok: true, status: 200, json: async () => body });
    };
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await click(dom, byId(dom, 'set-share-top'));
      await click(dom, byShare(dom, 'off'));
      await click(dom, byShare(dom, 'confirm'));
      await closeShare(dom);
      assert.ok(!sheetOpen(dom));
      await dom.act(async () => { answer(); });
      await dom.act();
      assert.ok(sheetOpen(dom));
      const said = byId(dom, 'set-share-message');
      assert.equal(said.textContent, 'You were signed out, so your link is still on. Sign in');
      assert.equal(said.querySelector('a').getAttribute('href'), `/login?return_to=/sets/${LIST}`);
      assert.equal(dom.window.document.activeElement, said, 'so it is read out');
    } finally {
      globalThis.fetch = had;
      await dom.unmountAll();
    }
  });
});

test('a turn-off that fails after the sheet was closed opens it again: the link may still be on (own set; a bandmate’s copy, also after opening a song or Edit)', async () => {
  for (const [from_share, over] of [[false, 'delete'], [false, 'rename'], [false, 'add'], [true, 'list'], [true, 'song'], [true, 'edit']]) {
    await withDom(async (dom) => {
      const had = globalThis.fetch;
      let fail;
      const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'expired', job_id: null, chart: true }, { item_id: ITEM(2), position: 1, source: 'link', title: 'Offline', state: 'ready', job_id: 'j2' }];
      globalThis.fetch = (url, init = {}) => {
        if (init.method === 'DELETE') return new Promise((_r, reject) => { fail = () => reject(new TypeError('Failed to fetch')); });
        const body = String(url).endsWith('/share') ? { share: { path: `/s/${TOKEN}` } } : { list: { id: LIST, name: 'X', is_demo: false, from_share, items } };
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
      };
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST }));
        await dom.act();
        await click(dom, byId(dom, from_share ? 'bandmate-share' : 'set-share-top'));
        await click(dom, byShare(dom, 'off'));
        await click(dom, byShare(dom, 'confirm'));
        await click(dom, byShare(dom, 'keep'));
        assert.ok(byShare(dom, 'confirm'), 'too late to keep it: the question stays until the answer');
        assert.equal(byShare(dom, 'keep').getAttribute('aria-disabled'), 'true');
        // Still open when it fails: the words of the connection, and the question stays.
        await dom.act(async () => { fail(); });
        await dom.act();
        assert.match(byId(dom, 'set-share-message').textContent, /We could not reach stem-loops/);
        await click(dom, byShare(dom, 'confirm'));
        await closeShare(dom);
        assert.ok(!sheetOpen(dom));
        if (over === 'song') {
          await click(dom, dom.find(`[data-item="${ITEM(1)}"] button`));
          assert.ok(byId(dom, 'bandmate-chart'));
        } else if (over === 'edit') {
          await click(dom, byId(dom, 'bandmate-edit'));
          assert.ok(byId(dom, 'set-view'));
        } else if (over !== 'list') {
          if (over !== 'add') await click(dom, byId(dom, 'set-edit'));
          await click(dom, byId(dom, `set-${over}`));
          assert.ok(byId(dom, `set-${over}-sheet`));
        }
        await dom.act(async () => { fail(); });
        await dom.act();
        assert.ok(sheetOpen(dom));
        assert.equal(byId(dom, 'set-share-message').textContent, 'We could not turn off your link. It may still be on. Please try again.');
        assert.ok(byShare(dom, 'copy') && dom.find('#set-share-link').value.endsWith(TOKEN));
        assert.equal(dom.window.document.activeElement, byId(dom, 'set-share-message'), 'so it is read out');
        if (!from_share) assert.ok(!byId(dom, `set-${over}-sheet`), 'not under another sheet');
      } finally {
        globalThis.fetch = had;
        await dom.unmountAll();
      }
    });
  }
});

test('closed on the turn-off question, the sheet opens again on its first step', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((u) => (u.endsWith('/share') ? [200, { share: { path: `/s/${TOKEN}` } }] : [200, { list: { id: LIST, name: 'X', is_demo: false, items: [] } }]));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await click(dom, byId(dom, 'set-edit')); // no songs: the link is behind Edit
      await click(dom, byId(dom, 'set-share-top'));
      await click(dom, byShare(dom, 'off'));
      assert.ok(byShare(dom, 'confirm'));
      await closeShare(dom);
      await click(dom, byId(dom, 'set-share-top'));
      assert.equal(byShare(dom, 'confirm'), null);
      assert.ok(byShare(dom, 'copy'));
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('an empty set has no Share; a link that is on is turned off in Edit, and closing the sheet puts focus on Done', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((u, init) => (u.endsWith('/share') ? [200, { share: init.method === 'DELETE' ? null : { path: `/s/${TOKEN}` } }] : [200, { list: { id: LIST, name: 'X', is_demo: false, items: [] } }]));
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(byId(dom, 'set-share-top'), null, 'nothing to share yet');
      await click(dom, byId(dom, 'set-edit'));
      assert.equal(byId(dom, 'set-share-top').textContent, 'Shared link');
      for (const el of [() => byId(dom, 'set-share-top'), () => byShare(dom, 'off'), () => byShare(dom, 'confirm')]) {
        await click(dom, el());
        await dom.act();
      }
      await closeShare(dom);
      assert.equal(byId(dom, 'set-share-top'), null);
      assert.equal(dom.window.document.activeElement, byId(dom, 'set-edit'));
      assert.match(readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8'), /\.emptyLine \{ margin-bottom: 12px; \}/);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('the share box says how many can join, and when the set is full', async () => {
  for (const [full, want] of [
    [undefined, `Up to ${SHARE_MEMBER_LIMIT} bandmates can join and get their own copy.`],
    [true, `This set is full: ${SHARE_MEMBER_LIMIT} bandmates have joined, so no one else can. A new link does not make more room.`],
  ]) {
    for (const state of ['on', 'made now', 'off', 'turned off']) {
      const already = state === 'on' || state === 'turned off';
      await withDom(async (dom) => {
        const f = stubFetch((_u, init) => [200, { share: (already && init.method !== 'DELETE') || init.method === 'POST' ? { path: `/s/${TOKEN}` } : null, full }]);
        try {
          await dom.mount(openShare({ hasSongs: true }));
          await dom.act();
          for (const b of { 'made now': ['share'], 'turned off': ['off', 'confirm'] }[state] ?? []) {
            await dom.act(() => byShare(dom, b).click());
            await dom.act();
          }
          assert.equal(dom.find('[data-testid="set-share-limit"]').textContent, want, state);
        } finally {
          f.restore();
          await dom.unmountAll();
        }
      });
    }
  }
});

test('the share controls are on an account’s own set and never on the Demo set', async () => {
  for (const [id, isDemo] of [[LIST, false], ['demo', true]]) {
    await withDom(async (dom) => {
      const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }];
      const f = stubFetch((u) => (u.endsWith('/share') ? [200, { share: null }] : [200, { list: { id, name: 'X', is_demo: isDemo, items } }]));
      try {
        await dom.mount(React.createElement(SetListView, { id }));
        await dom.act();
        assert.equal(!!byId(dom, 'set-share-top'), !isDemo);
        assert.equal(!!byShare(dom, 'share'), !isDemo);
        assert.equal(f.calls.some((c) => c.endsWith('/share')), !isDemo);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('opening the Share sheet sends no POST: no link is made until "Create link" (own set and a bandmate’s copy)', async () => {
  for (const [from_share, opener] of [[false, 'set-share-top'], [true, 'bandmate-share']]) {
    await withDom(async (dom) => {
      const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }];
      const f = stubFetch((u, init) => (u.endsWith('/share')
        ? [200, { share: init.method === 'POST' ? { path: `/s/${TOKEN}` } : null }]
        : [200, { list: { id: LIST, name: 'X', is_demo: false, from_share, items } }]));
      const posts = () => f.calls.filter((c) => !c.startsWith('GET '));
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST }));
        await dom.act();
        for (let i = 0; i < 2; i += 1) {
          await click(dom, byId(dom, opener));
          await dom.act();
          assert.ok(sheetOpen(dom), opener);
          assert.equal(dom.find('#set-share-link'), null, 'no link yet');
          assert.deepEqual(posts(), [], `${opener}: opening makes no link`);
          await closeShare(dom);
          assert.equal(dom.window.document.activeElement, byId(dom, opener));
          assert.deepEqual(posts(), []);
        }
        await click(dom, byId(dom, opener));
        await click(dom, byShare(dom, 'share'));
        await dom.act();
        assert.deepEqual(posts(), [`POST ${API}`]);
        assert.ok(dom.find('#set-share-link'));
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('delete confirm: a shared set says its link stops working and copies stay; a copy says its chords go with it', async () => {
  const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }];
  const LINK = 'Its link stops working. People who already joined keep their copy.';
  for (const [copy, share, want, link] of [
    [false, [200, { share: { path: `/s/${TOKEN}` } }], /Deleting a set never deletes songs\. Songs in your song library stay there\./, LINK],
    [false, [200, { share: null }], /Songs in your song library stay there\./, null],
    [false, [500, {}], /Songs in your song library stay there\./, 'If you shared it, its link stops working. People who already joined keep their copy.'],
    [true, [200, { share: null }], /This is your copy\. Deleting it also takes away the chords that came with it\. Songs in your own song library stay there, and your bandmate’s set does not change\./, null],
  ]) {
    await withDom(async (dom) => {
      const f = stubFetch((u) => (u.endsWith('/share') ? share : [200, { list: { id: LIST, name: 'X', is_demo: false, ...(copy ? { from_share: true } : {}), items } }]));
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST }));
        await dom.act();
        assert.equal(byId(dom, 'set-delete'), null, 'delete is only in edit mode');
        await click(dom, byId(dom, copy ? 'bandmate-edit' : 'set-edit'));
        await dom.act();
        await click(dom, byId(dom, 'set-delete'));
        const sheet = dom.find('[data-testid="set-delete-sheet"]');
        assert.match(sheet.textContent, want);
        assert.equal(dom.find('[data-testid="set-delete-link"]')?.textContent ?? null, link);
        if (copy) assert.ok(!dom.window.document.body.textContent.includes('Songs in your song library') && !dom.window.document.body.textContent.includes('never deletes songs'));
        assert.match(byId(dom, 'set-delete-confirm').textContent, /^Delete set$/);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('turning the link on, then off, is what the delete confirm goes by; the turn-off question says copies stay', async () => {
  await withDom(async (dom) => {
    const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' }];
    const f = stubFetch((u, init) => (u.endsWith('/share') ? [200, { share: init.method === 'POST' ? { path: `/s/${TOKEN}` } : null }] : [200, { list: { id: LIST, name: 'X', is_demo: false, items } }]));
    const note = () => byId(dom, 'set-delete-link')?.textContent ?? null;
    /** Edit, open the delete confirm, read what it says about the link, then back out. */
    const confirmSays = async () => {
      await click(dom, byId(dom, 'set-edit'));
      await click(dom, byId(dom, 'set-delete'));
      const said = note();
      await click(dom, [...byId(dom, 'set-delete-sheet').querySelectorAll('button')].find((b) => b.textContent === 'Keep it'));
      await click(dom, byId(dom, 'set-edit'));
      return said;
    };
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      assert.equal(await confirmSays(), null);
      await click(dom, byId(dom, 'set-share-top'));
      await click(dom, byShare(dom, 'share'));
      await dom.act();
      await closeShare(dom);
      assert.match(await confirmSays(), /^Its link stops working\./);
      await click(dom, byId(dom, 'set-share-top'));
      await click(dom, byShare(dom, 'off'));
      assert.match(dom.find('#set-share-confirm').textContent, /won’t be able to open this set\. People who already joined keep their copy\.$/);
      await click(dom, byShare(dom, 'confirm'));
      await dom.act();
      await closeShare(dom);
      assert.equal(await confirmSays(), null);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a set joined from a share link (from_share) shows the bandmate view (29C S5), with no owner controls', async () => {
  const id = LIST;
  await withDom(async (dom) => {
    const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'processing', job_id: 'j1' }, { item_id: ITEM(2), position: 1, source: 'link', title: 'Offline', state: 'ready', job_id: 'j2' }];
    const f = stubFetch((u) => (u.endsWith('/share') ? [200, { share: null }] : [200, { list: { id, name: 'Friday gig', is_demo: false, from_share: true, items } }]));
    try {
      await dom.mount(React.createElement(SetListView, { id }));
      await dom.act();
      assert.ok(dom.find('[data-testid="bandmate-set"]'));
      assert.equal(dom.find('[data-testid="bandmate-chip"]').textContent, 'Getting ready');
      for (const sel of ['set-edit', 'set-share-top', 'set-rename', 'set-delete']) assert.equal(byId(dom, sel), null, `no ${sel} on a bandmate’s copy`);
      assert.equal(dom.find('[data-remove]'), null);
      assert.ok(!sheetOpen(dom), 'the share sheet waits for a tap on Share');
      // Sharing a copy on: the chords that came with it stay behind, and the sheet says so.
      await click(dom, byId(dom, 'bandmate-share'));
      await dom.act();
      assert.ok(sheetOpen(dom));
      const share = byId(dom, 'set-share').textContent;
      assert.ok(share.includes('People with your link can’t change this set. They see its name, song names, and chords, keys and sections only for songs that are Ready. Chords that came with it aren’t passed on.'), share);
      assert.ok(!share.includes(NOTE), 'not the line for a set of your own');
      await closeShare(dom);
      // "Edit": the usual controls, with focus on the set's name (#1039 H33).
      await dom.act(async () => { dom.find('[data-testid="bandmate-edit"]').click(); });
      assert.ok(dom.find('[data-testid="set-view"]'));
      assert.equal(dom.window.document.activeElement, dom.find('[data-testid="set-name"]'));
      assert.equal(byId(dom, 'set-share-top'), null, 'Share is not in edit mode');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('a bandmate’s copy: "Edit" opens the controls in edit mode, copied charts are not dimmed under the line about them, and Done goes back (30B play test #6)', async () => {
  const id = LIST;
  await withDom(async (dom) => {
    const items = [
      { item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'expired', job_id: null, chart: true },
      { item_id: ITEM(2), position: 1, source: 'upload', title: 'Song 2', state: 'unavailable', job_id: null, chart: true },
      { item_id: ITEM(3), position: 2, source: 'link', title: 'Offline', state: 'expired', job_id: null },
    ];
    const f = stubFetch((u) => (u.endsWith('/share') ? [200, { share: null }] : [200, { list: { id, name: 'Friday gig', is_demo: false, from_share: true, items } }]));
    try {
      await dom.mount(React.createElement(SetListView, { id }));
      await dom.act();
      // One line under the name, not a chip per row.
      // QA R3 (12-24): one of the two readable songs is an upload, which can never get audio here.
      assert.equal(byId(dom, 'bandmate-hint').textContent, 'You can read the chords now. Open a song to see if you can get its audio.');
      assert.equal(byId(dom, 'bandmate-chip'), null);
      await dom.act(async () => { dom.find('[data-testid="bandmate-edit"]').click(); });
      assert.ok(dom.find('[data-testid="set-view"]'));
      assert.equal(dom.find('[data-testid="set-edit"]').textContent, 'Done', 'straight into edit mode');
      const chips = [...dom.window.document.querySelectorAll('[data-testid="set-item-state"]')].map((c) => c.textContent);
      assert.deepEqual(chips, ['Audio expired'], 'a copied chart is not marked as broken');
      // The copied-chart look: a row with a chart reads like a song, not dimmed like one with nothing.
      const titles = [...dom.window.document.querySelectorAll('[data-item]')].map((r) => r.querySelector('[class*="rowTitle"]').className);
      assert.ok(!/dim/.test(titles[0]) && !/dim/.test(titles[1]), `charts not dimmed: ${titles}`);
      assert.match(titles[2], /dim/, 'a song with nothing to play is dimmed');
      await dom.act(async () => { dom.find('[data-testid="set-edit"]').click(); });
      await dom.act();
      assert.ok(dom.find('[data-testid="bandmate-set"]'), 'Done: back to the bandmate view');
      assert.equal(dom.window.document.activeElement, dom.find('[data-testid="bandmate-title"]'), 'focus on the set name, not <body>');
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

// ── public pages ───────────────────────────────────────────────────────────

const THREE = { name: 'Friday gig', full: false, songs: [
  { item_id: ITEM(1), title: 'Wonderwall', available: true },
  { item_id: ITEM(2), title: 'Creep', available: false },
  { item_id: ITEM(3), title: 'Offline', available: true },
] };
const render = async (Page, params) => renderToStaticMarkup(await Page({ params: Promise.resolve(params) }));
const reset = (set) => { globalThis.__sharedAsked = []; globalThis.__viewerAsked = []; globalThis.__sharedMine = null; globalThis.__sharedSet = set; };

test('/s/<token>: songs in order, each opening its chart; a song without chords says so', async () => {
  reset(THREE);
  const html = await render(SetPage, { token: TOKEN });
  assert.match(html, /A shared set<\/p><h1[^>]*>Friday gig<\/h1><p[^>]*>3 songs<\/p>/);
  // The button says what they get and that it is free: no line over it says it again.
  assert.ok(!html.includes('join-lead'));
  assert.match(html, /data-testid="shared-hint"[^>]*>Tap a song to see its chords\.(<!-- -->)? No account needed\.</);
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), [`/s/${TOKEN}/${ITEM(1)}`, `/s/${TOKEN}/${ITEM(3)}`, ui.signupWithJoin(TOKEN), ui.signinWithJoin(TOKEN)]);
  assert.ok(html.indexOf('Wonderwall') < html.indexOf('Creep') && html.indexOf('Creep') < html.indexOf('Offline'));
  assert.ok(html.includes('Chords aren’t available for this song right now.'));
  // Step 2 (29C S3): one lime action; signed out it goes to sign-up (set-share-bandmate.test.mjs).
  assert.match(html, /data-testid="join-cta"[^>]*>Get this set, free</);
  globalThis.__sharedViewer = { user_id: 'someone' };
  const signedIn = await render(SetPage, { token: TOKEN });
  assert.match(signedIn, /data-testid="join-cta"[^>]*>Add to my set lists</, 'signed in: the same action joins');
  assert.match(signedIn, /Keep the set in your account and play along\./);
  assert.match(signedIn, /data-testid="shared-hint"[^>]*>Tap a song to see its chords\.</);
  assert.doesNotMatch(signedIn, /No account needed/);
  globalThis.__sharedViewer = null;
  globalThis.__sharedAsked.pop();
  assert.deepEqual(globalThis.__sharedAsked, [TOKEN]);
});

test('a set without one readable chart promises no chords, on either page, in any state; one Ready song is enough to say there are chords', async () => {
  const bare = (full) => ({ name: 'Copy of a copy', full, songs: THREE.songs.map((s) => ({ ...s, available: false })) });
  const promise = /with any chords we have|read its chords|see its chords|with (its |the )?chords/;
  const NONE = /There are no chords for|shared-bare|made from a link/;
  for (const viewer of [null, { user_id: 'someone' }]) {
    for (const full of [false, true]) {
      for (const [Page, params] of [[SetPage, { token: TOKEN }], [SongPage, { token: TOKEN, item: ITEM(1) }]]) {
        globalThis.__sharedViewer = viewer;
        reset(bare(full));
        const html = await render(Page, params);
        assert.doesNotMatch(html, promise);
        // Signed out, the line over the button makes no second offer: it says only what a song uses.
        if (!viewer && !full) assert.match(html, /data-testid="join-lead"[^>]*>Each new song made from a link uses 1 of your monthly songs\.</);
        else assert.match(html, full
          ? /This set is full: 6 people have joined, the most a set allows\. You can still see its song names here\.</
          : />Get this set in your account\. Each new song made from a link uses 1 of your monthly songs\.</);
        // Said once: over the list on the set page (not on every row), on the song itself on its page.
        assert.equal((html.match(/There are no chords for these songs right now\./g) ?? []).length, Page === SetPage ? 1 : 0);
        assert.equal((html.match(/Chords aren’t available for this song right now\./g) ?? []).length, Page === SetPage ? 0 : 1);
        // With chords: the set page says a tap shows them (also when full: the songs still open).
        // The song page has the chart itself, so its bar only must not say there are none.
        reset({ ...THREE, full });
        const chorded = await render(Page, params);
        assert.equal(/data-testid="shared-hint"/.test(chorded), Page === SetPage);
        if (Page === SetPage) assert.match(chorded, /Tap a song to see its chords\./);
        assert.doesNotMatch(chorded, NONE);
      }
    }
  }
  globalThis.__sharedViewer = null;
  // No songs at all: nothing to say about their chords.
  reset({ ...THREE, songs: [] });
  assert.doesNotMatch(await render(SetPage, { token: TOKEN }), /shared-bare|There are no chords for/);
});

test('a shared set of only demo songs says no cost, on either page (#1039)', async () => {
  const bare = { ...THREE, demo: true, songs: THREE.songs.map((s) => ({ ...s, available: false })) };
  try {
    for (const viewer of [null, { user_id: 'someone' }]) {
      for (const [Page, params] of [[SetPage, { token: TOKEN }], [SongPage, { token: TOKEN, item: ITEM(1) }]]) {
        globalThis.__sharedViewer = viewer;
        reset(bare);
        const html = await render(Page, params);
        assert.match(html, /data-testid="join-cta"/);
        assert.doesNotMatch(html, /monthly songs/);
        if (viewer) assert.match(html, /data-testid="join-lead"[^>]*>Get this set in your account\.</);
        else assert.doesNotMatch(html, /join-lead/);
      }
    }
  } finally {
    globalThis.__sharedViewer = null;
  }
});

test('/s/<token>/<item>: previous and next song by name; unavailable song; ends of the set', async () => {
  reset(THREE);
  const mid = await render(SongPage, { token: TOKEN, item: ITEM(2) });
  assert.ok(mid.includes('Chords aren’t available for this song right now.'));
  assert.match(mid, new RegExp(`href="/s/${TOKEN}/${ITEM(1)}" aria-label="Previous song: Wonderwall"`));
  assert.match(mid, new RegExp(`href="/s/${TOKEN}/${ITEM(3)}" aria-label="Next song: Offline"`));
  // 29C S2: the set on the left, "2 of 3" on the right, and the same one action as the set page.
  assert.match(mid, /‹\u00a0Friday gig<\/a><span class="position"><span class="srOnly">Song <\/span>2 of 3<\/span>/);
  assert.match(mid, /data-testid="join-cta"[^>]*>Get this set, free</);
  // The chords come right after the title; the join action is the bar at the bottom of the screen, last on the page.
  const at = (k) => mid.indexOf(k);
  assert.ok(at('</h1>') < at('Chords aren’t available') && at('Chords aren’t available') < at('Previous song') && at('Previous song') < at('join-bar'), 'title, chords, other songs, join bar');
  assert.match(mid, /<div class="bar" data-testid="join-bar">/);
  assert.equal((mid.match(/\/signup/g) ?? []).length, 1, 'one way to sign up: the button');
  const first = await render(SongPage, { token: TOKEN, item: ITEM(1) });
  assert.ok(!first.includes('Previous song') && first.includes('Next song'));
  const last = await render(SongPage, { token: TOKEN, item: ITEM(3) });
  assert.ok(last.includes('Previous song') && !last.includes('Next song'));
});

test('/s/<token> with no songs: no count line and no join bar (29C S1)', async () => {
  reset({ name: 'Empty gig', full: false, songs: [] });
  const html = await render(SetPage, { token: TOKEN });
  assert.ok(html.includes('No songs in this set yet.'));
  assert.ok(!/\d+ songs?</.test(html), 'no "0 songs"');
  assert.ok(!html.includes('join-cta') && !html.includes('join-lead'));
});

test('/s/<token> with no songs: the owner and an earlier joiner still get the link to their own set; nobody else gets anything', async () => {
  const COPY = '9e8d7c6b-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
  for (const [viewer, mine, want] of [
    [{ user_id: 'someone' }, { mine: { id: LIST, own: true }, seat: false }, ['open-own-set', `/sets/${LIST}`]],
    [{ user_id: 'someone' }, { mine: { id: COPY, own: false }, seat: true }, ['open-copy', `/sets/${COPY}`]],
    [{ user_id: 'someone' }, { mine: null, seat: true }, null],
    [{ user_id: 'someone' }, null, null],
    [null, null, null],
  ]) {
    reset({ name: 'Empty gig', full: false, songs: [] });
    globalThis.__sharedViewer = viewer;
    globalThis.__sharedMine = mine;
    const html = await render(SetPage, { token: TOKEN }).finally(() => { globalThis.__sharedViewer = null; });
    assert.ok(html.includes('No songs in this set yet.'));
    assert.ok(!/join-cta|join-lead|set-full/.test(html), 'nothing to join');
    if (want) assert.match(html, new RegExp(`href="${want[1]}"[^>]*data-testid="${want[0]}"`));
    else assert.ok(!/open-own-set|open-copy/.test(html));
  }
});

test('both shared pages name the songs an earlier joiner’s copy lacks, as the page shows them', async () => {
  for (const [Page, params] of [[SetPage, { token: TOKEN }], [SongPage, { token: TOKEN, item: ITEM(1) }]]) {
    reset(THREE);
    globalThis.__sharedViewer = { user_id: 'someone' };
    globalThis.__sharedMine = { mine: { id: LIST, own: false, missing: [ITEM(2), ITEM(3)] }, seat: true };
    const html = await render(Page, params).finally(() => { globalThis.__sharedViewer = null; });
    assert.match(html, /This set has 2 songs we can’t find in your copy:<\/p><p[^>]*>Creep, Offline<\/p>/);
  }
});

test('/s/<token>/<item>: the join action knows who is looking: signed in posts the join, signed out opens sign-up', async () => {
  for (const viewer of [{ user_id: 'someone' }, null]) {
    reset(THREE);
    globalThis.__sharedViewer = viewer;
    const el = await SongPage({ params: Promise.resolve({ token: TOKEN, item: ITEM(1) }) });
    globalThis.__sharedViewer = null;
    await withDom(async (dom) => {
      const f = stubFetch((u) => (u.endsWith('/join') ? [200, { set: { id: LIST, name: 'Friday gig' }, joined: false, own: true }] : [404, {}]));
      try {
        await dom.mount(el);
        await dom.act(async () => { dom.find('[data-testid="join-cta"]').click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
        if (viewer) {
          assert.ok(f.calls.includes(`POST /api/s/${TOKEN}/join`), 'signed in: the tap joins');
        } else {
          assert.ok(!f.calls.some((c) => c.startsWith('POST')), 'signed out: nothing is posted');
          assert.equal(dom.find('[data-testid="join-cta"]').getAttribute('href'), ui.signupWithJoin(TOKEN));
        }
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('both shared pages say what is true for the person looking: owner, earlier joiner, full set, signed out', async () => {
  const COPY = '9e8d7c6b-5a4d-4e6f-8a9b-0c1d2e3f4a5b';
  const FULL = { ...THREE, full: true };
  const me = { user_id: 'someone' };
  const all = ['join-cta', 'join-lead', 'join-signin-link', 'open-own-set', 'open-copy', 'set-full', 'full-signin', 'full-play-own', 'full-own-set'];
  const cases = [
    ['owner', me, THREE, { mine: { id: LIST, own: true }, seat: false }, ['open-own-set'], 'Open your set', `/sets/${LIST}`],
    ['owner, full', me, FULL, { mine: { id: LIST, own: true }, seat: false }, ['open-own-set'], 'Open your set', `/sets/${LIST}`],
    ['joined', me, THREE, { mine: { id: COPY, own: false }, seat: true }, ['open-copy'], 'Open your copy', `/sets/${COPY}`],
    ['joined, full', me, FULL, { mine: { id: COPY, own: false }, seat: true }, ['open-copy'], 'Open your copy', `/sets/${COPY}`],
    ['joined, copy deleted, full', me, FULL, { mine: null, seat: true }, ['join-cta', 'join-lead'], 'Add to my set lists', null],
    ['neither', me, THREE, null, ['join-cta', 'join-lead'], 'Keep the set in your account and play along.', null],
    ['neither, full', me, FULL, null, ['set-full', 'full-own-set'], 'the most a set allows. You can still open its songs here.', '/sets'],
    ['signed out', null, THREE, null, ['join-cta', 'join-signin-link'], 'Get this set, free', ui.signupWithJoin(TOKEN)],
    ['signed out, full', null, FULL, null, ['full-play-own', 'full-signin', 'set-full'], 'the most a set allows. You can still open its songs here.', `/login?return_to=${encodeURIComponent(`/s/${TOKEN}?join=1`)}`],
  ];
  for (const [who, viewer, set, mine, shown, text, href] of cases) {
    for (const [Page, params] of [[SetPage, { token: TOKEN }], [SongPage, { token: TOKEN, item: ITEM(1) }]]) {
      reset(set);
      globalThis.__sharedViewer = viewer;
      globalThis.__sharedMine = mine;
      const html = await render(Page, params).finally(() => { globalThis.__sharedViewer = null; });
      assert.deepEqual(all.filter((id) => html.includes(`data-testid="${id}"`)).sort(), [...shown].sort(), who);
      // Signed out, on both pages: the button alone makes the offer, with no line that makes it again.
      if (who === 'signed out') assert.equal((html.match(/free/g) ?? []).length, 1, 'the offer is made once');
      assert.ok(html.includes(text), `${who}: ${text}`);
      if (href) assert.ok(html.includes(`href="${href}"`), `${who}: ${href}`);
      assert.ok(!html.includes('—'), who);
      assert.doesNotMatch(html, /\d+ (free )?songs? a month/, `${who}: never how many songs the free plan gives`);
      const lime = [...html.matchAll(/class="primary"[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(lime, shown.filter((id) => ['join-cta', 'open-copy', 'full-play-own'].includes(id)), `${who}: at most one lime action`);
      if (shown.includes('full-play-own')) assert.match(html, /<a class="primary" href="\/signup\?return_to=%2F%23tool"[^>]*>Start free<\/a>/);
      assert.deepEqual(globalThis.__viewerAsked, viewer ? [['someone', TOKEN]] : [], `${who}: the viewer lookup is for signed-in people only`);
    }
  }
});

test('both shared pages: when the look-up of who is looking fails, the songs and chords still show, as for someone who is neither', async () => {
  const log = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  globalThis.__sharedViewer = { user_id: 'someone' };
  globalThis.__viewerFails = true;
  try {
    for (const [full, shown] of [[false, 'join-cta'], [true, 'set-full']]) {
      reset({ ...THREE, full });
      const set = await render(SetPage, { token: TOKEN });
      assert.ok(set.includes(`href="/s/${TOKEN}/${ITEM(1)}"`), 'the songs still open');
      const song = await render(SongPage, { token: TOKEN, item: ITEM(1) });
      assert.ok(song.includes('Loading chords'), 'the chart is on the page');
      for (const html of [set, song]) {
        assert.ok(html.includes(`data-testid="${shown}"`), shown);
        assert.ok(!/open-own-set|open-copy/.test(html));
      }
    }
    assert.equal(logged.length, 4);
    assert.ok(!logged.join().includes(TOKEN) && !logged.join().includes('someone'), 'the log names no token and no person');
  } finally {
    console.error = log;
    globalThis.__sharedViewer = null;
    globalThis.__viewerFails = false;
  }
});

test('a dead token and an item outside the set are the app’s 404; the read limit stops before the lookup', async () => {
  const is404 = (e) => /404/.test(e.digest);
  reset(null);
  await assert.rejects(SetPage({ params: Promise.resolve({ token: 'x' }) }), is404);
  await assert.rejects(SongPage({ params: Promise.resolve({ token: 'x', item: ITEM(1) }) }), is404);
  reset(THREE);
  await assert.rejects(SongPage({ params: Promise.resolve({ token: TOKEN, item: ITEM(9) }) }), is404);
  globalThis.__shareIp = '198.51.100.99';
  try {
    for (let i = 0; i < 180; i += 1) await SetPage({ params: Promise.resolve({ token: TOKEN }) });
    reset(THREE);
    assert.match(await render(SetPage, { token: TOKEN }), /too fast/);
    assert.deepEqual(globalThis.__sharedAsked, []);
  } finally {
    delete globalThis.__shareIp;
  }
});

test('the chart: chords through the share link only; transpose and Simple/Detailed change what is shown', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, {
      available: true, musical_key: 'A minor', beat_grid: null, sections: [],
      segments: [{ start_sec: 0, end_sec: 4, label: 'A:min', confidence: 1 }, { start_sec: 4, end_sec: 8, label: 'F:maj', confidence: 1 }],
    }]);
    try {
      await dom.mount(React.createElement(SharedChart, { token: TOKEN, itemId: ITEM(1) }));
      await dom.act();
      const text = () => dom.find('[data-testid="chord-sheet"]').textContent;
      // One line above the chords, closed, that says what is on.
      const line = dom.find('[data-testid="chord-options"]');
      assert.equal(line.hasAttribute('open'), false);
      const now = () => line.querySelector('summary').textContent;
      assert.equal(now(), 'Chord optionsSimple');
      assert.ok(line.compareDocumentPosition(dom.find('[data-testid="chord-sheet"]')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
      assert.equal(dom.findAll('[data-testid="chord-sheet"] button').length, 0, 'no sound here, so no bar to tap');
      assert.match(text(), /Am/);
      assert.equal(dom.findAll('[data-shape-tap], [data-testid="now-shape"]').length, 0, 'the chords are read here, not tapped');
      await dom.act(() => dom.find('[data-testid="transpose-up"]').click());
      await dom.act(() => dom.find('[data-testid="transpose-up"]').click());
      assert.match(text(), /Bm/);
      assert.doesNotMatch(text(), /Am/);
      assert.equal(now(), 'Chord optionsSimple \u00b7 +2');
      // Easiest capo, here too: Am and F become Em and C.
      await dom.act(() => dom.find('[data-testid="easiest-capo"]').click());
      assert.match(text(), /Em/);
      assert.equal(dom.find('[data-testid="transpose-value"]').textContent, 'Capo 5');
      assert.equal(now(), 'Chord optionsSimple \u00b7 Capo 5');
      // Not for someone who plays keys: a capo is no use to them.
      globalThis.localStorage.setItem('sl.play.part.v1', 'keys');
      const other = await dom.mount(React.createElement(SharedChart, { token: TOKEN, itemId: ITEM(2) }));
      await dom.act();
      assert.ok(other.querySelector('[data-testid="transpose-group"]'));
      assert.equal(other.querySelector('[data-testid="easiest-capo"]'), null);
      globalThis.localStorage.removeItem('sl.play.part.v1');
      const detailed = [...dom.findAll('button')].find((b) => b.textContent === 'Detailed');
      await dom.act(() => detailed.click());
      assert.equal(detailed.getAttribute('aria-pressed'), 'true');
      assert.equal(now(), 'Chord optionsDetailed \u00b7 Capo 5');
      assert.deepEqual(f.calls, [1, 2].map((n) => `GET /api/s/${TOKEN}/songs/${ITEM(n)}/chords`));
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('the shared chart is for reading: it hands the chart no tap on a chord (H30)', async () => {
  await withDom(async (dom) => {
    globalThis.__chartProps = [];
    const f = stubFetch(() => [200, { available: true, musical_key: 'A minor', beat_grid: null, sections: [], segments: [{ start_sec: 0, end_sec: 4, label: 'A:min', confidence: 1 }] }]);
    try {
      await dom.mount(React.createElement(SharedChartProps, { token: TOKEN, itemId: ITEM(1) }));
      await dom.act();
      assert.ok(globalThis.__chartProps.length > 0, 'the chart was drawn');
      for (const p of globalThis.__chartProps) {
        assert.equal(p.view, 'chart');
        assert.equal(p.onShape, undefined);
      }
    } finally {
      f.restore();
      delete globalThis.__chartProps;
      await dom.unmountAll();
    }
  });
});

test('the chart says what happened: no chords, a link turned off meanwhile, or a failure with Try again', async () => {
  for (const [res, want] of [
    [[200, { available: false }], /Chords aren’t available for this song right now\./],
    [[404, {}], /This link doesn’t open this song any more\./],
    [[500, {}], /We could not load these chords just now\.Try again/],
  ]) {
    await withDom(async (dom) => {
      const f = stubFetch(() => res);
      try {
        const host = await dom.mount(React.createElement(SharedChart, { token: TOKEN, itemId: ITEM(1) }));
        await dom.act();
        assert.match((host?.textContent ?? dom.window.document.body.textContent), want);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

// ── the token stays put ────────────────────────────────────────────────────

test('middleware: /s/ and /api/s/ get no-referrer, noindex and no-store; other paths are unchanged', async () => {
  const mw = await import(graph.url('middleware.ts'));
  const run = async (path) => (await mw.middleware({ nextUrl: new URL(`https://stem-loops.com${path}`), cookies: { getAll: () => [], set() {} } })).headers;
  const saved = [process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY];
  try {
    for (const env of [undefined, 'https://proj.supabase.co']) {
      if (env) { process.env.NEXT_PUBLIC_SUPABASE_URL = env; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'k'; }
      else { delete process.env.NEXT_PUBLIC_SUPABASE_URL; delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY; }
      for (const p of [`/s/${TOKEN}`, `/s/${TOKEN}/${ITEM(1)}`, `/api/s/${TOKEN}/songs/x/chords`, `/%73/${TOKEN}`, '/s/%E0%A4%A']) {
        const h = await run(p);
        assert.deepEqual([h.get('referrer-policy'), h.get('x-robots-tag'), h.get('cache-control')], ['no-referrer', 'noindex, nofollow', 'private, no-store'], p);
        assert.ok(h.get('content-security-policy'), p);
      }
      for (const p of ['/', '/sets/x', '/signup', '/api/set-lists', '/api/stems/s/x', '/x/s/y']) {
        const h = await run(p);
        assert.deepEqual([h.get('referrer-policy'), h.get('x-robots-tag'), h.get('cache-control')], ['strict-origin', null, null], p);
      }
    }
  } finally {
    for (const [i, k] of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'].entries()) { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }
  }
  const m = new RegExp(`^${mw.config.matcher[0]}$`);
  assert.ok(m.test(`/s/${TOKEN}`) && m.test(`/api/s/${TOKEN}/songs/x/chords`), 'the matcher covers them');
  assert.deepEqual([layout.metadata.robots, layout.metadata.referrer], [{ index: false, follow: false }, 'no-referrer']);
});

test('Sentry and analytics never carry the token', async () => {
  const { scrubAnalyticsUrl } = await import(graph.url('lib/analytics.ts'));
  assert.equal(scrubAnalyticsUrl({ type: 'pageview', url: `https://stem-loops.com/s/${TOKEN}/${ITEM(1)}?x=1` }).url, 'https://stem-loops.com/s/[token]/[id]');
  assert.equal(maskJobIds(`/api/s/${TOKEN}/songs/${ITEM(1)}/chords`), '/api/s/[token]/songs/[id]/chords');
  assert.equal(maskJobIds(`%2Fs%2F${TOKEN}`), '%2Fs%2F[token]');
  assert.equal(maskJobIds('/sets/abc /jobs/abc'), '/sets/abc /jobs/abc');
  const ev = scrubEvent({
    request: { url: `https://stem-loops.com/s/${TOKEN}`, headers: { referer: `https://stem-loops.com/s/${TOKEN}`, 'next-url': `/s/${TOKEN}` } },
    transaction: `GET /s/${TOKEN}`,
    contexts: { nextjs: { request_path: `/api/s/${TOKEN}/songs/x/chords` } },
  });
  const crumbs = [
    beforeBreadcrumb({ message: `GET https://stem-loops.com/s/${TOKEN}`, data: { url: `/api/s/${TOKEN}/songs/x/chords` } }),
    beforeBreadcrumb({ data: { from: `/s/${TOKEN}`, to: `/s/${TOKEN}/${ITEM(2)}` } }),
  ];
  assert.ok(!JSON.stringify([ev, crumbs]).includes(TOKEN));
});

test('readPlayChords: the file; null when it does not exist; any other fault throws', async () => {
  const { r2, readPlayChords } = await import(graph.url('lib/r2.ts'));
  let next;
  const keys = [];
  r2.send = async (cmd) => { keys.push(cmd.input.Key); return next(); };
  next = () => ({ Body: { transformToString: async () => '{"segments":[]}' }, ContentLength: 15 });
  assert.deepEqual(await readPlayChords('JOB'), { segments: [] });
  assert.deepEqual(keys, ['jobs/JOB/play.chords.json']);
  next = () => { throw Object.assign(new Error('x'), { name: 'NoSuchKey' }); };
  assert.equal(await readPlayChords('JOB'), null);
  next = () => { throw Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); };
  await assert.rejects(readPlayChords('JOB'), /denied/);
  next = () => ({ Body: { transformToString: async () => '{}' }, ContentLength: 3_000_000 });
  await assert.rejects(readPlayChords('JOB'), /too large/);
});

test('copy: no em-dash in the words a person reads, and every control is at least 44px', () => {
  const css = readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8');
  for (const c of ['secondary', 'textLink', 'rowLink']) assert.match(css.match(new RegExp(`\\n\\.${c} \\{([^}]*)\\}`))[1], /min-height: var\(--touch-min\)/, c);
  reset(THREE);
  return render(SetPage, { token: TOKEN }).then((html) => assert.ok(!html.includes('—')));
});

test('a link that opens nothing says so in its own 404, without saying which reason, and offers their own songs and the demo', async () => {
  const NotFound = (await import(graph.url('app/s/[token]/not-found.tsx'))).default;
  const html = renderToStaticMarkup(React.createElement(NotFound));
  assert.match(html, /<h1[^>]*>This link doesn’t open anything<\/h1>/);
  assert.match(html, /It may have been turned off, it may not be complete, or the song was taken out of the set\. Ask the person who sent it for a new link\./);
  // The same place as on a full set, and the one lime action; the demo is the quiet one, and the only one that needs no account.
  assert.match(html, /<a class="primary" href="\/signup\?return_to=%2F%23tool"[^>]*>Start free<\/a><a class="textLink quietLink" href="\/demo\/[a-z-]+"[^>]*>Or try a demo song, no account<\/a><\/div>/);
  assert.doesNotMatch(html, /Only the demo/);
  assert.equal((html.match(/class="primary"/g) ?? []).length, 1);
  assert.ok(!html.includes('—'));
  assert.equal(NotFound.length, 0, 'it is given nothing, so a dead link and one that never existed read the same');
  assert.deepEqual(layout.metadata.robots, { index: false, follow: false });
});

test('Done in a bandmate’s copy with a take-out that fails stays in edit, where the message shows (#1069 R2)', async () => {
  const id = LIST;
  await withDom(async (dom) => {
    const items = [
      { item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' },
      { item_id: ITEM(2), position: 1, source: 'link', title: 'Offline', state: 'ready', job_id: 'j2' },
    ];
    const f = stubFetch((u, init) =>
      u.endsWith('/share') ? [200, { share: null }]
      : init?.method === 'DELETE' ? [500, {}]
      : [200, { list: { id, name: 'Friday gig', is_demo: false, from_share: true, items } }]);
    try {
      await dom.mount(React.createElement(SetListView, { id }));
      await dom.act();
      await dom.act(async () => { dom.find('[data-testid="bandmate-edit"]').click(); });
      await dom.act(async () => { dom.find(`[data-item="${ITEM(1)}"] [data-remove]`).click(); });
      await dom.act(async () => { dom.find('[data-testid="set-edit"]').click(); });
      await dom.act();
      assert.ok(dom.find('[data-testid="set-view"]'), 'still the edit view');
      assert.match(dom.window.document.body.textContent, /could not take that song out/);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('Done tapped twice, or after Undo ran out, while a take-out is slow and then fails: the edit view and its message stay', async () => {
  for (const how of ['two taps on Done', 'the page sent it first']) {
    await withDom(async (dom) => {
      const items = [
        { item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'ready', job_id: 'j1' },
        { item_id: ITEM(2), position: 1, source: 'link', title: 'Offline', state: 'ready', job_id: 'j2' },
      ];
      const f = stubFetch((u) => (u.endsWith('/share') ? [200, { share: null }] : [200, { list: { id: LIST, name: 'Friday gig', is_demo: false, from_share: true, items } }]));
      const quick = globalThis.fetch;
      let fail;
      globalThis.fetch = (u, init) => (init?.method === 'DELETE' ? new Promise((r) => { fail = () => r({ ok: false, status: 500, json: async () => ({}) }); }) : quick(u, init));
      let undoRanOut;
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST, schedule: (fn) => { undoRanOut = fn; return () => {}; } }));
        await dom.act();
        await dom.act(async () => { dom.find('[data-testid="bandmate-edit"]').click(); });
        await dom.act(async () => { dom.find(`[data-item="${ITEM(1)}"] [data-remove]`).click(); });
        const done = () => dom.act(async () => { dom.find('[data-testid="set-edit"]').click(); });
        if (how === 'two taps on Done') await done();
        else await dom.act(async () => { undoRanOut(); });
        await done();
        assert.ok(dom.find('[data-testid="set-view"]'), `${how}: it waits for the answer`);
        await dom.act(async () => { fail(); });
        await dom.act();
        assert.ok(dom.find('[data-testid="set-view"]'), `${how}: still the edit view`);
        assert.match(dom.find('[data-testid="set-notice"]').textContent, /could not take that song out/);
        await done();
        assert.ok(dom.find('[data-testid="bandmate-set"]'), `${how}: the next tap on Done leaves`);
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('the join bar: at the end of the page, not over it, on a phone on its side and at very large text; the set page keeps focus clear of it; overflow-x: clip keeps sticky working (#1069 R2)', () => {
  const css = readFileSync(join(WEB, 'src/components/set-share/SetShare.module.css'), 'utf8');
  assert.match(css, /@media \(max-width: 20em\), \(max-height: 25em\) \{ \.bar \{ position: static; \} \}/);
  assert.match(css, /:global\(html\):has\(\.bar\) \{ scroll-padding-bottom: 140px; \}/);
  assert.match(css, /:has\(\.bar > \.missing\) \{ scroll-padding-bottom: 240px; \}/, 'the taller bar of an earlier joiner');
  // overflow: hidden on html/body would make the page's scroller the body and break sticky.
  const g = readFileSync(join(WEB, 'src/app/globals.css'), 'utf8');
  const rule = g.match(/html,\s*body\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(rule, /overflow-x: hidden;\s*overflow-x: clip;/, 'clip last, hidden only as the fallback');
});

test('a bandmate’s copy reads itself again after "Add 1 song", and keeps the page while it does', async () => {
  const id = LIST;
  const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'expired', job_id: null, chart: true }];
  const more = [...items, { item_id: ITEM(2), position: 1, source: 'link', title: 'Late', state: 'expired', job_id: null, chart: true }];
  await withDom(async (dom) => {
    let posted = false;
    const f = stubFetch((u, init) => {
      if (u.endsWith('/catch-up')) { assert.equal(init?.method, 'POST'); posted = true; return [200, { added: [ITEM(2)] }]; }
      return [200, { list: { id, name: 'Friday gig', is_demo: false, from_share: true, items: posted ? more : items,
        ...(posted ? {} : { new_from_owner: { count: 1, titles: ['Late'], latest: '2026-12-23T10:00:00.000Z' } }) } }];
    });
    try {
      await dom.mount(React.createElement(SetListView, { id }));
      await dom.act();
      await dom.act(async () => { dom.find('[data-testid="catch-up-add"]').click(); for (let i = 0; i < 30; i += 1) await Promise.resolve(); });
      await dom.act();
      assert.equal(dom.find('[data-testid="catch-up-status"]').textContent, 'Added 1 song to the end of your set.');
      assert.equal(dom.window.document.activeElement, dom.find(`[data-item="${ITEM(2)}"] button`));
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

/** A bandmate's copy in the real SetListView; `post` answers the add, `reread` the GET after it. */
async function copyPage(post, reread, check) {
  const items = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'expired', job_id: null, chart: true }];
  const list = { id: LIST, name: 'Friday gig', is_demo: false, from_share: true, items };
  await withDom(async (dom) => {
    let posted = false;
    const f = stubFetch((u) => {
      if (u.endsWith('/catch-up')) { posted = true; return post; }
      return posted ? reread(list) : [200, { list: { ...list, new_from_owner: { count: 1, titles: ['Late'], latest: '2026-12-23T10:00:00.000Z' } } }];
    });
    const $ = (id) => dom.find(`[data-testid="${id}"]`);
    const tap = async (id) => { await dom.act(async () => { $(id).click(); for (let i = 0; i < 30; i += 1) await Promise.resolve(); }); await dom.act(); };
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await tap('catch-up-add');
      await check({ $, tap, active: () => dom.window.document.activeElement, calls: f.calls });
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
}

test('a bandmate’s copy: the song was added but the set can’t be read again: the set stays, and the line says to reload', async () => {
  const failures = {
    offline: () => { throw new TypeError('offline'); },
    'a broken body': () => [200, {}],
    'signed out': () => [401, {}],
    'not found': () => [404, {}],
    'too many requests': () => [429, { message: 'no' }],
    'our fault': (list) => [500, { list: { ...list, items: [] } }],
  };
  for (const [why, reread] of Object.entries(failures)) {
    await copyPage([200, { added: [ITEM(2)] }], reread, async ({ $, tap, active, calls }) => {
      // The share sheet reads once whether a link is on; nothing else is asked twice.
      const share = calls.filter((c) => c.endsWith('/share'));
      assert.deepEqual(share, [`GET ${API}`], why);
      assert.equal(calls.length - share.length, 3, why);
      assert.equal($('bandmate-song')?.textContent.includes('Creep'), true, why);
      assert.equal($('catch-up-status').textContent, 'Added 1 song. Reload the page to see it.', why);
      assert.deepEqual([$('catch-up'), $('catch-up-error')], [null, null], why);
      assert.equal(active(), $('bandmate-title'), why);
      // Editing and coming back mounts the page again: the answered offer does not come back with it.
      await tap('bandmate-edit');
      await tap('set-edit');
      assert.ok($('bandmate-set'), why);
      assert.equal($('catch-up'), null, why);
    });
  }
});

test('a bandmate’s copy: when the songs can’t be added any more, the card goes and the message stays, however the set reads now', async () => {
  const gone = [404, { error_code: 'NOT_FOUND', message: 'These songs can’t be added now.' }];
  for (const reread of [
    (list) => [200, { list }],
    ({ from_share: _shared, ...plain }) => [200, { list: plain }], // the shared set was deleted: an ordinary set
    () => [500, {}],
  ]) {
    await copyPage(gone, reread, async ({ $, active }) => {
      assert.ok($('bandmate-set'));
      assert.equal($('catch-up'), null);
      assert.equal($('catch-up-error').textContent, 'These songs can’t be added now.');
      assert.equal(active(), $('bandmate-title'));
    });
  }
});

test('a bandmate copy with no song to play has no Share; a link that is on is turned off in Edit', async () => {
  const chordsOnly = [{ item_id: ITEM(1), position: 0, source: 'link', title: 'Creep', state: 'expired', job_id: null, chart: true }];
  for (const items of [[], chordsOnly]) {
    await withDom(async (dom) => {
      let on = true;
      const f = stubFetch((u, init) => {
        if (!u.endsWith('/share')) return [200, { list: { id: LIST, name: 'X', is_demo: false, from_share: true, items } }];
        if (init.method === 'DELETE') on = false;
        return [200, { share: on ? { path: `/s/${TOKEN}` } : null }];
      });
      try {
        await dom.mount(React.createElement(SetListView, { id: LIST }));
        await dom.act();
        assert.equal(byId(dom, 'bandmate-share'), null);
        await click(dom, byId(dom, 'bandmate-edit'));
        await click(dom, byId(dom, 'set-share-top'));
        await click(dom, byShare(dom, 'off'));
        await click(dom, byShare(dom, 'confirm'));
        await dom.act();
        await closeShare(dom);
        assert.equal(byId(dom, 'set-share-top'), null);
        assert.equal(dom.window.document.activeElement, byId(dom, 'set-edit'));
      } finally {
        f.restore();
        await dom.unmountAll();
      }
    });
  }
});

test('SetLists.module.css keeps the under-360 px rule for the player’s "Next song" row', () => {
  const css = readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8');
  assert.match(css, /@media \(max-width: 359px\) \{\s*\.nextRow \{ gap: 6px; padding: 0 var\(--space-2\); \}\s*\.nextRow \.nextBtn \{ padding: 0 9px; \}\s*\}/);
});

test('SetLists.module.css dims an answer in the Share sheet that waits for the request', () => {
  const css = readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8');
  assert.match(css, /^\.shareActions > \[aria-disabled='true'\] \{ opacity: 0\.5; cursor: default; \}$/m);
});

test('a first read that answers late never takes back the link "Create link" just made', async () => {
  await withDom(async (dom) => {
    const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
    const real = globalThis.fetch;
    let answerRead;
    globalThis.fetch = (url, init = {}) => {
      if ((init.method ?? 'GET') === 'GET') return new Promise((res) => { answerRead = () => res({ ok: true, status: 200, json: async () => ({ share: null }) }); });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ share: { path: `/s/${TOKEN}` } }) });
    };
    try {
      await dom.mount(openShare({ hasSongs: true }));
      await dom.act(async () => { await new Promise((r) => setTimeout(r, SHARE_REPEAT_GUARD_MS + 50)); });
      await click(dom, byShare(dom, 'share'));
      await dom.act();
      assert.ok(byShare(dom, 'copy'), 'the link shows');
      await dom.act(async () => { answerRead(); });
      await dom.act();
      assert.ok(byShare(dom, 'copy'), 'the late read did not bring "Create link" back');
      assert.equal(byShare(dom, 'share'), null);
    } finally {
      if (had) globalThis.fetch = real; else delete globalThis.fetch;
      await dom.unmountAll();
    }
  });
});

test('on a bandmate’s copy Done closes a song’s Up and Down: Edit again starts without them', async () => {
  await withDom(async (dom) => {
    const items = [1, 2].map((n) => ({ item_id: ITEM(n), position: n - 1, source: 'link', title: `Song ${n}`, state: 'ready', job_id: `j${n}` }));
    const f = stubFetch((u) => [200, u.endsWith('/share') ? { share: null } : { list: { id: LIST, name: 'X', is_demo: false, from_share: true, items } }]);
    try {
      await dom.mount(React.createElement(SetListView, { id: LIST }));
      await dom.act();
      await click(dom, byId(dom, 'bandmate-edit'));
      await click(dom, dom.find('[data-move-toggle]'));
      assert.equal(dom.findAll('[data-move]').length, 2);
      await click(dom, byId(dom, 'set-edit'));
      await dom.act();
      await click(dom, byId(dom, 'bandmate-edit'));
      assert.ok(dom.find('[data-move-toggle]'));
      assert.equal(dom.findAll('[data-move]').length, 0);
    } finally {
      f.restore();
      await dom.unmountAll();
    }
  });
});

test('every sheet is closed by "Close" in words; "Done" is only the button that ends adding songs or editing', () => {
  const src = (f) => readFileSync(join(WEB, 'src/components', f), 'utf8');
  for (const f of ['setlists/ShareSet.tsx', 'setlists/AddToSetList.tsx', 'play/ChordShapeSheet.tsx', 'play/MixSheet.tsx', 'play/SpeedSheet.tsx', 'play/PartSheet.tsx', 'play/PlayerScreen.tsx']) {
    assert.match(src(f), /\n\s*Close\n|>Close</, `${f}: no Close`);
    assert.doesNotMatch(src(f), /\n\s*Done\n|>Done<|\n\s*×\n|>×</, `${f}: another word or a × closes it`);
  }
  assert.match(src('setlists/ShareSet.tsx'), /\n\s*Turn off link\n/);
  assert.doesNotMatch(src('setlists/ShareSet.tsx'), /\n\s*Turn off\n/);
});
