// Resend client wrapper — V3 Phase 1a (TSD §M1).
//
// Sends transactional emails via the Resend HTTPS API. Best-effort: on
// failure we log + capture to Sentry and return, NEVER throw. The webhook
// and other callers rely on this to not block the request flow (TSD §M).
//
// Retry policy: one retry on 5xx or network errors, 1s backoff. 4xx is
// permanent (bad address, domain not verified, etc.) and surfaces to logs
// without retry — retrying is pointless and costs the sender's reputation.
//
// Time bound (#730): one sendEmail call has a TOTAL budget of SEND_BUDGET_MS
// (5 s) across both attempts, the body reads and the pause between them. Each
// attempt is aborted (AbortController) AND raced against a timer, so a Resend
// connection that never answers cannot hold the caller. The retry happens only
// if the pause fits in the budget with time left after it. On expiry the call
// returns {ok:false, error:'... timed out ...'}; it never throws. The billing
// webhook awaits up to two sends per event, so the worst case is ~10 s.
//
// From address:
//   notifications@stem-loops.com — once the domain is verified in Resend.
//   onboarding@resend.dev        — fallback when it isn't (Resend's shared
//                                  sandbox sender, usable without domain
//                                  verification; delivers only to the
//                                  account owner's verified address in
//                                  sandbox, which is acceptable for Phase
//                                  1a bring-up).
// Override with RESEND_FROM env if a different address is required.
//
// Reply-to: EMAIL_REPLY_TO, when set, becomes the Resend `reply_to`, so the
// footer's "Reply if something doesn't work" line reaches a person (audit
// F20). Unset or blank: no reply_to is sent, and footerFor() in
// templates/shared.ts drops the reply line on the same test (E10). No default
// address is coded here on purpose.

import * as Sentry from '@sentry/nextjs';

const RESEND_API_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'stem-loops <notifications@stem-loops.com>';
const SANDBOX_FROM = 'onboarding@resend.dev';

/** Total time one sendEmail call may take, across attempts and the pause. */
export const SEND_BUDGET_MS = 5000;
const RETRY_PAUSE_MS = 1000;

/** Test seam; production passes nothing. */
export interface SendEmailOpts {
  budgetMs?: number;
  pauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

class BudgetExpired extends Error {}

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  /**
   * Plain-text part (emails v1.2 §2.5, E9). Every template renders one; it is
   * optional here only so a caller without one still sends HTML.
   */
  text?: string;
  /** Resend tag (shows up in the dashboard). Use template name. */
  tag: string;
  /**
   * Stable per-send key. Resend dedupes concurrent + retried requests that
   * share this value for ~24h, so the webhook's retry-on-5xx path cannot
   * accidentally double-send if the client times out between the API's
   * write and its 200 response (PR #38 Lens A finding).
   *
   * Callers compose the key from the real business id — e.g.
   * `welcome:<user_id>`, `receipt-sub:<invoice_id>` — not from fetched state.
   * See dispatch.ts for the canonical shapes.
   */
  idempotencyKey: string;
}

export interface SendEmailResult {
  ok: boolean;
  id?: string;
  status?: number;
  error?: string;
}

function getFromAddress(): string {
  const override = process.env.RESEND_FROM?.trim();
  if (override) return override;
  // If the domain-verified from is explicitly disabled (e.g. RESEND_SANDBOX=1
  // for CI / preview deploys where notifications@stem-loops.com isn't
  // verified yet), fall back to Resend's shared sandbox sender.
  if (process.env.RESEND_SANDBOX === '1') return SANDBOX_FROM;
  return DEFAULT_FROM;
}

function isRetryable(status: number): boolean {
  return status >= 500 && status <= 599;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * Send one email. Never throws. Returns {ok:false, ...} on failure so the
 * caller can log/metric without wrapping in try/catch.
 *
 * Testability: we read `globalThis.fetch` so tests can swap it out without
 * touching a transport module.
 */
export async function sendEmail(
  input: SendEmailInput,
  opts: SendEmailOpts = {},
): Promise<SendEmailResult> {
  const budgetMs = opts.budgetMs ?? SEND_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? RETRY_PAUSE_MS;
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? sleep;
  const deadline = now() + budgetMs;
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    // Treat an unset key as a graceful skip in non-prod. In prod we still
    // return {ok:false} and log a warning — webhook continues, Sentry sees
    // the misconfig.
    const msg = 'RESEND_API_KEY not set; skipping email send';
    console.warn(`[emails] ${msg} tag=${input.tag}`);
    return { ok: false, error: msg };
  }

  const replyTo = process.env.EMAIL_REPLY_TO?.trim();
  const payload = {
    from: getFromAddress(),
    to: input.to,
    subject: input.subject,
    html: input.html,
    ...(input.text ? { text: input.text } : {}),
    tags: [{ name: 'template', value: input.tag }],
    ...(replyTo ? { reply_to: replyTo } : {}),
  };

  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    // Idempotency-Key is honored by Resend to dedupe retries/concurrent
    // sends on the SAME key for ~24h. Combined with our own retry-on-5xx,
    // this makes a timed-out send safe to retry.
    'Idempotency-Key': input.idempotencyKey,
  };

  const report = (log: (m: string) => void, msg: string, err: unknown) => {
    log(`[emails] ${msg} tag=${input.tag}`);
    try {
      Sentry.captureException(err, {
        tags: { subsystem: 'emails', template: input.tag },
      });
    } catch {
      // Sentry may not be initialized in tests; ignore.
    }
  };
  const timedOut = (lastErr?: string, lastStatus?: number): SendEmailResult => {
    const error =
      `resend send timed out after ${budgetMs}ms budget` +
      (lastErr ? ` (last error: ${lastErr})` : '');
    report(console.error, `send ${error}`, new Error(error));
    return { ok: false, status: lastStatus, error };
  };

  // Up to 2 attempts total: initial + 1 retry on 5xx or network error, all
  // inside the one budget.
  let lastErr: string | undefined;
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) return timedOut(lastErr, lastStatus);
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new BudgetExpired());
      }, remaining);
    });
    expired.catch(() => {});
    // Fetch and body reads are one unit, so both sit inside the bound.
    const run = async () => {
      const res = await fetch(RESEND_API_URL, {
        method: 'POST',
        headers,
        body,
        signal: ctl.signal,
      });
      if (res.ok) {
        let id: string | undefined;
        try {
          const parsed = (await res.json()) as { id?: string };
          id = parsed?.id;
        } catch {
          // Body may be empty/non-JSON on some edge responses; still success.
        }
        return { res, id, errText: '' };
      }
      let errText = '';
      try {
        errText = await res.text();
      } catch {
        // ignore
      }
      return { res, id: undefined, errText };
    };
    try {
      const running = run();
      running.catch(() => {});
      const { res, id, errText } = await Promise.race([running, expired]);
      lastStatus = res.status;
      if (res.ok) return { ok: true, id, status: res.status };
      lastErr = `resend ${res.status}: ${errText.slice(0, 500)}`;
      if (!isRetryable(res.status) || attempt === 2) {
        report(console.warn, `send failed ${lastErr}`, new Error(lastErr));
        return { ok: false, status: res.status, error: lastErr };
      }
    } catch (err) {
      if (err instanceof BudgetExpired) return timedOut(lastErr, lastStatus);
      lastErr = err instanceof Error ? err.message : String(err);
      if (attempt === 2) {
        report(console.error, `send network error ${lastErr}`, err);
        return { ok: false, error: lastErr };
      }
    } finally {
      clearTimeout(timer);
    }
    // Retryable failure: the pause must fit in the budget with time to spare.
    if (deadline - now() <= pauseMs) return timedOut(lastErr, lastStatus);
    await wait(pauseMs);
  }
  // Unreachable, but TS wants a return.
  return { ok: false, status: lastStatus, error: lastErr };
}
