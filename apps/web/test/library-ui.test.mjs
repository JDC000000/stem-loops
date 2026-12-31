// The song library page (/history; Phase B, B1): the REAL page and LibraryList from the module
// graph in happy-dom, GET /api/library stubbed. Layout and paint are out of reach here (no layout
// engine): the 390x844 / 360x800 screens are in docs/design/screens-2026-11-22/b1-library/, and
// packages/web-browser-gate/journeys/j11-library.mjs measures them in real Chromium.
//
// AC 9:  an expired row: title 16 px, "BPM · key" 13 px, "Audio expired", Re-make with the copy
//        "Make it again", its cost beside it (one tap -> the job page), no amber, no lime.
// AC 10: search (title; artist for demo rows only), sort control (Recent / A–Z; design audit #11 dropped Newest).
// AC 11: Remove asks first, then deletes the entry (DELETE /api/library/:entryId).
// Q3:    an upload offers "Upload again", never Re-make.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';

/** A Supabase session cookie. Without one the page shows signed out and makes no request (QA-04, #555). */
const SESSION_COOKIE = 'sb-test-auth-token=x';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

/** Ids the page dropped from this browser's own history. */
globalThis.__forgotten = [];
const graph = buildModuleGraph({
  name: 'library-ui',
  entries: ['app/history/page.tsx'],
  overrides: { 'lib/history.ts': 'export const getHistoryEntries = () => globalThis.__browserSongs ?? []; export const removeFromHistory = (id) => { globalThis.__forgotten.push(id); };' },
});
const React = (await import('react')).default;
/** One song this browser made (anonymous history), while `body` runs: a signed-out library that is not empty. */
async function withBrowserSong(body) {
  globalThis.__browserSongs = [{ id: 'cccccccc-0000-4000-8000-000000000001', at: Date.now() }];
  try {
    return await body();
  } finally {
    delete globalThis.__browserSongs;
  }
}
const HistoryPage = (await import(graph.url('app/history/page.tsx'))).default;
const { DELETE_REPEAT_GUARD_MS } = await import(graph.url('components/library/LibraryList.tsx'));
// The confirm sheet ignores presses just after it opens (a double tap on the bin): let that time go by.
let skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;
const pastGuard = () => { skipped += DELETE_REPEAT_GUARD_MS + 50; };

const NOW = Date.now();
const D = 24 * 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const LINK = '22222222-0000-4000-8000-0000000000e1';
const LINK2 = '22222222-0000-4000-8000-0000000000e3';
const UPLOAD = '22222222-0000-4000-8000-0000000000e2';
const LIVE = 'aaaaaaaa-0000-4000-8000-000000000001';
const NEWJOB = 'bbbbbbbb-0000-4000-8000-000000000009';

const LIBRARY = {
  songs: [
    { id: LIVE, title: 'Offline cover', youtube_url: 'https://youtu.be/aaaaaaaaaaa', video_id: null, bpm: 95, musical_key: 'G major', status: 'done', created_at: iso(NOW - D / 2), expires_at: iso(NOW + D / 2), is_demo: false },
  ],
  entries: [
    { entry_id: LINK, state: 'expired', input_kind: 'youtube', youtube_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', original_filename: null, title: 'Never Gonna', video_id: 'dQw4w9WgXcQ', bpm: 113.2, musical_key: 'A major', created_at: iso(NOW - 3 * D) },
    { entry_id: UPLOAD, state: 'expired', input_kind: 'upload', youtube_url: null, original_filename: 'band take.wav', title: 'band take', video_id: null, bpm: null, musical_key: null, created_at: iso(NOW - 4 * D) },
  ],
  truncated: false,
};
/** Eight songs: search and sort are shown from here up (LibraryList TOOLS_FROM_SONGS). */
const LIBRARY_8 = {
  ...LIBRARY,
  entries: [...LIBRARY.entries, ...['Echo', 'Delta', 'Charlie', 'Bravo', 'Alpha'].map((title, i) => ({
    ...LIBRARY.entries[0], entry_id: `33333333-0000-4000-8000-00000000000${i}`, title, video_id: null, created_at: iso(NOW - (5 + i) * D),
  }))],
};

function stubFetch(handler) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}
function stubAssign(dom) {
  const went = [];
  const loc = dom.window.location;
  const real = loc.assign;
  loc.assign = (u) => went.push(u);
  return { went, restore: () => { loc.assign = real; } };
}
async function mountPage(dom) {
  dom.window.document.cookie = SESSION_COOKIE; // signed in: QA-04 (#555) reads only with a session cookie
  await dom.mount(React.createElement(HistoryPage));
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
  await dom.act();
}
const entryRow = (dom, id) => dom.find(`[data-testid="library-entry"][data-entry="${id}"]`);

test('AC 9: an expired link row shows title (16 px), BPM · key (13 px), "Audio expired" and the Re-make copy', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY]);
    try {
      await mountPage(dom);
      const row = entryRow(dom, LINK);
      assert.ok(row, 'the expired song is listed');
      const title = row.querySelector('[data-testid="song-title"]');
      assert.equal(title.textContent, 'Never Gonna');
      assert.equal(title.style.fontSize, '16px');
      const meta = row.querySelector('[data-testid="song-meta"]');
      assert.equal(meta.textContent, '113 BPM · A major');
      assert.equal(meta.parentElement.style.fontSize, '13px');
      assert.equal(row.querySelector('[data-testid="song-status"]').textContent, 'Audio expired');
      assert.ok(meta.compareDocumentPosition(row.querySelector('[data-testid="song-status"]')) & 4, 'the same order as every row: artist, speed and key, then how it stands');
      const btn = row.querySelector('[data-testid="library-remake"]');
      assert.equal(btn.textContent, 'Make it again');
      // The same words as an expired song in a set, the cost beside the button.
      const cost = row.querySelector('[data-testid="library-remake-cost"]');
      assert.equal(cost.textContent, 'Uses 1 of your monthly songs');
      assert.equal(btn.getAttribute('aria-describedby'), cost.id);
      // Several expired rows: each button says which song it is for.
      assert.match(btn.getAttribute('aria-label'), /^Make it again: .*Never Gonna/);
      assert.match(row.querySelector('[data-testid="library-remove"]').getAttribute('aria-label'), /^Remove: .*Never Gonna/);
      assert.equal(row.querySelector('.jp-chip'), null, 'plain words, no pill');
      assert.equal(btn.style.minHeight, '44px');
      assert.equal(row.querySelector('a[href^="/jobs/"]') === null, true, 'an expired row does not link to a job (it has none)');
      // A live row next to it keeps its job link and shows BPM · key too.
      const live = dom.find(`a[href="/jobs/${LIVE}"]`);
      assert.equal(live.querySelector('[data-testid="song-meta"]').textContent, '95 BPM · G major');
    } finally {
      f.restore();
    }
  });
});

test('every library row has a tile, with a picture or without: live, expired, upload', async () => {
  await withDom(async (dom) => {
    // The live song is an upload too: no link, so no picture.
    const live = { ...LIBRARY.songs[0], youtube_url: null, original_filename: 'take-5.mp3' };
    const f = stubFetch(() => [200, { ...LIBRARY, songs: [live] }]);
    try {
      await mountPage(dom);
      const tile = (row) => [...row.querySelectorAll('[data-testid="song-thumb"], [data-testid="song-thumb-placeholder"]')].map((t) => [t.dataset.testid, t.style.width, t.style.height]);
      const none = [['song-thumb-placeholder', '64px', '36px']];
      assert.deepEqual(tile(dom.find(`a[href="/jobs/${LIVE}"]`)), none, 'a live song without a picture');
      assert.deepEqual(tile(entryRow(dom, UPLOAD)), none, 'an expired upload');
      assert.deepEqual(tile(entryRow(dom, LINK)), [['song-thumb', '64px', '36px']], 'control: an expired song with its picture');
      const rows = dom.findAll('li').filter((li) => li.querySelector('[data-testid="song-title"]'));
      assert.ok(rows.length >= 3);
      for (const li of rows) assert.equal(tile(li).length, 1, li.textContent);
    } finally {
      f.restore();
    }
  });
});

test('AC 9: Re-make is ONE tap to the job page (POST /api/library/remake with the entry id)', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (url === '/api/library/remake' ? [201, { id: NEWJOB, status: 'queued' }] : [200, LIBRARY]));
    const nav = stubAssign(dom);
    try {
      await mountPage(dom);
      await dom.act(() => entryRow(dom, LINK).querySelector('[data-testid="library-remake"]').click());
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      const post = f.calls.find((c) => c.url === '/api/library/remake');
      assert.deepEqual(post, { url: '/api/library/remake', method: 'POST', body: { entry_id: LINK } });
      assert.deepEqual(nav.went, [`/jobs/${NEWJOB}`]);
    } finally {
      nav.restore();
      f.restore();
    }
  });
});

test('AC 5 (UI): a refused Re-make (at quota) shows the route\'s message on the row and stays put', async () => {
  const MSG = "You've used this month's free songs.";
  await withDom(async (dom) => {
    const f = stubFetch((url) => (url === '/api/library/remake' ? [402, { code: 'quota_exceeded', message: MSG }] : [200, LIBRARY]));
    const nav = stubAssign(dom);
    try {
      await mountPage(dom);
      await dom.act(() => entryRow(dom, LINK).querySelector('[data-testid="library-remake"]').click());
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal(entryRow(dom, LINK).querySelector('[data-testid="library-remake-error"]').textContent, MSG);
      assert.deepEqual(nav.went, []);
      assert.equal(entryRow(dom, LINK).querySelector('[data-testid="library-remake"]').disabled, false, 'can try again');
    } finally {
      nav.restore();
      f.restore();
    }
  });
});

/** The page with a second expired link song; each Re-make answers only when `answer(i, status, body)` is called. */
async function withHeldRemakes(run) {
  await withDom(async (dom) => {
    const two = { ...LIBRARY, entries: [...LIBRARY.entries, { ...LIBRARY.entries[0], entry_id: LINK2, title: 'Second song' }] };
    const f = stubFetch(() => [200, two]);
    const stubbed = globalThis.fetch;
    const held = [];
    globalThis.fetch = (url, init) =>
      String(url) === '/api/library/remake' ? new Promise((r) => held.push(r)) : stubbed(url, init);
    const nav = stubAssign(dom);
    const button = (id) => entryRow(dom, id).querySelector('[data-testid="library-remake"]');
    // The test page never navigates by itself: a link tap is only seen, as the browser would before it leaves.
    dom.window.document.addEventListener('click', (e) => e.preventDefault());
    try {
      await mountPage(dom);
      await run({
        dom, nav, held, button,
        unmount: () => dom.unmountAll(),
        tap: (el, init = {}) => dom.act(() => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }))),
        pageshow: (persisted) => dom.act(() => {
          const e = new dom.window.Event('pageshow');
          Object.defineProperty(e, 'persisted', { value: persisted });
          dom.window.dispatchEvent(e);
        }),
        answer: (i, status, body) => dom.act(async () => {
          held[i]({ ok: status < 300, status, json: async () => body });
          await new Promise((r) => setTimeout(r, 0));
        }),
      });
    } finally {
      nav.restore();
      f.restore();
    }
  });
}

test('#1039 H33: Re-make, then another song opened before the answer: the answer opens nothing and nothing stays busy', async () => {
  await withHeldRemakes(async ({ dom, nav, button, tap, answer }) => {
    await tap(button(LINK));
    assert.equal(button(LINK2).disabled, true, 'one Re-make at a time');
    await tap(dom.find(`a[href="/jobs/${LIVE}"]`));
    assert.equal(button(LINK2).disabled, false);
    assert.equal(button(LINK).getAttribute('aria-busy'), null);
    await answer(0, 201, { id: NEWJOB });
    assert.deepEqual(nav.went, [], 'the first song does not take over from the one just opened');
  });
});

test('#1039 H33: Re-make, then a way out that is not a song (set lists, a demo set): the answer opens nothing', async () => {
  for (const out of ['[data-testid="tab-sets"]', 'button[data-demo-set]']) {
    await withHeldRemakes(async ({ dom, nav, button, tap, answer }) => {
      await tap(button(LINK));
      await tap(dom.find(out));
      assert.equal(button(LINK).getAttribute('aria-busy'), null, out);
      await answer(0, 201, { id: NEWJOB });
      assert.deepEqual(nav.went.filter((u) => u === `/jobs/${NEWJOB}`), [], out);
    });
  }
});

test('#1039 H33: a song opened in a new tab or window leaves the Re-make on this page alone', async () => {
  for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    await withHeldRemakes(async ({ dom, nav, button, tap, answer }) => {
      await tap(button(LINK));
      await tap(dom.find(`a[href="/jobs/${LIVE}"]`), { [key]: true });
      assert.equal(button(LINK).getAttribute('aria-busy'), 'true', key);
      await answer(0, 201, { id: NEWJOB });
      assert.deepEqual(nav.went, [`/jobs/${NEWJOB}`], key);
    });
  }
});

test('#1039 H33: Back to the library after a Re-make (bfcache): the other song starts clean and opens itself', async () => {
  await withHeldRemakes(async ({ nav, button, tap, pageshow, answer }) => {
    await tap(button(LINK));
    await answer(0, 201, { id: NEWJOB });
    await pageshow(false);
    assert.equal(button(LINK2).disabled, true, 'an ordinary load is not a way back');
    await pageshow(true);
    assert.equal(button(LINK2).disabled, false);
    await tap(button(LINK2));
    await answer(1, 201, { id: 'second-job' });
    assert.deepEqual(nav.went, [`/jobs/${NEWJOB}`, '/jobs/second-job']);
  });
});

test('#1039 H33: Back with a Re-make still in flight: its late answer opens nothing, shows no error, and leaves the next one busy', async () => {
  for (const [status, body] of [[201, { id: NEWJOB }], [402, { message: 'No songs left.' }]]) {
    await withHeldRemakes(async ({ dom, nav, button, tap, pageshow, answer }) => {
      await tap(button(LINK));
      await pageshow(true);
      await tap(button(LINK2));
      await answer(0, status, body);
      assert.deepEqual(nav.went, []);
      assert.equal(dom.find('[data-testid="library-remake-error"]') === null, true);
      assert.equal(button(LINK2).getAttribute('aria-busy'), 'true', 'the second song is still being made');
    });
  }
});

test('H43: Re-make, then the browser’s Back takes the library away: the late answer does not jump to the song', async () => {
  await withHeldRemakes(async ({ nav, button, tap, unmount, answer }) => {
    await tap(button(LINK));
    await unmount();
    await answer(0, 201, { id: NEWJOB });
    assert.deepEqual(nav.went, []);
  });
});

test('Q3: an expired upload offers "Upload again" (home), never Re-make', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY]);
    try {
      await mountPage(dom);
      const row = entryRow(dom, UPLOAD);
      // #352: compare `=== null`, not the node itself: a failing assert.equal on a DOM node OOMs while printing it.
      assert.equal(row.querySelector('[data-testid="library-remake"]') === null, true, 'an upload offers no Re-make');
      const again = row.querySelector('[data-testid="library-upload-again"]');
      assert.equal(again.textContent, 'Upload again');
      assert.match(again.getAttribute('aria-label'), /^Upload again: .+/);
      assert.equal(again.getAttribute('href'), '/');
    } finally {
      f.restore();
    }
  });
});

test('AC 11: Remove asks first; confirming deletes the entry and the row goes', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [200, { ok: true }] : [200, LIBRARY]));
    try {
      await mountPage(dom);
      await dom.act(() => entryRow(dom, LINK).querySelector('[data-testid="library-remove"]').click());
      const sheet = dom.find('[data-testid="library-remove-sheet"]');
      assert.match(sheet.textContent, /Remove “Never Gonna” from your library\?/);
      assert.match(sheet.textContent, /Its link, title, BPM and key are deleted\./);
      assert.equal(f.calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing deleted before the confirm');
      pastGuard();
      await dom.act(() => dom.find('[data-testid="library-remove-confirm"]').click());
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      assert.deepEqual(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.url), [`/api/library/${LINK}`]);
      assert.equal(entryRow(dom, LINK), null, 'the row is gone');
      assert.ok(entryRow(dom, UPLOAD), 'the other row stays');
    } finally {
      f.restore();
    }
  });
});

const liveRow = (dom) => dom.find(`a[href="/jobs/${LIVE}"]`);
const bin = (dom) => dom.find('[data-testid="library-delete"]');
async function openDelete(dom) {
  await mountPage(dom);
  await dom.act(() => bin(dom).click());
  return dom.find('[data-testid="library-remove-sheet"]');
}
const confirmDelete = async (dom) => {
  pastGuard();
  await dom.act(() => dom.find('[data-testid="library-remove-confirm"]').click());
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
};
const deletes = (f) => f.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);

test('Delete song: asks first and says what goes; confirming deletes the song, its row and what this device kept', async () => {
  await withDom(async (dom) => {
    globalThis.__forgotten.length = 0;
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [200, { ok: true }] : [200, LIBRARY]));
    try {
      const sheet = await openDelete(dom);
      assert.equal(bin(dom).getAttribute('aria-label'), 'Delete song: Offline cover');
      assert.equal(bin(dom).closest('a'), null, 'beside the link, not inside it');
      assert.match(sheet.textContent, /Delete “Offline cover”\?/);
      assert.match(sheet.textContent, /Its files are deleted, and it stops playing in your sets and in sets you shared\. You don’t get the monthly song back\. This can’t be undone\./);
      assert.equal(dom.find('[data-testid="library-remove-confirm"]').textContent, 'Delete song');
      assert.deepEqual(deletes(f), [], 'nothing deleted before the confirm');
      await confirmDelete(dom);
      assert.deepEqual(deletes(f), [`/api/library/songs/${LIVE}`]);
      assert.equal(liveRow(dom), null, 'the row is gone');
      assert.ok(entryRow(dom, LINK) && entryRow(dom, UPLOAD), 'the other rows stay');
      assert.equal(dom.find('[data-testid="library-removed-note"]').textContent, 'Deleted “Offline cover”.');
      assert.deepEqual(globalThis.__forgotten, [LIVE], 'or it would come back as a bare row of this browser');
    } finally {
      f.restore();
    }
  });
});

test('Delete song: a refusal keeps the song and says why; "Keep it" sends nothing; already gone counts as deleted', async () => {
  for (const [status, body, gone] of [
    [409, { message: 'Loops are being made from this song. Try again in a few minutes.' }, false],
    [500, {}, false],
    [404, {}, false], // not our answer: some page's 404
    [404, { error_code: 'NOT_FOUND', message: 'That song is not in your library.' }, true],
  ]) {
    await withDom(async (dom) => {
      globalThis.__forgotten.length = 0;
      const f = stubFetch((url, init) => (init.method === 'DELETE' ? [status, body] : [200, LIBRARY]));
      try {
        const sheet = await openDelete(dom);
        await confirmDelete(dom);
        assert.equal(liveRow(dom) === null, gone, String(status));
        if (!gone) {
          assert.equal(sheet.querySelector('[role="alert"]').textContent, body.message ?? 'We could not delete that song. Please try again.');
          assert.deepEqual(globalThis.__forgotten, []);
        }
      } finally {
        f.restore();
      }
    });
  }
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY]);
    try {
      const sheet = await openDelete(dom);
      pastGuard();
      await dom.act(() => [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Keep it').click());
      assert.deepEqual(deletes(f), []);
      assert.ok(liveRow(dom));
    } finally {
      f.restore();
    }
  });
});

test('Delete song: two taps on the confirm send one request, and the sheet stays until the answer', async () => {
  await withDom(async (dom) => {
    let answer;
    const f = stubFetch(() => [200, LIBRARY]);
    const base = globalThis.fetch;
    globalThis.fetch = (url, init) => (init?.method === 'DELETE' ? (base(url, init), new Promise((r) => { answer = () => r({ ok: true, status: 200, json: async () => ({}) }); })) : base(url, init));
    try {
      const sheet = await openDelete(dom);
      const yes = dom.find('[data-testid="library-remove-confirm"]');
      pastGuard();
      await dom.act(() => yes.click());
      await dom.act(() => yes.click());
      assert.equal(yes.textContent, 'Deleting…');
      await dom.act(() => [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Keep it').click());
      assert.ok(dom.find('[data-testid="library-remove-confirm"]'), 'still open');
      assert.equal(deletes(f).length, 1);
      await dom.act(() => answer());
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal(liveRow(dom), null);
    } finally {
      f.restore();
    }
  });
});

test('Delete song: on a song that plays or didn\'t finish; not on a demo or one in the making', async () => {
  await withDom(async (dom) => {
    const one = LIBRARY.songs[0];
    const songs = [{ ...one, status: 'failed' }, { ...one, id: NEWJOB, status: 'separating' }, { ...one, id: LINK2, is_demo: true }];
    const f = stubFetch(() => [200, { ...LIBRARY, songs }]);
    try {
      await mountPage(dom);
      assert.equal(dom.window.document.querySelectorAll('a.jp-row[data-source="library"]').length, 3);
      const bins = dom.findAll('[data-testid="library-delete"]');
      assert.deepEqual(bins.map((b) => b.closest('li').querySelector('a').getAttribute('data-state')), ['failed']);
    } finally {
      f.restore();
    }
  });
});

test('AC 10: search narrows the list; no match says so', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY_8]);
    try {
      await mountPage(dom);
      const box = dom.find('[data-testid="library-search"]');
      // R2 (#609, A5): the box is enabled and editable; typing filters (below).
      assert.equal(box.disabled, false, 'the search box is disabled');
      assert.equal(box.readOnly, false, 'the search box is read-only');
      assert.equal(box.getAttribute('aria-disabled'), null);
      await dom.act(() => setNativeValue(box, 'never'));
      const titles = () => [...dom.window.document.querySelectorAll('[data-testid="song-title"]')].map((t) => t.textContent);
      assert.deepEqual(titles(), ['Never Gonna']);
      await dom.act(() => setNativeValue(box, 'zzz'));
      assert.deepEqual(titles(), []);
      assert.match(dom.find('[data-testid="library-no-match"]').textContent, /No songs match “zzz”/);
    } finally {
      f.restore();
    }
  });
});

// 26B fix round (#609, d4): the note must not be hidden in the DOM. Neither it nor any ancestor
// may carry `hidden`, `aria-hidden="true"` or an inline `display:none` / `visibility:hidden`.
function assertShown(el, what) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    const tag = n.tagName.toLowerCase();
    assert.equal(n.hidden, false, `${what}: <${tag}> is hidden`);
    assert.notEqual(n.getAttribute('aria-hidden'), 'true', `${what}: <${tag}> is aria-hidden`);
    assert.notEqual(n.style.display, 'none', `${what}: <${tag}> is display:none`);
    assert.notEqual(n.style.visibility, 'hidden', `${what}: <${tag}> is visibility:hidden`);
  }
}

// Design audit 2026-11-30, #1 and #11: the header is one line, and the search has no visible
// label; the placeholder says it and aria-label keeps its accessible name.
test('audit #1 #11: one-line retention note; search box named "Search your songs" with no visible label', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY_8]);
    try {
      await mountPage(dom);
      const note = dom.find('[data-testid="history-retention-note"]');
      assert.equal(note.textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
      assertShown(note, 'signed-in /history note');
      assertNoteUnderList(dom);
      const tools = dom.find('[data-testid="library-tools"]');
      const box = dom.find('[data-testid="library-search"]');
      // UI audit round 5: the only <label> in the tools wraps the sort menu (its text is sr-only);
      // the search box still has none.
      assert.deepEqual([...tools.querySelectorAll('label')].map((l) => l.dataset.testid), ['library-sort'], 'no <label> but the sort menu\'s');
      assert.equal(box.closest('label'), null, 'no visible <label> for the search box');
      assert.equal(box.id ? tools.querySelector(`label[for="${box.id}"]`) : null, null, 'no <label for> the search box');
      assert.doesNotMatch(tools.textContent, /Search your songs/, 'the label text is not shown as text');
      // The search box shows a magnifier icon (a background image, so it adds no text). Its style
      // is the kit's .search class (PageKit.module.css; happy-dom applies no CSS modules), so this
      // reads the source: one .search rule with the data: URL icon at 14px, and no inline style.
      assert.equal(box.getAttribute('style'), null, 'the search box has no inline style (it is kit.search)');
      const kitCss = read('src/components/ui/PageKit.module.css');
      const search = kitCss.match(/\n\.search \{([^}]*)\}/g);
      assert.equal(search?.length, 1, 'one .search rule');
      assert.match(search[0], /background-image: url\("data:image\/svg\+xml,/);
      assert.match(search[0], /background-position: 14px 50%;/);
      assert.match(search[0], /font-size: 16px;/, '16px: iOS does not zoom the page on focus');
      assert.match(read('src/components/library/SongRemoval.tsx'), /className=\{kit\.search\}/);
      assert.equal(box.getAttribute('aria-label'), 'Search your songs');
      assert.equal(box.getAttribute('placeholder'), 'Search your songs');
      assert.equal(box.getAttribute('type'), 'search');
    } finally {
      f.restore();
    }
  });
});

// A signed-out visitor (401) reads what a new song would get: 7 days on Free, as /loops and Pricing
// say. After a failed read (5xx, or the fetch throwing) nothing is said: the viewer may be paying.
for (const [name, handler] of [
  ['signed out (401)', () => [401, { error: 'AUTH_REQUIRED' }]],
  ['library unreadable (500)', () => [500, {}]],
  ['fetch throws', () => { throw new Error('offline'); }],
]) {
  test(`retention note: ${name}`, async () => {
    await withDom(async (dom) => {
      const f = stubFetch(handler);
      try {
        await withBrowserSong(() => mountPage(dom));
        const note = dom.find('[data-testid="history-retention-note"]');
        assert.doesNotMatch(dom.window.document.body.textContent, /24 hours|re-?make any/i);
        if (name === 'signed out (401)') {
          assert.equal(note.textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
          assertShown(note, 'signed-out /history note');
        } else {
          assert.equal(note, null, 'silent after a failed read');
        }
      } finally {
        f.restore();
      }
    });
  });
}

// R2 (#609, O3): a slow session. While GET /api/library is still pending, the page has not
// learned the visitor is signed in, so it never shows the signed-in note. PR-20 (28C, #925 F4):
// while it is pending the page shows NO note (it showed the signed-out one, which a signed-in
// viewer then saw replaced); once a 200 arrives (and the plan read answers) the signed-in one.
test('R2 #609 / PR-20: while the library read is pending there is no note (never the signed-in one); after a 200, the Free note', async () => {
  await withDom(async (dom) => {
    const real = globalThis.fetch;
    let answer;
    const pending = new Promise((r) => { answer = r; });
    globalThis.fetch = () => pending;
    try {
      await mountPage(dom);
      const note = () => dom.find('[data-testid="history-retention-note"]');
      assert.equal(note(), null, 'pending: a retention note was shown before the read finished');
      assert.doesNotMatch(dom.window.document.body.textContent, /Download what you want to keep/);
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      assert.equal(note(), null, 'still pending: a note appeared');
      await dom.act(async () => {
        answer({ ok: true, status: 200, json: async () => LIBRARY });
        await pending;
      });
      await dom.act(() => new Promise((r) => setTimeout(r, 0)));
      await dom.act();
      // Both reads got LIBRARY: the plan read has no plan_code (failed) -> the Free note.
      assert.equal(note().textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
    } finally {
      globalThis.fetch = real;
    }
  });
});

// 27C S3 (Jon 2026-12-13): the REAL page reads GET /api/entitlements. Free keeps today's note
// exactly; Pro and Studio see no retention note at all; an unknown plan (failed or odd read)
// keeps the Free note. The signed-out note is untouched.
const FREE_NOTE = 'On Free, audio is deleted after 7 days. Download what you want to keep.';
const byUrl = (ent) => (url) => (url === '/api/entitlements' ? (typeof ent === 'function' ? ent() : ent) : [200, LIBRARY]);
for (const [name, ent, want] of [
  ['free', [200, { plan_code: 'free' }], FREE_NOTE],
  ['pro', [200, { plan_code: 'pro' }], null],
  ['studio', [200, { plan_code: 'studio' }], null],
  ['entitlements 503', [503, { error: 'Entitlements unavailable.' }], FREE_NOTE],
  ['entitlements 503 carrying a paid plan_code', [503, { plan_code: 'pro' }], FREE_NOTE],
  ['entitlements 200 without plan_code', [200, {}], FREE_NOTE],
  ['entitlements unexpected plan code', [200, { plan_code: 'enterprise' }], FREE_NOTE],
  ['entitlements fetch throws', () => { throw new Error('offline'); }, FREE_NOTE],
]) {
  test(`27C S3: signed in, ${name} -> ${want === null ? 'no retention note' : 'the Free note'}`, async () => {
    await withDom(async (dom) => {
      const f = stubFetch(byUrl(ent));
      try {
        await mountPage(dom);
        assert.ok(f.calls.some((c) => c.url === '/api/entitlements'), 'the page reads the effective plan');
        assert.equal(dom.find('h1').textContent, 'Song library');
        const note = dom.find('[data-testid="history-retention-note"]');
        if (want === null) {
          assert.equal(note, null, 'a paid viewer gets no retention note element');
          assert.doesNotMatch(dom.window.document.body.textContent, /deleted after (24 hours|7 days)/);
        } else {
          assert.equal(note.textContent, want);
          assertShown(note, 'signed-in Free /history note');
        }
      } finally {
        f.restore();
      }
    });
  });
}
test('27C S3: signed out (401) with a paid plan answer still shows the Free note', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url) => (url === '/api/entitlements' ? [200, { plan_code: 'studio' }] : [401, { error: 'AUTH_REQUIRED' }]));
    try {
      await withBrowserSong(() => mountPage(dom));
      assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
    } finally {
      f.restore();
    }
  });
});
// PR-20 (28C, #925 F4; Jon 2026-12-14 "pending -> hidden"; replaces the 27C S3 R1 rule
// "loading -> Free note"): while EITHER read is pending there is no retention note at all, so a
// paid viewer never sees one appear and vanish. The library rows are not held for the plan.
// `watchNotes` records, from before the first render, every note text that was ever in the DOM
// and every distinct run of elements above the first library row (the row's vertical position
// in a DOM without layout): exact sets.
const NOT_JSON = Symbol('not json');
const answer = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => { if (body === NOT_JSON) throw new SyntaxError('Unexpected token <'); return body; },
});
const FREE = [200, { plan_code: 'free' }];
const PRO = [200, { plan_code: 'pro' }];
const STUDIO = [200, { plan_code: 'studio' }];
const ENT_503 = [503, { error: 'Entitlements unavailable.' }];
const THROWS = 'throws';
// LibraryList's (empty) removed-note live region sits above its <ul>; three songs show no search or sort.
const TOOLS = 'select-bar';
/** UI audit round 3: the retention note is a footnote after the song list, never above the rows. */
function assertNoteUnderList(dom) {
  const main = dom.find('main');
  const kids = [...main.children];
  const li = dom.find('main ul:not([data-demo-sets]) > li');
  const note = dom.find('[data-testid="history-retention-note"]');
  // Not vacuous: a missing row or note fails here (findIndex/indexOf would give -1 and pass).
  assert.ok(li, 'the song list has a row');
  assert.ok(note && kids.includes(note), 'the retention note is a child of <main>');
  const listAt = kids.findIndex((c) => c.contains(li));
  assert.ok(listAt >= 0 && kids.indexOf(note) > listAt, 'the retention note sits under the list');
  // Directly under it: above the demo sets (four tall cards), so a Free viewer sees the 24 h warning.
  const demo = dom.find('[data-testid="demo-sets"]');
  assert.ok(demo, 'the demo sets are on the page');
  assert.ok(kids.indexOf(note) < kids.findIndex((c) => c.contains(demo)), 'the retention note sits above the demo sets');
}
function watchNotes(dom) {
  const doc = dom.window.document;
  const seen = { notes: [], above: [] };
  const sample = () => {
    const n = doc.querySelector('[data-testid="history-retention-note"]');
    if (n && !seen.notes.includes(n.textContent)) seen.notes.push(n.textContent);
    const li = doc.querySelector('main ul:not([data-demo-sets]) > li');
    const main = doc.querySelector('main');
    if (li && main) {
      const kids = [...main.children];
      const shape = kids.slice(0, kids.findIndex((c) => c.contains(li)))
        .map((c) => c.getAttribute('data-testid') ?? c.querySelector('[data-testid]')?.getAttribute('data-testid') ?? c.tagName.toLowerCase())
        .join(' > ');
      if (seen.above[seen.above.length - 1] !== shape) seen.above.push(shape);
    }
  };
  const mo = new dom.window.MutationObserver(sample);
  mo.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true });
  return { seen, sample, stop: () => mo.disconnect() };
}
/** Mounts /history with GET /api/entitlements answering `ent` and the read named `slow` held. */
async function mountHeld(dom, { ent, slow }) {
  const real = globalThis.fetch;
  let release;
  const held = new Promise((r) => { release = r; });
  const asked = [];
  globalThis.fetch = (url, init = {}) => {
    asked.push(`${init.method ?? 'GET'} ${url}`);
    const isEnt = String(url) === '/api/entitlements';
    const out = () => {
      if (isEnt && ent === THROWS) throw new Error('offline');
      return isEnt ? answer(ent[0], ent[1]) : answer(200, LIBRARY);
    };
    return String(url) === slow ? held.then(out) : Promise.resolve().then(out);
  };
  const w = watchNotes(dom);
  dom.window.document.cookie = SESSION_COOKIE;
  await dom.mount(React.createElement(HistoryPage));
  w.sample();
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
  await dom.act();
  w.sample();
  const note = () => dom.find('[data-testid="history-retention-note"]');
  const pendingNote = note();
  const pendingRows = dom.findAll('main ul:not([data-demo-sets]) > li').length;
  await dom.act(async () => { release(); await held.catch(() => {}); });
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
  await dom.act();
  w.sample();
  w.stop();
  globalThis.fetch = real;
  return { seen: w.seen, asked: asked.sort(), pendingNote, pendingRows, note };
}
for (const slow of ['/api/entitlements', '/api/library']) {
  for (const [name, ent, want] of [
    ['pro', PRO, []], ['studio', STUDIO, []], ['free', FREE, [FREE_NOTE]],
    ['entitlements 503', ENT_503, [FREE_NOTE]], ['entitlements fetch throws', THROWS, [FREE_NOTE]],
    // R1 fable (#971): every other way the plan read can fail or carry a near-paid value -> the Free note.
    ['entitlements 200 that is not JSON', [200, NOT_JSON], [FREE_NOTE]],
    ['entitlements 200 null body', [200, null], [FREE_NOTE]],
    ['entitlements 402 carrying pro', [402, { plan_code: 'pro' }], [FREE_NOTE]],
    ['plan_code "Pro" (wrong case)', [200, { plan_code: 'Pro' }], [FREE_NOTE]],
    ['plan_code " pro " (padded)', [200, { plan_code: ' pro ' }], [FREE_NOTE]],
    ['plan_code ["pro"] (not a string)', [200, { plan_code: ['pro'] }], [FREE_NOTE]],
  ]) {
    test(`PR-20: ${slow} held, ${name}: no note while pending; notes ever shown = ${JSON.stringify(want)}`, async () => {
      await withDom(async (dom) => {
        const r = await mountHeld(dom, { ent, slow });
        assert.equal(r.pendingNote, null, `${slow} pending: a retention note was shown`);
        // The rows are not held for the plan read; they wait only for the library.
        assert.equal(r.pendingRows, slow === '/api/library' ? 0 : 3, 'rows while pending');
        assert.deepEqual(r.asked, ['GET /api/entitlements', 'GET /api/library']);
        assert.equal(dom.find('h1').textContent, 'Song library');
        // UI audit 12-23: a library with songs offers "+ New song" beside its title.
        assert.equal(dom.find('[data-testid="history-new-song"]')?.getAttribute('href'), '/#tool');
        assert.ok(dom.find('h1').parentElement.contains(dom.find('[data-testid="history-new-song"]')));
        assert.deepEqual(r.seen.notes, want, 'every retention note text that was ever in the DOM');
        if (want.length) {
          assert.equal(r.note().textContent, FREE_NOTE);
          assertShown(r.note(), 'the Free note once the plan settles');
        } else {
          assert.equal(r.note(), null, 'paid: no retention note element');
          // No jump for a paid viewer: what sits above the first row never changed.
          assert.deepEqual(r.seen.above, [`history-head > library-tabs > ${TOOLS}`], 'paid: the elements above the first row');
        }
        if (want.length) {
          // UI audit round 3: the Free note is a footnote under the list, so whichever read
          // answers last, nothing is ever inserted above the painted rows; one shape.
          assert.deepEqual(r.seen.above, [`history-head > library-tabs > ${TOOLS}`], 'Free: the elements above the first row');
          assertNoteUnderList(dom);
        }
      });
    });
  }
}
// PR-20 R2 (Fable R1 finding 2 on #971): the plan read is bounded. If GET /api/entitlements has
// not answered within 8 s the plan settles as `failed` (the Free note, the safe copy), so a Free
// viewer is never left without the 24 h warning while the read hangs. The first settle wins: a
// late paid answer does not take the note away again. Timers of 1 s or more are faked here (the
// page's bound is its only one); shorter ones (the harness's own setTimeout(r, 0)) run for real.
const PLAN_BOUND_MS = 8000;
function fakeLongTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  const due = new Map();
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (!(ms >= 1000)) return realSet(fn, ms, ...args);
    const id = `fake-long-${++seq}`;
    due.set(id, { at: now + ms, ms, fn: () => fn(...args) });
    return id;
  };
  globalThis.clearTimeout = (id) => (due.has(id) ? due.delete(id) : realClear(id));
  return {
    /** The long timers still scheduled, by their delay. */
    pending: () => [...due.values()].map((t) => t.ms),
    async tick(dom, ms) {
      now += ms;
      for (const [id, t] of [...due]) {
        if (t.at > now) continue;
        due.delete(id);
        await dom.act(async () => t.fn());
      }
      await dom.act();
    },
    restore: () => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; },
  };
}
/** Mounts /history (session cookie, library answers at once) with GET /api/entitlements held until `answerPlan`. */
async function mountBounded(dom, clock) {
  const real = globalThis.fetch;
  let answerPlan;
  const plan = new Promise((r) => { answerPlan = r; });
  const signals = [];
  globalThis.fetch = (url, init = {}) => {
    if (String(url) === '/api/entitlements') {
      signals.push(init.signal);
      return plan.then((ent) => {
        if (ent === THROWS) throw new Error('offline');
        return answer(ent[0], ent[1]);
      });
    }
    return Promise.resolve().then(() => answer(200, LIBRARY));
  };
  const w = watchNotes(dom);
  dom.window.document.cookie = SESSION_COOKIE;
  await dom.mount(React.createElement(HistoryPage));
  await dom.act(() => new Promise((r) => setTimeout(r, 0)));
  await dom.act();
  w.sample();
  const note = () => dom.find('[data-testid="history-retention-note"]');
  const settle = async (ent) => {
    await dom.act(async () => { answerPlan(ent); await plan; });
    await dom.act(() => new Promise((r) => setTimeout(r, 0)));
    await dom.act();
    w.sample();
  };
  const tick = async (ms) => { await clock.tick(dom, ms); w.sample(); };
  return { seen: w.seen, note, settle, tick, signals, done: () => { w.stop(); globalThis.fetch = real; } };
}
test('PR-20 R2: the plan read never answers: no note until 8 s, then the Free note; a late Pro answer does not remove it', async () => {
  await withDom(async (dom) => {
    const clock = fakeLongTimers();
    try {
      const r = await mountBounded(dom, clock);
      try {
        assert.equal(dom.findAll('main ul:not([data-demo-sets]) > li').length, 3, 'the rows are not held for the plan read');
        assert.deepEqual(clock.pending(), [PLAN_BOUND_MS], 'one bound, of 8 s');
        await r.tick(PLAN_BOUND_MS - 1);
        assert.equal(r.note(), null, 'no note before the bound');
        await r.tick(1);
        assert.equal(r.note()?.textContent, FREE_NOTE, 'the Free note at the bound');
        assertShown(r.note(), 'the Free note at the bound');
        assert.deepEqual(clock.pending(), [], 'the bound fired once');
        // First settle wins: a paid answer after the bound keeps the note (no flash the other way).
        await r.settle(PRO);
        assert.equal(r.note()?.textContent, FREE_NOTE, 'a late Pro answer removed the note');
        assert.deepEqual(r.seen.notes, [FREE_NOTE], 'every retention note text that was ever in the DOM');
        assert.deepEqual(r.seen.above, [`history-head > library-tabs > ${TOOLS}`], 'the note at the bound moved nothing above the rows');
        assertNoteUnderList(dom);
      } finally {
        r.done();
      }
    } finally {
      clock.restore();
    }
  });
});
for (const [name, ent, want] of [['pro', PRO, []], ['studio', STUDIO, []], ['free', FREE, [FREE_NOTE]], ['a thrown fetch', THROWS, [FREE_NOTE]]]) {
  test(`PR-20 R2: ${name} answers just before the bound: notes ever shown = ${JSON.stringify(want)}, and the bound is cleared`, async () => {
    await withDom(async (dom) => {
      const clock = fakeLongTimers();
      try {
        const r = await mountBounded(dom, clock);
        try {
          await r.tick(PLAN_BOUND_MS - 1);
          assert.equal(r.note(), null, 'no note before the answer');
          await r.settle(ent);
          assert.deepEqual(clock.pending(), [], 'the answer cleared the bound');
          await r.tick(60_000);
          assert.deepEqual(r.seen.notes, want, 'every retention note text that was ever in the DOM');
          if (!want.length) assert.deepEqual(r.seen.above, [`history-head > library-tabs > ${TOOLS}`], 'paid: nothing moved above the rows');
        } finally {
          r.done();
        }
      } finally {
        clock.restore();
      }
    });
  });
}
test('PR-20 R2: unmounted before the bound: the bound is cleared and the plan read aborted (no update after unmount)', async () => {
  await withDom(async (dom) => {
    const clock = fakeLongTimers();
    const errors = [];
    const realError = console.error;
    console.error = (...a) => { errors.push(a.map(String).join(' ')); };
    try {
      const r = await mountBounded(dom, clock);
      try {
        await r.tick(PLAN_BOUND_MS / 2);
        assert.deepEqual(clock.pending(), [PLAN_BOUND_MS]);
        await dom.unmountAll();
        assert.deepEqual(clock.pending(), [], 'the unmount cleared the bound');
        assert.equal(r.signals.length, 1);
        assert.equal(r.signals[0]?.aborted, true, 'the plan read was aborted');
        await r.tick(60_000);
        await r.settle(PRO);
        assert.equal(dom.find('main'), null);
        assert.deepEqual(errors, [], 'console.error after unmount');
      } finally {
        r.done();
      }
    } finally {
      console.error = realError;
      clock.restore();
    }
  });
});
test('PR-20: first render (before any read is asked) has no retention note, cookie or not', async () => {
  for (const cookie of [SESSION_COOKIE, null]) {
    await withDom(async (dom) => {
      const real = globalThis.fetch;
      globalThis.fetch = () => new Promise(() => {});
      try {
        if (cookie) dom.window.document.cookie = cookie;
        const html = [];
        const mo = new dom.window.MutationObserver(() => html.push(dom.window.document.body.innerHTML));
        mo.observe(dom.window.document, { subtree: true, childList: true, characterData: true });
        await withBrowserSong(async () => {
          await dom.mount(React.createElement(HistoryPage));
          await dom.act(() => new Promise((r) => setTimeout(r, 0)));
        });
        mo.disconnect();
        if (cookie) {
          assert.equal(dom.find('[data-testid="history-retention-note"]'), null);
          assert.ok(html.every((h) => !h.includes('history-retention-note')), 'a note was in the DOM at some point');
        } else {
          // No cookie: signed out at once (QA-04), the Free note.
          assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
        }
      } finally {
        globalThis.fetch = real;
      }
    });
  }
});

test('AC 10 / audit #11: the sort control has Recent (default) / A–Z only, one selected, named "Sort songs"', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY_8]);
    try {
      await mountPage(dom);
      // UI audit round 5: a quiet <select> menu, not pressed buttons, so it is not mistaken for the
      // Songs | Set lists switch.
      const sort = dom.find('[data-testid="library-sort"]');
      assert.equal(sort.querySelectorAll('button').length, 0, 'no sort buttons');
      const select = sort.querySelector('select');
      assert.ok(select, 'a <select>');
      // Named by its wrapping <label> (its words visually hidden), not a second aria-label.
      assert.equal(select.closest('label'), sort, 'the <select> sits in its <label>');
      assert.equal(sort.textContent.replace(/Recent|A–Z/g, ''), 'Sort songs', 'the label names it "Sort songs"');
      assert.equal(sort.querySelector('span').className, 'srOnly', 'the label words are visually hidden');
      assert.equal(select.hasAttribute('aria-label'), false, 'no redundant aria-label');
      assert.deepEqual([...select.options].map((o) => o.textContent), ['Recent', 'A–Z']);
      assert.deepEqual([...select.options].map((o) => o.dataset.sort), ['recent', 'az']);
      assert.equal(select.value, 'recent', 'Recent is the default');
      // React tracks a <select>'s value; set it through the prototype setter, then fire change.
      const setSelect = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set;
      const pick = async (v) => dom.act(() => {
        setSelect.call(select, v);
        select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
      await pick('az');
      const titles = [...dom.window.document.querySelectorAll('[data-testid="song-title"]')].map((t) => t.textContent);
      assert.deepEqual(titles, ['Alpha', 'band take', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Never Gonna', 'Offline cover']);
      assert.equal(select.value, 'az');
      await pick('recent');
      assert.equal(select.value, 'recent');
      assert.deepEqual([...dom.window.document.querySelectorAll('[data-testid="song-title"]')].map((t) => t.textContent), ['Offline cover', 'Never Gonna', 'band take', 'Echo', 'Delta', 'Charlie', 'Bravo', 'Alpha']);
    } finally {
      f.restore();
    }
  });
});

test('brand: no amber and no lime fill in the library UI source', () => {
  const src = read('src/components/library/LibraryList.tsx').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(src, /chord-now|amber|#f59e0b|#fbbf24/i);
  assert.doesNotMatch(src, /--accent\b|#a3e635/i);
});

test('the /jobs/[id] layout only marks last-opened (no data, no fetch)', () => {
  const src = read('src/app/jobs/[id]/layout.tsx').replace(/\/\/[^\n]*/g, '');
  assert.match(src, /<LastOpenedMarker jobId=\{params\.id\} \/>/);
  assert.doesNotMatch(src, /fetch\(|db\b|getUser/);
  const marker = read('src/components/library/LastOpenedMarker.tsx').replace(/\/\/[^\n]*/g, '');
  assert.match(marker, /recordLastOpened\(window\.localStorage, jobId\)/);
  assert.doesNotMatch(marker, /fetch\(/);
});

// UI audit 12-23: the set lists link is now the "Set lists" tab of the Songs | Set lists switch
// (components/ui/PageKit LibraryTabs), under the title row with "+ New song".
/** The last `min-height` given to `.tab` in PageKit.module.css (later rules win the cascade). */
function tabMinHeight() {
  const css = read('src/components/ui/PageKit.module.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const all = [...css.matchAll(/(?:^|[},])\s*\.tab\s*\{([^}]*)\}/g)].map((m) => /min-height:\s*([^;]+);/.exec(m[1])?.[1]).filter(Boolean);
  return all[all.length - 1];
}
test('signed in, the library links to the set lists (/sets) with a 44 px tap target', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY]);
    try {
      await mountPage(dom);
      const tabs = dom.find('[data-testid="library-tabs"]');
      assert.ok(tabs, 'the Songs | Set lists switch is shown');
      assert.equal(tabs.tagName, 'NAV');
      assert.equal(tabs.getAttribute('aria-label'), 'Library');
      const a = dom.find('[data-testid="tab-sets"]');
      assert.ok(a, 'the set lists link is shown');
      assert.equal(a.tagName, 'A');
      assert.equal(a.getAttribute('href'), '/sets');
      assert.equal(a.textContent, 'Set lists');
      assert.equal(a.getAttribute('aria-current'), null);
      const songsTab = dom.find('[data-testid="tab-songs"]');
      assert.deepEqual([songsTab.getAttribute('href'), songsTab.getAttribute('aria-current')], ['/history', 'page']);
      assert.equal(tabMinHeight(), 'var(--touch-min)', 'the tab tap target is 44 px');
      // "+ New song" is the page's primary, beside the title, and opens the paste box.
      const add = dom.find('[data-testid="history-new-song"]');
      assert.equal(add.getAttribute('href'), '/#tool');
      assert.equal(add.textContent, '+ New song');
      assert.equal(add.parentElement, dom.find('[data-testid="history-head"]'));
    } finally {
      f.restore();
    }
  });
});

test('signed out, the library does not show the set lists link', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [401, {}]);
    try {
      await mountPage(dom);
      assert.equal(dom.find('[data-testid="tab-sets"]') === null, true, 'signed out: no set lists link');
      assert.equal(dom.find('[data-testid="library-tabs"]'), null, 'signed out: no Songs | Set lists switch');
      assert.equal(dom.find('[data-testid="history-new-song"]'), null, 'signed out: no + New song');
      assert.equal(dom.find('h1').textContent, 'Song library');
      assert.ok(dom.find('[data-testid="history-sign-in"]'), 'the sign-in prompt shows instead');
    } finally {
      f.restore();
    }
  });
});

// #352 F2: a library fetch error (500) is not "signed in": the set lists link stays hidden.
test('library fetch error (500): the set lists link is hidden', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [500, {}]);
    try {
      await mountPage(dom);
      assert.equal(dom.find('[data-testid="tab-sets"]') === null, true, 'fetch error: no set lists link');
      assert.equal(dom.find('[data-testid="library-tabs"]'), null, 'fetch error: no Songs | Set lists switch');
      assert.match(dom.window.document.body.textContent, /We could not load your library just now\./, 'the error note shows');
    } finally {
      f.restore();
    }
  });
});

// The way to Download loops is said once, in the note under the list, and never repeated under every song.
const BPM_ROWS = {
  ...LIBRARY,
  songs: [
    ...LIBRARY.songs,
    { id: 'aaaaaaaa-0000-4000-8000-0000000000b2', title: 'my-band-practice', youtube_url: null, video_id: null, bpm: null, musical_key: 'A minor', status: 'done', created_at: iso(NOW - D), expires_at: iso(NOW + 6 * D), is_demo: false },
    { id: 'aaaaaaaa-0000-4000-8000-0000000000b3', title: 'Still cooking', youtube_url: null, video_id: null, bpm: null, musical_key: null, status: 'running', created_at: iso(NOW - 60e3), expires_at: iso(NOW + 7 * D), is_demo: false },
  ],
};
for (const plan of ['free', 'pro']) {
  test(`on ${plan} a song's row is one link with its BPM and key, and Download loops is offered ${plan === 'free' ? 'once, in the note' : 'in the menu only'}`, async () => {
    await withDom(async (dom) => {
      const f = stubFetch((url) => (url === '/api/entitlements' ? [200, { plan_code: plan }] : [200, BPM_ROWS]));
      try {
        await mountPage(dom);
        const li = (id) => dom.find(`a[href="/jobs/${id}"]`).closest('li');
        const meta = (id) => li(id).querySelector('[data-testid="song-meta"]')?.textContent ?? null;
        assert.equal(meta(LIVE), '95 BPM \u00b7 G major');
        assert.equal(meta('aaaaaaaa-0000-4000-8000-0000000000b2'), 'A minor', 'BPM unknown: only the key');
        assert.equal(meta('aaaaaaaa-0000-4000-8000-0000000000b3'), null, 'nothing known: no meta text');
        assert.equal(li(LIVE).querySelectorAll('a').length, 1, 'no second link under a song');
        assert.doesNotMatch(dom.find('ul.jp-list').textContent, /Download loops|Audio kept until/);
        const link = dom.find('[data-testid="history-note-loops"]');
        if (plan === 'free') {
          assert.equal(link.getAttribute('href'), '/loops');
          assert.equal(link.textContent, 'Download what you want to keep.');
          assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, 'On Free, audio is deleted after 7 days. Download what you want to keep.');
        } else assert.equal(link, null);
      } finally {
        f.restore();
      }
    });
  });
}

test('Delete song: presses just after the sheet opens are ignored, and each one starts the wait again', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [200, { ok: true }] : [200, LIBRARY]));
    const press = (el) => dom.act(() => el.click());
    const yes = () => dom.find('[data-testid="library-remove-confirm"]');
    const real = Date.now;
    let now = real();
    Date.now = () => now;
    try {
      const sheet = await openDelete(dom);
      now += DELETE_REPEAT_GUARD_MS - 100;
      await press(yes());
      now += DELETE_REPEAT_GUARD_MS - 100; // past the wait from opening, not from the last press
      await press(yes());
      assert.deepEqual(deletes(f), [], 'a quick run of taps deletes nothing');
      now += DELETE_REPEAT_GUARD_MS - 100;
      await press([...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Keep it'));
      assert.ok(yes(), 'and does not close the question before it is read');
      now += DELETE_REPEAT_GUARD_MS + 50;
      await press(yes());
      assert.deepEqual(deletes(f), [`/api/library/songs/${LIVE}`], 'a press of its own does');
    } finally {
      Date.now = real;
      f.restore();
    }
  });
});

test('Delete song: a held key presses nothing in the sheet; a press of its own is left alone', async () => {
  await withDom(async (dom) => {
    const f = stubFetch(() => [200, LIBRARY]);
    try {
      await openDelete(dom);
      const yes = dom.find('[data-testid="library-remove-confirm"]');
      for (const [key, repeat, stopped] of [['Enter', true, true], [' ', true, true], ['Enter', false, false], ['a', true, false]]) {
        const e = new dom.window.KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
        await dom.act(() => yes.dispatchEvent(e));
        assert.equal(e.defaultPrevented, stopped, `${JSON.stringify(key)} repeat=${repeat}`);
      }
    } finally {
      f.restore();
    }
  });
});

test('Remove: signed out in the meantime, the message carries a way to sign in; already gone counts as removed', async () => {
  for (const [status, body, says] of [
    [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in to change your library.' }, 'Sign in to change your library. Sign in'],
    [500, {}, 'We could not remove that song. Please try again.'],
    [404, { error_code: 'NOT_FOUND', message: 'That song is not in your library.' }, null],
  ]) {
    await withDom(async (dom) => {
      const f = stubFetch((url, init) => (init.method === 'DELETE' ? [status, body] : [200, LIBRARY]));
      try {
        await mountPage(dom);
        await dom.act(() => entryRow(dom, LINK).querySelector('[data-testid="library-remove"]').click());
        await confirmDelete(dom);
        const alert = dom.find('[data-testid="library-remove-sheet"] [role="alert"]');
        assert.equal(alert?.textContent ?? null, says);
        assert.equal(alert?.querySelector('a')?.getAttribute('href') ?? null, status === 401 ? '/login?return_to=/history' : null);
        assert.equal(entryRow(dom, LINK) === null, says === null);
      } finally {
        f.restore();
      }
    });
  }
});

test('Delete song: signed out in the meantime, the message carries a way to sign in; other refusals do not', async () => {
  for (const [status, body, link] of [
    [401, { error_code: 'AUTH_REQUIRED', message: 'Sign in again to delete this song.' }, true],
    [500, { error_code: 'INTERNAL_ERROR', message: 'Something went wrong.' }, false],
  ]) {
    await withDom(async (dom) => {
      const f = stubFetch((url, init) => (init.method === 'DELETE' ? [status, body] : [200, LIBRARY]));
      try {
        const sheet = await openDelete(dom);
        await confirmDelete(dom);
        const alert = sheet.querySelector('[role="alert"]');
        assert.equal(alert.textContent, link ? `${body.message} Sign in` : body.message);
        assert.equal(alert.querySelector('a')?.getAttribute('href') ?? null, link ? '/login?return_to=/history' : null);
        assert.ok(liveRow(dom), 'the song stays');
      } finally {
        f.restore();
      }
    });
  }
});

// An empty library has nothing to download: no Free note until there is a song. Signed in on
// Free (or with the plan read failed) and signed out alike; the note comes back with a song.
const EMPTY_LIBRARY = { songs: [], entries: [], truncated: false };
for (const [name, cookie, handler] of [
  ['signed in, Free', true, (url) => (url === '/api/entitlements' ? [200, { plan_code: 'free' }] : [200, EMPTY_LIBRARY])],
  ['signed in, plan read failed', true, (url) => (url === '/api/entitlements' ? [503, {}] : [200, EMPTY_LIBRARY])],
  ['signed out (401)', true, () => [401, { error: 'AUTH_REQUIRED' }]],
  ['signed out (no session cookie)', false, () => [401, { error: 'AUTH_REQUIRED' }]],
]) {
  test(`empty library, ${name}: no retention note`, async () => {
    await withDom(async (dom) => {
      const f = stubFetch(handler);
      try {
        if (cookie) await mountPage(dom);
        else {
          await dom.mount(React.createElement(HistoryPage));
          await dom.act(() => new Promise((r) => setTimeout(r, 0)));
          await dom.act();
        }
        assert.equal(dom.find('[data-testid="history-retention-note"]'), null);
        assert.doesNotMatch(dom.window.document.body.textContent, /deleted after 7 days/);
      } finally {
        f.restore();
      }
    });
  });
}
test('signed in on Free, one song: the retention note is back', async () => {
  await withDom(async (dom) => {
    const one = { songs: LIBRARY.songs, entries: [], truncated: false };
    const f = stubFetch((url) => (url === '/api/entitlements' ? [200, { plan_code: 'free' }] : [200, one]));
    try {
      await mountPage(dom);
      assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, FREE_NOTE);
    } finally {
      f.restore();
    }
  });
});

test('signed in on Free, only songs whose audio is gone: the retention note still shows (they are listed songs)', async () => {
  await withDom(async (dom) => {
    const gone = { songs: [], entries: LIBRARY.entries, truncated: false };
    const f = stubFetch((url) => (url === '/api/entitlements' ? [200, { plan_code: 'free' }] : [200, gone]));
    try {
      await mountPage(dom);
      assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, FREE_NOTE);
    } finally {
      f.restore();
    }
  });
});

test('signed in on Free, the last song deleted: the retention note goes with it', async () => {
  await withDom(async (dom) => {
    const one = { songs: LIBRARY.songs, entries: [], truncated: false };
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [200, { ok: true }] : url === '/api/entitlements' ? [200, { plan_code: 'free' }] : [200, one]));
    try {
      await openDelete(dom);
      assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, FREE_NOTE);
      await confirmDelete(dom);
      assert.ok(dom.find('[data-testid="library-empty"]'), 'the library is empty');
      assert.equal(dom.find('[data-testid="history-retention-note"]'), null);
    } finally {
      f.restore();
    }
  });
});

test('signed in on Free, one of several songs deleted: the retention note stays', async () => {
  await withDom(async (dom) => {
    const f = stubFetch((url, init) => (init.method === 'DELETE' ? [200, { ok: true }] : url === '/api/entitlements' ? [200, { plan_code: 'free' }] : [200, LIBRARY]));
    try {
      await openDelete(dom);
      await confirmDelete(dom);
      assert.equal(deletes(f).length, 1, 'one song was deleted');
      assert.equal(dom.find('[data-testid="library-empty"]'), null, 'songs remain');
      assert.equal(dom.find('[data-testid="history-retention-note"]').textContent, FREE_NOTE);
    } finally {
      f.restore();
    }
  });
});
