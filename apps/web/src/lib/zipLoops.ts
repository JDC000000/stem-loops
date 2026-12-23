// Loop-pack ZIP download (P3-6) — fetches each loop's signed URL and bundles them
// with the canonical filenames into one zip, all client-side (no server round-trip).
import JSZip from 'jszip';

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

export async function downloadLoopPack(loops: ZipLoop[], title: string): Promise<void> {
  const zip = new JSZip();
  await Promise.all(
    loops
      .filter((l) => l.signed_url)
      .map(async (loop) => {
        const resp = await fetch(loop.signed_url as string);
        // An expired or forbidden signed URL answers with an XML/JSON error body. Never zip it as a .wav.
        if (!resp.ok) throw new Error(`loop fetch failed: ${resp.status}`);
        zip.file(loop.filename, await resp.blob());
      }),
  );
  const content = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = loopZipFilename(withoutMediaEnding(title));
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
