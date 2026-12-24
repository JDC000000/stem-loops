// 29B visitor walk 2026-12-24 (FINDINGS.md rows 2 and 12), on the MOUNTED home form:
//   row 2: signed out, the form says a file needs a free account BEFORE the pick (a line under
//          "Or choose a file", linking to the sign-up form that comes back to the form). Signed
//          in, no line. The existing after-submit prompt (test/upload-requires-signin) is unchanged.
//   row 12: clipboard refused: a phone (touch-only, the player's rule) keeps "Press and hold";
//          a computer says click the box and press Ctrl+V, or Cmd+V on a Mac.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const GRAPH = buildModuleGraph({
  name: 'toolform-signedout-file-and-paste',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mount the form. `touch`: the pointer media answers; `platform`: navigator.platform. */
async function mount({ cookie = false, touch = null, platform = null, after }) {
  return withDom(async (dom) => {
    const w = dom.window;
    if (cookie) w.document.cookie = 'sb-test-auth-token=x';
    if (touch !== null) {
      const answers = { '(pointer: coarse)': touch, '(any-pointer: fine)': !touch };
      const real = w.matchMedia.bind(w);
      Object.defineProperty(w, 'matchMedia', {
        configurable: true,
        value: (q) => (q in answers ? { matches: answers[q], media: q, addEventListener() {}, removeEventListener() {} } : real(q)),
      });
    }
    if (platform !== null) Object.defineProperty(w.navigator, 'platform', { configurable: true, get: () => platform });
    w.navigator.clipboard.readText = async () => { throw new w.DOMException('denied', 'NotAllowedError'); };
    const deps = {
      fetch: async (u) => { throw new Error(`unexpected fetch ${u}`); },
      assign: () => {},
      storage: () => w.localStorage,
      locks: () => null,
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    await dom.act(async () => { await sleep(20); });
    return after(dom);
  }, { url: 'http://localhost:3000/' });
}

const pasteRefused = (opts) => mount({
  ...opts,
  after: async (dom) => {
    await dom.act(async () => { dom.find('#paste-btn').click(); await sleep(10); });
    return dom.find('#source-error').textContent;
  },
});

test('row 2: signed out, the free-account line shows BEFORE any pick, under the file button, linking to sign-up', async () => {
  const r = await mount({
    after: (dom) => {
      const line = dom.find('#file-account');
      return {
        hidden: line.hidden,
        text: line.textContent,
        href: dom.find('#file-sign-up').getAttribute('href'),
        describedBy: dom.find('#file-btn').getAttribute('aria-describedby'),
        picked: dom.find('#picked').hidden,
        order: dom.window.document.body.innerHTML,
      };
    },
  });
  assert.equal(r.picked, true, 'nothing picked yet');
  assert.equal(r.hidden, false);
  assert.match(r.text, /^Free account needed to play your own file\. Create a free account$/);
  assert.equal(r.href, '/login?mode=signup&return_to=%2F%23tool', 'the sign-up form, back to the home form');
  assert.equal(r.describedBy, 'file-account', 'the file button is described by the line');
  assert.ok(r.order.indexOf('id="file-btn"') < r.order.indexOf('id="file-account"') && r.order.indexOf('id="file-account"') < r.order.indexOf('id="cta"'));
});

test('row 2: signed in (session cookie), no free-account line and no extra description', async () => {
  const r = await mount({
    cookie: true,
    after: (dom) => ({ hidden: dom.find('#file-account').hidden, describedBy: dom.find('#file-btn').getAttribute('aria-describedby') }),
  });
  assert.equal(r.hidden, true);
  assert.equal(r.describedBy, null);
});

test('row 12: clipboard refused on a phone (touch-only): "Press and hold the box, then choose Paste."', async () => {
  assert.match(await pasteRefused({ touch: true }), /We couldn’t read your clipboard\. Press and hold the box, then choose Paste\.$/);
});

test('row 12: clipboard refused on a computer: click the box and press Ctrl+V (Cmd+V on a Mac), never "Press and hold"', async () => {
  const win = await pasteRefused({ touch: false, platform: 'Win32' });
  assert.match(win, /We couldn’t read your clipboard\. Click the box, then press Ctrl\+V\.$/);
  assert.doesNotMatch(win, /Press and hold/);
  const mac = await pasteRefused({ touch: false, platform: 'MacIntel' });
  assert.match(mac, /We couldn’t read your clipboard\. Click the box, then press Cmd\+V\.$/);
});
