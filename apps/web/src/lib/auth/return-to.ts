// Where a sign-in or sign-up with no destination of its own lands: the song library, which offers
// the demo songs when it is empty (30B item 2). Every flow that needs another page (billing, a
// waiting link, password reset, a job) passes its own return_to / next.
export const AFTER_SIGN_IN = '/history';

// Open-redirect guard for `?return_to=`. Only same-origin absolute paths are
// accepted ("/account", "/pricing?x=1"); anything else falls back.
export function sanitizeReturnTo(raw: string | null | undefined, fallback = '/account'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  if (!raw.startsWith('/')) return fallback;
  // "//evil.com" and "/\evil.com" are protocol-relative / browser-normalised to external hosts.
  if (raw.startsWith('//') || raw.startsWith('/\\')) return fallback;
  if (/[\u0000-\u001f]/.test(raw)) return fallback;
  return raw;
}
