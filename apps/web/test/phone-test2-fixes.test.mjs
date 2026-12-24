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

test('returning player: the boot script marks a session cookie before paint, and home leaves out what is for visitors', () => {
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
  // The one demo card is for everybody; only a returning player with a last song gets the line (home-demo).
  assert.doesNotMatch(css, /\.signed-in-hint \.(?:home-switch|demo-card|hero-demo)/);
  assert.match(css, /^\.signed-in-only, \.signed-in-hint \.signed-out-only \{ display: none; \}$/m);
  assert.match(css, /^\.signed-in-hint \.signed-in-only \{ display: inline; \}$/m);
});

test('a focused skip link comes back on screen: :focus undoes the -110% shift', () => {
  for (const [file, sel] of [['src/styles/landing.css', '\\.skip'], ['src/styles/signed-in-nav.css', '\\.sin-skip']]) {
    const rule = new RegExp(`${sel}:focus \\{([^}]*)\\}`).exec(read(file))?.[1] ?? '';
    assert.match(rule, /transform: none/, `${file}: without it the focused link stays above the page`);
    assert.match(rule, /top: var\(--space-2/, file);
  }
});

test('ZIP name: only a media ending AT THE END comes off; a title that is only an ending gets the plain name', async () => {
  const { withoutMediaEnding, loopZipFilename } = await import('../src/lib/zipLoops.ts');
  assert.equal(withoutMediaEnding('Fast Car.MP3 '), 'Fast Car');
  assert.equal(withoutMediaEnding('song.mp3 live take'), 'song.mp3 live take', 'not in the middle');
  assert.equal(withoutMediaEnding('demo.mp3x'), 'demo.mp3x', 'not a longer ending');
  assert.equal(withoutMediaEnding('Mr. Brightside'), 'Mr. Brightside');
  assert.equal(loopZipFilename(withoutMediaEnding('.mp3')), 'loops.zip');
  // A title can come from stored data as null: it is passed on untouched, not thrown on.
  assert.equal(withoutMediaEnding(null), null);
  assert.equal(withoutMediaEnding(undefined), undefined);
});
