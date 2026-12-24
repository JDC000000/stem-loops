/**
 * LoopCard WAV control (issue #702) -- the REAL component, mounted in happy-dom.
 *
 * Bug: with no signed_url the "WAV" control was still an <a href="#" download>: tappable,
 * in the Tab order, jumped the page to the top and (with a filename) saved the HTML page as
 * <name>.wav. aria-disabled and a colour change do not stop an anchor. Now: no usable URL
 * means a plain non-link element with no href, no download and no tabindex.
 *
 * Replaced at the import seam: useAudition (so loading/playing can be set), wave-colors and
 * the css import. wavesurfer.js is only imported when waveform_peaks has length; none is passed.
 * Not covered here: layout, real taps, screen readers (helpers/dom.mjs header).
 */

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');

async function loadLoopCard() {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'loop-card-'));
  const stub = (name, src) => {
    const f = join(outDir, `${name}.mjs`);
    writeFileSync(f, src);
    return pathToFileURL(f).href;
  };
  // The audition state comes from globalThis.__audition so each test can set it.
  const audUrl = stub('use-audition', `export const useAudition = () => globalThis.__audition;`);
  const waveUrl = stub(
    'wave-colors',
    `export const onWaveTokensChange = () => () => {}; export const resolveWaveColors = () => ({});`,
  );
  const cssUrl = stub('empty-css', ``);

  const js = ts
    .transpileModule(readFileSync(join(WEB, 'src/components/LoopCard.tsx'), 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    })
    .outputText.replace(/from ['"]@\/hooks\/useAudition['"]/g, `from '${audUrl}'`)
    .replace(/from ['"]@\/lib\/wave-colors['"]/g, `from '${waveUrl}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${pathToFileURL(join(WEB, 'src/lib/play/notation.ts')).href}'`)
    .replace(/import ['"]@\/styles\/loop-card\.css['"]/g, `import '${cssUrl}'`);
  assert.ok(!/from ['"]@\//.test(js) && !/import ['"]@\//.test(js), 'an @/ import was not stubbed');

  const out = join(outDir, 'LoopCard.mjs');
  writeFileSync(out, js);
  return await import(pathToFileURL(out).href);
}

const loop = (over = {}) => ({
  id: 'l1',
  stem: 'drums',
  section_label: 'verse',
  start_bar: 8,
  bar_count: 4,
  energy_class: 'mid',
  bpm: 120,
  musical_key: 'C major',
  filename: 'verse_drums.wav',
  signed_url: 'https://signed.example/verse_drums.wav?sig=1',
  ...over,
});

function setAudition(over = {}) {
  globalThis.__audition = { playing: false, loading: false, toggle: () => {}, ...over };
}

async function render(l) {
  const { LoopCard } = await loadLoopCard();
  // 29C: a card is an <li> of its part's list, numbered within the part.
  return LoopCard && React.createElement('ul', null, React.createElement(LoopCard, { loop: l, n: 3 }));
}

/** The WAV control: whatever element in the action row carries the class. */
const wav = (dom) => dom.find('.loop-card .btn-download-wav');

/** Shared "this is not a live control" assertions for the no-URL cases. */
function assertDeadWav(dom) {
  const card = dom.find('.loop-card');
  assert.equal(card.querySelectorAll('a[href]').length, 0, 'no link may remain in the card');
  assert.equal(card.querySelectorAll('[download]').length, 0, 'nothing may carry a download attribute');
  const el = wav(dom);
  assert.ok(el, 'the greyed WAV control must still be shown');
  assert.equal(el.getAttribute('aria-disabled'), 'true');
  assert.match(el.getAttribute('aria-label'), /WAV, not available$/, 'round 3: an icon, named by aria-label');
  assert.equal(el.hasAttribute('href'), false);
  assert.equal(el.hasAttribute('download'), false);
  assert.equal(el.hasAttribute('tabindex'), false, 'must not be in the Tab order');
  assert.notEqual(el.tagName, 'A');
  assert.notEqual(el.tagName, 'BUTTON');
  assert.equal(el.getAttribute('role'), 'link', 'a disabled link, not a button');
}

test('with a signed_url the WAV control is the same download link', async () => {
  setAudition();
  const el = await render(loop());
  await withDom(async (dom) => {
    await dom.mount(el);
    const a = wav(dom);
    assert.equal(a.tagName, 'A');
    assert.equal(a.getAttribute('href'), 'https://signed.example/verse_drums.wav?sig=1');
    assert.equal(a.getAttribute('download'), 'verse_drums.wav');
    assert.notEqual(a.getAttribute('aria-disabled'), 'true');
    await dom.unmountAll();
  });
});

test('29C: BPM and key are said once in the song header, not on every card (CP-5)', async () => {
  setAudition();
  const el = await render(loop({ musical_key: 'A# minor' }));
  await withDom(async (dom) => {
    await dom.mount(el);
    const text = dom.find('.loop-card').textContent;
    assert.doesNotMatch(text, /BPM|minor|major/);
    assert.equal(dom.find('.lc-section').textContent, 'Bars 9-12', 'its bars, counted from 1');
    await dom.unmountAll();
  });
});

// 29C, Jon's delete rule: the energy word ("low/medium/high") told a DAW user nothing they could
// act on; the section name is the loop's title and is enough to choose by.
test('29C: no energy word on the card; the section name is the title', async () => {
  setAudition();
  const el = await render(loop({ energy_class: 'high' }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assert.equal(dom.find('.lc-energy'), null);
    assert.doesNotMatch(dom.find('.loop-card').textContent, /high/);
    await dom.unmountAll();
  });
});

test('29C: the WAV link is named for its loop, with no glyph in the name (A-4)', async () => {
  setAudition();
  const el = await render(loop());
  await withDom(async (dom) => {
    await dom.mount(el);
    assert.equal(wav(dom).getAttribute('aria-label'), 'Download Bars 9-12 drums WAV', '"Download <bars> <part> WAV"');
    assert.equal(wav(dom).textContent, '', 'round 3: an icon button, the name carries the words');
    assert.equal(dom.find('.play-btn').getAttribute('aria-label'), 'Play drums loop 3, Bars 9-12');
    await dom.unmountAll();
  });
});

test('null signed_url with a filename (signing failed): not a link, not focusable', async () => {
  setAudition();
  const el = await render(loop({ signed_url: null }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assertDeadWav(dom);
    await dom.unmountAll();
  });
});

test('null signed_url and no filename (demo song, non-owner): same dead control', async () => {
  setAudition();
  const el = await render(loop({ signed_url: null, filename: undefined }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assertDeadWav(dom);
    await dom.unmountAll();
  });
});

test('undefined signed_url is treated as no URL', async () => {
  setAudition();
  const el = await render(loop({ signed_url: undefined }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assertDeadWav(dom);
    await dom.unmountAll();
  });
});

test('an empty-string signed_url is treated as no URL', async () => {
  setAudition();
  const el = await render(loop({ signed_url: '' }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assertDeadWav(dom);
    await dom.unmountAll();
  });
});

test('loading: Play keeps focus, has an accessible name and ignores a press', async () => {
  let presses = 0;
  setAudition({ loading: true, toggle: () => { presses += 1; } });
  const el = await render(loop());
  await withDom(async (dom) => {
    await dom.mount(el);
    const play = dom.find('.play-btn');
    assert.equal(play.getAttribute('aria-label'), 'Loading drums loop 3, Bars 9-12', 'the loading button needs a name');
    assert.equal(play.disabled, false, 'a disabled button would drop keyboard focus');
    assert.equal(play.getAttribute('aria-disabled'), 'true');
    play.focus();
    await dom.act(() => play.click());
    assert.equal(presses, 0, 'a press while loading does nothing');
    assert.equal(dom.window.document.activeElement, play, 'focus stays on the button');
    await dom.unmountAll();
  });
});

test('not loading: the name says which loop and starts with the word on the button, Play or Stop', async () => {
  for (const [playing, text] of [
    [false, 'Play'],
    [true, 'Stop'],
  ]) {
    setAudition({ playing });
    const el = await render(loop());
    await withDom(async (dom) => {
      await dom.mount(el);
      const play = dom.find('.play-btn');
      assert.equal(play.getAttribute('aria-label'), `${text} drums loop 3, Bars 9-12`);
      assert.equal(play.textContent.trim(), text);
      assert.equal(play.disabled, false);
      assert.equal(play.hasAttribute('aria-disabled'), false);
      assert.equal(play.hasAttribute('aria-pressed'), false, 'the name says the state: never "Stop, pressed"');
      assert.equal(play.getAttribute('data-playing'), String(playing));
      await dom.unmountAll();
    });
  }
});

test('Play stays disabled when there is no URL (unchanged)', async () => {
  setAudition();
  const el = await render(loop({ signed_url: null }));
  await withDom(async (dom) => {
    await dom.mount(el);
    assert.equal(dom.find('.play-btn').disabled, true);
    await dom.unmountAll();
  });
});

test('CSS: the 44px touch-target rule covers the .btn-download-wav class, not only anchors', () => {
  const css = readFileSync(join(WEB, 'src/styles/loop-card.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = css.match(/([^{}]*)\{([^}]*min-height:\s*44px[^}]*)\}/);
  assert.ok(m, '44px rule not found');
  assert.match(m[1], /(^|,)\s*\.btn-download-wav\s*(,|$)/, 'the span needs the class selector');
  assert.match(m[2], /min-width:\s*44px/);
  assert.match(css, /\.btn-download-wav\[aria-disabled="true"\]\s*\{[^}]*cursor:\s*not-allowed/);
});

// A loop's row says its bars, counted from 1. It said "Verse 4", numbered by the row's place among the
// verses, while the player joins neighbours and names the parts its own way: the same words were another
// place in the song. The section is not on the row at all, so the two pages cannot disagree.
test('each loop is titled by its bars, never by a numbered section, and every WAV name in a part differs', async () => {
  const { loopTitles, wavName, loopName } = await loadLoopCard();
  const rows = ['intro', 'verse', 'chorus', 'verse', 'bridge', 'chorus', 'verse', 'outro'].map((section_label, i) => ({ section_label, stem: 'bass', start_bar: i * 4, bar_count: 4 }));
  const titles = loopTitles(rows);
  assert.deepEqual(titles, ['Bars 1-4', 'Bars 5-8', 'Bars 9-12', 'Bars 13-16', 'Bars 17-20', 'Bars 21-24', 'Bars 25-28', 'Bars 29-32']);
  const names = rows.map((r, i) => wavName(r, titles[i]));
  assert.equal(new Set(names).size, names.length, 'unique WAV names');
  assert.equal(names[3], 'Download Bars 13-16 bass WAV');
  assert.equal(loopName(rows[3], 4, titles[3]), 'bass loop 4, Bars 13-16');
  assert.deepEqual(loopTitles([{ start_bar: 2, bar_count: 1 }, {}, { start_bar: null, bar_count: 4 }]), ['Bar 3', 'Loop 2', 'Loop 3'], 'no bars: only its place, never a guess');
});
