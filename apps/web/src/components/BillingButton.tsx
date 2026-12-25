'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import HCaptcha from '@hcaptcha/react-hcaptcha';
import { secondaryButton } from '@/lib/ui/form-styles';

type Props = {
  label: string;
  endpoint: '/api/billing/checkout' | '/api/billing/portal';
  body?: Record<string, string>;
  returnTo: string;
  primary?: boolean;
};

/** A 429 from our own checkout carries the sentence to show; null for any other answer. */
async function rateLimitSentence(res: Response): Promise<string | null> {
  if (res.status !== 429) return null;
  const j = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
  return j?.code === 'RATE_LIMITED' && j.error ? j.error : null;
}

/**
 * Back from Stripe: Safari shows the page exactly as it was left (bfcache), so a button left at
 * "Redirecting…" would stay unpressable. `run` makes it live again. An ordinary load (pageshow with
 * persisted false) changes nothing.
 */
function useRestoredPage(run: () => void) {
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) latest.current();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);
}

// POSTs to a /api/billing/* route and follows the returned URL. 401 -> login.
export default function BillingButton({ label, endpoint, body, returnTo, primary = true }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Decision 1A: the server refused a plan checkout because a subscription is
  // live (409 PLAN_ALREADY_ACTIVE). Its sentence is shown as sent, with a link
  // to where the plan is managed, instead of the generic "unavailable" line.
  const [manageUrl, setManageUrl] = useState<string | null>(null);
  useRestoredPage(() => setBusy(false));

  async function go() {
    setBusy(true);
    setError(null);
    setManageUrl(null);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (res.status === 401) {
        window.location.href = `/login?return_to=${encodeURIComponent(returnTo)}`;
        return;
      }
      if (res.status === 409) {
        const j = (await res.json().catch(() => ({}))) as { code?: string; error?: string; manage_url?: string };
        if ((j.code === 'PLAN_ALREADY_ACTIVE' || j.code === 'CHECKOUT_SUPERSEDED') && j.error) {
          setError(j.error);
          setManageUrl(j.manage_url === '/account' ? '/account' : null);
          setBusy(false);
          return;
        }
      }
      const limited = await rateLimitSentence(res);
      if (limited) {
        setError(limited);
        setBusy(false);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const json = (await res.json()) as { checkout_url?: string; portal_url?: string };
      const url = json.checkout_url ?? json.portal_url;
      if (!url) throw new Error('no url');
      window.location.href = url;
    } catch {
      setError('Billing is temporarily unavailable. Please try again shortly.');
      setBusy(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={go}
        disabled={busy}
        style={buttonStyle(primary, busy)}
      >
        {busy ? 'Redirecting…' : label}
      </button>
      {error && (
        <p role="alert" style={{ color: 'var(--status-failed, #f66)', fontSize: 13, margin: '6px 0 0' }}>
          {error}
          {manageUrl && (
            <>
              {' '}
              <a href={manageUrl} style={{ display: 'inline-block', minHeight: 24, lineHeight: '24px', color: 'var(--text-primary)' }}>
                Go to Account
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}

// primary = the view's ONE lime fill (brand A5). Anything else is the brand's
// secondary (form-styles.ts secondaryButton, §7.1): transparent, a 1.5px
// --border-control edge (4.10:1, WCAG 1.4.11), weight 500. --border-default is
// decorative only (1.35:1) and must not be a control's edge.
function buttonStyle(primary: boolean, busy: boolean) {
  return {
    width: '100%', minHeight: 44, padding: '0 16px', borderRadius: 8, cursor: busy ? 'wait' : 'pointer',
    ...(primary
      ? { fontWeight: 600, border: 'none', background: 'var(--btn-primary-bg, var(--accent))', color: 'var(--btn-primary-text, #000)' }
      : secondaryButton),
    opacity: busy ? 0.7 : 1,
  } as const;
}

// ---------------------------------------------------------------------------
// Credit-pack checkout (V3-C1 bot gate) — ONE hCaptcha for the whole page.
//
// Design: tapping "Buy Credits" on a pack selects it and reveals a single
// full-width verification panel below the grid. Solving the captcha submits
// checkout immediately, so the token is never held: hCaptcha tokens are
// single-use and expire after 120s (docs.hcaptcha.com), which rules out
// solving up front and carrying a token while the user compares packs.
// The widget lives outside the cards, so card width can no longer clip it.
// ---------------------------------------------------------------------------
type PackCtx = {
  selected: string | null;
  busy: boolean;
  select: (packCode: string) => void;
};
const PackContext = createContext<PackCtx | null>(null);

export function CreditPackCheckout({ children, returnTo }: { children: ReactNode; returnTo: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const captchaRef = useRef<HCaptcha>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const siteKey = process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;

  useEffect(() => {
    if (selected) panelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [selected]);
  // The solved check went with the checkout that was left, and hCaptcha tokens are single-use: ask
  // for a new one, or the panel would show a ticked box that does nothing.
  useRestoredPage(() => {
    if (!busy) return;
    captchaRef.current?.resetCaptcha();
    setBusy(false);
  });

  function select(packCode: string) {
    if (busy) return;
    // Picking a different pack discards any half-solved challenge.
    if (selected && selected !== packCode) captchaRef.current?.resetCaptcha();
    setError(null);
    setSelected(packCode);
  }

  async function submit(token: string) {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pack_code: selected, hcaptcha_token: token }),
      });
      if (res.status === 401) {
        window.location.href = `/login?return_to=${encodeURIComponent(returnTo)}`;
        return;
      }
      const limited = await rateLimitSentence(res);
      if (limited) {
        captchaRef.current?.resetCaptcha();
        setError(limited);
        setBusy(false);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const json = (await res.json()) as { checkout_url?: string };
      if (!json.checkout_url) throw new Error('no url');
      window.location.href = json.checkout_url;
    } catch {
      // Token is spent either way; force a fresh challenge for the retry.
      captchaRef.current?.resetCaptcha();
      setError('Billing is temporarily unavailable. Please try again shortly.');
      setBusy(false);
    }
  }

  return (
    <PackContext.Provider value={{ selected, busy, select }}>
      {children}
      {selected && (
        <div
          ref={panelRef}
          role="group"
          aria-label="Verify you are human to continue to checkout"
          style={{
            marginTop: 16, padding: 16, borderRadius: 12, boxSizing: 'border-box', maxWidth: '100%',
            border: '1px solid var(--border-default, #333)', background: 'var(--bg-card, #151515)',
            display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 12,
          }}
        >
          <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
            {busy ? 'Redirecting to checkout…' : 'Quick check, then you go straight to checkout.'}
          </div>
          {siteKey ? (
            // overflow-x guard: if the real widget is ever wider than the
            // viewport it scrolls inside this box instead of the page.
            <div style={{ maxWidth: '100%', overflowX: 'auto' }}>
              <HCaptcha
                ref={captchaRef}
                sitekey={siteKey}
                onVerify={(t) => { void submit(t); }}
                onError={() => setError('Bot check failed to load. Please try again.')}
              />
            </div>
          ) : (
            <p role="alert" style={{ color: 'var(--status-failed, #f66)', fontSize: 13, margin: 0 }}>
              Bot check is unavailable. Please try again later.
            </p>
          )}
          {error && <p role="alert" style={{ color: 'var(--status-failed, #f66)', fontSize: 13, margin: 0 }}>{error}</p>}
          <button
            type="button"
            onClick={() => { setSelected(null); setError(null); }}
            disabled={busy}
            style={{ minHeight: 44, padding: '0 8px', background: 'transparent', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline' }}
          >
            Cancel
          </button>
        </div>
      )}
    </PackContext.Provider>
  );
}

// Per-card button. Must render inside <CreditPackCheckout>.
// variant: 'primary' (the default, unchanged) is the lime fill; 'quiet' is the
// brand secondary, for views whose one lime action is something else (/pricing:
// "Get Pro"). Presentation only — the click path is identical for both.
export function PackBuyButton({ packCode, label, variant = 'primary' }: { packCode: string; label: string; variant?: 'primary' | 'quiet' }) {
  const ctx = useContext(PackContext);
  const active = ctx?.selected === packCode;
  return (
    <button
      type="button"
      onClick={() => ctx?.select(packCode)}
      disabled={!ctx || ctx.busy}
      aria-pressed={active}
      style={{ ...buttonStyle(variant === 'primary', Boolean(ctx?.busy)), outline: active ? '2px solid var(--text-primary)' : undefined, outlineOffset: 2 }}
    >
      {label}
    </button>
  );
}
