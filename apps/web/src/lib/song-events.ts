// Sent on `window` after a song is deleted, so a card on the same page can stop offering it
// (components/library/SongRemoval.tsx sends it, components/landing/PickUpCard.tsx listens).
// Its own file: the home page's card must not pull in the list's code.
export const SONG_DELETED_EVENT = 'sl-song-deleted';
