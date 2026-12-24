// POST /api/events — practice events for the KPI board, stored in OUR OWN database
// (public.practice_events, migrations 046 and 054). The page sends them with navigator.sendBeacon
// (lib/practice-queue.ts), which never reads the answer, so every answer is an empty body:
// nothing is echoed back.
//
// Body: `{ "events": [ { "name": "<event>", "prop": "<word>" | null }, ... ] }`, 1 to 20
// events, every one on the closed list in lib/practice-allowlist.ts. Anything off it refuses
// the whole batch.
//
// WHO: the account comes from the server session (lookupUser) ONLY. The body has no user field
// and a body that carries one is refused (exact keys). Signed out, the row gets a one-week
// anonymous hash instead (lib/practice-events-server.ts), never a user id. An Auth ERROR
// (who the caller is is unknown) stores nothing (#799).
//
// ORDER: same-origin guard (CSRF; lib/same-origin) → body size and shape → per-IP-hash limit
// (before the session is read) → session → per-user limit → INSERT.
//
// Answers: 204 stored (or silently not stored: the table does not exist yet, the database
// failed, or Supabase Auth answered with an error; never a user-visible error) · 400 bad body · 403 cross-origin · 413 too large ·
// 429 over a limit. Every answer is private, no-store.
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { lookupUser } from '@/lib/auth/supabase';
import { clientIp, hashIp } from '@/lib/client-ip';
import { admitEventsIp, admitEventsUser } from '@/lib/events-rate-limit';
import { MAX_BODY_CHARS, parseEventBatch } from '@/lib/practice-allowlist';
import { insertPracticeEvents, practiceAnonHash } from '@/lib/practice-events-server';
import { crossOriginRefusal } from '@/lib/same-origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A route file may export only HTTP handlers and route config (next build refuses anything
// else), so the body cap lives in lib/practice-allowlist.ts.

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;
const answer = (status: number) => new NextResponse(null, { status, headers: NO_STORE });

export async function POST(req: NextRequest) {
  if (crossOriginRefusal(req)) return answer(403);
  try {
    let text: string;
    try {
      text = await req.text();
    } catch {
      return answer(400);
    }
    if (text.length > MAX_BODY_CHARS) return answer(413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return answer(400);
    }
    const events = parseEventBatch(body);
    if (!events) return answer(400);

    const ip = clientIp(req);
    if (!admitEventsIp(hashIp(ip))) return answer(429);
    const session = await lookupUser();
    // #799: an Auth ERROR is not "signed out" — the caller may be signed in. Drop the batch
    // (204, no row) rather than store it as anonymous and miscount the KPIs. No retry: a second
    // Auth call per beacon would double the load on an Auth server that is already failing.
    if (session.status === 'auth_error') return answer(204);
    const userId = session.status === 'signed_in' ? session.user.user_id : null;
    if (userId !== null && !admitEventsUser(userId)) return answer(429);

    await insertPracticeEvents(userId, userId === null ? practiceAnonHash(ip) : null, events);
    return answer(204);
  } catch (err) {
    // Fail closed and silent: nothing stored, nothing shown. The beacon never reads this.
    Sentry.captureException(err);
    return answer(204);
  }
}
