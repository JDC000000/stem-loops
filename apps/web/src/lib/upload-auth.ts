// #836 (Jon, 2026-12-07): uploading a file requires sign-in.
//
// The refusal code, its sentence and the sign-in link. The server routes (POST /api/uploads and
// the upload branch of POST /api/jobs) spell the 401 body out inline, because their tests load
// each route with its imports swapped one by one; test/upload-requires-signin.test.mjs pins those
// literals to the two constants below. Used by the home form (components/landing/ToolForm.tsx shows the prompt before anything is sent, and on a
// 401 with this code if the session ended in between). Kept out of lib/error-copy.ts on purpose.

/** error_code of the 401 a signed-out upload gets (the same code as a signed-out download). */
export const UPLOAD_AUTH_REQUIRED = 'AUTH_REQUIRED';

/** The server's sentence for that 401. */
export const UPLOAD_SIGN_IN_MSG = 'Sign in to upload a file.';

/**
 * #841 round 2 (Jon, 2026-12-07): song links require sign-in too. The server's sentence for a
 * signed-out link job (same 401 code). POST /api/jobs spells it inline, pinned by
 * test/upload-requires-signin.test.mjs.
 */
export const LINK_SIGN_IN_MSG = 'Sign in to add a song link.';

/**
 * The home form's message when a LINK gets that 401 (the session ended after the form checked):
 * [heading, body]. The link stays in the box; Try again runs the sign-in-first flow.
 */
export const LINK_SIGN_IN_AGAIN = [
  'You’re signed out.',
  'Tap Try again to sign in. Your link stays in the box and starts when you’re back.',
] as const;

/** The home form's prompt: [heading, body]. */
export const UPLOAD_SIGN_IN_PROMPT = [
  'Sign in to upload a file.',
  'After you sign in you come back here. Choose the file again, then tap Separate and play.',
] as const;

/** /login, set to come back to the home form (a picked file cannot survive the round trip). */
export const UPLOAD_SIGN_IN_HREF = `/login?return_to=${encodeURIComponent('/#tool')}`;

/** True for the 401 a signed-out upload (or, since #841 round 2, link) gets. */
export function isUploadSignInRefusal(status: number, body: unknown): boolean {
  return status === 401 && !!body && typeof body === 'object' && (body as { error_code?: unknown }).error_code === UPLOAD_AUTH_REQUIRED;
}
