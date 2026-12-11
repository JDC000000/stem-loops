// Run: pnpm --filter web test
//
// #711 (residue of #709/#710): after a pick, /loops focuses the result heading (#lp-job-h) and
// scrolls it to the top (loops-page-pick-focus.test.mjs). The heading must show the brand ring
// (2px var(--accent), like every other focus ring on the page), only for keyboard focus
// (:focus-visible, never plain :focus), and keep a little room above it, including the notch
// inset in landscape. Static, like selected-state-fill.test.mjs: reads the CSS from disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const read = (p) => uncomment(readFileSync(join(WEB, p), 'utf8'));
const CSS = read('src/styles/loops-page.css');

/** Every innermost `selector { body }` rule, selectors split on commas and whitespace-normalised. */
function rules(css) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map(norm),
    body: norm(m[2]),
  }));
}
/** The declarations of the one rule whose selector list contains `sel`; with `exact`, whose selector list IS exactly [sel] (not grouped with others). */
function bodyOf(sel, { exact = false } = {}) {
  const found = rules(CSS).filter((r) => (exact ? r.selectors.length === 1 && r.selectors[0] === sel : r.selectors.includes(sel)));
  assert.equal(found.length, 1, `expected exactly one rule for ${sel} in loops-page.css, found ${found.length}`);
  return found[0].body;
}
const decls = (body) => Object.fromEntries(
  body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const i = d.indexOf(':');
    return [d.slice(0, i).trim(), norm(d.slice(i + 1))];
  }),
);

test('#711: the result heading has the brand focus ring on :focus-visible (same ring as the page controls)', () => {
  const ring = decls(bodyOf('#lp-job-h:focus-visible', { exact: true }));
  assert.deepEqual(ring, { outline: '2px solid var(--accent)', 'outline-offset': '2px' });
  // the same ring the page's buttons use, so the two cannot drift apart
  assert.deepEqual(decls(bodyOf('.lp-cut:focus-visible')), ring);
  // --accent is the brand token
  assert.match(read('src/styles/design-tokens.css'), /--accent\s*:/);
});

test('#711: the heading ring is keyboard-only (no plain :focus rule, no outline removed)', () => {
  for (const r of rules(CSS)) {
    for (const s of r.selectors) {
      if (!s.includes('#lp-job-h')) continue;
      assert.ok(!/:focus(?![-\w])/.test(s), `plain :focus rule on the heading: ${s}`);
      assert.ok(!/outline\s*:\s*(?:none|0)\b/.test(r.body), `outline removed on ${s}`);
    }
  }
});

test('#711: the heading keeps 16px plus the top safe-area inset above it when scrolled to the start', () => {
  const d = decls(bodyOf('#lp-job-h', { exact: true }));
  assert.equal(d['scroll-margin-top'], 'calc(16px + env(safe-area-inset-top, 0px))');
  assert.equal(Object.keys(d).length, 1, 'the base heading rule only sets the scroll margin');
});

test('#711: the rules target the heading LoopsView renders and the sheet is loaded', () => {
  const view = readFileSync(join(WEB, 'src/app/loops/LoopsView.tsx'), 'utf8');
  assert.match(view, /<h2 id="lp-job-h"[^>]*tabIndex=\{-1\}/);
  assert.match(view, /block: 'start'/, 'the reveal still scrolls the heading to the start (scroll-margin-top applies)');
  assert.match(readFileSync(join(WEB, 'src/app/loops/page.tsx'), 'utf8'), /import '@\/styles\/loops-page\.css'/);
});

// Review R1 survivors (27B): an at-rule wrapper (A1, M19, M19b), a more specific rule on the heading
// (A2 `h2#lp-job-h`, A3 `h2#lp-job-h:focus-visible`) or a class rule (A5 `.lp-h2 { ... !important }`)
// could undo the margin or the ring with the tests above still green.
const HEADING = /lp-job-h(?![-\w])/; // the id token, not `.lp-job-head`
test('#711: the two heading rules are top-level and nothing else in the sheet targets the heading or undoes them', () => {
  const mentions = rules(CSS).filter((r) => r.selectors.some((s) => HEADING.test(s)));
  assert.deepEqual(mentions.map((r) => r.selectors), [['#lp-job-h'], ['#lp-job-h:focus-visible']]);
  for (const m of CSS.matchAll(/[^{}]*lp-job-h(?![-\w])[^{}]*\{/g)) {
    const before = CSS.slice(0, m.index);
    assert.equal(before.split('{').length, before.split('}').length, `${norm(m[0])} is nested in an at-rule or rule`);
  }
  for (const r of rules(CSS)) {
    if (r.selectors.length === 1 && r.selectors[0] === '#lp-job-h') continue;
    assert.ok(!/scroll-margin/.test(r.body), `another rule sets scroll-margin: ${r.selectors.join(', ')}`);
    assert.ok(
      !/outline(?:-style|-width)?\s*:\s*(?:none|0)\b|outline-color\s*:\s*transparent/.test(r.body),
      `a rule removes the focus outline: ${r.selectors.join(', ')}`,
    );
  }
});
