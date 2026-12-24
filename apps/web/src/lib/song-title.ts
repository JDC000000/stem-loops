// How a song's name is SHOWN where room is short: the song first, the artist small.
//
// Most songs carry a video title: "Creedence Clearwater Revival - Proud Mary (Official Audio)". On a
// phone that put the band on screen and cut the song off. Display only: what is stored, searched and
// shown in Song info stays the full title.
//
// The rule is careful on purpose: only a title with exactly ONE " - " is split (a longer dash with
// spaces counts too; one inside brackets, "(Live at the Forum - 1977)", is not a split). Anything else is shown as it is, whole.
//
// Pure and dependency-free, so src/lib/song-title.test.mjs loads it directly.

export type SongName = { readonly song: string; readonly artist: string | null };

const SEPARATOR = /\s+[-\u2013\u2014]\s+/g;

/** Words that say what kind of upload it is, never what the song is. */
const UPLOAD_WORDS = new Set(
  'official music lyric lyrics audio video videoclip clip visualizer visualiser visualization hd hq uhd 4k 1080p 720p remaster remastered mv m/v with version in high quality'.split(' '),
);
/** At least one of these must be there: "(High Version)" alone says nothing about the upload. */
const TELLING = /^(?:official|lyrics?|audio|video|videoclip|visuali[sz]er|visualization|hd|hq|uhd|4k|1080p|720p|remaster(?:ed)?|mv|m\/v)$/;
const YEAR = /^(?:19|20)\d\d$/;
const TAIL = /\s*(?:\(([^()]*)\)|\[([^[\]]*)\])\s*$/;

/** "(Official Music Video)", "[HD Remastered 2009]" go; "(Live at Wembley)", "(Acoustic)", "(feat. X)" stay. */
function dropEndings(song: string): string {
  let s = song.trim();
  for (;;) {
    const m = TAIL.exec(s);
    if (!m) return s;
    const words = (m[1] ?? m[2] ?? '').toLowerCase().split(/[\s,|/]+/).filter(Boolean);
    const upload = words.some((w) => TELLING.test(w)) && words.every((w) => UPLOAD_WORDS.has(w) || YEAR.test(w));
    const rest = s.slice(0, m.index).trim();
    if (!upload || !rest) return s;
    s = rest;
  }
}

export function songName(title: string): SongName {
  const full = title.trim();
  const whole: SongName = { song: full, artist: null };
  // Brackets blanked to the same length, so a place found here is the same place in the title.
  const outside = full.replace(/\([^()]*\)|\[[^[\]]*\]/g, (m) => '_'.repeat(m.length));
  const found = [...outside.matchAll(SEPARATOR)];
  if (found.length !== 1) return whole;
  const at = found[0].index;
  const left = full.slice(0, at).trim();
  const right = full.slice(at + found[0][0].length).trim();
  // "01 - Proud Mary.mp3": a track number is not an artist.
  if (!left || !right || /^\d+$/.test(left)) return whole;
  return { song: dropEndings(right), artist: left };
}
