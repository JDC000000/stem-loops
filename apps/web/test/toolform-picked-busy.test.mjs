// #752: while a picked file is being uploaded, the home form's "Replace" and "Remove file"
// buttons used to look live but were dead (Remove still announced "File removed" and Replace
// opened a picker whose choice was thrown away). Now both carry aria-disabled="true" (not the
// `disabled` attribute: that would drop keyboard focus), do nothing to the file, and say one
// plain sentence in the polite live region.
//
// Instrument: the REAL ToolForm mounted in happy-dom (as test/a4-home-link.test.mjs does), with an
// injected fetch. POST /api/uploads is HELD by the test until it releases or rejects it, so the
// form stays busy with no timers. Not covered: a real browser, a real upload, layout.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const GRAPH = buildModuleGraph({
  name: 'toolform-picked-busy',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;

const SENTENCE = 'You can’t change the file while it’s being sent.';
const NAME = 'song.mp3';

/** Mount the form, pick a file, and hand `body` the dom, a way to hold/fail the upload, and spies. */
async function withForm(body) {
  return withDom(async (dom) => {
    const w = dom.window;
    let rejectHeld = null;
    const seen = { uploads: 0 };
    // #836: a file needs sign-in, so this browser is signed in (cookie + /api/auth/me 200).
    w.document.cookie = 'sb-test-auth-token=x';
    const deps = {
      fetch: (u, init = {}) => {
        if (u === '/api/auth/me') return Promise.resolve(new w.Response('{}', { status: 200 }));
        if (u === '/api/uploads' && init.method === 'POST') {
          seen.uploads += 1;
          return new Promise((_, reject) => { rejectHeld = reject; });
        }
        throw new Error(`unexpected fetch ${u}`);
      },
      assign: () => {},
      storage: () => w.localStorage,
      locks: () => null,
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    const settle = async () => { for (let i = 0; i < 5; i++) await dom.act(async () => { await Promise.resolve(); }); };
    const input = dom.find('#file');
    let pickerOpens = 0;
    input.click = () => { pickerOpens += 1; };
    const pick = async () => {
      const file = new w.File([new Uint8Array(1024)], NAME, { type: 'audio/mpeg' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle();
    };
    const submit = async () => {
      await dom.act(async () => { dom.find('#tool').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); });
      await settle();
    };
    const click = (id) => dom.act(async () => { dom.find(id).click(); });
    const live = () => dom.find('#picked-live').textContent;
    const row = () => ({ name: dom.find('#picked-name').textContent, hidden: dom.find('#picked').hidden });
    const failUpload = async () => { await dom.act(async () => { rejectHeld(new TypeError('network down')); }); await settle(); };
    const ctx = {
      dom, pick, submit, click, live, row, failUpload, settle, seen,
      picker: () => pickerOpens,
      active: () => w.document.activeElement?.id,
      attrs: (id) => ({ aria: dom.find(id).getAttribute('aria-disabled'), disabled: dom.find(id).hasAttribute('disabled') }),
    };
    return body(ctx);
  }, { url: 'http://localhost:3000/' });
}

/** Pick a file and submit it so the form is held busy on POST /api/uploads. */
async function busyForm(c) {
  await c.pick();
  assert.equal(c.row().name, NAME, 'sanity: the file is picked');
  await c.submit();
  assert.equal(c.seen.uploads, 1, 'sanity: the upload started and is held');
  assert.match(c.dom.find('#cta').textContent, /Sending/, 'sanity: the form is busy');
}

test('busy: Replace and Remove carry aria-disabled="true" and never the disabled attribute', async () => {
  await withForm(async (c) => {
    await busyForm(c);
    for (const id of ['#picked-replace', '#picked-clear']) {
      assert.deepEqual(c.attrs(id), { aria: 'true', disabled: false }, id);
    }
  });
});

test('not busy: neither button has aria-disabled or disabled (before and after a pick)', async () => {
  await withForm(async (c) => {
    for (const id of ['#picked-replace', '#picked-clear']) assert.deepEqual(c.attrs(id), { aria: null, disabled: false }, id);
    await c.pick();
    for (const id of ['#picked-replace', '#picked-clear']) assert.deepEqual(c.attrs(id), { aria: null, disabled: false }, id);
  });
});

test('busy + Remove: the file stays, the live region says the new sentence (never "File removed"), focus stays', async () => {
  await withForm(async (c) => {
    await busyForm(c);
    await c.dom.act(async () => { c.dom.find('#picked-clear').focus(); });
    await c.click('#picked-clear');
    await c.settle();
    assert.deepEqual(c.row(), { name: NAME, hidden: false });
    assert.equal(c.live(), SENTENCE);
    assert.notEqual(c.live(), 'File removed');
    assert.equal(c.active(), 'picked-clear', 'focus stays on the pressed button, not the link box');
  });
});

test('busy + Replace: the file picker is NOT opened, the live region says the new sentence, focus stays', async () => {
  await withForm(async (c) => {
    await busyForm(c);
    await c.dom.act(async () => { c.dom.find('#picked-replace').focus(); });
    const before = c.picker();
    await c.click('#picked-replace');
    await c.settle();
    assert.equal(c.picker(), before, 'input.click() was called while busy');
    assert.equal(c.live(), SENTENCE);
    assert.equal(c.active(), 'picked-replace');
    assert.deepEqual(c.row(), { name: NAME, hidden: false });
  });
});

test('busy: pressing Remove then Replace leaves the upload running (still one upload, still busy)', async () => {
  await withForm(async (c) => {
    await busyForm(c);
    await c.click('#picked-clear');
    await c.click('#picked-replace');
    assert.equal(c.seen.uploads, 1);
    assert.match(c.dom.find('#cta').textContent, /Sending/);
  });
});

test('not busy + Remove: the file goes, "File removed" is announced, focus moves to the link box', async () => {
  await withForm(async (c) => {
    await c.pick();
    await c.click('#picked-clear');
    await c.settle();
    assert.equal(c.row().hidden, true);
    assert.equal(c.live(), 'File removed');
    assert.equal(c.active(), 'source');
  });
});

test('not busy + Replace: the file picker is opened exactly once', async () => {
  await withForm(async (c) => {
    await c.pick();
    await c.click('#picked-replace');
    assert.equal(c.picker(), 1);
    assert.notEqual(c.live(), SENTENCE);
  });
});

test('after a failed upload both buttons work again and aria-disabled is gone', async () => {
  await withForm(async (c) => {
    await busyForm(c);
    await c.failUpload();
    assert.match(c.dom.find('#job-msg')?.textContent ?? '', /We couldn’t start that song\./, 'sanity: the busy phase ended in failure');
    for (const id of ['#picked-replace', '#picked-clear']) assert.deepEqual(c.attrs(id), { aria: null, disabled: false }, id);
    await c.click('#picked-replace');
    assert.equal(c.picker(), 1, 'Replace opens the picker again');
    await c.click('#picked-clear');
    await c.settle();
    assert.equal(c.row().hidden, true, 'Remove clears the file again');
    assert.equal(c.live(), 'File removed');
    assert.equal(c.active(), 'source');
  });
});

test('landing.css dims the picked-file buttons while aria-disabled="true"', () => {
  const css = readFileSync(join(WEB, 'src/styles/landing.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = css.match(/\.picked \.btn\[aria-disabled="true"\]\s*\{([^}]*)\}/)?.[1] ?? '';
  // The exact dim is pinned: a looser check let 0.95 (looks live) and then 0.3 / 0.6 through.
  // Changing the look means changing this number on purpose.
  const opacity = Number(rule.match(/opacity:\s*([0-9.]+)\s*(?:;|$)/)?.[1] ?? NaN);
  assert.equal(opacity, 0.45);
  assert.match(rule, /cursor:\s*not-allowed/);
});
