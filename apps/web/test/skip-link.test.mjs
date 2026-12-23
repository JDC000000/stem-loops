// #745: a "Skip to content" button on every page that renders the top bar.
// Verified in happy-dom and static render only, not in a browser.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { compile, navigationStub, authStub, toMarkup } from './helpers/render-chrome.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const skipMod = async () => {
  const [url] = compile(['components/chrome/SkipLink.tsx']);
  return import(`${url}?${Math.random()}`);
};
const siteMod = async () => {
  const [url] = compile(['components/landing/SiteChrome.tsx'], { 'next/navigation': navigationStub('/terms') });
  return import(`${url}?${Math.random()}`);
};
const SKIP = /<button type="button" class="sin-skip">Skip to content<\/button>/g;

async function signedInMarkup() {
  const [url] = compile(['components/chrome/SignedInChrome.tsx'], {
    'next/navigation': navigationStub('/history'),
    '@/lib/auth/supabase': authStub(null),
  });
  const mod = await import(`${url}?${Math.random()}`);
  const el = await mod.default();
  return toMarkup(el);
}

// A document-like with a controllable <main>.
function fakeMain({ tabindex = null, scroll = true } = {}) {
  const calls = [];
  const attrs = { tabindex };
  const main = {
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    setAttribute: (n, v) => { attrs[n] = v; calls.push(['set', n, v]); },
    focus: () => calls.push(['focus']),
  };
  if (scroll) main.scrollIntoView = (a) => calls.push(['scroll', a]);
  return { main, calls, attrs };
}

test("SkipLink.tsx starts with 'use client' (it passes an onClick, and server components mount it)", () => {
  assert.match(read('src/components/chrome/SkipLink.tsx'), /^'use client';/);
});

test('a button (no href, not a link) with the right text', async () => {
  const html = await toMarkup(React.createElement((await skipMod()).default));
  assert.equal(html.match(SKIP)?.length, 1, html);
  assert.ok(!/<a\b|href=/.test(html), html);
});

test('SignedInChrome renders the skip link BEFORE the header', async () => {
  const html = await signedInMarkup();
  assert.equal(html.match(SKIP)?.length, 1, html);
  assert.ok(html.indexOf('sin-skip') >= 0 && html.indexOf('sin-skip') < html.indexOf('sin-bar'), html);
});

test('SiteHeader renders the skip link BEFORE the header; skip={false} renders none', async () => {
  const { SiteHeader } = await siteMod();
  const on = await toMarkup(React.createElement(SiteHeader));
  assert.equal(on.match(SKIP)?.length, 1, on);
  assert.ok(on.indexOf('sin-skip') < on.indexOf('sin-bar'), on);
  const dflt = await toMarkup(SiteHeader());
  assert.equal(dflt.match(SKIP)?.length, 1);
  const off = await toMarkup(React.createElement(SiteHeader, { skip: false }));
  assert.ok(!off.includes('sin-skip') && !off.includes('Skip to content'), off);
  assert.ok(off.includes('sin-bar'), 'the bar itself is still there');
});

test('click: sets tabindex only when absent (wired through the real button)', async () => {
  const { default: SkipLink } = await skipMod();
  await withDom(async (dom) => {
    const doc = dom.window.document;
    const main = doc.createElement('main');
    main.setAttribute('tabindex', '0');
    doc.body.appendChild(main);
    await dom.mount(React.createElement(SkipLink));
    dom.findAll('button.sin-skip')[0].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(main.getAttribute('tabindex'), '0');
    assert.equal(doc.activeElement, main);
  });
});

test('landing: passes skip={false} and keeps its own single skip link', () => {
  const src = strip(read('src/app/(landing)/page.tsx'));
  assert.match(src, /<SiteHeader skip=\{false\} \/>/);
  assert.equal(src.match(/className="skip"/g)?.length, 1);
  assert.match(src, /<a className="skip" href="#tool">/);
  // The other SiteHeader callers take the default (a skip link).
  for (const f of ['app/(landing)/help/page.tsx', 'app/(landing)/terms/page.tsx', 'app/(landing)/privacy/page.tsx', 'app/not-found.tsx']) {
    const t = strip(read(`src/${f}`));
    assert.ok(!/skip=\{false\}/.test(t), f);
    assert.ok(!/className="skip"/.test(t), f);
  }
});

test('click: focuses main, adds tabindex=-1, scrolls to start', async () => {
  const { skipToMain } = await skipMod();
  const { main, calls, attrs } = fakeMain();
  skipToMain({ querySelector: (s) => (s === 'main' ? main : null) });
  assert.equal(attrs.tabindex, '-1');
  assert.deepEqual(calls, [['set', 'tabindex', '-1'], ['focus'], ['scroll', { block: 'start' }]]);
});

test('click: an existing tabindex is kept', async () => {
  const { skipToMain } = await skipMod();
  const { main, calls, attrs } = fakeMain({ tabindex: '0' });
  skipToMain({ querySelector: () => main });
  assert.equal(attrs.tabindex, '0');
  assert.ok(!calls.some((c) => c[0] === 'set'));
  assert.ok(calls.some((c) => c[0] === 'focus'));
});

test('click: a main without scrollIntoView does not throw', async () => {
  const { skipToMain } = await skipMod();
  const { main, calls } = fakeMain({ scroll: false });
  skipToMain({ querySelector: () => main });
  assert.ok(calls.some((c) => c[0] === 'focus'));
});

test('click: no main -> no throw, nothing happens', async () => {
  const { skipToMain } = await skipMod();
  assert.doesNotThrow(() => skipToMain({ querySelector: () => null }));
});

test('wired: clicking the rendered link focuses the real <main>', async () => {
  const { default: SkipLink } = await skipMod();
  await withDom(async (dom) => {
    const doc = dom.window.document;
    const main = doc.createElement('main');
    doc.body.appendChild(main);
    await dom.mount(React.createElement(SkipLink));
    const a = dom.findAll('button.sin-skip')[0];
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(ev);
    assert.equal(doc.activeElement, main);
    assert.equal(main.getAttribute('tabindex'), '-1');
  });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(SkipLink));
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    assert.doesNotThrow(() => dom.findAll('button.sin-skip')[0].dispatchEvent(ev));
  });
});

test('CSS: off-screen until :focus, readable, main outline suppressed, loaded on every route', () => {
  const css = read('src/styles/signed-in-nav.css');
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  const rule = css.match(/(?:^|[}/])\s*\.sin-skip\s*\{([^}]*)\}/)?.[1] ?? '';
  const decls = norm(rule).split(';').map((d) => d.trim()).filter(Boolean);
  // Every declaration, in order: deleting or changing any one fails.
  assert.deepEqual(decls, [
    'position: absolute',
    'left: var(--space-2, 8px)',
    'top: 0',
    'transform: translateY(-110%)',
    'z-index: 400',
    'background: var(--text-primary, #fff)',
    'color: var(--text-inverse, #0d0d0d)',
    'padding: var(--space-3, 12px) var(--space-4, 16px)',
    'border-radius: var(--radius-md, 4px)',
    'border: 0',
    'font: inherit',
    'font-weight: 600',
    'line-height: 1.25',
    'cursor: pointer',
  ]);
  const rules = (sel) => [...css.matchAll(new RegExp(`(?:^|[}/])\\s*${sel}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => norm(m[1]));
  assert.deepEqual(rules('\\.sin-skip:focus'), ['top: var(--space-2, 8px); transform: none;']);
  assert.deepEqual(rules('\\.sin-skip:focus-visible'), ['outline: 2px solid var(--accent, #a3e635); outline-offset: 2px;']);
  assert.deepEqual(rules('main\\[tabindex="-1"\\]:focus'), ['outline: none;']);
  assert.ok(css.indexOf('.sin-skip') < css.indexOf('.sin-bar {'), 'near the top, before the bar rules');
  // Not hidden with the bar in the full-screen player: the selector list for that rule excludes it.
  const fs = css.match(/body:has\(\[data-player-fullscreen\]\)[^{]*\{/g) ?? [];
  assert.ok(fs.every((s) => !s.includes('sin-skip')));
  assert.match(read('src/app/globals.css'), /@import '\.\.\/styles\/signed-in-nav\.css'/);
});
