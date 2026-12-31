// components/library/SongRemoval.tsx for the suites that compile LoopsView by hand: the real
// component from the module graph, as the URL their import rewrite needs.
import { buildModuleGraph } from './module-graph.mjs';

const graph = buildModuleGraph({ name: 'song-removal', entries: ['components/library/SongRemoval.tsx', 'lib/library.ts', 'lib/ui/back-to-close.ts'] });
export const songRemovalUrl = graph.url('components/library/SongRemoval.tsx');
/** Rewrites LoopsView's list imports. */
export const mapSongRemoval = (js) =>
  js
    .replace(/from ['"]@\/components\/library\/SongRemoval['"]/g, `from '${songRemovalUrl}'`)
    .replace(/from ['"]@\/lib\/ui\/back-to-close['"]/g, `from '${graph.url('lib/ui/back-to-close.ts')}'`)
    .replace(/from ['"]@\/lib\/library['"]/g, `from '${graph.url('lib/library.ts')}'`);
