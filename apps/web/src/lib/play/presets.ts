// Who is playing: the mixes the player can put on in one tap. Pure: no DOM, no engine.
// Pinned by test/play-presets.test.mjs.
//
//   * 'mine' leaves the player's own part out, so they can play it. It SETS MUTES (that part muted,
//     every other one not), clears solos, and leaves every level as it is, so fader work is never
//     thrown away.
//   * 'solo' lets them hear only their part: it solos it, unmutes it and brings it to 100%, and
//     clears any other solo. The other parts' levels and mutes stay as they were, silent while the
//     solo holds.
//   * 'full' is the whole song: every part unmuted, unsoloed, at 100%. "Reset" in the Mix sheet and
//     "Whole song" in the part sheet are both this.
//   * Which one is on is DERIVED from the mix, never stored, so what the screen says can never
//     disagree with what is playing.
//   * Missing parts: a mix acts on the parts that exist. 'mine' and 'solo' are blocked with a
//     reason when the player's part is the missing one.
//   * The part itself is remembered in localStorage.

import type { StemName, StemState } from './types';

export type PresetId = 'mine' | 'solo' | 'full';

/** The parts a player can choose, in the order the question lists them. */
export const PARTS = ['guitar', 'bass', 'keys', 'drums', 'vocals'] as const;
export type Part = (typeof PARTS)[number];
const DEFAULT_PART: Part = 'guitar';

/** True for the mixes that act on the remembered part. */
const isPartPreset = (id: PresetId): id is 'mine' | 'solo' => id === 'mine' || id === 'solo';

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const partLabel = (p: Part): string => titleCase(p);

const present = (s: StemState) => s.availability === 'ready';
/** Whole percent, the way the faders and pills show a level. */
const pct = (gain: number) => Math.round(Math.min(1, Math.max(0, Number.isFinite(gain) ? gain : 0)) * 100);
const full = (s: StemState) => pct(s.gain) >= 100;

export interface PresetOp {
  readonly stem: StemName;
  readonly gain?: number;
  readonly muted?: boolean;
  readonly soloed?: boolean;
}

/**
 * The engine calls that put `stems` into preset `id`. Only stems that exist
 * are touched, and only where they differ, so a preset that already holds is
 * a no-op. Within one stem the order is solo, gain, mute (PlayerScreen applies
 * them in that order).
 */
export function presetOps(id: PresetId, part: Part, stems: readonly StemState[]): PresetOp[] {
  const ops: PresetOp[] = [];
  for (const s of stems) {
    if (!present(s)) continue;
    if (id === 'solo') {
      const mine = s.name === part;
      if (s.soloed !== mine) ops.push({ stem: s.name, soloed: mine });
      if (mine && !full(s)) ops.push({ stem: s.name, gain: 1 });
      if (mine && s.muted) ops.push({ stem: s.name, muted: false });
      continue;
    }
    if (s.soloed) ops.push({ stem: s.name, soloed: false });
    const mute = id === 'mine' && s.name === part;
    // Only "Full song" touches levels; "Mute my part" sets mutes only (P1.3).
    if (id === 'full' && !full(s)) ops.push({ stem: s.name, gain: 1 });
    if (s.muted !== mute) ops.push({ stem: s.name, muted: mute });
  }
  return ops;
}

/**
 * The whole song (the Mix sheet's Reset): every part that exists back
 * to unmuted, unsoloed, 100%. The part never matters for it. Empty when the mix
 * is already reset, which is what makes the button read as unavailable.
 */
export function resetOps(stems: readonly StemState[]): PresetOp[] {
  return presetOps('full', DEFAULT_PART, stems);
}

/**
 * Which preset the mix is in, or 'custom'. Compared over the stems that exist.
 * Without a remembered part only "Full song" can match. "Full song" needs every
 * level at 100%; "Mute my part" and "Solo my part" compare mutes and solos only
 * (levels are not part of them once applied).
 */
export function activePreset(stems: readonly StemState[], part: Part | null): PresetId | 'custom' {
  const live = stems.filter(present);
  if (live.length === 0) return 'full';
  const soloed = live.filter((s) => s.soloed);
  if (soloed.length > 0) {
    const only = soloed.length === 1 ? soloed[0] : null;
    return part && only && only.name === part && !only.muted ? 'solo' : 'custom';
  }
  if (live.every((s) => !s.muted && full(s))) return 'full';
  if (part && live.some((s) => s.name === part)) {
    const mine = live.every((s) => (s.name === part ? s.muted : !s.muted));
    if (mine) return 'mine';
  }
  return 'custom';
}

/** Why a preset cannot be used here, or null. Only the part presets can be blocked. */
export function presetBlocked(id: PresetId, part: Part | null, stems: readonly StemState[]): string | null {
  if (!isPartPreset(id) || !part) return null;
  const s = stems.find((x) => x.name === part);
  if (s && present(s)) return null;
  return `${partLabel(part)} is not available for this song.`;
}

/**
 * The part line by Play: who is playing, in words. `coming`: the part the next
 * Play will mute, said before it happens because that is what Play does. A
 * single solo names itself whatever the silent parts are set to; more than one
 * change is "Your own mix".
 */
export function mixLine(stems: readonly StemState[], part: Part | null, coming: Part | null = null): string {
  if (coming) return `Without ${coming}`;
  if (part && activePreset(stems, part) === 'mine') return `Without ${part}`;
  const live = stems.filter(present);
  const soloed = live.filter((s) => s.soloed);
  if (soloed.length > 0) return soloed.length === 1 && !soloed[0].muted ? `Only ${soloed[0].name}` : 'Your own mix';
  const changed = live.filter((s) => s.muted || !full(s));
  if (changed.length === 0) return 'Whole song';
  if (changed.length > 1) return 'Your own mix';
  const [s] = changed;
  return s.muted ? `Without ${s.name}` : `${titleCase(s.name)} ${pct(s.gain)}%`;
}

// ── the remembered part (localStorage; DB-13 (a)) ────────────────────────────

export const PART_STORAGE_KEY = 'sl.play.part.v1';

export function parsePart(raw: unknown): Part | null {
  return typeof raw === 'string' && (PARTS as readonly string[]).includes(raw) ? (raw as Part) : null;
}

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

function store(scope: unknown): KV | null {
  try {
    const s = (scope as { localStorage?: KV } | null | undefined)?.localStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null; // Safari private mode, a sandboxed iframe, a blocked origin
  }
}

/** The remembered part, or null. Never throws. */
export function readPart(scope: unknown = globalThis): Part | null {
  try {
    return parsePart(store(scope)?.getItem(PART_STORAGE_KEY) ?? null);
  } catch {
    return null;
  }
}

/** Remember the part. Storage failing is not worth an error: the answer just isn't kept. */
export function writePart(part: Part, scope: unknown = globalThis): void {
  try {
    store(scope)?.setItem(PART_STORAGE_KEY, part);
  } catch {
    /* quota, private mode */
  }
}
