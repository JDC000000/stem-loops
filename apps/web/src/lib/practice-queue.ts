// The page side of the practice events: a small in-memory queue, sent to OUR OWN database
// through POST /api/events with navigator.sendBeacon, on `pagehide`, when the page becomes
// hidden (`visibilitychange`), and every 30 s. iOS Safari often fires neither pagehide nor the
// interval for a tab that is backgrounded and later discarded, so "hidden" is the last moment
// the page is sure to run (26C fable note); a page that comes back just queues again.
//
// Why a beacon: it is fire-and-forget. Nothing here is awaited, nothing here reads a
// response, and every call is wrapped so it can never throw into its caller. The player
// feeds the heartbeat from the engine's own subscription (Player.tsx), so `enqueue` must be
// a synchronous push and nothing more: no network, no promise, no timer work on that path.
// The network happens later, on the flush tick or as the page goes away.
//
// What may be queued is the closed list in lib/practice-allowlist.ts (anything off it is
// dropped here, and refused again by the route). No user id travels in the body: the route
// reads the account from the session cookie the beacon carries.
//
// Bounds: at most MAX_QUEUE events wait (the oldest are kept; a flood past it is dropped),
// and a flush sends batches of MAX_EVENTS_PER_BATCH. If the browser refuses a beacon
// (sendBeacon returns false, e.g. its own quota), the rest stay queued for the next flush.
import { isAllowedEvent, MAX_EVENTS_PER_BATCH, type PracticeEvent } from '@/lib/practice-allowlist';

export const EVENTS_URL = '/api/events';
export const FLUSH_INTERVAL_MS = 30_000;
export const MAX_QUEUE = 200;

export interface PracticeQueueDeps {
  /** Send one body; true when the browser accepted it. Default: navigator.sendBeacon. */
  readonly beacon?: (url: string, body: string) => boolean;
  /** Start the periodic flush; returns a canceller. Default: setInterval. */
  readonly setTick?: (cb: () => void, ms: number) => () => void;
  /**
   * Call `cb` when the page is going away or out of sight. Default: window `pagehide`, and
   * document `visibilitychange` when the document is then `hidden`.
   */
  readonly onPageHide?: (cb: () => void) => void;
}

const defaultBeacon = (url: string, body: string): boolean =>
  typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
    ? navigator.sendBeacon(url, body)
    : false;

const defaultSetTick = (cb: () => void, ms: number) => {
  const t = setInterval(cb, ms);
  return () => clearInterval(t);
};

const defaultOnPageHide = (cb: () => void) => {
  if (typeof window !== 'undefined') window.addEventListener('pagehide', cb);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') cb();
    });
  }
};

export function createPracticeQueue(deps: PracticeQueueDeps = {}) {
  const beacon = deps.beacon ?? defaultBeacon;
  const setTick = deps.setTick ?? defaultSetTick;
  const onPageHide = deps.onPageHide ?? defaultOnPageHide;

  const queue: PracticeEvent[] = [];
  let started = false;

  function flush(): void {
    try {
      while (queue.length > 0) {
        const batch = queue.slice(0, MAX_EVENTS_PER_BATCH);
        if (!beacon(EVENTS_URL, JSON.stringify({ events: batch }))) return;
        queue.splice(0, batch.length);
      }
    } catch {
      // A beacon must never break the page.
    }
  }

  /** Queue one event. Synchronous, never throws, never touches the network. */
  function enqueue(name: string, prop: string | null): void {
    try {
      if (!isAllowedEvent(name, prop)) return;
      if (queue.length >= MAX_QUEUE) return;
      queue.push({ name, prop } as PracticeEvent);
      if (!started) {
        started = true;
        setTick(flush, FLUSH_INTERVAL_MS);
        onPageHide(flush);
      }
    } catch {
      // Analytics must never break a user flow.
    }
  }

  return { enqueue, flush, size: () => queue.length };
}

export type PracticeQueue = ReturnType<typeof createPracticeQueue>;

/** The page's one queue (module scope = one page load). The flush tick starts on the first event. */
export const practiceQueue: PracticeQueue = createPracticeQueue();
