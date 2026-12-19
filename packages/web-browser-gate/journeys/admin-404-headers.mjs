// J14 helper (pure, unit-tested in test/admin-404-headers.test.mjs): compares the response
// HEADERS of /admin/kpi with a path that has no route, for a non-admin.
//
// What is allowed to differ, and nothing else:
//   * hop-by-hop / per-response headers (Date, Connection, Keep-Alive, Transfer-Encoding);
//   * Set-Cookie VALUES (a refreshed session token is new each time); the cookie NAMES must match;
//   * against a missing path OUTSIDE /admin only: `x-middleware-rewrite`. Next's middleware puts
//     it on every rewritten response, so EVERY /admin/* path a non-admin asks for carries
//     `x-middleware-rewrite: <origin>/_admin-not-found` and a path outside /admin does not. It says
//     "/admin is gated", the same for /admin/kpi and /admin/no-such-page, so it never says which
//     admin page exists. Its value must be the denied path (or the header absent on both, if a
//     host strips it). Content-Length and ETag are derived from the bytes, which outside /admin
//     differ by the document's `urlParts` echo (j14 compares those bytes itself), so they are
//     skipped there too.
//   * Next 15 also puts `x-nextjs-rewritten-path: /_admin-not-found` on the RSC answer of every
//     rewritten request. It says the same thing as `x-middleware-rewrite` and follows the same rule.
// Under /admin (/admin/kpi vs /admin/no-such-page) every other header must be EQUAL, rewrite included.

export const IGNORED_HEADERS = Object.freeze(['date', 'connection', 'keep-alive', 'transfer-encoding']);
export const REWRITE_HEADER = 'x-middleware-rewrite';
/** Next 15 adds this to the RSC answer of a rewritten request. Same rule as REWRITE_HEADER. */
export const REWRITTEN_PATH_HEADER = 'x-nextjs-rewritten-path';
const REWRITE_HEADERS = Object.freeze([REWRITE_HEADER, REWRITTEN_PATH_HEADER]);
/** Must match ADMIN_DENIED_PATH in apps/web/src/middleware.ts (pinned by the unit test). */
export const ADMIN_DENIED_PATH = '/_admin-not-found';
const BYTE_DERIVED = Object.freeze(['content-length', 'etag']);

/** Lower-cased header map without the ignored headers; Set-Cookie reduced to its sorted cookie names. */
export function normaliseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const name = k.toLowerCase();
    if (IGNORED_HEADERS.includes(name)) continue;
    out[name] = name === 'set-cookie'
      ? String(v).split('\n').map((c) => c.split('=')[0].trim()).filter(Boolean).sort().join(' ')
      : String(v);
  }
  return out;
}

function rewritePath(v) {
  try {
    return new URL(v, 'http://x').pathname;
  } catch {
    return null;
  }
}

/**
 * Names of the headers that differ between the /admin/kpi response (`admin`) and a missing path's
 * (`missing`); [] when they match. `outsideAdmin`: the missing path is not under /admin.
 */
export function headerDiff(admin, missing, { outsideAdmin = false } = {}) {
  const a = normaliseHeaders(admin);
  const m = normaliseHeaders(missing);
  const diff = [];
  for (const h of REWRITE_HEADERS) {
    const rw = a[h];
    if (rw !== undefined && rewritePath(rw) !== ADMIN_DENIED_PATH) diff.push(`${h} (not ${ADMIN_DENIED_PATH}: ${rw})`);
  }
  if (outsideAdmin) {
    for (const h of REWRITE_HEADERS) if (m[h] !== undefined) diff.push(`${h} (on the path outside /admin)`);
    for (const k of [...REWRITE_HEADERS, ...BYTE_DERIVED]) {
      delete a[k];
      delete m[k];
    }
  }
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(m)])].sort()) {
    if (a[k] !== m[k]) diff.push(k);
  }
  return diff;
}
