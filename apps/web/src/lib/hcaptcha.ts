// hCaptcha server-side verification — V3 Phase 1b (TSD §1.1, V3-C1).
//
// Pure helper: no `pg`, no `next` imports, so it can be unit tested with a
// stubbed global `fetch`. Fails CLOSED on every error path (missing secret,
// network failure, non-2xx, malformed JSON, timeout): a bot-challenge outage
// must not open the gate. One overall deadline (HCAPTCHA_TIMEOUT_MS) covers
// both the fetch and the body read; on expiry the result is
// { success: false, errorCodes: ['timeout'] }. The deadline is a timer race,
// so it holds even if fetch/json ignore the AbortSignal passed to fetch.

export const HCAPTCHA_VERIFY_URL = 'https://hcaptcha.com/siteverify';

export type HcaptchaResult = { success: boolean; errorCodes?: string[] };

export const HCAPTCHA_TIMEOUT_MS = 5000;

export type HcaptchaOpts = {
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export async function verifyHcaptchaToken(
  token: string,
  remoteip?: string,
  opts: HcaptchaOpts = {},
): Promise<HcaptchaResult> {
  const secret = process.env.HCAPTCHA_SECRET_KEY;
  if (!secret) return { success: false, errorCodes: ['missing-secret-env'] };
  if (typeof token !== 'string' || token.length === 0) {
    return { success: false, errorCodes: ['missing-input-response'] };
  }

  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (remoteip) form.set('remoteip', remoteip);

  const timeoutMs = opts.timeoutMs ?? HCAPTCHA_TIMEOUT_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const controller = new AbortController();

  // Never rejects: every error path inside is caught, so a late failure of an
  // abandoned fetch (e.g. AbortError after the deadline) cannot go unhandled.
  const work = (async (): Promise<HcaptchaResult> => {
    try {
      const res = await fetch(HCAPTCHA_VERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
      if (!res.ok) return { success: false, errorCodes: [`http-${res.status}`] };
      const json = (await res.json()) as { success?: unknown; 'error-codes'?: unknown };
      if (json.success === true) return { success: true };
      const errorCodes = Array.isArray(json['error-codes'])
        ? (json['error-codes'] as unknown[]).filter((c): c is string => typeof c === 'string')
        : [];
      return { success: false, errorCodes };
    } catch {
      return { success: false, errorCodes: ['network-error'] };
    }
  })();

  let timer: unknown;
  const deadline = new Promise<HcaptchaResult>((resolve) => {
    timer = setTimer(() => {
      resolve({ success: false, errorCodes: ['timeout'] });
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimer(timer);
  }
}
