'use client';

// Phone Back (button or edge swipe) closes what is open instead of leaving the page.
//
// Every open layer (a sheet, the ⋯ menu, the home demo) owns one history entry for the SAME
// url. `sheetDepth` in history.state says how many layers an entry stands for, and sync()
// makes the browser's number match ours. One sync runs after each batch of React effects, so
// a sheet that opens another sheet, and StrictMode's mount/unmount/mount, end with the right
// number and no Back in between.
//
// - The entry copies history.state: Next.js keeps its router tree there, and reloads the page
//   on Back to an entry without it. With it, Back to the same url keeps everything mounted.
// - An entry left behind (a reload with a sheet open, a link followed from inside a sheet, then
//   Back; the browser's Forward) has no open layer, so sync() steps back over it.
import { useEffect, useRef } from 'react';

const KEY = 'sheetDepth';
interface Layer {
  readonly close: () => void;
}

const layers: Layer[] = [];
let users = 0;
let queued = false;
/** history.go() is asynchronous: true until its popstate arrives. */
let stepping = false;

function depth(): number {
  const n = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return typeof n === 'number' ? n : 0;
}

function sync(): void {
  queued = false;
  if (typeof window === 'undefined' || stepping) return;
  const have = depth();
  if (have > layers.length) {
    stepping = true;
    window.history.go(layers.length - have);
    return;
  }
  // The page can scroll behind a half-height sheet; closing it must not jump back to where the
  // page was when it opened. Set before the push, so the page's own entry has it too.
  const scroll = layers.length > 0 ? 'manual' : 'auto';
  if (window.history.scrollRestoration !== scroll) window.history.scrollRestoration = scroll;
  for (let n = have + 1; n <= layers.length; n++) {
    window.history.pushState({ ...(window.history.state as object | null), [KEY]: n }, '');
  }
}

function queueSync(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(sync);
}

function onPopState(): void {
  if (stepping) stepping = false;
  else while (layers.length > depth()) layers.pop()?.close();
  // After the browser has put the scroll back (or, in manual, left it alone).
  setTimeout(queueSync, 0);
}

/** A step cut short by a link to another page never gets its popstate; the page can still come
 *  back whole from the browser's back/forward cache. */
function onPageShow(): void {
  stepping = false;
  queueSync();
}

/** While `open`, the browser's Back calls `onClose` and the page stays. */
export function useBackToClose(open: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (users++ === 0) {
      stepping = false;
      window.addEventListener('popstate', onPopState);
      window.addEventListener('pageshow', onPageShow);
    }
    queueSync();
    return () => {
      if (--users > 0) return;
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const layer: Layer = { close: () => close.current() };
    layers.push(layer);
    queueSync();
    return () => {
      const i = layers.indexOf(layer);
      if (i !== -1) layers.splice(i, 1);
      queueSync();
    };
  }, [open]);
}
