// 27C PR-2 (Jon 12-12, via session 27A on #414): the loading notice's words.
//
// While the stems download and decode (~20 s on a phone) the chords are already on the
// stage (~2 s). So when the song HAS chords the notice says so: "Chords ready · loading
// audio…". Without chords it keeps today's "Loading the stems…". Plain, short (<= 8
// words), neutral notice tokens (never amber or lime: brand rules).
//
// Stem progress (" (3 of 6)") is rendered only when BOTH counts are present and sane.
// Today nothing passes them; when the Phase {kind:'loading', loaded, total} change lands
// (session 27A), PlayerScreen's one call passes phase.loaded / phase.total and the count
// shows, with no change here.

export const LOADING_STEMS_TEXT = 'Loading the stems…';
export const CHORDS_READY_TEXT = 'Chords ready · loading audio…';

export interface LoadingNoticeInput {
  readonly hasChords: boolean;
  readonly loaded?: number | null;
  readonly total?: number | null;
}

export function loadingNoticeText({ hasChords, loaded, total }: LoadingNoticeInput): string {
  const text = hasChords ? CHORDS_READY_TEXT : LOADING_STEMS_TEXT;
  const counted =
    typeof loaded === 'number' &&
    typeof total === 'number' &&
    Number.isInteger(loaded) &&
    Number.isInteger(total) &&
    total > 0 &&
    loaded >= 0 &&
    loaded <= total;
  return counted ? `${text} (${loaded} of ${total})` : text;
}
