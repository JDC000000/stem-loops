/**
 * A queue of stems between the loader and the engine (faster first sound, demo songs).
 *
 * Without it the player downloads all six stems and only then decodes the first. With it,
 * `loadStems` pushes each stem as it arrives (`onStem`) and `PlayEngine.load` decodes it
 * while the rest still download (`EngineLoadOptions.feed`).
 *
 * The queue holds a stem's bytes only until the engine takes it. `close()` says that no
 * more will come: every waiting and later `next()` then resolves null once the queue is
 * empty. A push after `close()` is dropped.
 */
import type { StemSource } from './types.ts';

export interface StemFeed {
  push(source: StemSource): void;
  close(): void;
  /** The next stem, in arrival order; null when closed and empty. */
  next(): Promise<StemSource | null>;
}

export function createStemFeed(): StemFeed {
  const ready: StemSource[] = [];
  const waiting: ((s: StemSource | null) => void)[] = [];
  let closed = false;
  return {
    push(source) {
      if (closed) return;
      const take = waiting.shift();
      if (take) take(source);
      else ready.push(source);
    },
    close() {
      closed = true;
      for (const take of waiting.splice(0)) take(null);
    },
    next() {
      const source = ready.shift();
      if (source) return Promise.resolve(source);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}
