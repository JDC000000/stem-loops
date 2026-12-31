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
// - RULE: never navigate (router.push, router.replace, window.location) in the handler that
//   closes a layer. The step back that follows a close takes a few ms and would undo or cancel
//   the navigation. Navigate with the layer left open: its entry is stepped over later. Where a
//   layer may close at the same time all the same, go through leaveInApp().
import { useEffect, useRef } from 'react';

const KEY = 'sheetDepth';
interface Layer {
  readonly close: () => void;
}

const layers: Layer[] = [];
let queued = false;
/** Components on the page that use the hook. The listeners stay while there is one, open or
 *  not: a reload's step, and Forward to a closed layer's entry, happen with no layer open. They
 *  also stay for a step still under way when the last one goes, so its popstate is heard. */
let users = 0;
/** history.go() is asynchronous: until its popstate arrives (a few ms), the step under way is
 *  ours. It has an end time because a cancelled step gets no popstate, and Back must work after. */
let stepUntil = 0;
const STEP_MS = 500;
const stepping = () => Date.now() < stepUntil;

/** Navigations of leaveInApp() that are not over: no step and no new entry until then. */
let leaving = 0;

let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('popstate', onPopState);
  window.addEventListener('pageshow', onPageShow);
}
function unlisten(): void {
  if (users > 0 || stepping()) return;
  listening = false;
  window.removeEventListener('popstate', onPopState);
  window.removeEventListener('pageshow', onPageShow);
}

function depth(): number {
  const n = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return typeof n === 'number' ? n : 0;
}

/** The mark of the current entry, for a caller that replaces the entry's state while a layer may be
 *  closing: without it the entry could no longer be stepped back over. */
export function layerMark(): Record<string, number> {
  return depth() > 0 ? { [KEY]: depth() } : {};
}

function sync(): void {
  queued = false;
  if (typeof window === 'undefined' || leaving > 0 || stepping()) return;
  const have = depth();
  if (have > layers.length) {
    stepUntil = Date.now() + STEP_MS;
    listen(); // the last user may just have gone: this step's popstate must be heard all the same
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
  const own = stepping();
  stepUntil = 0;
  unlisten();
  if (!own) while (layers.length > depth()) layers.pop()?.close();
  // After the browser has put the scroll back (or, in manual, left it alone).
  setTimeout(queueSync, 0);
}

/** A step cut short by a link to another page never gets its popstate; the page can still come
 *  back whole from the browser's back/forward cache. An ordinary load fires pageshow too, while
 *  our step may be under way: a second step then would leave the page. */
function onPageShow(e: PageTransitionEvent): void {
  if (!e.persisted) return;
  stepUntil = 0;
  queueSync();
}

/** An in-app navigation from a page whose layers may open or close meanwhile: `go` runs once a
 *  step under way is over, and no other step can undo it. An entry left behind is stepped over
 *  later. Call the returned function when the page has changed, or to take the navigation back. */
export function leaveInApp(go: () => void): () => void {
  leaving++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    if (stepping()) timer = setTimeout(run, 10);
    else go();
  };
  run();
  let over = false;
  return () => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    leaving--;
    queueSync();
  };
}

/** While `open`, the browser's Back calls `onClose` and the page stays. */
export function useBackToClose(open: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    users++;
    listen();
    queueSync();
    return () => {
      users--;
      unlisten();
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
