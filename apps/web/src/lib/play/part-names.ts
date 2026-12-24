/**
 * The names a person gives a song's parts: "Rename parts" (Phase C C3; Jon PC-1 + PC-3,
 * 2026-11-23) and the one-tap fix (Jon, 2026-12-23).
 *
 * This file holds the rules and the DEVICE copy: localStorage, one entry per job, so a name
 * never leaks to another song. On a song the signed-in user owns, names are saved to the
 * account instead and the device only holds what has not been sent yet (./part-name-sync).
 *
 * Sections default to neutral or detected names ("Section 1", "Chorus 2?"; nameRegions in
 * ./sections). A saved name replaces the default wherever the screen names a part; the start
 * time is never part of it.
 *
 * Keyed by the section's START in milliseconds (not its index): if the section list is
 * re-derived with a part added or dropped earlier in the song, a name stays with the music it
 * was given to. Corrected bar lines can move a start a little, so a name goes to the NEAREST
 * part start within PART_MATCH_MS.
 *
 * Every storage call is wrapped: private mode, a full quota or a missing `localStorage`
 * (server render) just means "no saved names".
 *
 * Relative imports WITH the .ts extension: node:test loads this file directly.
 */
import { sectionNames } from './sections.ts';
import type { LoopRegion } from './types.ts';

/** Longest custom name, in characters (after trimming). */
export const MAX_PART_NAME_LEN = 24;
/** One entry per job: `sl.play.partNames.v1:<jobId>` -> JSON `{ "<start ms>": "name" }`. */
export const PART_NAMES_KEY_PREFIX = 'sl.play.partNames.v1:';
/** Names waiting to be sent to the account (./part-name-sync), one entry per job. */
export const PART_NAMES_PENDING_KEY_PREFIX = 'sl.play.partNames.pending.v1:';
/** The names offered in one tap. Each is also a detected label's display name (./sections). */
export const PART_CHOICES = ['Intro', 'Verse', 'Chorus', 'Bridge', 'Solo', 'Breakdown', 'Instrumental', 'Outro'] as const;
/** A name belongs to the nearest part that starts within this many milliseconds of it. */
export const PART_MATCH_MS = 1500;
/** A change this close to a saved name's date counts as the newer one: device clocks differ a little. */
export const CLOCK_SLACK_MS = 5000;
/** At most this many saved names per song (enforced by the part-fixes route). */
export const MAX_PART_FIXES = 100;
/** Longest detected label the route stores beside a name (migration 053). */
export const MAX_MODEL_LABEL_LEN = 40;
/** The latest part start the route accepts: 24 h (migration 053). */
const MAX_PART_START_MS = 86_400_000;

export const isPartStartMs = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_PART_START_MS;

export type PartNameMap = Readonly<Record<string, string>>;

/** One change to one part's name; `name` null puts the default back. */
export interface PartNameEdit {
  /** The map key: the saved name's own key when the part has one, else partNameSlot. */
  readonly slot: string;
  readonly name: string | null;
  /** What the detector said for this part, when it said something. */
  readonly label?: string | null;
  readonly confidence?: number | null;
}

/** The minimal Storage surface used here (so tests can pass a fake). */
export interface NameStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const partNamesKey = (jobId: string): string => `${PART_NAMES_KEY_PREFIX}${jobId}`;

/**
 * Remove every saved part name on this browser (all jobs; sign-out and account deletion, #801).
 * Keys are collected before removing so a live Storage's shifting indices skip nothing. Throws
 * when storage is blocked; the caller (lib/forget-local-state) treats that as nothing to clear.
 */
export function clearAllPartNames(storage: Pick<Storage, 'length' | 'key' | 'removeItem'>): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null && (k.startsWith(PART_NAMES_KEY_PREFIX) || k.startsWith(PART_NAMES_PENDING_KEY_PREFIX))) keys.push(k);
  }
  for (const k of keys) storage.removeItem(k);
}

/** The map key for a section: its start in whole MILLISECONDS (two parts that start in the same second keep separate names). */
export const partNameSlot = (region: Pick<LoopRegion, 'startSec'>): string => String(Math.max(0, Math.round(region.startSec * 1000)));

/** Trim, collapse inner whitespace (and control character) runs, cap at MAX_PART_NAME_LEN. "" = use the default. */
export function sanitizePartName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return Array.from(raw.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, MAX_PART_NAME_LEN).join('').trim();
}

export function defaultStorage(): NameStorage | null {
  try {
    return (globalThis.localStorage as NameStorage | undefined) ?? null;
  } catch {
    return null;
  }
}

/** The saved names for `jobId`; `{}` for nothing saved, bad JSON or no storage. */
export function readPartNames(jobId: string, storage: NameStorage | null = defaultStorage()): PartNameMap {
  if (!jobId || !storage) return {};
  try {
    const raw = storage.getItem(partNamesKey(jobId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const name = sanitizePartName(v);
      if (name) out[k] = name;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Save `names` for `jobId` (empty entries dropped; an empty map removes the
 * key). Returns false when the browser refused, so the screen can say so.
 */
export function writePartNames(jobId: string, names: PartNameMap, storage: NameStorage | null = defaultStorage()): boolean {
  if (!jobId || !storage) return false;
  try {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(names)) {
      const name = sanitizePartName(v);
      if (name) clean[k] = name;
    }
    if (Object.keys(clean).length === 0) storage.removeItem(partNamesKey(jobId));
    else storage.setItem(partNamesKey(jobId), JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

/**
 * For each of `starts`, the index of the entry of `others` it belongs to, or -1. The closest
 * pairs are matched first, within PART_MATCH_MS, and each entry is used at most once.
 */
export function matchStarts(starts: readonly number[], others: readonly number[]): number[] {
  const pairs: { i: number; j: number; gap: number }[] = [];
  starts.forEach((a, i) =>
    others.forEach((b, j) => {
      const gap = Math.abs(a - b);
      if (gap <= PART_MATCH_MS) pairs.push({ i, j, gap });
    }),
  );
  pairs.sort((x, y) => x.gap - y.gap || x.i - y.i || x.j - y.j);
  const out = starts.map(() => -1);
  const used = new Set<number>();
  for (const { i, j } of pairs) {
    if (out[i] !== -1 || used.has(j)) continue;
    out[i] = j;
    used.add(j);
  }
  return out;
}

/** For each section, the key of its saved name in `custom`, or null when it has none. */
export function savedSlots(regions: readonly LoopRegion[], custom: PartNameMap): (string | null)[] {
  const keys = Object.keys(custom);
  return matchStarts(regions.map((r) => Number(partNameSlot(r))), keys.map(Number)).map((j) => (j < 0 ? null : keys[j]));
}

const isChoice = (name: string | null): boolean => name !== null && (PART_CHOICES as readonly string[]).includes(name);

/**
 * Display names. A saved name that is one of PART_CHOICES counts as a sure detected label, so
 * it loses the "?" and is numbered with the others ("Chorus 1", "Chorus 2"). Any other saved
 * name is shown as typed.
 */
export function applyPartNames(regions: readonly LoopRegion[], custom: PartNameMap): string[] {
  const saved = savedSlots(regions, custom).map((k) => (k === null ? null : custom[k]));
  const names = sectionNames(
    regions.map((r, i) => (isChoice(saved[i]) ? { label: saved[i] as string, confidence: 1, detected: true } : r)),
  );
  return names.map((n, i) => (saved[i] !== null && !isChoice(saved[i]) ? (saved[i] as string) : n));
}

/** The change that gives section `i` the name `name` (null = back to the default). */
export function partNameEdit(regions: readonly LoopRegion[], custom: PartNameMap, i: number, name: string | null): PartNameEdit {
  const { label, confidence: c } = regions[i];
  return {
    slot: savedSlots(regions, custom)[i] ?? partNameSlot(regions[i]),
    name,
    label: label?.slice(0, MAX_MODEL_LABEL_LEN) || null,
    confidence: typeof c === 'number' && c >= 0 && c <= 1 ? c : null,
  };
}

/**
 * The changes to save from the "Rename parts" fields: only the sections whose text changed.
 * Empty or the default name = back to the default.
 */
export function collectPartNames(
  drafts: readonly string[],
  regions: readonly LoopRegion[],
  defaults: readonly string[],
  custom: PartNameMap = {},
): PartNameEdit[] {
  const slots = savedSlots(regions, custom);
  return regions.flatMap((_, i) => {
    const slot = slots[i];
    const was = slot === null ? '' : custom[slot];
    const text = sanitizePartName(drafts[i] ?? '');
    const name = text === defaults[i] ? '' : text;
    // A confirmed default ("Chorus" saved over "Chorus") shows an empty field: nothing changed.
    if (name === was || (name === '' && was === defaults[i])) return [];
    return [partNameEdit(regions, custom, i, name || null)];
  });
}

/** `custom` with `edits` applied. */
export function editPartNames(custom: PartNameMap, edits: readonly PartNameEdit[]): PartNameMap {
  const out: Record<string, string> = { ...custom };
  for (const e of edits) {
    if (e.name === null) delete out[e.slot];
    else out[e.slot] = e.name;
  }
  return out;
}

/** Whether the player menu offers "Rename parts": only with a playable song that has parts. */
export const canRenameParts = (playable: boolean, sectionCount: number): boolean => playable && sectionCount > 0;
