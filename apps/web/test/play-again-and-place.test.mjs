// The player's two ends, through the REAL screen (PlayerView, fake engine state):
//   * "continue where you stopped" (lib/play/resume.ts): which songs open at their place, how to go back
//     to the beginning, what is written while the song plays, and who is left out;
//   * the card at the end of a song and of a set (components/play/EndCard.tsx);
//   * the styles that a tap may not leave lit.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { RESUME_KEY } from '../src/lib/play/resume.ts';
import { PART_STORAGE_KEY } from '../src/lib/play/presets.ts';

const graph = buildModuleGraph({
  name: 'play-again-and-place',
  entries: ['components/play/Player.tsx', 'lib/play/auto-next.ts'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = (p) => createElement('div', { 'data-view': p.view, 'data-position': String(p.positionSec), 'data-section-only': String(p.sectionOnly) });
      export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
  },
});
const React = (await import('react')).default;
const Player = await import(graph.url('components/play/Player.tsx'));
const auto = await import(graph.url('lib/play/auto-next.ts'));

const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const SECTIONS = [
  { startSec: 0, endSec: 9, label: 'intro' },
  { startSec: 9, endSec: 47, label: 'verse' },
  { startSec: 47, endSec: 66, label: 'chorus' },
  { startSec: 66, endSec: 104, label: 'verse' },
];
const stems = STEMS.map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false }));
const place = () => JSON.parse(globalThis.localStorage.getItem(RESUME_KEY) ?? '{}');
const remember = (jobId, at, name = 'Section 3') => globalThis.localStorage.setItem(RESUME_KEY, JSON.stringify({ ...place(), [jobId]: { at, name, saved: 1 } }));

/** The screen over an engine that does what it is told; `set` moves it by hand. */
async function scene(opts, body) {
  await withDom(async (dom) => {
    globalThis.matchMedia = (q) => ({ matches: opts.desktop === true && q.startsWith('(min-width: 1024px)'), addEventListener() {}, removeEventListener() {} });
    globalThis.localStorage.removeItem(RESUME_KEY);
    globalThis.localStorage.removeItem(PART_STORAGE_KEY);
    opts.before?.();
    const calls = [];
    let ctl;
    function Rig({ jobId = 'job-1', phase = { kind: 'ready' }, ...over }) {
      const [s, setS] = React.useState({ status: 'ready', positionSec: 0, durationSec: 120, stems, loop: null, degraded: null, error: null, ...opts.snapshot });
      const set = (o) => setS((x) => ({ ...x, ...o }));
      ctl = { set, s };
      const did = (name, go) => (a) => { calls.push(a === undefined ? [name] : [name, a]); go?.(a); };
      return React.createElement(Player.PlayerView, {
        jobId, phase, snapshot: s, sections: opts.sections ?? SECTIONS, title: 'Loretta Lynn - Fist City', bpm: null, musicalKey: null,
        onPlay: did('play', () => set({ status: 'playing' })), onPause: did('pause', () => set({ status: 'ready' })),
        onSeek: did('seek', (positionSec) => setS((x) => ({ ...x, positionSec, status: x.status === 'ended' ? 'ready' : x.status }))),
        onLoop: did('loop', (loop) => set({ loop })), onGain() {}, onMute() {}, onSolo() {},
        ...opts.props, ...over,
      });
    }
    const host = await dom.mount(React.createElement(Rig, opts.first ?? {}));
    await dom.act();
    const q = (id) => dom.find(`[data-testid="${id}"]`);
    const t = {
      dom, calls, q,
      tap: async (id) => { await dom.act(() => { q(id).focus(); q(id).click(); }); await dom.act(); },
      set: (o) => dom.act(() => ctl.set(o)),
      state: () => ctl.s,
      render: (p) => dom.rerender(host, React.createElement(Rig, p)),
      seeks: () => calls.filter((c) => c[0] === 'seek').map((c) => c[1]),
      focus: () => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName,
    };
    try {
      await body(t);
    } finally {
      await dom.unmountAll();
      globalThis.localStorage.removeItem(RESUME_KEY);
    }
  }, opts.url ? { url: opts.url } : undefined);
}

// ── the place you stopped ───────────────────────────────────────────────────

test('a song opens at the section it was left in, and one tap goes back to the beginning', async () => {
  await scene({ before: () => remember('job-1', 47) }, async (t) => {
    assert.deepEqual(t.calls, [['seek', 47]], 'moved there, not started');
    assert.equal(t.q('start-card'), null, 'nothing is asked over it');
    assert.equal(t.q('player-from-start').textContent, 'Start from the beginning');
    await t.tap('player-from-start');
    assert.deepEqual(t.seeks(), [47, 0]);
    assert.equal(t.q('player-from-start'), null);
    assert.equal(t.focus(), 'transport-play');
    assert.equal(t.state().status, 'ready');
  });
});

test('"Start from the beginning" is there only until something happens: Play, or a move', async () => {
  for (const go of [(t) => t.tap('transport-play'), (t) => t.set({ positionSec: 50 })])
    await scene({ before: () => remember('job-1', 47) }, async (t) => {
      assert.ok(t.q('player-from-start'));
      await go(t);
      assert.equal(t.q('player-from-start'), null);
      assert.deepEqual(t.seeks(), [47], 'nothing moved it again');
    });
});

test('the place is a section start as the song is now: a corrected song opens on its new line', async () => {
  await scene({ before: () => remember('job-1', 50) }, async (t) => assert.deepEqual(t.seeks(), [47]));
  await scene({ before: () => remember('job-1', 5) }, async (t) => {
    assert.deepEqual(t.seeks(), [], 'the first section is the beginning');
    assert.equal(t.q('player-from-start'), null);
  });
  await scene({ before: () => remember('job-1', 110), snapshot: { durationSec: 60 } }, async (t) => assert.deepEqual(t.seeks(), [47], 'the last section there still is'));
  await scene({ before: () => remember('job-1', 47), sections: [] }, async (t) => assert.deepEqual(t.seeks(), []));
});

test('while the song loads the chords already stand at that place, and nothing is moved or written', async () => {
  await scene({ before: () => remember('job-1', 47), first: { phase: { kind: 'loading', loaded: 2, total: 6 } }, snapshot: { status: 'idle', durationSec: 0 } }, async (t) => {
    assert.equal(t.dom.find('[data-view="stage"]').dataset.position, '47');
    assert.deepEqual(t.calls, []);
    assert.equal(place()['job-1'].at, 47);
    await t.render({ phase: { kind: 'ready' } });
    await t.set({ status: 'ready', durationSec: 120 });
    await t.dom.act();
    assert.deepEqual(t.seeks(), [47]);
  });
});

test('the saved place is not lost while the engine still says 0:00 on its way there', async () => {
  const asked = [];
  await scene({ before: () => remember('job-1', 47), props: { onSeek: (s) => asked.push(s) } }, async (t) => {
    assert.deepEqual(asked, [47]);
    assert.equal(t.state().positionSec, 0, 'told to go there, not there yet');
    assert.equal(place()['job-1']?.at, 47, 'a page closed now still remembers it');
    await t.set({ positionSec: 47 });
    assert.equal(place()['job-1'].at, 47);
    await t.set({ positionSec: 0 });
    assert.deepEqual(place(), {}, 'back at the beginning by hand: forgotten, as before');
  });
});

test('a visitor\'s demo and the home page\'s demo open at 0:00 and leave no trace', async () => {
  for (const props of [{ signUpHref: '/signup' }, { onBack: () => {} }])
    await scene({ before: () => remember('job-1', 47), props }, async (t) => {
      assert.deepEqual(t.seeks(), []);
      assert.equal(t.q('player-from-start'), null);
      await t.set({ status: 'playing', positionSec: 70 });
      assert.deepEqual(place(), { 'job-1': { at: 47, name: 'Section 3', saved: 1 } }, 'not written either');
    });
});

test('the next song of a set starts by itself, from its beginning', async () => {
  auto.requestNext('job-1');
  try {
    await scene({ before: () => remember('job-1', 47) }, async (t) => {
      assert.deepEqual(t.seeks(), []);
      assert.equal(t.state().status, 'playing');
    });
  } finally {
    auto.dropNext();
  }
});

test('the place is written as each section starts, with the name on the screen, and forgotten at the end', async () => {
  await scene({}, async (t) => {
    await t.set({ status: 'playing', positionSec: 3 });
    assert.deepEqual(place(), {}, 'the first section is the beginning');
    await t.set({ positionSec: 12 });
    assert.deepEqual([place()['job-1'].at, place()['job-1'].name], [9, 'Section 2']);
    await t.set({ positionSec: 60 });
    assert.deepEqual([place()['job-1'].at, place()['job-1'].name], [47, 'Section 3']);
    await t.set({ status: 'ready' });
    assert.equal(place()['job-1'].at, 47, 'a pause keeps it');
    await t.set({ positionSec: 2 });
    assert.deepEqual(place(), {}, 'back at the beginning: nothing to continue');
    await t.set({ status: 'playing', positionSec: 70 });
    assert.equal(place()['job-1'].at, 66);
    await t.set({ status: 'ended', positionSec: 120 });
    assert.deepEqual(place(), {}, 'finished');
  });
});

test('another song on the same page: the old song\'s position is not written over the new song\'s place', async () => {
  await scene({ before: () => remember('job-2', 9, 'Verse') }, async (t) => {
    await t.set({ status: 'playing', positionSec: 70 });
    await t.render({ jobId: 'job-2' }); // the engine still says 1:10 of the old song
    assert.equal(place()['job-1'].at, 66);
    assert.equal(place()['job-2'].at, 9);
    assert.deepEqual(t.seeks(), [], 'and the old song is not moved');
    // The new one loads: it opens where it was left.
    await t.render({ jobId: 'job-2', phase: { kind: 'loading', loaded: 1, total: 6 } });
    await t.set({ status: 'ready', positionSec: 0 });
    await t.render({ jobId: 'job-2' });
    await t.dom.act();
    assert.deepEqual(t.seeks(), [9]);
    assert.equal(place()['job-1'].at, 66);
  });
});

test('blocked storage: the song opens at 0:00 and plays', async () => {
  await scene({
    before: () => {
      const proto = Object.getPrototypeOf(globalThis.localStorage);
      const was = proto.setItem;
      proto.setItem = () => { throw new Error('QuotaExceededError'); };
      setTimeout(() => { proto.setItem = was; }, 0);
    },
  }, async (t) => {
    await t.set({ status: 'playing', positionSec: 70 });
    assert.ok(t.q('transport-play'));
  });
});

// ── the end of the song ─────────────────────────────────────────────────────

const ended = async (t) => {
  await t.set({ status: 'ended', positionSec: 120 });
};

test('the end card comes after the last chord has rung out: the song, its artist, one more thing to do; Play again is the green button', async () => {
  await scene({}, async (t) => {
    await ended(t);
    assert.equal(t.q('end-card'), null, 'not at once');
    await t.dom.advance(700);
    const card = t.q('end-card');
    assert.equal(card.querySelector('h2').textContent, 'Fist City');
    assert.equal(card.querySelector('p').textContent, 'Loretta Lynn');
    assert.deepEqual([...card.querySelectorAll('button, a')].map((b) => b.textContent), ['Loop a section']);
    assert.equal(t.focus(), 'BODY', 'it takes no focus');
    assert.equal(t.q('section-strip'), null, 'nothing half-shown under it');
    assert.equal(t.q('transport-play').textContent, 'Play again');
    assert.equal(t.q('transport-restart'), null, 'the green button does that');
    assert.ok(t.q('transport-play').parentElement.hasAttribute('data-end-card'), 'Loop and Speed are away: Loop a section does that');
    assert.equal(t.q('part-change'), null, 'nothing to change or mix until it plays');
    assert.equal(t.q('transport-mix'), null);
    await t.tap('transport-play');
    assert.equal(t.state().status, 'playing');
    assert.equal(t.q('end-card'), null);
  });
});

test('Loop a section: pick one, and it loops from its start; Cancel goes back; the focus stays on the card, then on Play', async () => {
  await scene({}, async (t) => {
    await ended(t);
    await t.dom.advance(700);
    await t.tap('end-loop');
    assert.equal(t.q('end-card').querySelector('h2').textContent, 'Which section?');
    assert.deepEqual(t.dom.findAll('[data-testid="end-card"] [role="group"] button').map((b) => b.textContent), ['Section 10:00', 'Section 20:09', 'Section 30:47', 'Section 41:06']);
    assert.equal(t.focus(), 'end-loop-0');
    await t.tap('end-loop-cancel');
    assert.equal(t.focus(), 'end-loop');
    await t.tap('end-loop');
    t.calls.length = 0;
    await t.tap('end-loop-2');
    assert.deepEqual(t.calls, [['loop', { startSec: 47, endSec: 66 }], ['seek', 47], ['play']]);
    assert.equal(t.q('transport-loop').textContent, 'Loop Section 3');
    assert.equal(t.q('end-card'), null);
    assert.equal(t.focus(), 'transport-play');
  });
});

test('one section, or none: nothing to pick, so it is not offered', async () => {
  for (const sections of [[], SECTIONS.slice(0, 1)])
    await scene({ sections }, async (t) => {
      await ended(t);
      await t.dom.advance(700);
      assert.ok(t.q('end-card'));
      assert.equal(t.q('end-loop'), null);
    });
});

test('a seek back takes the card away, and an open Mix sheet keeps it from coming', async () => {
  await scene({}, async (t) => {
    await ended(t);
    await t.dom.advance(700);
    await t.set({ status: 'ready', positionSec: 30 });
    assert.equal(t.q('end-card'), null);
    assert.ok(t.q('part-change') && !t.q('transport-play').parentElement.hasAttribute('data-end-card'), 'every control is back');
    await t.tap('transport-mix');
    await ended(t);
    await t.dom.advance(700);
    assert.equal(t.q('end-card'), null);
  });
});

const SET_URL = { url: 'http://localhost:3000/jobs/job-1?set=demo' };
const item = (n, state = 'ready') => ({ item_id: `i${n}`, position: n, source: 'demo', title: `Artist ${n} - Song ${n}`, state, job_id: state === 'ready' ? `job-${n}` : null });
const withSet = async (items, body) => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ list: { id: 'demo', name: 'Friday at the Legion', is_demo: true, items } }) });
  try {
    await scene(SET_URL, async (t) => {
      for (let i = 0; i < 4; i += 1) await t.dom.act();
      await body(t);
    });
  } finally {
    if (had) globalThis.fetch = real;
    else delete globalThis.fetch;
  }
};

test('the last song of a set: Play is for the set, this song is a line on the card, and there is a way back to the set', async () => {
  await withSet([item(2), item(1)], async (t) => {
    await ended(t);
    await t.dom.advance(1300);
    const card = t.q('end-card');
    assert.equal(card.querySelector('h2').textContent, 'That’s the set.');
    assert.equal(card.querySelector('p').textContent, 'Friday at the Legion');
    assert.equal(t.q('end-loop'), null, 'the set is over, not one song');
    assert.equal(t.q('end-back').getAttribute('href'), '/sets/demo');
    assert.equal(t.q('transport-play').textContent, 'Play the set');
    await t.tap('end-song-again');
    assert.deepEqual(t.calls.slice(-2), [['seek', 0], ['play']]);
    assert.equal(t.q('end-card'), null);
    assert.equal(t.focus(), 'transport-play');
  });
});

test('a set of one song: the green button plays that song again, and nothing says it twice', async () => {
  await withSet([item(1)], async (t) => {
    await ended(t);
    await t.dom.advance(1300);
    assert.equal(t.q('transport-play').textContent, 'Play again');
    assert.equal(t.q('end-song-again'), null);
    assert.ok(t.q('end-back'));
  });
});

// ── the sheets ──────────────────────────────────────────────────────────────

test('the part and Speed sheets open on what is on now, and give the focus back to their button', async () => {
  await scene({ before: () => globalThis.localStorage.setItem(PART_STORAGE_KEY, 'bass'), props: { onSpeed: () => {} }, snapshot: { playbackRate: 0.9, stems: stems.map((s) => (s.name === 'bass' ? { ...s, muted: true } : s)) } }, async (t) => {
    for (const [button, sheet, on, pressed] of [['part-change', 'part-sheet', 'part-pick-bass', ['Bass']], ['transport-speed', 'speed-sheet', 'speed-90', ['90%']]]) {
      await t.tap(button);
      assert.equal(t.focus(), on);
      assert.deepEqual(t.dom.findAll(`[data-testid="${sheet}"] [aria-pressed="true"]`).map((b) => b.textContent), pressed);
      await t.dom.keydown('Escape', { target: document.activeElement });
      await t.dom.act();
      assert.equal(t.q(sheet), null);
      assert.equal(t.focus(), button);
    }
  });
});

// Review R2 of #1109: on touch a tapped button must not stay lit, so every :hover rule in these
// files sits inside an @media block that requires (hover: hover).
for (const file of ['StartCard.module.css', 'PartLine.module.css', 'PracticeSheets.module.css', 'EndCard.module.css'])
  test(`${file}: every :hover rule is inside @media (hover: hover)`, () => {
    const css = readFileSync(new URL(`../src/components/play/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    let outside = '';
    const stack = [];
    for (let i = 0; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') {
        const head = css.slice(Math.max(css.lastIndexOf('}', i - 1), css.lastIndexOf(';', i - 1), css.lastIndexOf('{', i - 1)) + 1, i);
        stack.push(/@media[^{]*\(hover:\s*hover\)/.test(head));
      } else if (ch === '}') stack.pop();
      if (!stack.includes(true)) outside += ch;
    }
    assert.equal(stack.length, 0, `${file}: unbalanced braces`);
    assert.ok(css.includes(':hover'), `${file}: no :hover rule at all`);
    assert.doesNotMatch(outside, /:hover/, `${file}: a :hover rule outside @media (hover: hover)`);
  });

// ── the same on a computer ──────────────────────────────────────────────────

test('computer: at the end the green button stands in the card under the name, keeps the focus, and the mixer is put away', async () => {
  await scene({ desktop: true }, async (t) => {
    const aside = () => t.dom.find('aside[aria-labelledby="mix-h"]');
    await t.set({ status: 'playing', positionSec: 119 });
    t.q('transport-play').focus();
    await t.set({ status: 'ended', positionSec: 120 });
    assert.ok(t.q('transport').contains(t.q('transport-play')), 'the last chord rings out first');
    await t.dom.advance(700);
    const card = t.q('end-card');
    assert.ok(card.contains(t.q('transport-play')));
    assert.equal(t.dom.findAll('[data-testid="transport-play"]').length, 1, 'one green button');
    const order = [...card.querySelectorAll('h2, [data-testid="transport-play"], [data-testid="end-loop"]')].map((e) => e.getAttribute('data-testid') ?? e.tagName);
    assert.deepEqual(order, ['H2', 'transport-play', 'end-loop']);
    assert.equal(t.focus(), 'transport-play');
    assert.ok(aside().hasAttribute('data-away'));
    // Picking a section keeps it in the card.
    await t.tap('end-loop');
    assert.ok(t.q('end-card').contains(t.q('transport-play')));
    await t.tap('end-loop-1');
    assert.equal(t.q('end-card'), null);
    assert.ok(t.q('transport').contains(t.q('transport-play')), 'back in its row');
    assert.equal(t.focus(), 'transport-play', 'with the focus');
    assert.ok(!aside().hasAttribute('data-away'));
  });
});

test('computer: focus in the mixer when the song ends goes to the green button; a tap on it plays from the start', async () => {
  await scene({ desktop: true }, async (t) => {
    await t.set({ status: 'playing', positionSec: 119 });
    t.dom.find('aside[aria-labelledby="mix-h"] button').focus();
    await t.set({ status: 'ended', positionSec: 120 });
    await t.dom.advance(700);
    assert.equal(t.focus(), 'transport-play');
    t.calls.length = 0;
    await t.tap('transport-play');
    assert.deepEqual(t.calls.slice(0, 2), [['seek', 0], ['play']]);
    assert.equal(t.q('end-card'), null);
    assert.equal(t.focus(), 'transport-play');
  });
});

test('computer: what is put away keeps its room, so nothing moves', () => {
  const css = (f) => readFileSync(new URL(`../src/components/play/${f}`, import.meta.url), 'utf8');
  assert.match(css('Player.module.css'), /\.aside\[data-away\] \{ visibility: hidden; \}/);
  assert.match(css('Transport.module.css'), /\.playGap \{ flex: none; width: 128px; height: 56px; \}/);
});

test('the bar of a finished song is put away on a phone and a computer, and the focus on it goes to the green button', async () => {
  for (const desktop of [false, true])
    await scene({ desktop }, async (t) => {
      await t.set({ status: 'playing', positionSec: 119 });
      assert.ok(!t.q('transport').hasAttribute('data-end-card'));
      t.q('transport-seek').focus();
      await t.set({ status: 'ended', positionSec: 120 });
      await t.dom.advance(700);
      assert.ok(t.q('transport').hasAttribute('data-end-card'), `computer: ${desktop}`);
      assert.ok(t.q('transport-seek'), 'only hidden: it keeps its room');
      assert.ok(t.q('player-harmony-track').hasAttribute('data-over'));
      assert.equal(t.focus(), 'transport-play');
      await t.tap('transport-play');
      assert.ok(!t.q('transport').hasAttribute('data-end-card'));
      assert.ok(!t.q('player-harmony-track').hasAttribute('data-over'));
    });
  const css = (f) => readFileSync(new URL(`../src/components/play/${f}`, import.meta.url), 'utf8');
  assert.match(css('Transport.module.css'), /\.root\[data-end-card\] \.seek \{ visibility: hidden; \}/);
});

test('computer: the end cards are centred on the window, with a 40 px title and a green button of 320 px', () => {
  const css = (f) => readFileSync(new URL(`../src/components/play/${f}`, import.meta.url), 'utf8');
  const player = css('Player.module.css');
  assert.match(player, /\.body:has\(\[data-over\]\) \{ position: relative; \}/);
  assert.match(player, /\.chords\[data-over\] \{ position: static; \}/);
  assert.match(player, /\.main:has\(\[data-over\]\) > \[data-testid='transport'\] \{ border-color: transparent; \}/, 'no hairline is left behind the end card');
  assert.match(player, /\.main:has\(\[data-over\]\) > \[data-testid='transport'\] > :not\(\[data-testid='transport-hint'\]\) \{ visibility: hidden; \}/, 'the controls go, their hint stays');
  assert.doesNotMatch(player, /:has\(\[data-over\]\) > \[data-testid='transport'\] \{[^}]*visibility: hidden/, 'the whole bar is never hidden: the hint is in it');
  for (const f of ['EndCard.module.css', 'DemoEnd.module.css']) {
    const wide = css(f).split('@media (min-width: 1024px) and (min-height: 500px) {')[1];
    assert.match(wide, /\.title \{ font-size: 40px; \}/, f);
    assert.match(wide, /320px/, f);
  }
});

test('computer: a dialog has the same 20 px on its four sides, in the player and in the set lists', () => {
  const css = (f) => readFileSync(new URL(`../src/components/${f}`, import.meta.url), 'utf8');
  const query = '@media (min-width: 1024px) and (min-height: 500px)';
  assert.match(css('play/Sheet.module.css').split(`${query} {`)[1], /\.sheet \{[^}]*\bpadding: 20px;/);
  // "Close" is 44 px high: the title's row is exactly that high, so the title and "Close" share one middle line.
  assert.ok(css('play/Player.module.css').includes(`${query} { .sheetHead { min-height: 44px; } }`));
  // No sheet brings its own padding back, and the room for the focus outline is not added to the 20 px.
  assert.doesNotMatch(css('play/PracticeSheets.module.css'), /\.small > \[role='dialog'\] \{[^}]*padding/);
  assert.ok(css('setlists/SetLists.module.css').includes('.sheetBody { margin: 0 -4px -4px; padding: 4px; }'));
});
