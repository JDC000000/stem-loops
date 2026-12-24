// "Pick up where you left off" on the home page (Jon 2026-12-22, idea 5): lib/pick-up.ts and
// components/landing/PickUpCard.tsx. The route's auth, owner and minutes rules are
// test/pick-up-pg.test.mjs (real Postgres).
//
// What must hold here:
//   * a returning signed-in player sees the song (its artist small), where it opens, their part, and
//     one link to that song (the player reads the same place and part: lib/play/resume.ts, presets.ts);
//   * no place remembered: "Your last song" and "Play", never a promise to continue; no minutes;
//   * no part remembered: no part line;
//   * signed out, a first visit on this browser, a song that is gone, or any error: NOTHING is
//     rendered, and for signed out / first visit no request is even made;
//   * the static home page renders no card and reserves no space (no flash, no jump).
// happy-dom only: no layout, not run in a browser or on a phone.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { renderPage } from './helpers/render-landing-page.mjs';

const graph = buildModuleGraph({ name: 'pick-up', entries: ['components/landing/PickUpCard.tsx', 'lib/pick-up.ts', 'lib/library.ts', 'lib/play/resume.ts'] });
const React = (await import('react')).default;
const { PickUpCard } = await import(graph.url('components/landing/PickUpCard.tsx'));
const P = await import(graph.url('lib/pick-up.ts'));
const { LAST_OPENED_KEY } = await import(graph.url('lib/library.ts'));
const { RESUME_KEY } = await import(graph.url('lib/play/resume.ts'));

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SIGNED_IN = 'sb-abc-auth-token=base64-xyz';

const store = (map, resume) => {
  const m = new Map(map ? [[LAST_OPENED_KEY, JSON.stringify(map)]] : []);
  if (resume) m.set(RESUME_KEY, JSON.stringify(resume));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};

function deps({ cookie = SIGNED_IN, opened = { [A]: 300, [B]: 100, [C]: 200 }, resume, part = 'bass', body, status = 200, throws = false } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      cookie: () => cookie,
      storage: () => store(opened, resume),
      part: () => part,
      now: () => new Date(2026, 11, 23, 15, 0), // Wednesday 23 Dec 2026, local time
      fetch: async (url, init) => {
        calls.push({ url, init });
        if (throws) throw new Error('offline');
        return { ok: status >= 200 && status < 300, json: async () => body };
      },
    },
  };
}

const settle = (dom) => dom.act(() => new Promise((r) => setTimeout(r, 0)));
const q = (dom, id) => dom.find(`[data-testid="${id}"]`);
async function mount(dom, d) {
  await dom.mount(React.createElement(PickUpCard, { deps: d }));
  await dom.act();
  await settle(dom);
}

test('returning signed-in player: song, artist, place, part and one link that continues there', async () => {
  await withDom(async (dom) => {
    const { deps: d, calls } = deps({
      resume: { [A]: { at: 47.2, name: 'Chorus 1', saved: 1 }, [B]: { at: 9, name: 'Verse 1', saved: 2 } },
      body: { song: { id: A, label: 'The Reds - Lucky Ticket (Official Audio)' }, minutes_this_week: 12 },
    });
    await mount(dom, d);
    const card = q(dom, 'pick-up');
    assert.ok(card, 'card shown');
    assert.match(card.textContent, /^Pick up where you left off/);
    assert.equal(q(dom, 'pick-up-title').textContent, 'Lucky Ticket');
    assert.equal(q(dom, 'pick-up-artist').textContent, 'The Reds');
    assert.equal(q(dom, 'pick-up-place').textContent, 'Chorus 1 \u00b7 0:47', 'this song\'s place, not another one\'s');
    assert.equal(q(dom, 'pick-up-part').textContent, 'Your part: Bass');
    assert.doesNotMatch(card.textContent, /minute/);
    const play = q(dom, 'pick-up-play');
    assert.equal(play.tagName, 'A');
    assert.equal(play.getAttribute('href'), `/jobs/${A}`);
    assert.equal(play.textContent, 'Continue Lucky Ticket');
    assert.equal(card.querySelectorAll('a').length, 1, 'one link, nothing else to tap');
    // The request: newest-opened first, and this browser's Monday 00:00 local.
    assert.equal(calls.length, 1);
    const u = new URL(calls[0].url, 'https://x.test');
    assert.equal(u.pathname, '/api/users/me/pick-up');
    assert.equal(u.searchParams.get('ids'), [A, C, B].join(','));
    assert.equal(u.searchParams.get('since'), String(new Date(2026, 11, 21).getTime()));
    assert.equal(calls[0].init.credentials, 'same-origin');
  });
});

test('no place remembered for that song: "Your last song" and "Play", because it opens at its start', async () => {
  for (const resume of [undefined, { [B]: { at: 9, name: 'Verse 1', saved: 2 } }]) {
    await withDom(async (dom) => {
      await mount(dom, deps({ resume, body: { song: { id: A, label: 'Lucky Ticket' }, minutes_this_week: 12 } }).deps);
      assert.match(q(dom, 'pick-up').textContent, /^Your last song/);
      assert.equal(q(dom, 'pick-up-place'), null);
      assert.equal(q(dom, 'pick-up-artist').textContent, '', 'no artist in the title: the line keeps its room');
      assert.equal(q(dom, 'pick-up-play').textContent, 'Play Lucky Ticket');
      assert.doesNotMatch(q(dom, 'pick-up').textContent, /left off|Continue/);
    });
  }
});

test('no part remembered: the part line is left out, the rest stays', async () => {
  await withDom(async (dom) => {
    await mount(dom, deps({ part: null, resume: { [B]: { at: 9, name: 'Verse 1', saved: 2 } }, body: { song: { id: B, label: 'Song' }, minutes_this_week: 4 } }).deps);
    assert.equal(q(dom, 'pick-up-part'), null);
    assert.doesNotMatch(q(dom, 'pick-up').textContent, /Your part/);
    assert.equal(q(dom, 'pick-up-place').textContent, 'Verse 1 \u00b7 0:09');
    assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${B}`);
  });
  await withDom(async (dom) => {
    await mount(dom, deps({ part: null, body: { song: { id: B, label: 'Song' }, minutes_this_week: 0 } }).deps);
    assert.ok(q(dom, 'pick-up'));
    assert.equal(dom.find('.pick-up-facts').textContent, '', 'an empty facts line keeps its room, so the card is the same height (#1071 R3)');
  });
});

test('signed out (no session cookie): nothing rendered and no request made', async () => {
  await withDom(async (dom) => {
    const { deps: d, calls } = deps({ cookie: 'other=1', body: { song: { id: A, label: 'x' }, minutes_this_week: 3 } });
    await mount(dom, d);
    assert.equal(q(dom, 'pick-up'), null);
    assert.equal(calls.length, 0);
    assert.equal(dom.find('.pick-up'), null);
  });
});

test('signed out with a stale cookie (route says 401): nothing rendered', async () => {
  await withDom(async (dom) => {
    await mount(dom, deps({ status: 401, body: { error_code: 'AUTH_REQUIRED' } }).deps);
    assert.equal(q(dom, 'pick-up'), null);
  });
});

test('first visit on this browser (no song ever opened): nothing rendered and no request made', async () => {
  for (const opened of [null, {}, { 'not-a-uuid': 5 }]) {
    await withDom(async (dom) => {
      const { deps: d, calls } = deps({ opened, body: { song: { id: A, label: 'x' }, minutes_this_week: 3 } });
      await mount(dom, d);
      assert.equal(q(dom, 'pick-up'), null);
      assert.equal(calls.length, 0);
    });
  }
});

test('song gone (expired or deleted), a bad answer, a server error or offline: nothing rendered', async () => {
  const cases = [
    { body: { song: null, minutes_this_week: 7 } },
    { body: { song: { id: 'nope', label: 'x' }, minutes_this_week: 7 } },
    { body: null },
    { status: 500, body: { error_code: 'INTERNAL_ERROR' } },
    { throws: true },
  ];
  for (const c of cases) {
    await withDom(async (dom) => {
      await mount(dom, deps(c).deps);
      assert.equal(q(dom, 'pick-up'), null, JSON.stringify(c));
    });
  }
});

test('the static home page renders no card and no placeholder for it', async () => {
  const home = await renderPage('app/(landing)/page.tsx');
  // Only the empty slot above the paste box: it is not shown unless the boot script held the space.
  assert.equal((home.html.match(/<div class="pick-up-slot"><\/div>/g) ?? []).length, 1);
  assert.doesNotMatch(home.html.replace('<div class="pick-up-slot"></div>', ''), /pick-up/);
  assert.doesNotMatch(home.textSpaced, /Pick up where you left off/);
});

test('pure: candidates newest first, ids parsed and capped, week start clamped', () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, i]));
  const c = P.pickUpCandidates(many);
  assert.equal(c.length, P.PICK_UP_MAX_IDS);
  assert.equal(c[0], '00000029-0000-4000-8000-000000000000');
  assert.deepEqual(P.parseIdsParam(`${A.toUpperCase()},${A}, ${B},junk,`), [A, B]);
  assert.deepEqual(P.parseIdsParam(null), []);
  assert.equal(P.parseIdsParam(Array(21).fill(A).join(',')).length, 1, 'de-duplicated');
  assert.deepEqual(P.parseIdsParam(Array(40).fill(A).join(',')), [], 'an over-long parameter is refused whole');
  const now = Date.UTC(2026, 11, 23);
  assert.equal(P.clampWeekStart(String(now - 86_400_000), now), now - 86_400_000);
  assert.equal(P.clampWeekStart(String(now + 1), now), now - 7 * 86_400_000, 'future');
  assert.equal(P.clampWeekStart('0', now), now - 7 * 86_400_000, 'too old');
  assert.equal(P.clampWeekStart('-5', now), now - 7 * 86_400_000);
  assert.equal(P.clampWeekStart(null, now), now - 7 * 86_400_000);
  // Local Monday: a Sunday belongs to the week that started six days before.
  assert.equal(P.localWeekStartMs(new Date(2026, 11, 27, 23, 59)), new Date(2026, 11, 21).getTime());
  assert.equal(P.localWeekStartMs(new Date(2026, 11, 21, 0, 0)), new Date(2026, 11, 21).getTime());
});

test('pure: the view model: fallback title, place, part, action and href', () => {
  const v = P.pickUpView({ song: { id: A, label: '  ' }, minutes_this_week: 2.9 }, 'keys');
  assert.deepEqual(v, { kicker: 'Your last song', title: 'Your last song', artist: null, place: null, action: 'Play', part: 'Your part: Keys', href: `/jobs/${A}` });
  const asked = [];
  const at = P.pickUpView({ song: { id: A, label: 'Reds - Hey' } }, null, (id) => { asked.push(id); return { atSec: 83.9, name: 'Bridge' }; });
  assert.deepEqual(at, { kicker: 'Pick up where you left off', title: 'Hey', artist: 'Reds', place: 'Bridge \u00b7 1:23', action: 'Continue', part: null, href: `/jobs/${A}` });
  assert.deepEqual(asked, [A]);
  assert.equal(P.pickUpView({ song: { id: A, label: 'x' } }, 'other').part, null);
  assert.equal(P.pickUpView({ song: null }, 'guitar'), null);
  assert.equal(P.pickUpView(undefined, 'guitar'), null);
});

// ---- R1 (PR #1056 review, Fable + Sonnet): wiring and bounds the first round did not pin. ----

test('R1 pure: the week-start window is 8 days, and at most 20 distinct ids are parsed', () => {
  const now = Date.UTC(2026, 11, 27, 23);
  const DAY = 86_400_000;
  assert.equal(P.clampWeekStart(String(now - 7 * DAY - 3_600_000), now), now - 7 * DAY - 3_600_000, 'Sunday night of a 169-hour week');
  assert.equal(P.clampWeekStart(String(now - 8 * DAY), now), now - 8 * DAY);
  assert.equal(P.clampWeekStart(String(now - 8 * DAY - 1), now), now - 7 * DAY, 'older than 8 days: the 7-day fallback');
  assert.equal(P.clampWeekStart(String(now - 9 * DAY), now), now - 7 * DAY);
  const distinct = Array.from({ length: 21 }, (_, i) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`);
  assert.deepEqual(P.parseIdsParam(distinct.join(',')), distinct.slice(0, 20));
});

test('R1 wiring: the card is mounted twice: above the paste box in the held slot, and under <ToolForm /> for everyone else', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/app/(landing)/page.tsx', import.meta.url), 'utf8');
  assert.match(src, /<div className="hero-copy">[\s\S]*<\/p>\s*<\/div>\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)<div className="pick-up-slot">\s*<PickUpCard place="top" \/>\s*<\/div>[\s\S]*^\s*<ToolForm \/>[\s\S]*^\s*<PickUpCard place="below" \/>/m);
  assert.equal((src.match(/<PickUpCard /g) ?? []).length, 2);
});

test('R1 wiring: the HOME PAGE mounts the card; a returning signed-in player sees it under the paste box', async () => {
  const g = buildModuleGraph({
    name: 'pick-up-home',
    entries: ['app/(landing)/page.tsx', 'lib/library.ts'],
    packages: {
      'next/navigation':
        'export const usePathname = () => "/"; export const useRouter = () => ({ push() {}, replace() {}, refresh() {} }); export const useSearchParams = () => new URLSearchParams();',
    },
  });
  const Home = (await import(g.url('app/(landing)/page.tsx'))).default;
  const K = (await import(g.url('lib/library.ts'))).LAST_OPENED_KEY;
  await withDom(async (dom) => {
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      const pick = String(url).startsWith('/api/users/me/pick-up?');
      return { ok: pick, status: pick ? 200 : 404, json: async () => (pick ? { song: { id: A, label: 'Lucky Ticket' }, minutes_this_week: 2 } : {}) };
    };
    try {
      document.cookie = 'sb-abc-auth-token=x; path=/';
      window.localStorage.setItem(K, JSON.stringify({ [A]: 5 }));
      await dom.mount(React.createElement(Home));
      await dom.act();
      await settle(dom);
      const card = q(dom, 'pick-up');
      assert.ok(card, 'the home page shows the card');
      assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${A}`);
      assert.equal(urls.filter((u) => u.startsWith('/api/users/me/pick-up?')).length, 1);
      const form = dom.find('form');
      assert.ok(form && (card.compareDocumentPosition(form) & 2) !== 0, 'the card comes after the paste box');
      assert.equal(card.closest('.hero-copy'), null, 'not in the copy above the paste box');
    } finally {
      globalThis.fetch = realFetch;
      document.cookie = 'sb-abc-auth-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
      window.localStorage.removeItem(K);
    }
  });
});

test('29C held space: a device that showed the card last time gets it ABOVE the paste box, in the slot; one request; its height is kept', async () => {
  const g = buildModuleGraph({
    name: 'pick-up-home-top',
    entries: ['app/(landing)/page.tsx', 'lib/library.ts', 'lib/pick-up.ts'],
    packages: {
      'next/navigation':
        'export const usePathname = () => "/"; export const useRouter = () => ({ push() {}, replace() {}, refresh() {} }); export const useSearchParams = () => new URLSearchParams();',
    },
  });
  const Home = (await import(g.url('app/(landing)/page.tsx'))).default;
  const K = (await import(g.url('lib/library.ts'))).LAST_OPENED_KEY;
  const PU = await import(g.url('lib/pick-up.ts'));
  for (const song of [{ id: A, label: 'Lucky Ticket' }, null]) {
    await withDom(async (dom) => {
      const realFetch = globalThis.fetch;
      const urls = [];
      globalThis.fetch = async (url) => {
        urls.push(String(url));
        const pick = String(url).startsWith('/api/users/me/pick-up?');
        return { ok: pick, status: pick ? 200 : 404, json: async () => (pick ? { song, minutes_this_week: 0 } : {}) };
      };
      try {
        document.cookie = 'sb-abc-auth-token=x; path=/';
        window.localStorage.setItem(K, JSON.stringify({ [A]: 5 }));
        window.localStorage.setItem(PU.PICK_UP_SHOWN_KEY, '1');
        document.documentElement.classList.add(PU.PICK_UP_EXPECTED_CLASS); // what the boot script does
        await dom.mount(React.createElement(Home));
        await dom.act();
        await settle(dom);
        assert.equal(urls.filter((u) => u.startsWith('/api/users/me/pick-up?')).length, 1, 'only one of the two asks');
        const card = q(dom, 'pick-up');
        if (song) {
          assert.ok(card && card.closest('.pick-up-slot'), 'in the held slot');
          assert.ok((card.compareDocumentPosition(dom.find('form')) & 4) !== 0, 'above the paste box');
          assert.ok(document.documentElement.classList.contains(PU.PICK_UP_EXPECTED_CLASS), 'the space stays held');
          assert.ok(Number(window.localStorage.getItem(PU.PICK_UP_SHOWN_KEY)) > 0, 'a height (happy-dom has no layout: 1)');
        } else {
          assert.equal(card, null, 'nothing to show, anywhere');
          assert.ok(!document.documentElement.classList.contains(PU.PICK_UP_EXPECTED_CLASS), 'the held space closes');
          assert.equal(window.localStorage.getItem(PU.PICK_UP_SHOWN_KEY), '0', 'and is not held next time');
        }
      } finally {
        globalThis.fetch = realFetch;
        document.documentElement.classList.remove(PU.PICK_UP_EXPECTED_CLASS);
        document.cookie = 'sb-abc-auth-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
        window.localStorage.removeItem(K);
        window.localStorage.removeItem(PU.PICK_UP_SHOWN_KEY);
      }
    });
  }
});

test('29C held space: the landing boot script holds it only with this device\'s flag AND a session cookie', async () => {
  const src = readFileSync(new URL('../src/app/(landing)/layout.tsx', import.meta.url), 'utf8');
  const tpl = /const PICK_UP_BOOT =\s*`([^`]*)` \+\s*`([^`]*)`;/.exec(src);
  assert.ok(tpl, 'PICK_UP_BOOT found');
  const code = (tpl[1] + tpl[2]).replace(/\$\{PICK_UP_SHOWN_KEY\}/g, P.PICK_UP_SHOWN_KEY).replace(/\$\{PICK_UP_EXPECTED_CLASS\}/g, P.PICK_UP_EXPECTED_CLASS).replace(/\\\\/g, '\\');
  assert.match(src, /INLINE_BOOT =\s*PICK_UP_BOOT \+/);
  let held = null;
  const run = (flag, cookie) => {
    const cls = new Set();
    held = null;
    const store = new Map(flag === undefined ? [] : [[P.PICK_UP_SHOWN_KEY, flag]]);
    new Function('localStorage', 'document', code)(
      { getItem: (k) => store.get(k) ?? null },
      { cookie, documentElement: { classList: { add: (c) => cls.add(c) }, style: { setProperty: (k, v) => { held = [k, v]; } } } },
    );
    return cls.has(P.PICK_UP_EXPECTED_CLASS);
  };
  assert.equal(run('198', 'sb-ref-auth-token=xyz'), true);
  assert.deepEqual(held, ['--pick-up-h', '198px'], 'the space held is the card’s last height');
  assert.equal(run('1', 'sb-ref-auth-token=xyz'), true);
  assert.deepEqual(held, ['--pick-up-h', '120px'], 'too small (no layout): clamped up');
  assert.equal(run('5000', 'sb-ref-auth-token=xyz'), true);
  assert.deepEqual(held, ['--pick-up-h', '400px'], 'absurd: clamped down');
  assert.equal(run('1', 'a=1; sb-ref-auth-token=xyz'), true);
  assert.equal(run('1', 'sb-ref-auth-token.0=xyz'), true);
  assert.equal(run('0', 'sb-ref-auth-token=xyz'), false, 'last time: nothing to show');
  assert.equal(run(undefined, 'sb-ref-auth-token=xyz'), false, 'never shown on this device');
  assert.equal(run('1', 'a=1'), false, 'signed out');
  assert.equal(run('1', 'sb-ref-auth-token-code-verifier=xyz'), false, 'half-finished sign-in');
});

test("R1 wiring: with no deps the card reads this browser's cookie, storage, part and fetch", async () => {
  await withDom(async (dom) => {
    document.cookie = `${SIGNED_IN}; path=/`;
    window.localStorage.setItem(LAST_OPENED_KEY, JSON.stringify({ [A]: 1 }));
    window.localStorage.setItem('sl.play.part.v1', 'bass');
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return { ok: true, json: async () => ({ song: { id: A, label: 'Song' }, minutes_this_week: 0 }) };
    };
    try {
      await dom.mount(React.createElement(PickUpCard));
      await dom.act();
      await settle(dom);
      assert.equal(urls.length, 1, 'the real fetch is used');
      assert.equal(new URL(urls[0], 'https://x.test').searchParams.get('ids'), A, 'the real storage is read');
      assert.equal(q(dom, 'pick-up-part').textContent, 'Your part: Bass');
    } finally {
      globalThis.fetch = realFetch;
      document.cookie = 'sb-abc-auth-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
      window.localStorage.clear();
    }
  });
});

// ── #1071 R3 ──
function heldDeps({ status = 200, throws = false, hang = false, body = { song: { id: A, label: 'Lucky Ticket' }, minutes_this_week: 0 } } = {}) {
  const kv = store({ [A]: 5 });
  kv.setItem(P.PICK_UP_SHOWN_KEY, '198');
  const t = { fire: null, released: 0, cancelled: 0 };
  return {
    kv, t,
    deps: {
      cookie: () => SIGNED_IN,
      storage: () => kv,
      part: () => null,
      now: () => new Date(2026, 11, 23, 15, 0),
      fetch: async () => {
        if (hang) return new Promise(() => {});
        if (throws) throw new Error('offline');
        return { ok: status >= 200 && status < 300, json: async () => body };
      },
      expected: () => true,
      release: () => { t.released += 1; },
      after: (ms, fn) => { assert.equal(ms, 3000); t.fire = fn; return () => { t.cancelled += 1; }; },
    },
  };
}

for (const [name, opts] of [['401', { status: 401 }], ['403', { status: 403 }], ['500', { status: 500 }], ['503', { status: 503 }], ['network error', { throws: true }]]) {
  test(`R3 held space: a ${name} closes it AND clears the saved height, so it does not come back next visit`, async () => {
    await withDom(async (dom) => {
      const { kv, t, deps: d } = heldDeps(opts);
      await dom.mount(React.createElement(PickUpCard, { deps: d, place: 'top' }));
      await settle(dom);
      assert.equal(q(dom, 'pick-up'), null);
      assert.equal(kv.getItem(P.PICK_UP_SHOWN_KEY), '0');
      assert.equal(t.released, 1);
      await dom.unmountAll();
    });
  });
}

test('R3 held space: after 3 s with no answer it closes and the height is forgotten; a late answer shows nothing', async () => {
  await withDom(async (dom) => {
    let answer;
    const { kv, t, deps: d } = heldDeps();
    d.fetch = () => new Promise((r) => { answer = r; });
    await dom.mount(React.createElement(PickUpCard, { deps: d, place: 'top' }));
    await settle(dom);
    assert.equal(t.released, 0, 'still waiting');
    await dom.act(() => t.fire());
    assert.equal(t.released, 1, 'closed at 3 s');
    assert.equal(kv.getItem(P.PICK_UP_SHOWN_KEY), '0');
    answer({ ok: true, json: async () => ({ song: { id: A, label: 'Lucky Ticket' }, minutes_this_week: 0 }) });
    await settle(dom);
    assert.equal(q(dom, 'pick-up'), null, 'the late card would move the page');
    await dom.unmountAll();
  });
});

test('R3 held space: an answer in time cancels the 3 s limit and keeps the space', async () => {
  await withDom(async (dom) => {
    const { t, deps: d } = heldDeps();
    await dom.mount(React.createElement(PickUpCard, { deps: d, place: 'top' }));
    await settle(dom);
    assert.ok(q(dom, 'pick-up'));
    assert.ok(t.cancelled >= 1);
    assert.equal(t.released, 0);
    await dom.unmountAll();
  });
});

test('R3 CSS: the held-space rule, the one-line card and the shared form cell are in place', () => {
  const css = readFileSync(new URL('../src/styles/landing.css', import.meta.url), 'utf8');
  assert.match(css, /\.pick-up-expected \.pick-up-slot \{[^}]*min-height: var\(--pick-up-h, 186px\);/, 'the rule that holds the space');
  assert.match(css, /\.pick-up-title, \.pick-up-artist, \.pick-up-place \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/, 'one line each');
  assert.match(css, /\.pick-up-artist \{[^}]*min-height: 1\.4em;/, 'the artist keeps its line when there is none');
  assert.match(css, /^\.pick-up-slot \{ display: none; \}$/m, 'an empty slot takes no grid gap');
  assert.match(css, /^\.pick-up-expected \.pick-up-slot \{ display: block;/m);
  assert.match(css, /\.pick-up-facts \{[^}]*min-height: 2\.8em; \}/, 'room for two lines of facts, even when empty');
  assert.doesNotMatch(css, /\.pick-up-facts[^{]*\{[^}]*nowrap/, 'the facts are never cut');
  assert.doesNotMatch(css, /\.pick-up-title \{[^}]*overflow-wrap/, 'a long title must not wrap');
  const home = readFileSync(new URL('../src/app/(landing)/page.tsx', import.meta.url), 'utf8');
  assert.match(home, /<div className="tool-cell">\s*<ToolForm \/>[\s\S]*?<PickUpCard place="below" \/>\s*<\/div>/, 'form and card in one cell');
});

// ---- 29B QA R2: after Back from the waiting page, home shows the song still being made. ----

test('QA R2: a song being made: "Your song is being made", its title and "Open it" to its waiting page', async () => {
  await withDom(async (dom) => {
    const body = { song: { id: B, label: 'Older done song' }, making: { id: C, label: 'The Reds - Lucky Ticket' }, minutes_this_week: 3 };
    await mount(dom, deps({ resume: { [B]: { at: 9, name: 'Verse 1', saved: 2 } }, body }).deps);
    const card = q(dom, 'pick-up');
    assert.ok(card, 'card shown');
    assert.equal(card.getAttribute('data-state'), 'making');
    assert.match(card.textContent, /^Your song is being made/);
    assert.equal(q(dom, 'pick-up-title').textContent, 'Lucky Ticket');
    assert.equal(q(dom, 'pick-up-artist').textContent, 'The Reds');
    assert.equal(q(dom, 'pick-up-place'), null, 'nothing to continue yet');
    assert.equal(q(dom, 'pick-up-part'), null);
    assert.doesNotMatch(card.textContent, /Older done song|Continue|Verse 1/);
    const open = q(dom, 'pick-up-play');
    assert.equal(open.getAttribute('href'), `/jobs/${C}`);
    assert.equal(open.textContent, 'Open it Lucky Ticket');
    assert.equal(card.querySelectorAll('a').length, 1);
  });
});

test('QA R2: a song being made with no name yet is "Your song"; a bad id falls back to the done song', async () => {
  await withDom(async (dom) => {
    await mount(dom, deps({ body: { song: null, making: { id: A, label: null }, minutes_this_week: 0 } }).deps);
    assert.match(q(dom, 'pick-up').textContent, /^Your song is being made/);
    assert.equal(q(dom, 'pick-up-title').textContent, 'Your song');
    assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${A}`);
  });
  await withDom(async (dom) => {
    await mount(dom, deps({ body: { song: { id: B, label: 'Done song' }, making: { id: 'nope', label: 'x' }, minutes_this_week: 0 } }).deps);
    assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'last');
    assert.match(q(dom, 'pick-up').textContent, /^Your last song/);
    assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${B}`);
  });
  await withDom(async (dom) => {
    await mount(dom, deps({ body: { song: { id: B, label: 'Done song' }, making: null, minutes_this_week: 0 } }).deps);
    assert.match(q(dom, 'pick-up').textContent, /^Your last song/, 'nothing being made: the done song, as before');
  });
});

test('QA R2 (review B2): Back restores home from the back/forward cache: the card asks again and shows the song being made', async () => {
  await withDom(async (dom) => {
    // First visit: nothing opened here yet, so no card and no request.
    let opened = null;
    let body = { song: null, making: null, minutes_this_week: 0 };
    const calls = [];
    const d = {
      ...deps().deps,
      storage: () => store(opened),
      fetch: async (url) => {
        calls.push(url);
        return { ok: true, json: async () => body };
      },
    };
    await mount(dom, d);
    assert.equal(q(dom, 'pick-up'), null);
    assert.equal(calls.length, 0);
    // The song is sent; its waiting page records it; Back restores home with no new mount.
    opened = { [C]: 500 };
    body = { song: null, making: { id: C, label: 'New upload' }, minutes_this_week: 0 };
    const show = (persisted) => dom.act(async () => {
      dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted }));
    });
    await show(false);
    await settle(dom);
    assert.equal(calls.length, 0, 'a normal (not restored) pageshow does not ask again');
    await show(true);
    await settle(dom);
    assert.equal(calls.length, 1, 'restored: asks again');
    assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'making');
    assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${C}`);
    // Done by the next Back: the card becomes the last song in place.
    body = { song: { id: C, label: 'New upload' }, making: null, minutes_this_week: 0 };
    await show(true);
    await settle(dom);
    assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'last');
    // Gone by the next Back (deleted or expired): the old card does not linger.
    body = { song: null, making: null, minutes_this_week: 0 };
    await show(true);
    await settle(dom);
    assert.equal(q(dom, 'pick-up'), null, 'nothing to pick up any more: no card');
  });
});

// Review R2 (#1158): the restore path and the held space above the paste box.
const restore = (dom) => dom.act(async () => {
  dom.window.dispatchEvent(Object.assign(new dom.window.Event('pageshow'), { persisted: true }));
});
const top = (dom, d) => dom.mount(React.createElement(PickUpCard, {
  deps: { ...deps().deps, expected: () => true, after: () => () => {}, ...d },
  place: 'top',
}));

test('review R2 B3: restored page, top place: a card holds the space again, no card releases it', async () => {
  await withDom(async (dom) => {
    const { t, deps: d } = heldDeps({ body: { song: null, making: null, minutes_this_week: 0 } });
    let held = 0;
    d.hold = () => { held += 1; };
    await dom.mount(React.createElement(PickUpCard, { deps: d, place: 'top' }));
    await settle(dom);
    assert.equal(t.released, 1);
    let body = { song: null, making: { id: A, label: 'New upload' }, minutes_this_week: 0 };
    d.fetch = async () => ({ ok: true, json: async () => body });
    await restore(dom);
    await settle(dom);
    assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'making');
    assert.equal(held, 1, 'the slot is hidden without the class');
    body = { song: null, making: null, minutes_this_week: 0 };
    await restore(dom);
    await settle(dom);
    assert.equal(q(dom, 'pick-up'), null);
    assert.equal(t.released, 2, 'no empty hole above the paste box');
    await dom.unmountAll();
  });
});

test('review R2 B3: with no deps, a restored card above the paste box puts html.pick-up-expected back', async () => {
  await withDom(async (dom) => {
    const html = document.documentElement;
    document.cookie = `${SIGNED_IN}; path=/`;
    window.localStorage.setItem(LAST_OPENED_KEY, JSON.stringify({ [A]: 1 }));
    html.classList.add(P.PICK_UP_EXPECTED_CLASS);
    const realFetch = globalThis.fetch;
    let body = { song: null, making: null, minutes_this_week: 0 };
    globalThis.fetch = async () => ({ ok: true, json: async () => body });
    try {
      await dom.mount(React.createElement(PickUpCard, { place: 'top' }));
      await dom.act();
      await settle(dom);
      assert.equal(html.classList.contains(P.PICK_UP_EXPECTED_CLASS), false, 'nothing to show: the space closed');
      body = { song: null, making: { id: A, label: 'New upload' }, minutes_this_week: 0 };
      await restore(dom);
      await settle(dom);
      assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'making');
      assert.equal(html.classList.contains(P.PICK_UP_EXPECTED_CLASS), true, 'the slot is shown again for the card');
      await dom.unmountAll();
    } finally {
      globalThis.fetch = realFetch;
      html.classList.remove(P.PICK_UP_EXPECTED_CLASS);
      document.cookie = 'sb-abc-auth-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
      window.localStorage.clear();
    }
  });
});

test('Review R2: an unmounted card stops listening for a restore', async () => {
  await withDom(async (dom) => {
    const { deps: d, calls } = deps({ body: { song: null, making: null, minutes_this_week: 0 } });
    await mount(dom, d);
    await dom.unmountAll();
    await restore(dom);
    await settle(dom);
    assert.equal(calls.length, 1, 'no request from a card that is gone');
  });
});

test('Review R2: a restore while the first answer is pending leaves the held space and its timer alone', async () => {
  await withDom(async (dom) => {
    let n = 0, cancelled = 0, released = 0;
    await top(dom, {
      release: () => { released += 1; },
      after: () => () => { cancelled += 1; },
      fetch: () => (n++ === 0 ? new Promise(() => {}) : Promise.resolve({ ok: false, json: async () => null })),
    });
    await settle(dom);
    await restore(dom);
    await settle(dom);
    assert.deepEqual([cancelled, released], [0, 0]);
  });
});

test('Review R2: a restore that finds nothing closes the held space', async () => {
  await withDom(async (dom) => {
    let body = { song: { id: A, label: 'Song' }, making: null, minutes_this_week: 0 };
    let released = 0;
    await top(dom, { release: () => { released += 1; }, fetch: async () => ({ ok: true, json: async () => body }) });
    await settle(dom);
    assert.ok(q(dom, 'pick-up'));
    body = { song: null, making: null, minutes_this_week: 0 };
    await restore(dom);
    await settle(dom);
    assert.equal(q(dom, 'pick-up'), null);
    assert.equal(released, 1);
  });
});

test('review R2 B3: a restored card UNDER the paste box does not open the space above it', async () => {
  await withDom(async (dom) => {
    let body = { song: null, making: null, minutes_this_week: 0 };
    let held = 0;
    const d = {
      ...deps().deps,
      expected: () => false,
      release: () => {},
      hold: () => { held += 1; },
      fetch: async () => ({ ok: true, json: async () => body }),
    };
    await dom.mount(React.createElement(PickUpCard, { deps: d, place: 'below' }));
    await settle(dom);
    body = { song: null, making: { id: A, label: 'New upload' }, minutes_this_week: 0 };
    await restore(dom);
    await settle(dom);
    assert.equal(q(dom, 'pick-up').getAttribute('data-state'), 'making', 'shown under the paste box');
    assert.equal(held, 0, 'an empty slot above would push the paste box down');
    await dom.unmountAll();
  });
});
