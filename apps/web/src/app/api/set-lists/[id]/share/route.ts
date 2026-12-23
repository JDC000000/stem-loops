// GET    /api/set-lists/:id/share   the list's live link, or null when sharing is off.
// POST   /api/set-lists/:id/share   turn sharing on: the live link, made now if there is none.
// DELETE /api/set-lists/:id/share   turn it off. The next POST makes a NEW link.
//
// The answer is a PATH (/s/<token>); the page adds its own origin. The Demo set has no database
// row and cannot be shared: `demo` is not a uuid, so it is 404 here.
//
// SECURITY: as the sibling routes. Same-origin guard first on writes, owner from getUser(), and
// a list that is not the caller's is 404. Errors: 401 AUTH_REQUIRED · 403 BAD_ORIGIN ·
// 404 NOT_FOUND · 500 INTERNAL_ERROR
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getUser } from '@/lib/auth/supabase';
import { BAD_ORIGIN, crossOriginRefusal } from '@/lib/same-origin';
import { isUuid } from '@/lib/set-lists';
import { sharePath, type ShareResponse } from '@/lib/set-share';
import { createShare, getLiveShare, revokeShare } from '@/lib/set-share-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

type Ctx = { params: Promise<{ id: string }> };

const fail = (status: number, error_code: string, message: string) =>
  NextResponse.json({ error_code, message }, { status, headers: NO_STORE });
const notFound = () => fail(404, 'NOT_FOUND', 'Set list not found.');
const answer = ({ token, full }: { token: string | null; full: boolean }) => {
  const body: ShareResponse = { share: token ? { path: sharePath(token) } : null, ...(full ? { full: true as const } : {}) };
  return NextResponse.json(body, { headers: NO_STORE });
};

function broke(err: unknown, method: string, message: string) {
  Sentry.captureException(err);
  console.error(`${method} /api/set-lists/:id/share error:`, err instanceof Error ? err.message : 'unknown');
  return fail(500, 'INTERNAL_ERROR', message);
}

export async function GET(_req: NextRequest, props: Ctx) {
  const params = await props.params;
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to share your set lists.');
    if (!isUuid(params?.id)) return notFound();
    const r = await getLiveShare(user.user_id, params.id);
    return r ? answer(r) : notFound();
  } catch (err) {
    return broke(err, 'GET', 'We could not check this set’s link. Please try again.');
  }
}

export async function POST(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to share your set lists.');
    if (!isUuid(params?.id)) return notFound();
    const r = await createShare(user.user_id, params.id);
    return r ? answer(r) : notFound();
  } catch (err) {
    return broke(err, 'POST', 'We could not make a link for this set. Please try again.');
  }
}

export async function DELETE(req: NextRequest, props: Ctx) {
  const params = await props.params;
  const refusal = crossOriginRefusal(req);
  if (refusal) return fail(403, BAD_ORIGIN, refusal);
  try {
    const user = await getUser();
    if (!user) return fail(401, 'AUTH_REQUIRED', 'Sign in to share your set lists.');
    if (!isUuid(params?.id)) return notFound();
    const r = await revokeShare(user.user_id, params.id);
    return r ? answer({ token: null, full: r.full }) : notFound();
  } catch (err) {
    return broke(err, 'DELETE', 'We could not turn off this link. Please try again.');
  }
}
