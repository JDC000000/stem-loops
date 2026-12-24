// 29B visitor walk (2026-12-24), FINDINGS rows 6 and 13: the home page's first screen.
//
// Row 6: two cards for the same song both said "try it": the switch card ("Try it · no account",
// the chorus on repeat) and the demo card ("Try it now · no account needed"). The demo card now
// says it is the FULL song in its big heading (no second big "Lucky Ticket"), matching the switch card's "Open the full song" link that leads to it.
//
// Row 13: on a computer the product tag beside the wordmark was an outlined pill, the same
// shape as the nav buttons beside it, so it read as a button. It is now a plain label, on /loops only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { landingPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = await landingPage();
const html = page.html;

test('row 6: the demo card says it is the full song, and no longer repeats the switch card offer', () => {
  const card = html.match(/<section\b[^>]*data-testid="home-demo"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.ok(card, 'the demo card renders');
  const kicker = card.match(/<p class="demo-kicker">([\s\S]*?)<\/p>/)?.[1];
  assert.equal(kicker, '<span class="signed-out-only">No account needed</span><span class="signed-in-only">Demo songs</span>');
  // Jon 12-24 "Lucky Ticket twice": the big heading is no longer the song title, so the first
  // screen shows ONE big "Lucky Ticket" (the switch card); this card names its songs on buttons.
  const heading = card.match(/data-testid="home-demo-title"[^>]*>([\s\S]*?)<\/h2>/)?.[1];
  assert.equal(heading, 'Play a full song');
  const bigTitles = [...html.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/g)].filter((m) => /Lucky Ticket/.test(m[1]));
  assert.equal(bigTitles.length, 1, `big Lucky Ticket headings: ${bigTitles.length}`);
  assert.doesNotMatch(page.textSpaced, /Try it now/, 'the old "Try it now" kicker is back');
  // The link in the switch card that leads to this card uses the same words.
  assert.match(page.textSpaced, /Open the full song/);
  // The switch card stays first in the hero, before the paste form and the demo card.
  const sw = html.indexOf('switch-kicker');
  const tool = html.indexOf('id="tool"');
  const demo = html.indexOf('data-testid="home-demo"');
  assert.ok(sw > -1 && sw < tool && tool < demo, `order switch=${sw} tool=${tool} demo=${demo}`);
});

test('row 13: the product tag beside the wordmark is styled as a label, not a button', () => {
  const css = readFileSync(join(WEB, 'src/styles/signed-in-nav.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // The base rule (outside any media query): the first unqualified .sin-product block.
  const rule = css.match(/(^|\n)\.sin-product \{([^}]*)\}/)?.[2];
  assert.ok(rule, 'the .sin-product rule exists');
  // No round outline and no fill: those are what the nav's buttons look like.
  assert.match(rule, /\bborder:\s*0;/, 'the tag has an outline again');
  assert.match(rule, /border-radius:\s*0;/, 'the tag is a pill again');
  assert.doesNotMatch(rule, /border-radius:\s*var\(--radius-full\)/);
  assert.doesNotMatch(rule, /background/, 'the tag has a fill');
  // Muted text after a thin divider, so it reads as part of the wordmark.
  assert.match(rule, /border-left:\s*1px solid/);
  assert.match(rule, /color:\s*var\(--text-muted/);
  // Nothing else in the file gives it a button look back.
  for (const m of css.matchAll(/([^{}]*\.sin-product[^{]*)\{([^}]*)\}/g)) {
    assert.doesNotMatch(m[2], /border-radius:\s*var\(--radius-full\)|background|border:\s*1px/, `rule ${m[1].trim()}`);
  }
  // On /loops the tag stacks under the wordmark (phone, and the 760-899px band): there it must drop
  // the divider and its indent, or a stray line sits in front of the stacked "Download loops".
  const stacked = [...css.matchAll(/\.sin-product\[data-product="Download loops"\] \{([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(stacked.length, 2, `stacked /loops tag rules: ${stacked.length}`);
  for (const r of stacked) {
    assert.match(r, /margin-left:\s*0;/, 'the stacked tag is indented');
    assert.match(r, /padding:\s*0;/, 'the stacked tag has side padding');
    assert.match(r, /border-left:\s*0;/, 'the stacked tag has a divider');
  }
  // No button padding on the base rule: only the 10px gap after the divider.
  assert.match(rule, /padding:\s*0 0 0 10px;/, 'the tag has button padding again');
  // The tag itself still renders on / (Story 7.4): pinned by test/signed-in-nav.test.mjs.
});

// Audit clean-up (2026-12-24): what is only for visitors carries .signed-out-only, which landing.css
// hides before first paint in a browser with a session cookie (phone-test2-fixes.test.mjs).
test('signed in, home is the form, your last song and one demo: the visitor-only parts are marked, the rest is not', () => {
  for (const id of ['scope', 'faq']) assert.match(html, new RegExp(`<section class="section signed-out-only" id="${id}"`), id);
  const marked = [...html.matchAll(/class="[^"]*\bsigned-out-only\b[^"]*"/g)].length;
  assert.equal(marked, 4, 'What you get, Questions, the demo kicker and the free-account line; nothing else');
  assert.match(html, /<span id="file-account" class="signed-out-only">Free account to play your own songs\. <\/span>Long songs:/);
  assert.doesNotMatch(html.match(/<footer[\s\S]*<\/footer>/)[0], /signed-out-only/, 'Pricing and Help stay in the footer');
});
