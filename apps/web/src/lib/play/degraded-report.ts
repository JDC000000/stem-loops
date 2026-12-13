/**
 * #partial-load (Jon, 2026-12-13): a load that ended with a stem missing or undecodable
 * used to be SILENT. iPhone (Chrome app, so WebKit) re-opens of done six-stem songs played
 * drums only, or nothing, and neither Vercel nor Sentry had a line about it: the engine
 * swallowed every decode error and the only browser-side report covered zero-source FETCH
 * failures (report-failure.ts `reportStemFetchFailure`).
 *
 * This module is PURE: it turns what the loader and the engine already know into the tags of
 * ONE Sentry event. report-failure.ts `reportDegradedLoad` sends it. Kept apart so node:test
 * can pin the payload without Sentry or a DOM.
 *
 * WHAT IS SENT. Per stem: how its fetch ended (load-stems.ts `StemFetchOutcome`), its decode
 * outcome (engine.ts error NAME only) and what the heal did. Plus the live count, the
 * manifest state, the AudioContext state, a user-agent FAMILY (never the UA string),
 * `navigator.deviceMemory` when the browser exposes it (WebKit does not), and a job
 * REFERENCE. Never a URL (a signed stem URL carries a token) and never the raw job id: a job
 * id is a bearer capability (sentry-options.ts: "GET /api/jobs/:id mints fresh signed loop
 * URLs"), so the event carries `job_ref` = the first 16 hex chars of SHA-256(job id), which
 * the owner can match in SQL: `left(encode(sha256(convert_to(id::text, 'UTF8')), 'hex'), 16)`.
 */
import { PLAYABLE_STEMS } from './types.ts';
import type { EngineLoadReport, StemName } from './types.ts';
import type { StemFetchOutcome, StemManifestState } from './load-stems.ts';

export interface DegradedLoadInput {
  readonly stemOutcome: Readonly<Record<StemName, StemFetchOutcome>>;
  readonly healOutcome?: (stem: StemName) => StemFetchOutcome | 'redecode' | null;
  readonly engine: EngineLoadReport | null;
  /** The engine's own error code when the load failed whole (e.g. PLAY_DECODE_FAILED). */
  readonly engineError?: string | null;
  readonly manifestState: StemManifestState | null;
  readonly userAgent?: string | null;
  readonly maxTouchPoints?: number | null;
  readonly deviceMemory?: unknown;
}

export interface DegradedLoadEvent {
  readonly tags: Readonly<Record<string, string>>;
  readonly stemsLive: number;
  readonly missing: readonly StemName[];
}

/**
 * A browser FAMILY from the UA, coarse on purpose (no versions, no device model). iOS is
 * split by app because every iOS browser is WebKit but the user names the app ("Chrome").
 * An iPad in desktop mode reports a Mac UA; `maxTouchPoints > 1` tells it apart.
 */
export function uaFamily(ua: string | null | undefined, maxTouchPoints?: number | null): string {
  const s = typeof ua === 'string' ? ua : '';
  const ios = /iPhone|iPad|iPod/.test(s) || (/Macintosh/.test(s) && typeof maxTouchPoints === 'number' && maxTouchPoints > 1);
  if (ios) {
    if (/CriOS/.test(s)) return 'ios-chrome';
    if (/FxiOS/.test(s)) return 'ios-firefox';
    if (/EdgiOS/.test(s)) return 'ios-edge';
    return 'ios-safari';
  }
  if (/Android/.test(s)) return /Firefox/.test(s) ? 'android-firefox' : 'android-chromium';
  if (/Edg\//.test(s)) return 'edge';
  if (/Firefox\//.test(s)) return 'firefox';
  if (/Chrome\//.test(s) || /Chromium\//.test(s)) return 'chrome';
  if (/Safari\//.test(s)) return 'safari';
  return 'other';
}

/** `navigator.deviceMemory` as a tag value: the number when it is one, else `n/a`. */
export function deviceMemoryTag(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(v) : 'n/a';
}

/**
 * The tags for a degraded load, or null when the load was not degraded (every stem live, or
 * every missing stem `absent` from the manifest and never handed to the decoder).
 * One tag per stem, `stem.<name>` = `<fetch>|<decode>[|heal:<what>]`, e.g.
 *   `cache|ok`                                  served from the device, decoded
 *   `cache|EncodingError>ok|heal:network`       cached copy failed, purged, re-downloaded, decoded
 *   `network|EncodingError>EncodingError|heal:redecode`  failed twice: missing
 *   `http_404|-`                                never reached the decoder
 * Tag values stay far below Sentry's 200-character limit.
 */
export function degradedLoadEvent(input: DegradedLoadInput): DegradedLoadEvent | null {
  const tags: Record<string, string> = {};
  const missing: StemName[] = [];
  /** True while every missing stem is one the manifest legitimately did not list (R1 N1). */
  let absentOnly = true;
  let live = 0;
  for (const name of PLAYABLE_STEMS) {
    const fetch = input.stemOutcome[name] ?? 'absent';
    const d = input.engine?.stems[name] ?? null;
    let decode: string;
    if (!d || d.outcome === 'not_supplied') decode = '-';
    else if (d.outcome === 'ok') decode = d.healed ? `${d.error ?? 'unknown'}>ok` : 'ok';
    else decode = d.error ?? 'unknown';
    const ok = d?.outcome === 'ok' && !input.engineError;
    if (ok) live += 1;
    else {
      missing.push(name);
      if (fetch !== 'absent' || (d !== null && d.outcome !== 'not_supplied')) absentOnly = false;
    }
    const heal = input.healOutcome?.(name) ?? null;
    tags[`stem.${name}`] = `${fetch}|${decode}${heal ? `|heal:${heal}` : ''}`.slice(0, 190);
  }
  // Nothing missing, or every missing stem is one the manifest never listed (a `partial` job):
  // nothing broke, so, like encode_failed (report-failure.ts header), nothing is sent.
  if (absentOnly) return null;
  tags.stems_live = String(live);
  tags.manifest_state = input.manifestState ?? 'unknown';
  tags.ctx_state = input.engine?.ctxState ?? 'unknown';
  tags.engine_error = input.engineError ?? 'none';
  tags.ua_family = uaFamily(input.userAgent, input.maxTouchPoints);
  tags.device_memory = deviceMemoryTag(input.deviceMemory);
  return { tags, stemsLive: live, missing };
}

/** First 16 hex chars of SHA-256(job id); null where hashing is unavailable. */
export async function jobRef(jobId: string): Promise<string | null> {
  try {
    const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
    if (!subtle) return null;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(jobId));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  } catch {
    return null;
  }
}
