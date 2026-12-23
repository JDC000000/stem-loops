// Song ready (lifecycle email, s29b). Service email: tells a Free user that a song they added
// is ready, and how long it is kept. Trigger and guards: lib/emails/lifecycle.ts.
//
// Factual only: no pricing link, no prompt to buy (D3, emails v1.2 §2.8). The retention copy is
// read from RETENTION_HOURS (lib/retention.ts), never typed here, so it cannot drift from the
// sweep that deletes the song.

import { RETENTION_HOURS } from '@/lib/retention';
import {
  footerFor,
  formatDateProse,
  h1,
  lifecycleStopUrl,
  p,
  plainText,
  shell,
  siteBaseOf,
  type RenderedEmail,
} from './shared';

export interface SongReadyVars {
  job_id: string;
  /** jobs.title; often NULL for a YouTube link. Shown only when non-blank. */
  title?: string | null;
  /** When the song is deleted (JOB_RETAINED_UNTIL_SQL for this job). */
  retained_until: Date | string;
  siteBase?: string;
}

const NB = '\u00a0';
export const SONG_READY_SUBJECT = 'Your song is ready';
/** Longest title shown; a longer one is cut with an ellipsis. */
export const SONG_READY_TITLE_MAX = 120;

/** "15:04 UTC on 23 December 2026", or '' for an unreadable date. */
export function keptUntilProse(input: Date | string): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}${NB}UTC on ${formatDateProse(d)}`;
}

function cleanTitle(title: string | null | undefined): string {
  // Control characters and runs of whitespace out; the result is escaped by p().
  const t = String(title ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length <= SONG_READY_TITLE_MAX) return t;
  return `${t.slice(0, SONG_READY_TITLE_MAX - 1).trimEnd()}…`;
}

export function renderSongReady(vars: SongReadyVars): RenderedEmail {
  const base = siteBaseOf(vars.siteBase);
  const subject = SONG_READY_SUBJECT;
  const title = cleanTitle(vars.title);
  const lead = title ? `“${title}” is ready to play.` : 'Your song is ready to play.';
  const until = keptUntilProse(vars.retained_until);
  const kept = until
    ? `Free songs are kept for ${RETENTION_HOURS}${NB}hours, so this one is kept until ${until}. After that it is deleted.`
    : `Free songs are kept for ${RETENTION_HOURS}${NB}hours. After that they are deleted.`;
  const preheader = `Ready to play. Free songs are kept for ${RETENTION_HOURS}${NB}hours.`;
  const cta = { label: 'Play your song', url: `${base}/jobs/${encodeURIComponent(vars.job_id)}` };
  const footer = footerFor('service');
  const stopUrl = lifecycleStopUrl(base);

  const bodyHtml = [h1(SONG_READY_SUBJECT), p(lead), p(kept)].join('\n');
  const html = shell({ subject, preheader, bodyHtml, cta, footer, siteBase: base, stopUrl });
  const text = plainText({ paragraphs: [lead, kept], cta, footer, stopUrl });
  return { subject, html, text };
}
