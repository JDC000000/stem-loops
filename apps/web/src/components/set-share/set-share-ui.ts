// Set sharing step 2, the bandmate's side (29C design v0.1, frames S3, S4, S5): what the join
// panel, the "What do you play?" question and the song chips say, and the pure decisions behind
// them. CLIENT-SAFE and import-light: the routes and their types are 30B's (lib/set-share-join.ts).
//
// Deliberately absent: any line about shared songs and free songs (Jon has not decided that).
import type { SetListItem } from '@/lib/set-lists';
import { NO_LINK_MSG, SHARE_MEMBER_LIMIT } from '@/lib/set-share-join';
import { partLabel, type Part } from '@/lib/play/presets';
import { songName } from '@/lib/song-title';

// ── S1 / S2: the shared pages ─────────────────────────────────────────────────
// True for everyone who opens the link, the owner included (who is looking only changes the bottom of the page).
export const SHARED_KICKER = 'A shared set';
export const songCount = (n: number): string => `${n} ${n === 1 ? 'song' : 'songs'}`;

// ── S3: get this set in your account ──────────────────────────────────────────
export const JOIN_CTA = 'Get this set, free';
export const JOIN_CTA_SIGNED_IN = 'Add to my set lists';
/** Over the songs of a shared set: what a tap does, and (signed out) that it asks for nothing. */
export const TAP_FOR_CHORDS = 'Tap a song to see its chords.';
export const NO_ACCOUNT_NEEDED = 'No account needed.';
/** Above the button, signed in. Signed out, the button makes the offer alone. */
export const JOIN_LEAD_SIGNED_IN = 'Keep the set in your account and play along.';
/** Over the songs when not one of them shows chords: said once, instead of on every row. */
export const SET_NO_CHORDS = 'There are no chords for these songs right now.';
/** The join then: what it gives, and what a song costs. An uploaded song can't be made again, so it names links only. */
const REMAKE_NOTE = 'Each new song made from a link uses 1 of your monthly songs.';
/** Signed out: only the cost, which nothing else on the page says before the tap. */
export const JOIN_LEAD_NO_CHORDS = REMAKE_NOTE;
/** Every song is a demo set's: none uses a monthly song, so no cost is said. */
export const JOIN_LEAD_SIGNED_IN_DEMO = 'Get this set in your account.';
export const JOIN_LEAD_SIGNED_IN_NO_CHORDS = `${JOIN_LEAD_SIGNED_IN_DEMO} ${REMAKE_NOTE}`;
/** Instead of the join: the owner's link to their own set, and an earlier joiner's own copy. */
export const OPEN_OWN_SET = 'Open your set';
export const HAVE_COPY = 'You already have your own copy of this set.';
/** Songs of the shared set with no match in the copy (added later, or taken out of the copy). The copy's own page offers the ones added later. */
export const missingSongs = (n: number): string => `This set has ${songCount(n)} we can’t find in your copy:`;
/** The first 3 by name, then how many more. */
export const missingNames = (titles: readonly string[]): string => newSongsList(titles.slice(0, 3), titles.length);
export const OPEN_COPY = 'Open your copy';
/** Said before any tap, instead of the join button. The number is the limit, so it tells nothing about who joined. */
export const SET_FULL = `This set is full: ${SHARE_MEMBER_LIMIT} people have joined, the most a set allows.`;
/** After it: what is still open to them here. The second when no song shows chords, so none opens to anything. */
export const FULL_CAN_OPEN = 'You can still open its songs here.';
export const FULL_CAN_SEE = 'You can still see its song names here.';
/** Someone who can't use this set (full, or a dead link) can still play their own songs: the sign-up, then the box for a link or a file. */
export const PLAY_OWN = 'Start free';
export const PLAY_OWN_HREF = `/signup?return_to=${encodeURIComponent('/#tool')}`;
export const MAKE_OWN_SET = 'Make your own set';
/** Signed out on a full set: someone who joined before still gets to their copy. */
export const FULL_SIGNIN = 'Already joined? Sign in';
export const JOIN_SIGNIN = 'I have an account';
/** QA R8 (12-24): the session ended between opening the page and the tap. */
export const JOIN_SIGNED_OUT = 'You were signed out. Sign in to add this set to your set lists.';
export const JOIN_SIGNIN_AGAIN = 'Sign in';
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
export const yourSetLine = (part: Part | null, count: number): string =>
  part ? `You play ${partLabel(part).toLowerCase()} · ${songCount(count)}` : songCount(count);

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
  if (song.chart) return { kind: 'chords', chip: null };
  return { kind: 'none', chip: null };
}

/** The first song that is getting ready, for the progress line at the top (S5). */
export const firstGettingReady = (songs: readonly SetSong[]): SetSong | null =>
  songs.find((s) => songStatus(s).kind === 'getting-ready') ?? null;

export const gettingReadyLine = (song: SetSong): string => {
  const name = songName(song.title).song;
  const m = song.eta_min;
  return typeof m === 'number' && m > 0 ? `${name} is getting ready. About ${Math.ceil(m)} min.` : `${name} is getting ready.`;
};

export const PLAY_SET = 'Play the set';
/** The one primary action: there once a song can play. Green means play, so before that there is none. */
export function primaryAction(songs: readonly SetSong[]): { song: SetSong; label: string } | null {
  const song = songs.find((s) => songStatus(s).kind === 'ready');
  return song ? { song, label: PLAY_SET } : null;
}
/** Under the set's name while any song has chords but no audio. */
export const COPY_HINT = 'You can read the chords now. Open a song to get its audio.';
/** With some songs ready as well: the play mark on a row is what tells them apart. */
export const COPY_HINT_MIXED = 'Songs marked ▶ play now. Open another to get its audio.';
/**
 * QA R3 (12-24): some of the songs that can be read can't get their audio here (an upload with no
 * link, or a demo song with nothing to play). Each song's own view says why and what to do, so the
 * line only stops promising audio that may not come.
 */
export const COPY_HINT_SOME_NOT = 'You can read the chords now. Open a song to see if you can get its audio.';
export const COPY_HINT_MIXED_SOME_NOT = 'Songs marked ▶ play now. Open another to see if you can get its audio.';
/** On an uploaded song's own view, under the line that says why: where to upload their own copy. */
export const UPLOAD_OWN = 'Upload a song';
export const UPLOAD_OWN_HREF = '/#tool';

/**
 * Why a song with no audio can't get any here, or null when it can be made. The one rule for both
 * the song's own view and the line under the set's name, so the two never disagree.
 */
export function cannotPlay(song: SetSong): string | null {
  if (song.job_id) return null;
  if (song.source === 'upload') return NO_LINK_MSG;
  if (song.source === 'demo') return DEMO_GONE;
  return null;
}

/** The line under the set's name (QA R3): it promises audio only when every song still without audio can get it. */
export function copyHint(songs: readonly SetSong[]): string | null {
  const readable = songs.filter((s) => songStatus(s).kind === 'chords');
  if (readable.length === 0) return null;
  const mixed = songs.some((s) => songStatus(s).kind === 'ready');
  // Every song still without audio counts, chart or not: "Open a song" covers every row.
  const waiting = songs.filter((s) => { const k = songStatus(s).kind; return k === 'chords' || k === 'none'; });
  if (waiting.some((s) => cannotPlay(s) !== null)) return mixed ? COPY_HINT_MIXED_SOME_NOT : COPY_HINT_SOME_NOT;
  return mixed ? COPY_HINT_MIXED : COPY_HINT;
}
export const OPENING = 'Getting this song ready…';
/** Only on a song that opens the player with sound now. */
export const CHART_PLAY = 'Play along';
/** Its audio is not made yet: the tap makes it. */
export const GET_AUDIO = 'Get the audio';
/** Its audio is being made: the tap goes to the page that shows how far it is. */
export const SEE_PROGRESS = 'See how far it is';
export const CHART_BACK = '‹ Back to the set';
/** Beside "Get the audio": what it costs, before the tap. (A song they already have costs nothing.) */
export const GET_AUDIO_NOTE = 'Uses 1 of your monthly songs, unless you already have it.';
/** A song with no chart to show yet (kind "none"). */
export const NO_CHART_YET = 'Its chords come with its audio.';
/** An uploaded song with nothing to show. It says no cause: we cannot tell which one it was. */
export const CHORDS_GONE = 'No chords here right now.';
/** Why a song's row has nothing to play or read. A link can still get its chords, whatever happened before. */
export const goneLine = (song: SetSong): string => (song.source === 'demo' ? DEMO_GONE : song.source === 'link' ? NO_CHART_YET : CHORDS_GONE);
export const EDIT_SET = 'Edit';
/** A demo song in a copy with nothing to play: it has no link of its own to make audio from. */
export const DEMO_GONE = 'This demo song isn’t available right now.';
/** SharedChart's 404 on the member route: the song is no longer in this set. */
export const CHART_GONE = 'This song isn’t in your set any more.';

// ── songs the owner added later (design set-catch-up v0.1, C1 to C4) ───────────
export const newSongsTitle = (n: number): string => `${songCount(n)} ${n === 1 ? 'was' : 'were'} added to the shared set`;
/** The titles the route sends (3 at most), then how many more there are. */
export const newSongsList = (titles: readonly string[], count: number): string =>
  titles.map((t) => songName(t).song).join(', ') + (count > titles.length ? ` and ${count - titles.length} more` : '');
export const addSongs = (n: number): string => `Add ${songCount(n)}`;
export const ADDING = 'Adding…';
export const NOT_NOW = 'Not now';
export const addedSongs = (n: number): string => `Added ${songCount(n)} to the end of your set.`;
/** They were added, but the set could not be read again, so they are not on screen. */
export const addedUnseen = (n: number): string => `Added ${songCount(n)}. Reload the page to see ${n === 1 ? 'it' : 'them'}.`;
/** A second tap, another tab, or the owner took them out again: we cannot tell which. */
export const NOTHING_TO_ADD = 'There’s nothing new to add now.';
/** No answer: the songs may have been added all the same, so it does not say they weren't. */
export const ADD_NO_ANSWER = 'We didn’t get an answer. Check your connection and try again.';
export const NEW_LABEL = 'New';

const notNowKey = (setId: string): string => `sl.set.notnow.${setId}`;
/** "Not now": hold the card back until the owner adds a song newer than `latest`. */
export function saveNotNow(setId: string, latest: string): void {
  try {
    globalThis.localStorage?.setItem(notNowKey(setId), latest);
  } catch {
    /* full or blocked: it holds for this visit only */
  }
}
export function readNotNow(setId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(notNowKey(setId)) ?? null;
  } catch {
    return null;
  }
}

// ── the one-time join marker (S3) ─────────────────────────────────────────────
/** ?join=1 joins only in the browser that tapped sign-up or sign-in for this set, within an hour. */
export const JOIN_MARK_TTL_MS = 60 * 60 * 1000;
const joinMarkKey = (token: string): string => `sl.share.join.${token}`;
type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };
const stores = (): KV[] => {
  const out: KV[] = [];
  try {
    if (globalThis.sessionStorage) out.push(globalThis.sessionStorage);
  } catch {
    /* blocked */
  }
  try {
    if (globalThis.localStorage) out.push(globalThis.localStorage);
  } catch {
    /* blocked */
  }
  return out;
};
/** On the tap that leaves for sign-up or sign-in. Both stores: an email link can open a new tab. */
export function markJoin(token: string, now = Date.now()): void {
  for (const s of stores()) {
    try {
      s.setItem(joinMarkKey(token), String(now));
    } catch {
      /* full or blocked: they tap once more */
    }
  }
}
/** True once if this browser tapped for this token within the hour; the mark is spent either way. */
export function takeJoinMark(token: string, now = Date.now()): boolean {
  let ok = false;
  for (const s of stores()) {
    try {
      const at = Number(s.getItem(joinMarkKey(token)));
      if (at > 0 && now - at >= 0 && now - at < JOIN_MARK_TTL_MS) ok = true;
      s.removeItem(joinMarkKey(token));
    } catch {
      /* treat as no mark */
    }
  }
  return ok;
}
export const OPEN_FAILED = 'We could not open this song. Please try again.';
