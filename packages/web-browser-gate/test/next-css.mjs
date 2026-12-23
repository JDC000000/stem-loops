// The CSS people get: what esbuild bundled, through the step Next's build puts every stylesheet
// through (postcss-flexbugs-fixes, the copy inside apps/web's own `next`). It writes `flex: 1 1 0` as
// `flex: 1 1`, a basis of 0%, which in a column of no set height means "as tall as what is in it".
// That is how the chords pushed Play off the live page while every check on the source CSS passed.
// Only that step: the vendor prefixes Next also adds are not needed in the gates' Chromium.
// Every gate that measures the player takes its CSS from here (held by play-fit-desktop.test.mjs).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '../../../apps/web');
const next = createRequire(createRequire(join(WEB, 'package.json')).resolve('next/package.json'));
const step = (css) => next('postcss')([next('next/dist/compiled/postcss-flexbugs-fixes')]).process(css, { from: undefined }).css;

/** The stylesheet of an esbuild result, as Next would serve it. */
export function nextCss({ outputFiles }) {
  assert.equal(step('a{flex:1 1 0}'), 'a{flex:1 1}', 'the Next step no longer drops the 0: this gate no longer tests the CSS people get');
  const css = outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(css, 'esbuild produced no CSS');
  return step(css.text);
}
