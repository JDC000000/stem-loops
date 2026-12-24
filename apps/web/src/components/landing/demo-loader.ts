// What opening a demo song in place needs: the player layer's code (a separate chunk) and the demos'
// job ids (GET /api/demos: no credential, cached at the edge). Shared by the home page's demo card
// (HomeDemo.tsx) and the waiting page (components/play/WaitDemo.tsx).
import type { ComponentType, ReactNode } from 'react';

export interface DemoLayerProps {
  readonly jobId: string;
  readonly onClose: () => void;
  /** Someone with an account: no "create an account" card at the end of the demo. */
  readonly signedIn?: boolean;
  /** What the player's back arrow is called. Default: the job page's own label. */
  readonly backLabel?: string;
  /** One line above the player, inside the layer (WaitDemo: how the person's own song is doing). */
  readonly bar?: ReactNode;
}
export type DemoLayerComponent = ComponentType<DemoLayerProps>;

/** What GET /api/demos returns per song (lib/demo-songs.ts DemoJob). */
export interface ApiDemo {
  readonly id: string;
  readonly slug: string | null;
}

const DEMOS_TIMEOUT_MS = 10_000;

export interface Warm {
  readonly mod: Promise<{ default: DemoLayerComponent }>;
  readonly demos: Promise<readonly ApiDemo[] | null>;
}

/** The player's code and the demos' ids, held for the next tap. A failure is dropped, so the tap asks again. */
export function warmUp(ref: { current: Warm | null }): Warm {
  if (ref.current) return ref.current;
  const warm: Warm = {
    mod: import('./DemoPlayerLayer'),
    // A request that hangs must not leave a later tap on "Opening the player…" for good.
    demos: fetch('/api/demos', { signal: AbortSignal.timeout?.(DEMOS_TIMEOUT_MS) }).then(async (res) => {
      const body = (await res.json().catch(() => null)) as { demos?: ApiDemo[] } | null;
      return res.ok ? body?.demos ?? null : null;
    }),
  };
  ref.current = warm;
  const drop = () => {
    if (ref.current === warm) ref.current = null;
  };
  warm.mod.catch(drop);
  warm.demos.then((d) => d?.length || drop(), drop);
  return warm;
}

/**
 * Which demo job to open for the chosen song: the catalogued row for its slug, or — when
 * that song is not available (e.g. a test stack whose demo row is not one of the three) —
 * the first playable demo. Null when there is none.
 */
export function pickDemoJob(demos: readonly ApiDemo[], slug: string): string | null {
  return (demos.find((d) => d.slug === slug) ?? demos[0])?.id ?? null;
}

export const DEMO_ERROR = 'The demo song didn’t load. Check your connection and try again.';
