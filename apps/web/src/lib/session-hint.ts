// Does this browser hold a Supabase session cookie? A HINT, never an auth decision: the API
// routes check the session themselves. Two uses:
//   * a label (SignedInNav: "Account" instead of "Sign in" on statically rendered pages);
//   * skipping an owner-scoped read that can only answer 401 (QA-04, #555): signed out, the
//     player's ⋯ menu, /history and /sets used to call /api/set-lists and /api/library anyway,
//     and the browser logged each 401 as a console error. With no session cookie they now show
//     their signed-out state without asking.
// The @supabase/ssr auth cookie is readable from script (not httpOnly); ToolForm relies on the
// same read before it starts a link job.

/**
 * True when `cookie` holds a Supabase auth cookie (`sb-<ref>-auth-token`, possibly chunked as
 * `.0`, `.1`) with a value. The code-verifier cookie of a half-finished sign-in does not count.
 */
export function hasSessionCookie(cookie: string): boolean {
  return /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=[^;]/.test(cookie);
}

/**
 * Should an owner-scoped read be attempted? False only when the browser certainly holds no
 * session cookie. Where `document.cookie` cannot be read (no document, a throwing getter) it
 * answers TRUE: the server's own 401 then decides, as before this hint existed.
 */
export function mayBeSignedIn(read: () => string = () => document.cookie): boolean {
  let cookie: string;
  try {
    cookie = read();
  } catch {
    return true;
  }
  return hasSessionCookie(cookie);
}
