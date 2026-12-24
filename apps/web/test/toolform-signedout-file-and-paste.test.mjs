// 29B visitor walk 2026-12-24 (FINDINGS.md rows 2 and 12), on the MOUNTED home form:
//   row 2: signed out, the form says a file needs a free account BEFORE the pick: the words
//          "Free account" in the existing note under the button link to the sign-up form that
//          comes back to the form (no extra line: the home-form layout gate holds one note).
//          Signed in, plain text. While the after-submit prompt (test/upload-requires-signin)
//          shows, the note's link goes back to plain text, so there is one sign-up link, not two.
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
async function mount({ cookie = false, touch = null, platform = null, me = null, Form = ToolForm, patch = null, after }) {
  return withDom(async (dom) => {
    const w = dom.window;
    if (cookie) w.document.cookie = 'sb-test-auth-token=x';
    if (touch !== null) {
      const answers = typeof touch === 'object' ? touch : { '(pointer: coarse)': touch, '(any-pointer: fine)': !touch };
      const real = w.matchMedia.bind(w);
      Object.defineProperty(w, 'matchMedia', {
        configurable: true,
        value: (q) => (q in answers ? { matches: answers[q], media: q, addEventListener() {}, removeEventListener() {} } : real(q)),
      });
    }
    if (platform !== null) Object.defineProperty(w.navigator, 'platform', { configurable: true, get: () => platform });
    w.navigator.clipboard.readText = async () => { throw new w.DOMException('denied', 'NotAllowedError'); };
    const deps = {
      fetch: async (u) => { if (me !== null && u === '/api/auth/me') return new w.Response('{}', { status: me }); throw new Error(`unexpected fetch ${u}`); },
      assign: () => {},
      storage: () => w.localStorage,
      locks: () => null,
    };
    if (patch) patch(w);
    await dom.mount(React.createElement(Form, { deps }));
    await dom.act(async () => { await sleep(20); });
    return after(dom);
  }, { url: 'http://localhost:3000/' });
}

/** `atTap(window)`: changed just before the tap (the form itself needs matchMedia to mount). */
const pasteRefused = ({ atTap = null, ...opts }) => mount({
  ...opts,
  after: async (dom) => {
    if (atTap) atTap(dom.window);
    await dom.act(async () => { dom.find('#paste-btn').click(); await sleep(10); });
    return dom.find('#source-error').textContent;
  },
});

const NOTE = 'Free account to play your own songs. Long songs: we use the first 5 minutes. Use audio you have the rights to.';
const noteOf = (dom) => dom.find('.cta-note').textContent.replace(/\s+/g, ' ').trim();

test('row 2: signed out, the note says it BEFORE any pick and its "Free account" links to sign-up; no extra line', async () => {
  const r = await mount({
    after: (dom) => {
      return {
        note: noteOf(dom),
        link: dom.find('#file-sign-up')?.textContent,
        inNote: Boolean(dom.find('.cta-note #file-sign-up')),
        href: dom.find('#file-sign-up')?.getAttribute('href'),
        account: dom.find('#file-account').textContent.replace(/\s+/g, ' ').trim(),
        describedBy: dom.find('#file-btn').getAttribute('aria-describedby'),
        picked: dom.find('#picked').hidden,
      };
    },
  });
  assert.equal(r.picked, true, 'nothing picked yet');
  assert.equal(r.note, NOTE, 'the note reads the same');
  assert.equal(r.link, 'Free account');
  assert.equal(r.inNote, true, 'the link is inside the one note');
  assert.equal(r.href, '/login?mode=signup&return_to=%2F%23tool', 'the sign-up form, back to the home form');
  assert.equal(r.account, 'Free account to play your own songs.');
  assert.equal(r.describedBy, 'file-account', 'the file button is described by the account sentence');
});

test('row 2: signed in (session cookie), the note is plain text and the file button has no extra description', async () => {
  const r = await mount({
    cookie: true,
    after: (dom) => ({ note: noteOf(dom), link: Boolean(dom.find('#file-sign-up')), describedBy: dom.find('#file-btn').getAttribute('aria-describedby') }),
  });
  assert.equal(r.note, NOTE);
  assert.equal(r.link, false);
  assert.equal(r.describedBy, null);
});

test('row 2: while the after-submit sign-in prompt shows, the note loses its link (one prompt, not two)', async () => {
  const r = await mount({
    me: 401,
    after: async (dom) => {
      const w = dom.window;
      const settle = async () => { for (let i = 0; i < 8; i++) await dom.act(async () => { await Promise.resolve(); }); };
      const input = dom.find('#file');
      Object.defineProperty(input, 'files', { configurable: true, value: [new w.File([new Uint8Array(1024)], 'song.mp3', { type: 'audio/mpeg' })] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle();
      const before = Boolean(dom.find('#file-sign-up'));
      await dom.act(async () => { dom.find('#tool').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); });
      await settle();
      return { before, prompt: Boolean(dom.find('#upload-sign-in')), after: Boolean(dom.find('#file-sign-up')), note: noteOf(dom) };
    },
  });
  assert.equal(r.before, true, 'still a link after the pick');
  assert.equal(r.prompt, true, 'the after-submit prompt is up');
  assert.equal(r.after, false, 'the note link is gone while the prompt shows');
  assert.equal(r.note, NOTE, 'the note text is unchanged');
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

test('row 12: a touch laptop (coarse first pointer, a fine pointer too) gets the keyboard wording', async () => {
  const t = await pasteRefused({ touch: { '(pointer: coarse)': true, '(any-pointer: fine)': true }, platform: 'Win32' });
  assert.match(t, /Click the box, then press Ctrl\+V\.$/);
});

test('row 12: no pointer at all (neither coarse nor fine, e.g. a TV with a keyboard): not touch-only, so the keyboard wording', async () => {
  const t = await pasteRefused({ touch: { '(pointer: coarse)': false, '(any-pointer: fine)': false }, platform: 'Win32' });
  assert.match(t, /Click the box, then press Ctrl\+V\.$/);
});

const set = (o, k, v) => Object.defineProperty(o, k, { configurable: true, value: v });

test('row 12: no matchMedia: touch points decide (phone wording with touch, keys without)', async () => {
  const phone = await pasteRefused({ atTap: (w) => { set(w, 'matchMedia', undefined); set(w.navigator, 'maxTouchPoints', 5); } });
  assert.match(phone, /Press and hold the box, then choose Paste\.$/);
  const pc = await pasteRefused({ platform: 'Win32', atTap: (w) => { set(w, 'matchMedia', undefined); set(w.navigator, 'maxTouchPoints', 0); } });
  assert.match(pc, /Click the box, then press Ctrl\+V\.$/);
});

test('row 12: userAgentData says macOS (navigator.platform does not): Cmd+V', async () => {
  const t = await pasteRefused({ touch: false, platform: '', patch: (w) => set(w.navigator, 'userAgentData', { platform: 'macOS' }) });
  assert.match(t, /Click the box, then press Cmd\+V\.$/);
});

const GRAPH_FILE_ONLY = buildModuleGraph({
  name: 'toolform-signedout-file-only',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = false;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm: FileOnlyForm } = await import(GRAPH_FILE_ONLY.url('components/landing/ToolForm.tsx'));

test('row 2: links off (file-only form), signed out: the main file button is described by the account sentence too', async () => {
  const out = await mount({ Form: FileOnlyForm, after: (dom) => ({ d: dom.find('#file-btn').getAttribute('aria-describedby'), link: Boolean(dom.find('#file-sign-up')) }) });
  assert.equal(out.d, 'source-label source-help file-account source-error');
  assert.equal(out.link, true);
  const inn = await mount({ Form: FileOnlyForm, cookie: true, after: (dom) => dom.find('#file-btn').getAttribute('aria-describedby') });
  assert.equal(inn, 'source-label source-help source-error');
});
