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

interface Held {
  readonly jobId: string;
  readonly at: number;
  readonly response: Promise<Response>;
}
let held: Held | null = null;

const fresh = (h: Held, jobId: string, now: number) => h.jobId === jobId && now - h.at < EARLY_MANIFEST_MAX_AGE_MS;

export function stemManifestUrl(jobId: string, baseUrl = ''): string {
  return `${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/stems`;
}

export function requestManifestEarly(jobId: string, now: number = Date.now()): void {
  if (held && fresh(held, jobId, now)) return;
  const response = Promise.resolve().then(() => fetch(stemManifestUrl(jobId), { cache: 'no-store' }));
  // Nobody may ever take it (the visitor went back): that must not be an unhandled rejection.
  response.catch(() => {});
  held = { jobId, at: now, response };
}

export function takeEarlyManifest(jobId: string, now: number = Date.now()): Promise<Response> | null {
  const h = held;
  held = null;
  return h && fresh(h, jobId, now) ? h.response : null;
}
