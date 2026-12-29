// The browser tab says which song or set is open. The server sends the page's plain title ("Play
// along · stem-loops"), because it does not read the song; the name takes its place once the page has it.
//
// The <title> element is Next's. On a move inside the app Next takes it out and puts the next page's in
// a moment later, so the name is written only into an element that is there, never by `document.title =`
// (with none there the browser adds one of its own, and Next's then stands in front of it), and written
// again when Next's arrives. A visit takes one to three writes. Something else that keeps a title of its
// own (a browser add-on that names tabs) would answer every write with one, for ever: after MOST_WRITES
// this side stops.
import { useEffect } from 'react';

/** The end of every page title: the root layout's title template. */
export const TITLE_END = ' · stem-loops';

const MOST_WRITES = 20;

export function usePageTitle(name: string | null | undefined): void {
  useEffect(() => {
    if (!name) return undefined;
    const mine = `${name}${TITLE_END}`;
    let plain: string | null = null;
    let writes = 0;
    const watch = new MutationObserver(() => write());
    const write = () => {
      const title = document.head.querySelector('title');
      if (!title || title.textContent === mine) return;
      writes += 1;
      if (writes > MOST_WRITES) {
        watch.disconnect();
        return;
      }
      plain = title.textContent;
      title.textContent = mine;
    };
    write();
    watch.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => {
      watch.disconnect();
      const title = document.head.querySelector('title');
      if (title && plain !== null && title.textContent === mine) title.textContent = plain;
    };
  }, [name]);
}
