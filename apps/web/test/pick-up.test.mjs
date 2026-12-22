// "Pick up where you left off" on the home page (Jon 2026-12-22, idea 5): lib/pick-up.ts and
// components/landing/PickUpCard.tsx. The route's auth, owner and minutes rules are
// test/pick-up-pg.test.mjs (real Postgres).
//
// What must hold here:
//   * a returning signed-in player sees the song, their part, this week's minutes and one Play
//     link to that song (the player reads the same remembered part, lib/play/presets.ts);
//   * minutes under 1 are not shown (never "0 minutes"); no part remembered: no part line;
//   * signed out, a first visit on this browser, a song that is gone, or any error: NOTHING is
//     rendered, and for signed out / first visit no request is even made;
//   * the static home page renders no card and reserves no space (no flash, no jump).
// happy-dom only: no layout, not run in a browser or on a phone.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { renderPage } from './helpers/render-landing-page.mjs';

const graph = buildModuleGraph({ name: 'pick-up', entries: ['components/landing/PickUpCard.tsx', 'lib/pick-up.ts', 'lib/library.ts'] });
const React = (await import('react')).default;
const { PickUpCard } = await import(graph.url('components/landing/PickUpCard.tsx'));
const P = await import(graph.url('lib/pick-up.ts'));
const { LAST_OPENED_KEY } = await import(graph.url('lib/library.ts'));

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SIGNED_IN = 'sb-abc-auth-token=base64-xyz';

const store = (map) => {
  const m = new Map(map ? [[LAST_OPENED_KEY, JSON.stringify(map)]] : []);
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};

function deps({ cookie = SIGNED_IN, opened = { [A]: 300, [B]: 100, [C]: 200 }, part = 'bass', body, status = 200, throws = false } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      cookie: () => cookie,
      storage: () => store(opened),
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

test('returning signed-in player: song, part, minutes and one Play link to that song', async () => {
  await withDom(async (dom) => {
    const { deps: d, calls } = deps({ body: { song: { id: A, label: 'Lucky Ticket' }, minutes_this_week: 12 } });
    await mount(dom, d);
    const card = q(dom, 'pick-up');
    assert.ok(card, 'card shown');
    assert.match(card.textContent, /^Pick up where you left off/);
    assert.equal(q(dom, 'pick-up-title').textContent, 'Lucky Ticket');
    assert.equal(q(dom, 'pick-up-part').textContent, 'Your part: Bass');
    assert.equal(q(dom, 'pick-up-minutes').textContent, '12 minutes played this week');
    const play = q(dom, 'pick-up-play');
    assert.equal(play.tagName, 'A');
    assert.equal(play.getAttribute('href'), `/jobs/${A}`);
    assert.equal(play.textContent, 'Play Lucky Ticket');
    assert.equal(card.querySelectorAll('a').length, 1, 'one Play, nothing else to tap');
    // The request: newest-opened first, and this browser's Monday 00:00 local.
    assert.equal(calls.length, 1);
    const u = new URL(calls[0].url, 'https://x.test');
    assert.equal(u.pathname, '/api/users/me/pick-up');
    assert.equal(u.searchParams.get('ids'), [A, C, B].join(','));
    assert.equal(u.searchParams.get('since'), String(new Date(2026, 11, 21).getTime()));
    assert.equal(calls[0].init.credentials, 'same-origin');
  });
});

test('minutes: 0 is never shown; 1 reads "1 minute"', async () => {
  await withDom(async (dom) => {
    await mount(dom, deps({ body: { song: { id: A, label: 'Song' }, minutes_this_week: 0 } }).deps);
    assert.ok(q(dom, 'pick-up'));
    assert.equal(q(dom, 'pick-up-minutes'), null);
    assert.doesNotMatch(q(dom, 'pick-up').textContent, /\b0 minutes?\b|minute/);
    assert.equal(q(dom, 'pick-up-part').textContent, 'Your part: Bass');
  });
  await withDom(async (dom) => {
    await mount(dom, deps({ body: { song: { id: A, label: 'Song' }, minutes_this_week: 1 } }).deps);
    assert.equal(q(dom, 'pick-up-minutes').textContent, '1 minute played this week');
  });
});

test('no part remembered: the part line is left out, the rest stays', async () => {
  await withDom(async (dom) => {
    await mount(dom, deps({ part: null, body: { song: { id: B, label: 'Song' }, minutes_this_week: 4 } }).deps);
    assert.equal(q(dom, 'pick-up-part'), null);
    assert.doesNotMatch(q(dom, 'pick-up').textContent, /Your part/);
    assert.equal(q(dom, 'pick-up-minutes').textContent, '4 minutes played this week');
    assert.equal(q(dom, 'pick-up-play').getAttribute('href'), `/jobs/${B}`);
  });
  await withDom(async (dom) => {
    await mount(dom, deps({ part: null, body: { song: { id: B, label: 'Song' }, minutes_this_week: 0 } }).deps);
    assert.ok(q(dom, 'pick-up'));
    assert.equal(dom.find('.pick-up-facts'), null, 'no empty facts line');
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
  assert.doesNotMatch(home.html, /pick-up/);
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

test('pure: the view model — fallback title, part and minutes lines, Play href', () => {
  const v = P.pickUpView({ song: { id: A, label: '  ' }, minutes_this_week: 2.9 }, 'keys');
  assert.deepEqual(v, { title: 'Your last song', part: 'Your part: Keys', minutes: '2 minutes played this week', href: `/jobs/${A}` });
  assert.equal(P.pickUpView({ song: { id: A, label: 'x' }, minutes_this_week: 0.5 }, null).minutes, null);
  assert.equal(P.pickUpView({ song: { id: A, label: 'x' }, minutes_this_week: -3 }, 'other').part, null);
  assert.equal(P.pickUpView({ song: null }, 'guitar'), null);
  assert.equal(P.pickUpView(undefined, 'guitar'), null);
});
