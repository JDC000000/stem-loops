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

test('badge and artist share the .sub row, which WRAPS (the badge goes to its own line)', () => {
  assert.ok(tsx.indexOf('styles.capoBadge') > 0 && tsx.indexOf('styles.artist') > 0);
  const sub = rule('.sub');
  assert.match(sub, /display:\s*flex/);
  assert.match(rule('.subWrap'), /flex-wrap:\s*wrap/);
  assert.doesNotMatch(sub, /max-height/, 'wrapped line must not be clipped');
  assert.doesNotMatch(sub, /(^|[\s;])height:/, '.sub must not have a fixed height');
});

test('header grows for the wrapped line (min-height, not a fixed height)', () => {
  const head = rule('.head');
  assert.match(head, /min-height:\s*56px/);
  assert.doesNotMatch(head, /(^|[\s;])height:\s*\d/);
  assert.doesNotMatch(head, /max-height/);
});

test('artist is never squeezed (never "D..."): it does not shrink, and wraps to its own line instead (QA-05, #555)', () => {
  // QA-05 (11-29 prod QA): with no badge the old rule (basis 0, min-width 0) cut the demo's
  // artist to "T…" at 320px and "The R…" at 360px beside the 20px BPM chip. The artist now
  // keeps its width and wraps under the chip; only a name longer than the whole line is cut.
  // Measured in real Chromium: packages/web-browser-gate/test/s3-player-polish.test.mjs.
  const base = rule('.artist');
  // 27C PR-2: grow 0: the badge sits beside the artist, not flush right. Shrink 0 is the QA-05
  // pin (never squeezed). What makes "Capo 2" fit at 320 is the badge's 8px padding (below).
  assert.match(base, /flex:\s*0\s+0\s+auto/, 'grow 0, basis auto, no shrink: the artist is never squeezed and the badge sits beside it');
  assert.match(base, /max-width:\s*100%/, 'never wider than its line');
  assert.match(base, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(css, /\.subWrap \.artist/, 'no separate floor is needed with the badge');
});

test('badge never shrinks; outline pill, >= 24px, no accent fill', () => {
  const b = rule('.capoBadge');
  assert.match(b, /flex:\s*0\s+0\s+auto/);
  assert.doesNotMatch(b, /flex-shrink:\s*[1-9]/);
  // 27C PR-2: 8px (was 10px): "Capo 2" shares the demo artist's line at 320 (10px: 4 lines,
  // header 90.5px; measured in s3-player-polish "capo badge @ 320x568").
  assert.match(b, /padding:\s*0 8px;/);
  assert.match(b, /min-height:\s*(2[4-9]|[3-9]\d)px/);
  assert.doesNotMatch(b, /lime|amber|accent|background/i);
});

test('stepper label stays on one line', () => {
  assert.match(rule('.stepperValue'), /white-space:\s*nowrap/);
});

test('B1 (amended by QA-05, #555): with NO badge and NO artist the row is one line; an artist makes it wrap', () => {
  const sub = rule('.sub');
  assert.doesNotMatch(sub, /flex-wrap:\s*wrap(?!-)/, '.sub itself must not wrap');
  assert.match(sub, /flex-wrap:\s*nowrap/);
  assert.match(rule('.sub:has(.artist)'), /flex-wrap:\s*wrap/);
  // no other unconditional rule re-enables wrapping or the old 6ch floor (the menu's three speeds
  // wrap only with large text, 29C)
  assert.doesNotMatch(css.replace(/\.(subWrap|signUp|sub:has\(\.artist\)|menuGroup|root\[data-large-text\] \.segmented3)[^{]*\{[^}]*\}/g, ''), /min-width:\s*6ch|flex-wrap:\s*wrap(?!-)/);
});

test('B1: PlayerScreen applies .subWrap only when the badge is set', () => {
  assert.match(tsx, /badge \? `\$\{styles\.sub\} \$\{styles\.subWrap\}` : styles\.sub/);
  assert.equal((tsx.match(/styles\.subWrap/g) ?? []).length, 1, 'subWrap used in exactly one (badge-gated) place');
});
