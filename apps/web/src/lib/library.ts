// The /history page's list: the signed-in user's LIBRARY (GET /api/library, from the
// database, owner-scoped on the server) merged with this browser's anonymous history
// (lib/history.ts, localStorage).
//
// Jon, 2026-11-15: Free = 24 hours. Pro and Studio = kept while subscribed, plus 30 days'
// grace after the subscription ends. Users build a LIBRARY of songs.
//
// Phase B, B1 (migration 043; US 1.8, 5.2-5.4): the library keeps every song. After its audio
// is deleted a song stays as an EXPIRED row (title, BPM · key, "Audio expired") with a Re-make
// (a link: one tap, uses one of your songs) or "Upload again" (an upload). Search on title
// (and artist, for the demo songs only); sort by Recent (last opened on this browser, else
// created) / A–Z (design audit #11 dropped Newest).
//
// Pure and free of `@/` imports so src/lib/library.test.mjs can load it directly.
import { jobLabel, shortSource } from './job-label.ts';
import { RETENTION_MS } from './retention.ts';
import { DID_NOT_FINISH } from './song-state.ts';
import { songThumbnailUrl } from './song-thumb.ts';
import { demoForJobId } from './demo-catalog.ts';
import { spellKey } from './play/notation.ts';
import type { PlanCode } from './billing/types.ts';

/** One `songs` row of GET /api/library. `expires_at` is the song's real deletion time. */
export type LibraryRow = {
  id: string;
  title?: string | null;
  original_filename?: string | null;
  youtube_url?: string | null;
  /** Usually empty on recent rows (P5.1); the thumbnail falls back to youtube_url. */
  video_id?: string | null;
  /** jobs.bpm is NUMERIC: `pg` returns it as text, e.g. "102". */
  bpm?: number | string | null;
  musical_key?: string | null;
  status?: string;
  created_at: string;
  expires_at: string;
  /** Demo song (migration 040): its expires_at is 2099-12-31. */
  is_demo?: boolean;
};

/** One `entries` row of GET /api/library: a song whose audio is gone (migration 043). */
export type LibraryEntryRow = {
  entry_id: string;
  input_kind?: string | null;
  youtube_url?: string | null;
  original_filename?: string | null;
  title?: string | null;
  video_id?: string | null;
  bpm?: number | null;
  musical_key?: string | null;
  created_at: string;
};

/** A browser-history entry (lib/history.ts HistoryEntry). */
export type BrowserEntry = { id: string; at: number };

export type SongState = 'ready' | 'processing' | 'failed' | 'expired' | 'unknown';

export type ListedSong = {
  /** Unique per row (a job id, or `entry:<entry id>`). */
  key: string;
  /** The job id, or null for an expired entry (it has no job). */
  id: string | null;
  /** The library entry id: what Re-make and Remove take. Expired rows only. */
  entryId: string | null;
  label: string;
  /** "102 BPM · A major", or whichever half is known; null when neither is. */
  meta: string | null;
  createdAtMs: number;
  /** When it is deleted. Library: the server's deadline. Browser-only: at + 24 h. Expired: null. */
  expiresAtMs: number | null;
  source: 'library' | 'browser' | 'entry';
  /** A demo song (migration 040). Library rows only. */
  isDemo: boolean;
  /** i.ytimg.com thumbnail for a linked song (P5.1), else null. */
  thumbUrl: string | null;
  /**
   * What the row can do (QA A-06): 'ready' plays, 'processing' is on its way,
   * 'failed' never plays (the list shows a status chip and no thumbnail), 'expired' has no
   * audio left (Re-make or Upload again). 'unknown' for a browser-only entry.
   */
  state: SongState;
  /** An expired upload: offers "Upload again", never Re-make. */
  isUpload: boolean;
  /** Lower-cased, accent-folded text that search matches (title; + artist for a demo song). */
  searchText: string;
};

/** jobs.status (TSD §6.3) -> what the list says about the row. */
export function songState(status: string | null | undefined): SongState {
  if (status === 'done') return 'ready';
  if (status === 'failed') return 'failed';
  if (typeof status === 'string' && status) return 'processing';
  return 'unknown';
}

/** The chip a row carries, or null for a playable (or unknown) one. */
export function stateChip(state: SongState): string | null {
  if (state === 'failed') return DID_NOT_FINISH;
  if (state === 'processing') return 'Processing';
  if (state === 'expired') return AUDIO_EXPIRED;
  return null;
}

/** "102 BPM · E♭ major", the key spelled as in the player. BPM is rounded; either half may be missing. */
export function bpmKey(bpm: number | string | null | undefined, key: string | null | undefined): string | null {
  // jobs.bpm is NUMERIC, which `pg` returns as text ("102"); library_entries.bpm is REAL (a number).
  const n = typeof bpm === 'number' ? bpm
    : typeof bpm === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(bpm) ? Number(bpm) : NaN;
  const b = Number.isFinite(n) && n > 0 && Math.round(n) > 0 ? `${Math.round(n)} BPM` : null;
  const k = typeof key === 'string' && key.trim() ? (spellKey(key)?.text ?? key.trim()) : null;
  return b && k ? `${b} · ${k}` : b ?? k;
}

/** Search normal form: lower case, accents and curly quotes folded, spaces collapsed. */
export function searchFold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const ms = (iso: string): number => {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : NaN;
};

const titleOf = (r: { title?: string | null; original_filename?: string | null; youtube_url?: string | null; id: string }) =>
  // A link with no title yet is listed as "YouTube song", not the raw URL or a video ID (QA A-06, design audit #12).
  r.title?.trim() || r.original_filename?.trim() ? jobLabel(r) : r.youtube_url?.trim() ? shortSource(r.youtube_url) : jobLabel(r);

/**
 * Library songs (server deadline, human label) first-class; expired entries (no audio) next;
 * browser-only entries kept with Free's 24 h clock (they are anonymous jobs, or not this
 * account's). A browser entry for an id the library also has is dropped: the library row is
 * the truth. Expired JOB rows are left out (their entry, if any, is the row). Newest first.
 */
export function listedSongs(
  library: readonly LibraryRow[] | null,
  browser: readonly BrowserEntry[],
  nowMs: number = Date.now(),
  entries: readonly LibraryEntryRow[] = [],
): ListedSong[] {
  const out = new Map<string, ListedSong>();
  for (const r of library ?? []) {
    const createdAtMs = ms(r.created_at);
    const expiresAtMs = ms(r.expires_at);
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
    const state = songState(r.status);
    const label = titleOf(r);
    const isDemo = r.is_demo === true;
    const demo = isDemo ? demoForJobId(r.id) : null;
    out.set(r.id, {
      key: r.id, id: r.id, entryId: null, label, meta: bpmKey(r.bpm, r.musical_key), createdAtMs, expiresAtMs,
      source: 'library', isDemo,
      // A failed song shows no video still: nothing about the row may look playable.
      thumbUrl: state === 'failed' ? null : songThumbnailUrl(r),
      state, isUpload: false,
      searchText: searchFold(demo ? `${label} ${demo.artist}` : label),
    });
  }
  for (const e of entries) {
    const createdAtMs = ms(e.created_at);
    if (!Number.isFinite(createdAtMs) || !e.entry_id) continue;
    const label = titleOf({ ...e, id: e.youtube_url ?? 'Your song' });
    const key = `entry:${e.entry_id}`;
    out.set(key, {
      key, id: null, entryId: e.entry_id, label, meta: bpmKey(e.bpm, e.musical_key), createdAtMs, expiresAtMs: null,
      source: 'entry', isDemo: false, thumbUrl: songThumbnailUrl(e), state: 'expired',
      isUpload: !e.youtube_url, searchText: searchFold(label),
    });
  }
  for (const b of browser) {
    if (out.has(b.id)) continue;
    const expiresAtMs = b.at + RETENTION_MS;
    if (expiresAtMs <= nowMs) continue;
    out.set(b.id, {
      key: b.id, id: b.id, entryId: null, label: b.id, meta: null, createdAtMs: b.at, expiresAtMs, source: 'browser',
      isDemo: false, thumbUrl: null, state: 'unknown', isUpload: false, searchText: searchFold(b.id),
    });
  }
  return Array.from(out.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/** Songs whose title (or a demo song's artist) contains every word of `query`. */
export function filterSongs(songs: readonly ListedSong[], query: string): ListedSong[] {
  const words = searchFold(query).split(' ').filter(Boolean);
  if (!words.length) return songs.slice();
  return songs.filter((s) => words.every((w) => s.searchText.includes(w)));
}

// Design audit 2026-11-30, #11: no "Newest" (by created) beside Recent (by last opened); a user
// could not tell the two apart.
export type SortMode = 'recent' | 'az';
export const SORT_LABELS: Readonly<Record<SortMode, string>> = { recent: 'Recent', az: 'A–Z' };

/**
 * Recent: by when the song was last OPENED on this browser (the /jobs/[id] marker), falling
 * back to when it was made, newest first. A–Z: by title.
 * Expired rows have no job id, so for them Recent is when they were made.
 */
export function sortSongs(songs: readonly ListedSong[], mode: SortMode, lastOpened: Readonly<Record<string, number>> = {}): ListedSong[] {
  const out = songs.slice();
  if (mode === 'az') return out.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) || b.createdAtMs - a.createdAtMs);
  const at = (s: ListedSong) => {
    const opened = s.id ? lastOpened[s.id] : undefined;
    return typeof opened === 'number' && Number.isFinite(opened) ? Math.max(opened, s.createdAtMs) : s.createdAtMs;
  };
  return out.sort((a, b) => at(b) - at(a) || b.createdAtMs - a.createdAtMs);
}

// ── last opened (localStorage; written by components/library/LastOpenedMarker) ──
export const LAST_OPENED_KEY = 'sl-last-opened';
const LAST_OPENED_MAX = 200;

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export function readLastOpened(store: KV | null | undefined): Record<string, number> {
  try {
    const raw = store?.getItem(LAST_OPENED_KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(v as Record<string, unknown>)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
    return out;
  } catch {
    return {};
  }
}

/** Record that job `id` was opened at `nowMs`; keeps the newest LAST_OPENED_MAX ids. */
export function recordLastOpened(store: KV | null | undefined, id: string, nowMs: number = Date.now()): void {
  if (!store || !/^[0-9a-f-]{36}$/i.test(id)) return;
  try {
    const m = readLastOpened(store);
    m[id] = nowMs;
    const kept = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, LAST_OPENED_MAX);
    store.setItem(LAST_OPENED_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or blocked: Recent falls back to created_at.
  }
}

/** Copy (Phase B, B1). */
export const AUDIO_EXPIRED = 'Audio expired';
/** The same words in the library and in a set (SetListView): the button, and what it costs beside it. */
export const REMAKE_LABEL = 'Make it again';
export const REMAKE_COST = 'Uses 1 of your monthly songs';
export const REMAKE_BUSY_LABEL = 'Starting…';
export const UPLOAD_AGAIN_LABEL = 'Upload again';
export const UPLOAD_AGAIN_MSG = 'This song was an upload. Upload the file again to play it.';
export const REMOVE_NOTE = 'Its link, title, BPM and key are deleted. This can’t be undone.';

/**
 * The retention line under the page heading (design audit 2026-11-30, #1). Free's figure stays
 * exact (PB-1): 7 days signed in (FREE_RETENTION_HOURS), 24 hours signed out (RETENTION_HOURS).
 * One line only: the full policy (what is kept, Pro and Studio's 30 days) is on
 * /help (components/landing/faq.tsx) and /pricing (lib/pricing-copy.ts RETENTION).
 */
export const LIBRARY_NOTE_SIGNED_IN = 'On Free, audio is deleted after 7 days. Download what you want to keep.';
export const LIBRARY_NOTE_SIGNED_OUT = 'Files are deleted after 24 hours.';

/** The paid plan codes (lib/billing/types.ts PlanCode minus 'free'; plans.code, migrations 013/034). */
const PAID_PLAN_CODES: ReadonlySet<string> = new Set<Exclude<PlanCode, 'free'>>(['pro', 'studio']);

/** True only for a known paid plan code. Anything else (free, null, a failed read, an
 *  unexpected string) is not paid. */
export function isPaidPlanCode(planCode: unknown): boolean {
  return typeof planCode === 'string' && PAID_PLAN_CODES.has(planCode);
}

/**
 * Which retention note /history shows (27C S3, Jon 2026-12-13). Signed out: the signed-out
 * note. Signed in on Free: the Free note, unchanged. Signed in on a paid plan: no note (null);
 * Free's 24 h does not apply to them. `planCode` is the EFFECTIVE plan (`plan_code` of
 * GET /api/entitlements, the plan the gates enforce, as /account shows it). An unknown plan
 * (the read failed, or an unexpected value) gets the Free note: the safe default, so the 24 h
 * warning is never hidden from someone who may be on Free. While the plan read is still
 * PENDING, /history shows no note at all (historyRetentionNote below, PR-20).
 */
export function libraryRetentionNote(signedIn: boolean, planCode: unknown): string | null {
  if (!signedIn) return LIBRARY_NOTE_SIGNED_OUT;
  return isPaidPlanCode(planCode) ? null : LIBRARY_NOTE_SIGNED_IN;
}

/** What /history knows of the library read (its `LibraryState` kinds). */
export type LibraryReadKind = 'loading' | 'ok' | 'signed_out' | 'error';

/**
 * The plan read (GET /api/entitlements) as /history holds it: `pending` until it answers;
 * `known` with a 2xx body's string `plan_code`; `failed` for a non-2xx answer, a body with no
 * string `plan_code`, a thrown fetch, or no answer within the page's bound (8 s, PR-20 R2).
 */
export type PlanRead = { kind: 'pending' } | { kind: 'known'; code: string } | { kind: 'failed' };

/**
 * The retention note /history shows NOW (PR-20, 28C; Fable R1 finding 4 on #925, Jon
 * 2026-12-14). No note until the page knows which note is true, so a paid viewer never sees
 * the Free note flash and then vanish (the painted rows jumped 56-76 px on phones):
 *   - library read still loading (signed in or not is unknown): no note;
 *   - signed out (no session cookie, 401) or the library read failed: the signed-out note,
 *     unchanged (R1 #609: never signed-in copy without a signed-in read);
 *   - signed in, plan read still pending: no note;
 *   - signed in, plan known: libraryRetentionNote (pro/studio: none; anything else: Free note);
 *   - signed in, plan read FAILED: the Free note. A paid viewer reading "On Free, audio is
 *     deleted after 24 hours" (a true sentence about Free, and /account shows their plan) costs
 *     less than a Free viewer losing audio with no warning; the 24 h warning is never hidden
 *     from someone who may be on Free.
 */
export function historyRetentionNote(lib: LibraryReadKind, plan: PlanRead): string | null {
  if (lib === 'loading') return null;
  if (lib !== 'ok') return LIBRARY_NOTE_SIGNED_OUT;
  if (plan.kind === 'pending') return null;
  return libraryRetentionNote(true, plan.kind === 'known' ? plan.code : null);
}

// ── row extras (29B walk FINDINGS row 14) ──
// A Free viewer read "Download what you want to keep" above a row that said only "A minor":
// no date and no download control. An own, ready song now carries "Audio kept until <date>"
// (Free only: the date the server deletes its audio, `expires_at`; a date, not a countdown) and
// a "Download loops" link to /loops?job=<id> (the page the nav's "Download loops" opens; the
// job page's link uses the same ?job= preselect, app/loops/page.tsx).

export const DOWNLOAD_LOOPS_LABEL = 'Download loops';

/** True when /history shows the signed-in Free note: the rows then carry the kept-until date. */
export function freeClockShown(lib: LibraryReadKind, plan: PlanRead): boolean {
  return historyRetentionNote(lib, plan) === LIBRARY_NOTE_SIGNED_IN;
}

/** An own song of this account whose audio is ready (not a demo, not a browser-only id). */
function ownReady(s: ListedSong): s is ListedSong & { id: string } {
  return s.source === 'library' && !s.isDemo && s.state === 'ready' && typeof s.id === 'string' && /^[0-9a-f-]{36}$/i.test(s.id);
}

/** "/loops?job=<id>" for an own ready song, else null (no link). */
export function loopsHref(s: ListedSong): string | null {
  return ownReady(s) ? `/loops?job=${encodeURIComponent(s.id)}` : null;
}

/**
 * "Audio kept until Dec 31" for an own ready song on Free, else null (paid, unknown deadline,
 * a demo, a browser-only entry, or one that is processing or failed). `timeZone` is for tests;
 * the browser's own zone otherwise.
 */
export function keptUntilLine(s: ListedSong, free: boolean, timeZone?: string): string | null {
  if (!free || !ownReady(s) || typeof s.expiresAtMs !== 'number' || !Number.isFinite(s.expiresAtMs)) return null;
  const day = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(s.expiresAtMs);
  return `Audio kept until ${day}`;
}
