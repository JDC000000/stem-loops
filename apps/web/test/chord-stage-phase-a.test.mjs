// Phase A (2026-11-21), the chord stage, on the REAL <ChordOverlay /> in happy-dom:
//   J4  the dead "Change chord" editor is hidden: with no edit handler, no
//       chord cell is a button and nothing opens a picker; with one,
//       cells open it only while PAUSED (never under a strumming hand).
//   J5  the countdown under Now: "N beats" (20px) and four segments, in EVERY
//       mode with a beat grid (the dense demo's plain-list mode included); a
//       time bar with no grid; discrete steps under reduced motion; Next grows
//       32 -> 64px on the last beat.
//   D6  Simple chords on the demo data: 201 -> 87 chords in the chord sheet.
// happy-dom has no layout: the stage's size is injected through
// getBoundingClientRect (what the component's ResizeObserver effect reads).
// The real-Chromium gates (packages/web-browser-gate) check geometry.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs'; // node-safe strict assert: a failing check on an element fails fast, by name (#810)
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withDom } from './helpers/dom.mjs';
import { loadChordOverlay } from './helpers/load-chord-overlay.mjs';
import { classIndexOrNull, displayText } from '../src/components/ChordOverlay.helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const LUCKY = JSON.parse(readFileSync(join(HERE, 'fixtures/demo-chords/lucky-ticket.json'), 'utf8'));
const PAYLOAD = { key: null, provider: 'klangio', provider_version: 'fixture', duration_sec: LUCKY.duration_sec, model_ms: 1, segments: LUCKY.segments.map((s) => ({ ...s, confidence: 1 })) };
const BEAT = 60 / LUCKY.bpm;
const GRID = { beatSec: BEAT, anchorSec: LUCKY.sections[0].start_sec, measured: true };
const SECTIONS = LUCKY.sections.map((s) => ({ startSec: s.start_sec, endSec: s.end_sec, label: s.label }));

async function mount(dom, props, { w = 358, h = 520, reduce = false } = {}) {
  const React = (await import('react')).default;
  const { ChordOverlay } = await loadChordOverlay();
  const win = dom.window;
  const proto = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'getBoundingClientRect') ? win.HTMLElement.prototype : win.Element.prototype;
  const realDesc = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
  const realRect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function patched() {
    const v = this.dataset?.view;
    const tid = this.dataset?.testid;
    if (tid === 'chord-overlay' && v === 'stage') {
      const box = { x: 0, y: 0, top: 0, left: 0, right: w, bottom: h, width: w, height: h };
      return { ...box, toJSON: () => box };
    }
    return realRect.call(this);
  };
  const realMM = win.matchMedia;
  win.matchMedia = (q) => ({ matches: reduce && /reduced-motion/.test(q), media: q, addEventListener() {}, removeEventListener() {} });
  const hadFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes('/play-chords')
      ? { ok: true, status: 200, json: async () => ({ signed_url: '/signed', expires_in_sec: 60 }) }
      : { ok: true, status: 200, json: async () => props.payload ?? PAYLOAD };
  const restore = () => {
    if (realDesc) Object.defineProperty(proto, 'getBoundingClientRect', realDesc);
    else delete proto.getBoundingClientRect;
    win.matchMedia = realMM;
    if (hadFetch) globalThis.fetch = realFetch;
    else delete globalThis.fetch;
  };
  const el = (p) => React.createElement(ChordOverlay, { jobId: 'demo', view: 'stage', beatGrid: GRID, sections: SECTIONS, ...p });
  let host;
  try {
    host = await dom.mount(el(props));
    await dom.act();
    await dom.act();
  } catch (e) {
    restore();
    throw e;
  }
  return { restore, rerender: async (p) => { await dom.rerender(host, el({ ...props, ...p })); await dom.act(); } };
}

const stageButtons = (dom) => dom.findAll('[data-testid="phone-chords"] button');
/** Every chord drawn in the chord sheet, in order. */
const sheetNames = (dom) => dom.findAll('[data-testid^="sheet-bar-"]').flatMap((b) => [...b.children]).map((c) => c.textContent);
/** The same, a chord that goes on over the next bar line counted once (Simple never has the same chord twice in a row). */
const sheetChords = (dom) => sheetNames(dom).filter((n, i, all) => n !== all[i - 1]);
const slots = (dom) => dom.findAll('[data-testid^="phone-slot-"]');

test('J4: no edit handler -> chord cells are not buttons, carry no "edit", and a tap opens nothing (playing or paused)', async () => {
  await withDom(async (dom) => {
    for (const playing of [true, false]) {
      const m = await mount(dom, { positionSec: 30, playing });
      try {
        assert.ok(slots(dom).length > 0, 'cells rendered');
        assert.equal(stageButtons(dom).length, 0, `no buttons on the stage (playing=${playing})`);
        for (const s of slots(dom)) {
          assert.equal(s.getAttribute('role'), 'img');
          assert.doesNotMatch(s.getAttribute('aria-label'), /edit/);
        }
        await dom.act(() => slots(dom)[0].click());
        assert.equal(dom.find('[data-testid="chord-popover"]'), null, 'no picker');
      } finally {
        m.restore();
        await dom.unmountAll();
      }
    }
  });
});

test('J4: with an edit handler, cells open the editor only while paused', async () => {
  await withDom(async (dom) => {
    const onChordLabelEdit = () => {};
    const m = await mount(dom, { positionSec: 30, playing: true, onChordLabelEdit });
    try {
      assert.equal(stageButtons(dom).length, 0, 'playing: nothing to hit by accident');
      await m.rerender({ playing: false });
      assert.ok(stageButtons(dom).length > 0, 'paused: the cells are buttons');
      await dom.act(() => stageButtons(dom)[0].click());
      assert.ok(dom.find('[data-testid="chord-popover"]'), 'paused: the editor opens');
    } finally {
      m.restore();
      await dom.unmountAll();
    }
  });
});

test('the chord editor: painted in guitarist notation, spoken in words, and a pick sends the Harte label', async () => {
  const seg = (a, b, label) => ({ start_sec: a, end_sec: b, label, confidence: 1 });
  const payload = { ...PAYLOAD, duration_sec: 32, segments: [seg(0, 8, 'A:maj'), seg(8, 16, 'F#:min7'), seg(16, 24, 'D:maj'), seg(24, 32, 'E:7')] };
  const labelEdits = [];
  const classEdits = [];
  const harteLike = /^[A-G](#|b)?:(maj|min|7|maj7|min7)(\/|$)/;
  await withDom(async (dom) => {
    const m = await mount(dom, { payload, positionSec: 10, playing: false, simplify: false, onChordLabelEdit: (e) => labelEdits.push(e), onChordEdit: (e) => classEdits.push(e) });
    try {
      const cell = stageButtons(dom).find((b) => b.textContent === 'F\u266fm7');
      assert.ok(cell, 'no F\u266fm7 cell');
      assert.match(cell.getAttribute('aria-label'), /F sharp minor 7/);
      await dom.act(() => cell.click());
      const pop = dom.find('[data-testid="chord-popover"]');
      assert.ok(pop, 'the chord editor did not open');
      const header = pop.querySelector('[data-testid="chord-popover-header"]');
      assert.equal(header.textContent, 'Change F\u266fm7');
      assert.equal(header.getAttribute('aria-label'), 'Change F sharp minor 7');
      assert.equal(header.getAttribute('role'), 'heading', 'a name on a generic div is ignored by ARIA');
      const alts = [...pop.querySelectorAll('[data-testid^="alt-"]')];
      assert.ok(alts.length >= 4, `only ${alts.length} alternatives`);
      for (const b of alts) {
        const harte = b.dataset.testid.slice('alt-'.length); // the data label an edit sends
        if (harte === 'N' || harte === 'X') continue;
        assert.match(harte, /^[A-G](#|b)?/, 'the alternative testid is no longer the Harte data label');
        assert.equal(b.textContent, displayText({ kind: 'chord', label: harte }), `alternative ${harte} painted`);
        assert.doesNotMatch(b.textContent, harteLike, `alternative ${harte} painted as Harte`);
        assert.doesNotMatch(b.getAttribute('aria-label'), /[\u266d\u266f#]|:(maj|min)/, `alternative ${harte} accessible name`);
      }
      // The server and the DB reject anything that is not a Harte label: a painted "Am7" would 400 every edit.
      const pick = alts.find((b) => {
        const l = b.dataset.testid.slice('alt-'.length);
        return l !== 'N' && l !== 'X' && displayText({ kind: 'chord', label: l }) !== l && classIndexOrNull(l) !== null;
      });
      assert.ok(pick, 'no alternative whose painted name differs from its Harte label');
      const picked = pick.dataset.testid.slice('alt-'.length);
      await dom.act(() => pick.click());
      assert.equal(labelEdits.length, 1);
      assert.equal(labelEdits[0].newLabel, picked, 'the edit sent the painted name, not the Harte label');
      assert.equal(labelEdits[0].originalLabel, 'F#:min7');
      assert.equal(classEdits.length, 1, 'the class-path edit did not fire for a flat-60 chord');
      assert.equal(classEdits[0].newCls, classIndexOrNull(picked));
      assert.equal(classEdits[0].originalCls, classIndexOrNull('F#:min7'));
      assert.equal(dom.find('[data-testid="chord-popover"]'), null, 'the editor did not close after a pick');
    } finally {
      m.restore();
      await dom.unmountAll();
    }
  });
});

test('J5: the countdown is always there on the dense demo (plain-list mode too): "N beats" at 20px and 4 segments', async () => {
  await withDom(async (dom) => {
    // Detailed: the raw 201 chords, too dense for bars (the review's case).
    const m = await mount(dom, { positionSec: 30, playing: true, simplify: false });
    try {
      const mode = dom.find('[data-testid="phone-chords"]').dataset.mode;
      assert.equal(mode, 'sequence', 'the raw demo is the plain list');
      let seen = 0;
      const grownTo = [];
      for (let t = 20; t < 200; t += 0.37) {
        await m.rerender({ positionSec: t });
        const cd = dom.find('[data-testid="phone-countdown"]');
        if (!dom.find('[data-testid="phone-next"]')) continue;
        assert.ok(cd, `countdown at ${t.toFixed(2)}`);
        assert.equal(cd.dataset.kind, 'beats');
        const n = Number(cd.dataset.beatsLeft);
        assert.ok(n >= 1, `beats left ${n}`);
        const text = dom.find('[data-testid="phone-countdown-text"]');
        assert.equal(text.textContent, `${n} beat${n === 1 ? '' : 's'}`);
        assert.equal(text.style.fontSize, '20px');
        const segs = dom.findAll('[data-testid="phone-countdown-seg"]');
        assert.equal(segs.length, 4);
        const lit = segs.filter((s) => s.dataset.on === 'true').length;
        assert.equal(lit, n <= 4 ? 5 - n : 0, `lit segments for ${n} beats`);
        const next = dom.find('[data-testid="phone-next-name"]');
        assert.equal(next.style.fontSize, n === 1 ? `${next.dataset.growPx}px` : '44px', `Next size with ${n} beats left`);
        if (n === 1) grownTo.push(Number(next.dataset.growPx));
        seen++;
      }
      assert.ok(seen > 300, `checked ${seen} positions`);
      // 64px whenever Now is tall enough to hold it (most of the song); a long,
      // smaller Now caps it so the bars below never move.
      assert.ok(grownTo.length > 20 && grownTo.every((p) => p >= 44 && p <= 64), `Next on the last beat: ${grownTo}`);
      assert.ok(grownTo.filter((p) => p > 44).length >= grownTo.length * 0.75, `Next grew on most last beats: ${grownTo}`);
      // Review of #333 (H-1): no amber in the countdown, no beat dots beside it.
      assert.equal(dom.find('[data-testid="phone-beats"]'), null);
    } finally {
      m.restore();
      await dom.unmountAll();
    }
  });
});

test('J5 + design audit #14: no beat grid -> a time bar to the change and no seconds readout; reduced motion -> 4 discrete segments, no transition', async () => {
  await withDom(async (dom) => {
    const m = await mount(dom, { positionSec: 30.2, playing: true, beatGrid: null });
    try {
      const cd = dom.find('[data-testid="phone-countdown"]');
      assert.equal(cd.dataset.kind, 'time');
      assert.equal(cd.dataset.continuous, 'true');
      assert.ok(dom.find('[data-testid="phone-countdown-track"]'));
      // Bar only: no text slot at all, so the bar is the row's only child and runs full width.
      assert.equal(dom.find('[data-testid="phone-countdown-text"]'), null);
      assert.equal(cd.children.length, 1);
      assert.equal(cd.children[0].dataset.testid, 'phone-countdown-track');
      assert.equal(cd.textContent, '');
      assert.match(dom.find('[data-testid="phone-next-name"]').style.transition, /font-size/);
    } finally {
      m.restore();
      await dom.unmountAll();
    }
    const r = await mount(dom, { positionSec: 30.2, playing: true, beatGrid: null }, { reduce: true });
    try {
      const cd = dom.find('[data-testid="phone-countdown"]');
      assert.equal(cd.dataset.continuous, undefined);
      assert.equal(dom.findAll('[data-testid="phone-countdown-seg"]').length, 4);
      assert.equal(dom.find('[data-testid="phone-countdown-text"]'), null, 'no seconds readout with reduced motion either');
      assert.equal(cd.textContent, '');
      assert.equal(dom.find('[data-testid="phone-next-name"]').style.transition, 'none');
    } finally {
      r.restore();
      await dom.unmountAll();
    }
  });
});

test('design audit #13: All chords shows the sheet and nothing about its state once the chords are there; Loading and Unavailable are said in words, as a status', async () => {
  const React = (await import('react')).default;
  const { ChordOverlay } = await loadChordOverlay();
  // One mount per chord result; `fetchImpl` decides which result the loader reaches.
  const shown = async (fetchImpl) => {
    let out;
    await withDom(async (dom) => {
      const hadFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch');
      const realFetch = globalThis.fetch;
      globalThis.fetch = fetchImpl;
      try {
        const host = await dom.mount(React.createElement(ChordOverlay, { jobId: 'demo', view: 'chart', beatGrid: GRID, sections: SECTIONS, positionSec: null }));
        await dom.act();
        await dom.act();
        const message = dom.find('[data-testid="completed-job-message"]');
        out = { message: message?.textContent ?? null, role: message?.getAttribute('role') ?? null, sheet: dom.find('[data-testid="chord-sheet"]') !== null, all: host.textContent ?? '' };
      } finally {
        if (hadFetch) globalThis.fetch = realFetch;
        else delete globalThis.fetch;
        await dom.unmountAll();
      }
    });
    return out;
  };
  const answer = (payload) => async (url) =>
    String(url).includes('/play-chords')
      ? { ok: true, status: 200, json: async () => ({ signed_url: '/signed', expires_in_sec: 60 }) }
      : { ok: true, status: 200, json: async () => payload };

  // Unavailable: the envelope API answers 404 with a recorded reason (the loader's "never" state).
  const unavailable = await shown(async () => ({ ok: false, status: 404, json: async () => ({ reason: 'too_short' }) }));
  assert.match(unavailable.message, /too short for chord detection/);
  assert.equal(unavailable.role, 'status');
  assert.equal(unavailable.sheet, false);

  const ready = await shown(answer(PAYLOAD));
  assert.equal(ready.sheet, true, 'the sheet is there');
  assert.equal(ready.message, null);
  assert.doesNotMatch(ready.all, /\b(Ready|Loading|Unavailable)\b/);

  // Loading: a fetch that never answers.
  const loading = await shown(() => new Promise(() => {}));
  assert.equal(loading.message, 'Loading chords\u2026');
  assert.equal(loading.role, 'status');
  assert.equal(loading.sheet, false);

  // No chords, and chords that last no time (no bar to draw): said, never an empty sheet.
  const seg = (a, b) => ({ start_sec: a, end_sec: b, label: 'C:maj', confidence: 1 });
  for (const segments of [[], [seg(0, 0)]]) {
    const none = await shown(answer({ ...PAYLOAD, segments }));
    assert.equal(none.message, 'No chords were detected in this song.', JSON.stringify(segments));
    assert.equal(none.sheet, false);
  }
});

test('the duplicate "Now" label is gone: the stage names no "Now" above the chord', async () => {
  await withDom(async (dom) => {
    const m = await mount(dom, { positionSec: 30, playing: true });
    try {
      const now = dom.find('[data-testid="playhead-now"]');
      assert.ok(now);
      assert.doesNotMatch(now.textContent, /^Now/);
      assert.equal(now.children.length, 1, 'only the chord name');
    } finally {
      m.restore();
      await dom.unmountAll();
    }
  });
});

test('D6: Simple on Lucky Ticket draws 87 chords in the sheet where Detailed draws all 201', async () => {
  await withDom(async (dom) => {
    // Detailed is too dense for bars, so the sheet lists every chord once; Simple is in bars.
    for (const [simplify, want] of [[false, 201], [true, 87]]) {
      const m = await mount(dom, { view: 'chart', positionSec: null, simplify });
      try {
        assert.equal((simplify ? sheetChords : sheetNames)(dom).length, want, `simplify=${simplify}`);
        assert.equal(dom.findAll('[data-testid="chord-sheet"] button').length, 0, 'nothing to tap without onJump');
      } finally {
        m.restore();
        await dom.unmountAll();
      }
    }
  });
});

test('C4: Capo / transpose on the REAL overlay: stage chip, Now / Next and the aria-label show the shifted name; the chart too', async () => {
  const seg = (a, b, label) => ({ start_sec: a, end_sec: b, label, confidence: 1 });
  const payload = { ...PAYLOAD, duration_sec: 40, segments: [seg(0, 8, 'A:min7'), seg(8, 16, 'D:maj/3'), seg(16, 24, 'E:min7'), seg(24, 32, 'A:maj'), seg(32, 40, 'D:maj')] };
  await withDom(async (dom) => {
    const texts = (sel) => dom.findAll(sel).map((e) => e.textContent);
    // Detailed (simplify false) so the names are exactly the payload's.
    const m = await mount(dom, { payload, positionSec: 10, playing: true, simplify: false, transpose: -2, musicalKey: 'A major' });
    try {
      // Capo 2 in A major: D/F# shows as C/E, the next E:min7 as Dm7 (2 semitones DOWN)
      assert.equal(dom.find('[data-testid="playhead-now-name"]').textContent, 'C/E');
      assert.equal(dom.find('[data-testid="phone-next-name"]').textContent, 'Dm7');
      assert.match(dom.find('[data-testid="phone-now-spoken"]').textContent, /^Now C over E\. .*D minor 7\./);
      const slotTexts = texts('[data-testid^="phone-slot-"]').join('|');
      assert.match(slotTexts, /Dm7/);
      assert.doesNotMatch(slotTexts, /Em7/, 'the stored E:min7 is not shown');
      assert.ok(dom.findAll('[aria-label]').every((e) => !/D major over F/.test(e.getAttribute('aria-label'))), 'no stale name in an aria-label');
      // the key decides the spelling: in F major the same Capo 2 spells flats
      await m.rerender({ transpose: 3, musicalKey: 'F major' });
      assert.equal(dom.find('[data-testid="playhead-now-name"]').textContent, 'F/A');
      // D/F# up 3 = F/A (key F major +3 = Ab major)
      // the key picks the accidental: Am7 up 1 in E major (new key F major) is B-flat, not A-sharp
      await m.rerender({ positionSec: 4, transpose: 1, musicalKey: 'E major' });
      assert.equal(dom.find('[data-testid="playhead-now-name"]').textContent, 'B\u266Dm7');
      await m.rerender({ positionSec: 10 });
      // Capo off: the stored names again
      await m.rerender({ transpose: 0 });
      assert.equal(dom.find('[data-testid="playhead-now-name"]').textContent, 'D/F\u266F');
      assert.equal(dom.find('[data-testid="phone-next-name"]').textContent, 'Em7');
      // Simple stays on when transposed (the chart draws the merged run set)
      await m.rerender({ transpose: -2, simplify: true });
      assert.equal(dom.find('[data-testid="playhead-now-name"]').textContent, 'C/E');
    } finally {
      m.restore();
      await dom.unmountAll();
    }
    // the chord sheet, drawn and spoken
    const c = await mount(dom, { payload, view: 'chart', positionSec: null, simplify: false, transpose: -2, musicalKey: 'A major' });
    try {
      const spoken = dom.findAll('[data-testid^="sheet-bar-"]').map((x) => x.getAttribute('aria-label')).join('|');
      const drawn = sheetChords(dom).join('|');
      assert.match(drawn, /Gm7/);
      assert.match(drawn, /C\/E/);
      assert.doesNotMatch(drawn, /Am7/);
      assert.match(spoken, /G minor 7/);
      assert.match(spoken, /C over E/);
      assert.doesNotMatch(spoken, /A minor 7/);
    } finally {
      c.restore();
      await dom.unmountAll();
    }
  });
});

test('C4: Simple stays on when a capo is set: Lucky Ticket draws 87 chords in the sheet at Capo 2, with shifted names', async () => {
  await withDom(async (dom) => {
    const drawn = async (props) => {
      const m = await mount(dom, { view: 'chart', positionSec: null, simplify: true, ...props });
      try {
        return sheetChords(dom);
      } finally {
        m.restore();
        await dom.unmountAll();
      }
    };
    const plain = await drawn({ transpose: 0 });
    assert.equal(plain.length, 87);
    const shifted = await drawn({ transpose: -2, musicalKey: 'A major' });
    assert.equal(shifted.length, 87, 'Simple (87), not Detailed (201), when transposed');
    assert.notDeepEqual(shifted, plain, 'the names moved');
    assert.ok(shifted.some((t) => /^G/.test(t)) && plain.some((t) => /^A/.test(t)), 'A shapes show as G');
  });
});

test('review #333: Simple (bars) hides the beat dots beside the countdown; Next grows only into the width Now leaves', async () => {
  await withDom(async (dom) => {
    const m = await mount(dom, { positionSec: 30, playing: true, simplify: true });
    try {
      assert.equal(dom.find('[data-testid="phone-chords"]').dataset.mode, 'bars');
      let checked = 0;
      for (let t = 20; t < 120; t += 0.37) {
        await m.rerender({ positionSec: t });
        if (!dom.find('[data-testid="phone-countdown"]')) continue;
        assert.equal(dom.find('[data-testid="phone-beats"]'), null, `beat dots beside the countdown at ${t.toFixed(2)}`);
        checked++;
      }
      assert.ok(checked > 200);
    } finally {
      m.restore();
      await dom.unmountAll();
    }
    // A narrow stage: Now (sized first) leaves less width, so Next grows less than 64 on some last beats.
    const n = await mount(dom, { positionSec: 30, playing: true, simplify: false }, { w: 250, h: 520 });
    try {
      const grown = [];
      for (let t = 20; t < 200; t += 0.37) {
        await n.rerender({ positionSec: t });
        const next = dom.find('[data-testid="phone-next-name"]');
        if (next?.dataset.grown === 'true') grown.push(Number(next.dataset.growPx));
      }
      assert.ok(grown.length > 20, `${grown.length} last beats`);
      assert.ok(grown.some((p) => p < 64), `Next grew to 64 on every last beat at 250px: ${grown}`);
      // Next stays beside Now, so the bars never move: this narrow, it gives way to 32 before Now goes under 72.
      assert.ok(grown.every((p) => p >= 32), `${grown}`);
    } finally {
      n.restore();
      await dom.unmountAll();
    }
    // A normal phone's stage: never under 44.
    const o = await mount(dom, { positionSec: 30, playing: true, simplify: false }, { w: 335, h: 520 });
    try {
      let seen = 0;
      for (let t = 20; t < 200; t += 0.37) {
        await o.rerender({ positionSec: t });
        const next = dom.find('[data-testid="phone-next-name"]');
        if (!next) continue;
        seen++;
        assert.ok(Number(next.dataset.growPx) >= 44, `Next ${next.dataset.growPx} at ${t.toFixed(2)}`);
      }
      assert.ok(seen > 200);
    } finally {
      o.restore();
      await dom.unmountAll();
    }
  });
});

// 27C PR-2 (R01 I7): while the stems load there is no playable position (positionSec null), so
// there is no current chord and the Now slot shows the "—" placeholder. It drew in --chord-now
// amber, a big amber bar under "Loading the parts…". Amber is only the current chord: the
// placeholder is neutral; the current chord itself is unchanged (amber, same size ladder).
test('27C PR-2: no current chord (loading, positionSec null) -> the Now placeholder is neutral, never amber; a real current chord stays --chord-now', async () => {
  await withDom(async (dom) => {
    const m = await mount(dom, { positionSec: null, playing: false });
    try {
      const name = dom.find('[data-testid="playhead-now-name"]');
      assert.ok(name, 'the Now slot renders while loading');
      assert.equal(name.textContent, '—');
      assert.equal(name.getAttribute('data-placeholder'), 'true');
      const color = name.getAttribute('style') ?? '';
      assert.doesNotMatch(color, /chord-now|#f59e0b|245,\s*158|accent/i);
      assert.match(color, /color:\s*var\(--text-subtle/);
      // No bar is marked current, so no amber edge anywhere on the stage.
      assert.equal(dom.findAll('[data-testid="phone-chords"] [data-current="true"]').length, 0);
      assert.doesNotMatch(dom.find('[data-testid="phone-chords"]').innerHTML, /chord-now|#f59e0b/i);
      const loadingPx = Number.parseFloat(name.style.fontSize);
      await m.rerender({ positionSec: 30, playing: true });
      const cur = dom.find('[data-testid="playhead-now-name"]');
      assert.notEqual(cur.textContent, '—');
      assert.equal(cur.getAttribute('data-placeholder'), null);
      assert.match(cur.getAttribute('style') ?? '', /color:\s*var\(--chord-now, #f59e0b\)/);
      assert.ok(Number.isFinite(loadingPx) && loadingPx > 0);
    } finally {
      m.restore();
      await dom.unmountAll();
    }
  });
});
