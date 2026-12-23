// Set sharing step 2 (join and copy): what the routes answer and what the page says. CLIENT-SAFE,
// import-free. The SQL is in lib/set-share-join-server.ts.
//
// POST /api/s/:token/join                      no body. JoinResponse (201 joined, 200 already in it).
// GET  /api/set-lists/:id/items/:item/chords   ItemChordsResponse, for an item of the caller's own set.
// POST /api/set-lists/:id/items/:item/audio    no body. MakeAudioResponse: the link song's audio,
//                                              made in the caller's account. It counts as one of
//                                              their songs, by the same rules as a pasted link.
// POST /api/set-lists/:id/catch-up             no body. CatchUpResponse: the songs the owner added
//                                              since, put at the end of the caller's copy.
// Every refusal is { error_code, message }. Show `message`: it is the plain sentence.

/** At most this many different bandmates per set, over every link it ever had. */
export const SHARE_MEMBER_LIMIT = 6;

/** The owner's share box: how many can join, and when no one else can. */
export const SHARE_LIMIT_NOTE = `Up to ${SHARE_MEMBER_LIMIT} bandmates can join and get their own copy.`;
export const SHARE_FULL_NOTE = `This set is full: ${SHARE_MEMBER_LIMIT} bandmates have joined, so no one else can. A new link does not make more room.`;

export const joinApi = (token: string): string => `/api/s/${token}/join`;
export const itemChordsApi = (setId: string, itemId: string): string => `/api/set-lists/${setId}/items/${itemId}/chords`;
export const itemAudioApi = (setId: string, itemId: string): string => `/api/set-lists/${setId}/items/${itemId}/audio`;

export const catchUpApi = (setId: string): string => `/api/set-lists/${setId}/catch-up`;

export type JoinResponse = {
  /** The caller's own set: open /sets/<id>. The name can end in " (2)" when theirs was taken. */
  set: { id: string; name: string };
  /** True when this tap made the copy. False: they already had it, or it is their own link. */
  joined: boolean;
  /** True when the caller owns the shared set (nothing was copied). */
  own: boolean;
};

export type JoinErrorCode =
  | 'BAD_ORIGIN' // 403
  | 'RATE_LIMITED' // 429, with Retry-After
  | 'AUTH_REQUIRED' // 401
  | 'NOT_FOUND' // 404: the link is off, unknown or malformed
  | 'SHARE_FULL' // 409: SHARE_MEMBER_LIMIT people already joined
  | 'SET_LIST_LIMIT' // 409: the caller has no room for one more set list
  | 'INTERNAL_ERROR'; // 500

/** The refusals the page can meet, in plain words (BAD_ORIGIN never reaches a real page). */
export const JOIN_COPY: Readonly<Record<Exclude<JoinErrorCode, 'BAD_ORIGIN'>, string>> = {
  RATE_LIMITED: 'You’re tapping too fast. Wait a minute and try again.',
  AUTH_REQUIRED: 'Sign in to save this set to your account.',
  NOT_FOUND: 'This link doesn’t work anymore. Ask your bandmate for a new one.',
  SHARE_FULL: `This set already has ${SHARE_MEMBER_LIMIT} bandmates, so no one else can join. You can still look at it here.`,
  SET_LIST_LIMIT: 'You already have 50 set lists. Delete one, then tap again.',
  INTERNAL_ERROR: 'We could not save this set. Please try again.',
};

/** `added`: the new items' ids, in order. Empty when there was nothing left to add (a second tap). */
export type CatchUpResponse = { added: string[] };
export type CatchUpErrorCode =
  | 'RATE_LIMITED' // 429, with Retry-After
  | 'AUTH_REQUIRED' // 401
  | 'NOT_FOUND' // 404: not the caller's copy, or the link or the set it came from is gone
  | 'SET_LIST_FULL' // 409: they do not all fit under MAX_SET_LIST_SONGS; none is added
  | 'INTERNAL_ERROR'; // 500
export const CATCH_UP_COPY: Readonly<Record<CatchUpErrorCode, string>> = {
  // Counted per network, with everyone else on it: one tap can meet it.
  RATE_LIMITED: 'Too many requests just now. Wait a minute and try again.',
  AUTH_REQUIRED: 'Sign in to add these songs.',
  NOT_FOUND: 'These songs can’t be added now. The set they’re from may not be shared any more.',
  SET_LIST_FULL: 'A set holds up to 200 songs, and these don’t all fit in yours. Take some out with “Edit this set”, then try again.',
  INTERNAL_ERROR: 'Those songs weren’t added. Please try again.',
};

export type ChartSegment = { start_sec: number; end_sec: number; label: string; confidence: number };
/** The same payload as the public chords route (lib/set-share-server.ts SharedChords). */
export type ItemChordsResponse =
  | { available: false }
  | {
      available: true;
      segments: ChartSegment[];
      musical_key: string | null;
      beat_grid: import('./play/sections').BeatGrid | null;
      sections: import('./play/types').LoopRegion[];
    };
/** 401 AUTH_REQUIRED, 404 NOT_FOUND (not an item of the caller's set), 429 RATE_LIMITED, 500. */
export type ItemChordsErrorCode = 'AUTH_REQUIRED' | 'NOT_FOUND' | 'RATE_LIMITED' | 'INTERNAL_ERROR';

/** `id` is the caller's own song: open the player with playHref(id, setId). 201 new, 200 already there. */
export type MakeAudioResponse = { id: string; status?: 'queued' };
/** 409: an uploaded song has no link to make audio from. */
export const NO_LINK = 'NO_LINK';
export const NO_LINK_MSG = 'This song has no link, so we can’t make its audio here. To play it, upload the song yourself and add it to this set. It goes in as a new song at the end, so you can then take this one out with “Edit this set”.';
/** The other refusals of the audio route are a pasted link's own: 402, 403, 429 and 503. */
