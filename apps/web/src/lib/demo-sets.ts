// The four demo sets on the Song library page (Jon, 2026-12-23): jazz, rock, funk and pop, three
// well-known songs each. CLIENT-SAFE: no I/O, no ids. The SQL is in lib/demo-sets-server.ts.
//
// These are not the demo songs (lib/demo-catalog.ts), which are Jon's own recordings and play for
// everyone from one stored copy. A demo set holds LINKS only: opening one puts a copy in the
// caller's own set lists, and a song's audio is made in their own account when they ask for it
// (POST /api/set-lists/:id/items/:item/audio), by the same rules as a link they paste.
//
// `videoId` is each label's or artist's own upload, checked 2026-12-23.
export interface DemoSetSong {
  readonly title: string;
  readonly artist: string;
  readonly videoId: string;
}
export interface DemoSet {
  readonly slug: string;
  /** The name of the caller's copy. */
  readonly name: string;
  /** In a sentence: "Open the jazz set". */
  readonly genre: string;
  readonly songs: readonly DemoSetSong[];
}

export const DEMO_SETS: readonly DemoSet[] = [
  {
    slug: 'jazz',
    name: 'Jazz set',
    genre: 'jazz',
    songs: [
      { title: 'So What', artist: 'Miles Davis', videoId: 'KJEzFvXx3Xw' },
      { title: 'Song for My Father', artist: 'Horace Silver', videoId: 'ecy0XTmFhTQ' },
      { title: 'Four on Six', artist: 'Wes Montgomery', videoId: '9PD2Q7TXmvU' },
    ],
  },
  {
    slug: 'rock',
    name: 'Rock set',
    genre: 'rock',
    songs: [
      { title: 'Highway to Hell', artist: 'AC/DC', videoId: 'ikFFVfObwss' },
      { title: 'You Really Got Me', artist: 'The Kinks', videoId: 'fTTsY-oz6Go' },
      { title: 'Come Together', artist: 'The Beatles', videoId: 'oolpPmuK2I8' },
    ],
  },
  {
    slug: 'funk',
    name: 'Funk set',
    genre: 'funk',
    songs: [
      { title: 'Cissy Strut', artist: 'The Meters', videoId: 'Nd3yDoOyvbY' },
      { title: 'I Got You (I Feel Good)', artist: 'James Brown', videoId: 'iSLwVaebsJg' },
      { title: 'Dean Town', artist: 'Vulfpeck', videoId: 'le0BLAEO93g' },
    ],
  },
  {
    slug: 'pop',
    name: 'Pop set',
    genre: 'pop',
    songs: [
      { title: 'Treasure', artist: 'Bruno Mars', videoId: 'cy6Arnjp-hQ' },
      { title: 'Come Down', artist: 'Anderson .Paak', videoId: '5srlMjz5ePs' },
      { title: 'Dive', artist: 'Olivia Dean', videoId: '6Pev7OKZDhY' },
    ],
  },
];

export const demoSetBySlug = (slug: unknown): DemoSet | null => DEMO_SETS.find((s) => s.slug === slug) ?? null;

/** The canonical link (lib/youtube-url.ts canonicalizeYoutubeUrl), the form jobs store. */
export const demoSetSongUrl = (song: DemoSetSong): string => `https://www.youtube.com/watch?v=${song.videoId}`;
/** The song's name in the caller's copy. */
export const demoSetSongTitle = (song: DemoSetSong): string => `${song.title} · ${song.artist}`;


/**
 * The delete note for a copy (SetListView; `copyNote` is lib/set-lists.ts DELETE_COPY_NOTE). A demo
 * set came from us, not from a bandmate, so its note does not speak of one. Told by the songs'
 * names, which a copy keeps and nobody can edit.
 */
export function deleteCopyNote(items: readonly { title: string }[], copyNote: string): string {
  const ours = new Set(DEMO_SETS.flatMap((s) => s.songs.map(demoSetSongTitle)));
  return items.some((it) => ours.has(it.title)) ? DELETE_DEMO_COPY_NOTE : copyNote;
}
export const DELETE_DEMO_COPY_NOTE =
  'This is your copy. Deleting it also takes away the chords that came with it. Songs in your own song library stay there.';

export const demoSetApi = (slug: string): string => `/api/demo-sets/${encodeURIComponent(slug)}`;

/** POST demoSetApi: 201 when this request made the copy, 200 when the caller already had it. */
export type OpenDemoSetResponse = { set: { id: string; name: string }; added: boolean };

export type DemoSetErrorCode =
  | 'BAD_ORIGIN' // 403
  | 'RATE_LIMITED' // 429, with Retry-After
  | 'AUTH_REQUIRED' // 401
  | 'NOT_FOUND' // 404: no such demo set
  | 'SET_LIST_LIMIT' // 409: no room for one more set list
  | 'NOT_READY' // 503: one of its songs has no chords to show
  | 'INTERNAL_ERROR'; // 500

export const DEMO_SET_COPY: Readonly<Record<Exclude<DemoSetErrorCode, 'BAD_ORIGIN'>, string>> = {
  RATE_LIMITED: 'You’re tapping too fast. Wait a minute and try again.',
  AUTH_REQUIRED: 'Sign in to open this set.',
  NOT_FOUND: 'We could not find that set.',
  SET_LIST_LIMIT: 'You already have 50 set lists. Delete one, then tap again.',
  NOT_READY: 'This set isn’t available right now. Please try another one.',
  INTERNAL_ERROR: 'We could not open this set. Please try again.',
};
