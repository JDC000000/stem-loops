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
// - router.push right after a close is safe (see onPopState). A full page load is not: the step
//   back can cancel it, so do not close a layer in the handler that sets window.location.
import { useEffect, useRef } from 'react';

const KEY = 'sheetDepth';
interface Layer {
  readonly close: () => void;
}

const layers: Layer[] = [];
let queued = false;
/** history.go() is asynchronous: our own step, until its popstate arrives. `until` because that
 *  popstate can stay away (the step was cancelled), and Back must not stay broken after it. */
let step: { until: number; pushed?: { state: unknown; url: string } } | null = null;
const STEP_MS = 1000;
let watched: Window | null = null;

function depth(): number {
  const n = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return typeof n === 'number' ? n : 0;
}

function sync(): void {
  queued = false;
  if (typeof window === 'undefined' || (step && Date.now() < step.until)) return;
  const have = depth();
  if (have > layers.length) {
    step = { until: Date.now() + STEP_MS };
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

function onPopState(e: PopStateEvent): void {
  const own = step && Date.now() < step.until ? step : null;
  step = null;
  if (!own) {
    while (layers.length > depth()) layers.pop()?.close();
  } else if (own.pushed) {
    // A new page was pushed between go() and now, and the step has gone back from it. Push it
    // again; Next.js does not hear of the step and keeps showing the new page.
    e.stopImmediatePropagation();
    window.history.pushState(own.pushed.state, '', own.pushed.url);
  }
  // After the browser has put the scroll back (or, in manual, left it alone).
  setTimeout(queueSync, 0);
}

/** A step cut short by a link to another page never gets its popstate; the page can still come
 *  back whole from the browser's back/forward cache. An ordinary load fires pageshow too, while
 *  our step may be under way: a second step then would leave the page. */
function onPageShow(e: PageTransitionEvent): void {
  if (!e.persisted) return;
  step = null;
  queueSync();
}

/** Once per page load, and kept: a step can land after the page that sent it is gone. */
function watch(): void {
  if (watched === window) return;
  watched = window;
  // Capture: before Next.js's own popstate listener.
  window.addEventListener('popstate', onPopState, true);
  window.addEventListener('pageshow', onPageShow);
  const push = window.history.pushState;
  window.history.pushState = function (...args) {
    push.apply(window.history, args);
    if (step) step.pushed = { state: window.history.state, url: window.location.href };
  };
}

/** While `open`, the browser's Back calls `onClose` and the page stays. */
export function useBackToClose(open: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    watch();
    queueSync();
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
