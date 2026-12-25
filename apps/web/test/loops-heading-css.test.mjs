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
// string contents blanked, so a `{` or `}` inside `content: "}"` cannot fake the nesting depth or a rule boundary
const blankStrings = (css) => css.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (q) => q[0] + q[0]);
const CSS = blankStrings(read('src/styles/loops-page.css'));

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
/** A rule body as an ordered list of [property, value] pairs; duplicates and `!important` are kept, not collapsed. */
const declList = (body) =>
  body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const i = d.indexOf(':');
    return [d.slice(0, i).trim().toLowerCase(), norm(d.slice(i + 1))];
  });
/** The declarations as an object; fails on a repeated property (an earlier `!important` copy would win in the browser). */
const decls = (body) => {
  const list = declList(body);
  const props = list.map(([p]) => p);
  assert.equal(new Set(props).size, props.length, `duplicate declaration in { ${body} }`);
  return Object.fromEntries(list);
};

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
      assert.ok(!/outline(?:-style|-width)?\s*:\s*(?:none\b|0(?![\d.]*[1-9]))|outline-color\s*:\s*transparent/.test(r.body), `outline removed on ${s}`);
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
  // round 3: the heading is SongHeading (h1 below 1024 px, h2 beside the list); it keeps the id and tabIndex.
  assert.match(view, /<SongHeading wide=\{wide\} id="lp-job-h"/);
  assert.match(view, /<Tag id=\{id\}[^>]*tabIndex=\{-1\}/);
  assert.match(view, /block: 'start'/, 'the reveal still scrolls the heading to the start (scroll-margin-top applies)');
  // a real import line, not one inside a comment
  assert.match(uncomment(readFileSync(join(WEB, 'src/app/loops/page.tsx'), 'utf8')), /^import '@\/styles\/loops-page\.css';?$/m);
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
  // Review R2 survivors (27B): a duplicate `!important` declaration inside a pinned rule (E6, E7), or a
  // class rule that changes the ring with `0px`, `outline-width`, `hidden`, a transparent colour or a big
  // negative offset plus `!important` (E4-E11). Not a deny-list: the two pinned rules must hold EXACTLY
  // the expected declarations, and every other outline rule in the sheet must be the same brand ring.
  const PINNED = {
    '#lp-job-h': [['scroll-margin-top', 'calc(16px + env(safe-area-inset-top, 0px))']],
    '#lp-job-h:focus-visible': [['outline', '2px solid var(--accent)'], ['outline-offset', '2px']],
  };
  for (const [sel, want] of Object.entries(PINNED)) {
    const body = bodyOf(sel, { exact: true });
    assert.deepEqual(declList(body), want, `${sel} must hold exactly ${JSON.stringify(want)}`);
    const props = body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => d.slice(0, d.indexOf(':')).trim());
    assert.equal(new Set(props).size, props.length, `duplicate declaration in ${sel} (an earlier !important one would win)`);
    assert.ok(!/!\s*important/i.test(body), `!important in ${sel}`);
  }
  // nothing in this sheet may use !important: it would beat the id rules whatever the selector
  assert.ok(!/!\s*important/i.test(CSS), 'loops-page.css uses !important');
  const RING = PINNED['#lp-job-h:focus-visible'];
  for (const r of rules(CSS)) {
    const pinned = r.selectors.length === 1 && Object.hasOwn(PINNED, r.selectors[0]);
    if (pinned) continue;
    const list = declList(r.body);
    const where = r.selectors.join(', ');
    assert.ok(!list.some(([p]) => /scroll-margin/.test(p)), `another rule sets scroll-margin: ${where}`);
    assert.ok(!/!\s*important/.test(r.body) || !/outline|scroll-margin/.test(r.body), `an !important outline rule could undo the ring: ${where}`);
    const outline = list.filter(([p]) => /outline/.test(p));
    if (outline.length === 0) continue;
    // any other outline rule is the same keyboard-only brand ring, nothing else
    assert.deepEqual(outline, RING, `another rule sets a different outline: ${where} { ${r.body} }`);
    for (const s of r.selectors) assert.match(s, /:focus-visible$/, `outline rule not on :focus-visible: ${s}`);
  }
});

test('a long song name with no spaces breaks inside its box', () => {
  const d = decls(bodyOf('.lp-song-id', { exact: true }));
  assert.equal(d['overflow-wrap'], 'anywhere');
  assert.equal(d['min-width'], '0');
});

test('a very long song title is cut at two lines on a phone and tablet, and whole on a wide screen', () => {
  const at = CSS.match(/@media \(max-width: 1023px\) \{\s*\.lp-song-title \{([^}]*)\}\s*\}/);
  assert.ok(at, 'the cut is for the narrow layout only');
  assert.deepEqual(decls(at[1]), {
    display: '-webkit-box', '-webkit-box-orient': 'vertical', '-webkit-line-clamp': '2', 'line-clamp': '2', overflow: 'hidden',
  });
});
