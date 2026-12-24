// Share links for set lists: the shapes and copy every layer shares. CLIENT-SAFE, import-free.
// The SQL is in lib/set-share-server.ts.

/** 24 random bytes as base64url (migration 051 set_list_shares_token_shape). */
const SHARE_TOKEN = /^[A-Za-z0-9_-]{32}$/;
export const isShareToken = (v: unknown): v is string => typeof v === 'string' && SHARE_TOKEN.test(v);

export const SHARE_NOTE = 'Anyone with this link can see this set’s name, its song names as shown here, and their chords, keys and sections. They can’t change your set.';
/** The same for a copy of someone else's set: a link passes on chords only of songs that are Ready in the sharer's own account. */
export const SHARE_COPY_NOTE = 'People with your link can’t change this set. They see its name, song names, and chords, keys and sections only for songs that are Ready. Chords that came with it aren’t passed on.';
export const CHORDS_UNAVAILABLE = 'Chords aren’t available for this song right now.';
export const SHARE_RATE_LIMIT_MSG = 'You’re opening pages too fast. Wait a minute and try again.';

/**
 * The owner's view: the set's live link (null: sharing is off), and `full` when no one new can join
 * (SHARE_MEMBER_LIMIT), link on or off. Absent while there is room. Never how many, never who.
 */
export type ShareResponse = { share: { path: string } | null; full?: true };

/** One song as a visitor sees it. Never a job id, a link or anything about the owner. */
export type SharedSong = { item_id: string; title: string; available: boolean };
/** Does any song of a shared set show chords? If not, its pages promise none. */
export const anyChords = (songs: readonly SharedSong[]): boolean => songs.some((s) => s.available);
/**
 * `full`: no one new can join (SHARE_MEMBER_LIMIT). Only yes or no: never how many, never who.
 * `demo`: every song is a demo set's (link and name), so none uses a monthly song. Absent otherwise.
 */
export type SharedSet = { name: string; songs: SharedSong[]; full: boolean; demo?: true };
/**
 * What the person looking may know about THEMSELVES in a shared set. `mine`: their own set (own)
 * or the copy they made earlier. `missing`: the items of the shared set that copy does not
 * have, in order (absent when none). `seat`: they joined before, so a full set still lets them in.
 */
export type SharedViewer = { mine: { id: string; own: boolean; missing?: string[] } | null; seat: boolean };

export const sharePath = (token: string): string => `/s/${token}`;
export const sharedSongPath = (token: string, itemId: string): string => `/s/${token}/${itemId}`;
/**
 * The shared page an address names, built again from its token and item id, or null for any other
 * address. Never the given text: what comes back can only be a page of this site.
 */
export function sharedPageOf(pathname: string): string | null {
  const [root, s, token, item, ...rest] = pathname.split('/');
  if (root !== '' || s !== 's' || !isShareToken(token) || rest.length > 0) return null;
  if (item === undefined || item === '') return sharePath(token);
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item) ? sharedSongPath(token, item) : null;
}
export const sharedChordsApi = (token: string, itemId: string): string => `/api/s/${token}/songs/${itemId}/chords`;
