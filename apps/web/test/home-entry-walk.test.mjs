// 29B visitor walk (2026-12-24), FINDINGS rows 6 and 13: the home page's first screen.
//
// Row 6: two cards for the same song both said "try it": the switch card ("Try it · no account",
// the chorus on repeat) and the demo card ("Try it now · no account needed"). Since the design jury's
// second round (2026-12-24) they are one card, under the paste form on a phone and beside it on a computer.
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

test('row 6: one card, one "Lucky Ticket": the switch and the full song are together, after the paste form', () => {
  const card = html.match(/<section\b[^>]*data-testid="home-demo"[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.ok(card, 'the demo card renders');
  assert.match(card, /data-testid="home-switch"[\s\S]*data-testid="home-demo-play"/, 'the switch first, then the full song, in one card');
  const kicker = card.match(/<p class="switch-kicker mono">([\s\S]*?)<\/p>/)?.[1];
  assert.equal(kicker, '<span class="signed-out-only">Try it · no account needed</span><span class="signed-in-only">Demo song</span>');
  const bigTitles = [...html.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/g)].filter((m) => /Lucky Ticket/.test(m[1]));
  assert.equal(bigTitles.length, 1, `big Lucky Ticket headings: ${bigTitles.length}`);
  assert.doesNotMatch(page.textSpaced, /Try it now|Play a full song|Open the full song/, 'the second card or its link is back');
  // Pasting a song is what the page is for: the form comes before the card.
  const tool = html.indexOf('id="tool"');
  const demo = html.indexOf('data-testid="home-demo"');
  assert.ok(tool > -1 && tool < demo, `order tool=${tool} demo=${demo}`);
});

// Audit clean-up (2026-12-24): what is only for visitors carries .signed-out-only, which landing.css
// hides before first paint in a browser with a session cookie (phone-test2-fixes.test.mjs).
test('signed in, home is the form, your last song and one demo: the visitor-only parts are marked, the rest is not', () => {
  for (const id of ['scope', 'faq']) assert.match(html, new RegExp(`<section class="section signed-out-only" id="${id}"`), id);
  const marked = [...html.matchAll(/class="[^"]*\bsigned-out-only\b[^"]*"/g)].length;
  assert.equal(marked, 4, 'What you get, Questions, the demo card\'s kicker and the free-account line; nothing else');
  assert.match(html, /<span id="file-account" class="signed-out-only">Start free to play your own songs\. <\/span>Long songs:/);
  assert.doesNotMatch(html.match(/<footer[\s\S]*<\/footer>/)[0], /signed-out-only/, 'Pricing and Help stay in the footer');
});
