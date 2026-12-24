/**
 * Asks for a song's stem list before the player is on screen (faster first sound, demo songs).
 *
 * The job page reads the job first and mounts the player from the answer, and only the player
 * asked for the stem list, so the two requests ran one after the other. A page that already
 * knows it is opening a demo song calls `requestManifestEarly` at once; the player's first
 * `loadStems` then takes that answer instead of asking again.
 *
 * One request is held at a time and it is handed out ONCE, only for the same job and only while
 * fresh: its signed URLs are credentials with a short life, and "Try again" must really ask
 * again. A held request that fails is the taker's to handle (loadStems then asks itself).
 */
export const EARLY_MANIFEST_MAX_AGE_MS = 15_000;

export interface EarlyManifest {
  /** When it was asked for (ms): its signed URLs are at most this old. */
  readonly at: number;
  readonly response: Promise<Response>;
}
let held: (EarlyManifest & { readonly jobId: string; readonly timer: ReturnType<typeof setTimeout> }) | null = null;

export function stemManifestUrl(jobId: string, baseUrl = ''): string {
  return `${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/stems`;
}

function letGo(): typeof held {
  const h = held;
  held = null;
  if (h) clearTimeout(h.timer);
  return h;
}

export function requestManifestEarly(jobId: string): void {
  if (held?.jobId === jobId) return;
  const response = Promise.resolve().then(() => fetch(stemManifestUrl(jobId), { cache: 'no-store' }));
  const drop = () => {
    if (held === mine) letGo();
  };
  letGo();
  const mine = { jobId, at: Date.now(), response, timer: setTimeout(drop, EARLY_MANIFEST_MAX_AGE_MS) };
  held = mine;
  // A refusal or a network failure nobody has taken yet is not kept: the player asks itself.
  // (The catch also stops an untaken failure from being an unhandled rejection.)
  response.then((res) => res.ok || drop(), drop);
}

export function takeEarlyManifest(jobId: string): EarlyManifest | null {
  const h = letGo();
  return h?.jobId === jobId ? { at: h.at, response: h.response } : null;
}
