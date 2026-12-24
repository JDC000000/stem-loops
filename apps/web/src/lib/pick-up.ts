// "Pick up where you left off" (Jon 2026-12-22, idea 5 of the 30B thread): the home page shows a
// returning signed-in player the last song they opened, the part they play and one Play button.
//
// WHERE THE DATA COMES FROM (no new table, no new column):
//   * which song: this browser's last-opened map (lib/library.ts LAST_OPENED_KEY, written by
//     components/library/LastOpenedMarker on every /jobs/[id] open). The newest ids go to
//     GET /api/users/me/pick-up, which answers with the newest one the signed-in user OWNS that is
//     done and still kept. A song that has expired or been deleted is simply not answered: no card.
//   * the part: lib/play/presets.ts readPart() (localStorage). The player reads the same key when
//     it opens, so the Play link needs no part parameter: same browser, same part.
//   * a song still being made (29B QA R2): the route also answers the user's newest job that is
//     queued or working (not a demo, still kept). It comes FIRST: "Your song is being made" and
//     "Open it" to its waiting page, so Back from there does not invite sending it twice.
//   * where in the song: lib/play/resume.ts (localStorage, written by the player). None: the card
//     says "Your last song", because it would open at the start.
//
// Pure: no DOM, no fetch. Pinned by test/pick-up.test.mjs.
import { PARTS, partLabel, type Part } from '@/lib/play/presets';
import type { ResumePoint } from '@/lib/play/resume';
import { formatTime } from '@/lib/play/sections';
import { songName } from '@/lib/song-title';

/** How many of the newest opened ids are offered to the server, newest first. */
export const PICK_UP_MAX_IDS = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isJobId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** The ids of a last-opened map, newest first, valid ids only, at most `max`. */
export function pickUpCandidates(lastOpened: Readonly<Record<string, number>>, max: number = PICK_UP_MAX_IDS): string[] {
  return Object.entries(lastOpened)
    .filter(([id, at]) => isJobId(id) && typeof at === 'number' && Number.isFinite(at))
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, max))
    .map(([id]) => id.toLowerCase());
}

/** Parse the route's `ids` parameter: comma-separated uuids, de-duplicated, order kept, capped. */
export function parseIdsParam(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.length > PICK_UP_MAX_IDS * 40) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim().toLowerCase();
    if (isJobId(id) && !out.includes(id)) out.push(id);
    if (out.length >= PICK_UP_MAX_IDS) break;
  }
  return out;
}

const DAY_MS = 86_400_000;

/**
 * Midnight at the start of this week (Monday) in the browser's own time zone, as epoch ms.
 * `now` is a Date so the time zone is the runtime's.
 */
export function localWeekStartMs(now: Date = new Date()): number {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const sinceMonday = (d.getDay() + 6) % 7; // Sunday 0 -> 6, Monday 1 -> 0
  d.setDate(d.getDate() - sinceMonday);
  return d.getTime();
}

/**
 * The week start the server counts from: the browser's own Monday when it is plausible (no more
 * than 8 days back and not in the future), else 7 days ago. Only ever narrows the user's OWN
 * count, so a bad value can do no harm beyond a wrong number for themselves.
 */
export function clampWeekStart(raw: string | null | undefined, nowMs: number): number {
  const n = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (Number.isFinite(n) && n <= nowMs && n >= nowMs - 8 * DAY_MS) return n;
  return nowMs - 7 * DAY_MS;
}

/** The route's answer. `song` null: nothing to pick up (none owned, done and kept). */
export type PickUpSong = { id: string; label: string };
/** `making`: the user's newest song still being made (label null: no title or file name yet). */
export type PickUpMaking = { id: string; label: string | null };
export type PickUpResponse = { song: PickUpSong | null; making?: PickUpMaking | null; minutes_this_week: number };

/** Copy. Plain words; no competitor names. */
export const PICK_UP_KICKER = 'Pick up where you left off';
/** No place is remembered: the song opens at its start, so nothing more is promised. */
export const PICK_UP_KICKER_START = 'Your last song';
export const PICK_UP_PLAY = 'Play';
export const PICK_UP_CONTINUE = 'Continue';
/** A song still being made (29B QA R2): shown in place of the last song, so it is not sent twice. */
export const PICK_UP_MAKING_KICKER = 'Your song is being made';
export const PICK_UP_MAKING_OPEN = 'Open it';
export const PICK_UP_MAKING_TITLE = 'Your song';

export const partLine = (part: Part): string => `Your part: ${partLabel(part)}`;

export type PickUpView = {
  kicker: string;
  /** The song alone when the title names its artist too (lib/song-title.ts). */
  title: string;
  artist: string | null;
  /** "Chorus 1 · 0:47", where the player opens it; null: at the start. */
  place: string | null;
  action: string;
  /** Null when no part is remembered: the line is left out. */
  part: string | null;
  href: string;
  /** True: a song still being made, not the last song played. */
  making?: boolean;
};

/** What the card shows, or null when there is nothing to show. */
/** The card's height in px the last time this device showed it ('0': nothing to show); read before paint by the landing boot script. */
export const PICK_UP_SHOWN_KEY = 'sl-pick-up-shown';
/** Set on <html> before first paint when the card is expected: its space is held above the paste box. */
export const PICK_UP_EXPECTED_CLASS = 'pick-up-expected';

export function pickUpView(res: unknown, part: Part | null, resumeOf: (jobId: string) => ResumePoint | null = () => null): PickUpView | null {
  const r = res as Partial<PickUpResponse> | null | undefined;
  const making = r?.making;
  if (making && isJobId(making.id)) {
    const label = typeof making.label === 'string' && making.label.trim() ? making.label.trim() : PICK_UP_MAKING_TITLE;
    const n = songName(label);
    return {
      kicker: PICK_UP_MAKING_KICKER,
      title: n.song,
      artist: n.artist,
      place: null,
      action: PICK_UP_MAKING_OPEN,
      part: null,
      href: `/jobs/${encodeURIComponent(making.id)}`,
      making: true,
    };
  }
  const song = r?.song;
  if (!song || !isJobId(song.id)) return null;
  const title = typeof song.label === 'string' && song.label.trim() ? song.label.trim() : 'Your last song';
  const p = part && (PARTS as readonly string[]).includes(part) ? part : null;
  const at = resumeOf(song.id);
  const name = songName(title);
  return {
    kicker: at ? PICK_UP_KICKER : PICK_UP_KICKER_START,
    title: name.song,
    artist: name.artist,
    place: at ? `${at.name} \u00b7 ${formatTime(at.atSec)}` : null,
    action: at ? PICK_UP_CONTINUE : PICK_UP_PLAY,
    part: p ? partLine(p) : null,
    href: `/jobs/${encodeURIComponent(song.id)}`,
  };
}
