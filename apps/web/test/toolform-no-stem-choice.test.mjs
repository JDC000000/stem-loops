// The home form has no stem picker (2026-12-24, the owner: most people paste a link to play along;
// stems matter only when downloading loops, so that choice belongs to the Download loops page).
// Every new song, link or file, asks for all six stems, on a phone width and on a desktop width.
//
// Instrument: the REAL ToolForm in happy-dom at 390 and 1440 px, an injected fetch, and
// lib/upload-client.ts replaced by a putToR2 that resolves at once (as toolform-retry-reuses-job).
// The drawn layout is packages/web-browser-gate/test/plain-words-layout.test.mjs.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';
import { PENDING_LINK_KEY } from '../src/lib/pending-link.ts';

const GRAPH = buildModuleGraph({
  name: 'toolform-no-stem-choice',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
    'lib/upload-client.ts': 'export async function putToR2(first) { return first; }',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;

const SIX = ['drums', 'bass', 'guitar', 'keys', 'vocals', 'other'];
const ID = '11111111-1111-4111-8111-111111111111';
const CANON = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const NONCE = 'a'.repeat(32);
const CHOICES = '#tool input[type="checkbox"], #tool input[type="radio"], #tool select, #tool fieldset, #tool [data-stem]';
const WIDTHS = [['phone', 390, 844], ['desktop', 1440, 900]];

/** Mount the form signed in at `width`; `body` gets the dom and the POST /api/jobs bodies. */
function withForm({ width, height, url = 'http://localhost:3000/', entry = null }, body) {
  return withDom(async (dom) => {
    const w = dom.window;
    w.happyDOM.setViewport({ width, height });
    assert.equal(w.matchMedia('(max-width: 759px)').matches, width < 760, 'sanity: the width reaches matchMedia');
    w.document.cookie = 'sb-test-auth-token=x';
    if (entry) w.localStorage.setItem(PENDING_LINK_KEY, JSON.stringify(entry));
    const jobs = [];
    const deps = {
      fetch: async (u, init = {}) => {
        if (u === '/api/auth/me') return new w.Response('{}', { status: 200 });
        if (u === '/api/uploads') return new w.Response(JSON.stringify({ jobId: ID, key: `${ID}/_input.mp3`, uploadUrl: 'https://r2.test/x', contentType: 'audio/mpeg' }), { status: 200 });
        if (u === '/api/jobs' && init.method === 'POST') {
          jobs.push(JSON.parse(init.body));
          return new w.Response(JSON.stringify({ id: ID, status: 'queued' }), { status: 201 });
        }
        throw new Error(`unexpected fetch ${u}`);
      },
      assign: () => {},
      storage: () => w.localStorage,
      locks: () => ({ request: (_name, cb) => Promise.resolve().then(cb) }),
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    const settle = async () => { for (let i = 0; i < 12; i++) await dom.act(async () => { await Promise.resolve(); }); };
    await settle();
    // Checked in every test: what is sent below is sent by a form with nothing to choose.
    assert.equal(dom.findAll(CHOICES).length, 0, 'the form offers a stem choice');
    const submit = async () => {
      await dom.act(async () => { dom.find('#tool').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); });
      await settle();
    };
    return body({ dom, w, jobs, settle, submit });
  }, { url });
}

for (const [name, width, height] of WIDTHS) {
  test(`${name} (${width}px): the form offers no stem choice, before and after a file is picked`, async () => {
    await withForm({ width, height }, async ({ dom, w, settle }) => {
      const check = (when) => {
        const form = dom.find('#tool');
        assert.equal(dom.findAll(CHOICES).length, 0, `${when}: a choice is in the form`);
        assert.doesNotMatch(form.textContent, /\bstems?\b|drums|bass|guitar|keys|vocals/i, `${when}: the form talks about stems`);
      };
      check('empty form');
      const input = dom.find('#file');
      Object.defineProperty(input, 'files', { configurable: true, value: [new w.File([new Uint8Array(1024)], 'song.mp3', { type: 'audio/mpeg' })] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle();
      assert.equal(dom.find('#picked').hidden, false, 'sanity: the file is picked');
      check('file picked');
    });
  });

  test(`${name} (${width}px): a pasted link asks for all six stems`, async () => {
    await withForm({ width, height }, async ({ dom, w, jobs, submit }) => {
      const input = dom.find('#source');
      const set = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
      await dom.act(async () => { set.call(input, 'https://youtu.be/dQw4w9WgXcQ'); input.dispatchEvent(new w.Event('input', { bubbles: true })); });
      await submit();
      assert.deepEqual(jobs, [{ url: CANON, stems: SIX }]);
    });
  });

  test(`${name} (${width}px): a file asks for all six stems`, async () => {
    await withForm({ width, height }, async ({ dom, w, jobs, settle, submit }) => {
      const input = dom.find('#file');
      Object.defineProperty(input, 'files', { configurable: true, value: [new w.File([new Uint8Array(1024)], 'song.mp3', { type: 'audio/mpeg' })] });
      await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
      await settle();
      await submit();
      assert.deepEqual(jobs, [{ jobId: ID, uploadKey: `${ID}/_input.mp3`, filename: 'song.mp3', stems: SIX }]);
    });
  });

  test(`${name} (${width}px): a link started on the way back from sign-in asks for all six stems`, async () => {
    await withForm({ width, height, url: `http://localhost:3000/?resume=link&n=${NONCE}`, entry: { url: CANON, at: Date.now(), nonce: NONCE } }, async ({ dom, jobs }) => {
      await dom.act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      assert.deepEqual(jobs, [{ url: CANON, stems: SIX }]);
    });
  });
}
