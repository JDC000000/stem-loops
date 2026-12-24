// 29B visitor walk, FINDINGS row 8 (JON 29B-WALK3): /login (sign-in and sign-up), /pricing and
// /history had no site footer, so no Terms or Privacy link, and sign-up said nothing about them.
//
// 1. Each of the three layouts, rendered for real, ends with the SAME SiteFooter the home, help
//    and legal pages use (components/landing/SiteChrome.tsx), after the page body, with /terms and
//    /privacy links. No "up" arrow: it pointed at another page ("Go to the home page"), which the
//    wordmark and "Play along" already do. Only the home page has one, up to its own form.
// 2. The footer's styles load on every route (globals.css), not only inside the landing group,
//    and live in one place (landing.css no longer carries a second copy).
// 3. Sign-up mode shows one line, linked, under Create account; sign-in and reset do not.
//
// CANNOT COVER: layout. Overflow at 390 / 1280 px was checked in a real browser for the PR.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { compile, navigationStub, chromePortalStub, toMarkup } from './helpers/render-chrome.mjs';
import { renderPage } from './helpers/render-landing-page.mjs';
import { loadLoginForm } from './helpers/render-login-form.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const KEY = '__walk_footer_chrome__';

const LAYOUTS = {
  '/login': 'app/login/layout.tsx',
  '/pricing': 'app/pricing/layout.tsx',
  '/history': 'app/history/layout.tsx',
};

async function renderLayout(route, file) {
  // The chrome bar is not what is measured here: the portal stub renders nothing.
  const [url] = compile([file], {
    'next/navigation': navigationStub(route),
    '@/components/chrome/SignedInChrome': chromePortalStub(KEY),
  });
  const mod = await import(`${url}?${Math.random()}`);
  return toMarkup(React.createElement(mod.default, null, React.createElement('main', { id: 'page-body' }, 'page')));
}

for (const [route, file] of Object.entries(LAYOUTS)) {
  test(`${route}: the layout renders the shared site footer, with Terms and Privacy, after the page`, async () => {
    const html = await renderLayout(route, file);
    const body = html.indexOf('id="page-body"');
    const footer = html.indexOf('<footer class="site-footer">');
    assert.ok(body >= 0, `${route}: the page body did not render`);
    assert.ok(footer > body, `${route}: no site footer after the page body\n${html}`);
    const foot = html.slice(footer);
    assert.match(foot, /<a href="\/terms">Terms<\/a>/, `${route}: no Terms link in the footer`);
    assert.match(foot, /<a href="\/privacy">Privacy<\/a>/, `${route}: no Privacy link in the footer`);
    assert.match(foot, /aria-label="Help and legal"/);
    assert.doesNotMatch(foot, /class="back-top"|#i-up/, `${route}: an "up" arrow that leaves the page`);
    // An icon is a <use href="#i-...">: its symbol must be on the page.
    for (const [, id] of foot.matchAll(/<use href="#([^"]+)"/g)) assert.ok(html.includes(`<symbol id="${id}"`), `${route}: the footer icon ${id} has no sprite to point at`);
  });

  test(`${route}: the layout reuses SiteFooter from SiteChrome (no forked footer)`, () => {
    const src = read(`src/${file}`);
    assert.match(src, /import \{ SiteFooter \} from '@\/components\/landing\/SiteChrome'/);
    assert.match(src, /<SiteFooter \/>/);
  });
}

test('the 404 has one way on, named as the top bar names it, with no arrow; the home footer keeps "Paste a song"', async () => {
  const { html } = await renderPage('app/not-found.tsx');
  const main = html.match(/<main[\s\S]*<\/main>/)[0];
  assert.deepEqual([...main.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [m[1], m[2]]), [['/', 'Go to Play along']]);
  assert.doesNotMatch(html, /#i-|class="back-top"/, 'the 404 page draws no icon');
  const [chrome] = compile(['components/landing/SiteChrome.tsx'], { 'next/navigation': navigationStub('/') });
  const { SiteFooter } = await import(chrome);
  assert.match(await toMarkup(React.createElement(SiteFooter, { onLanding: true })), /class="back-top"[^>]*>[\s\S]*#i-up[\s\S]*Paste a song<\/a>/);
});

test('footer styles load on every route and have one home', () => {
  assert.match(read('src/app/globals.css'), /@import '\.\.\/styles\/site-footer\.css';/);
  const css = read('src/styles/site-footer.css');
  for (const sel of ['.site-footer {', '.footer-row {', '.footer-links a {', '.back-top {', '.site-footer .container {']) {
    assert.ok(css.includes(sel), `site-footer.css lacks ${sel}`);
  }
  const landing = read('src/styles/landing.css');
  assert.doesNotMatch(landing, /^\.(site-footer|footer-row|footer-line|footer-links|back-top)\b/m, 'a second copy of the footer styles is in landing.css');
});

test('site-footer.css: every rule is scoped to the footer, and the moved layout values are pinned', () => {
  const css = read('src/styles/site-footer.css').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of css.matchAll(/^([^{}@\n]+)\{/gm)) {
    for (const sel of m[1].split(',')) {
      assert.match(sel.trim(), /^\.(site-footer|footer-row|footer-line|footer-links|back-top)\b/, `unscoped selector: ${sel.trim()}`);
    }
  }
  assert.doesNotMatch(css, /@/, 'site-footer.css has no at-rules: a rule inside one is not checked above');
  const rule = (sel) => css.split('\n').find((l) => l.startsWith(`${sel} {`)) ?? '';
  assert.match(rule('.site-footer'), /margin-top: var\(--sl-section\);/);
  assert.match(rule('.site-footer p'), /margin: 0;/);
  assert.match(rule('.site-footer .ic'), /width: 24px; height: 24px; flex: none;/);
  assert.match(rule('.footer-row'), /column-gap: var\(--space-8\);.*justify-content: flex-start;/);
  assert.match(rule('.back-top'), /margin-left: auto;/);
  assert.match(rule('.back-top .ic'), /width: 20px; height: 20px;/);
  assert.match(rule('.site-footer .container'), /width: 100%; max-width: calc\(var\(--sl-container\) \+ 2 \* var\(--sl-gutter\)\); margin-inline: auto; padding-inline: var\(--sl-gutter\);/);
  assert.match(rule('.footer-row'), /display: flex; flex-wrap: wrap;/);
  assert.match(rule('.footer-links a'), /min-height: var\(--h-control\); display: inline-flex;/);
  assert.match(rule('.back-top'), /min-height: var\(--h-control\);/);
});

const render = await loadLoginForm();
const AGREE = /By creating an account you agree to the <a href="\/terms"[^>]*>Terms<\/a> and <a href="\/privacy"[^>]*>Privacy policy<\/a>\./;

test('sign-up mode: the agree line, with Terms and Privacy links, sits under the Create account button', () => {
  const html = render({ initialMode: 'signup' });
  assert.match(html, AGREE);
  const submit = html.search(/<button type="submit"[^>]*>Create account<\/button>/);
  const agree = html.indexOf('data-testid="signup-agree"');
  assert.ok(submit >= 0, 'Create account button rendered');
  assert.ok(agree > submit, 'the agree line is under the Create account button');
});

test('sign-in and reset modes do not show the agree line', () => {
  for (const initialMode of [undefined, 'reset']) {
    const html = render(initialMode ? { initialMode } : {});
    assert.doesNotMatch(html, /signup-agree|By creating an account/, `mode ${initialMode ?? 'signin'}`);
  }
});
