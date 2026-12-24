// QA R10 (29C, 2026-12-24): after a storage hiccup, "Try again" brought back the sound but not the
// chords ("We couldn't load the chords…" stayed until a refresh). usePlayChords now fetches again
// when its retryKey changes, but only after a failed load: chords on screen never blink to loading.
import { test } from 'node:test';
import assert from "./helpers/dom-assert.mjs";
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const graph = buildModuleGraph({ name: 'play-chords-retry', entries: ['chord/play-chords-loader.ts', 'components/play/PlayerScreen.tsx', 'components/ChordOverlay.helpers.ts'] });
const React = (await import('react')).default;
const { usePlayChords } = await import(graph.url('chord/play-chords-loader.ts'));
const { CHORDS_DIDNT_LOAD_LINE, NO_CHORDS_LINE } = await import(graph.url('components/play/PlayerScreen.tsx'));
const { CHORDS_LOAD_FAILED, unavailableMessage } = await import(graph.url('components/ChordOverlay.helpers.ts'));

const PAYLOAD = { chords: [{ start: 0, end: 2, label: 'C' }] };
function stubChords(fail) {
  const had = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/play-chords')) {
      if (fail()) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ signed_url: 'https://r2.test/play.chords.json' }) };
    }
    return { ok: true, status: 200, json: async () => PAYLOAD };
  };
  return { calls, restore: () => { globalThis.fetch = had; } };
}
function Probe({ jobId, retryKey, seen }) {
  const r = usePlayChords(jobId, retryKey);
  seen.push(r.status === 'unavailable' ? `unavailable:${r.reason}` : r.status);
  return React.createElement('p', { 'data-testid': 'state' }, seen.at(-1));
}
/** One mounted probe; `set` re-renders it with new props (a second mount would be a second root). */
function Host({ seen, init }) {
  const [props, setProps] = React.useState(init);
  globalThis.__setProbe = setProps;
  return React.createElement(Probe, { ...props, seen });
}
const rerender = (dom, props) => dom.act(() => globalThis.__setProbe(props));
const settle = (dom) => dom.act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

test('QA R10: a failed chord load is fetched again on the next retryKey, and then shows the chords', async () => {
  await withDom(async (dom) => {
    let failing = true;
    const f = stubChords(() => failing);
    const seen = [];
    try {
      await dom.mount(React.createElement(Host, { seen, init: { jobId: 'job-1', retryKey: 0 } }));
      await settle(dom);
      assert.equal(dom.find('[data-testid="state"]').textContent, 'unavailable:load_failed');
      failing = false;
      await rerender(dom, { jobId: 'job-1', retryKey: 1 });
      await settle(dom);
      assert.equal(dom.find('[data-testid="state"]').textContent, 'ready', '"Try again" brings the chords back');
    } finally { f.restore(); await dom.unmountAll(); delete globalThis.__setProbe; }
  });
});

test('QA R10: chords that loaded are not fetched again on a retry (no blink to loading)', async () => {
  await withDom(async (dom) => {
    const f = stubChords(() => false);
    const seen = [];
    try {
      await dom.mount(React.createElement(Host, { seen, init: { jobId: 'job-1', retryKey: 0 } }));
      await settle(dom);
      assert.equal(dom.find('[data-testid="state"]').textContent, 'ready');
      const fetches = f.calls.length;
      const before = seen.length;
      await rerender(dom, { jobId: 'job-1', retryKey: 1 });
      await settle(dom);
      assert.equal(f.calls.length, fetches, 'no new fetch');
      assert.ok(!seen.slice(before).includes('loading'), 'never back to loading');
      await rerender(dom, { jobId: 'job-2', retryKey: 1 });
      await settle(dom);
      assert.ok(f.calls.length > fetches, 'a new song still loads its own chords');
    } finally { f.restore(); await dom.unmountAll(); delete globalThis.__setProbe; }
  });
});

test('QA R10: when the chords did not load, the stage does not say "No chords for this song."', () => {
  assert.equal(unavailableMessage('load_failed'), CHORDS_LOAD_FAILED);
  assert.equal(CHORDS_DIDNT_LOAD_LINE, 'The chords didn’t load.');
  assert.notEqual(CHORDS_DIDNT_LOAD_LINE, NO_CHORDS_LINE);
});
