// /jobs/[id] — the play-along page (V3 Story 1).
//
// STORY 1.5 — SIGN-IN IS REQUIRED. Jon, 2026-11-10: "Right from the start,
// let's require sign in so we know who's using it." A signed-out visitor is
// redirected to /login before any of the job body renders, so THIS PAGE is
// unreachable without an account.
//
// A PAGE-LEVEL REDIRECT PROTECTS NOTHING BUT THE PAGE. It is not an authorisation
// boundary and must never be read as one. Every byte the player shows comes from
// /api/jobs/:id, /api/jobs/:id/stems and /api/jobs/:id/play-chords, which a caller can
// request directly without ever loading this page; before SEC-1 those three never
// called getUser(), and an unauthenticated GET returned 200 with 60 presigned R2 URLs
// (a 1-byte range request to one returned 206 audio/wav). The check that matters is on
// those routes, not here: src/lib/job-access.ts — a job with a user_id is served to
// that user alone (404 for anyone else), a job with user_id NULL (started without an
// account) is served to anyone holding its id. test/job-access-routes.test.mjs runs the
// real routes. Presigned URLs already issued cannot be recalled; they expire on their own.
//
// The gate is a verbatim copy of the ONE authenticated-page pattern this repo
// already has — `await getUser()` then `redirect('/login?return_to=…')`, as in
// src/app/account/page.tsx, src/app/account/delete/page.tsx and
// src/app/trial/page.tsx. No new auth mechanism, and nothing under
// src/app/auth/ or src/lib/auth/ is touched. (/history is NOT a precedent: its
// own header says "Anonymous history page … No login.")
//
// That gate is why this file is a Server Component and the body lives in
// ./JobView: `getUser()` reads cookies, which a client component cannot do,
// and the polling loop cannot live in a server component. src/app/trial/
// already pairs a gated server page with a colocated client child the same way.
//
// `force-dynamic` because the gate reads the session cookie on every request;
// the same line appears for the same reason on /account and /trial.

import type { Metadata, Viewport } from 'next';
import { redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/supabase';
import { isDemoJob } from '@/lib/demo-songs';
import { jobSignInHref } from '@/lib/set-lists';
import JobView from './JobView';

export const metadata: Metadata = { title: 'Play along', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

// The player is a fixed, edge-to-edge screen that pads itself with the
// safe-area insets (design v1.4, P1.1), and env(safe-area-inset-*) is only
// non-zero under viewport-fit=cover. Since #360 the root layout opts in for every
// page (body and the fixed edge elements pad themselves), so this segment export is redundant;
// it stays, harmlessly, as a local guarantee for the player.
export const viewport: Viewport = { viewportFit: 'cover' };

export default async function JobPage(props: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await props.params;
  // Sign-in comes back here with the set it was opened from, so "Next song" still works.
  const signInHref = jobSignInHref(params.id, (await props.searchParams)?.set);
  const user = await getUser();
  if (!user) {
    // DEMO SONGS PLAY SIGNED OUT (Slice 2a; DB-12a, Jon 2026-11-17: "should people play the
    // demo songs without signing in? I recommend yes, for the demos only."). The gate now
    // looks the id up first — ONE read, scoped to `is_demo = true` rows (lib/demo-songs.ts)
    // — and only a retained demo row skips the redirect. Every other id, a malformed one
    // included, still goes to /login exactly as before. As above, this is not the
    // authorisation boundary: the API routes apply the same rule (lib/job-access.ts).
    if (await isDemoJob(params.id)) return <JobView id={params.id} signedIn={false} />;
    redirect(signInHref);
  }

  // Signed in, always, past the gate above: the back arrow goes to the library.
  return <JobView id={params.id} signedIn signInHref={signInHref} />;
}
