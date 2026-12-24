/**
 * #709: on /loops, a USER pick brings the result section into view and moves
 * focus to its heading; first load from ?job=, Try again and invalid paste do not.
 * Same loader as loops-page.test.mjs (real LoopsView, LoopResults stubbed).
 */

import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { withDom, setNativeValue } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
// The LoopResults recorder writes here. Created at module scope, OUTSIDE any
// withDom(), so the harness's global-pollution check does not see it appear.
globalThis.__loopResultsMounts = [];
const real = (p) => pathToFileURL(join(WEB, p)).href;
async function loadLoopsModule() {
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const outDir = mkdtempSync(join(cache, 'loops-view-pf-'));
  const stub = (name, src) => {
    const f = join(outDir, `${name}.mjs`);
    writeFileSync(f, src);
    return pathToFileURL(f).href;
  };
  const resultsUrl = stub(
    'loop-results',
    `import { jsx } from 'react/jsx-runtime';
     export function LoopResults(props) {
       globalThis.__loopResultsMounts.push(props);
       return jsx('div', {
         'data-testid': 'loop-results',
         'data-job': props.job.id,
         'data-closed': String(props.closed ?? ''),
       });
     }`,
  );
  const historyUrl = stub('history', `export const getStoredHistoryEntries = () => [];`);
  // 29C loops redesign: the loop-pack picture is markup only; stubbed so the loader stays TS-only.
  const previewUrl = stub('loop-pack-preview', `import { jsx } from 'react/jsx-runtime';
    export default function LoopPackPreview() { return jsx('figure', { 'data-testid': 'lp-preview' }); }`);

  const js = ts
    .transpileModule(readFileSync(join(WEB, 'src/app/loops/LoopsView.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    .outputText.replace(/from ['"]@\/components\/LoopResults['"]/g, `from '${resultsUrl}'`)
    .replace(/from ['"]@\/lib\/history['"]/g, `from '${historyUrl}'`)
    .replace(/from ['"]@\/components\/loops\/LoopPackPreview['"]/g, `from '${previewUrl}'`)
    .replace(/from ['"]@\/lib\/job-retry-info['"]/g, `from '${real('src/lib/job-retry-info.ts')}'`)
    .replace(/from ['"]@\/lib\/play\/notation['"]/g, `from '${real('src/lib/play/notation.ts')}'`)
    .replace(/from ['"]@\/lib\/retention['"]/g, `from '${real('src/lib/retention.ts')}'`)
    // DB-17: LoopsView no longer reads the switch itself (a client component cannot read the
    // server environment); the page passes it as the `chordsShown` prop (A4). Kept as a mapping
    // so an import creeping back is still resolved to the REAL switch.
    .replace(/from ['"]@\/lib\/chords-claim['"]/g, `from '${real('src/lib/chords-claim.ts')}'`)
    .replace(/from ['"]@\/lib\/job-label['"]/g, `from '${real('src/lib/job-label.ts')}'`)
    .replace(/from ['"]@\/lib\/loops\/availability['"]/g, `from '${real('src/lib/loops/availability.ts')}'`);
  // Guard: an import this loader does not know about would fail to resolve and
  // the suite would die before saying why. Name it instead.
  const unknown = [...js.matchAll(/from ['"](@\/[^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(unknown, [], `LoopsView imports ${unknown.join(', ')}, which this loader does not map`);
  const out = join(outDir, 'LoopsView.mjs');
  writeFileSync(out, js);
  return await import(pathToFileURL(out).href);
}
async function loadLoopsView() {
  return (await loadLoopsModule()).default;
}


const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SONGS = [
  { id: A, at: NOW - 2 * HOUR },
  { id: B, at: NOW - 3 * HOUR },
];
const doneJob = (id) => ({
  id, status: 'done', bpm: 120, musical_key: 'C major', original_filename: 'a-song.mp3',
  expires_at: '2026-11-15T10:00:00.000Z', loops: [{ id: 'l', stem: 'drums', start_sec: 0, end_sec: 8, cut_at: null }],
});

/** `reveal`: 'none' injects nothing (production default); 'spy' records calls. */
function harness({ reveal = 'spy', fetchKind = 'ok' } = {}) {
  const calls = { reveal: [], fetchJob: 0 };
  const deps = {
    listSongs: () => SONGS,
    fetchJob: async (id) => {
      calls.fetchJob += 1;
      if (fetchKind === 'error' && calls.fetchJob === 1) return { kind: 'error' };
      return { kind: 'ok', job: doneJob(id) };
    },
    fetchStemsState: async () => 'ready',
    setUrl: () => {},
    now: () => NOW,
  };
  if (reveal === 'spy') deps.revealJob = (h) => calls.reveal.push(h);
  return { calls, deps };
}
async function settle(dom) {
  for (let i = 0; i < 5; i += 1) await dom.act(async () => {});
}

test('the result heading is a programmatic focus target (tabindex -1)', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(dom.find('#lp-job-h').getAttribute('tabindex'), '-1');
  });
});

test('picking a song reveals the result heading once, and the heading is inside the result section', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    assert.equal(calls.reveal.length, 0, 'revealed before any pick');
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 1);
    assert.equal(calls.reveal[0] === dom.find('#lp-job-h'), true, 'reveal was not called with the result heading');
    assert.ok(dom.find('[data-testid="lp-job"]').contains(calls.reveal[0]));
    // a different song reveals again
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 2);
  });
});

test('re-picking the already selected song still reveals the section', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const row = dom.findAll('[data-testid="lp-song"]')[0];
    await dom.act(() => row.click());
    await settle(dom);
    await dom.act(() => row.click());
    await settle(dom);
    assert.equal(calls.reveal.length, 2);
  });
});

test('a valid paste reveals; an invalid paste shows the error and does not', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    const input = dom.find('#lp-paste-input');
    const submit = () => dom.act(() => dom.find('form.lp-paste').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    await dom.act(() => setNativeValue(input, 'not a link'));
    await submit();
    await settle(dom);
    assert.ok(dom.find('#lp-paste-error'), 'no error for an invalid paste');
    assert.equal(calls.reveal.length, 0, 'an invalid paste moved focus');
    assert.ok(!dom.find('[data-testid="lp-job"]'));

    await dom.act(() => setNativeValue(input, `https://stem-loops.com/jobs/${A}`));
    await submit();
    await settle(dom);
    assert.equal(calls.reveal.length, 1);
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'ready');
  });
});

test('first load from ?job= does not reveal (no jump, no focus steal)', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: A }));
    await settle(dom);
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'ready');
    assert.equal(calls.reveal.length, 0);
  });
});

test('after a ?job= load, tapping that same song reveals', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps, initialJobId: A }));
    await settle(dom);
    assert.equal(calls.reveal.length, 0);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 1);
  });
});

test('"Try again" re-fetch does not reveal', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness({ fetchKind: 'error' });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'error');
    assert.equal(calls.reveal.length, 1);
    const retry = [...dom.findAll('button')].find((b) => b.textContent === 'Try again');
    await dom.act(() => retry.click());
    await settle(dom);
    assert.equal(dom.find('[data-testid="lp-job"]').getAttribute('data-view'), 'ready');
    assert.equal(calls.reveal.length, 1, 'Try again moved focus');
  });
});

test('production default (nothing injected): focuses the heading without scrolling, and does not scroll a heading already on screen (29C: no jump)', async () => {
  const LoopsView = await loadLoopsView();
  const { deps } = harness({ reveal: 'none' });
  assert.equal(deps.revealJob, undefined);
  await withDom(async (dom) => {
    const proto = dom.window.HTMLElement.prototype;
    const origFocus = Object.getOwnPropertyDescriptor(proto, 'focus');
    const origScroll = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView');
    const seen = [];
    let heading = null;
    try {
      const realFocus = proto.focus;
      proto.focus = function (...args) {
        seen.push(['focus', this.id, args[0]]);
        return realFocus.apply(this, args);
      };
      proto.scrollIntoView = function (...args) {
        seen.push(['scroll', this.id, args[0], this.ownerDocument.activeElement === this]);
      };
      await dom.mount(React.createElement(LoopsView, { deps }));
      await settle(dom);
      await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
      await settle(dom);
      heading = dom.find('#lp-job-h');
      const onHeading = seen.filter((s) => s[1] === 'lp-job-h');
      // 29C: the song opens in place, on screen, so the page does not move.
      assert.deepEqual(onHeading.map((s) => s[0]), ['focus']);
      assert.deepEqual(onHeading[0][2], { preventScroll: true });
      assert.equal(heading.ownerDocument.activeElement === heading, true, 'focus is not on the heading');
    } finally {
      for (const [k, d] of [['focus', origFocus], ['scrollIntoView', origScroll]]) {
        if (d) Object.defineProperty(proto, k, d);
        else delete proto[k];
      }
    }
  });
});

test('revealJobHeading: a heading off screen (above or below) is scrolled to the start, no smooth behaviour passed', async () => {
  const mod = await loadLoopsModule();
  for (const rect of [{ top: -80, bottom: -40 }, { top: 2000, bottom: 2040 }]) {
    const seen = [];
    const el = {
      focus: (o) => seen.push(['focus', o]),
      getBoundingClientRect: () => rect,
      scrollIntoView: (o) => seen.push(['scroll', o]),
    };
    globalThis.window = { innerHeight: 800 };
    try {
      mod.revealJobHeading(el);
    } finally {
      delete globalThis.window;
    }
    assert.deepEqual(seen, [['focus', { preventScroll: true }], ['scroll', { block: 'start' }]], JSON.stringify(rect));
  }
});

test('an invalid paste while a song is already open does not reveal again', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 1);
    await dom.act(() => setNativeValue(dom.find('#lp-paste-input'), 'not a link'));
    await dom.act(() => dom.find('form.lp-paste').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    await settle(dom);
    assert.ok(dom.find('#lp-paste-error'));
    assert.equal(calls.reveal.length, 1, 'an invalid paste moved focus');
  });
});

/** Submit a pasted job link through the real paste form. */
async function paste(dom, text) {
  await dom.act(() => setNativeValue(dom.find('#lp-paste-input'), text));
  await dom.act(() => dom.find('form.lp-paste').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
  await settle(dom);
}

test('the library answering after a paste pick does not reveal again (26C fable F1/F2)', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  let answer;
  deps.listLibrary = () => new Promise((r) => { answer = r; });
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await paste(dom, `https://stem-loops.com/jobs/${A}`);
    assert.equal(calls.reveal.length, 1);
    assert.equal(typeof answer, 'function', 'the library request is still pending');
    await dom.act(async () => answer({ kind: 'ok', songs: [] }));
    await settle(dom);
    assert.equal(calls.reveal.length, 1, 'the library answer moved focus again');
  });
});

test('pasting the link of the song already open reveals it again', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  await withDom(async (dom) => {
    await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await paste(dom, `https://stem-loops.com/jobs/${A}`);
    await paste(dom, `https://stem-loops.com/jobs/${A}`);
    assert.equal(calls.reveal.length, 2);
  });
});

test('a new deps.revealJob passed while mounted is the one the next pick uses, and the swap alone reveals nothing', async () => {
  const LoopsView = await loadLoopsView();
  const { calls, deps } = harness();
  const second = [];
  await withDom(async (dom) => {
    const host = await dom.mount(React.createElement(LoopsView, { deps }));
    await settle(dom);
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[0].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 1);
    await dom.rerender(host, React.createElement(LoopsView, { deps: { ...deps, revealJob: (h) => second.push(h) } }));
    await settle(dom);
    assert.equal(second.length, 0, 'swapping deps revealed');
    await dom.act(() => dom.findAll('[data-testid="lp-song"]')[1].click());
    await settle(dom);
    assert.equal(calls.reveal.length, 1, 'the old reveal function was used');
    assert.equal(second.length, 1, 'the new reveal function was not called exactly once');
    assert.equal(second[0] === dom.find('#lp-job-h'), true, 'the new reveal function was not called with the result heading');
  });
});
