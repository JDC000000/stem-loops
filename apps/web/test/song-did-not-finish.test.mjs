// One name, one place and one colour for a song that did not finish: library, set lists, Download loops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stateChip } from '../src/lib/library.ts';
import { itemStateLabel } from '../src/lib/set-lists.ts';
import { DID_NOT_FINISH } from '../src/lib/song-state.ts';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('"Didn’t finish" is the one name', () => {
  assert.equal(DID_NOT_FINISH, 'Didn’t finish');
  assert.equal(stateChip('failed'), DID_NOT_FINISH);
  assert.equal(itemStateLabel('failed'), DID_NOT_FINISH);
  assert.match(read('src/app/loops/LoopsView.tsx'), /failed: DID_NOT_FINISH,/);
});

test('it stands on its own line in the failed colour, 14px, on all three', () => {
  const library = read('src/styles/stem-color.css').match(/\.jp-chip\[data-state="failed"\] \{([^}]*)\}/)[1];
  assert.match(library, /flex: 0 0 100%;.*border: 0;.*color: var\(--status-failed\); font-size: 14px;/);
  const sets = read('src/components/setlists/SetLists.module.css');
  assert.match(sets, /\.surface \.rowMeta \{ font-size: 14px;/);
  assert.match(sets, /\.surface \.rowMeta\[data-state='failed'\] \{ color: var\(--status-failed\); \}/);
  const loops = read('src/styles/loops-page.css');
  assert.match(loops, /\.lp-song\[data-state='failed'\] \.lp-song-state \{ justify-content: flex-start; color: var\(--status-failed\); font-size: 14px;/);
  assert.match(loops, /\.lp-song\[data-state='failed'\] \{\s*grid-template-areas:\s*'title title chev'\s*'meta meta chev'\s*'state state chev';/);
});
