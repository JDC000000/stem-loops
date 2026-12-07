// What to call a song in a list or a heading.
//
// `jobs.title` is only set by flows that know a human title; an upload job has
// title NULL and carries the name the user picked in `original_filename`
// (POST /api/jobs). Falling straight back to the job id showed users a UUID
// for every upload (W4 overnight browser journey j1, 2026-11-13). A link song with
// no title is "YouTube song" (design audit #12): never the raw URL, a video ID or
// a UUID in front of a user. The last resort is "Your song".
//
// Pure and dependency-free so src/lib/job-label.test.mjs can load it directly.

export type JobLabelFields = {
  id: string;
  title?: string | null;
  original_filename?: string | null;
  youtube_url?: string | null;
};

const nonBlank = (s: string | null | undefined): string | null => {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  return t ? t : null;
};

export function jobLabel(j: Omit<JobLabelFields, 'id'> & { id?: string }): string {
  const url = nonBlank(j.youtube_url);
  return nonBlank(j.title) ?? nonBlank(j.original_filename) ?? (url ? shortSource(url) : 'Your song');
}

// ─── the processing page's heading (QA A-04, 2026-11-18; design audit #12) ───
// Before a link job has a title, the processing page put the RAW URL in a
// centred 2xl <h1> with no wrapping: "https://www.youtube.com/watch?v=…" ran
// off both edges at 390 px. Until the title is known the heading is a short
// plain name, never the URL and never a video ID: "YouTube song" for a YouTube
// link, else the site's host. The title, once the worker has it, replaces it
// (the page re-polls the job).

/** The longest short source name, in characters (an ellipsis included). */
export const SHORT_SOURCE_MAX = 40;

/** What a YouTube link is called until the song has a title. */
export const YOUTUBE_SONG_LABEL = 'YouTube song';

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

const YOUTUBE_HOSTS = new Set(['youtube.com', 'youtu.be', 'youtube-nocookie.com']);

/**
 * A URL as a plain name: "YouTube song" for a YouTube link, else the host without
 * "www."/"m.". Never the URL, the path or a video ID. Not a URL ("not a link at
 * all"): "Your song". Bounded to SHORT_SOURCE_MAX characters.
 */
export function shortSource(raw: string): string {
  const s = raw.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    return 'Your song';
  }
  if (!u.hostname || !/^https?:$/.test(u.protocol)) return 'Your song';
  const host = u.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
  if (YOUTUBE_HOSTS.has(host)) return YOUTUBE_SONG_LABEL;
  return clip(host, SHORT_SOURCE_MAX);
}

/**
 * The processing page's <h1>: the title when known, else the upload's file
 * name, else the link's plain name, else "Your song". `isSource` is true for
 * the link's plain name, which the page draws smaller.
 */
export function processingHeading(j: Omit<JobLabelFields, 'id'>): { text: string; isSource: boolean } {
  const t = nonBlank(j.title) ?? nonBlank(j.original_filename);
  if (t) return { text: t, isSource: false };
  const url = nonBlank(j.youtube_url);
  if (url) return { text: shortSource(url), isSource: true };
  return { text: 'Your song', isSource: false };
}
