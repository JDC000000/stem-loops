/**
 * 29C loops redesign, round 2: the static rules the screenshots rely on. Lime is the single
 * primary only, from ONE token; the busy primary is neutral; the example pack is a picture, not a
 * player; every loop is a compact row at every width.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const rule = (css, sel) => {
  const m = css.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`));
  return m ? m[2] : null;
};

test('lime comes from the one accent token: no lime literal in the loops sheets, and the busy primary is neutral', () => {
  for (const f of ['src/styles/loops-page.css', 'src/styles/loop-card.css']) {
    const css = read(f);
    assert.doesNotMatch(css, /#(a3e635|b5f23d|c6f432|9ae62b|bef264|84cc16)\b/i, `${f} has a lime literal`);
    assert.doesNotMatch(css, /background:\s*var\(--accent(-hover|-active)?\)/, `${f} paints lime itself; only .jp-primary may`);
  }
  const busy = rule(read('src/styles/loops-page.css'), '.lp-busy');
  assert.ok(busy, 'no .lp-busy rule');
  assert.match(busy, /background: var\(--bg-elevated\)/);
  assert.doesNotMatch(busy, /accent/);
});

test('focus is visible on every new control', () => {
  const css = read('src/styles/loops-page.css');
  for (const sel of ['.lp-allnone:focus-visible', '.lp-dock-summary:focus-visible', '.lp-again:focus-visible', '.lp-chip:focus-visible', '.lp-busy:focus-visible']) {
    assert.ok(css.includes(sel), `${sel} has no focus ring`);
  }
});

test('the part choices are square toggles at every width, not pills', () => {
  const css = read('src/styles/loops-page.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = read('src/styles/design-tokens.css');
  const px = (v) => Number((/^var\((--[\w-]+)\)$/.test(v) ? tokens.match(new RegExp(`${v.slice(4, -1)}:\\s*([\\d.]+)px`))[1] : v.match(/^([\d.]+)px$/)[1]));
  // Every rule for the button or its mark, inside a media query too: none may round it.
  const radii = [...css.matchAll(/([^{}]*\.lp-chip(?![\w-]|s)[^{}]*|[^{}]*\.lp-chip-mark[^{}]*)\{([^{}]*)\}/g)]
    .flatMap((m) => [...m[2].matchAll(/border-radius:\s*([^;]+);/g)].map((r) => [m[1].trim(), px(r[1].trim())]));
  assert.deepEqual(radii.map((r) => r[0]), ['.lp-chip', '.lp-chip-mark'], 'the button and its mark each state their corner once');
  for (const [sel, r] of radii) assert.ok(r <= 6, `${sel} has ${r}px corners`);
  const mark = rule(css, '.lp-chip-mark');
  assert.equal(mark.match(/width: (\d+px)/)[1], mark.match(/height: (\d+px)/)[1], 'the mark is a square');
  // Toggles: on and off are said (aria-pressed) and seen (the mark is filled).
  assert.match(read('src/components/LoopResults.tsx'), /className="lp-chip"[\s\S]{0,120}aria-pressed=\{chosenStems\.includes\(s\)\}/);
  assert.match(css, /\.lp-chip\[aria-pressed='true'\] \.lp-chip-mark \{ background: var\(--stem\); \}/);
});

test('the new text buttons are 44px targets', () => {
  const css = read('src/styles/loops-page.css');
  for (const sel of ['.lp-allnone', '.lp-dock-summary', '.lp-chip']) {
    assert.match(rule(css, sel) ?? '', /min-height: 44px/, `${sel} is under 44px`);
  }
  // round 3: "Download again" is the primary itself (.lp-primary, 48px), no separate text button
  assert.match(rule(css, '.lp-primary') ?? '', /min-height: 48px/);
  assert.doesNotMatch(css, /\.lp-again \{/);
});

test('every loop is a compact ~72px row at every width, two columns from 640px; no 48px waveform', () => {
  const css = read('src/styles/loop-card.css');
  assert.match(rule(css, '.loop-card'), /min-height: 72px/);
  assert.match(css, /@media \(min-width: 640px\) \{\s*\.loop-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.doesNotMatch(css, /min-height: 48px/);
  assert.match(read('src/components/LoopCard.tsx'), /height: WAVE_PX/);
  assert.doesNotMatch(read('src/components/LoopCard.tsx'), /lc-n/, 'no loop number digit');
});

test('the example loop pack is a picture labelled "Example", with no play or WAV controls', () => {
  const src = read('src/components/loops/LoopPackPreview.tsx');
  assert.match(src, /caption = 'Example'/);
  assert.match(src, /<figcaption className="lp-preview-tag">/);
  assert.doesNotMatch(src, /lp-preview-play|lp-preview-wav\b|<button|>WAV</);
});

test('part headings stick under the dock; the dock gives back the room it gives up', () => {
  const css = read('src/styles/loops-page.css');
  assert.match(rule(css, '.lp-group-h'), /position: sticky;\s*top: var\(--lp-dock-h, 0px\)/);
  assert.match(read('src/components/LoopResults.tsx'), /marginBottom: comp/);
});

test('large text: part buttons take the room they need, and a header button goes under its title', () => {
  const css = read('src/styles/loops-page.css');
  assert.match(rule(css, '.lp-chips'), /display: flex; flex-wrap: wrap;/);
  assert.match(css, /@media \(max-width: 639\.98px\) \{[^}]*\.lp-chip \{ flex: 0 0 calc\(\(100% - 16px\) \/ 3 - 0\.1px\); min-width: max-content; \}/);
  const kit = read('src/components/ui/PageKit.module.css');
  assert.match(rule(kit, '.titleRow'), /flex-wrap: wrap;/);
  assert.match(rule(kit, '.titleRow > .title'), /flex: 1 1 min-content; min-width: 0; overflow-wrap: break-word;/);
});

test('the parts are one heading level under the song', () => {
  const src = read('src/components/LoopResults.tsx');
  assert.match(src, /<h2 className="lp-group-h"/);
  assert.doesNotMatch(src, /<h3/);
});
