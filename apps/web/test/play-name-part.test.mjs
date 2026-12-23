// "Name this part" (one-tap fix) in the real player screen: the control beside the chips, the
// sheet, Undo, the messages, and what is sent to the account. Real module graph; only ChordOverlay
// is stubbed (it pulls onnxruntime-web). Layout is measured in packages/web-browser-gate.
import { test } from 'node:test';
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
const { NAME_UNDO_MS, PART_NAMES_NOT_SAVED, PART_NAMES_SAVED_LATER } = await import(graph.url('components/play/PlayerScreen.tsx'));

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
/** Run `fn(dom, calls)` with a fetch that records part-fixes requests and answers `status()`. */
const run = (fn, status = () => 200) =>
  withDom(async (dom) => {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('part-fixes')) throw new TypeError('offline');
      calls.push([init.method, JSON.parse(init.body)]);
      const s = status();
      if (s === 0) throw new TypeError('offline');
      return { ok: s < 300, status: s };
    };
    try {
      await fn(dom, calls);
      await dom.unmountAll();
    } finally {
      globalThis.fetch = real;
    }
  });

test('owner: one tap names the part under the playhead, drops the "?", saves to the account; Undo puts it back', async () => {
  await run(async (dom, calls) => {
    const seeks = [];
    await dom.mount(view({ partFixes: [], onSeek: (s) => seeks.push(s), onLoop: () => seeks.push('loop') }));
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2?', 'Outro']);
    const button = id(dom, 'name-part');
    assert.equal(button.getAttribute('aria-label'), 'Name this part: Chorus 2?');
    await click(dom, 'name-part');
    assert.match(id(dom, 'name-part-sheet').textContent, /Chorus 2\? · 1:00.*Names are saved to your account\./);
    assert.equal(dom.findAll('[data-testid="name-part-sheet"] [aria-pressed="true"]').length, 0, 'an unsure guess is not shown as chosen');
    await click(dom, 'name-part-solo');
    assert.equal(id(dom, 'name-part-sheet'), null, 'one tap is all');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus', 'Solo', 'Outro']);
    assert.equal(id(dom, 'stage-names').textContent, 'Intro|Chorus|Solo|Outro', 'the chord stage says the same');
    assert.equal(dom.document.activeElement === id(dom, 'name-part'), true, 'focus is back on the control');
    assert.equal(id(dom, 'name-undo').querySelector('[role="status"]').textContent, 'Named Solo.');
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
    await click(dom, 'name-part');
    await click(dom, 'name-part-chorus');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2', 'Outro']);
    assert.equal(calls[0][1].name, 'Chorus');
    await click(dom, 'name-part');
    assert.equal(id(dom, 'name-part-chorus').getAttribute('aria-pressed'), 'true');
    await click(dom, 'name-part-chorus');
    assert.equal(calls.length, 1, 'the same name again sends nothing');
  });
});

test('Undo restores the name the part had before, and goes away by itself', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [{ start_ms: 60470, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' }] }));
    assert.equal(chips(dom)[2], 'Hook', 'matched although the start moved');
    await click(dom, 'name-part');
    assert.equal(id(dom, 'name-part-input').value, 'Hook');
    await click(dom, 'name-part-bridge');
    await click(dom, 'name-undo-button');
    assert.equal(chips(dom)[2], 'Hook');
    assert.deepEqual(calls.map((c) => [c[1].start_ms, c[1].name]), [[60470, 'Bridge'], [60470, 'Hook']]);
    await click(dom, 'name-part');
    await click(dom, 'name-part-verse');
    await dom.advance(NAME_UNDO_MS - 100);
    assert.ok(id(dom, 'name-undo'));
    await dom.advance(200);
    assert.equal(id(dom, 'name-undo'), null);
    assert.equal(chips(dom)[2], 'Verse');
  });
});

test('a typed name: trimmed, at most 24 characters, not saved while empty', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [] }));
    await click(dom, 'name-part');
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
    await click(dom, 'name-part');
    const snapshot = { ...view().props.snapshot, positionSec: 100, status: 'playing' };
    await dom.rerender(host, view({ partFixes: null, snapshot }));
    assert.match(id(dom, 'name-part-sheet').textContent, /Chorus 2\?/);
    await click(dom, 'name-part-verse');
    assert.deepEqual(chips(dom), ['Intro', 'Chorus', 'Verse', 'Outro']);
    assert.equal(id(dom, 'name-part').getAttribute('aria-label'), 'Name this part: Outro');
    assert.deepEqual(calls, []);
  });
});

test('demo, signed out, not the owner: kept on this device only, and the sheets say so', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view());
    await click(dom, 'name-part');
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
    await click(dom, 'name-part');
    await click(dom, 'name-part-solo');
    assert.equal(chips(dom)[2], 'Solo');
    assert.equal(id(dom, 'name-undo').querySelector('[role="status"]').textContent, PART_NAMES_SAVED_LATER);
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

test('Rename parts works on the same names and saves only what changed', async () => {
  await run(async (dom, calls) => {
    await dom.mount(view({ partFixes: [{ start_ms: 0, name: 'Intro', updated_at: '2026-12-23T00:00:00Z' }, { start_ms: 60000, name: 'Hook', updated_at: '2026-12-23T00:00:00Z' }] }));
    await click(dom, 'player-more');
    await dom.act(async () => { dom.findAll('#player-menu button').find((b) => b.textContent === 'Song info').click(); });
    await click(dom, 'info-rename-parts');
    assert.match(id(dom, 'rename-parts-sheet').textContent, /Names are saved to your account\. Leave a field empty/);
    assert.deepEqual(dom.findAll('[data-testid^="rename-part-input-"]').map((i) => i.value), ['', '', 'Hook', '']);
    await dom.act(async () => { setNativeValue(id(dom, 'rename-part-input-2'), ''); setNativeValue(id(dom, 'rename-part-input-3'), 'Fade'); });
    await dom.act(async () => { id(dom, 'rename-parts-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.deepEqual(chips(dom), ['Intro', 'Chorus 1', 'Chorus 2?', 'Fade']);
    assert.deepEqual(calls.map(([m, b]) => [m, b.start_ms, b.name]), [['DELETE', 60000, undefined], ['PUT', 90000, 'Fade']]);
  });
});

test('blocked storage on a device-only song says the name was not saved', async () => {
  await run(async (dom) => {
    await dom.mount(view());
    const proto = Object.getPrototypeOf(dom.window.localStorage);
    const real = proto.setItem;
    proto.setItem = () => { throw new Error('quota'); };
    try {
      await click(dom, 'name-part');
      await click(dom, 'name-part-solo');
    } finally {
      proto.setItem = real;
    }
    assert.equal(chips(dom)[2], 'Solo');
    assert.equal(id(dom, 'set-toast').textContent, PART_NAMES_NOT_SAVED);
  });
});
