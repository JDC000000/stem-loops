// 28C PR-19 (ASTRA): the home page's "Try the demo" link (components/landing/DemoLink.tsx).
//
// It is a TEXT LINK, not a second lime button: lime is the one primary action per view (the form's
// "Play along"), and links are never lime (brand rules). It sits right after the import form and
// before the demo card, and it takes you to that card (#demo) and its "Play the demo" button.
//
// The markup is read from the server-rendered landing page (helpers/render-landing-page.mjs); the
// click handler is the real one, transpiled and run against a stub document. The 44px target, the
// focus ring and "no layout shift" are measured in real Chromium by
// packages/web-browser-gate/test/home-demo-link.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { landingPage } from './helpers/render-landing-page.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(join(WEB, 'src/components/landing/DemoLink.tsx'), 'utf8');
const CSS = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8');
const page = await landingPage();
const html = page.html;

const LINK_RE = /<a\b[^>]*data-testid="home-demo-link"[^>]*>([\s\S]*?)<\/a>/g;

test('the landing page has ONE "Try the demo" link, an <a> to #demo, and no button with that text', () => {
  const links = [...html.matchAll(LINK_RE)];
  assert.equal(links.length, 1, `expected one demo link, saw ${links.length}`);
  const [tag, text] = links[0];
  assert.equal(text, 'Try the demo');
  assert.match(tag, /\bhref="#demo"/);
  assert.equal((page.textSpaced.match(/Try the demo/g) ?? []).length, 1, '"Try the demo" shows more than once');
  assert.doesNotMatch(html, /<button\b[^>]*>(?:(?!<\/button>)[\s\S])*Try the demo/, '"Try the demo" is a button');
  assert.doesNotMatch(html, /data-testid="home-demo-link"[^>]*role="button"/);
  // The target it names exists, once.
  assert.equal((html.match(/\bid="demo"/g) ?? []).length, 1, 'the #demo target is missing or doubled');
});

test('it is not styled as a button and not lime: no btn class, no inline colour, only the page\'s link styles', () => {
  const [tag] = [...html.matchAll(LINK_RE)][0];
  assert.doesNotMatch(tag, /\bclass="/, 'the <a> carries a class (a btn / btn-primary look?)');
  assert.doesNotMatch(tag, /\bstyle="/, 'the <a> carries an inline style');
  const wrap = /<p class="([^"]*)">(?:(?!<\/p>)[\s\S])*data-testid="home-demo-link"/.exec(html);
  assert.ok(wrap, 'the link is not wrapped in its own <p>');
  assert.deepEqual(wrap[1].split(/\s+/).sort(), ['demo-jump', 'more-link'], 'the wrapper is not .demo-jump.more-link');
  assert.doesNotMatch(wrap[1], /\bbtn/);
  // Every landing.css rule that styles it: .demo-jump (both places) and .more-link a. None names
  // the accent for colour or background (the focus ring is the global :focus-visible rule).
  const rules = [...CSS.matchAll(/([^{}]*\.(?:demo-jump|more-link)\b[^{}]*)\{([^}]*)\}/g)];
  assert.ok(rules.length >= 3, `expected the .demo-jump and .more-link rules, found ${rules.length}`);
  for (const [, sel, body] of rules) {
    assert.doesNotMatch(body, /(?:^|;)\s*(?:color|background(?:-color)?)\s*:[^;]*--accent/, `${sel.trim()} paints with lime`);
    assert.doesNotMatch(body, /#a3e635|163,\s*230,\s*53/i, `${sel.trim()} paints with lime`);
  }
  const moreLink = rules.find(([, sel]) => /\.more-link a\s*$/.test(sel.trim()));
  assert.ok(moreLink, 'the .more-link a rule is gone');
  assert.match(moreLink[2], /min-height:\s*44px/, 'the link lost its 44px target');
  assert.match(moreLink[2], /color:\s*var\(--text-primary\)/, 'the link is not white');
});

test('it sits after the import form and before the demo card, outside the form', () => {
  const formEnd = html.indexOf('</form>');
  const link = html.indexOf('data-testid="home-demo-link"');
  const demo = html.indexOf('data-testid="home-demo"');
  assert.ok(html.indexOf('id="tool"') > -1 && formEnd > -1 && link > -1 && demo > -1, 'form, link and demo must all render');
  assert.ok(formEnd < link, `the link (${link}) is not after the form (ends ${formEnd})`);
  assert.ok(link < demo, `the link (${link}) is not before the demo card (${demo})`);
  // Nothing but the end of the form's cell (.tool-cell, #1071 R3) and the link's own <p> between the
  // form and the demo card.
  const between = html.slice(formEnd + '</form>'.length, html.lastIndexOf('<section', demo));
  assert.match(between, /^<\/div><p class="demo-jump more-link"><a [^>]*>Try the demo<\/a><\/p>$/, `unexpected markup between the form and the demo: ${between}`);
  // On a wide screen (>=1040px) the demo card is beside the form, so the link is hidden there
  // (display:none: out of the tab order and the a11y tree), and it takes no grid row of its own.
  const wide = /@media \(min-width: 1040px\) \{[\s\S]*?\n\}/.exec(CSS)?.[0] ?? '';
  assert.match(wide, /\.demo-jump \{ display: none; \}/, 'the link is not hidden on a wide screen');
  // The form and the "Pick up" card under it share one cell, placed as the form alone was (#1071 R3),
  // so a page without the card is laid out exactly as before.
  assert.match(wide, /\.tool-cell \{ grid-column: 1; grid-row: 2 \/ span 2; \}/, 'the form\'s grid rows changed');
  assert.doesNotMatch(wide, /\.tool \{[^}]*grid-row/, 'the form itself takes no row');
  assert.doesNotMatch(CSS, /:has\(> \.pick-up\)/, 'no :has for the card');
  assert.doesNotMatch(CSS, /\.demo-jump\b[^{}]*\{[^}]*grid-(?:row|column)/, 'the link still has a desktop grid placement');
  // Nothing outside that query shows it again, and no other wide query touches it.
  const others = CSS.replace(wide, '');
  assert.doesNotMatch(others, /\.demo-jump\b[^{}]*\{[^}]*display/, 'another .demo-jump rule sets display');
});

/** The real DemoLink, transpiled, with its click handler. */
async function loadDemoLink() {
  const require = createRequire(join(WEB, 'package.json'));
  const js = ts
    .transpileModule(SRC, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
    .outputText.replace(/from ['"]react\/jsx-runtime['"]/, `from ${JSON.stringify(pathToFileURL(require.resolve('react/jsx-runtime')).href)}`);
  const dir = mkdtempSync(join(tmpdir(), 'demo-link-'));
  writeFileSync(join(dir, 'DemoLink.mjs'), js);
  return import(pathToFileURL(join(dir, 'DemoLink.mjs')).href);
}

function stubPage({ withDemo = true, reduce = false } = {}) {
  const calls = [];
  const play = { focus: (o) => calls.push(['focus', o]) };
  const demo = {
    scrollIntoView: (o) => calls.push(['scroll', o]),
    querySelector: (sel) => (calls.push(['query', sel]), sel === '.demo-play' ? play : null),
  };
  globalThis.document = { getElementById: (id) => (withDemo && id === 'demo' ? demo : null) };
  globalThis.window = { matchMedia: (q) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' }) };
  const state = { __next: 1 };
  globalThis.history = { state, replaceState: (st, title, url) => calls.push(['replace', st === state, title, url]) };
  return calls;
}

test('the handler: scrolls to #demo and focuses "Play the demo"; follows the link off the home page', async (t) => {
  t.after(() => { delete globalThis.document; delete globalThis.window; delete globalThis.history; });
  const { DemoLink, DEMO_LINK_TEXT } = await loadDemoLink();
  assert.equal(DEMO_LINK_TEXT, 'Try the demo');
  const a = DemoLink().props.children;
  assert.equal(a.type, 'a');
  assert.equal(a.props.href, '#demo');
  assert.equal(typeof a.props.onClick, 'function');

  let prevented = 0;
  const ev = (o = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o, preventDefault: () => { prevented++; } });
  let calls = stubPage();
  a.props.onClick(ev());
  assert.equal(prevented, 1, 'on the home page the jump is handled, not followed');
  assert.deepEqual(calls, [
    ['scroll', { behavior: 'smooth', block: 'start' }],
    ['query', '.demo-play'],
    ['focus', { preventScroll: true }],
    ['replace', true, '', '#demo'],
  ]);

  calls = stubPage({ reduce: true });
  a.props.onClick(ev());
  assert.deepEqual(calls[0], ['scroll', { behavior: 'auto', block: 'start' }], 'reduced motion still scrolls smoothly');

  calls = stubPage({ withDemo: false });
  prevented = 0;
  a.props.onClick(ev());
  assert.equal(prevented, 0, 'with no #demo on the page the link must be followed');
  assert.deepEqual(calls, []);
});

test('the product name is "stem-loops" and the copy is plain: no "Try it free", no "click here"', () => {
  assert.doesNotMatch(SRC, /click here|Try it free|Stem Loops|StemLoops/);
});

test('modified clicks are left to the browser (new tab / window / download / middle button)', async (t) => {
  t.after(() => { delete globalThis.document; delete globalThis.window; delete globalThis.history; });
  const { DemoLink } = await loadDemoLink();
  const a = DemoLink().props.children;
  for (const mod of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
    const calls = stubPage();
    const preventDefault = t.mock.fn();
    const scrollIntoView = t.mock.fn();
    const demo = globalThis.document.getElementById('demo');
    demo.scrollIntoView = scrollIntoView;
    a.props.onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mod, preventDefault });
    assert.equal(preventDefault.mock.callCount(), 0, `${JSON.stringify(mod)}: preventDefault was called`);
    assert.equal(scrollIntoView.mock.callCount(), 0, `${JSON.stringify(mod)}: scrollIntoView was called`);
    assert.deepEqual(calls, [], `${JSON.stringify(mod)}: the handler acted (${JSON.stringify(calls)})`);
  }
});
