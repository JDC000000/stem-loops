'use client';

// /sets/[id] — one set list (#322; Phase B, B2). The Demo set (`demo`) is read-only and works
// signed out; an account's own list can be renamed, reordered (Move up / Move down, 44px and
// keyboard-operable buttons, AC 8), have songs taken out, and be deleted (confirm, and the
// plain sentence that deleting a list never deletes songs, AC 3).
//
// Each playable row opens the player with ?set=<id>, which is what shows "Next song ›".
// Drag to reorder (B2 follow-up): each row of an account's own list also has a drag handle.
// Pointer events only (mouse, touch and pen alike; no library). The handle captures the pointer
// and has `touch-action: none`, so a drag on a phone moves the song and never scrolls the page.
// While dragging, the row shows the selected style (#222 + 2px #fff) and a 2px #fff line marks
// where it will land; on release the whole new order goes in ONE request, the same PUT the Move
// buttons send. The Move buttons stay: they are the keyboard path, so the handle is
// pointer-only and hidden from assistive tech. Reduced motion: the row does not follow the
// pointer; only the landing line and the final order change. A drag ends without a change on
// pointercancel, on lostpointercapture (capture taken away before the release) and on Escape
// (review R1, S4); the row goes back to its place and nothing is sent.
//
// Auto-scroll (#343): while dragging, a pointer within EDGE_ZONE_PX of the top or bottom of the
// viewport scrolls the page (a rAF loop, faster the deeper into the zone), so a list taller
// than a phone screen can be reordered end to end in one drag. Reduced motion: no animated
// scroll; the page jumps a fixed step while the pointer stays over an edge. Any page scroll
// mid-drag (auto-scroll or a mouse wheel) is counted in the row's offset (dragDelta), so the
// row stays under the pointer and the landing line matches where it will save. The loop stops
// on drop, cancel (pointercancel, lostpointercapture, Escape) and unmount.
// Polish (#355): auto-scroll waits until the pointer has moved AUTOSCROLL_ARM_PX from where the
// drag began (a drag that starts in an edge zone does not scroll at once); the speed is px per
// second from the rAF timestamps (dt clamped), so 60Hz and 120Hz scroll alike; a scrollBy that
// throws falls back to the plain scrollBy(x, y) form, so the loop never silently dies; and the
// bottom zone sits above the iOS home-indicator safe area (env(safe-area-inset-bottom)). The root layout opts in with viewport-fit=cover (#360), so that
// inset is real on iOS, and the page body pads by it too.
//
// Edit mode (design audit #7, 2026-11-30): a set list is read on stage far more often than it is
// edited, so by default a row shows only its number, title and status. "Edit" (an account's own
// list with at least one song) switches every row to the drag handle and ↑ ↓ × buttons; "Done"
// switches back. It is one button whose text changes, so focus stays on it both ways; a hidden
// polite line says which mode the list is in, and the button's aria-controls names the list.
// ↑/↓ stay the keyboard and assistive-tech path to reorder, inside Edit mode. In Edit mode a title
// is plain text, not a link, so a stray tap cannot leave the page mid-edit. Leaving Edit mode
// cancels a drag in progress. The Demo set has no Edit.
//
// Take out + Undo (review R1 of #611): × does not delete at once. The row turns in place into
// "Removed “<title>”." with an Undo button where the × was, and focus moves to Undo, so a second
// Enter or a second tap on the same spot never reaches another song's × (the list does not shift
// under the finger). The DELETE is sent when UNDO_MS passes, or at once when another song is
// taken out, a song is moved or dragged, Done is chosen, or the page goes away or is hidden
// (keepalive; iPhone may kill a hidden tab without pagehide, #798). Undo
// puts the song back in its place with no request at all, because nothing was deleted yet; this
// also works for an expired or unavailable song, which has no job the add API could re-add.
// Only one take-out is pending or in flight at a time; a repeat on the same × is ignored, and
// the second click of a double click or double tap does not count as Undo (nor does a pointer
// tap on Undo within UNDO_REPEAT_GUARD_MS of its ×, where Safari reports detail 1, #798). Once a take-out is
// sent (page going away included) its row is gone, no Undo is offered for it and the status line
// says it was taken out; a page restored from the back/forward cache, or shown again after a hide
// that sent one, reloads the list once that DELETE has settled (a refusal says so). An ignored
// early tap on Undo says "Tap Undo again …". While a DELETE is in flight, ↑ ↓, drag and × wait.
//
// A row whose song cannot play says why: "Audio expired" (a link: paste it again and the row
// plays the new one), "Unavailable" (an upload or a demo song that is gone), "Processing".
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Sheet } from '@/components/play/Sheet';
import { buttonBase, fieldStyle, primaryButton } from '@/lib/ui/form-styles';
import {
  DELETE_COPY_NOTE,
  DELETE_LIST_NOTE,
  DELETE_MAYBE_SHARED_NOTE,
  DELETE_SHARED_NOTE,
  DEMO_SET_ID,
  autoScrollStep,
  checkSetListName,
  dragDelta,
  dropIndex,
  autoScrollArmed,
  edgeScrollSpeed,
  itemStateLabel,
  parsePx,
  splitWholePx,
  moveItem,
  reorderItem,
  playHref,
  type SetListDetail,
  type SetListItem,
} from '@/lib/set-lists';
import { deleteCopyNote, shareCopyNote } from '@/lib/demo-sets';
import { SHARE_COPY_NOTE } from '@/lib/set-share';
import { songName } from '@/lib/song-title';
import { ShareSet } from './ShareSet';
import { BandmateSet } from '@/components/set-share/BandmateSet';
import { readPart } from '@/lib/play/presets';
import { CHART_NOW_CHIP } from '@/components/set-share/set-share-ui';
import styles from './SetLists.module.css';
import { PlayIcon, kit } from '@/components/ui/PageKit';

type State =
  | { kind: 'loading' }
  | { kind: 'ok'; list: SetListDetail }
  | { kind: 'not_found' }
  | { kind: 'signed_out' }
  | { kind: 'rate_limited'; message: string }
  | { kind: 'error' };

/** A drag in progress: which row, where it would land, how far it has moved (px). */
type Drag = { from: number; to: number; dy: number; reduced: boolean };

const prefersReducedMotion = (): boolean => {
  try {
    return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

/** The page's vertical scroll (0 where there is no window). */
const pageScrollY = (): number => globalThis.window?.scrollY ?? 0;

/** True when the pointer is outside both edge zones (full-speed probe; reduced-motion reset). */
const edgeIdle = (clientY: number, viewportH: number, insetBottom: number): boolean =>
  edgeScrollSpeed(clientY, viewportH, undefined, undefined, insetBottom) === 0;

/**
 * The bottom safe-area inset (px): env(safe-area-inset-bottom) resolved by a hidden probe,
 * since a custom property holding env() is not resolved by every engine. 0 when unknown.
 */
const safeAreaBottomPx = (): number => {
  const doc = globalThis.document;
  const win = globalThis.window;
  if (!doc?.body || !win?.getComputedStyle) return 0;
  let probe: HTMLElement | null = null;
  try {
    probe = doc.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.setAttribute('data-safe-area-probe', '');
    probe.style.cssText =
      'position:fixed;left:0;bottom:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-bottom:env(safe-area-inset-bottom, 0px)';
    doc.body.appendChild(probe);
    return parsePx(win.getComputedStyle(probe).paddingBottom);
  } catch {
    return 0;
  } finally {
    probe?.remove();
  }
};

/** Scroll the page by `top` px at once. Never throws: an engine that rejects the options form
 *  (or 'instant') gets the plain scrollBy(x, y) form (#355 F3). */
const scrollPageBy = (win: Window, top: number): void => {
  try {
    win.scrollBy({ top, left: 0, behavior: 'instant' as ScrollBehavior });
  } catch {
    try {
      win.scrollBy(0, top);
    } catch {
      // Nothing more to try; the loop keeps running and the row still follows any scroll.
    }
  }
};

/** How long Undo is offered after × before the DELETE is sent. */
export const UNDO_MS = 6000;

/** After Undo, a second × press on the same song within this window (ms) is the tail of a double tap, not a take-out.
 *  A time window, not a tap size: the tap-size floor lives only in components/tapTarget.ts (QA-73). */
export const UNDO_REPEAT_GUARD_MS = 500;

/** Run `fn` after `ms`; returns a cancel. The default is setTimeout (tests capture the delay). */
export type Schedule = (fn: () => void, ms: number) => () => void;
const timeoutSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export interface SetListViewProps {
  readonly id: string;
  /** Injectable timer for the Undo window (default: setTimeout). */
  readonly schedule?: Schedule;
}

export function SetListView({ id, schedule = timeoutSchedule }: SetListViewProps) {
  const isDemo = id === DEMO_SET_ID;
  const api = isDemo ? '/api/set-lists/demo' : `/api/set-lists/${encodeURIComponent(id)}`;
  const [state, setState] = useState<State>({ kind: 'loading' });
  // A bandmate's copy opens on its own view (29C S5); "Edit this set" shows the usual controls.
  const [editCopy, setEditCopy] = useState(false);
  const [backFromEdit, setBackFromEdit] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  /** Is this list's share link on? Null until ShareSet knows (or when it could not find out). */
  const [linkOn, setLinkOn] = useState<boolean | null>(null);
  const [rename, setRename] = useState(false);
  const [name, setName] = useState('');
  // Busy is tracked per operation, never in one shared flag: a rename that finishes while a song
  // DELETE is in flight must not re-enable the DELETE's guards (review R3 of #611, P2). Song
  // writes (order PUT, take-out DELETE) are counted; rename and delete-list have their own.
  const [songOps, setSongOps] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const busy = songOps > 0; // a song write is in flight: ↑ ↓ × and drag wait
  const [formError, setFormError] = useState<string | null>(null);
  // Jon 2026-12-23: Share and Delete are also at the top of a long set. The delete sheet gives
  // focus back to whichever Delete opened it; the top Share works the panel at the bottom.
  const topDelete = useRef<HTMLButtonElement | null>(null);
  const deleteFrom = useRef<'top' | 'bottom'>('bottom');
  const sharePanel = useRef<HTMLDivElement | null>(null);
  const deleteButton = useRef<HTMLButtonElement | null>(null);
  const renameButton = useRef<HTMLButtonElement | null>(null);
  const editButton = useRef<HTMLButtonElement | null>(null);
  // "Edit this set" on a bandmate's copy swaps the whole view: focus goes to the set's name,
  // so a keyboard or screen reader user lands at the top of the controls, not on <body>.
  const setTitle = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (editCopy) setTitle.current?.focus();
  }, [editCopy]);
  /** Edit mode: reorder and remove controls are shown only while true (design audit #7). */
  const [editing, setEditing] = useState(false);
  /** What the hidden polite line says about the mode ('' until the first switch). */
  const [modeLine, setModeLine] = useState('');
  /** The song taken out but not yet deleted (Undo is offered in its row). */
  const [pendingId, setPendingId] = useState<string | null>(null);
  /** `at`: when × was tapped (Date.now), for the double-tap guard on Undo (#798). */
  const pendingRef = useRef<{ item: SetListItem; cancel: () => void; at: number } | null>(null);
  /** True from × until the take-out is pending: a repeat in the same tick is ignored. */
  const removingRef = useRef(false);
  /** Where focus goes after the next render: Undo, a song's ×, or the Edit/Done button. */
  const focusNext = useRef<{ kind: 'undo' } | { kind: 'remove'; item: string } | { kind: 'edit' } | null>(null);
  /** The list as last rendered or as a take-out just left it (async paths read this, not a closure). */
  const latest = useRef<SetListDetail | null>(null);
  /** After a move, focus stays on the same song's button in its new place. */
  const refocus = useRef<{ item: string; dir: 'up' | 'down' } | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** Measured when a drag starts; the row centres stay fixed for the whole drag. */
  const dragInfo = useRef<{
    pointerId: number;
    startY: number;
    startScrollY: number;
    /** The pointer's latest clientY: auto-scroll and page scroll re-place the row from it. */
    lastY: number;
    /** True once the pointer has moved AUTOSCROLL_ARM_PX: only then may edge auto-scroll run. */
    armed: boolean;
    /** Bottom safe-area inset (px), read when the drag starts. */
    insetBottom: number;
    mids: number[];
    handle: HTMLElement;
  } | null>(null);

  /** End a drag with no change: nothing is sent, the row goes back. Safe to call twice. */
  const cancelDrag = useCallback(() => {
    const info = dragInfo.current;
    if (!info) return;
    dragInfo.current = null;
    setDrag(null);
    try {
      if (info.handle.hasPointerCapture?.(info.pointerId)) info.handle.releasePointerCapture(info.pointerId);
    } catch {
      // Already released.
    }
  }, []);

  /** Re-place the dragged row from the latest pointer position and page scroll. */
  const syncDrag = useCallback(() => {
    const info = dragInfo.current;
    if (!info) return;
    const dy = dragDelta(info.lastY, info.startY, pageScrollY(), info.startScrollY);
    setDrag((d) => {
      if (!d) return d;
      const to = dropIndex(info.mids, d.from, info.mids[d.from] + dy);
      return to === d.to && dy === d.dy ? d : { ...d, to, dy };
    });
  }, []);

  // Escape cancels a drag in progress (mouse or touch).
  const dragging = drag !== null;
  const dragReduced = drag?.reduced ?? false;
  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      cancelDrag();
    };
    const win = globalThis.window;
    win?.addEventListener('keydown', onKey);
    return () => win?.removeEventListener('keydown', onKey);
  }, [dragging, cancelDrag]);

  // Auto-scroll near the viewport edges while dragging (#343), and follow any page scroll
  // (wheel or auto) so the row stays under the pointer. Stops on drop, cancel and unmount.
  useEffect(() => {
    if (!dragging) return;
    const win = globalThis.window;
    if (!win) return;
    let frame: number | null = null;
    let lastJumpAt: number | null = null;
    let lastFrameAt: number | null = null;
    let carry = 0;
    const tick = (now: number) => {
      frame = null;
      const info = dragInfo.current;
      if (!info) return;
      const step = autoScrollStep({
        clientY: info.lastY,
        viewportH: win.innerHeight,
        reduced: dragReduced,
        now,
        lastJumpAt,
        lastFrameAt,
        insetBottom: info.insetBottom,
        armed: info.armed,
      });
      lastFrameAt = now;
      if (step !== 0) {
        if (dragReduced) lastJumpAt = now;
        const { px, carry: rest } = splitWholePx(carry + step);
        carry = rest;
        if (px !== 0) {
          scrollPageBy(win, px);
          syncDrag();
        }
      } else if (edgeIdle(info.lastY, win.innerHeight, info.insetBottom)) {
        lastJumpAt = null; // left the edge: the next visit jumps at once
        carry = 0;
      }
      frame = win.requestAnimationFrame?.(tick) ?? null;
    };
    frame = win.requestAnimationFrame?.(tick) ?? null;
    win.addEventListener('scroll', syncDrag, { passive: true });
    return () => {
      if (frame !== null) win.cancelAnimationFrame?.(frame);
      win.removeEventListener('scroll', syncDrag);
    };
  }, [dragging, dragReduced, syncDrag]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetch(api, { cache: 'no-store', signal });
        if (res.status === 401) return setState({ kind: 'signed_out' });
        if (res.status === 404) return setState({ kind: 'not_found' });
        if (res.status === 429) {
          const b = (await res.json().catch(() => ({}))) as { message?: string };
          return setState({ kind: 'rate_limited', message: b.message ?? 'Too many requests. Wait a minute and try again.' });
        }
        if (!res.ok) return setState({ kind: 'error' });
        const body = (await res.json()) as { list: SetListDetail };
        setState({ kind: 'ok', list: body.list });
      } catch {
        if (!signal?.aborted) setState({ kind: 'error' });
      }
    },
    [api],
  );
  /**
   * Read a bandmate's copy again after "Add songs", without ever taking the page away: if it fails, the
   * set stays as it was, without the offer. from_share is kept, as a copy whose shared set is gone can
   * read as an ordinary set, and that view would drop what the page is saying.
   */
  const rereadCopy = async () => {
    let next: SetListDetail | undefined;
    try {
      const res = await fetch(api, { cache: 'no-store' });
      if (res.ok) next = ((await res.json()) as { list?: SetListDetail }).list;
    } catch {
      /* no answer */
    }
    setState((s) => {
      if (next) return { kind: 'ok', list: { ...next, from_share: true } };
      return s.kind === 'ok' ? { kind: 'ok', list: { ...s.list, new_from_owner: undefined } } : s;
    });
  };

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  useEffect(() => {
    const doc = globalThis.document;
    const f = focusNext.current;
    if (f) {
      focusNext.current = null;
      const el =
        f.kind === 'undo'
          ? doc?.querySelector<HTMLButtonElement>('[data-testid="set-undo"]')
          : f.kind === 'remove'
            ? doc?.querySelector<HTMLButtonElement>(`[data-item="${f.item}"] [data-remove]`)
            : null;
      (el ?? editButton.current)?.focus();
    }
    const r = refocus.current;
    if (!r) return;
    refocus.current = null;
    const el =
      doc?.querySelector<HTMLButtonElement>(`[data-item="${r.item}"] [data-move="${r.dir}"]:not(:disabled)`) ??
      doc?.querySelector<HTMLButtonElement>(`[data-item="${r.item}"] [data-move]:not(:disabled)`);
    el?.focus();
  });

  const list = state.kind === 'ok' ? state.list : null;
  latest.current = list;
  const editable = !!list && !list.is_demo;
  const itemCount = list?.items.length ?? 0;

  const toggleEditing = async () => {
    cancelDrag();
    const next = !editing;
    // A bandmate's copy came here from its own view by "Edit this set": Done goes back there, with
    // focus on the set's name. A take-out that fails keeps this view, where its message shows.
    if (!next && latest.current?.from_share === true) {
      // One already on its way (a second tap on Done, or the Undo time ran out) is waited for too.
      const sent = pendingRef.current ? commitRemoval() : sendingRef.current;
      if (sent && !(await sent)) return;
      setEditing(false);
      setBackFromEdit(true);
      setEditCopy(false);
      return;
    }
    // A pending take-out goes now; commitRemoval drops the row synchronously (before its await),
    // so `latest` already holds the list without it.
    if (pendingRef.current) void commitRemoval();
    setEditing(next);
    setModeLine(next ? 'Editing. Move songs or take them out, then choose Done.' : 'Done editing.');
    // Leaving Edit mode on a list that is (now) empty hides the button: keep focus on the page's
    // next control. Read the count after the commit, not the render's itemCount (review R2 of #611:
    // Done on a one-song list with a take-out pending left focus on <body>).
    if (!next && (latest.current?.items.length ?? 0) === 0) renameButton.current?.focus();
  };

  const write = async (url: string, method: string, body?: unknown, keepalive = false): Promise<Response | null> => {
    try {
      return await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(keepalive ? { keepalive: true } : {}),
      });
    } catch {
      setNotice('We could not reach stem-loops. Check your connection and try again.');
      return null;
    }
  };

  /** Send a whole new order (Move buttons and drag alike: one atomic PUT). */
  const saveOrder = async (current: SetListDetail, order: SetListItem[], done: string) => {
    // Optimistic: the list moves at once; a refusal reloads it as the server has it.
    setState({ kind: 'ok', list: { ...current, items: order.map((it, position) => ({ ...it, position })) } });
    setSongOps((n) => n + 1);
    const res = await write(`${api}/songs`, 'PUT', { order: order.map((it) => it.item_id) });
    setSongOps((n) => n - 1);
    if (!res?.ok) {
      const b = (await res?.json().catch(() => ({}))) as { message?: string } | undefined;
      if (res) setNotice(b?.message ?? 'We could not move that song. Please try again.');
      await load();
    } else {
      setNotice(done);
    }
  };

  /**
   * Send the pending take-out now (the row goes at once). `away`: the page is going, so the
   * DELETE is sent with keepalive and nothing else is done. Returns the list without the song,
   * or null when the DELETE was refused (the list is then reloaded as the server has it).
   */
  /** The latest keepalive take-out sent as the page went away or was hidden (reload waits for it). */
  const sentRef = useRef<Promise<Response | null> | null>(null);
  /** The take-out being sent now, until its answer (and the reload after a refusal) is in. */
  const sendingRef = useRef<Promise<SetListDetail | null> | null>(null);
  const commitRemoval = (away = false): Promise<SetListDetail | null> => {
    const sent = sendRemoval(away);
    if (!away) {
      sendingRef.current = sent;
      void sent.finally(() => {
        if (sendingRef.current === sent) sendingRef.current = null;
      });
    }
    return sent;
  };
  const sendRemoval = async (away: boolean): Promise<SetListDetail | null> => {
    const p = pendingRef.current;
    if (!p) return latest.current;
    pendingRef.current = null;
    p.cancel();
    const body = { item_id: p.item.item_id };
    setPendingId(null);
    const cur = latest.current;
    const next = cur ? { ...cur, items: cur.items.filter((x) => x.item_id !== p.item.item_id).map((it, position) => ({ ...it, position })) } : null;
    if (next) {
      latest.current = next;
      setState({ kind: 'ok', list: next });
    }
    if (away) {
      // Sent: the row leaves with no Undo (if the page survives, e.g. a back/forward-cache
      // restore, an Undo could not take the DELETE back; review R2 of #611). pageshow re-syncs.
      // The status line says why the Undo went (#798); a refusal replaces it when the page is
      // shown again. The request is kept so a reload on show waits for it (review of #860).
      // Undo is going away: if it has focus, focus moves to Done, as when the timer sends it
      // (review R3 of #860: it fell to <body>).
      if (globalThis.document?.activeElement?.getAttribute('data-testid') === 'set-undo') focusNext.current = { kind: 'edit' };
      setNotice(`Took ${p.item.title} out of this list. The song is still in your library.`);
      sentRef.current = write(`${api}/songs`, 'DELETE', body, true);
      return null;
    }
    setSongOps((n) => n + 1);
    const res = await write(`${api}/songs`, 'DELETE', body);
    setSongOps((n) => n - 1);
    if (res?.ok) {
      setNotice(`Took ${p.item.title} out of this list. The song is still in your library.`);
      return next;
    }
    if (res) setNotice('We could not take that song out. Please try again.');
    await load();
    return null;
  };

  // The page going away (tab closed, link followed) sends a pending take-out with keepalive, and
  // so does the page being hidden (visibilitychange): iPhone may kill a background tab without
  // ever firing pagehide (#798). Sending clears the pending take-out, so a pagehide after the
  // hide (or a second hide) sends nothing more. A page shown again after a hide that sent one
  // reloads the list, like a back/forward-cache restore.
  // A page restored from the back/forward cache (pageshow, persisted) reloads the list as the
  // server has it, so a keepalive DELETE that failed brings its song back and nothing is stale.
  const commitRef = useRef(commitRemoval);
  commitRef.current = commitRemoval;
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const win = globalThis.window;
    const doc = globalThis.document;
    let sentWhileHidden = false;
    const onHide = () => {
      if (!pendingRef.current) return false;
      void commitRef.current(true);
      return true;
    };
    // Reload only once the keepalive DELETE has settled: a GET served before it lands would bring
    // the song back on screen (review of #860). A refused one says so; the reload shows the song.
    // A bfcache restore after a hide fires both visibilitychange (visible) and pageshow
    // (persisted): both join ONE resync, so nothing reloads before the DELETE settles and the
    // list reloads once (review R2 of #860). `sentRef` is cleared only once it has settled.
    let resyncing: Promise<void> | null = null;
    const resync = (): Promise<void> => {
      resyncing ??= (async () => {
        // A take-out sent by a hide while this one waited is waited for too.
        for (let sent = sentRef.current; sent; sent = sentRef.current) {
          const res = await sent;
          if (sentRef.current === sent) sentRef.current = null;
          if (res && !res.ok) setNotice('We could not take that song out. Please try again.');
        }
        await loadRef.current();
      })().finally(() => {
        resyncing = null;
      });
      return resyncing;
    };
    const onShow = (e: Event) => {
      if ((e as PageTransitionEvent).persisted) void resync();
    };
    const onVisibility = () => {
      if (doc?.visibilityState === 'hidden') {
        if (onHide()) sentWhileHidden = true;
      } else if (sentWhileHidden) {
        sentWhileHidden = false;
        void resync();
      }
    };
    win?.addEventListener('pagehide', onHide);
    win?.addEventListener('pageshow', onShow);
    doc?.addEventListener('visibilitychange', onVisibility);
    return () => {
      win?.removeEventListener('pagehide', onHide);
      win?.removeEventListener('pageshow', onShow);
      doc?.removeEventListener('visibilitychange', onVisibility);
      onHide();
    };
  }, []);

  const move = async (itemId: string, dir: 'up' | 'down') => {
    if (!list || busy) return;
    // A pending take-out is sent first: the order PUT names every song the server has.
    const cur = pendingRef.current ? await commitRemoval() : latest.current;
    if (!cur) return;
    const i = cur.items.findIndex((x) => x.item_id === itemId);
    const j = i + (dir === 'up' ? -1 : 1);
    if (i < 0 || j < 0 || j >= cur.items.length) return; // nowhere to go (after a take-out was sent)
    const order = moveItem(cur.items, i, dir === 'up' ? -1 : 1);
    const item = cur.items[i];
    refocus.current = { item: item.item_id, dir };
    await saveOrder(cur, order, `Moved ${item.title} ${dir}.`);
  };

  const onDragStart = (i: number, e: ReactPointerEvent<HTMLSpanElement>) => {
    if (!list || busy || dragInfo.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (pendingRef.current) {
      // Send the pending take-out first; the next drag starts on the list without it.
      void commitRemoval();
      return;
    }
    e.preventDefault();
    const rows = listRef.current ? Array.from(listRef.current.querySelectorAll<HTMLElement>('[data-testid="set-item"]')) : [];
    const mids = rows.map((r) => {
      const b = r.getBoundingClientRect();
      return b.top + b.height / 2;
    });
    if (mids.length !== list.items.length) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic or already-released pointer: the drag still works while over the handle.
    }
    dragInfo.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startScrollY: pageScrollY(),
      lastY: e.clientY,
      armed: false,
      insetBottom: safeAreaBottomPx(),
      mids,
      handle: e.currentTarget,
    };
    setDrag({ from: i, to: i, dy: 0, reduced: prefersReducedMotion() });
  };

  const onDragMove = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const info = dragInfo.current;
    if (!info || e.pointerId !== info.pointerId) return;
    info.lastY = e.clientY;
    if (!info.armed && autoScrollArmed(e.clientY, info.startY)) info.armed = true;
    syncDrag();
  };

  const endDrag = (e: ReactPointerEvent<HTMLSpanElement>, commit: boolean) => {
    const info = dragInfo.current;
    if (!info || e.pointerId !== info.pointerId) return;
    if (!commit) return cancelDrag();
    dragInfo.current = null;
    const d = drag;
    setDrag(null);
    if (!d || !list) return;
    const to = dropIndex(info.mids, d.from, info.mids[d.from] + dragDelta(e.clientY, info.startY, pageScrollY(), info.startScrollY));
    if (to === d.from) return;
    const item = list.items[d.from];
    void saveOrder(list, reorderItem(list.items, d.from, to), `Moved ${item.title} to position ${to + 1}.`);
  };

  /** The song Undo just put back, and when: a second tap of a double tap on Undo lands on this song's × (P1). */
  const undoneRef = useRef<{ item: string; at: number } | null>(null);

  const remove = async (it: SetListItem, e?: React.MouseEvent<HTMLButtonElement>) => {
    if (!list || busy || removingRef.current) return;
    // The second click of a double click or double tap on Undo lands on the × that took its place:
    // it is not a new take-out (review R3 of #611, P1). Enter and Space report detail 0.
    if (e && e.detail > 1) return;
    // A pointer click (detail 1) right after Undo, on the same song, is the same tail where the
    // browser does not count the second tap. Keyboard activation (detail 0) is deliberate: allowed.
    const u = undoneRef.current;
    if (e && e.detail > 0 && u && u.item === it.item_id && Date.now() - u.at < UNDO_REPEAT_GUARD_MS) return;
    if (pendingRef.current?.item.item_id === it.item_id) return; // a repeat on the same ×
    removingRef.current = true;
    try {
      // One take-out at a time: an earlier one is sent before this one starts.
      if (pendingRef.current && !(await commitRemoval())) return;
      const cancel = schedule(() => {
        if (pendingRef.current?.item.item_id !== it.item_id) return;
        // Undo is going away: if it has focus, focus moves to Done (never to another ×).
        if (globalThis.document?.activeElement?.getAttribute('data-testid') === 'set-undo') focusNext.current = { kind: 'edit' };
        void commitRemoval();
      }, UNDO_MS);
      pendingRef.current = { item: it, cancel, at: Date.now() };
      setPendingId(it.item_id);
      setNotice(null);
      focusNext.current = { kind: 'undo' };
    } finally {
      removingRef.current = false;
    }
  };

  const undo = (e: React.MouseEvent<HTMLButtonElement>) => {
    // The second click of a double click or double tap on × lands here: it is not an Undo.
    if (e.detail > 1) return;
    const p = pendingRef.current;
    if (!p) return;
    // Where Safari reports both taps of a double tap on × as detail 1, the second lands here right
    // after the take-out: not an Undo (#798). Keyboard activation (detail 0) is deliberate: allowed.
    // The ignored tap is not silent: the status line says to tap again (review of #860).
    if (e.detail > 0 && Date.now() - p.at < UNDO_REPEAT_GUARD_MS) {
      setNotice(`Tap Undo again to put ${p.item.title} back.`);
      return;
    }
    pendingRef.current = null;
    p.cancel();
    setPendingId(null);
    setNotice(`Put ${p.item.title} back.`);
    undoneRef.current = { item: p.item.item_id, at: Date.now() };
    focusNext.current = { kind: 'remove', item: p.item.item_id };
  };

  /** The top Share: brings the share panel into view and works it, turning the link on (whose
   *  "Copy link" then takes focus) or, when it is already on, focusing "Copy link". */
  const shareFromTop = () => {
    const panel = sharePanel.current;
    if (!panel) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    panel.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    const on = panel.querySelector<HTMLButtonElement>('[data-share="share"]');
    if (on) on.click();
    else panel.querySelector<HTMLButtonElement>('[data-share="copy"]')?.focus({ preventScroll: true });
  };

  const doDelete = async () => {
    setDeleting(true);
    const res = await write(api, 'DELETE');
    setDeleting(false);
    if (res && (res.status === 204 || res.ok)) {
      globalThis.location?.assign('/sets');
      return;
    }
    setConfirm(false);
    if (res) setNotice('We could not delete that set list. Please try again.');
  };

  const doRename = async (e: React.FormEvent) => {
    e.preventDefault();
    const checked = checkSetListName(name);
    if (!checked.ok) return setFormError(checked.message);
    setRenaming(true);
    const res = await write(api, 'PATCH', { name: checked.name });
    setRenaming(false);
    if (res?.ok) {
      // Merge into the list as it is NOW, not as this render saw it: a take-out sent while the
      // PATCH was in flight must stay out (review R2 of #611).
      setState((s) => (s.kind === 'ok' ? { kind: 'ok', list: { ...s.list, name: checked.name } } : s));
      setRename(false);
      return;
    }
    const b = (await res?.json().catch(() => ({}))) as { message?: string } | undefined;
    setFormError(b?.message ?? 'We could not rename that set list. Please try again.');
  };

  if (state.kind !== 'ok' || !list) {
    return (
      <main className={styles.page} data-testid="set-view" data-state={state.kind}>
        <p className={styles.status}>
          <a className={styles.textLink} href="/sets">‹ Set lists</a>
        </p>
        {state.kind === 'loading' ? null : state.kind === 'signed_out' ? (
          <p className={styles.status}>
            <a className={styles.textLink} href={`/login?return_to=/sets/${encodeURIComponent(id)}`}>Sign in</a> to see this set list.
          </p>
        ) : state.kind === 'not_found' ? (
          <p className={styles.status}>We couldn’t find that set list.</p>
        ) : state.kind === 'rate_limited' ? (
          <p className={styles.error} role="status">
            {state.message}
          </p>
        ) : (
          <p className={styles.error} role="status">
            We could not load this set list just now. This is on our end.
          </p>
        )}
      </main>
    );
  }

  // A set joined from a bandmate's share link (29C S5): its own view, refreshed by the same load.
  if (list.from_share === true && !editCopy)
    return (
      <BandmateSet
        list={list}
        part={readPart()}
        focusTitle={backFromEdit}
        onReload={rereadCopy}
        onEdit={() => {
          setBackFromEdit(false);
          setEditCopy(true);
          setEditing(true); // straight into edit mode; Done returns to the bandmate view
        }}
      />
    );

  const firstPlayable = list.items.find((it) => it.state === 'ready' && !!it.job_id) ?? null;
  return (
    <main className={styles.page} data-testid="set-view" data-state="ok" data-demo={list.is_demo ? 'true' : 'false'}>
      {/* UI audit 12-23 (Jon: "Play at the top"): the shared header pattern (components/ui/PageKit):
          back, title, meta, then ONE action row: the lime Play first, outlined Share / Edit / Rename,
          and a quiet red "Delete list" at the far end (it still asks first). */}
      <a className={kit.back} href="/sets">‹ Set lists</a>
      <h1 className={`${kit.title} ${styles.focusTarget}`} data-testid="set-name" ref={setTitle} tabIndex={-1}>
        {list.name}
      </h1>
      <p className={kit.meta} data-testid="set-meta">
        {itemCount === 1 ? '1 song' : `${itemCount} songs`}
        {list.is_demo ? ' · Three songs to try. This set can’t be changed.' : ''}
      </p>
      {(firstPlayable && !editing) || editable ? (
        <div className={kit.actions} data-testid="set-actions">
          {firstPlayable && !editing ? (
            <a className={kit.primary} href={playHref(firstPlayable.job_id as string, list.id)} data-testid="set-play">
              <PlayIcon />
              <span className={kit.label}>Play {firstPlayable.title}</span>
            </a>
          ) : null}
          {editable && itemCount > 0 && !editing ? (
            <button type="button" className={kit.secondary} data-testid="set-share-top" onClick={shareFromTop}>
              Share
            </button>
          ) : null}
          {editable && (itemCount > 0 || editing) ? (
            <button
              ref={editButton}
              type="button"
              className={kit.secondary}
              data-testid="set-edit"
              aria-controls="set-items-list"
              onClick={toggleEditing}
            >
              {editing ? 'Done' : 'Edit'}
            </button>
          ) : null}
          {editable ? (
            <button
              ref={renameButton}
              type="button"
              className={kit.secondary}
              onClick={() => {
                setName(list.name);
                setFormError(null);
                setRename(true);
              }}
            >
              Rename
            </button>
          ) : null}
          {editable ? (
            <button
              ref={topDelete}
              type="button"
              className={kit.danger}
              data-testid="set-delete-top"
              onClick={() => {
                deleteFrom.current = 'top';
                setConfirm(true);
              }}
            >
              Delete list
            </button>
          ) : null}
        </div>
      ) : null}
      {editable ? (
        <p className={styles.srOnly} aria-live="polite" data-testid="set-mode-line">
          {modeLine}
        </p>
      ) : null}
      <p className={styles.status} role="status" aria-live="polite" data-testid="set-notice">
        {notice ?? ''}
      </p>

      {list.items.length === 0 ? (
        <>
          <p className={styles.status} data-testid="set-empty">
            No songs yet. Open a song from your <a href="/history" style={{ color: 'inherit' }}>song library</a> and choose ⋯ then “Add to set list…”.
          </p>
          {/* UI audit 12-23: the empty set's next step is a button, not only a sentence. */}
          {editable ? (
            <a className={styles.secondary} href="/history" data-testid="set-empty-library">
              Open song library
            </a>
          ) : null}
        </>
      ) : (
        <ol
          id="set-items-list"
          className={`${styles.list} ${styles.surface}`}
          data-testid="set-items"
          ref={listRef}
          data-dragging={drag ? 'true' : undefined}
          data-editing={editing ? 'true' : undefined}
        >
          {list.items.map((it, i) => {
            const dragged = drag?.from === i;
            const landing = drag && !dragged && drag.to === i ? (drag.to < drag.from ? 'before' : 'after') : undefined;
            // Edit mode exists only on an editable list (no Edit button otherwise), so `editing` implies it.
            const draggable = editing && list.items.length > 1;
            const shift = dragged && drag && !drag.reduced ? { transform: `translateY(${drag.dy}px)` } : undefined;
            if (it.item_id === pendingId) {
              return (
                <li key={it.item_id} className={styles.row} data-item={it.item_id} data-testid="set-item-removed">
                  <span className={styles.removedText} id={`removed-${it.item_id}`}>
                    Removed “{it.title}”.
                  </span>
                  <button
                    type="button"
                    className={styles.secondary}
                    data-testid="set-undo"
                    aria-describedby={`removed-${it.item_id}`}
                    onClick={undo}
                  >
                    Undo
                  </button>
                </li>
              );
            }
            // On a bandmate's copy a song with a copied chart is readable now, not broken (29C S5).
            const chartReadable = list.from_share === true && it.chart === true && it.state !== 'ready' && it.state !== 'processing';
            const label = chartReadable ? CHART_NOW_CHIP : itemStateLabel(it.state);
            const playable = it.state === 'ready' && !!it.job_id;
            const name = songName(it.title);
            const body = (
              <>
                <span className={`${styles.pos} ${draggable ? styles.posInHandle : ''}`} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={styles.rowText}>
                  <span className={`${styles.rowTitle} ${playable || chartReadable ? '' : styles.dim}`}>{name.song}</span>
                  {name.artist ? <span className={styles.rowMeta}>{name.artist}</span> : null}
                  {label ? (
                    <span className={styles.chip} data-testid="set-item-state" data-state={it.state}>
                      <span className={styles.chipText}>{label}</span>
                    </span>
                  ) : null}
                </span>
              </>
            );
            return (
              <li
                key={it.item_id}
                className={`${styles.row} ${dragged ? styles.dragging : ''}`}
                style={shift}
                data-item={it.item_id}
                data-testid="set-item"
                data-state={it.state}
                data-drop={landing}
                data-drag={dragged ? 'true' : undefined}
              >
                {draggable ? (
                  <span
                    className={styles.handle}
                    data-testid="set-drag"
                    data-pos={i + 1}
                    aria-hidden="true"
                    title="Drag to reorder"
                    onPointerDown={(e) => onDragStart(i, e)}
                    onPointerMove={onDragMove}
                    onPointerUp={(e) => endDrag(e, true)}
                    onPointerCancel={(e) => endDrag(e, false)}
                    onLostPointerCapture={(e) => {
                      if (dragInfo.current?.pointerId === e.pointerId) cancelDrag();
                    }}
                  />
                ) : null}
                {playable && !editing ? (
                  <a className={styles.rowLink} href={playHref(it.job_id as string, list.id)}>
                    {body}
                    {/* UI audit round 2: a playable row says so with a quiet play mark, not a chip. */}
                    <span className={styles.rowCount} aria-hidden="true">›</span>
                  </a>
                ) : (
                  <span className={styles.rowLink}>{body}</span>
                )}
                {editing ? (
                  <>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      data-move="up"
                      aria-label={`Move ${it.title} up`}
                      disabled={i === 0}
                      onClick={() => move(it.item_id, 'up')}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      data-move="down"
                      aria-label={`Move ${it.title} down`}
                      disabled={i === list.items.length - 1}
                      onClick={() => move(it.item_id, 'down')}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      data-remove=""
                      aria-label={`Take ${it.title} out of this list`}
                      disabled={busy}
                      onClick={(e) => remove(it, e)}
                    >
                      ×
                    </button>
                  </>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}

      {editable ? (
        <div ref={sharePanel}>
          <ShareSet listId={list.id} name={list.name} hasSongs={itemCount > 0} copyNote={list.from_share === true ? shareCopyNote(list.items, SHARE_COPY_NOTE) : undefined} onLink={setLinkOn} />
        </div>
      ) : null}

      {editable ? (
        <div className={styles.actions}>
          <button
            ref={deleteButton}
            type="button"
            className={styles.danger}
            onClick={() => {
              deleteFrom.current = 'bottom';
              setConfirm(true);
            }}
            data-testid="set-delete"
          >
            Delete list
          </button>
        </div>
      ) : null}
      {editable ? <p className={styles.status}>{list.from_share === true ? deleteCopyNote(list.items, DELETE_COPY_NOTE) : DELETE_LIST_NOTE}</p> : null}

      <Sheet open={confirm} onClose={() => setConfirm(false)} labelledBy="delete-set-title" returnFocus={() => (deleteFrom.current === 'top' ? topDelete.current : deleteButton.current)} testId="set-delete-sheet">
        <div className={styles.sheetBody}>
          <h2 id="delete-set-title" className={styles.sheetTitle}>
            Delete “{list.name}”?
          </h2>
          <p className={styles.note} style={{ margin: 0 }}>
            {list.from_share === true ? deleteCopyNote(list.items, DELETE_COPY_NOTE) : `${DELETE_LIST_NOTE} Songs in your song library stay there.`}
          </p>
          {linkOn === false ? null : (
            <p className={styles.note} style={{ margin: 0 }} data-testid="set-delete-link">
              {linkOn ? DELETE_SHARED_NOTE : DELETE_MAYBE_SHARED_NOTE}
            </p>
          )}
          <button type="button" className={styles.danger} disabled={deleting} onClick={doDelete} data-testid="set-delete-confirm">
            Delete list
          </button>
          <button type="button" className={styles.secondary} data-autofocus onClick={() => setConfirm(false)}>
            Keep it
          </button>
        </div>
      </Sheet>

      <Sheet open={rename} onClose={() => setRename(false)} labelledBy="rename-set-title" returnFocus={() => renameButton.current} testId="set-rename-sheet">
        <form className={styles.sheetBody} onSubmit={doRename}>
          <div className={styles.sheetHead}>
            <h2 id="rename-set-title" className={styles.sheetTitle}>
              Rename set list
            </h2>
            <button type="button" className={styles.secondary} onClick={() => setRename(false)}>
              Cancel
            </button>
          </div>
          <label className={styles.label} htmlFor="rename-set-name">
            Name
          </label>
          <input id="rename-set-name" data-autofocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} style={fieldStyle} autoComplete="off" />
          {formError ? (
            <p className={styles.error} role="alert">
              {formError}
            </p>
          ) : null}
          <button type="submit" disabled={renaming} style={{ ...buttonBase, ...primaryButton }}>
            Save
          </button>
        </form>
      </Sheet>
    </main>
  );
}

export default SetListView;
