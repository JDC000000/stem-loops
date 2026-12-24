// The signed-out sign-up card in the player (29C; 29G funnel check 2026-12-18, item 1: the demo
// had no next step). components/play/PlayerScreen.tsx, reached through PlayerView and JobView:
//   * showSignUpCard's rule: signed out (an href), not closed, and played >= SIGN_UP_AFTER_SEC
//     then paused (the engine's 'ready'; there is no 'paused' status), or the song ended;
//   * rendered: an <aside> with the title, the line and a "Start free" link to the href; none
//     without an href, none while playing, none on a paused page that was never played;
//   * in a DOM: 16 s of 1 s playing steps then a pause shows it; a seek (a jump) is not playing;
//     the close button hides it and remembers that for the session;
//   * JobView passes SIGN_UP_HREF only when signed out; the copy makes no chord promise (DB-17).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs'; // node-safe strict assert: a failing check on an element fails fast, by name (#810)
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');

const graph = buildModuleGraph({
  name: 'play-signup-card',
  entries: ['components/play/Player.tsx', 'app/jobs/[id]/JobView.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement, useEffect } from 'react';
      export const ChordOverlay = (props) => {
        useEffect(() => {
          if (props.onNowNext && globalThis.__nowNext) props.onNowNext(globalThis.__nowNext);
        }, [props.onNowNext]);
        useEffect(() => {
          if (props.onHasChords) props.onHasChords(!globalThis.__noChords);
        }, [props.onHasChords]);
        if (props.view === 'stage' && globalThis.__noChords)
          return typeof props.emptyStage === 'function' ? props.emptyStage(globalThis.__noChordsReason ?? null) : props.emptyStage;
        return createElement('div', { 'data-testid': 'chord-overlay', 'data-view': String(props.view), 'data-position': String(props.positionSec), 'data-simplify': String(props.simplify), 'data-transpose': String(props.transpose), 'data-key': String(props.musicalKey), 'data-playing': String(props.playing) });
      };
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
    'components/JobProgress.tsx': "export function JobProgress() { return null; }",
  },
  packages: {
    'next/link': "import { createElement } from 'react'; export default function Link(p) { return createElement('a', p); }",
  },
});

const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');
const Player = await import(graph.url('components/play/Player.tsx'));
const JobViewMod = await import(graph.url('app/jobs/[id]/JobView.tsx'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
  { startSec: 66, endSec: 104, label: 'verse' },
];
const snap = (over = {}) => ({
  status: 'ready',
  positionSec: 20,
  durationSec: 120,
  stems: STEMS.map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })),
  loop: null,
  degraded: null,
  error: null,
  ...over,
});
const noop = () => {};
const viewProps = (over = {}) => ({
  jobId: 'job-1', phase: { kind: 'ready' }, snapshot: snap(), sections: SECTIONS,
  onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop,
  title: 'Lucky Ticket', bpm: 101.6, musicalKey: 'A# major',
  ...over,
});
const ssr = (over) => renderToStaticMarkup(React.createElement(Player.PlayerView, viewProps(over)));
const decode = (h) => h.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');


function setMedia(desktop) {
  globalThis.matchMedia = () => ({ matches: desktop, addEventListener() {}, removeEventListener() {} });
}
const S = await import(graph.url('components/play/PlayerScreen.tsx'));

test('showSignUpCard: signed out, not closed, and (played >= 15 s then paused) or ended', () => {
  const at = (o) => S.showSignUpCard({ href: '/signup', dismissed: false, playedSec: 20, status: 'ready', ...o });
  assert.equal(S.SIGN_UP_AFTER_SEC, 15);
  assert.equal(at({}), true);
  assert.equal(at({ status: 'ended', playedSec: 0 }), true);
  assert.equal(at({ playedSec: 14.9 }), false);
  assert.equal(at({ playedSec: 15 }), true);
  for (const status of ['playing', 'loading', 'idle', 'error']) assert.equal(at({ status }), false, status);
  assert.equal(at({ href: null }), false);
  assert.equal(at({ href: null, status: 'ended' }), false);
  assert.equal(at({ dismissed: true }), false);
  assert.equal(at({ dismissed: true, status: 'ended' }), false);
});

test('a pause is the engine status the rule reads (review R4 of #1007: there is no "paused" status)', () => {
  // TransportStatus is the full list of statuses the engine can report; PlayEngine.pause() sets 'ready'.
  const types = read('src/lib/play/types.ts');
  const union = types.match(/export type TransportStatus = ([^;]+);/);
  assert.ok(union, 'TransportStatus not found');
  const statuses = [...union[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(statuses.includes('ready') && !statuses.includes('paused'), `statuses: ${statuses}`);
  const pause = read('src/lib/play/engine.ts').match(/\n {2}pause\(\): void \{([\s\S]*?)\n {2}\}/);
  assert.ok(pause, 'PlayEngine.pause() not found');
  assert.match(pause[1], /this\.status = 'ready';/, 'pause() no longer sets ready: update showSignUpCard');
  // Every status the engine can report: the card shows after 20 s played only on a pause or the end.
  const shown = statuses.filter((status) => S.showSignUpCard({ href: '/signup', dismissed: false, playedSec: 20, status }));
  assert.deepEqual(shown.sort(), ['ended', 'ready']);
});

test('the card action is not lime (lime is only for Play)', () => {
  const css = read('src/components/play/Player.module.css');
  const rules = [...css.matchAll(/\.signUp[A-Za-z]*[^{]*\{[^}]*\}/g)].map((m) => m[0]).join('\n');
  assert.ok(rules.length > 0, 'no .signUp rules');
  // The focus ring may use the accent like every other control; fills, text and borders may not.
  const paint = rules.replace(/outline[a-z-]*:[^;}]*/g, '');
  assert.doesNotMatch(paint, /a3e635|--lime|lime|--accent/i);
});

test('DOM: blocked storage (getItem and setItem throw) still shows and closes the card', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    const boom = () => { throw new Error('SecurityError'); };
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: boom, setItem: boom, removeItem: boom } });
    const errors = [];
    const onError = (e) => { errors.push(e.error ?? e.message); e.preventDefault?.(); };
    globalThis.addEventListener?.('error', onError);
    try {
      const host = await dom.mount(React.createElement(Player.PlayerView, viewProps({ signUpHref: '/signup', snapshot: snap({ status: 'ended', positionSec: 120 }) })));
      assert.ok(dom.find('[data-testid="player-signup"]'), 'no card when storage is blocked');
      await dom.act(() => dom.find('[data-testid="player-signup-close"]').click());
      assert.equal(dom.find('[data-testid="player-signup"]'), null, 'close failed when storage is blocked');
      assert.deepEqual(errors.map(String), [], 'blocked storage threw out of the card');
      void host;
      await dom.unmountAll();
    } finally {
      globalThis.removeEventListener?.('error', onError);
      if (real) Object.defineProperty(globalThis, 'sessionStorage', real); else delete globalThis.sessionStorage;
    }
  });
});

test('rendered: the card at the end of the song, with the title, the line and "Start free" to the href', () => {
  const h = decode(ssr({ signUpHref: '/signup', snapshot: snap({ status: 'ended', positionSec: 120 }) }));
  assert.ok(h.includes('data-testid="player-signup"'), 'no card at the end of the song');
  assert.ok(h.includes(S.SIGN_UP_TITLE) && h.includes(S.SIGN_UP_TEXT), 'card copy missing');
  assert.match(h, /<a[^>]*href="\/signup"[^>]*data-testid="player-signup-action"[^>]*>Start free<\/a>/);
  assert.match(h, /<aside[^>]*aria-labelledby="player-signup-title"/);
  assert.match(h, /<button[^>]*aria-label="Close sign-up card"[^>]*data-testid="player-signup-close"/);
});

test('rendered: no card without an href (signed in), while playing, or paused before any play', () => {
  assert.ok(!ssr({ snapshot: snap({ status: 'ended' }) }).includes('player-signup'), 'signed in got a card');
  assert.ok(!ssr({ signUpHref: '/signup', snapshot: snap({ status: 'playing' }) }).includes('player-signup'), 'card while playing');
  assert.ok(!ssr({ signUpHref: '/signup', snapshot: snap({ status: 'ready' }) }).includes('player-signup'), 'card on a never-played pause');
});

test('the copy makes no chord promise (DB-17: chords may be switched off for new songs)', () => {
  assert.doesNotMatch(`${S.SIGN_UP_TITLE} ${S.SIGN_UP_TEXT} ${S.SIGN_UP_ACTION}`, /chord/i);
});

test('DOM: 16 s played then a pause shows the card; close hides it and remembers it for the session', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
    const host = await dom.mount(view('ready', 0));
    for (let t = 0; t <= 16; t++) await dom.rerender(host, view('playing', t));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'card while playing');
    await dom.rerender(host, view('ready', 16));
    assert.ok(dom.find('[data-testid="player-signup"]'), 'no card after 16 s played and a pause');
    await dom.act(() => dom.find('[data-testid="player-signup-close"]').click());
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'close did not hide the card');
    assert.equal(globalThis.sessionStorage.getItem(S.SIGN_UP_DISMISSED_KEY), '1');
    await dom.rerender(host, view('ended', 120));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'a closed card came back at the end');
    await dom.unmountAll();
  });
});

test('DOM: a seek is not playing (0 -> 60 s jump, then a pause: no card); closed stays closed on a new page', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
    const host = await dom.mount(view('playing', 0));
    await dom.rerender(host, view('playing', 60));
    await dom.rerender(host, view('playing', 61));
    await dom.rerender(host, view('ready', 61));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'a seek counted as playing');
    await dom.unmountAll();
  });
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.setItem(S.SIGN_UP_DISMISSED_KEY, '1');
    await dom.mount(React.createElement(Player.PlayerView, viewProps({ signUpHref: '/signup', snapshot: snap({ status: 'ended', positionSec: 120 }) })));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'closed earlier this session, shown again');
    await dom.unmountAll();
  });
});

test('DOM: a loop wrap (a step back) and a seek while paused are not playing (review R1 of #1007, M5/M7)', async () => {
  const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
  // 14 s played, then the loop wraps back 1 s: still 14 s, so a pause shows no card.
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const host = await dom.mount(view('playing', 0));
    for (let t = 1; t <= 14; t++) await dom.rerender(host, view('playing', t));
    await dom.rerender(host, view('playing', 13));
    await dom.rerender(host, view('ready', 13));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'a loop wrap counted as playing');
    await dom.unmountAll();
  });
  // 10 s played, pause, a seek while paused (+1.9 s), then 4 s more: 14 s, no card.
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const host = await dom.mount(view('playing', 0));
    for (let t = 1; t <= 10; t++) await dom.rerender(host, view('playing', t));
    await dom.rerender(host, view('ready', 10));
    await dom.rerender(host, view('ready', 11.9));
    for (let t = 11.9; t <= 15.95; t += 1) await dom.rerender(host, view('playing', t));
    await dom.rerender(host, view('ready', 15.9));
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'the paused seek counted as playing');
    await dom.unmountAll();
  });
});

test('JobView: SIGN_UP_HREF goes to the player only when signed out', () => {
  assert.equal(JobViewMod.SIGN_UP_HREF, '/signup');
  // /signup must stay a route that lands on the Create account form (29B #1010).
  const signupRoute = read('src/app/signup/route.ts');
  assert.match(signupRoute, /signupHref\(/);
  const src = read('src/app/jobs/[id]/JobView.tsx');
  assert.match(src, /\{\.\.\.\(signedIn \? \{\} : \{ signUpHref: SIGN_UP_HREF \}\)\}/);
  const player = read('src/components/play/Player.tsx');
  assert.match(player, /signUpHref=\{signUpHref \?\? null\}/);
});

// 30M audit 12-24: at the end of one of our demos the next step stands where the chords were (DemoEnd.tsx).
const DEMO_1 = '9c5ba587-2222-4222-8222-222222222222';
const DEMO_3 = '3d43d743-2222-4222-8222-222222222222';
const ended = snap({ status: 'ended', positionSec: 120 });

test('the end of a demo: own song first, then the next demo; no strip, and no number or chord promise', () => {
  const h = decode(ssr({ jobId: DEMO_1, signUpHref: '/signup', snapshot: ended }));
  assert.match(h, /<section[^>]*aria-labelledby="demo-end-title"[^>]*aria-live="polite"[^>]*data-testid="player-demo-end"/);
  assert.match(h, /<h2[^>]*id="demo-end-title"/);
  assert.doesNotMatch(h, /<aside[^>]*data-testid="player-signup"/, 'the strip shows as well');
  assert.match(h, /<a[^>]*href="\/signup"[^>]*data-testid="player-signup-action"[^>]*>Start free<\/a>/);
  assert.match(h, /<a[^>]*href="\/demo\/im-asking-you"[^>]*data-testid="player-next-demo"[^>]*>Next demo: I’m Asking You<\/a>/);
  const words = h.match(/<section[^>]*data-testid="player-demo-end"[\s\S]*?<\/section>/)[0].replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(words, /\d|chord/i);
  assert.ok(h.indexOf('data-testid="player-demo-end"') > h.indexOf('data-testid="player-harmony-track"'), 'not in the chord area');
});

test('the end of a demo: the last demo goes back to the first', () => {
  assert.match(decode(ssr({ jobId: DEMO_3, signUpHref: '/signup', snapshot: ended })), /href="\/demo\/lucky-ticket"[^>]*data-testid="player-next-demo"/);
});

test('the end of a demo: signed in, a song that is not one of ours, or a pause: not this', () => {
  assert.doesNotMatch(ssr({ jobId: DEMO_1, snapshot: ended }), /player-signup|player-demo-end/, 'signed in');
  const other = ssr({ signUpHref: '/signup', snapshot: ended });
  assert.match(other, /<aside[^>]*data-testid="player-signup"/);
  assert.doesNotMatch(other, /player-demo-end|player-next-demo/);
});

test('DOM: a pause in a demo keeps the strip; the end has no close button: playing again brings the chords back', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ jobId: DEMO_1, signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
    const host = await dom.mount(view('ready', 0));
    for (let t = 0; t <= 16; t++) await dom.rerender(host, view('playing', t));
    await dom.rerender(host, view('ready', 16));
    assert.equal(dom.find('[data-testid="player-signup"]').tagName, 'ASIDE');
    const replay = dom.find('[data-testid="transport-play"]');
    replay.focus();
    await dom.rerender(host, view('ended', 120));
    assert.equal(globalThis.document.activeElement, replay, 'focus outside the chords was moved');
    assert.equal(dom.find('[data-testid="player-signup"]'), null, 'the strip makes the player\'s CSS leave room for it');
    const card = dom.find('[data-testid="player-demo-end"]');
    const area = dom.find('[data-testid="player-harmony-track"]');
    assert.ok(area.contains(card) && dom.find('[data-testid="chord-overlay"]'), 'the chords stay mounted under it');
    const during = area.className;
    assert.equal(dom.find('[data-testid="player-signup-close"]'), null, 'a lone x over the words');
    assert.equal(card.querySelectorAll('button').length, 0, 'on a phone the replay button stays in its row');
    await dom.rerender(host, view('playing', 0));
    assert.equal(dom.find('[data-testid="player-demo-end"]'), null);
    assert.equal(globalThis.document.activeElement, replay, 'playing again drops the focus');
    assert.notEqual(area.className, during, 'the chords stay hidden after it');
    assert.equal(globalThis.sessionStorage?.getItem(S.SIGN_UP_DISMISSED_KEY) ?? null, null, 'and nothing is put away for the visit');
    await dom.unmountAll();
  });
});

test('DOM: the end of a demo with focus on a chord: focus moves to the chord area, not to the page', async () => {
  await withDom(async (dom) => {
    setMedia(false);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ jobId: DEMO_1, signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
    const host = await dom.mount(view('ready', 0));
    for (let t = 0; t <= 16; t++) await dom.rerender(host, view('playing', t));
    const area = dom.find('[data-testid="player-harmony-track"]');
    const inside = globalThis.document.createElement('button');
    area.appendChild(inside);
    inside.focus();
    assert.equal(globalThis.document.activeElement, inside);
    await dom.rerender(host, view('ended', 120));
    assert.ok(dom.find('[data-testid="player-demo-end"]'));
    assert.equal(globalThis.document.activeElement, area, 'focus stayed on a hidden chord');
    inside.remove();
    await dom.unmountAll();
  });
});

test('DOM, computer: at the end of a demo "Play again" stands in the card, the mixer is put away, and both are back with the song', async () => {
  await withDom(async (dom) => {
    setMedia(true);
    globalThis.sessionStorage?.removeItem(S.SIGN_UP_DISMISSED_KEY);
    const view = (status, positionSec) => React.createElement(Player.PlayerView, viewProps({ jobId: DEMO_1, signUpHref: '/signup', snapshot: snap({ status, positionSec }) }));
    const host = await dom.mount(view('ready', 0));
    for (let t = 0; t <= 16; t++) await dom.rerender(host, view('playing', t));
    const play = () => dom.find('[data-testid="transport-play"]');
    play().focus();
    await dom.rerender(host, view('ended', 120));
    const card = dom.find('[data-testid="player-demo-end"]');
    assert.ok(card.contains(play()), 'the replay button is in a corner, not in the card');
    assert.equal(play().textContent, 'Play again');
    assert.equal(globalThis.document.activeElement, play(), 'the focus went along');
    assert.equal(dom.find('[data-testid="player-signup-close"]'), null);
    assert.ok(dom.find('aside[aria-labelledby="mix-h"]').hasAttribute('data-away'));
    await dom.rerender(host, view('playing', 0));
    assert.ok(dom.find('[data-testid="transport"]').contains(play()));
    assert.equal(globalThis.document.activeElement, play());
    assert.ok(!dom.find('aside[aria-labelledby="mix-h"]').hasAttribute('data-away'));
    await dom.unmountAll();
  });
});
