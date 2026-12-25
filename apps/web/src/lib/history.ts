// Anonymous job history (P3-7) — localStorage-driven, no account, no raw IP.
// The signed cookie (api/history/set-cookie) is a tamper-evident backup; the UI
// renders from localStorage.
//
// Jobs and their files are deleted 24h after creation (see retention.ts), so each entry
// stores when it was added and entries older than the retention window are dropped on
// read — the history never lists jobs that are guaranteed to 404.
import { RETENTION_MS } from '@/lib/retention';

const HISTORY_KEY = 'stem-loops-history';
const MAX = 20;

export interface HistoryEntry {
  id: string;
  /** ms epoch the job was added (≈ created_at). */
  at: number;
}

function readRaw(): HistoryEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    if (!Array.isArray(v)) return [];
    // Pre-24h-retention entries were bare id strings with no timestamp; their age is
    // unknown and most are already deleted, so they are dropped (one-time, harmless).
    return v.filter(
      (e): e is HistoryEntry =>
        e && typeof e === 'object' && typeof e.id === 'string' && typeof e.at === 'number',
    );
  } catch {
    return [];
  }
}

/** Live (not yet expired) entries, newest first. */
export function getHistoryEntries(now: number = Date.now()): HistoryEntry[] {
  if (typeof window === 'undefined') return [];
  return readRaw().filter((e) => now - e.at < RETENTION_MS);
}

/**
 * Every stored entry, newest first, INCLUDING ones past the retention window.
 *
 * For /loops only. Jon (2026-11-14): a song older than 24 hours is still listed
 * there, with its Cut control disabled and a plain explanation, rather than
 * silently vanishing. /history keeps using getHistoryEntries. Old entries still
 * fall out on the next addToHistory, which writes back live entries only.
 */
export function getStoredHistoryEntries(): HistoryEntry[] {
  if (typeof window === 'undefined') return [];
  return readRaw().sort((a, b) => b.at - a.at);
}

export function getHistory(): string[] {
  return getHistoryEntries().map((e) => e.id);
}

export function addToHistory(jobId: string): void {
  if (typeof window === 'undefined') return;
  const entries = getHistoryEntries().filter((e) => e.id !== jobId);
  entries.unshift({ id: jobId, at: Date.now() });
  const trimmed = entries.slice(0, MAX);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
  mirrorToCookie(trimmed);
}

/** Best-effort: mirror the ids to a signed httpOnly cookie (tamper-evident backup). */
function mirrorToCookie(entries: readonly HistoryEntry[]): void {
  fetch('/api/history/set-cookie', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobIds: entries.map((e) => e.id) }),
  }).catch(() => {});
}

/** Forget one song (deleted from the library), or it would come back as this browser's own row. */
export function removeFromHistory(jobId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const all = readRaw();
    const left = all.filter((e) => e.id !== jobId);
    if (left.length === all.length) return;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(left));
    mirrorToCookie(left);
  } catch {
    // Storage blocked: the row falls out by itself after 24 hours.
  }
}

/**
 * Forget this browser's song history (#486). Called on sign-out (components/AccountActions.tsx):
 * the list is per-browser, never per-user, so on a shared machine the next person would inherit
 * it. The signed `sl-history` cookie mirror is httpOnly and is cleared by /api/auth/signout and /api/users/me (#659).
 */
export function clearHistory(): void {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(HISTORY_KEY);
}
