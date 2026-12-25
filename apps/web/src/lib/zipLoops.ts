// Loop-pack ZIP download (P3-6) — fetches each loop's signed URL and bundles them
// with the canonical filenames into one zip, all client-side (no server round-trip).
import { zipEntry, zipFile, type ZipEntry } from './zip-store.ts';

type ZipLoop = { signed_url?: string | null; filename: string };

/** UTF-8 byte cap for the title part, so `<name>-loops.zip` stays well under the 255-byte filename limit. */
export const MAX_ZIP_NAME_BYTES = 200;

// Windows device names: reserved as a whole name or before the first dot ("nul.mp3"), any case,
// with or without trailing spaces before the dot. Includes the 0 and superscript-digit forms
// and the console names CONIN$ / CONOUT$.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\..*)?$/i;

const utf8Bytes = (cp: number): number => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

/** The longest prefix of `s`, on whole code points (a surrogate pair is never split), within `max` UTF-8 bytes. */
function capUtf8(s: string, max: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    bytes += utf8Bytes(ch.codePointAt(0) as number);
    if (bytes > max) break;
    out += ch;
  }
  return out;
}

// Windows drops trailing dots and spaces; strip them so the saved name is the one we chose.
const trimTail = (s: string): string => s.replace(/[\s.]+$/, '');

/** The title part of the filename, or '' when nothing safe is left. */
function cleanZipName(title: string): string {
  const stripped = String(title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '')
    .trim();
  const name = trimTail(capUtf8(stripped, MAX_ZIP_NAME_BYTES));
  // "_CON" is an ordinary name; re-cap so the prefix never takes it over the limit.
  return WINDOWS_RESERVED.test(name) ? trimTail(capUtf8(`_${name}`, MAX_ZIP_NAME_BYTES)) : name;
}

/** An upload's title is often its file name ("Fast Car.mp3"): the audio or video ending goes, so the
 *  download is "Fast Car-loops.zip", not "Fast Car.mp3-loops.zip" (29C phone test 2). */
const MEDIA_ENDING = /\.(?:mp3|wav|m4a|aac|flac|ogg|oga|opus|aiff?|wma|mp4|m4v|mov|webm|mkv|avi)\s*$/i;
export const withoutMediaEnding = (title: string) => (typeof title === 'string' ? title.replace(MEDIA_ENDING, '') : title);

/** A title made safe for a download filename: path, reserved and control characters out. */
export function safeZipName(title: string): string {
  return cleanZipName(title) || 'loops';
}

/** The loop-pack download filename: `<title>-loops.zip`, or `loops.zip` when the title has nothing safe. */
export function loopZipFilename(title: string): string {
  const name = cleanZipName(title);
  return name ? `${name}-loops.zip` : 'loops.zip';
}

/** How many loops are fetched at a time: a phone on a slow network gets each one sooner. */
export const FETCHES_AT_ONCE = 4;

/** The ZIP of every loop with a link. Rejects on the first one that cannot be fetched, and stops the rest. */
export async function buildLoopPack(loops: readonly ZipLoop[]): Promise<Blob> {
  // One file per name: the last one wins.
  const byName = new Map(loops.filter((l) => l.signed_url).map((l) => [l.filename, l.signed_url as string]));
  const files = [...byName];
  const entries: ZipEntry[] = new Array(files.length);
  const stop = new AbortController();
  let next = 0;
  const work = async () => {
    while (next < files.length && !stop.signal.aborted) {
      const i = next++;
      const [name, url] = files[i];
      const resp = await fetch(url, { signal: stop.signal });
      // An expired or forbidden signed URL answers with an XML/JSON error body. Never zip it as a .wav.
      if (!resp.ok) throw new Error(`loop fetch failed: ${resp.status}`);
      entries[i] = await zipEntry(name, await resp.blob());
    }
  };
  try {
    await Promise.all(Array.from({ length: FETCHES_AT_ONCE }, work));
  } catch (e) {
    stop.abort();
    throw e;
  }
  return zipFile(entries);
}

/** How long a saved file's address stays good. Safari reads it after the click has returned, so taking
 *  it back at once can fail the download. */
export const SAVE_URL_MS = 60 * 1000;

/** Hand a file to the browser's downloads. */
export function saveFile(content: Blob, filename: string): void {
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), SAVE_URL_MS);
}

/** A phone or tablet: its browser may ignore a download that did not start from a tap. */
const needsTap = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

/**
 * Build the ZIP and save it. On a phone or tablet it is not saved yet: the answer is the function
 * that saves it, to be called from a tap ("Save ZIP").
 */
export async function downloadLoopPack(loops: ZipLoop[], title: string): Promise<void | (() => void)> {
  const content = await buildLoopPack(loops);
  const save = () => saveFile(content, loopZipFilename(withoutMediaEnding(title)));
  if (needsTap()) return save;
  save();
}
