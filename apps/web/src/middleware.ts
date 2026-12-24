// Next.js middleware — refreshes the Supabase session cookie on every
// request that passes through the matcher (see `config.matcher` below), AND
// stamps a CSP + the baseline security headers onto every response.
//
// Why this exists (session refresh, per @supabase/ssr docs):
//   • `supabase-js` auth tokens are short-lived (~1h). A refresh needs
//     write access to the cookies — Server Components can't write
//     cookies in Next 14, only middleware and route handlers can.
//   • Without this middleware, a user's session silently expires an hour
//     after login even if they're actively browsing, because nothing is
//     writing the refreshed access token back.
//   • Middleware also prevents the single-use-refresh-token double-fetch
//     race on page loads: it refreshes once before any Server Component
//     reads the cookie, so concurrent reads inside the same render all
//     see a valid token.
//
// Why this exists (security headers, audit §3 M4):
//   The app had no CSP, no X-Frame-Options, no X-Content-Type-Options, no
//   Referrer-Policy and no Permissions-Policy. The attached host names in
//   `connect-src` are wall-garden-tight — Supabase + R2 + Sentry (DSN-derived) + the demo asset host + the
//   browser's chord-model host — so a compromised dependency can't
//   exfiltrate to an arbitrary attacker-controlled endpoint. `wasm-unsafe-eval`
//   is required for ONNX Runtime Web (chord overlay); `'unsafe-inline'` on
//   `script-src` is a known gap tracked as a follow-up — moving to a per-
//   request nonce + hashed-script path lands in a later PR so this one stays
//   small.
//
// This file does NOT enforce auth — no redirects, no 401s. That's each
// route's own job (via `getUser()` in `lib/auth/supabase`). Middleware
// only keeps the cookie fresh and stamps the security headers. Enforcement
// at this layer would make the auth story hard to reason about and would
// conflict with the public landing/upload flows that don't require login.
//
// ONE exception, the Jon-only pages under /admin (PR #603): for anyone but the admin the
// request is REWRITTEN to a path with no route, so the answer is byte-for-byte the app's
// ordinary missing-path 404 (document and RSC payload alike). Deciding in the page instead
// (notFound()) left the route visible: Next answered an `RSC: 1` request with 200 and linked
// the page's own stylesheet into the 404 document. The page keeps its own check as well.

import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';

// ──────────────────────── security headers ────────────────────────

/** Origin-only https token from a URL-ish env value (CSP sources take no paths/userinfo); null if unusable. */
function originOf(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' ? `https://${u.host}` : null;
  } catch {
    return null;
  }
}

/**
 * Must match DEFAULT_DEMO_ASSET_BASE in `lib/public-config.ts` (pinned by a drift test in
 * csp-headers.test.mjs; middleware is kept import-free so the test can load it standalone).
 * NEXT_PUBLIC_DEMO_ASSET_BASE overrides it exactly as public-config does; blank = demo off.
 */
const DEFAULT_DEMO_ASSET_BASE = 'https://myzone-jon-cartwright-stem-loops-demo.crhq.ai/';
function demoOrigin(): string | null {
  return originOf(process.env.NEXT_PUBLIC_DEMO_ASSET_BASE ?? DEFAULT_DEMO_ASSET_BASE);
}

/**
 * Hosts allowed on the `connect-src` directive. Supabase + R2 (presigned
 * reads) + Sentry (error telemetry) are always permitted; the browser-side
 * chord model URL and the R2 public host are read from env at request time
 * so staging and production can point at different buckets without a
 * middleware patch.
 *
 * Export is for the unit test in `apps/web/test/csp-headers.test.mjs`; no
 * runtime consumer imports this.
 */
export function cspConnectSrcHosts(): string[] {
  const hosts = new Set<string>([
    "'self'",
    'https://*.supabase.co',
    'https://*.r2.cloudflarestorage.com',
    'https://sentry.io',
  ]);
  // Sentry ingest host comes from the DSN (o<orgId>.ingest.<region>.sentry.io),
  // never a hardcoded org id: a placeholder here silently drops every browser
  // error. Origin-only, https-only, no wildcard over the telemetry sink. DSN
  // unset => Sentry is a no-op (instrumentation-client.ts), so nothing to add.
  const sentry = originOf(process.env.NEXT_PUBLIC_SENTRY_DSN);
  if (sentry) hosts.add(sentry);
  const demo = demoOrigin();
  if (demo) hosts.add(demo);
  const chordnet = process.env.NEXT_PUBLIC_CHORDNET_MODEL_URL;
  if (chordnet) {
    try {
      const u = new URL(chordnet);
      // Build an origin-only token; CSP sources don't accept paths.
      hosts.add(`${u.protocol}//${u.host}`);
    } catch {
      // Malformed URL in env — skip rather than fail closed; the chord
      // overlay will error on its own when it tries to load the model.
    }
  }
  const r2Public = process.env.R2_PUBLIC_HOST;
  if (r2Public) hosts.add(`https://${r2Public}`);
  return Array.from(hosts);
}

/**
 * hCaptcha origins (bot check on the /login and reset forms and Buy Credits; every page gets this policy). Per
 * https://docs.hcaptcha.com/#content-security-policy-settings the same two
 * sources are required on script-src, frame-src, style-src and connect-src.
 * The bare host is listed explicitly because `*.hcaptcha.com` does not match
 * it. Do not pin asset subdomains (newassets.* etc.) — hCaptcha says they
 * change. One list, four directives: change it here only.
 */
export const HCAPTCHA_HOSTS: readonly string[] = [
  'https://hcaptcha.com',
  'https://*.hcaptcha.com',
];

/**
 * Hosts allowed on the `media-src` directive. R2 private bucket gets the
 * presigned-URL wildcard; the public bucket host (if any) is appended so
 * the landing demo clips play without CSP violations.
 */
function mediaSrcHosts(): string[] {
  // blob: lets the upload form read a picked file's length locally (lib/upload-duration.ts) for the
  // "longer than 5 minutes" note; without it the browser blocks the check (29B QA R4).
  const hosts = ["'self'", 'blob:', 'https://*.r2.cloudflarestorage.com'];
  const r2Public = process.env.R2_PUBLIC_HOST;
  if (r2Public) hosts.push(`https://${r2Public}`);
  const demo = demoOrigin();
  if (demo) hosts.push(demo);
  return hosts;
}

/** Build the full Content-Security-Policy value. Pure for unit testing. */
export function buildCsp(): string {
  const connect = [...cspConnectSrcHosts(), ...HCAPTCHA_HOSTS].join(' ');
  const media = mediaSrcHosts().join(' ');
  const hcaptcha = HCAPTCHA_HOSTS.join(' ');
  return [
    "default-src 'self'",
    // `wasm-unsafe-eval` is required for ORT Web (chord overlay); inline
    // scripts are a known gap tracked as a follow-up nonce migration.
    `script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline' ${hcaptcha}`,
    // No other frame is embedded; before this, frame-src fell back to
    // default-src 'self' and the hCaptcha challenge iframe was refused.
    `frame-src ${hcaptcha}`,
    `style-src 'self' 'unsafe-inline' ${hcaptcha}`,
    "img-src 'self' data: https:",
    `connect-src ${connect}`,
    'worker-src blob:',
    `media-src ${media}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/** Baseline security headers that don't need per-request assembly. */
const STATIC_SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // strict-origin (2A review S-1): never a path or query, same-origin included. Vercel Web
  // Analytics records document.referrer and beforeSend cannot scrub it; under the old
  // strict-origin-when-cross-origin a same-origin hop (e.g. /login?return_to=/jobs/<uuid> ->
  // dest) handed it the full previous URL. Nothing in the app reads a Referer path.
  'Referrer-Policy': 'strict-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
};

/**
 * Stamp CSP + the baseline security headers on a Response. Overwrites any
 * header the downstream handler set — the middleware is the single source
 * of truth for these so a route can't accidentally relax the policy.
 */
function applySecurityHeaders(response: NextResponse, share = false): void {
  response.headers.set('Content-Security-Policy', buildCsp());
  for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) {
    response.headers.set(k, v);
  }
  if (share) for (const [k, v] of Object.entries(SHARE_HEADERS)) response.headers.set(k, v);
}

/**
 * Extra headers for a shared set, /s/<token> and /api/s/<token>/...: the token in the path is the
 * page's only credential. No Referer at all (stricter than the site's strict-origin), never
 * indexed, never stored by a cache.
 */
const SHARE_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
};

/** True for /s/... and /api/s/..., read raw or percent-decoded as Next's router may read it. */
export function isSharePath(pathname: string): boolean {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    p = decodeAsciiEscapes(pathname);
  }
  return [pathname, p].some((x) => /^\/(?:api\/)?s(?:\/|$)/i.test(squashPath(x)));
}

// ──────────────────────── session refresh ────────────────────────

/**
 * One of two paths that skip the session refresh (#534; the other is HEALTH_PATH). The sign-out route reads the session itself,
 * inside its own 7 s deadline (#514), and clears the auth cookies whatever Supabase does. Running
 * the unbounded `getUser()` here first would hold sign-out for as long as Supabase hangs, before
 * that deadline even starts. Exact match only: every other path, `/api/auth/*` included, still
 * refreshes. Nothing else is skipped: the security headers are still stamped, and the CSRF
 * (same-origin) check lives in the route, not here. Exported for the unit test only.
 */
export const SIGNOUT_PATH = '/api/auth/signout';

/**
 * The uptime check (app/api/health): it has no session, and it must answer while Supabase Auth is slow or down.
 * Exact match only, as above; the security headers are still stamped.
 */
export const HEALTH_PATH = '/api/health';

// ──────────────────────── admin gate (/admin) ────────────────────────

/**
 * Case-insensitive (#824): Next 14.2's own router matches case-sensitively, so `/Admin/kpi` is a
 * plain 404 there, but Vercel's edge router is not pinned by any test here. Gating every case
 * spelling costs a non-admin nothing (a 404 either way) and keeps gate 1 in front of gate 2.
 */
const underAdmin = (p: string): boolean => {
  const l = p.toLowerCase();
  return l === '/admin' || l.startsWith('/admin/');
};

/**
 * Fallback when `decodeURIComponent` throws (a malformed or non-UTF-8 escape somewhere in the
 * path): decode only the ASCII escapes (%00-%7F), which never throw, and leave every other `%`
 * as it is. Every character of `/admin`, `/`, `\` and `.` is ASCII, so this reading still finds
 * any admin spelling hidden next to a malformed escape (#824).
 */
const decodeAsciiEscapes = (p: string): string =>
  p.replace(/%[0-7][0-9a-fA-F]/g, (m) => String.fromCharCode(parseInt(m.slice(1), 16)));

/** `p` with `\` read as `/`, empty and `.` segments dropped and `..` applied (never above `/`). */
function squashPath(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/**
 * True for `/admin` and every path under it (exact segment: `/administrator` is not one), read
 * the way a router might read it (#603 R8, fable S1): the request path is percent-decoded until it
 * stops changing, at most ADMIN_DECODE_ROUNDS times, and at each step tested after `squashPath`. Next's
 * production router looks a path up again after `decodeURIComponent` when the raw form matches no
 * route, so `/%61dmin/kpi`, `/admin%2Fkpi` and `/%2Fadmin/kpi` must hit this gate too. When a
 * decoding throws (malformed escapes, e.g. `/jobs/100%` or `/demo/caf%E9`), that round decodes
 * the ASCII escapes only (`decodeAsciiEscapes`), so a malformed path is gated only if it reads as
 * /admin, and other malformed paths get Next's own answer for everyone (#824). Matching ignores
 * case (see `underAdmin`). This runs before auth on every matched path, so the
 * rounds are capped (#603 R2, fable: unbounded nesting was quadratic): a path that still changes
 * on the decoding after the last round is treated as an admin path (denied), never as cleared.
 */
export const ADMIN_DECODE_ROUNDS = 4;
export function isAdminPath(pathname: string): boolean {
  let p = pathname;
  for (let round = 0; ; round++) {
    if (underAdmin(squashPath(p))) return true;
    let next: string;
    try {
      next = decodeURIComponent(p);
    } catch {
      next = decodeAsciiEscapes(p);
    }
    if (next === p) return false;
    if (round === ADMIN_DECODE_ROUNDS) return true;
    p = next;
  }
}

/**
 * Where a non-admin's /admin request is rewritten. It must have NO route (no app/ segment of
 * that name; pinned by test/admin-kpi-middleware.test.mjs), so Next serves exactly what it
 * serves for any other unknown path. Not under /admin, so it carries no admin segment either.
 */
export const ADMIN_DENIED_PATH = '/_admin-not-found';

/**
 * Import-free copy of `isAdminAuthUser` (lib/admin/allowlist.ts; middleware stays import-free so
 * its tests load it standalone). Compared with the original over a matrix in
 * test/admin-kpi-gate.test.mjs. `user` is the VERIFIED auth user from `auth.getUser()`: only its
 * auth `email` and `email_confirmed_at` are read, never user_metadata. `raw` is ADMIN_EMAILS.
 */
export function adminSessionAllowed(user: unknown, raw: string | undefined): boolean {
  if (!user) return false;
  const { email, email_confirmed_at: confirmed } = user as { email?: unknown; email_confirmed_at?: unknown };
  if (typeof confirmed !== 'string' || confirmed.trim() === '') return false;
  if (typeof email !== 'string' || typeof raw !== 'string') return false;
  const want = email.trim().toLowerCase();
  // Tokens hold no whitespace (it is a separator) and are lower-cased; no '@', never an address.
  const listed = raw.split(/[\s,]+/).map((p) => p.toLowerCase()).filter((p) => p.includes('@'));
  return listed.includes(want);
}

/** The missing-path answer for a non-admin: a rewrite, so the URL bar and status match a 404. */
function denyAdmin(request: NextRequest, refreshed: NextResponse | null): NextResponse {
  // Same origin and query (an RSC fetch carries `?_rsc=`), only the path replaced.
  const to = new URL(request.nextUrl.href);
  to.pathname = ADMIN_DENIED_PATH;
  const denied = NextResponse.rewrite(to, { request });
  // Keep a refreshed session cookie, as any other path would.
  if (refreshed) for (const c of refreshed.cookies.getAll()) denied.cookies.set(c);
  applySecurityHeaders(denied);
  return denied;
}

export async function middleware(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const adminPath = isAdminPath(request.nextUrl.pathname);
  // No Supabase env: nobody can be verified, so nobody is the admin.
  if (adminPath && (!url || !anonKey)) return denyAdmin(request, null);

  // If envs are missing (preview branch misconfig), do nothing — don't
  // break every page in the app. The route-level `getUser()` call will
  // return null and callers will handle it. This is intentional: a
  // middleware that throws takes down the whole site. Security headers
  // still get stamped so the fallback response is not header-naked.
  // Sign-out (#534) and the uptime check take the same path: no Supabase client, no network call.
  if (!url || !anonKey || request.nextUrl.pathname === SIGNOUT_PATH || request.nextUrl.pathname === HEALTH_PATH) {
    const bare = NextResponse.next({ request });
    applySecurityHeaders(bare, isSharePath(request.nextUrl.pathname));
    return bare;
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    // Same rule as lib/auth/supabase.ts: the session cookie is Secure in production.
    cookieOptions: { secure: process.env.NODE_ENV === 'production' },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        // Write to the incoming request (so downstream handlers see the
        // refreshed cookies) AND to the outgoing response (so the
        // browser stores them). Per Supabase SSR docs: miss either side
        // and you get flaky "random logout" bugs.
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  // Touch `getUser()` to trigger a refresh if the access token is
  // expiring. Return value is intentionally unused here — we're not
  // gating anything, just driving the refresh side-effect.
  //
  // IMPORTANT: Use `getUser()` (verifies with Supabase) not
  // `getSession()` (trusts the cookie). The verification cost is the
  // price of the middleware being the trust boundary; everything
  // downstream can then rely on the cookie.
  //
  // Swallow errors: a transient Supabase outage must NOT take down every
  // page in the app (round-1 Lens finding). The route-level `getUser()`
  // will reach Supabase again with its own error path; here we just want
  // the refresh side-effect when it works.
  let verifiedUser: unknown = null;
  try {
    const { data, error } = await supabase.auth.getUser();
    verifiedUser = error ? null : data?.user ?? null;
  } catch {
    // intentional: middleware is best-effort, enforcement lives in routes.
    // (Under /admin a throw leaves verifiedUser null: denied.)
  }

  // Read at request time, never at module load (`next build` has no runtime env).
  if (adminPath && !adminSessionAllowed(verifiedUser, process.env.ADMIN_EMAILS)) {
    return denyAdmin(request, response);
  }

  applySecurityHeaders(response, isSharePath(request.nextUrl.pathname));
  return response;
}

// Run on every request except static assets, the Next.js image pipeline,
// and bare crawler paths (robots.txt, sitemap.xml). Keep the matcher
// generous: cheaper to refresh too often than to miss a page that needed
// a fresh session.
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|robots\\.txt|sitemap\\.xml|llms\\.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
