// The four demo sets on /history: the catalog's rules, the cards (happy-dom, fetch stubbed) and
// where the page shows them. Layout is not checked here (no layout engine).
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { canonicalizeYoutubeUrl } from '../src/lib/youtube-url.ts';
import { checkSetListName } from '../src/lib/set-lists.ts';
import {
  DEMO_SETS, DEMO_SET_COPY, DELETE_DEMO_COPY_NOTE, SHARE_DEMO_COPY_NOTE, deleteCopyNote, shareCopyNote, demoSetBySlug, demoSetSongTitle, demoSetSongUrl,
} from '../src/lib/demo-sets.ts';

const graph = buildModuleGraph({
  name: 'demo-sets',
  entries: ['components/library/DemoSets.tsx', 'app/history/page.tsx', 'components/setlists/SetListsIndex.tsx'],
  overrides: { 'lib/history.ts': 'export const getHistoryEntries = () => globalThis.__browserSongs ?? []; export const removeFromHistory = () => {};' },
});
const React = (await import('react')).default;
const { DemoSets, DEMO_SETS_FOLD_FROM } = await import(graph.url('components/library/DemoSets.tsx'));
const { SetListsIndex } = await import(graph.url('components/setlists/SetListsIndex.tsx'));
const HistoryPage = (await import(graph.url('app/history/page.tsx'))).default;

const tick = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 0)));
const card = (dom, slug) => dom.find(`[data-demo-set="${slug}"]`);
const errorText = (dom) => dom.find('[data-testid="demo-sets-error"]')?.textContent ?? '';
async function withFetch(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const [status, body] = await handler(String(url));
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test('catalog: four sets of three, every link already in the form jobs store, no song twice', () => {
  assert.deepEqual(DEMO_SETS.map((s) => [s.slug, s.songs.length]), [['jazz', 3], ['rock', 3], ['pop', 3], ['funk', 3]]);
  const songs = DEMO_SETS.flatMap((s) => s.songs);
  for (const s of songs) assert.equal(canonicalizeYoutubeUrl(demoSetSongUrl(s)), demoSetSongUrl(s), s.title);
  assert.equal(new Set(songs.map((s) => s.videoId)).size, 12);
  for (const s of DEMO_SETS) assert.deepEqual(checkSetListName(s.name), { ok: true, name: s.name });
  assert.equal(demoSetBySlug('jazz'), DEMO_SETS[0]);
  for (const bad of ['Jazz', '', undefined, '__proto__']) assert.equal(demoSetBySlug(bad), null);
});

test('the notes of a demo set speak of no bandmate and nobody’s link; any other copy keeps its own', () => {
  assert.equal(deleteCopyNote([{ title: 'Other' }, { title: demoSetSongTitle(DEMO_SETS[3].songs[2]) }], 'X'), DELETE_DEMO_COPY_NOTE);
  assert.equal(deleteCopyNote([{ title: 'So What' }], 'X'), 'X');
  assert.equal(deleteCopyNote([], 'X'), 'X');
  assert.doesNotMatch(DELETE_DEMO_COPY_NOTE, /bandmate/);
  assert.equal(shareCopyNote([{ title: demoSetSongTitle(DEMO_SETS[0].songs[0]) }], 'X'), SHARE_DEMO_COPY_NOTE);
  assert.equal(shareCopyNote([{ title: 'So What' }], 'X'), 'X');
  assert.doesNotMatch(SHARE_DEMO_COPY_NOTE, /someone else|bandmate/);
});

test('signed in: each card is one button with its three songs in order; a tap opens the copy once', async () => {
  await withDom(async (dom) => {
    let answer;
    await withFetch(() => new Promise((r) => { answer = r; }), async (calls) => {
      const went = [];
      await dom.mount(React.createElement(DemoSets, { signedIn: true, go: (h) => went.push(h) }));
      const cards = dom.findAll('[data-demo-set]');
      assert.deepEqual(cards.map((c) => [c.tagName, c.getAttribute('data-demo-set')]), DEMO_SETS.map((s) => ['BUTTON', s.slug]));
      for (const [i, s] of DEMO_SETS.entries()) {
        assert.deepEqual([...cards[i].querySelectorAll('[data-testid="demo-set-song"]')].map((x) => x.textContent), s.songs.map(demoSetSongTitle));
        assert.equal(cards[i].hasAttribute('aria-label'), false, 'named by all it shows, the artists too');
        assert.ok(cards[i].textContent.startsWith(s.genre) && cards[i].textContent.endsWith('Open set →'));
        assert.equal(cards[i].querySelectorAll('a, button').length, 0);
      }
      assert.match(dom.document.body.textContent, /Chords open right away\. These songs don’t count toward your monthly songs\./);
      assert.ok(cards.every((c) => c.querySelector('[aria-hidden="true"]')?.textContent === '→'), 'the arrow is not read out');
      await dom.act(() => { card(dom, 'funk').click(); card(dom, 'funk').click(); card(dom, 'pop').click(); });
      assert.deepEqual(calls, ['POST /api/demo-sets/funk']);
      assert.match(card(dom, 'funk').textContent, /Opening…$/);
      const status = dom.find('[data-testid="demo-sets-status"]');
      assert.deepEqual([status.getAttribute('role'), status.textContent], ['status', 'Opening the funk set…']);
      assert.equal(card(dom, 'pop').getAttribute('aria-disabled'), 'true');
      assert.deepEqual(DEMO_SETS.map((x) => card(dom, x.slug).hasAttribute('data-waiting')), [true, true, true, false], 'the others step back');
      await dom.act(() => answer([201, { set: { id: 'abc', name: 'Funk set' }, added: true }]));
      await tick(dom);
      assert.deepEqual(went, ['/sets/abc']);
      await dom.act(() => card(dom, 'pop').click());
      assert.equal(calls.length, 1, 'the page is leaving: nothing more is sent');
      await dom.act(() => dom.window.dispatchEvent(new dom.window.Event('pageshow')));
      assert.equal(card(dom, 'pop').getAttribute('aria-disabled'), 'true', 'only a page that comes back is reset');
      // Back from the set through the back/forward cache: live again.
      const show = new dom.window.Event('pageshow');
      Object.defineProperty(show, 'persisted', { value: true });
      await dom.act(() => dom.window.dispatchEvent(show));
      assert.equal(card(dom, 'pop').hasAttribute('aria-disabled'), false);
      await dom.act(() => card(dom, 'pop').click());
      assert.deepEqual(calls, ['POST /api/demo-sets/funk', 'POST /api/demo-sets/pop']);
    });
  });
});

test('a refusal is said and the cards work again; an ended session goes to sign up', async () => {
  await withDom(async (dom) => {
    const replies = [[503, { message: DEMO_SET_COPY.NOT_READY }], [500, null], [200, {}], [401, {}]];
    await withFetch(() => replies.shift() ?? Promise.reject(new Error('offline')), async () => {
      const went = [];
      await dom.mount(React.createElement(DemoSets, { signedIn: true, go: (h) => went.push(h) }));
      const tap = async () => { await dom.act(() => card(dom, 'jazz').click()); await tick(dom); };
      await tap();
      assert.equal(errorText(dom), DEMO_SET_COPY.NOT_READY);
      assert.equal(dom.findAll('[data-waiting]').length, 0, 'no card stays stepped back after a refusal');
      assert.deepEqual(dom.findAll('[data-failed]').map((c) => c.getAttribute('data-demo-set')), ['jazz'], 'its card is marked');
      assert.equal(card(dom, 'jazz').closest('li').querySelector('[role="alert"]')?.textContent, DEMO_SET_COPY.NOT_READY, 'said at the card that was tapped');
      assert.equal(dom.findAll('[role="alert"]').length, 1, 'and only there');
      await tap();
      assert.equal(errorText(dom), DEMO_SET_COPY.INTERNAL_ERROR);
      await tap();
      assert.equal(errorText(dom), DEMO_SET_COPY.INTERNAL_ERROR);
      assert.deepEqual(went, []);
      await tap();
      assert.deepEqual([went, errorText(dom)], [['/signup?return_to=%2Fhistory%3Fopen%3Djazz'], '']);
    });
  });
});

test('offline: it says so and the cards work again', async () => {
  await withDom(async (dom) => {
    await withFetch(() => Promise.reject(new Error('offline')), async () => {
      await dom.mount(React.createElement(DemoSets, { signedIn: true, go: () => {} }));
      await dom.act(() => card(dom, 'jazz').click());
      await tick(dom);
      assert.equal(errorText(dom), DEMO_SET_COPY.INTERNAL_ERROR);
      assert.equal(card(dom, 'jazz').hasAttribute('aria-disabled'), false);
    });
  });
});

const SONG = { id: 'cccccccc-0000-4000-8000-000000000001', title: 'Mine', status: 'done', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 9e6).toISOString() };
async function page(dom, { cookie = true, library }) {
  if (cookie) dom.window.document.cookie = 'sb-test-auth-token=x';
  await dom.mount(React.createElement(HistoryPage));
  await tick(dom);
  await dom.act();
  return { sets: dom.findAll('[data-demo-set]'), heading: dom.find('#demo-sets-title')?.textContent ?? null, library };
}

test('/history: under the three demo songs when the library is empty, and under the list when it is not', async () => {
  for (const [songs, heading] of [[[], 'Or try a demo set'], [[SONG], 'Try a demo set']]) {
    await withDom(async (dom) => {
      await withFetch((u) => (u === '/api/library' ? [200, { songs, entries: [], truncated: false }] : [200, { plan_code: 'free' }]), async () => {
        const p = await page(dom, {});
        assert.deepEqual([p.sets.length, p.sets[0].tagName, p.heading], [4, 'BUTTON', heading]);
        const starters = dom.find('[data-testid="starter-songs"]');
        assert.equal(starters === null, songs.length > 0);
        const above = starters ?? dom.findAll('a').find((a) => /Mine/.test(a.textContent));
        assert.ok(above.compareDocumentPosition(p.sets[0]) & 4, 'the sets come after');
      });
    });
  }
});

test('/history: from five songs of your own the demo sets are one line; a tap shows them, another folds them', async () => {
  assert.equal(DEMO_SETS_FOLD_FROM, 5);
  const songs = (n) => Array.from({ length: n }, (_, i) => ({ ...SONG, id: `cccccccc-0000-4000-8000-00000000000${i}`, title: `Mine ${i}` }));
  for (const [n, folded] of [[4, false], [5, true]]) {
    await withDom(async (dom) => {
      await withFetch((u) => (u === '/api/library' ? [200, { songs: songs(n), entries: [], truncated: false }] : [200, { plan_code: 'free' }]), async (calls) => {
        await page(dom, {});
        const body = dom.find('#demo-sets-body');
        const line = dom.find('[data-testid="demo-sets-fold"]');
        assert.deepEqual([body.hidden, line !== null], [folded, folded], `${n} songs`);
        if (!folded) return;
        assert.equal(line.closest('h2')?.id, 'demo-sets-title', 'the line is still the section\'s heading');
        assert.match(line.textContent, new RegExp(`^Try a demo set ${DEMO_SETS.map((x) => x.genre).join(', ')}$`));
        assert.deepEqual([line.getAttribute('aria-expanded'), line.getAttribute('aria-controls')], ['false', 'demo-sets-body']);
        await dom.act(() => line.click());
        assert.deepEqual([body.hidden, line.getAttribute('aria-expanded')], [false, 'true']);
        assert.equal(dom.findAll('[data-demo-set]').length, 4);
        await dom.act(() => line.click());
        assert.deepEqual([body.hidden, line.getAttribute('aria-expanded')], [true, 'false']);
        assert.deepEqual(calls.filter((c) => /demo-sets/.test(c)), [], 'folding opens nothing');
      });
    });
  }
});

test('folded, but back from sign-up with a set picked (?open=): the cards are shown, and the picked one has the focus', async () => {
  await withDom(async (dom) => {
    dom.window.history.replaceState(null, '', '/history?open=rock');
    await withFetch(() => [500, {}], async () => {
      await dom.mount(React.createElement(DemoSets, { signedIn: true, folded: true, go: () => {} }));
      await tick(dom);
      assert.equal(dom.find('#demo-sets-body').hidden, false);
      assert.equal(dom.find('[data-testid="demo-sets-fold"]').getAttribute('aria-expanded'), 'true');
      assert.equal(dom.document.activeElement, card(dom, 'rock'));
    });
  });
});

test('/history signed out: each card is a link to sign up that comes back for that set, with no request', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [500, {}], async (calls) => {
      const p = await page(dom, { cookie: false });
      assert.deepEqual(p.sets.map((a) => [a.tagName, a.getAttribute('href')]), DEMO_SETS.map((s) => ['A', `/signup?return_to=%2Fhistory%3Fopen%3D${s.slug}`]));
      assert.match(dom.document.body.textContent, /Open one with a free account\. Chords open right away\. These songs don’t count toward your monthly songs\./);
      assert.equal(dom.find('[data-testid="demo-sets-fold"]') === null, true, 'a visitor sees the cards, not the folded line');
      assert.equal(dom.find('#demo-sets-body').hidden, false);
      assert.deepEqual(calls.filter((c) => /library|demo-sets/.test(c)), []);
    });
  });
});

test('/history signed out with five songs on this browser: still the cards, never the folded line', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [500, {}], async () => {
      globalThis.__browserSongs = Array.from({ length: 5 }, (_, i) => ({ id: `cccccccc-0000-4000-8000-00000000000${i}`, at: Date.now() - i }));
      try {
        const p = await page(dom, { cookie: false });
        assert.equal(dom.findAll('a').filter((a) => /^\/jobs\/cccccccc/.test(a.getAttribute('href') ?? '')).length, 5, 'sanity: the five songs are listed');
        assert.equal(p.sets.length, 4);
        assert.equal(dom.find('[data-testid="demo-sets-fold"]'), null);
        assert.equal(dom.find('#demo-sets-body').hidden, false);
      } finally { delete globalThis.__browserSongs; }
    });
  });
});

// The whole way: the tap signed out, sign-up, and back on the address sign-up was given.
const BACK = { url: 'https://stem-loops.test/history?open=rock&x=1' };
const opened = (dom, went) => ({ went, address: dom.window.location.pathname + dom.window.location.search });
async function tapSignedOut(dom, slug) {
  await dom.mount(React.createElement(DemoSets, { signedIn: false }));
  dom.document.addEventListener('click', (e) => e.preventDefault(), { once: true }); // stay on the page
  await dom.act(() => card(dom, slug).click());
  await dom.unmountAll();
}

test('back from sign-up: the picked set opens by itself, once, and the address is clean', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [201, { set: { id: 'S1', name: 'Rock set' }, added: true }], async (calls) => {
      await tapSignedOut(dom, 'rock');
      const went = [];
      const props = { signedIn: true, go: (h) => went.push(h) };
      await dom.mount(React.createElement(DemoSets, props));
      await tick(dom);
      assert.deepEqual([calls, opened(dom, went)], [['POST /api/demo-sets/rock'], { went: ['/sets/S1'], address: '/history?x=1' }]);
      await dom.unmountAll();
      dom.window.history.replaceState(null, '', BACK.url); // the same address again: the mark is spent
      await dom.mount(React.createElement(DemoSets, props));
      await tick(dom);
      assert.equal(calls.length, 1, 'nothing opens a second time');
    });
  }, BACK);
});

test('back from sign-up: a set that cannot be opened says so at its card, in view', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [503, { message: DEMO_SET_COPY.NOT_READY }], async () => {
      await tapSignedOut(dom, 'rock');
      const seen = [];
      const real = dom.window.Element.prototype.scrollIntoView;
      dom.window.Element.prototype.scrollIntoView = function () { seen.push(this.getAttribute('data-demo-set')); };
      await dom.mount(React.createElement(DemoSets, { signedIn: true, go: () => {} }));
      await tick(dom);
      dom.window.Element.prototype.scrollIntoView = real;
      assert.deepEqual([seen, errorText(dom)], [['rock'], DEMO_SET_COPY.NOT_READY]);
    });
  }, BACK);
});

test('an address with ?open= that this browser did not ask for opens nothing: the card has the focus', async () => {
  for (const [open, focus] of [['rock', 'rock'], ['nope', null]]) {
    await withDom(async (dom) => {
      await withFetch(() => [500, {}], async (calls) => {
        await tapSignedOut(dom, 'jazz'); // a mark for another set does not count
        await dom.mount(React.createElement(DemoSets, { signedIn: true, go: () => {} }));
        await tick(dom);
        assert.deepEqual(calls, []);
        assert.equal(dom.document.activeElement?.getAttribute?.('data-demo-set') ?? null, focus);
        assert.equal(dom.window.location.search, '');
      });
    }, { url: `https://stem-loops.test/history?open=${open}` });
  }
});

test('an ended session (401 on a tap): the tap is marked, so signing in again opens that set', async () => {
  await withDom(async (dom) => {
    const replies = [[401, {}], [201, { set: { id: 'S1', name: 'Jazz set' }, added: true }]];
    await withFetch(() => replies.shift(), async (calls) => {
      const went = [];
      const props = { signedIn: true, go: (h) => went.push(h) };
      await dom.mount(React.createElement(DemoSets, props));
      await dom.act(() => card(dom, 'jazz').click());
      await tick(dom);
      assert.deepEqual(went, ['/signup?return_to=%2Fhistory%3Fopen%3Djazz']);
      await dom.unmountAll();
      dom.window.history.replaceState(null, '', 'https://stem-loops.test/history?open=jazz'); // back, signed in
      await dom.mount(React.createElement(DemoSets, props));
      await tick(dom);
      assert.deepEqual([calls, went.slice(1)], [['POST /api/demo-sets/jazz', 'POST /api/demo-sets/jazz'], ['/sets/S1']]);
    });
  }, { url: 'https://stem-loops.test/history' });
});

test('back from sign-up and the answer is 401: one trip to sign up, and no new mark (it cannot go round by itself)', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [401, {}], async (calls) => {
      await tapSignedOut(dom, 'rock');
      const went = [];
      const props = { signedIn: true, go: (h) => went.push(h) };
      await dom.mount(React.createElement(DemoSets, props));
      await tick(dom);
      assert.deepEqual([calls, went], [['POST /api/demo-sets/rock'], ['/signup?return_to=%2Fhistory%3Fopen%3Drock']]);
      await dom.unmountAll();
      dom.window.history.replaceState(null, '', BACK.url); // sent straight back, still "signed in"
      await dom.mount(React.createElement(DemoSets, props));
      await tick(dom);
      assert.equal(calls.length, 1, 'nothing is sent without a tap');
    });
  }, BACK);
});

test('back from sign-up and the library cannot be read: Try again keeps the picked set', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [500, {}], async () => {
      await page(dom, {});
      assert.equal(dom.find('[data-testid="history-retry"]').getAttribute('href'), '/history?open=rock&x=1');
    });
  }, BACK);
});

test('one name each: the library has demo sets, Set lists has the Example set, to try', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [401, {}], async () => {
      await dom.mount(React.createElement(SetListsIndex));
      await dom.act();
      assert.equal(dom.find('[data-testid="sets-demo"]').textContent, 'Example set3 songs to try›');
      assert.doesNotMatch(dom.document.body.textContent, /demo set/i);
    });
  });
});

test('/history: no cards when the library could not be read', async () => {
  await withDom(async (dom) => {
    await withFetch(() => [500, {}], async () => {
      assert.equal((await page(dom, {})).sets.length, 0);
    });
  });
});

test('the cards\' style: each genre has its own hue, on its name, the top line and the tint; waiting cards step back', () => {
  const css = readFileSync(new URL('../src/components/library/DemoSets.module.css', import.meta.url), 'utf8');
  const hues = DEMO_SETS.map((s) => css.match(new RegExp(`\\.card\\[data-demo-set='${s.slug}'\\] \\{ --genre: (var\\(--[a-z-]+\\)); \\}`))?.[1]);
  assert.ok(hues.every(Boolean), `a hue for every set: ${hues}`);
  assert.equal(new Set(hues).size, DEMO_SETS.length, 'no two sets share one');
  assert.match(css, /\.card\[data-demo-set\] \{ background: color-mix\(in oklch, var\(--genre\) 6%, var\(--bg-card\)\); box-shadow: inset 0 3px 0 var\(--genre\); \}/);
  assert.match(css, /\.card\[data-demo-set\]:hover \{ background: color-mix\(in oklch, var\(--genre\) 10%, var\(--bg-card\)\); \}/);
  assert.match(css, /\.card\[data-demo-set\]\[data-failed\] \{ border-color: var\(--status-failed\); \}/);
  const tokens = readFileSync(new URL('../src/styles/design-tokens.css', import.meta.url), 'utf8');
  for (const h of hues) assert.match(tokens, new RegExp(`^\\s*${h.slice(4, -1)}:`, 'm'), `${h} is a token`);
  assert.match(css, /\.genre \{[^}]*color: var\(--genre\);/);
  assert.match(css, /\.artist \{[^}]*color: #a8a8a8;/);
  assert.match(css, /\.card\[data-waiting\] \{ opacity: 0\.6; \}/);
});

test('the rock set is these three songs, each chart looked at (2026-12-23)', () => {
  assert.deepEqual(demoSetBySlug('rock').songs.map((s) => [s.videoId, demoSetSongTitle(s)]), [
    ['Lo2qQmj0_h4', 'You Shook Me All Night Long · AC/DC'],
    ['LemG0cvc4oU', 'Lola · The Kinks'],
    ['oolpPmuK2I8', 'Come Together · The Beatles'],
  ]);
});
