// Set sharing step 2, the bandmate's side (29C design v0.1, frames S3, S4, S5): what the join
// panel, the "What do you play?" question and the song chips say, and the pure decisions behind
// them. CLIENT-SAFE and import-light: the routes and their types are 30B's (lib/set-share-join.ts).
//
// Deliberately absent: any line about shared songs and free songs (Jon has not decided that).
import type { SetListItem } from '@/lib/set-lists';
import { partLabel, type Part } from '@/lib/play/presets';

// ── S3: get this set in your account ──────────────────────────────────────────
export const JOIN_CTA = 'Play along with this set';
export const JOIN_TITLE = 'Get this set in your account';
/** Under the title. True of the join route: the copy keeps the order and every chart. */
export const JOIN_TEXT = 'A free account. The same songs in the same order, with the chords we have for them.';
export const JOIN_SIGNUP = 'Create a free account';
export const JOIN_SIGNIN = 'I have an account';
/** Under the buttons: Option A, audio made only when they choose Play along on a song. */
export const JOIN_AUDIO_NOTE = 'A song’s audio is made when you choose Play along on it, in a few minutes. Each one uses one of your songs.';
export const JOINING = 'Adding this set to your account…';

/** Where a signed-out visitor comes back to: the same shared page, which then joins by itself
 * (JoinSet takes ?join off the address first, so a passed-on copy of it does nothing more). */
export const joinReturnTo = (token: string): string => `/s/${token}?join=1`;
export const signupWithJoin = (token: string): string => `/signup?return_to=${encodeURIComponent(joinReturnTo(token))}`;
export const signinWithJoin = (token: string): string => `/login?return_to=${encodeURIComponent(joinReturnTo(token))}`;


// ── S4: what do you play, once for the set ────────────────────────────────────
export const PART_TITLE = 'What do you play?';
export const partText = (setName: string): string => `Songs in ${setName} will open with your part taken out.`;
export const PART_LATER = 'Decide later';

// ── S5: the set in the bandmate's account ─────────────────────────────────────
export const yourSetLine = (part: Part | null, count: number): string => {
  const songs = `${count} ${count === 1 ? 'song' : 'songs'}`;
  return part ? `You play ${partLabel(part).toLowerCase()} · ${songs}` : songs;
};

/** One song as the bandmate's set shows it. `eta_min` is optional until the route sends it. */
export type SetSong = SetListItem & { eta_min?: number };

export type SongStatusKind = 'ready' | 'getting-ready' | 'chords' | 'none';
export type SongStatus = { kind: SongStatusKind; chip: string | null };

/** What a song can do now. Pure: the chip text and whether a tap plays, waits or reads chords. */
export function songStatus(song: SetSong): SongStatus {
  if (song.state === 'ready' && song.job_id) return { kind: 'ready', chip: 'Ready' };
  if (song.state === 'processing' && song.job_id) {
    const m = song.eta_min;
    return { kind: 'getting-ready', chip: typeof m === 'number' && m > 0 ? `Ready in ${Math.ceil(m)} min` : 'Getting ready' };
  }
  if (song.chart) return { kind: 'chords', chip: 'Chords now' };
  return { kind: 'none', chip: null };
}

/** The first song that is getting ready, for the progress line at the top (S5). */
export const firstGettingReady = (songs: readonly SetSong[]): SetSong | null =>
  songs.find((s) => songStatus(s).kind === 'getting-ready') ?? null;

export const gettingReadyLine = (song: SetSong): string => {
  const m = song.eta_min;
  return typeof m === 'number' && m > 0 ? `${song.title} is getting ready. About ${Math.ceil(m)} min.` : `${song.title} is getting ready.`;
};

/** The one primary action: play the first ready song, else open the first song. */
export function primaryAction(songs: readonly SetSong[]): { song: SetSong; label: string } | null {
  const first = songs[0];
  if (!first) return null;
  const ready = songStatus(first).kind === 'ready';
  return { song: first, label: `${ready ? 'Play' : 'Open'} ${first.title}` };
}
export const OPEN_NOTE = 'Open a song to read its chords. Play along makes its audio.';
export const OPENING = 'Getting this song ready…';
export const CHART_PLAY = 'Play along';
export const CHART_BACK = '‹ Back to the set';
/** Under "Play along" on a chords-only song: what the tap does, before it is done. */
export const CHART_PLAY_NOTE = 'This makes the song’s audio in your account, in a few minutes. It uses one of your songs.';
/** A song with no chart to show yet (kind "none"). */
export const NO_CHART_YET = 'Its chords come with its audio.';
export const EDIT_SET = 'Edit this set';
export const OPEN_FAILED = 'We could not open this song. Please try again.';
