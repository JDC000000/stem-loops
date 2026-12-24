// The chord sheet (components/ChordSheet.tsx): "All chords" in the player and the chords of a shared
// song. The real component over the real model (buildPhoneModel), in happy-dom. What needs a layout
// engine (names that fit, tap sizes, eight bars across) is measured in real Chromium by
// packages/web-browser-gate: chord-chip-fit.test.mjs and chord-sheet-tap.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withDom } from './helpers/dom.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { loadChordOverlay } from './helpers/load-chord-overlay.mjs';
import { observationsToRuns } from '../src/components/ChordOverlay.helpers.ts';
import { NO_CHORDS_FOUND } from '../src/components/ChordOverlay.helpers.ts';
import { buildPhoneModel, cellIndexAt } from '../src/components/ChordPhone.helpers.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const React = (await import('react')).default;
const { renderToString } = await import('react-dom/server');
const { ChordOverlay, ChordSheet, barJumpSec, FOLLOW_PAUSE_MS } = await loadChordOverlay();
// Loaded before the first test runs: a module that loads during one leaves its globals behind.
const graph = buildModuleGraph({
  name: 'chord-sheet-player',
  entries: ['components/play/Player.tsx'],
  overrides: { 'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}' },
});
const Player = await import(graph.url('components/play/Player.tsx'));

const BAR = 2; // 120 BPM, 4/4
const GRID = { beatSec: BAR / 4, anchorSec: 0, measured: true };
const obs = (startSec, endSec, label) => ({ startSec, endSec, label, confidence: 1 });
/** 12 bars: one chord a bar, but the second bar has two. */
const NAMES = ['C:maj', 'G:maj', 'A:min', 'F:maj', 'C:maj', 'G:maj', 'F:maj', 'G:7', 'A:min', 'F:maj', 'C:maj', 'G:maj'];
const SONG = NAMES.flatMap((n, i) => (i === 1 ? [obs(2, 3, 'G:maj'), obs(3, 4, 'E:min')] : [obs(i * BAR, (i + 1) * BAR, n)]));
const SECTIONS = [{ startSec: 0, endSec: 12, label: 'verse', name: 'Verse 1' }, { startSec: 12, endSec: 24, label: 'chorus', name: 'Chorus 1' }];

const setup = (song = SONG, grid = GRID, sections = SECTIONS) => {
  const runs = observationsToRuns(song);
  return { runs, model: buildPhoneModel(runs, grid, sections, Math.max(...song.map((o) => o.endSec))) };
};
const mark = { bar: (on) => (on ? { outline: '2px solid gold' } : {}), chord: (on) => (on ? { color: 'gold' } : {}) };
const sheet = (props) => React.createElement(ChordSheet, { current: -1, activeIdx: -1, mark, ...props });
const bars = (dom) => dom.findAll('[data-testid^="sheet-bar-"]');
const lines = (dom) => dom.findAll('.line').map((l) => [...l.children].map((b) => [...b.children].map((c) => c.textContent).join(' ')));

test('a heading per section with its time, four bars to a line, every chord of a bar in it', async () => {
  await withDom(async (dom) => {
    await dom.mount(sheet(setup()));
    assert.equal(dom.find('[data-testid="chord-sheet"]').dataset.mode, 'bars');
    const heads = dom.findAll('.heading').map((h) => h.textContent);
    assert.equal(heads.length, 2);
    assert.match(heads[0], /^Verse 1 \u00b7 0:00$/);
    assert.match(heads[1], /^Chorus 1 \u00b7 0:12$/);
    // Six bars, then six: the chorus starts a line of its own.
    assert.deepEqual(lines(dom), [['C', 'G Em', 'Am', 'F'], ['C', 'G'], ['F', 'G7', 'Am', 'F'], ['C', 'G']]);
    assert.match(bars(dom)[1].getAttribute('aria-label'), /^Bar 2 of 6, Verse.*: G, E minor$/);
    assert.equal(dom.findAll('[aria-current]').length, 0, 'nothing plays, nothing is marked');
    await dom.unmountAll();
  });
});

test('no detected sections: no headings, the bars all the same', async () => {
  await withDom(async (dom) => {
    await dom.mount(sheet(setup(SONG, GRID, [])));
    assert.equal(dom.findAll('.heading').length, 0);
    assert.deepEqual(lines(dom).map((l) => l.length), [4, 4, 4]);
    await dom.unmountAll();
  });
});

test('bars before the first section stand under "Start"', async () => {
  await withDom(async (dom) => {
    await dom.mount(sheet(setup(SONG, GRID, [{ startSec: 8, endSec: 24, label: 'verse', name: 'Verse 1' }])));
    const heads = dom.findAll('.heading').map((h) => h.textContent);
    assert.equal(heads[0], 'Start \u00b7 0:00');
    assert.match(heads[1], /^Verse 1 \u00b7 0:08$/);
    await dom.unmountAll();
  });
});

test('no steady beat: the chords stand four to a line, each named as a chord, not a bar', async () => {
  await withDom(async (dom) => {
    await dom.mount(sheet(setup(SONG, null)));
    assert.equal(dom.find('[data-testid="chord-sheet"]').dataset.mode, 'sequence');
    assert.equal(bars(dom).length, SONG.length, 'every chord once');
    assert.ok(bars(dom).every((b) => b.children.length === 1));
    assert.ok(lines(dom).every((l) => l.length <= 4));
    for (const b of bars(dom)) {
      assert.match(b.getAttribute('aria-label'), /^Chord \d+/);
      assert.doesNotMatch(b.getAttribute('aria-label'), /Bar/);
    }
    await dom.unmountAll();
  });
});

test('a long name can break before its bass note or bracket, and takes the smaller size; so does a crowded bar', async () => {
  await withDom(async (dom) => {
    const song = [obs(0, 2, 'C#:hdim7/5'), obs(2, 4, 'G:maj'), obs(4, 4.5, 'C:maj'), obs(4.5, 5, 'F:maj'), obs(5, 6, 'G:maj'), obs(6, 8, 'A:min(9)'), ...SONG.slice(5).map((o) => obs(o.startSec, o.endSec, o.label))];
    await dom.mount(sheet(setup(song, GRID, [])));
    const [long, short, three, bracket] = bars(dom);
    assert.equal(long.textContent, 'C\u266fm7\u266d5/G\u266f');
    assert.match(long.innerHTML, /5<wbr>\/G/);
    assert.match(bracket.innerHTML, /<wbr>\(9\)/);
    assert.equal(short.innerHTML.includes('<wbr>'), false);
    assert.deepEqual([long, short, three, bracket].map((b) => b.dataset.dense !== undefined), [true, false, true, true]);
    await dom.unmountAll();
  });
});

test('the current bar and its chord are marked, for the eye and for a screen reader', async () => {
  await withDom(async (dom) => {
    const { runs, model } = setup();
    const host = await dom.mount(sheet({ runs, model, current: 1, activeIdx: 2 }));
    const marked = dom.findAll('[aria-current="true"]');
    assert.equal(marked.length, 1);
    assert.equal(marked[0].dataset.cell, '1');
    assert.match(marked[0].getAttribute('style'), /gold/);
    assert.deepEqual([...marked[0].children].map((c) => /gold/.test(c.getAttribute('style') ?? '')), [false, true], 'the second chord sounds');
    // A chord that starts a hair after the bar line: the chord still sounding is the last bar's, so the first is marked.
    await dom.rerender(host, sheet({ runs, model, current: 2, activeIdx: 2 }));
    assert.deepEqual([...dom.find('[aria-current="true"]').children].map((c) => /gold/.test(c.getAttribute('style') ?? '')), [true]);
    assert.equal(dom.findAll('[style*="gold"]').length, 2, 'one bar and one chord, no more');
    // The next bar's chord starts a hair early, while bar 2 ("G Em") is still the current one: its last chord stays marked, not its first.
    await dom.rerender(host, sheet({ runs, model, current: 1, activeIdx: 3 }));
    assert.deepEqual([...dom.find('[aria-current="true"]').children].map((c) => /gold/.test(c.getAttribute('style') ?? '')), [false, true]);
    await dom.unmountAll();
  });
});

test('a song with chords never says it has none, not even in the first frame; a song without says so at once', () => {
  const html = (observations) => renderToString(React.createElement(ChordOverlay, { chords: { status: 'ready', observations }, view: 'chart', beatGrid: GRID, sections: SECTIONS }));
  const full = html(SONG);
  assert.ok(!full.includes(NO_CHORDS_FOUND), full.slice(0, 200));
  assert.ok(!full.includes('role="status"'), 'nothing for a screen reader to read out first');
  assert.equal(full.match(/data-testid="sheet-bar-/g).length, 12);
  assert.ok(html([]).includes(NO_CHORDS_FOUND));
});

test('with onJump each bar is a button that goes to its start; without it, plain text', async () => {
  await withDom(async (dom) => {
    const went = [];
    const host = await dom.mount(sheet({ ...setup(), onJump: (s) => went.push(s) }));
    assert.ok(bars(dom).every((b) => b.tagName === 'BUTTON' && b.getAttribute('type') === 'button'));
    assert.ok(dom.findAll('.heading').every((h) => h.tagName === 'H3'), 'under the sheet\u2019s own title');
    for (const i of [0, 1, 11]) await dom.act(() => bars(dom)[i].click());
    assert.deepEqual(went, [0, 2, 22]);
    await dom.rerender(host, sheet(setup()));
    assert.ok(bars(dom).every((b) => b.tagName === 'DIV' && b.getAttribute('role') === 'group'));
    assert.ok(dom.findAll('.heading').every((h) => h.tagName === 'H2'), 'straight under the song\u2019s name');
    await dom.unmountAll();
  });
});

test('barJumpSec: the bar line, or the chord that starts a hair after it; never before the song', () => {
  const cell = (startSec, first) => barJumpSec({ cells: [{ startSec, slots: first === null ? [] : [{ runIndex: 0 }] }] }, [{ startSec: first ?? 0 }], 0);
  assert.equal(cell(4, 4), 4);
  assert.equal(cell(4, 4.1), 4.1, 'a chord 0.1 s late: from the chord, not the tail of the one before');
  assert.equal(cell(4, 4.3), 4, 'a chord later in the bar: from the bar line');
  assert.equal(cell(4, 2), 4, 'a chord that goes on from the bar before');
  assert.equal(cell(4, null), 4);
  assert.equal(cell(-0.4, -0.4), 0, 'a first bar that starts before the song');
});

/** Give the sheet's scrolling box and its bars a size: happy-dom has none. The box shows 100 px of 50 px lines. */
function scroller(dom) {
  const box = dom.find('#box');
  let top = 0;
  Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => top, set: (v) => { top = v; } });
  box.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100 });
  for (const b of bars(dom)) {
    const y = Math.floor(Number(b.dataset.cell) / 4) * 50;
    b.getBoundingClientRect = () => ({ top: y - top, bottom: y - top + 48, height: 48 });
  }
  return box;
}

test('the sheet follows the song, and lets go while the person scrolls or moves through it by keyboard', async () => {
  for (const how of ['wheel', 'touchmove', 'keydown']) {
    await withDom(async (dom) => {
      const s = setup();
      const el = (current) => React.createElement('div', { id: 'box', style: { overflowY: 'auto' } }, sheet({ ...s, current, activeIdx: -1, onJump: () => {} }));
      const host = await dom.mount(el(0));
      const box = scroller(dom);
      await dom.rerender(host, el(5));
      assert.equal(box.scrollTop, 0, 'the second line is in view: nothing moves');
      await dom.rerender(host, el(9));
      assert.ok(Math.abs(box.scrollTop - (100 - 100 / 3)) < 1e-9, `the third line comes a third of the way down: ${box.scrollTop}`);
      // They scroll back to the top to read: the next bars do not pull them away.
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        box.dispatchEvent(new dom.window.Event(how, { bubbles: true }));
        box.scrollTop = 0;
        now += FOLLOW_PAUSE_MS - 1;
        await dom.rerender(host, el(10));
        assert.equal(box.scrollTop, 0, `${how}: still reading`);
        now += 1;
        await dom.rerender(host, el(11));
        assert.ok(box.scrollTop > 0, `${how}: follows again`);
      } finally {
        Date.now = realNow;
      }
      await dom.unmountAll();
    });
  }
});

test('a frame inside a bar draws nothing; a new bar draws only the two bars that changed', async () => {
  await withDom(async (dom) => {
    const chords = { status: 'ready', observations: SONG };
    const el = (positionSec) => React.createElement(ChordOverlay, { chords, view: 'chart', beatGrid: GRID, sections: SECTIONS, positionSec, onJump });
    const onJump = () => {};
    const host = await dom.mount(el(4.1));
    await dom.act();
    assert.equal(dom.find('[aria-current="true"]').dataset.cell, '2');
    let touched = new Set();
    const seen = new dom.window.MutationObserver((list) => { for (const m of list) touched.add(m.target.closest?.('[data-cell]')?.dataset.cell ?? 'other'); });
    seen.observe(dom.find('[data-testid="chord-sheet"]'), { subtree: true, childList: true, attributes: true, characterData: true });
    for (let t = 4.2; t < 5.9; t += 0.1) await dom.rerender(host, el(t));
    await dom.act();
    assert.deepEqual([...touched], [], 'positions inside bar 3');
    await dom.rerender(host, el(6.1));
    await dom.act();
    assert.deepEqual([...touched].sort(), ['2', '3']);
    assert.equal(cellIndexAt(setup().model, 6.1), 3);
    seen.disconnect();
    await dom.unmountAll();
  });
});

test('a new chord inside a bar draws that bar only', async () => {
  await withDom(async (dom) => {
    const { runs, model } = setup();
    let drawn = 0; // every bar asks for its edge once each time it is drawn
    const counting = { bar: () => { drawn += 1; return {}; }, chord: mark.chord };
    const el = (activeIdx) => sheet({ runs, model, current: 1, activeIdx, mark: counting });
    const host = await dom.mount(el(1));
    assert.ok(drawn >= 12);
    drawn = 0;
    await dom.rerender(host, el(2));
    assert.equal(drawn, 1);
    await dom.unmountAll();
  });
});

test('the scroll bar: a scroll the sheet did not make itself lets go too; the sheet\u2019s own does not', async () => {
  await withDom(async (dom) => {
    const s = setup();
    const el = (current) => React.createElement('div', { id: 'box', style: { overflowY: 'auto' } }, sheet({ ...s, current, activeIdx: -1, onJump: () => {} }));
    const host = await dom.mount(el(0));
    const box = scroller(dom);
    const scrolled = () => box.dispatchEvent(new dom.window.Event('scroll'));
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      await dom.rerender(host, el(5));
      await dom.rerender(host, el(9));
      const followed = box.scrollTop;
      assert.ok(followed > 0);
      scrolled(); // the browser reports the sheet's own move
      await dom.rerender(host, el(0));
      assert.ok(box.scrollTop < 0.5 && box.scrollTop !== followed, `its own scroll does not stop it: ${box.scrollTop}`);
      scrolled();
      // They drag the scroll bar down: no wheel, no touch, no key.
      box.scrollTop = 100;
      scrolled();
      now += FOLLOW_PAUSE_MS - 1;
      await dom.rerender(host, el(1));
      assert.equal(box.scrollTop, 100, 'still reading');
      now += 1;
      await dom.rerender(host, el(2));
      assert.notEqual(box.scrollTop, 100, 'follows again');
    } finally {
      Date.now = realNow;
    }
    await dom.unmountAll();
  });
});

// ── in the player: a tap on a bar goes there ────────────────────────────────

/** `box`: the room the play screen's chords have, or none: happy-dom lays nothing out. */
async function withPlayer(snapshot, body, song = SONG, sections = SECTIONS, box = null) {
  await withDom(async (dom) => {
    if (box) dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: box[0], bottom: box[1], width: box[0], height: box[1] });
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    const had = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
    const real = globalThis.fetch;
    const segments = song.map((o) => ({ start_sec: o.startSec, end_sec: o.endSec, label: o.label, confidence: 1 }));
    globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('/play-chords') ? { signed_url: '/signed', expires_in_sec: 60 } : { key: null, provider: 'klangio', provider_version: 'x', duration_sec: 24, model_ms: 1, segments }) });
    const log = [];
    try {
      const props = {
        jobId: 'job-1', phase: { kind: 'ready' }, sections, beatGrid: GRID, title: 'x', bpm: 120, musicalKey: 'C major',
        snapshot: { status: 'ready', positionSec: 1, durationSec: 24, loop: null, degraded: null, error: null, stems: ['drums', 'bass'].map((name) => ({ name, availability: 'ready', gain: 0.8, muted: false, soloed: false, effectivelySilent: false })), ...snapshot },
        onPlay: () => log.push('play'), onPause: () => log.push('pause'), onSeek: (t) => log.push(`seek ${t}`), onLoop: (l) => log.push(l ? `loop ${l.startSec}-${l.endSec}` : 'loop off'),
        onGain() {}, onMute() {}, onSolo() {}, onSpeed() {},
      };
      await dom.mount(React.createElement(Player.PlayerView, props));
      for (let i = 0; i < 4; i += 1) await dom.act();
      await dom.act(() => dom.find('[data-testid="player-more"]').click());
      await dom.act(() => dom.findAll('#player-menu button').find((b) => b.textContent === 'See all chords').click());
      log.length = 0;
      await body(dom, log);
      await dom.unmountAll();
    } finally {
      if (box) delete dom.window.HTMLElement.prototype.getBoundingClientRect;
      if (had) globalThis.fetch = real; else delete globalThis.fetch;
    }
  });
}

test('All chords in the player: a tap on a bar only seeks there, playing or paused, and the sheet stays open', async () => {
  for (const status of ['ready', 'paused', 'playing']) {
    await withPlayer({ status }, async (dom, log) => {
      assert.equal(bars(dom).length, 12);
      await dom.act(() => bars(dom)[4].click());
      assert.deepEqual(log, ['seek 8'], status);
      assert.ok(dom.find('[data-testid="chart-sheet"]'), 'open, to read on from there');
    });
  }
});

test('All chords while a part loops: a bar inside the loop keeps it, a bar outside turns it off first', async () => {
  const loop = { startSec: 12, endSec: 24, label: 'chorus' };
  await withPlayer({ status: 'playing', positionSec: 13, loop }, async (dom, log) => {
    await dom.act(() => bars(dom)[6].click());
    assert.deepEqual(log, ['seek 12'], 'the loop\u2019s own first bar');
    await dom.act(() => bars(dom)[11].click());
    assert.deepEqual(log, ['seek 12', 'seek 22']);
    log.length = 0;
    await dom.act(() => bars(dom)[1].click());
    assert.deepEqual(log, ['loop off', 'seek 2'], 'or the loop would pull the song straight back');
  });
  // A bar before the loop is outside it, right up to the last one; the loop's own first bar is not.
  await withPlayer({ status: 'playing', positionSec: 13, loop }, async (dom, log) => {
    await dom.act(() => bars(dom)[6].click());
    await dom.act(() => bars(dom)[5].click());
    assert.deepEqual(log, ['seek 12', 'loop off', 'seek 10']);
  });
  await withPlayer({ status: 'playing', positionSec: 13, loop }, async (dom, log) => {
    await dom.act(() => bars(dom)[0].click());
    assert.deepEqual(log, ['loop off', 'seek 0'], 'back to the top of the song');
  });
  // The first bar after a loop is outside it.
  await withPlayer({ status: 'playing', positionSec: 1, loop: { startSec: 0, endSec: 12, label: 'verse' } }, async (dom, log) => {
    await dom.act(() => bars(dom)[6].click());
    assert.deepEqual(log, ['loop off', 'seek 12']);
  });
});

test('All chords while the last section loops: its last bar keeps the loop, though the song ends early in that bar', async () => {
  const song = [...SONG.slice(0, -1), obs(22, 24.6, 'G:maj')];
  const sections = [SECTIONS[0], { ...SECTIONS[1], endSec: 24.6 }];
  await withPlayer({ status: 'playing', positionSec: 13, durationSec: 24.6, loop: { startSec: 12, endSec: 24.6, label: 'chorus' } }, async (dom, log) => {
    assert.match(bars(dom).at(-1).getAttribute('aria-label'), /^Bar 7 of 7, Section 2/);
    await dom.act(() => bars(dom).at(-1).click());
    assert.deepEqual(log, ['seek 24']);
  }, song, sections);
});

test('All chords while a part loops, bar lines half a bar after the sections: the bar over the edge belongs to the section it is listed under', async () => {
  // Every chord changes a second after the worker's section line, so a bar runs from 11 to 13 s, listed under Section 1.
  const late = NAMES.concat('C:maj').map((n, i) => obs(Math.max(0, i * BAR - 1), Math.min(24, i * BAR + 1), n));
  const last = (dom) => bars(dom)[bars(dom).findIndex((b) => /^Bar 1 of \d+, Section 2/.test(b.getAttribute('aria-label'))) - 1];
  await withPlayer({ status: 'playing', positionSec: 1, loop: { startSec: 0, endSec: 12, label: 'verse' } }, async (dom, log) => {
    await dom.act(() => last(dom).click());
    assert.deepEqual(log, ['seek 11'], 'the loop on Section 1 stays');
  }, late);
  await withPlayer({ status: 'playing', positionSec: 13, loop: { startSec: 12, endSec: 24, label: 'chorus' } }, async (dom, log) => {
    await dom.act(() => last(dom).click());
    assert.deepEqual(log, ['loop off', 'seek 11'], 'it is outside the loop on Section 2');
  }, late);
});

test('All chords while a part loops, a section a beat or two short of whole bars: its last bar still belongs to it', async () => {
  // 0 to 11 and 11 to 24 s at 120 BPM: the first section is 22 beats long, and the chords change two beats after each line.
  const at = [0, 1, 3, 5, 7, 9, 12, 14, 16, 18, 20, 22, 24];
  const song = at.slice(0, -1).map((t, i) => obs(t, at[i + 1], NAMES[i % NAMES.length]));
  const sections = [{ ...SECTIONS[0], endSec: 11 }, { ...SECTIONS[1], startSec: 11 }];
  const last = (dom) => bars(dom)[bars(dom).findIndex((b) => /^Bar 1 of \d+, Section 2/.test(b.getAttribute('aria-label'))) - 1];
  await withPlayer({ status: 'playing', positionSec: 1, loop: { startSec: 0, endSec: 11, label: 'verse' } }, async (dom, log) => {
    assert.match(last(dom).getAttribute('aria-label'), /Section 1/);
    await dom.act(() => last(dom).click());
    assert.equal(log.length, 1, log.join());
    assert.match(log[0], /^seek /, 'the loop on Section 1 stays');
  }, song, sections);
  await withPlayer({ status: 'playing', positionSec: 13, loop: { startSec: 11, endSec: 24, label: 'chorus' } }, async (dom, log) => {
    await dom.act(() => last(dom).click());
    assert.equal(log[0], 'loop off', 'it is outside the loop on Section 2');
  }, song, sections);
});

test('All chords while a part loops, bar lines half a second before the sections: the section\u2019s own first bar keeps the loop', async () => {
  // Every chord changes one beat before the worker's section line, so bar 1 of the chorus starts at 11.5 s, the chorus at 12.
  const early = NAMES.map((n, i) => obs(Math.max(0, i * BAR - 0.5), i === 11 ? 24 : (i + 1) * BAR - 0.5, n));
  const first = (dom) => bars(dom).findIndex((b) => /^Bar 1 of \d+, Section 2/.test(b.getAttribute('aria-label')));
  await withPlayer({ status: 'playing', positionSec: 13, loop: { startSec: 12, endSec: 24, label: 'chorus' } }, async (dom, log) => {
    const i = first(dom);
    assert.ok(i > 0, bars(dom).map((b) => b.getAttribute('aria-label')).join(' | '));
    await dom.act(() => bars(dom)[i].click());
    assert.deepEqual(log, ['seek 12'], 'the loop stays, and the song does not go in front of it');
    log.length = 0;
    await dom.act(() => bars(dom)[i - 1].click());
    assert.deepEqual(log, ['loop off', 'seek 9.5'], 'the bar before it is outside');
  }, early);
  // The other edge: with the verse looped, the chorus's first bar (11.5 s) is outside, though it starts inside.
  await withPlayer({ status: 'playing', positionSec: 1, loop: { startSec: 0, endSec: 12, label: 'verse' } }, async (dom, log) => {
    await dom.act(() => bars(dom)[first(dom)].click());
    assert.deepEqual(log, ['loop off', 'seek 11.5']);
  }, early);
});

test('the chord being played is amber, no other is', async () => {
  // Its bar's amber edge: chord-sheet-tap.test.mjs, in a browser (happy-dom drops `outline`).
  await withPlayer({ status: 'playing', positionSec: 5 }, async (dom) => {
    const amber = (el) => el.getAttribute('style') ?? '';
    assert.match(amber(bars(dom)[2].children[0]), /color: ?var\(--chord-now/);
    assert.doesNotMatch(bars(dom)[2].outerHTML, /font-weight|font-size/, 'colour only: a wider name could wrap and move the sheet');
    bars(dom).forEach((b, i) => { if (i !== 2) assert.doesNotMatch(b.outerHTML, /chord-now/, `bar ${i + 1}`); });
  });
});

test('the CSS keeps the sizes the sheet promises: bars 48 px, names never under 14 px', () => {
  const css = readFileSync(join(WEB, 'src/components/ChordSheet.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css.match(/\.bar \{[^}]*\}/)[0], /min-height: 48px;/);
  for (const [, px] of css.matchAll(/font-size: (\d+)px/g)) assert.ok(Number(px) >= 14, `${px}px`);
});

// ── the play screen while a section loops ───────────────────────────────────

test('a short loop shows its bars once: the lines that repeat keep their height, dimmed, unnamed and out of reach', async () => {
  const lines = (dom) => dom.findAll('[data-testid^="phone-line-"]').map((l) => ({ line: l.dataset.line, again: l.dataset.again === 'true', inert: l.hasAttribute('inert'), names: l.querySelectorAll('[data-testid="phone-section-start"], [data-testid="phone-bar-number"]').length }));
  // Four bars: one line, so what comes next is the same line.
  const four = [{ ...SECTIONS[0], endSec: 8 }, { ...SECTIONS[1], startSec: 8 }];
  await withPlayer({ status: 'playing', positionSec: 1, loop: { startSec: 0, endSec: 8, label: 'verse' } }, async (dom) => {
    const [now, ...rest] = lines(dom);
    assert.ok(!now.again && !now.inert && now.names > 0);
    assert.ok(rest.length > 0, 'the grid keeps its lines');
    for (const l of rest) assert.deepEqual(l, { line: now.line, again: true, inert: true, names: 0 });
  }, SONG, four, [350, 560]);
  // Without the loop nothing is dimmed.
  await withPlayer({ status: 'playing', positionSec: 1 }, async (dom) => {
    assert.ok(lines(dom).length > 1 && lines(dom).every((l) => !l.again && !l.inert && l.names > 0));
  }, SONG, four, [350, 560]);
});
