// 29C, phone test 2 (12-23): the top bar with larger text, and the home page for a returning player.
// (The demo link and the ZIP name are tested in home-switch-dom and zip-loops-errors.)
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('phone top bar: the items wrap to a second row instead of covering the wordmark (130 % / 200 % text)', () => {
  const css = read('src/styles/signed-in-nav.css');
  const phone = /@media \(max-width: 759px\) \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  assert.match(phone, /\.sin-inner \{ flex-wrap: wrap; gap: 4px; \}/);
  assert.match(phone, /\.sin-nav \{ gap: 2px; flex-wrap: wrap; margin-left: auto; \}/);
  assert.doesNotMatch(css, /flex-wrap: nowrap/, 'nothing forces the bar onto one row');
});

test('skip links sit fully above the page at any text size', () => {
  for (const [file, sel] of [['src/styles/landing.css', '\\.skip'], ['src/styles/signed-in-nav.css', '\\.sin-skip']]) {
    const css = read(file);
    assert.doesNotMatch(css, new RegExp(`${sel} \\{[^}]*top: -64px`), `${file}: a fixed -64px shows a strip at 200 %`);
    assert.match(css, new RegExp(`${sel} \\{[^}]*translateY\\(-110%\\)`), file);
  }
});

test('returning player on a phone: the boot script marks a session cookie before paint, and the switch card is left out', () => {
  const src = read('src/app/(landing)/layout.tsx');
  const body = /function signedInHint\(\): string \{\s*return `([^`]*)`;/.exec(src)?.[1];
  assert.ok(body, 'signedInHint found');
  assert.match(src, /INLINE_BOOT =[\s\S]*?\+\s*signedInHint\(\);/);
  const code = body.replace(/\\\\/g, '\\');
  const run = (cookie) => {
    const cls = new Set();
    new Function('document', code)({ cookie, documentElement: { classList: { add: (c) => cls.add(c) } } });
    return cls.has('signed-in-hint');
  };
  assert.equal(run('sb-abc-auth-token=x'), true);
  assert.equal(run('a=1; sb-abc-auth-token.0=x'), true);
  assert.equal(run('a=1'), false, 'signed out');
  assert.equal(run('sb-abc-auth-token-code-verifier=x'), false, 'half-finished sign-in');
  const css = read('src/styles/landing.css');
  assert.match(css, /@media \(max-width: 1039px\) \{ \.signed-in-hint \.home-switch \{ display: none; \} \}/);
});
