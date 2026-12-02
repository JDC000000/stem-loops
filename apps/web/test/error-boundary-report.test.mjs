// #757: the route error screen (src/app/error.tsx) must REPORT the error it catches, and neither
// error screen may render the error. Both real components are transpiled and executed here with
// @sentry/nextjs swapped for a recorder; the source is also pinned to import the REAL SDK.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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
