// Welcome, Free account (lifecycle email, s29b). Service email, sent once per new account.
// Trigger and guards: lib/emails/lifecycle.ts. The subscriber welcome is welcome.ts (R2).
//
// Factual only: no pricing link, no prompt to buy (D3, emails v1.2 §2.8). Every number is read
// from its source: the monthly quota from plans.monthly_job_quota (passed in by lifecycle.ts),
// the retention from FREE_RETENTION_HOURS (lib/retention.ts; every recipient is signed in, so
// their songs get the signed-in Free 7 days), the length cap from MAX_TRACK_SEC
// (lib/play/types.ts). The only typed number is 24, hours per day (hours -> days).

import { chordsLineShown } from '@/lib/chords-claim';
import { MAX_TRACK_SEC } from '@/lib/play/types';
import { FREE_RETENTION_HOURS } from '@/lib/retention';
import { footerFor, h1, lifecycleStopUrl, p, plainText, shell, siteBaseOf, type RenderedEmail } from './shared';

export interface WelcomeFreeVars {
  /** plans.monthly_job_quota for 'free'; null omits the sentence. */
  free_quota?: number | null;
  siteBase?: string;
}

const NB = '\u00a0';
export const WELCOME_FREE_SUBJECT = 'Welcome to stem-loops';

export function renderWelcomeFree(vars: WelcomeFreeVars = {}): RenderedEmail {
  const base = siteBaseOf(vars.siteBase);
  const subject = WELCOME_FREE_SUBJECT;
  const preheader = 'Your free account is set up. Add a song to start.';
  const lead = 'Your free account is set up.';
  // DB-17 (lib/chords-claim.ts): no chord claim when the switch is off. Same lines as welcome.ts.
  const how = chordsLineShown()
    ? 'Add a song and it opens in the player: six stems on faders, with a chord track to play along to.'
    : 'Add a song and it opens in the player: six stems on faders, to play along to.';
  const minutes = Math.floor(MAX_TRACK_SEC / 60);
  const quota =
    typeof vars.free_quota === 'number' && Number.isFinite(vars.free_quota) && vars.free_quota > 0
      ? `The Free plan covers ${vars.free_quota} songs a month. `
      : '';
  const limits =
    `${quota}Songs longer than ${minutes}${NB}minutes use the first ${minutes}${NB}minutes. ` +
    `Free songs are kept for ${FREE_RETENTION_HOURS / 24}${NB}days.`;
  const cta = { label: 'Add a song', url: `${base}/` };
  const footer = footerFor('service');
  const stopUrl = lifecycleStopUrl(base);

  const bodyHtml = [h1(WELCOME_FREE_SUBJECT), p(lead), p(how), p(limits)].join('\n');
  const html = shell({ subject, preheader, bodyHtml, cta, footer, siteBase: base, stopUrl });
  const text = plainText({ paragraphs: [lead, how, limits], cta, footer, stopUrl });
  return { subject, html, text };
}
