'use client';

// The full-screen layer a demo song opens in: from the home page (HomeDemo.tsx) and from the page of a
// song that is still being made (components/play/WaitDemo.tsx, with a bar above the player). Loaded only on the
// Play tap (next/dynamic), so the home page carries none of the player's code until then.
//
// It is portalled to <body> so the player's own <main> is not nested inside the page's,
// and while it is open everything else on the page is `inert` and aria-hidden: one main
// landmark, one tab order, no scrolling the page behind the player.
//
// 29B round 2 A-Q6: a link inside the layer to the page it is open over (a link to / over the home page;
// the demo's error screen used to offer "Start a new song", now a "Back to home" button since QA round 3)
// closes the layer instead: following it would change nothing, and the layer would stay up with no way
// out but Back.
//
// QA round 3 F2 (29C): Escape closes the layer, as its back arrow does. Heard on window, so after every
// handler on the document: an open menu, sheet or start card inside the player uses the key first
// (each calls preventDefault), and a modal sheet open anywhere keeps it. A held key (auto-repeat)
// never closes the layer after closing a menu.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import JobView from '@/app/jobs/[id]/JobView';
import type { DemoLayerProps } from './demo-loader';
import styles from './DemoPlayerLayer.module.css';

export default function DemoPlayerLayer({ jobId, onClose, signedIn = false, backLabel, bar }: DemoLayerProps) {
  const hasBar = bar !== undefined;
  const [host, setHost] = useState<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const el = document.createElement('div');
    el.className = hasBar ? `${styles.layer} ${styles.withBar}` : styles.layer;
    el.setAttribute('data-testid', 'home-demo-layer');
    document.body.appendChild(el);
    // Native, on the layer itself: it runs before React's handlers (next/link's among them, which
    // leaves a click whose default is already prevented alone).
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!(a instanceof HTMLAnchorElement) || (a.target && a.target !== '_self')) return;
      const to = new URL(a.href, location.href);
      if (to.origin !== location.origin || to.pathname !== location.pathname || (to.search !== '' && to.search !== location.search) || (to.hash !== '' && to.hash !== location.hash)) return;
      e.preventDefault();
      closeRef.current();
    };
    el.addEventListener('click', onClick);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    const others = Array.from(document.body.children).filter((c) => c !== el) as HTMLElement[];
    const prior = others.map((c) => [c.hasAttribute('inert'), c.getAttribute('aria-hidden')] as const);
    for (const c of others) {
      c.setAttribute('inert', '');
      c.setAttribute('aria-hidden', 'true');
    }
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    setHost(el);
    return () => {
      others.forEach((c, i) => {
        const [wasInert, hidden] = prior[i];
        if (!wasInert) c.removeAttribute('inert');
        if (hidden === null) c.removeAttribute('aria-hidden');
        else c.setAttribute('aria-hidden', hidden);
      });
      document.body.style.overflow = overflow;
      el.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
      el.remove();
    };
  }, [hasBar]);

  if (!host) return null;
  return createPortal(
    <>
      {hasBar ? <div className={styles.bar}>{bar}</div> : null}
      <JobView id={jobId} signedIn={signedIn} onBack={onClose} backLabel={backLabel} demo />
    </>,
    host,
  );
}
