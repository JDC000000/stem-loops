// The home page's layout around the demo card (components/landing/HomeDemo.tsx, styles/landing.css).
// (The links this file was named for, "Try the demo" and "Open the full song", are gone: the switch and
// the button for the full song are one card. What the card opens is tested in home-switch-dom.test.mjs,
// and in real Chromium by packages/web-browser-gate/test/home-demo-link.test.mjs.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { landingPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8');
const page = await landingPage();
const html = page.html;

test('nothing stands between the form and the demo card on a phone, and no link jumps to the card', () => {
  assert.doesNotMatch(html, /href="#demo"/);
  assert.equal((html.match(/\bid="demo"/g) ?? []).length, 1, 'the #demo card is missing or doubled');
  assert.doesNotMatch(CSS, /demo-jump|switch-line a/, 'styles of the removed links');
  assert.equal(existsSync(join(WEB, 'src/components/landing/DemoLink.tsx')), false, 'code of the removed links');
  const formEnd = html.indexOf('</form>');
  const demo = html.indexOf('data-testid="home-demo"');
  assert.ok(formEnd > -1 && demo > formEnd, 'the demo card comes after the form');
  assert.equal(html.slice(formEnd + '</form>'.length, html.lastIndexOf('<section', demo)), '</div>', 'only the end of the form\'s cell');
});

test('the demo card\'s words are plain: the product is "stem-loops", no "Try it free", no "click here"', () => {
  for (const f of ['HomeDemo.tsx', 'HomeSwitch.tsx']) {
    const src = readFileSync(join(WEB, 'src/components/landing', f), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /Stem-Loops|Stem Loops|StemLoops|[Tt]ry it free|[Cc]lick here/, f);
  }
});

test('the page\'s standalone links ("See plans", "More questions and answers"): 44px tall, white, never lime', () => {
  const rules = [...CSS.matchAll(/([^{}]*\.more-link\b[^{}]*)\{([^}]*)\}/g)];
  for (const [, sel, body] of rules) {
    assert.doesNotMatch(body, /(?:^|;)\s*(?:color|background(?:-color)?)\s*:[^;]*--accent/, `${sel.trim()} paints with lime`);
    assert.doesNotMatch(body, /#a3e635|163,\s*230,\s*53/i, `${sel.trim()} paints with lime`);
  }
  const moreLink = rules.find(([, sel]) => /\.more-link a\s*$/.test(sel.trim()));
  assert.ok(moreLink, 'the .more-link a rule is gone');
  assert.match(moreLink[2], /min-height:\s*44px/, 'the link lost its 44px target');
  assert.match(moreLink[2], /color:\s*var\(--text-primary\)/, 'the link is not white');
});

test('desktop grid: the demo card stands beside the H1 and the form; with a last song, that song does, and the one line is under the form', () => {
  const wide = [...CSS.matchAll(/@media \(min-width: 1040px\) \{[\s\S]*?\n\}/g)].map((m) => m[0]).join('\n');
  assert.match(wide, /\.tool-cell \{ grid-column: 1; grid-row: 2 \/ span 2; \}/, 'the form\'s grid rows changed');
  assert.doesNotMatch(wide, /\.tool \{[^}]*grid-row/, 'the form itself takes no row');
  assert.doesNotMatch(CSS, /:has\(> \./, 'no :has: one card, one place');
  assert.match(wide, /\n  \.hero-demo \{ grid-column: 2; grid-row: 1 \/ span 3; align-self: start; \}/);
  assert.match(wide, /\n  \.pick-up-slot \{ grid-column: 2; grid-row: 1 \/ span 3; align-self: start; \}/);
  assert.match(wide, /\n  \.pick-up-expected \.tool-cell \{ grid-row: 2; \}/);
  assert.match(wide, /\n  \.pick-up-expected \.hero-demo \{ grid-column: 1; grid-row: 3; \}/);
});
