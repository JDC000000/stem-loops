// PR #375 round 4 (visual): the header capo badge must never squeeze the artist.
// Static guard over PlayerScreen.tsx + Player.module.css (no browser).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const tsx = readFileSync(new URL('../src/components/play/PlayerScreen.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/components/play/Player.module.css', import.meta.url), 'utf8');
const rule = (sel) => {
  const m = css.match(new RegExp('(?:^|\\n)' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
  assert.ok(m, `rule ${sel} missing`);
  return m[1];
};

test('facts and badge are one line under the title that never grows the header', () => {
  assert.ok(tsx.indexOf('styles.capoBadge') > 0 && tsx.indexOf('styles.artist') > 0);
  const sub = rule('.sub');
  assert.match(sub, /display:\s*flex/);
  assert.match(sub, /white-space:\s*nowrap/);
  assert.match(sub, /line-height:\s*24px/, 'the badge (20px) and the facts share one 24px line');
  assert.doesNotMatch(css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '').replace(/\.root\[data-large-text\] \.sub \{[^}]*\}/, ''), /\.sub[^{]*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.root\[data-large-text\] \.sub \{ flex-wrap: wrap;/, 'larger text wraps instead of being cut');
});

test('header grows for the wrapped line (min-height, not a fixed height)', () => {
  const head = rule('.head');
  assert.match(head, /min-height:\s*56px/);
  assert.doesNotMatch(head, /(^|[\s;])height:\s*\d/);
  assert.doesNotMatch(head, /max-height/);
});

test('a phone leaves the artist to Song info; on a computer the artist gives way first, the BPM, key and badge never', () => {
  assert.match(css, /@media \(max-width: 1023px\), \(max-height: 499px\) \{ \.artist \{ display: none; \} \}/);
  const artist = rule('.artist');
  assert.match(artist, /flex:\s*0\s+1\s+auto/);
  assert.match(artist, /min-width:\s*0/);
  assert.match(artist, /text-overflow:\s*ellipsis/);
  assert.match(rule('.facts'), /flex:\s*0\s+0\s+auto/);
  assert.match(tsx, /shownName\.artist && !songTitle\.includes\(shownName\.artist\) \? `\$\{songTitle\} \u00b7 \$\{shownName\.artist\}` : songTitle/, 'Song info says who plays it');
});

test('badge never shrinks; outline pill, no accent fill, inside its 24px line', () => {
  const b = rule('.capoBadge');
  assert.match(b, /flex:\s*0\s+0\s+auto/);
  assert.doesNotMatch(b, /flex-shrink:\s*[1-9]/);
  assert.match(b, /padding:\s*0 8px;/);
  assert.match(b, /height:\s*20px/);
  assert.doesNotMatch(b, /lime|amber|accent|background/i);
});

test('stepper label stays on one line', () => {
  assert.match(rule('.stepperValue'), /white-space:\s*nowrap/);
});

test('a very narrow phone with a capo on: the line gets smaller, so nothing is cut', () => {
  assert.match(css, /@media \(max-width: 374px\) \{ \.sub:has\(\.capoBadge\) \{ font-size: 16px; \} \}/);
});
