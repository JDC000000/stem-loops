// Rename song parts (Phase C C3) and the one-tap fix: names, device storage + the chip strip + the
// player wiring. Pure module imported directly; SectionLoop is transpiled the
// way test/play-sections.test.mjs does (no browser: markup + DOM harness only).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import {
  MAX_PART_NAME_LEN, PART_CHOICES, PART_NAMES_PENDING_KEY_PREFIX, clearAllPartNames, editPartNames, isPartStartMs, matchStarts, partNameEdit, savedSlots, partNamesKey, partNameSlot, sanitizePartName, readPartNames, writePartNames, applyPartNames, collectPartNames, canRenameParts,
} from '../src/lib/play/part-names.ts';
import { nameRegions, NO_RUN } from '../src/lib/play/sections.ts';
import { withDom, setNativeValue } from './helpers/dom.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const toJs = (src) => ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

const REGIONS = [0, 23.4, 66, 110.2].map((s, i, a) => ({ startSec: s, endSec: a[i + 1] ?? 150 }));
const NAMED = nameRegions(REGIONS);
const DEFAULTS = NAMED.map((n) => n.name);
const TIMES = NAMED.map((n) => n.time);

/** A Map-backed Storage. */
const fakeStorage = () => {
  const m = new Map();
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
};

test('storage round-trip: save, read back, per section start time', () => {
  const st = fakeStorage();
  assert.equal(writePartNames('job-1', { [partNameSlot(REGIONS[1])]: 'Verse', [partNameSlot(REGIONS[3])]: 'Outro' }, st), true);
  const back = readPartNames('job-1', st);
  assert.deepEqual(back, { 23400: 'Verse', 110200: 'Outro' });
  assert.deepEqual(applyPartNames(REGIONS, back), ['Part 1', 'Verse', 'Part 3', 'Outro']);
});

test('default fallback: nothing saved, bad JSON, wrong shapes, no storage, throwing storage', () => {
  const st = fakeStorage();
  assert.deepEqual(readPartNames('j', st), {});
  assert.deepEqual(applyPartNames(REGIONS, {}), DEFAULTS);
  for (const bad of ['{not json', '[]', '"x"', 'null', '42', '{"23":7,"0":"   "}', '["Intro","Verse"]']) {
    st.m.set(partNamesKey('j'), bad);
    assert.deepEqual(readPartNames('j', st), {}, bad);
  }
  assert.deepEqual(readPartNames('j', null), {});
  assert.equal(writePartNames('j', { 0: 'A' }, null), false);
  const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('x'); } };
  assert.deepEqual(readPartNames('j', boom), {});
  assert.equal(writePartNames('j', { 0: 'A' }, boom), false);
  // an empty name returns that part to its default and an empty map removes the entry
  writePartNames('j', { 0: 'Intro' }, st);
  const names = readPartNames('j', st);
  writePartNames('j', editPartNames(names, collectPartNames(['', 'Part 2', '  ', ''], REGIONS, DEFAULTS, names)), st);
  assert.equal(st.m.has(partNamesKey('j')), false);
});

test('max length 24 and trim: spaces trimmed, inner runs collapsed, long names cut, never an empty-looking name', () => {
  assert.equal(MAX_PART_NAME_LEN, 24);
  assert.equal(sanitizePartName('   Big  chorus  '), 'Big chorus');
  assert.equal(sanitizePartName('x'.repeat(40)), 'x'.repeat(24));
  assert.equal(sanitizePartName('a'.repeat(23) + '   zzz'), 'a'.repeat(23));
  assert.equal(sanitizePartName('   '), '');
  assert.equal(sanitizePartName(7), '');
  const st = fakeStorage();
  writePartNames('j', { 0: '  Solo  ', 23400: 'y'.repeat(60) }, st);
  assert.deepEqual(JSON.parse(st.m.get(partNamesKey('j'))), { 0: 'Solo', 23400: 'y'.repeat(24) });
  assert.deepEqual(collectPartNames(['  Hook ', 'Part 2', '', 'z'.repeat(30)], REGIONS, DEFAULTS).map((e) => [e.slot, e.name]), [['0', 'Hook'], ['110200', 'z'.repeat(24)]]);
  assert.equal(sanitizePartName('A\u0000B\u0007'), 'A B', 'control characters are not stored');
});

test('per-job isolation: one job\'s names never show on another', () => {
  const st = fakeStorage();
  writePartNames('job-A', { 0: 'Alpha' }, st);
  writePartNames('job-B', { 0: 'Beta' }, st);
  assert.deepEqual(readPartNames('job-A', st), { 0: 'Alpha' });
  assert.deepEqual(readPartNames('job-B', st), { 0: 'Beta' });
  assert.deepEqual(readPartNames('job-C', st), {});
  assert.notEqual(partNamesKey('job-A'), partNamesKey('job-B'));
  assert.equal(st.m.size, 2);
  assert.deepEqual(readPartNames('', st), {}, 'no job id, no names');
});

// ── the strip ───────────────────────────────────────────────────────────────
let loaded;
async function loadStrip() {
  if (loaded) return loaded;
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'part-names-'));
  writeFileSync(join(dir, 'sections.mjs'), toJs(readFileSync(join(WEB, 'src/lib/play/sections.ts'), 'utf8')));
  writeFileSync(join(dir, 'styles.mjs'), 'export default new Proxy({}, { get: (_, k) => String(k) });');
  const js = toJs(readFileSync(join(WEB, 'src/components/play/SectionLoop.tsx'), 'utf8'))
    .replace(/from ['"]@\/lib\/play\/sections['"]/g, "from './sections.mjs'")
    .replace(/from ['"]\.\/SectionLoop\.module\.css['"]/g, "from './styles.mjs'");
  writeFileSync(join(dir, 'SectionLoop.mjs'), js);
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const mod = await import(pathToFileURL(join(dir, 'SectionLoop.mjs')).href);
  loaded = { mod, React, render: (p) => renderToStaticMarkup(React.createElement(mod.SectionLoop, p)) };
  return loaded;
}
const noop = () => {};
const flat = (html) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');

test('chip shows the custom name, keeps the start time and the colour; others keep "Part N"', async () => {
  const { render } = await loadStrip();
  const names = applyPartNames(REGIONS, { [partNameSlot(REGIONS[1])]: 'Verse' });
  const html = render({ names, times: TIMES, tones: NAMED.map((n) => n.tone), state: NO_RUN, onTap: noop, onLongPress: noop });
  const text = flat(html);
  assert.match(text, /\|Verse\| · \|0:23\|/);
  assert.match(text, /\|Part 1\| · \|0:00\|/);
  assert.match(text, /\|Part 3\| · \|1:06\|/);
  assert.doesNotMatch(text, /Part 2/);
  assert.equal((html.match(/<button/g) || []).length, 4);
  assert.match(html, /Looping|Sections\./, 'legend still names the strip');
  const looping = render({ names, state: { run: { lo: 1, hi: 1 }, on: true }, onTap: noop, onLongPress: noop });
  assert.match(looping, /Looping Verse\./, 'the legend uses the custom name');
});

test('chips with long names stay inside the strip: the name truncates (ellipsis CSS), the time never does', () => {
  const css = readFileSync(join(WEB, 'src/components/play/SectionLoop.module.css'), 'utf8');
  assert.match(css, /\.chip \{ max-width: 100%; \}/);
  assert.match(css, /\.name \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.time \{ flex: none; \}/);
  assert.match(css, /height: var\(--touch-min, 44px\)/);
  assert.match(css, /border-radius: 22px/);
});

test('gestures unchanged with a custom name: tap = jump (onTap), 500 ms hold = loop (onLongPress)', async () => {
  const { mod, React } = await loadStrip();
  assert.equal(mod.LONG_PRESS_MS, 500);
  await withDom(async (dom) => {
    const taps = [];
    const longs = [];
    const names = applyPartNames(REGIONS, { [partNameSlot(REGIONS[1])]: 'Verse' });
    await dom.mount(React.createElement(mod.SectionLoop, { names, state: NO_RUN, onTap: (i) => taps.push(i), onLongPress: (i) => longs.push(i) }));
    const chip = dom.findAll('button')[1];
    assert.match(chip.textContent, /Verse/);
    await dom.act(() => chip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
    assert.deepEqual(taps, [1]);
    await dom.pointer('pointerdown', chip, { clientX: 10, clientY: 10, pointerType: 'touch' });
    await dom.advance(450);
    assert.deepEqual(longs, []);
    await dom.advance(100);
    assert.deepEqual(longs, [1]);
    await dom.pointer('pointerup', chip, { clientX: 10, clientY: 10, pointerType: 'touch' });
    await dom.unmountAll();
  });
});

// ── the player wiring (source-level: PlayerScreen needs effects + a browser) ──
test('player: "Rename parts" is a Song info button (D6) that opens the sheet; chips get the custom names; saves go through part-names', () => {
  const src = readFileSync(join(WEB, 'src/components/play/PlayerScreen.tsx'), 'utf8');
  assert.match(src, /data-testid="info-rename-parts"[\s\S]{0,200}setRenameOpen\(true\)[\s\S]{0,80}Rename parts/);
  assert.doesNotMatch(src, /menu-rename-parts/, 'D6 (audit #2): not a ⋯ menu item any more');
  assert.match(src, /applyPartNames\(sections, customNames\)/);
  assert.match(src, /openPartNames\(\{ jobId, account: parseAccountNames\(partFixes\) \}\)/);
  assert.match(src, /saveNames\(collectPartNames\(drafts, sections, defaultNames, customNames\)\)/);
  assert.match(src, /<SectionLoop[\s\S]{0,80}names=\{names\}/);
  assert.doesNotMatch(readFileSync(join(WEB, 'src/lib/play/part-names.ts'), 'utf8'), /fetch\(|\/api\//, 'the rules and the device copy: the network is part-name-sync alone');
  const sheet = readFileSync(join(WEB, 'src/components/play/RenameParts.tsx'), 'utf8');
  assert.match(sheet, /maxLength=\{MAX_PART_NAME_LEN\}/);
  assert.match(sheet, /type="submit"[\s\S]{0,120}Save/);
  assert.match(sheet, /onClick=\{onClose\}[\s\S]{0,120}Cancel/);
  const css = readFileSync(join(WEB, 'src/components/play/RenameParts.module.css'), 'utf8');
  assert.equal((css.match(/height: 44px/g) || []).length >= 2, true, 'inputs and buttons are >= 44px');
  assert.doesNotMatch(css, /background: var\(--accent/, 'lime stays the Play button\'s alone (A5)');
  assert.match(css, /\.save \{ background: var\(--bg-selected\); border: 2px solid #fff/);
});

test('a stored ARRAY is rejected (its indexes would land on real slots)', () => {
  const st = fakeStorage();
  st.m.set(partNamesKey('j'), JSON.stringify(['Intro', 'Verse']));
  assert.deepEqual(readPartNames('j', st), {});
  assert.deepEqual(applyPartNames([{ startSec: 0, endSec: 1 }, { startSec: 0.001, endSec: 2 }], readPartNames('j', st)), ['Part 1', 'Part 2']);
});

test('two parts that start in the same second keep separate names (ms key)', () => {
  const two = [{ startSec: 10, endSec: 10.4 }, { startSec: 10.4, endSec: 20 }];
  const d = ['Part 1', 'Part 2'];
  const m = editPartNames({}, collectPartNames(['Hook', 'Bridge'], two, d));
  assert.equal(Object.keys(m).length, 2);
  assert.deepEqual(applyPartNames(two, m), ['Hook', 'Bridge']);
});

test('"Rename parts" is offered only for a playable song with at least one part', () => {
  assert.equal(canRenameParts(true, 3), true);
  assert.equal(canRenameParts(true, 0), false);
  assert.equal(canRenameParts(false, 3), false);
  const src = readFileSync(join(WEB, 'src/components/play/PlayerScreen.tsx'), 'utf8');
  assert.match(src, /canRenameParts\(playable, sections\.length\) \? \([\s\S]{0,200}info-rename-parts/);
});

const part = (startSec, label, confidence) => ({ startSec, endSec: startSec + 10, label, confidence, detected: true });
const SONG = [part(0, 'intro', 0.9), part(10, 'chorus', 0.9), part(20, 'verse', 0.9), part(30, 'chorus', 0.3), part(40, 'mystery', 0.9)];

test('a choice removes the "?" and is numbered with the other parts of that name; a typed name is shown as typed', () => {
  assert.deepEqual(applyPartNames(SONG, {}), nameRegions(SONG).map((n) => n.name));
  assert.deepEqual(applyPartNames(SONG, {}), ['Intro', 'Chorus 1', 'Verse', 'Chorus 2?', 'Part 5']);
  assert.deepEqual(applyPartNames(SONG, { 30000: 'Chorus' }), ['Intro', 'Chorus 1', 'Verse', 'Chorus 2', 'Part 5'], 'the guess confirmed');
  assert.deepEqual(applyPartNames(SONG, { 20000: 'Chorus' }), ['Intro', 'Chorus 1', 'Chorus 2', 'Chorus 3?', 'Part 5']);
  assert.deepEqual(applyPartNames(SONG, { 30000: 'Verse', 40000: 'Solo' }), ['Intro', 'Chorus', 'Verse 1', 'Verse 2', 'Solo']);
  assert.deepEqual(applyPartNames(SONG, { 10000: 'Hook' }), ['Intro', 'Hook', 'Verse', 'Chorus 2?', 'Part 5'], 'the others keep their names');
  for (const c of PART_CHOICES) assert.equal(applyPartNames([part(0, 'verse', 0.1)], { 0: c })[0], c);
});

test('matching: nearest start within 1.5 s, closest pair first, each name used once', () => {
  assert.deepEqual(matchStarts([10000], [11500]), [0]);
  assert.deepEqual(matchStarts([10000], [11501]), [-1]);
  assert.deepEqual(matchStarts([10000], [8500]), [0]);
  assert.deepEqual(matchStarts([10000, 11000], [10900]), [-1, 0], 'the nearer part gets it, not the first one');
  assert.deepEqual(matchStarts([10000, 11000], [10900, 10400]), [1, 0]);
  assert.deepEqual(matchStarts([10000], [10600, 9900]), [1]);
  assert.deepEqual(matchStarts([10000], [NaN]), [-1]);
  assert.deepEqual(matchStarts([], [1]), []);
  // Bar lines corrected by one beat: every name follows its part.
  const moved = SONG.map((r) => ({ ...r, startSec: r.startSec + 0.47 }));
  assert.deepEqual(applyPartNames(moved, { 0: 'Verse', 30000: 'Hook' }), ['Verse 1', 'Chorus 1', 'Verse 2', 'Hook', 'Part 5']);
});

test('an edit reuses the key of the name the part already shows, so a moved start never leaves a second name behind', () => {
  const moved = SONG.map((r) => ({ ...r, startSec: r.startSec + 0.47 }));
  assert.deepEqual(savedSlots(moved, { 30000: 'Hook' }), [null, null, null, '30000', null]);
  assert.deepEqual(partNameEdit(moved, { 30000: 'Hook' }, 3, 'Verse'), { slot: '30000', name: 'Verse', label: 'chorus', confidence: 0.3 });
  assert.equal(partNameEdit(moved, {}, 3, 'Verse').slot, '30470');
  const odd = partNameEdit([{ startSec: 0, endSec: 1, label: 'x'.repeat(60), confidence: NaN }], {}, 0, 'Solo');
  assert.deepEqual([odd.label.length, odd.confidence], [40, null]);
  assert.deepEqual(partNameEdit([{ startSec: 0, endSec: 1 }], {}, 0, null), { slot: '0', name: null, label: null, confidence: null });
});

test('rename sheet: only changed fields are saved; a confirmed guess left alone stays confirmed', () => {
  const d = nameRegions(SONG).map((n) => n.name);
  const custom = { 0: 'Intro', 30000: 'Chorus', 10000: 'Hook' };
  const shown = SONG.map((_, i) => custom[i * 10000] ?? d[i]).map((n, i) => (n === d[i] ? '' : n));
  assert.deepEqual(shown, ['', 'Hook', '', 'Chorus', '']);
  assert.deepEqual(collectPartNames(shown, SONG, d, custom), []);
  assert.deepEqual(collectPartNames(['', '', 'Bridge', 'Chorus 2?', ''], SONG, d, custom).map((e) => [e.slot, e.name]), [['10000', null], ['20000', 'Bridge'], ['30000', null]]);
});

test('isPartStartMs: whole milliseconds, 0 to 24 h', () => {
  for (const ok of [0, 1, 86_400_000]) assert.equal(isPartStartMs(ok), true);
  for (const bad of [-1, 1.5, 86_400_001, NaN, Infinity, '0', null, undefined]) assert.equal(isPartStartMs(bad), false, String(bad));
});

test('sign-out clears the names waiting to be sent as well', () => {
  const st = fakeStorage();
  Object.defineProperty(st, 'length', { get: () => st.m.size });
  st.key = (i) => [...st.m.keys()][i] ?? null;
  st.m.set(`${PART_NAMES_PENDING_KEY_PREFIX}a`, '{}').set(partNamesKey('a'), '{}').set('other', '1');
  clearAllPartNames(st);
  assert.deepEqual([...st.m.keys()], ['other']);
});

// ── #386: the storage-failure toast does not cover the my-part pills ──────
test('#386: the player toast is top-anchored under the header, clear of the pills, and keeps role="status"', () => {
  const src = readFileSync(join(WEB, 'src/components/play/PlayerScreen.tsx'), 'utf8');
  // The player adds its own class to the shared set-list toast; the live region is unchanged.
  assert.match(src, /<p className=\{`\$\{setStyles\.toast\} \$\{styles\.toast\}`\} role="status" data-testid="set-toast">/);
  // `.root .toast` only matches if the toast renders inside the player root <section>.
  const rootOpen = src.indexOf('className={styles.root}');
  const toastAt = src.indexOf('data-testid="set-toast"');
  const rootClose = src.lastIndexOf('</section>');
  assert.ok(rootOpen > 0 && rootOpen < toastAt && toastAt < rootClose, 'the toast is a descendant of .root');

  const css = readFileSync(join(WEB, 'src/components/play/Player.module.css'), 'utf8');
  const rule = css.match(/\.root \.toast \{([^}]*)\}/);
  assert.ok(rule, 'a .root .toast rule (specificity 0,2,0 beats the shared .toast whatever the load order)');
  const top = rule[1].match(/top: calc\((\d+)px \+ env\(safe-area-inset-top, 0px\) \+ (\d+)px\)/);
  assert.ok(top, 'top-anchored below the header and the top safe area');
  assert.match(rule[1], /bottom: auto;/, 'the shared bottom: 140px anchor is cleared');
  assert.doesNotMatch(rule[1], /background|--accent/, 'no fill change (lime stays Play\'s alone)');

  // Geometry at 360x800 (no insets): header 56px, then the stage (14px top padding + 200px chord floor),
  // and only then the section strip, the pills and the transport.
  const header = Number(css.match(/\.head \{[^}]*height: (\d+)px/)[1]);
  const stagePad = Number(css.match(/\.stage \{[^}]*padding: (\d+)px/)[1]);
  const chordFloor = Number(css.match(/\.chords \{[^}]*min-height: (\d+)px/)[1]);
  assert.equal(Number(top[1]), header, 'the offset tracks the header height');
  const toastTop = header + Number(top[2]);
  const pillsTopMin = header + stagePad + chordFloor;
  // The toast: 14px text, 10px padding top and bottom, 1px border. Even three wrapped lines at
  // line-height 1.5 (21px) end well above the pills.
  const setCss = readFileSync(join(WEB, 'src/components/setlists/SetLists.module.css'), 'utf8');
  const toast = setCss.match(/\.toast \{([^}]*)\}/)[1];
  assert.match(toast, /padding: 10px 14px;/);
  assert.match(toast, /font-size: var\(--text-md\);/);
  const toastBottomMax = toastTop + 10 * 2 + 2 + 3 * 21;
  assert.ok(toastBottomMax < pillsTopMin, `toast ends by ${toastBottomMax}px, pills start at >= ${pillsTopMin}px`);
  // The old anchor: 140px up from an 800px screen's bottom is y=660, inside the pills/transport band.
  assert.match(toast, /bottom: calc\(140px/, 'the shared toast (set-list pages) is unchanged');
});

// ── #422: the toast does not absorb taps on the notice / Retry beneath it ──
test('#422: the player toast passes taps through (pointer-events: none) and has no controls of its own', () => {
  // Comments blanked first, so prose that names the property cannot satisfy the gate.
  const css = readFileSync(join(WEB, 'src/components/play/Player.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/\.root \.toast \{([^}]*)\}/g)];
  assert.equal(rules.length, 1, 'exactly one .root .toast rule');
  assert.match(rules[0][1], /(?:^|[;\s])pointer-events:\s*none;/, '.root .toast sets pointer-events: none');
  // pointer-events: none is only safe while the toast holds plain text: a button or link inside
  // it would be untappable.
  const src = readFileSync(join(WEB, 'src/components/play/PlayerScreen.tsx'), 'utf8');
  const body = src.match(/data-testid="set-toast">([\s\S]*?)<\/p>/);
  assert.ok(body, 'the toast <p> is found');
  assert.doesNotMatch(body[1], /<(?:button|a|Link)\b|onClick/, 'the toast contains no interactive element');
});

// ── F1: the "+N more" cue is re-measured when a name changes ────────────────
test('strip (DOM): renaming a part re-measures overflow, so the "+N more" cue appears without any scroll or resize', async () => {
  const { mod, React } = await loadStrip();
  await withDom(async (dom) => {
    // Fake layout: a name over 10 chars makes its chip fill a whole row (one chip per row); short names all share row 0.
    const proto = dom.window.Element.prototype;
    const original = proto.getBoundingClientRect;
    const rect = (top, bottom) => ({ top, bottom, left: 0, right: 10, width: 10, height: bottom - top, x: 0, y: top, toJSON() {} });
    proto.getBoundingClientRect = function () {
      if (this.hasAttribute?.('data-index')) {
        const names = [...this.parentElement.querySelectorAll('button[data-index]')].map((b) => b.textContent);
        const wide = names.some((t) => t.length > 12);
        const i = Number(this.getAttribute('data-index'));
        return wide ? rect(i * 52, i * 52 + 44) : rect(4, 48);
      }
      return rect(0, 52); // the list box
    };
    const props = (names) => ({ names, state: NO_RUN, onTap: noop, onLongPress: noop });
    const host = await dom.mount(React.createElement(mod.SectionLoop, props(DEFAULTS)));
    assert.equal(dom.find('[data-testid="section-more"]'), null, 'everything fits before the rename');
    await dom.rerender(host, React.createElement(mod.SectionLoop, props(['Part 1', 'A very long chorus name', 'Part 3', 'Part 4'])));
    const cue = dom.find('[data-testid="section-more"]');
    assert.ok(cue, 'the cue must appear after a rename that pushes chips out of view');
    assert.equal(cue.textContent, '+3 more \u2193');
    await dom.rerender(host, React.createElement(mod.SectionLoop, props(DEFAULTS)));
    assert.equal(dom.find('[data-testid="section-more"]'), null, 'and go away again when the names are short');
    await dom.unmountAll();
    proto.getBoundingClientRect = original;
  });
});

// ── F3: the Rename sheet's behaviour ────────────────────────────────────────
let sheetMod;
async function loadSheet() {
  if (sheetMod) return sheetMod;
  const g = buildModuleGraph({ name: 'rename-parts', entries: ['components/play/RenameParts.tsx'] });
  sheetMod = { ...(await import(g.url('components/play/RenameParts.tsx'))), React: (await import('react')).default };
  return sheetMod;
}

test('rename sheet (DOM): pre-fills custom names only; edits do NOT save; Save passes every field; Cancel discards', async () => {
  const { RenameParts, React } = await loadSheet();
  await withDom(async (dom) => {
    const saves = [];
    let closed = 0;
    const current = ['Part 1', 'Verse', 'Part 3', 'Part 4'];
    const el = () => React.createElement(RenameParts, { open: true, onClose: () => closed++, defaults: DEFAULTS, current, times: TIMES, onSave: (d) => saves.push(d) });
    await dom.mount(el());
    const inputs = dom.findAll('input[type="text"]');
    assert.equal(inputs.length, 4);
    assert.deepEqual(inputs.map((i) => i.value), ['', 'Verse', '', ''], 'a default name is an empty field, a custom one is filled');
    assert.ok(inputs.every((i) => i.getAttribute('maxlength') === '24'));
    assert.deepEqual(inputs.map((i) => i.getAttribute('placeholder')), DEFAULTS);
    // typing saves nothing
    await dom.act(async () => { setNativeValue(inputs[0], 'Intro'); });
    await dom.act(async () => { setNativeValue(inputs[1], ''); });
    assert.deepEqual(saves, [], 'nothing is saved per keystroke');
    // Save submits every field, in order
    const form = dom.find('[data-testid="rename-parts-form"]');
    await dom.act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.deepEqual(saves, [['Intro', '', '', '']]);
    // Cancel closes without saving
    saves.length = 0;
    await dom.act(async () => { setNativeValue(dom.findAll('input[type="text"]')[2], 'Typed then cancelled'); });
    await dom.act(async () => { dom.find('[data-testid="rename-parts-cancel"]').click(); });
    assert.equal(closed, 1);
    assert.deepEqual(saves, []);
    await dom.unmountAll();
  });
});

test('rename sheet (DOM): reopening starts from the saved names, not the discarded draft', async () => {
  const { RenameParts, React } = await loadSheet();
  await withDom(async (dom) => {
    const base = { onClose: () => {}, defaults: DEFAULTS, current: DEFAULTS, times: TIMES, onSave: () => {} };
    const host = await dom.mount(React.createElement(RenameParts, { ...base, open: true }));
    await dom.act(async () => { setNativeValue(dom.findAll('input[type="text"]')[0], 'Draft'); });
    await dom.rerender(host, React.createElement(RenameParts, { ...base, open: false }));
    await dom.rerender(host, React.createElement(RenameParts, { ...base, open: true }));
    assert.deepEqual(dom.findAll('input[type="text"]').map((i) => i.value), ['', '', '', '']);
    await dom.unmountAll();
  });
});

test('the chord stage shows the name it is given, and names the part itself when it is given none', async () => {
  const { phoneSections } = await import('../src/components/ChordPhone.helpers.ts');
  assert.deepEqual(phoneSections(SONG, 60).map((s) => s.name), ['Intro', 'Chorus 1', 'Verse', 'Chorus 2?', 'Part 5']);
  const names = applyPartNames(SONG, { 30000: 'Hook' });
  assert.deepEqual(phoneSections(SONG.map((r, i) => ({ ...r, name: names[i] })), 60).map((s) => s.name), ['Intro', 'Chorus 1', 'Verse', 'Hook', 'Part 5']);
});

test('strip (DOM): a rename keeps the current part in view', async () => {
  const { mod, React } = await loadStrip();
  await withDom(async (dom) => {
    const host = await dom.mount(React.createElement(mod.SectionLoop, { names: DEFAULTS, current: 3, state: NO_RUN, onTap: noop, onLongPress: noop }));
    const chip = dom.find('button[data-index="3"]');
    const list = chip.parentElement;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 208 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 52 });
    list.getBoundingClientRect = () => ({ top: 0, bottom: 52 });
    chip.getBoundingClientRect = () => ({ top: 160, bottom: 204 });
    await dom.rerender(host, React.createElement(mod.SectionLoop, { names: ['Part 1', 'Part 2', 'Part 3', 'Bridge'], current: 3, state: NO_RUN, onTap: noop, onLongPress: noop }));
    assert.equal(dom.find('button[data-index="3"]') === chip, true, 'the same button, so focus and scroll stay');
    assert.equal(list.scrollTop, 152);
    await dom.unmountAll();
  });
});
