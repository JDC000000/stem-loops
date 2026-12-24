// Tap a chord to see its shape, through the REAL PlayerView, ChordOverlay and chord loader.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({
  name: 'play-chord-shape',
  entries: ['components/play/Player.tsx', 'components/play/ChordShapeSheet.tsx', 'components/play/PlayerScreen.tsx', 'components/ChordOverlay.tsx'],
  overrides: { 'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}' },
});
const React = (await import('react')).default;
const { PlayerView } = await import(graph.url('components/play/Player.tsx'));
const Sheet = await import(graph.url('components/play/ChordShapeSheet.tsx'));
const { SHAPE_HINT_SEEN_KEY } = await import(graph.url('components/play/PlayerScreen.tsx'));
const { SHAPE_HINT, SHAPE_HINT_MOUSE, ChordOverlay } = await import(graph.url('components/ChordOverlay.tsx'));

const SONG = ['E:min7', 'A:maj', 'N', 'B:7', 'C/3', 'G:maj'].map((label, i) => ({ start_sec: i * 4, end_sec: (i + 1) * 4, label, confidence: 1 }));
const STEMS = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'].map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false }));

async function scene(opts, body) {
  await withDom(async (dom) => {
    globalThis.localStorage.clear();
    globalThis.sessionStorage?.clear();
    for (const [k, v] of Object.entries(opts.stored ?? {})) globalThis.localStorage.setItem(k, v);
    globalThis.matchMedia = (q) => ({ matches: (!!(opts.desktop || opts.tablet) && /min-width: 1024px/.test(q)) || (!!(opts.desktop || opts.mouse) && /pointer: fine/.test(q)), addEventListener() {}, removeEventListener() {} });
    const proto = globalThis.HTMLElement.prototype;
    const own = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
    proto.getBoundingClientRect = function rect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 375, bottom: 420, width: 375, height: 420 };
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
      const body = String(u).includes('/play-chords') ? { signed_url: 'https://r2.example/c.json', expires_in_sec: 60 } : { segments: opts.song ? opts.song.map((label, i) => ({ start_sec: i * 4, end_sec: (i + 1) * 4, label, confidence: 1 })) : SONG };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } };
    };
    try {
      const calls = [];
      const snap = { status: 'playing', positionSec: 1, durationSec: 24, stems: STEMS, loop: null, degraded: null, error: null };
      const el = (over = {}, props = {}) =>
        React.createElement(PlayerView, {
          jobId: 'j', phase: { kind: 'ready' }, snapshot: { ...snap, ...over }, sections: [], title: 'Lucky Ticket', bpm: null, musicalKey: opts.key ?? null,
          onPlay: () => calls.push('play'), onPause: () => calls.push('pause'), onSeek: () => calls.push('seek'), onGain() {}, onMute() {}, onSolo() {}, onLoop() {}, ...props,
        });
      const host = await dom.mount(el(opts.snap));
      for (let i = 0; i < 6; i += 1) await dom.advance(1);
      const q = (id) => dom.find(`[data-testid="${id}"]`);
      const click = (n) => dom.act(() => { n.focus?.(); n.click(); });
      await body({
        dom, calls, q, click,
        tap: (id) => click(q(id)),
        at: (positionSec, over) => dom.rerender(host, el({ positionSec, ...over })),
        song: (jobId) => dom.rerender(host, el({}, { jobId })),
        name: () => q('shape-name')?.textContent,
        cell: (text) => dom.findAll('[data-shape-tap]').find((b) => b.textContent === text),
      });
    } finally {
      if (own) Object.defineProperty(proto, 'getBoundingClientRect', own);
      else delete proto.getBoundingClientRect;
      globalThis.fetch = realFetch;
    }
  });
}

test('a tap on the Now chord shows its shape; the song is not touched', () =>
  scene({}, async (t) => {
    const now = t.q('now-shape');
    assert.equal(now.getAttribute('aria-label'), 'E minor 7, show shape');
    assert.equal(now.tagName, 'BUTTON');
    assert.equal(t.q('shape-sheet'), null);
    await t.tap('now-shape');
    assert.equal(t.name(), 'Em7');
    assert.equal(t.q('shape-diagram').getAttribute('aria-label'), 'E minor 7: strings from low to high: open, 2, 2, open, 3, open');
    assert.equal(t.q('shape-sheet').getAttribute('aria-modal'), null);
    assert.equal(document.activeElement, t.q('shape-close'));
    assert.deepEqual(t.calls, []);
    await t.tap('shape-play');
    assert.deepEqual(t.calls, ['pause']);
    await t.tap('shape-close');
    assert.equal(t.q('shape-sheet'), null);
    assert.equal(document.activeElement, t.q('now-shape'));
  }));

test('a tap on a cell shows that chord, another cell switches, N does nothing', () =>
  scene({}, async (t) => {
    assert.equal(t.cell('A').getAttribute('aria-label').endsWith(', show shape'), true);
    await t.click(t.cell('A'));
    assert.equal(t.name(), 'A');
    await t.at(5);
    assert.equal(t.name(), 'A', 'it stays on the tapped chord');
    await t.click(t.cell('B7'));
    assert.equal(t.name(), 'B7');
    const none = t.dom.findAll('[data-testid^="phone-slot-"]').find((s) => s.textContent === 'N.C.');
    assert.equal(none.tagName, 'SPAN');
    await t.at(9);
    assert.equal(t.q('now-shape'), null, 'no chord sounding: nothing to tap');
  }));

test('a slash chord says whose shape it is; Escape and a tap elsewhere close', () =>
  scene({}, async (t) => {
    await t.at(17);
    await t.tap('now-shape');
    assert.equal(t.name(), 'C/E');
    assert.equal(t.q('shape-bass').textContent, 'Shape for C. Bass note: E.');
    assert.match(t.q('shape-diagram').getAttribute('aria-label'), /^C: /);
    await t.dom.act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    assert.equal(t.q('shape-sheet'), null);
    await t.tap('now-shape');
    await t.click(t.q('player-title'));
    assert.equal(t.q('shape-sheet'), null);
  }));

test('the instrument and Follow are remembered; Keys starts on Piano', async () => {
  await scene({ stored: { 'sl.play.part.v1': 'keys' } }, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.q('shape-tab-piano').getAttribute('aria-pressed'), 'true');
    assert.match(t.q('shape-piano').getAttribute('aria-label'), /E, G, B, D$/);
    await t.tap('shape-tab-ukulele');
    await t.tap('shape-follow');
    assert.equal(localStorage.getItem(Sheet.SHAPE_INSTRUMENT_KEY), 'ukulele');
    assert.equal(localStorage.getItem(Sheet.SHAPE_FOLLOW_KEY), '1');
  });
  await scene({ stored: { [Sheet.SHAPE_INSTRUMENT_KEY]: 'ukulele', [Sheet.SHAPE_FOLLOW_KEY]: '1' } }, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.q('shape-diagram').dataset.frets, '0 2 0 2');
    assert.equal(t.q('shape-name').dataset.live, undefined, 'the tapped chord first');
    await t.at(5);
    assert.equal(t.q('shape-name').dataset.live, 'true');
    assert.equal(t.name(), 'A');
    assert.equal(t.q('shape-diagram').dataset.frets, '2 1 0 0');
  });
});

test('capo: the shape is the one the hand plays', () =>
  scene({ stored: { 'sl.play.transpose.v1.j': '-2' } }, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.name(), 'Dm7');
    assert.equal(t.q('shape-diagram').dataset.frets, 'x x 0 2 1 1');
  }));

test('the sheet and the start card never show together', () =>
  scene({ snap: { status: 'ready', positionSec: 0 } }, async (t) => {
    assert.ok(t.q('start-card'));
    assert.equal(t.q('shape-hint'), null, 'the hint would sit under the card');
    await t.tap('now-shape');
    assert.ok(t.q('shape-sheet'));
    assert.equal(t.q('start-card'), null);
    await t.tap('shape-close');
    assert.ok(t.q('start-card'));
  }));

test('what the sheet covers is inert on a phone; on a desktop a control does its own job', async () => {
  await scene({}, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.q('transport').inert, true);
    await t.tap('shape-close');
    assert.equal(t.q('transport').inert, false);
  });
  await scene({ desktop: true }, async (t) => {
    await t.tap('now-shape');
    await t.tap('transport-play');
    assert.deepEqual(t.calls, ['pause']);
    assert.ok(t.q('shape-sheet'));
  });
});

test('the hint shows until the first tap, on this device', async () => {
  await scene({}, async (t) => {
    assert.equal(t.q('shape-hint').textContent, SHAPE_HINT);
    await t.tap('now-shape');
    assert.equal(t.q('shape-hint'), null);
    assert.equal(localStorage.getItem(SHAPE_HINT_SEEN_KEY), '1');
  });
  await scene({ stored: { [SHAPE_HINT_SEEN_KEY]: '1' } }, async (t) => assert.equal(t.q('shape-hint'), null));
});

test('with a mouse the hint says click', async () => {
  await scene({ mouse: true }, async (t) => {
    assert.equal(t.q('shape-hint').textContent, SHAPE_HINT_MOUSE);
    assert.match(SHAPE_HINT_MOUSE, /^Click a chord/);
  });
});

test('without onShape the chords stay plain text; an editor keeps its tap', () =>
  scene({}, async (t) => {
    const asked = [];
    await t.dom.mount(React.createElement(ChordOverlay, { jobId: 'k', view: 'stage', positionSec: 1 }));
    for (let i = 0; i < 6; i += 1) await t.dom.advance(1);
    const last = () => t.dom.findAll('[data-testid="chord-overlay"]').at(-1);
    assert.equal(last().querySelectorAll('button').length, 0);
    await t.dom.mount(React.createElement(ChordOverlay, { jobId: 'k2', view: 'stage', positionSec: 1, onChordLabelEdit() {}, onShape: (c) => asked.push(c.name) }));
    for (let i = 0; i < 6; i += 1) await t.dom.advance(1);
    await t.click(last().querySelector('[data-testid^="phone-slot-"]'));
    assert.deepEqual(asked, []);
    assert.ok(last().querySelector('[data-testid="chord-popover"]'));
  }));

test('following: a tapped chord shows until the next one sounds', () =>
  scene({ stored: { [Sheet.SHAPE_FOLLOW_KEY]: '1' } }, async (t) => {
    await t.click(t.cell('B7'));
    assert.equal(t.name(), 'B7');
    await t.at(2);
    assert.equal(t.name(), 'B7', 'the same chord still sounds');
    await t.at(5);
    assert.equal(t.name(), 'A');
    assert.match(t.q('shape-next').textContent, /Next/);
    await t.click(t.cell('B7'));
    assert.equal(t.name(), 'B7');
    await t.tap('shape-follow');
    await t.tap('shape-follow');
    assert.equal(t.name(), 'A', 'switched on again: the chord sounding');
  }));

test('on a computer Space still plays and pauses after a click on a chord; the keyboard gets Close', async () => {
  // As a browser does: the press gives the button the focus, unless the page says no.
  const mouse = (n) => {
    if (n.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1 }))) n.focus();
    n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  };
  const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const space = () => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
  await scene({ desktop: true }, async (t) => {
    await t.dom.act(() => mouse(t.q('now-shape')));
    assert.equal(document.activeElement, t.q('shape-sheet'));
    await t.dom.act(space);
    assert.deepEqual(t.calls, ['pause']);
    await t.dom.act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    assert.equal(t.q('shape-sheet'), null);
    await t.dom.act(space);
    assert.deepEqual(t.calls, ['pause', 'pause']);
    assert.equal(t.q('shape-sheet'), null, 'Space did not open it again');
    await t.tap('now-shape');
    assert.equal(document.activeElement, t.q('shape-close'));
    await t.dom.act(escape);
    assert.equal(document.activeElement, t.q('now-shape'), 'the keyboard goes back to the chord');
  });
  // More clicks on chords while it is open, and a small window of a computer.
  for (const opts of [{ desktop: true }, { mouse: true }]) {
    await scene(opts, async (t) => {
      await t.dom.act(() => mouse(t.q('now-shape')));
      await t.dom.act(() => mouse(t.cell('B7')));
      await t.dom.act(() => mouse(t.cell('B7')));
      await t.dom.act(() => mouse(t.q('shape-tab-ukulele')));
      await t.dom.act(() => mouse(t.q('shape-follow')));
      await t.dom.act(() => mouse(t.q('shape-follow')));
      assert.equal(t.name(), 'B7');
      if (opts.desktop) {
        await t.dom.act(space);
        assert.deepEqual(t.calls, ['pause']);
      }
      await t.dom.act(escape);
      await t.dom.act(space);
      assert.equal(t.calls.length, opts.desktop ? 2 : 1);
      assert.equal(t.q('shape-sheet'), null, 'Space did not open it again');
    });
  }
});

test('the cells are not Tab stops, the Now chord is; a cell that has gone hands the focus to it', () =>
  scene({}, async (t) => {
    assert.equal(t.cell('A').tabIndex, -1);
    assert.equal(t.q('now-shape').tabIndex, 0);
    const cell = t.cell('A');
    await t.click(cell);
    cell.remove();
    await t.tap('shape-close');
    assert.equal(document.activeElement, t.q('now-shape'));
  }));

test('opening the menu, where Capo and the chord view are, closes it', async () => {
  for (const desktop of [false, true])
    await scene({ desktop }, async (t) => {
      await t.tap('now-shape');
      await t.click(t.dom.findAll('[data-testid="player"] button').find((b) => /more|menu|options/i.test(b.getAttribute('aria-label') ?? '')));
      assert.equal(t.q('shape-sheet'), null);
    });
});

test('up the neck the fret is named and no nut is drawn; a barre is one bar', () =>
  scene({}, async (t) => {
    const { ChordShapeSheet } = Sheet;
    const show = (label, name) => t.dom.mount(React.createElement(ChordShapeSheet, { chord: { label, name, spoken: name }, now: null, next: null, defaultInstrument: 'guitar', playing: false, canPlay: true, onTogglePlay() {}, onClose() {} }));
    const last = (id) => t.dom.findAll(`[data-testid="shape-sheet"]`).at(-1).querySelector(`[data-testid="${id}"]`);
    await show('G#:dim', 'G♯dim');
    assert.equal(last('shape-fret').textContent, '6fr');
    assert.equal(last('shape-nut'), null);
    await show('F', 'F');
    assert.equal(last('shape-fret'), null);
    assert.ok(last('shape-nut'));
    assert.equal(t.dom.findAll('[data-testid="shape-sheet"]').at(-1).querySelectorAll('[data-testid="shape-barre"]').length, 1);
  }));

test('a new song closes it: the chord it showed is gone', () =>
  scene({}, async (t) => {
    await t.tap('now-shape');
    await t.song('other');
    assert.equal(t.q('shape-sheet'), null);
  }));

test('a finger: on a phone the focus goes back to the chord; on a big touch screen Space does not open it again', async () => {
  const finger = (n) => { n.focus(); n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })); };
  await scene({}, async (t) => {
    await t.dom.act(() => finger(t.q('now-shape')));
    await t.tap('shape-close');
    assert.equal(document.activeElement, t.q('now-shape'));
  });
  await scene({ tablet: true }, async (t) => {
    await t.dom.act(() => finger(t.q('now-shape')));
    await t.tap('shape-close');
    assert.equal(document.activeElement, t.q('player-harmony-track'));
  });
});

test('on a computer the All chords button closes it: its own sheet comes up', () =>
  scene({ desktop: true }, async (t) => {
    await t.tap('now-shape');
    await t.click(t.dom.find('[data-testid="player-body"] [data-opens-sheet]'));
    assert.equal(t.q('shape-sheet'), null);
  }));

test('opened with a key, then a tab clicked with the mouse: the focus leaves Close for the sheet', () =>
  scene({}, async (t) => {
    await t.tap('now-shape');
    assert.equal(document.activeElement, t.q('shape-close'));
    const down = () => new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    for (const id of ['shape-tab-piano', 'shape-follow']) {
      await t.dom.act(() => t.q('shape-close').focus());
      const e = down();
      await t.dom.act(() => t.q(id).dispatchEvent(e));
      assert.equal(e.defaultPrevented, true);
      assert.equal(document.activeElement, t.q('shape-sheet'), id);
    }
    await t.dom.act(() => t.q('player-more').focus());
    await t.dom.act(() => t.q('shape-tab-guitar').dispatchEvent(down()));
    assert.equal(document.activeElement, t.q('player-more'), 'focus outside the sheet stays where it was');
  }));

// Bb F Gm Eb: capo 3 makes them G D Em C.
const FLAT_SONG = { song: ['A#:maj', 'F:maj', 'G:min', 'D#:maj'], key: 'Bb major' };
const openMenu = (t) => t.click(t.q('player-more'));
const saved = () => localStorage.getItem('sl.play.transpose.v1.j');

test('easiest capo in the menu: one tap sets it, another takes it off', () =>
  scene(FLAT_SONG, async (t) => {
    await openMenu(t);
    const pill = () => t.q('easiest-capo');
    assert.equal(pill().textContent, 'Easiest: Capo 3G D Em C. Chords: G, D, E minor, C');
    assert.equal(pill().querySelector('[aria-hidden="true"]').textContent, 'G D Em C');
    assert.equal(pill().getAttribute('aria-pressed'), 'false');
    await t.tap('easiest-capo');
    assert.equal(saved(), '-3');
    assert.equal(t.q('transpose-value').textContent, 'Capo 3');
    assert.equal(t.q('capo-indicator').textContent, 'Capo 3');
    assert.equal(pill().getAttribute('aria-pressed'), 'true');
    assert.match(pill().textContent, /^Easiest: Capo 3G D Em C/, 'the advice does not move with the capo');
    await t.tap('transpose-down');
    assert.equal(pill().getAttribute('aria-pressed'), 'false', 'capo 4 is not the easiest one');
    await t.tap('easiest-capo');
    assert.equal(saved(), '-3');
    await t.tap('easiest-capo');
    assert.equal(saved(), null);
    assert.equal(t.q('transpose-value').textContent, 'Off');
  }));

test('easiest capo: a song that needs none says so; no advice for a part a capo is no use to', async () => {
  await scene({}, async (t) => {
    await openMenu(t);
    assert.equal(t.q('easiest-none').textContent, 'No capo needed');
    assert.equal(t.q('easiest-capo'), null);
  });
  for (const [part, shown] of [['keys', false], ['bass', false], ['drums', false], ['guitar', true], ['vocals', true]])
    await scene({ ...FLAT_SONG, stored: { 'sl.play.part.v1': part } }, async (t) => {
      await openMenu(t);
      assert.equal(t.q('easiest-capo') !== null, shown, part);
      assert.ok(t.q('transpose-group'), 'the stepper stays for every part');
    });
});

test('easiest capo in the sheet: the tapped chord turns into its easier shape and back, the sheet stays', () =>
  scene(FLAT_SONG, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.name(), 'B♭');
    assert.equal(t.q('shape-capo').textContent, 'Easiest: Capo 3');
    assert.equal(t.q('shape-capo').getAttribute('aria-pressed'), 'false');
    await t.tap('shape-capo');
    assert.equal(saved(), '-3');
    assert.equal(t.name(), 'G');
    assert.equal(t.q('shape-diagram').dataset.frets, '3 2 0 0 0 3');
    assert.equal(t.q('shape-capo').getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, t.q('shape-capo'), 'the keyboard stays on it');
    await t.tap('shape-capo');
    assert.equal(saved(), null);
    assert.equal(t.name(), 'B♭');
    assert.deepEqual(t.calls, [], 'the song is not touched');
  }));

test('easiest capo in the sheet: only on Guitar, only when one helps, not over a capo the player chose', async () => {
  await scene(FLAT_SONG, async (t) => {
    await t.tap('now-shape');
    for (const id of ['ukulele', 'piano']) {
      await t.tap(`shape-tab-${id}`);
      assert.equal(t.q('shape-capo'), null, id);
    }
    await t.tap('shape-tab-guitar');
    assert.ok(t.q('shape-capo'));
  });
  await scene({}, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.q('shape-capo'), null);
  });
  for (const [semis, shown] of [['-1', false], ['2', false], ['-3', true]])
    await scene({ ...FLAT_SONG, stored: { 'sl.play.transpose.v1.j': semis } }, async (t) => {
      await t.tap('now-shape');
      assert.equal(t.q('shape-capo') !== null, shown, semis);
    });
});

test('easiest capo in the sheet, following: a held tapped chord stays the tapped chord; the live chord stays live', () =>
  scene({ ...FLAT_SONG, stored: { [Sheet.SHAPE_FOLLOW_KEY]: '1' } }, async (t) => {
    await t.click(t.cell('Gm'));
    await t.at(2);
    await t.tap('shape-capo');
    await t.at(2.5);
    assert.equal(t.name(), 'Em', 'B♭ still sounds: the tapped Gm, at capo 3');
    await t.tap('shape-capo');
    await t.at(3);
    assert.equal(t.name(), 'Gm', 'and back');
    await t.tap('shape-capo');
    await t.at(5);
    assert.equal(t.name(), 'D', 'the next chord sounds: F at capo 3');
    await t.tap('shape-capo');
    await t.at(5.5);
    assert.equal(t.name(), 'F', 'live stays live');
    assert.equal(t.q('shape-name').dataset.live, 'true');
  }));

test('easiest capo reads the chords as shown: Simple and Detailed can differ', async () => {
  // Detailed: F is 4 s of 48 (under a tenth), Fmaj7 is open: no capo. Simple joins Fmaj7 and F into 8 s of F: capo 5.
  const song = { song: ['C:maj', 'F:maj7', 'F:maj', 'G:maj', 'A:min', 'C:maj', 'G:maj', 'A:min', 'C:maj', 'G:maj', 'C:maj', 'G:maj'], key: 'C major' };
  await scene({ ...song, stored: { 'sl.play.chordMode.v1': 'detailed' } }, async (t) => {
    await openMenu(t);
    assert.equal(t.q('easiest-none').textContent, 'No capo needed');
  });
  await scene({ ...song, stored: { 'sl.play.chordMode.v1': 'simple' } }, async (t) => {
    await openMenu(t);
    assert.match(t.q('easiest-capo').textContent, /^Easiest: Capo 5/);
  });
});

test('easiest capo in the sheet: capo on and off gives the chord back exactly as tapped, with no key known', () =>
  scene({ song: ['Bb:maj', 'F:maj', 'G:min', 'Eb:maj'] }, async (t) => {
    await t.tap('now-shape');
    assert.equal(t.name(), 'B♭');
    await t.tap('shape-capo');
    assert.equal(t.name(), 'G');
    await t.tap('shape-capo');
    assert.equal(t.name(), 'B♭');
  }));

test('easiest capo in the sheet: a mouse press on it leaves Close for the sheet, so Space still plays', () =>
  scene(FLAT_SONG, async (t) => {
    await t.tap('now-shape');
    assert.equal(document.activeElement, t.q('shape-close'));
    const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await t.dom.act(() => t.q('shape-capo').dispatchEvent(e));
    assert.equal(e.defaultPrevented, true);
    assert.equal(document.activeElement, t.q('shape-sheet'));
  }));
