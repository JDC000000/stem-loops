// The browser tab names the open song or set, and gives the title back when the page closes.
// The real set list page and the real hook, in happy-dom with fetch stubbed.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const graph = buildModuleGraph({ name: 'page-title', entries: ['components/setlists/SetListView.tsx', 'lib/use-page-title.ts'] });
const React = (await import('react')).default;
const { SetListView } = await import(graph.url('components/setlists/SetListView.tsx'));
const { usePageTitle } = await import(graph.url('lib/use-page-title.ts'));

const Titled = ({ name }) => {
  usePageTitle(name);
  return null;
};
/** One page: the first call mounts it, the next ones render it again. */
const page = (dom) => {
  let host = null;
  return async (name) => {
    const el = React.createElement(Titled, { name });
    if (host) await dom.rerender(host, el);
    else host = await dom.mount(el);
  };
};

test('the name takes the place of the plain title, follows a change, and is taken back', () =>
  withDom(async (dom) => {
    const show = page(dom);
    document.title = 'Play along · stem-loops';
    await show(null);
    assert.equal(document.title, 'Play along · stem-loops');
    await show('Proud Mary');
    assert.equal(document.title, 'Proud Mary · stem-loops');
    await show('Valerie');
    assert.equal(document.title, 'Valerie · stem-loops');
    await show(null);
    assert.equal(document.title, 'Play along · stem-loops');
    await show('Proud Mary');
    await dom.unmountAll();
    assert.equal(document.title, 'Play along · stem-loops');
  }));

test('a title the next page has already set is left alone', () =>
  withDom(async (dom) => {
    const show = page(dom);
    document.title = 'Play along · stem-loops';
    await show('Proud Mary');
    document.title = 'Song library · stem-loops';
    await show(null);
    assert.equal(document.title, 'Song library · stem-loops');
  }));

test('an open set is named in the tab', () =>
  withDom(async (dom) => {
    const real = globalThis.fetch;
    const list = { id: '3f2b8c1e-5a4d-4e6f-8a9b-0c1d2e3f4a5b', name: 'Friday gig', is_demo: false, items: [] };
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ list }) });
    try {
      document.title = 'Set list · stem-loops';
      await dom.mount(React.createElement(SetListView, { id: list.id }));
      await dom.act(async () => {});
      assert.equal(document.title, 'Friday gig · stem-loops');
    } finally {
      globalThis.fetch = real;
    }
  }));

test('the song page names its song, and the ending is the one every page has', () => {
  assert.match(read('src/app/jobs/[id]/JobView.tsx'), /usePageTitle\(job \? shownSongName\(job\) : null\);/);
  assert.match(read('src/lib/use-page-title.ts'), /TITLE_END = ' · stem-loops'/);
  assert.match(read('src/app/layout.tsx'), /template: '%s · stem-loops'/);
  // A plain title in this layout would drop the ending from the set pages under it.
  assert.doesNotMatch(read('src/app/sets/layout.tsx'), /title:/);
});
