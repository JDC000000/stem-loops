// "Rename <section>" (one-tap fix) in the real player screen: the button in Song info, the
// sheet, Undo, the messages, and what is sent to the account. Real module graph; only ChordOverlay
// is stubbed (it pulls onnxruntime-web). Layout is measured in packages/web-browser-gate.
import { mock, test } from 'node:test';
import assert from './helpers/dom-assert.mjs';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { setNativeValue, withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({
  name: 'play-name-part',
  entries: ['components/play/Player.tsx', 'components/play/PlayerScreen.tsx'],
  overrides: {
    'components/ChordOverlay.tsx': `import { createElement } from 'react';
      export const ChordOverlay = (p) => createElement('div', { 'data-testid': 'stage-names' }, p.sections.map((s) => s.name).join('|')); export default ChordOverlay;`,
    'lib/play/report-failure.ts': 'export function reportDegradedLoad() {} export function reportStemFetchFailure() {}',
  },
});
const React = (await import('react')).default;
const { PlayerView } = await import(graph.url('components/play/Player.tsx'));
const { PART_NAME_KEPT, PART_NAMES_FULL, PART_NAMES_NOT_SAVED, PART_NAMES_SAVED_LATER } = await import(graph.url('components/play/PlayerScreen.tsx'));
const { NAME_UNDO_MS } = await import(graph.url('components/play/NameUndo.tsx'));

const JOB = 'job-1';
const DEVICE = `sl.play.partNames.v1:${JOB}`;
const QUEUE = `sl.play.partNames.pending.v1:${JOB}`;
const part = (startSec, endSec, label, confidence) => ({ startSec, endSec, label, confidence, detected: true });
const SECTIONS = [part(0, 20, 'intro', 0.9), part(20, 60, 'chorus', 0.9), part(60, 90, 'chorus', 0.4), part(90, 120, 'outro', 0.9)];
const noop = () => {};
const view = (over = {}) => React.createElement(PlayerView, {
  jobId: JOB, phase: { kind: 'ready' }, sections: SECTIONS, title: 'Song', bpm: 100, musicalKey: 'A minor',
  snapshot: {
    status: 'ready', positionSec: 65, durationSec: 120, loop: null, degraded: null, error: null,
    stems: ['drums', 'bass'].map((name) => ({ name, availability: 'ready', gain: 1, muted: false, soloed: false, effectivelySilent: false })),
  },
  onPlay: noop, onPause: noop, onSeek: noop, onGain: noop, onMute: noop, onSolo: noop, onLoop: noop, ...over,
});
const id = (dom, x) => dom.find(`[data-testid="${x}"]`);
const chips = (dom) => dom.findAll('button[data-index]').map((b) => b.querySelector('.name').textContent);
const click = (dom, x) => dom.act(async () => { id(dom, x).click(); });
/** ⋯ → Song info. */
const openInfo = async (dom) => {
  await click(dom, 'player-more');
  await dom.act(async () => { dom.findAll('#player-menu button').find((b) => b.textContent === 'Song info').click(); });
};
/** ⋯ → Song info → "Rename <the section being played>". */
const openName = async (dom) => {
  await openInfo(dom);
  await click(dom, 'name-part');
};
const said = (dom) => id(dom, 'name-undo-status').textContent;
/** Run `fn(dom, calls)` with a fetch that records part-fixes requests and answers `status()`, with `body()`. */
const run = (fn, status = () => 200, body = () => ({})) =>
  withDom(async (dom) => {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('part-fixes')) throw new TypeError('offline');
      const { changed_at, ...sent } = JSON.parse(init.body);
      assert.ok(Math.abs(Date.now() - changed_at) < 60_000, 'the time of the change is sent');
      calls.push([init.method, sent]);
      const s = await status();
      if (s === 0) throw new TypeError('offline');
      return { ok: s < 300, status: s, json: async () => body() };
    };
    try {
      await fn(dom, calls);
      await dom.unmountAll();
    } finally {
      globalThis.fetch = real;
    }
  });

test('owner: one tap in the sheet names the section under the playhead, drops the "?", saves to the account; Undo puts it back', async () => {
  await run(async (dom, calls) => {
    const seeks = [];
    await dom.mount(view({ partFixes: [], onSeek: (s) => seeks.push(s), onLoop: () => seeks.push('loop') }));
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2?', 'Outro']);
    assert.equal(id(dom, 'name-part'), null, 'not on the player itself: it lives in Song info');
    await openInfo(dom);
    assert.equal(id(dom, 'name-part').textContent, 'Rename Chorus 2');
    await click(dom, 'name-part');
    assert.equal(id(dom, 'info-sheet'), null, 'one sheet at a time');
    assert.match(id(dom, 'name-part-sheet').textContent, /Chorus 2\? · 1:00.*Names are saved to your account\./);
    assert.equal(dom.findAll('[data-testid="name-part-sheet"] [aria-pressed="true"]').length, 0, 'an unsure guess is not shown as chosen');
    await click(dom, 'name-part-solo');
    assert.equal(id(dom, 'name-part-sheet'), null, 'one tap is all');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus', 'Solo', 'Outro']);
    assert.equal(id(dom, 'stage-names').textContent, 'Intro|Chorus|Solo|Outro', 'the chord stage says the same');
    assert.equal(dom.document.activeElement === id(dom, 'player-more'), true, 'focus is back on the button it came from');
    assert.equal(said(dom), 'Named Solo. Undo is available.');
    assert.equal(id(dom, 'name-undo').textContent, 'Named Solo.Undo');
    assert.deepEqual(calls, [['PUT', { start_ms: 60000, name: 'Solo', model_label: 'chorus', model_confidence: 0.4 }]]);
    assert.equal(dom.window.localStorage.getItem(DEVICE), null);
    assert.equal(dom.window.localStorage.getItem(QUEUE), null);
    await click(dom, 'name-undo-button');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2?', 'Outro']);
    assert.deepEqual(calls[1], ['DELETE', { start_ms: 60000 }]);
    assert.equal(id(dom, 'name-undo'), null);
    assert.deepEqual(seeks, [], 'naming never jumps or loops');
  });
});

test('tapping the name the model guessed confirms it: the "?" goes and the number stays', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-chorus');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2', 'Outro']);
    assert.equal(calls[0][1].name, 'Chorus');
    await openName(dom);
    assert.equal(id(dom, 'name-part-chorus').getAttribute('aria-pressed'), 'true');
    await click(dom, 'name-part-chorus');
    assert.equal(calls.length, 1, 'the same name again sends nothing');
  });
});

test('Undo restores the name the part had before', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [{ start_ms: 60470, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' }] }));
    assert.equal(chips(dom)[2], 'Hook', 'matched although the start moved');
    await openName(dom);
    assert.equal(id(dom, 'name-part-input').value, 'Hook');
    await click(dom, 'name-part-bridge');
    await click(dom, 'name-undo-button');
    assert.equal(chips(dom)[2], 'Hook');
    assert.deepEqual(calls.map((c) => [c[1].start_ms, c[1].name]), [[60470, 'Bridge'], [60470, 'Hook']]);
  });
});

/** Name the current part "Verse" on a fake clock, then `fn(dom, tick)`. */
const withClock = (fn) =>
  run(async (dom) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await click(dom, 'name-part-verse');
      await fn(dom, (ms) => dom.act(async () => { mock.timers.tick(ms); }));
      assert.equal(chips(dom)[2], 'Verse');
    } finally {
      mock.timers.reset();
    }
  });

test('Undo goes away by itself after NAME_UNDO_MS', async () => {
  await withClock(async (dom, tick) => {
    await tick(NAME_UNDO_MS - 1);
    assert.ok(id(dom, 'name-undo'));
    await tick(1);
    assert.equal(id(dom, 'name-undo'), null);
  });
});

test('Undo stays while it has focus or the pointer is on it, and gets its full time again after', async () => {
  await withClock(async (dom, tick) => {
    const undo = id(dom, 'name-undo-button');
    const bar = id(dom, 'name-undo');
    // React's enter / leave come from the over / out events.
    const pointer = (type) => dom.act(async () => { bar.dispatchEvent(new dom.window.PointerEvent(type, { bubbles: true, relatedTarget: dom.document.body })); });
    await tick(NAME_UNDO_MS - 1);
    await dom.act(async () => { undo.focus(); });
    await tick(NAME_UNDO_MS * 10);
    assert.ok(id(dom, 'name-undo'), 'not taken away under the focus');
    assert.equal(dom.document.activeElement === undo, true);
    await pointer('pointerover');
    await dom.act(async () => { undo.blur(); });
    await tick(NAME_UNDO_MS * 10);
    assert.ok(id(dom, 'name-undo'), 'the pointer is still on it');
    await pointer('pointerout');
    await tick(NAME_UNDO_MS - 1);
    assert.ok(id(dom, 'name-undo'), 'the full time again');
    await tick(1);
    assert.equal(id(dom, 'name-undo'), null);
  });
});

test('the status region is in the page before there is anything to say, and is filled, not replaced', async () => {
  await run(async (dom) => {
    await dom.mount(view({ partFixes: [] }));
    const region = id(dom, 'name-undo-status');
    assert.deepEqual([region.getAttribute('role'), region.textContent], ['status', '']);
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(id(dom, 'name-undo-status') === region, true);
    assert.equal(region.textContent, 'Named Solo. Undo is available.');
    await click(dom, 'name-undo-button');
    assert.equal(id(dom, 'name-undo-status') === region, true);
    assert.equal(region.textContent, '');
  });
});

test('the button says and opens the same section: the current one, the first before any; none without sections', async () => {
  for (const [positionSec, says, opens] of [[25, 'Rename Chorus 1', 'Chorus 1 · 0:20'], [0, 'Rename Intro', 'Intro · 0:00'], [119, 'Rename Outro', 'Outro · 1:30']]) {
    await run(async (dom) => {
      await dom.mount(view({ snapshot: { ...view().props.snapshot, positionSec } }));
      await openInfo(dom);
      assert.equal(id(dom, 'name-part').textContent, says);
      await click(dom, 'name-part');
      assert.equal(id(dom, 'name-part-sheet').querySelector('strong').textContent, opens);
    });
  }
  await run(async (dom) => {
    await dom.mount(view({ sections: [] }));
    await openInfo(dom);
    assert.equal(id(dom, 'name-part'), null);
    assert.equal(id(dom, 'info-rename-parts'), null);
  });
  await run(async (dom) => {
    // The chords can run a little behind the audio: the strip, and so the button, follow the chords.
    await dom.mount(view({ chordLatencySec: 0.2, snapshot: { ...view().props.snapshot, status: 'playing', positionSec: 60.05 } }));
    await openInfo(dom);
    assert.equal(id(dom, 'name-part').textContent, 'Rename Chorus 1');
    await click(dom, 'name-part');
    assert.equal(id(dom, 'name-part-sheet').querySelector('strong').textContent, 'Chorus 1 · 0:20');
  });
});

test('a name that lost to a newer one from another device: that name is shown, Undo goes, and it says so', async () => {
  await run(async (dom) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(chips(dom)[2], 'Hook');
    assert.equal(id(dom, 'name-undo'), null);
    assert.equal(id(dom, 'set-toast').textContent, PART_NAME_KEPT);
  }, () => 200, () => ({ kept: { start_ms: 60000, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' } }));
});

test('a save that fails after the player moved to another song says nothing there', async () => {
  let answer;
  await run(async (dom, calls) => {
    const host = await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(calls.length, 1);
    await dom.rerender(host, view({ jobId: 'job-2', partFixes: null }));
    assert.equal(id(dom, 'name-undo'), null);
    await dom.act(async () => { answer(500); });
    assert.equal(id(dom, 'set-toast'), null);
    assert.equal(said(dom), '');
    assert.equal(JSON.parse(dom.window.localStorage.getItem(QUEUE))['60000'].name, 'Solo', 'still waiting for its own song');
  }, () => new Promise((r) => { answer = r; }));
});

test('a name that lost, answered after the player moved to another song: that song keeps its own names', async () => {
  let answer;
  await run(async (dom) => {
    const host = await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    await dom.rerender(host, view({ jobId: 'job-2', partFixes: [] }));
    const before = chips(dom);
    await dom.act(async () => { answer(200); });
    assert.deepEqual(chips(dom), before);
    assert.equal(id(dom, 'set-toast'), null);
  }, () => new Promise((r) => { answer = r; }), () => ({ kept: { start_ms: 60000, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' } }));
});

test('a full song says so instead of promising to save later', async () => {
  await run(async (dom) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(said(dom), `${PART_NAMES_FULL} Undo is available.`);
  }, () => 409);
});

test('back online: a waiting name is sent without reopening the song; a closed player sends nothing', async () => {
  let status = 0;
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(calls.length, 1);
    status = 200;
    const online = () => dom.act(async () => { dom.window.dispatchEvent(new dom.window.Event('online')); });
    await online();
    assert.equal(calls.length, 2);
    assert.equal(dom.window.localStorage.getItem(QUEUE), null);
    status = 0;
    await openName(dom);
    await click(dom, 'name-part-bridge');
    assert.equal(calls.length, 3);
    await dom.unmountAll();
    await online();
    assert.equal(calls.length, 3);
  }, () => status);
});

test('the account names could not be read: a new name waits on this device and nothing is sent', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: 'unavailable' }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(chips(dom)[2], 'Solo');
    assert.equal(said(dom), `${PART_NAMES_SAVED_LATER} Undo is available.`);
    assert.equal(JSON.parse(dom.window.localStorage.getItem(QUEUE))['60000'].name, 'Solo');
    assert.deepEqual(calls, []);
  });
});

test('a typed name: trimmed, at most 24 characters, not saved while empty', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    const input = id(dom, 'name-part-input');
    assert.equal(input.getAttribute('maxlength'), '24');
    assert.equal(input.getAttribute('placeholder'), 'Type a name');
    assert.equal(id(dom, 'name-part-save').disabled, true);
    await dom.act(async () => { setNativeValue(input, '  Big   riff '); });
    await dom.act(async () => { input.form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.equal(chips(dom)[2], 'Big riff');
    assert.equal(calls[0][1].name, 'Big riff');
  });
});

test('the sheet names the part it was opened on, although the song plays on', async () => {
  await run(async (dom, calls) => {
    const host = await dom.mount(view({ partFixes: null }));
    await openName(dom);
    const snapshot = { ...view().props.snapshot, positionSec: 100, status: 'playing' };
    await dom.rerender(host, view({ partFixes: null, snapshot }));
    assert.match(id(dom, 'name-part-sheet').textContent, /Chorus 2\?/);
    await click(dom, 'name-part-verse');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus', 'Verse', 'Outro']);
    await openInfo(dom);
    assert.equal(id(dom, 'name-part').textContent, 'Rename Outro', 'opened again: the section playing now');
    assert.deepEqual(calls, []);
  });
});

test('demo, signed out, not the owner: kept on this device only, and the sheets say so', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view());
    await openName(dom);
    assert.match(id(dom, 'name-part-sheet').textContent, /Saved on this device only\./);
    await click(dom, 'name-part-solo');
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem(DEVICE)), { 60000: 'Solo' });
    assert.deepEqual(calls, []);
  });
});

test('a failed save keeps the name, says so, keeps Undo, and is sent when the song is opened again', async () => {
  let status = 0;
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    assert.equal(chips(dom)[2], 'Solo');
    assert.equal(said(dom), `${PART_NAMES_SAVED_LATER} Undo is available.`);
    assert.ok(id(dom, 'name-undo-button'));
    assert.equal(JSON.parse(dom.window.localStorage.getItem(QUEUE))['60000'].name, 'Solo');
    await dom.unmountAll();
    status = 200;
    await dom.mount(view({ partFixes: [] }));
    assert.equal(chips(dom)[2], 'Solo');
    assert.deepEqual(calls.map((c) => c[1].name), ['Solo', 'Solo']);
    assert.equal(dom.window.localStorage.getItem(QUEUE), null);
  }, () => status);
});

test('Rename all sections works on the same names and saves only what changed', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [{ start_ms: 0, name: 'Intro', updated_at: '2026-12-23T00:00:00Z' }, { start_ms: 60000, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' }] }));
    await openName(dom);
    await click(dom, 'name-part-solo');
    calls.length = 0;
    assert.ok(id(dom, 'name-undo'));
    await openInfo(dom);
    await click(dom, 'info-rename-parts');
    assert.match(id(dom, 'rename-parts-sheet').textContent, /Names are saved to your account\. Leave a field empty/);
    assert.deepEqual(dom.findAll('[data-testid^="rename-part-input-"]').map((i) => i.value), ['', '', 'Solo', '']);
    await dom.act(async () => { setNativeValue(id(dom, 'rename-part-input-2'), ''); setNativeValue(id(dom, 'rename-part-input-3'), 'Fade'); });
    await dom.act(async () => { id(dom, 'rename-parts-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2?', 'Fade']);
    assert.equal(id(dom, 'name-undo'), null, 'an older Undo cannot take back what the sheet changed');
    assert.deepEqual(calls.map(([m, b]) => [m, b.start_ms, b.name]), [['DELETE', 60000, undefined], ['PUT', 90000, 'Fade']]);
  });
});

test('blocked storage on a device-only song says the name was not saved', async () => {
  await run(async (dom) => {
    const proto = Object.getPrototypeOf(dom.window.localStorage);
    const real = proto.setItem;
    proto.setItem = () => { throw new Error('quota'); };
    try {
      await dom.mount(view());
      await openName(dom);
      await click(dom, 'name-part-solo');
    } finally {
      proto.setItem = real;
    }
    assert.equal(chips(dom)[2], 'Solo');
    assert.equal(id(dom, 'set-toast').textContent, PART_NAMES_NOT_SAVED);
  });
});
