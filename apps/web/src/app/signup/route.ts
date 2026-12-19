// /signup: a server redirect to the sign-up form (PR-B). A route, not a page: there is nothing
// to render, and the answer is a plain 307 whose Location is same-origin by construction
// (signupHref only ever builds a /login path, and keeps return_to only through sanitizeReturnTo).
import { signupHref } from '@/lib/auth/login-mode';

export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  const returnTo = new URL(req.url).searchParams.get('return_to');
  return new Response(null, { status: 307, headers: { location: signupHref(returnTo), 'cache-control': 'no-store' } });
}
