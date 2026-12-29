// How a song's name is SHOWN where room is short: the song first, the artist small.
//
// Most songs carry a video title: "Creedence Clearwater Revival - Proud Mary (Official Audio)". On a
// phone that put the band on screen and cut the song off. Display only: what is stored, searched and
// shown in Song info stays the full title.
//
// The rule is careful on purpose: only a title with exactly ONE " - " is split (a longer dash with
// spaces counts too; a last piece about the upload, " - Full Performance", is dropped first; a second half that only names a version, "Wonderwall - Acoustic", leaves the song; one inside brackets, "(Live at the Forum - 1977)", is not a split). Anything else is shown as it is, whole.
//
// The app's own demo songs are named the other way round, "Sunrises - The Royal Sundowners": there
// the artist is known, so the song is what stands before it.
//
// Pure and dependency-free, so src/lib/song-title.test.mjs loads it directly.

export type SongName = { readonly song: string; readonly artist: string | null };

/** lib/demo-catalog.ts DEMO_ARTIST; song-title.test.mjs keeps the two the same. */
const DEMO_ARTIST = 'The Royal Sundowners';
const OUR_SONG = new RegExp(`^(.*\\S)\\s+[-\u2013\u2014]\\s+${DEMO_ARTIST}$`);
const SEPARATOR = /\s+[-\u2013\u2014]\s+/g;

/** Words that say what kind of upload it is, never what the song is. */
const UPLOAD_WORDS = new Set(
  'official music lyric lyrics audio video videoclip clip visualizer visualiser visualization hd hq uhd 4k 1080p 720p remaster remastered mv m/v with version in high quality'.split(' '),
);
/** At least one of these must be there: "(High Version)" alone says nothing about the upload. */
const TELLING = /^(?:official|lyrics?|audio|video|videoclip|visuali[sz]er|visualization|hd|hq|uhd|4k|1080p|720p|remaster(?:ed)?|mv|m\/v)$/;
const YEAR = /^(?:19|20)\d\d$/;
const TAIL = /\s*(?:\(([^()]*)\)|\[([^[\]]*)\])\s*$/;

/** Whole last pieces, "Artist - Song - Full Performance", that say the same kind of thing. */
const LAST_PIECES = new Set(['full performance', 'full song', 'full video', 'full version']);

/** "Wonderwall - Acoustic", "Hotel California - Live 1977": the second half names a version of the song, not the song. */
const VERSION = /^(?:live|acoustic|unplugged|demo|cover|karaoke|instrumental|remix(?:ed)?|remaster(?:ed)?|backing track|(?:radio|single|album|extended) (?:edit|version|mix)|(?:live|acoustic|unplugged|demo|karaoke|instrumental|cover) version|(?:guitar|piano|bass|drum|acoustic) cover|(?:live|acoustic) session|take \d+)(?: (?:19|20)\d\d)?$/i;
/** "MASTERED BL_v2", "Final Mix 3": a band's own file, named after the step it is at. Only file-style
 *  words may follow: "Death - Mastered by Fear" is a song. The first digit or _ of a word is the one that
 *  counts, so a long title is read in one pass. */
const STUDIO_STEP = /^(?:(?:re)?mastered|(?:final|rough) (?:mix|master))(?:\s+[^\s\d_]*[\d_]\S*)*$/i;
/** "Live at Wembley": a version too, but the place is worth reading, so the title stays whole. */
const LIVE_SOMEWHERE = /^(?:recorded )?live (?:at|from|in|on)\b/i;
/** A song can be called "Video" (India Arie); two words, or a word like "HD", cannot be mistaken. */
const isVersion = (text: string): boolean =>
  VERSION.test(text) || STUDIO_STEP.test(text) || LAST_PIECES.has(text.toLowerCase()) || (aboutUpload(text) && !/^(?:video|audio|lyrics?|visuali[sz]ation)$/i.test(text));

function aboutUpload(text: string): boolean {
  const words = text.toLowerCase().split(/[\s,|/]+/).filter(Boolean);
  return words.some((w) => TELLING.test(w)) && words.every((w) => UPLOAD_WORDS.has(w) || YEAR.test(w));
}

/** "(Official Music Video)", "[HD Remastered 2009]" go; "(Live at Wembley)", "(Acoustic)", "(feat. X)" stay. */
function dropEndings(song: string): string {
  let s = song.trim();
  for (;;) {
    const m = TAIL.exec(s);
    if (!m) return s;
    const rest = s.slice(0, m.index).trim();
    if (!aboutUpload(m[1] ?? m[2] ?? '') || !rest) return s;
    s = rest;
  }
}

export function songName(title: string): SongName {
  const stored = title.trim();
  const whole: SongName = { song: stored, artist: null };
  const ours = OUR_SONG.exec(dropEndings(stored));
  if (ours && !/^\d+$/.test(ours[1])) return { song: dropEndings(ours[1]), artist: DEMO_ARTIST };
  let full = stored;
  // Brackets blanked to the same length, so a place found here is the same place in the title.
  const outside = full.replace(/\([^()]*\)|\[[^[\]]*\]/g, (m) => '_'.repeat(m.length));
  const found = [...outside.matchAll(SEPARATOR)];
  while (found.length > 1) {
    const last = found[found.length - 1];
    const piece = full.slice(last.index + last[0].length).trim();
    if (!LAST_PIECES.has(piece.toLowerCase()) && !aboutUpload(piece)) break;
    full = full.slice(0, last.index).trim();
    found.pop();
  }
  if (found.length !== 1) return whole;
  const at = found[0].index;
  const left = full.slice(0, at).trim();
  const right = full.slice(at + found[0][0].length).trim();
  // "01 - Proud Mary.mp3": a track number is not an artist.
  if (!left || !right || /^\d+$/.test(left)) return whole;
  if (LIVE_SOMEWHERE.test(right)) return whole;
  if (isVersion(dropEndings(right))) return { song: dropEndings(left), artist: null };
  return { song: dropEndings(right), artist: left };
}
