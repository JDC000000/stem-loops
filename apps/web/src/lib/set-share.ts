// Share links for set lists: the shapes and copy every layer shares. CLIENT-SAFE, import-free.
// The SQL is in lib/set-share-server.ts.

/** 24 random bytes as base64url (migration 051 set_list_shares_token_shape). */
const SHARE_TOKEN = /^[A-Za-z0-9_-]{32}$/;
export const isShareToken = (v: unknown): v is string => typeof v === 'string' && SHARE_TOKEN.test(v);

export const SHARE_NOTE = 'Anyone with this link can see this set’s name, its song names as shown here, and their chords, keys and sections. They can’t change your set.';
export const CHORDS_UNAVAILABLE = 'Chords aren’t available for this song right now.';
export const SHARE_RATE_LIMIT_MSG = 'You’re opening pages too fast. Wait a minute and try again.';

/** The owner's view of a set's live link (null: sharing is off). */
export type ShareLink = { path: string };
export type ShareResponse = { share: ShareLink | null };

/** One song as a visitor sees it. Never a job id, a link or anything about the owner. */
export type SharedSong = { item_id: string; title: string; available: boolean };
/** `full`: no one new can join (SHARE_MEMBER_LIMIT). Only yes or no: never how many, never who. */
export type SharedSet = { name: string; songs: SharedSong[]; full: boolean };
/**
 * What the person looking may know about THEMSELVES in a shared set. `mine`: their own set (own)
 * or the copy they made earlier. `missing`: how many songs of the shared set that copy does not
 * have (absent when none). `seat`: they joined before, so a full set still lets them in.
 */
export type SharedViewer = { mine: { id: string; own: boolean; missing?: number } | null; seat: boolean };

export const sharePath = (token: string): string => `/s/${token}`;
export const sharedSongPath = (token: string, itemId: string): string => `/s/${token}/${itemId}`;
export const sharedChordsApi = (token: string, itemId: string): string => `/api/s/${token}/songs/${itemId}/chords`;
