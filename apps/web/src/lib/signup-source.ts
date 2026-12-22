// Sign-up source (29B, migration 050): where a new account first came from.
//
// Pure and import-free. The browser keeps the FIRST touch in localStorage (key
// SIGNUP_SOURCE_KEY, 30 days); after sign-in it is sent once to POST
// /api/users/me/signup-source (once per browser), which re-checks it with parseStoredSource and stores it on
// public.users.signup_source.
//
// Privacy contract (the /privacy line "Where you came from"): only a closed shape leaves the
// browser, never a full URL, a path, a query string or free text.
//   'utm:<source>/<medium>/<campaign>'  the three utm_ tags, each reduced to TOKEN or '-'
//   'ref:<code>'                        a ?ref= code
//   'site:<host>'                       the referring site's host name (another site only)
//   'direct'                            none of the above
// No cookie is set.

export const SIGNUP_SOURCE_KEY = 'sl_src';
export const SIGNUP_SOURCE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SIGNUP_SOURCE_MAX_LEN = 200;

const TOKEN = /^[a-z0-9._-]{1,40}$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const STORED =
  /^(direct|utm:(?:[a-z0-9._-]{1,40}|-)\/(?:[a-z0-9._-]{1,40}|-)\/(?:[a-z0-9._-]{1,40}|-)|ref:[a-z0-9._-]{1,40}|site:[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;

/** Lower-case and trim one tag; null when it does not fit TOKEN (dropped, never escaped). */
export function cleanToken(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return TOKEN.test(v) ? v : null;
}

/** The referrer's host when it is another site; null for our own site, junk or none. */
export function referrerHost(referrer: string | null | undefined, ownHost: string): string | null {
  if (!referrer) return null;
  let host: string;
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  const own = ownHost.toLowerCase().replace(/^www\./, '');
  if (!host || host === own || host.endsWith(`.${own}`)) return null;
  // The sign-in round trip (Google, our Supabase auth host) is not where anyone came from.
  if (host === 'accounts.google.com' || host.endsWith('.supabase.co')) return null;
  if (host.length > 100 || !HOST.test(host)) return null;
  return host;
}

/**
 * The source a page view shows, from its query string and document.referrer.
 * utm tags win, then ?ref=, then an external referrer, then 'direct'.
 */
export function sourceFromLanding(search: string, referrer: string | null, ownHost: string): string {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    params = new URLSearchParams();
  }
  const s = cleanToken(params.get('utm_source'));
  const m = cleanToken(params.get('utm_medium'));
  const c = cleanToken(params.get('utm_campaign'));
  if (s || m || c) return `utm:${s ?? '-'}/${m ?? '-'}/${c ?? '-'}`;
  const ref = cleanToken(params.get('ref'));
  if (ref) return `ref:${ref}`;
  const host = referrerHost(referrer, ownHost);
  if (host) return `site:${host}`;
  return 'direct';
}

/** True when a value has the exact closed shape above (the server's re-check). */
export function parseStoredSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length > SIGNUP_SOURCE_MAX_LEN) return null;
  return STORED.test(value) ? value : null;
}

export interface StoredTouch {
  source: string;
  at: number;
}

/** Decode the localStorage value; null when missing, malformed or older than the TTL. */
export function readTouch(raw: string | null, nowMs: number): StoredTouch | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { source?: unknown; at?: unknown };
    const source = parseStoredSource(v?.source);
    const at = typeof v?.at === 'number' && Number.isFinite(v.at) ? v.at : NaN;
    if (!source || Number.isNaN(at) || at > nowMs || nowMs - at > SIGNUP_SOURCE_TTL_MS) return null;
    return { source, at };
  } catch {
    return null;
  }
}

/**
 * Whether this page view should replace what is stored. First touch wins: a stored, live
 * touch is kept, except that 'direct' is upgraded by a later TAGGED link (utm: or ref:). A bare
 * referrer never upgrades it: the sign-in hop (Google, a webmail confirmation link, Stripe)
 * arrives with an outside referrer and is not where the visitor came from.
 */
export function nextTouch(stored: StoredTouch | null, seen: string, nowMs: number): StoredTouch | null {
  if (!stored) return { source: seen, at: nowMs };
  if (stored.source === 'direct' && /^(utm|ref):/.test(seen)) return { source: seen, at: nowMs };
  return null;
}

/** Set once this browser has had a final answer from the route: it never sends again. */
export const SIGNUP_SOURCE_SENT_KEY = 'sl_src_sent';
