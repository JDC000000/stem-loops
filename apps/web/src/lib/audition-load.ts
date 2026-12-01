// Pure load logic for the in-browser loop audition (#633, #634), kept free of React so
// it can be tested with node:test. The hook injects fetch and the shared AudioContext.

export const AUDITION_LOAD_ERROR = "Couldn't load this loop. Refresh the page.";

export class AuditionLoadError extends Error {
  readonly kind: 'http' | 'decode';
  readonly status?: number;
  constructor(kind: 'http' | 'decode', status?: number) {
    super(AUDITION_LOAD_ERROR);
    this.name = 'AuditionLoadError';
    this.kind = kind;
    this.status = status;
  }
}

export interface LoadDeps {
  fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<{
    ok: boolean;
    status: number;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }>;
  getContext: () => {
    state: string;
    resume: () => Promise<void>;
    decodeAudioData: (data: ArrayBuffer) => Promise<unknown>;
  } & Record<string, any>;
}

// One AudioContext for the whole page, created lazily and recreated if closed.
export function makeContextProvider<C extends { state: string }>(create: () => C): () => C {
  let shared: C | null = null;
  return () => {
    if (!shared || shared.state === 'closed') shared = create();
    return shared;
  };
}

// Fetches and decodes one loop. Throws AuditionLoadError for a non-ok response or a
// decode failure. An abort from `signal` is rethrown untouched (not a load error).
export async function loadLoopBuffer(url: string, deps: LoadDeps, signal?: AbortSignal) {
  const ctx = deps.getContext();
  // 'suspended' or WebKit's 'interrupted' (call, Siri, lock screen): resume unless running.
  if (ctx.state !== 'running') await ctx.resume();
  const resp = await deps.fetch(url, { signal });
  if (!resp.ok) throw new AuditionLoadError('http', resp.status);
  const data = await resp.arrayBuffer();
  try {
    const buffer = await ctx.decodeAudioData(data);
    return { ctx, buffer };
  } catch {
    throw new AuditionLoadError('decode');
  }
}

// Whether a failed load should show AUDITION_LOAD_ERROR. Every failure (network error,
// context creation, resume rejection, http, decode) is shown, except when our own
// AbortController aborted the load (superseded click / stop / unmount): that is silent.
export function shouldShowLoadError(_error: unknown, signal?: { aborted: boolean }): boolean {
  return !signal?.aborted;
}
