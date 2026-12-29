// The browser tab says which song or set is open. The server sends the page's plain title ("Play
// along · stem-loops"), because it does not read the song; the name takes its place once the page has it.
import { useEffect } from 'react';

/** The end of every page title: the root layout's title template. */
export const TITLE_END = ' · stem-loops';

export function usePageTitle(name: string | null | undefined): void {
  useEffect(() => {
    if (!name) return undefined;
    const before = document.title;
    const mine = `${name}${TITLE_END}`;
    document.title = mine;
    // Put back only what this page wrote: the next page may already have set its own.
    return () => {
      if (document.title === mine) document.title = before;
    };
  }, [name]);
}
