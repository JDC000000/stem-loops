// 27C PR-2 (Jon 12-12, via session 27A on #414): the loading notice's words.
//
// While the stems download and decode (~20 s on a phone) the chords are already on the
// stage (~2 s). So when the song HAS chords the notice says so: "Chords ready · loading
// audio…". Without chords it keeps today's "Loading the stems…". Plain, short (<= 8
// words), neutral notice tokens (never amber or lime: brand rules).
//
// Stem progress ("(3 of 6)") is a SEPARATE node, never part of the notice text. The notice
// text sits in a role="status" live node; a count inside it would change once per stem and a
// screen reader would read the whole notice again each time ("Chords ready · loading audio…
// (1 of 6)", "… (2 of 6)", …). So the live node changes at most once ("Loading the stems…" ->
// "Chords ready · loading audio…"), and PlayerScreen renders the count beside it as a NON-live
// role="progressbar" (aria-valuemin 0, aria-valuemax total, aria-valuenow loaded, aria-label
// "Loading audio"): assistive tech can read the progress when it visits it, without hearing
// it on every stem (R5, external review R03.2 P2-07).
// The counts are real since 27A #920: Player sets Phase {kind:'loading', loaded, total} from
// loadStems' onProgress (0 of 6 at the start). They show only when BOTH numbers are sane
// (whole numbers, 0 <= loaded <= total, total > 0).

export const LOADING_STEMS_TEXT = 'Loading the stems…';
export const CHORDS_READY_TEXT = 'Chords ready · loading audio…';

/** The words of the loading notice (the live text). Never carries a stem count. */
export function loadingNoticeText({ hasChords }: { readonly hasChords: boolean }): string {
  return hasChords ? CHORDS_READY_TEXT : LOADING_STEMS_TEXT;
}

export interface StemCountInput {
  readonly loaded?: unknown;
  readonly total?: unknown;
}

export interface StemProgress {
  readonly loaded: number;
  readonly total: number;
  /** The visible count, "(3 of 6)". */
  readonly text: string;
}

/** The stem progress when both counts are sane whole numbers; otherwise null (nothing shown). */
export function loadingProgress({ loaded, total }: StemCountInput): StemProgress | null {
  const counted =
    typeof loaded === 'number' &&
    typeof total === 'number' &&
    Number.isInteger(loaded) &&
    Number.isInteger(total) &&
    total > 0 &&
    loaded >= 0 &&
    loaded <= total;
  return counted ? { loaded, total, text: `(${loaded} of ${total})` } : null;
}

/** "(3 of 6)" when both counts are sane whole numbers; otherwise null (nothing shown). */
export function loadingStemCount(counts: StemCountInput): string | null {
  return loadingProgress(counts)?.text ?? null;
}
