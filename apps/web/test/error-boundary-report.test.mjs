// #757: the route error screen (src/app/error.tsx) must REPORT the error it catches, and neither
// error screen may render the error. Both real components are transpiled and executed here with
// @sentry/nextjs swapped for a recorder; the source is also pinned to import the REAL SDK.
import { test, before, after } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(WEB, p), 'utf8');
const ERROR_SRC = src('src/app/error.tsx');
const GLOBAL_SRC = src('src/app/global-error.tsx');

const toJs = (code) =>
  ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

const SECRET_MESSAGE = 'boom-secret-message-7f3a';
const SECRET_DIGEST = 'digest-4821937';
const SECRET_STACK_FRAME = 'at secretFunctionName (/app/secret-file.js:1:1)';
const makeError = () => {
  const e = new Error(SECRET_MESSAGE);
  e.digest = SECRET_DIGEST;
  e.stack = `Error: ${SECRET_MESSAGE}\n    ${SECRET_STACK_FRAME}`;
  return e;
};
const noLeak = (html) => {
  for (const s of [SECRET_MESSAGE, SECRET_DIGEST, 'secretFunctionName', 'secret-file']) {
    assert.ok(!html.includes(s), `rendered markup leaks ${s}`);
  }
};

// WCAG 2.x contrast ratio of two CSS colours (#rrggbb or rgb(r, g, b)).
const rgb = (c) => {
  const hex = c.trim().match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) return hex.slice(1).map((x) => parseInt(x, 16));
  const fn = c.trim().match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/);
  assert.ok(fn, `unreadable colour "${c}"`);
  return fn.slice(1).map(Number);
};
const luminance = (c) => {
  const [r, g, b] = rgb(c).map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

let dir, ErrorPage, GlobalErrorPage, React;
const calls = [];

before(async () => {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  dir = mkdtempSync(join(cache, 'error-boundary-'));
  writeFileSync(join(dir, 'sentry.mjs'),
    'export function captureException(...a) { globalThis.__sentryCalls.push(a); return "id"; }');
  const build = (name, code) => {
    const swapped = toJs(code).replace(/from ['"]@sentry\/nextjs['"]/g, "from './sentry.mjs'");
    writeFileSync(join(dir, name), swapped);
    return import(pathToFileURL(join(dir, name)).href).then((m) => m.default);
  };
  globalThis.__sentryCalls = calls;
  ErrorPage = await build('error.mjs', ERROR_SRC);
  GlobalErrorPage = await build('global-error.mjs', GLOBAL_SRC);
  React = (await import('react')).default;
});

after(() => {
  delete globalThis.__sentryCalls;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const h = (...a) => React.createElement(...a);

test('production default: both screens import the real @sentry/nextjs', () => {
  for (const code of [ERROR_SRC, GLOBAL_SRC]) {
    assert.match(code, /^import \* as Sentry from '@sentry\/nextjs';$/m);
    assert.match(code, /Sentry\.captureException\(error\)/);
    assert.match(code, /\[error\]\);/);
  }
});

test('error.tsx: reports the caught error once, with the same object', async () => {
  calls.length = 0;
  const error = makeError();
  await withDom(async (dom) => {
    await dom.mount(h(ErrorPage, { error, reset() {} }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 1);
    assert.equal(calls[0][0], error);
  });
});

test('error.tsx: a re-render with the same error does not report again; a new error does', async () => {
  calls.length = 0;
  const first = makeError();
  const second = makeError();
  await withDom(async (dom) => {
    const host = await dom.mount(h(ErrorPage, { error: first, reset() {} }));
    await dom.rerender(host, h(ErrorPage, { error: first, reset() {} }));
    assert.equal(calls.length, 1);
    await dom.rerender(host, h(ErrorPage, { error: second, reset() {} }));
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], second);
  });
});

test('error.tsx: renders no error text, digest or stack; message is an alert; actions work', async () => {
  calls.length = 0;
  const error = makeError();
  let resets = 0;
  await withDom(async (dom) => {
    const host = await dom.mount(h(ErrorPage, { error, reset: () => { resets += 1; } }));
    noLeak(host.innerHTML);
    const alert = host.querySelector('[role="alert"]');
    assert.ok(alert, 'message has role=alert');
    assert.equal(alert.tagName, 'P');
    assert.match(alert.textContent, /We.ve logged it/);
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Try again');
    assert.ok(button, 'Try again button');
    await dom.act(() => { button.click(); });
    assert.equal(resets, 1);
    const link = host.querySelector('a');
    assert.equal(link.getAttribute('href'), '/');
    assert.match(link.textContent, /Start a new song/);
    // Colours here come from the app stylesheet, never from a literal: the link takes .jp-back
    // (stem-color.css), the button .jp-primary, and the message the --text-primary token.
    assert.equal(link.className, 'jp-back');
    assert.equal(link.style.color, '', 'home link sets no inline colour (it would override .jp-back)');
    assert.equal(button.className, 'jp-primary');
    assert.equal(button.style.color, '');
    assert.equal(button.style.background, '');
    assert.equal(button.style.backgroundColor, '');
    assert.equal(alert.style.color, 'var(--text-primary)');
    const css = src('src/styles/stem-color.css');
    assert.match(css, /^\.jp-back \{ color: var\(--text-muted\);/m);
    assert.match(css, /^\.jp-primary \{ background: var\(--accent\); color: var\(--accent-text\);/m);
  });
});

test('error.tsx: reporting happens in an effect, never during render', async () => {
  // Rendering to static markup runs no effects: nothing may be reported during render.
  calls.length = 0;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const html = renderToStaticMarkup(h(ErrorPage, { error: makeError(), reset() {} }));
  assert.equal(calls.length, 0, 'captureException must not run during render');
  noLeak(html);
});

test('global-error.tsx: html lang, branded title, alert, home link, one report per error, no error text', async () => {
  calls.length = 0;
  const error = makeError();
  let resets = 0;
  // <html> cannot live inside a div, so mount the root on the document itself.
  await withDom(async (dom) => {
    const { createRoot } = await import('react-dom/client');
    await dom.act(() => {});
    const root = createRoot(window.document);
    const render = (el) => dom.act(() => { root.render(el); });
    try {
      await render(h(GlobalErrorPage, { error, reset: () => { resets += 1; } }));
      const doc = window.document;
      assert.equal(doc.documentElement.getAttribute('lang'), 'en');
      const layout = src('src/app/layout.tsx');
      const template = layout.match(/template:\s*'([^']+)'/)[1];
      assert.equal(doc.title, template.replace('%s', 'Something went wrong'));
      assert.equal(doc.title, 'Something went wrong · stem-loops');
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], error);
      await render(h(GlobalErrorPage, { error, reset: () => { resets += 1; } }));
      assert.equal(calls.length, 1, 'same error is not reported again');
      const next = makeError();
      await render(h(GlobalErrorPage, { error: next, reset: () => { resets += 1; } }));
      assert.equal(calls.length, 2);
      assert.equal(calls[1][0], next);
      noLeak(doc.documentElement.outerHTML);
      const alert = doc.querySelector('[role="alert"]');
      assert.ok(alert);
      assert.match(alert.textContent, /We.ve logged it/);
      const link = [...doc.querySelectorAll('a')].find((a) => /Start a new song/.test(a.textContent));
      assert.equal(link.getAttribute('href'), '/');
      assert.ok(Number(link.style.minHeight.replace('px', '')) >= 44, 'link hit area is at least 44px tall');
      const button = [...doc.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Try again');
      // This page has no stylesheet, so the link's own inline colour must be readable on the page:
      // the same lime as the Try again button, at least 4.5:1 (WCAG AA text) on the body background.
      assert.ok(doc.body.style.background || doc.body.style.backgroundColor, 'body sets its background inline');
      const pageBg = doc.body.style.backgroundColor || doc.body.style.background;
      assert.deepEqual(rgb(pageBg), [13, 13, 13]);
      assert.deepEqual(rgb(link.style.color), [163, 230, 53]);
      assert.deepEqual(rgb(link.style.color), rgb(button.style.backgroundColor || button.style.background));
      assert.ok(contrast(link.style.color, pageBg) >= 4.5, 'home link is readable on the page background');
      assert.equal(link.style.fontSize, '16px');
      // the label sits in the middle of its 44px box
      assert.equal(link.style.display, 'inline-flex');
      assert.equal(link.style.alignItems, 'center');
      assert.ok(contrast(alert.style.color, pageBg) >= 4.5, 'message is readable on the page background');
      await dom.act(() => { button.click(); });
      assert.equal(resets, 1);
    } finally {
      await dom.act(() => { root.unmount(); });
    }
  });
});

test('global-error.tsx: server markup has lang, title, link and no error text', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const html = renderToStaticMarkup(h(GlobalErrorPage, { error: makeError(), reset() {} }));
  assert.match(html, /^<html lang="en">/);
  assert.match(html, /<title>Something went wrong · stem-loops<\/title>/);
  assert.match(html, /<a href="\/"/);
  assert.match(html, /role="alert"/);
  noLeak(html);
});
