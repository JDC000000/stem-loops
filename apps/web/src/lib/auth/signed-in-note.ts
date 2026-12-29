// "Signed in as <email>", shown once after a sign-in through a one-time email link.
//
// POST /api/auth/confirm sets this cookie when a one-time link (type magiclink) signs someone in.
// It holds no account detail, only `1`. components/SignedInNote.tsx (root layout) sees it on the
// page the person lands on, clears it at once and asks /api/auth/me for the email, so the email
// always comes from the session. Password, Google, sign-up and reset sign-ins never set it.
// Not httpOnly: the note clears it from the page.

export const SIGNED_IN_NOTE_COOKIE = 'sl-signed-in-note';

/** Long enough for the redirect to land, short enough not to outlive it. */
export const SIGNED_IN_NOTE_MAX_AGE_S = 120;

/** True when a `document.cookie` string holds the note's cookie. */
export function hasSignedInNote(cookieHeader: string): boolean {
  return cookieHeader.split(';').some((c) => c.trim() === `${SIGNED_IN_NOTE_COOKIE}=1`);
}
