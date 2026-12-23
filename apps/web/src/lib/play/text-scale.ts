'use client';

// How much bigger the browser draws text than the page asked for (1 = as asked, 2 = 200 %).
// A phone's or a browser's text-size setting enlarges letters only: px boxes and media queries do
// not change, so a layout sized for normal text has to be told. The player draws one hidden
// letter and measures it. Up to 1.15 counts as 1, so ordinary rounding changes nothing.
import { useCallback, useEffect, useState } from 'react';

const PROBE_PX = 20;
const LARGE_TEXT_FROM = 1.15;
const MAX_SCALE = 3;

/** The scale from the letter's drawn height. */
function textScaleOf(drawnPx: number): number {
  const s = drawnPx / PROBE_PX;
  return Number.isFinite(s) && s > LARGE_TEXT_FROM ? Math.min(MAX_SCALE, s) : 1;
}

/** [scale, ref for the hidden letter]. Follows a change made while the page is open. */
export function useTextScale(): [number, (el: HTMLElement | null) => void] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    if (!el) return undefined;
    const read = () => setScale(textScaleOf(el.offsetHeight));
    read();
    if (typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [scale, useCallback((e: HTMLElement | null) => setEl(e), [])];
}
