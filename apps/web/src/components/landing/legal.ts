// Public contact address for the legal pages (terms + privacy). Set by Jon 2026-10-10.
export const CONTACT_EMAIL = 'joncartwright00@gmail.com';
export const CONTACT_URL = `mailto:${CONTACT_EMAIL}`;
export const CONTACT_LABEL = CONTACT_EMAIL;
// Beta feedback (QA S4 / G5): the same inbox, with a subject so it can be filtered. Rendered by
// components/AccountActions.tsx (/account) and app/(landing)/help/page.tsx. No backend.
export const FEEDBACK_SUBJECT = 'stem-loops beta feedback';
export const FEEDBACK_URL = `${CONTACT_URL}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}`;
// "Last updated" on each legal page, kept SEPARATE so each date moves only when that page's text
// does (QA C-12 follow-up, 2026-11-18). ISO days: lib/seo/pages.ts builds each page's lastModified
// from the same constant, and the copy-truth surfaces test pins that the two agree.
//
// The DB-17 chord switch (lib/chords-claim.ts) changes the text of BOTH pages without a code
// change, so the SHOWN day is the later of the constant and CHORDS_CLAIMS_CHANGED_ON (legalUpdated).
// No imports beyond that relative one, so lib/seo (loaded directly by node in tests) can read this.
import { legalUpdated } from '../../lib/chords-claim.ts';

export const TERMS_UPDATED_ON = '2026-12-24';
// 2026-12-18: /terms D6 day moved to 5 January 2027 (LEDGER-29B row 10); 2026-12-22: to 31 January 2027 (row 75);
// 2026-12-23: Free uploads count as monthly songs (JON 30B-UPLOADS).
// 2026-12-24: /terms Deletion says signed-in Free songs are kept 7 days (29B, FREE_RETENTION_HOURS).
// 2026-12-14: /privacy text changed (#841 sign-in rule; D11 "song" not "job", #837 round 2),
// shown from the paid launch (moved from Fri 2026-12-11 to Sat 2026-12-12, then to Mon 2026-12-14), the same day as the terms.
// 2026-12-22: /privacy adds "Where you came from" (29B, migration 050, LEDGER-29B row 75).
// 2026-12-23: /privacy adds the saved part names (migration 053).
// 2026-12-23: /privacy: a bandmate's copy keeps a song's chords after its audio expires, until Remove or account deletion (KEEPCHORDS, #1099 + #1095).
// 2026-12-24: /privacy: chords are estimated on our own server (Klangio until 1 December 2026); play activity is named.
// 2026-12-24: /privacy says signed-in Free songs are kept 7 days (29B, FREE_RETENTION_HOURS).
export const PRIVACY_UPDATED_ON = '2026-12-24';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** '2026-11-21' -> '21 November 2026'. */
export function formatDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** The day each page shows and lists as lastModified (YYYY-MM-DD). */
export const termsUpdatedOn = (): string => legalUpdated(TERMS_UPDATED_ON);
export const privacyUpdatedOn = (): string => legalUpdated(PRIVACY_UPDATED_ON);
