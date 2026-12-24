// "Open the full song" (components/landing/DemoLink.tsx openDemo): the one link on the home page that
// leads to the demo card. The "Try the demo" link under the form is gone: the card it jumped to is the
// next thing on the page.
//
// The markup is read from the server-rendered landing page (helpers/render-landing-page.mjs); the
// click handler is the real one, transpiled and run against a stub document. What it opens is tested in
// home-switch-dom.test.mjs, and in real Chromium by packages/web-browser-gate/test/home-demo-link.test.mjs.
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

test('one link leads to the demo card, and nothing stands between the form and the card on a phone', () => {
  const links = [...html.matchAll(/<a\b[^>]*href="#demo"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(links, ['Open the full song']);
  assert.equal((html.match(/\bid="demo"/g) ?? []).length, 1, 'the #demo target is missing or doubled');
  assert.doesNotMatch(page.textSpaced, /Try the demo/);
  assert.doesNotMatch(CSS, /demo-jump/, 'styles of the removed link');
  const formEnd = html.indexOf('</form>');
  const demo = html.indexOf('data-testid="home-demo"');
  assert.ok(formEnd > -1 && demo > formEnd, 'the demo card comes after the form');
  assert.equal(html.slice(formEnd + '</form>'.length, html.lastIndexOf('<section', demo)), '</div>', 'only the end of the form\'s cell');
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

test('desktop grid: the form and the card under it share a cell; signed out the demo sits under the switch, signed in beside the H1', () => {
  const wide = [...CSS.matchAll(/@media \(min-width: 1040px\) \{[\s\S]*?\n\}/g)].map((m) => m[0]).join('\n');
  assert.match(wide, /\.tool-cell \{ grid-column: 1; grid-row: 2 \/ span 2; \}/, 'the form\'s grid rows changed');
  assert.doesNotMatch(wide, /\.tool \{[^}]*grid-row/, 'the form itself takes no row');
  assert.doesNotMatch(CSS, /:has\(> \.pick-up\)/, 'no :has for the card');
  assert.match(wide, /\.home-switch \{ grid-column: 2; grid-row: 1 \/ span 2;/);
  assert.match(wide, /\n  \.hero-grid:has\(> \.home-switch\) > \.hero-demo \{ grid-row: 3; \}/);
  assert.match(wide, /\n  \.signed-in-hint \.hero-grid:has\(> \.home-switch\) > \.hero-demo \{ grid-row: 1 \/ span 3; \}/);
});

/** The real module, transpiled. */
async function loadDemoLink() {
  const require = createRequire(join(WEB, 'package.json'));
  const js = ts
    .transpileModule(SRC, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
    .outputText.replace(/from ['"]react\/jsx-runtime['"]/, `from ${JSON.stringify(pathToFileURL(require.resolve('react/jsx-runtime')).href)}`);
  const dir = mkdtempSync(join(tmpdir(), 'demo-link-'));
  writeFileSync(join(dir, 'DemoLink.mjs'), js);
  return import(pathToFileURL(join(dir, 'DemoLink.mjs')).href);
}

const OPENER = 'data-demo-opener';
/** A page with the demo card in `demoState`, and a click on the link. */
function stubPage({ withDemo = true, reduce = false, demoState = 'poster', hash = '' } = {}) {
  const calls = [];
  const play = { focus: (o) => calls.push(['focus', o]), click: () => calls.push(['click']) };
  const demo = {
    dataset: { demoState },
    scrollIntoView: (o) => calls.push(['scroll', o]),
    querySelector: (sel) => (sel === '.demo-play' ? play : null),
  };
  const state = { __next: 1 };
  globalThis.document = { getElementById: (id) => (withDemo && id === 'demo' ? demo : null) };
  globalThis.window = { matchMedia: (q) => ({ matches: reduce && q === '(prefers-reduced-motion: reduce)' }) };
  globalThis.location = { hash, pathname: '/', search: '?a=1' };
  globalThis.history = { state, replaceState: (st, _title, url) => calls.push(['replace', st === state, url]) };
  let prevented = 0;
  const click = (open, o = {}) => open({
    button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o,
    preventDefault: () => { prevented++; },
    currentTarget: { setAttribute: (name) => calls.push(['mark', name]) },
  });
  return { calls, click, prevented: () => prevented };
}
const clean = () => { for (const k of ['document', 'window', 'history', 'location']) delete globalThis[k]; };

test('the handler: scrolls to the card, focuses Play and presses it; reduced motion jumps; off the home page the link is followed', async (t) => {
  t.after(clean);
  const { openDemo, DEMO_OPENER } = await loadDemoLink();
  assert.equal(DEMO_OPENER, OPENER);
  let p = stubPage();
  p.click(openDemo);
  assert.equal(p.prevented(), 1, 'on the home page the jump is handled, not followed');
  assert.deepEqual(p.calls, [
    ['scroll', { behavior: 'smooth', block: 'start' }], ['focus', { preventScroll: true }], ['mark', OPENER], ['click'],
  ]);

  p = stubPage({ reduce: true });
  p.click(openDemo);
  assert.deepEqual(p.calls[0], ['scroll', { behavior: 'auto', block: 'start' }], 'reduced motion still scrolls smoothly');

  p = stubPage({ withDemo: false });
  p.click(openDemo);
  assert.equal(p.prevented(), 0, 'with no #demo on the page the link must be followed');
  assert.deepEqual(p.calls, []);
});

test('an opening or open demo is only scrolled to; an error can be tried again; #demo leaves the address first', async (t) => {
  t.after(clean);
  const { openDemo } = await loadDemoLink();
  for (const [demoState, presses] of [['opening', 0], ['open', 0], ['error', 1], ['poster', 1]]) {
    const p = stubPage({ demoState });
    p.click(openDemo);
    assert.equal(p.calls.filter(([c]) => c === 'click').length, presses, demoState);
    assert.equal(p.calls.filter(([c]) => c === 'scroll').length, 1, demoState);
  }
  const p = stubPage({ hash: '#demo' });
  p.click(openDemo);
  assert.deepEqual(p.calls.slice(-2), [['replace', true, '/?a=1'], ['click']]);
});

test('modified clicks are left to the browser (new tab / window / download / middle button)', async (t) => {
  t.after(clean);
  const { openDemo } = await loadDemoLink();
  for (const mod of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
    const p = stubPage();
    p.click(openDemo, mod);
    assert.equal(p.prevented(), 0, `${JSON.stringify(mod)}: preventDefault was called`);
    assert.deepEqual(p.calls, [], `${JSON.stringify(mod)}: the handler acted`);
  }
});

test('the product name is "stem-loops" and the copy is plain: no "Try it free", no "click here"', () => {
  assert.doesNotMatch(SRC, /click here|Try it free|Stem Loops|StemLoops/);
});
