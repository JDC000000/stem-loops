/**
 * "Play the set" on a set's own page: song 1 starts by itself, as the next song of a set does
 * (auto-next.ts), with the same one bar of count when the player's part is out.
 *
 * The tap is on this page and the sound is on the next one, so what only a tap may open is opened
 * here and handed over: the engine's AudioContext, the phone's <audio> route and the click context.
 * Where the browser refuses, nothing is lost: the song opens with Play waiting, as before.
 */
import { keepAudio, keepClicks, openNext, willStart } from './auto-next.ts';
import { createBackgroundOutput, setPlaybackAudioSession } from './background-audio.ts';
import { createClickSink } from './count-in.ts';
import { playbackProfile, readDeviceSignals } from './device-support.ts';

function openSound(): void {
  const w = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return;
  try {
    const profile = playbackProfile(readDeviceSignals(globalThis));
    const ctx = new Ctor({ sampleRate: profile.decodeSampleRate });
    const output = profile.backgroundOutput ? createBackgroundOutput(globalThis.document, {}) : null;
    void Promise.resolve(ctx.resume()).catch(() => {});
    if (output) {
      setPlaybackAudioSession(globalThis.navigator);
      output.createOutput(ctx);
      output.play();
    }
    keepAudio({ ctx, output });
  } catch {
    /* no sound from here: the player opens its own */
  }
  const clicks = createClickSink();
  clicks.prime?.();
  keepClicks(clicks);
}

/** A second tap this soon is a double tap: it would put the player in the history twice. */
export const DOUBLE_CLICK_MS = 1000;
let tappedAt = -Infinity;

export function playSetFrom(jobId: string, href: string): void {
  const now = performance.now();
  if (willStart(jobId) && now - tappedAt < DOUBLE_CLICK_MS) return;
  tappedAt = now;
  openNext(jobId, href);
  openSound();
}

/** A plain tap or Enter on the link. A new tab or window is the browser's own. */
export function onPlaySetLink(
  e: Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'defaultPrevented' | 'preventDefault'>,
  jobId: string,
  href: string,
): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  playSetFrom(jobId, href);
}
