'use client';

// "I forgot my password" — unauthenticated-ok form that fires
// POST /api/auth/reset-password-request. Success is shown as a neutral
// "check your email" message regardless of whether the address is
// registered (anti-enumeration — matches the server policy).

import { useEffect, useRef, useState, type FormEvent } from 'react';
import HCaptcha from '@hcaptcha/react-hcaptcha';
import { BOT_CHECK_HINT, RESET_BOT_CHECK_NEEDED, RESET_BOT_CHECK_REFUSED } from '@/lib/auth/captcha';
import { authErrorMessage } from '@/lib/auth/login-errors';
import { fieldStyle, buttonBase, primaryButton } from '@/lib/ui/form-styles';
import { validateEmail } from '@/lib/auth/password-rules';
import { ASK_AGAIN_WAIT } from '@/lib/auth/reset-link';

const input = fieldStyle;
const btn = { ...buttonBase, ...primaryButton };

// Text links need a 44px tap target; inline-flex centres the label.
const linkStyle = {
  display: 'inline-flex', alignItems: 'center', minHeight: 44, padding: '0 8px', marginLeft: -8,
};

export default function ResetPasswordRequestForm({ botCheck = false }: { botCheck?: boolean }) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  // The same bot check as LoginForm: Supabase decides if it is needed (lib/auth/captcha.ts), a
  // refusal shows the widget, and only the first press without a token is held back.
  const [botCheckAsked, setBotCheckAsked] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const captchaRef = useRef<HCaptcha>(null);
  const reminded = useRef(false);
  const siteKey = process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;
  const showCaptcha = !!siteKey && (botCheck || botCheckAsked);

  // Sending removes the form, so the focused button vanishes and focus would drop to <body> with
  // nothing announced. When the view changes to "sent" (never on first render), focus the new
  // heading once the commit has put "Check your email" in it.
  const sentHeadingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sent) sentHeadingRef.current?.focus();
  }, [sent]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const err = validateEmail(email);
    if (err) {
      setError(err);
      return;
    }
    if (showCaptcha && !captchaToken && !reminded.current) {
      reminded.current = true;
      setError(RESET_BOT_CHECK_NEEDED);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/reset-password-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), ...(captchaToken ? { hcaptcha_token: captchaToken } : {}) }),
      });
      if (!res.ok) {
        // The server returns a generic validator error for shape-invalid
        // inputs — surface its message. Any other status gets a neutral
        // fallback (no raw server errors per error-copy.ts convention).
        const body = await res.json().catch(() => ({}));
        if (body?.error_code === 'BOT_CHALLENGE_FAILED') {
          setBotCheckAsked(true);
          setError(RESET_BOT_CHECK_REFUSED);
          return;
        }
        setError(
          typeof body?.message === 'string'
            ? body.message
            : "We couldn't send a reset link. Please try again.",
        );
        return;
      }
      setSent(true);
    } catch (e) {
      // QA A-08: an offline submit says so (lib/auth/login-errors.ts), never "Failed to fetch".
      setError(authErrorMessage(e, "We couldn't send a reset link. Please try again."));
    } finally {
      // Tokens are single-use: a fresh challenge after every attempt.
      reminded.current = false;
      setCaptchaToken(null);
      captchaRef.current?.resetCaptcha();
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h1 ref={sentHeadingRef} tabIndex={-1} style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Check your email</h1>
        <p role="status" style={{ color: 'var(--text-secondary)', margin: 0 }}>
          If an account exists for <strong>{email}</strong>, a reset link is on its way.
          Open the link in this browser to continue. {ASK_AGAIN_WAIT}
        </p>
        <p style={{ color: 'var(--text-muted)', fontSize: 14, margin: 0 }}>
          Can&apos;t find the email? Check your spam folder.
        </p>
        <p style={{ fontSize: 14, color: 'var(--text-muted)', margin: 0 }}>
          <a href="/login" style={linkStyle}>Back to sign in</a>
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <h1 style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Reset password</h1>
      <p style={{ color: 'var(--text-secondary)', margin: 0, fontSize: 14 }}>
        Enter your email and we’ll send you a link to set a new password.
      </p>

      <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <label
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            color: 'var(--text-secondary)',
            fontSize: 14,
          }}
        >
          Email
          <input
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            style={input}
          />
        </label>
        {showCaptcha && siteKey && (
          <HCaptcha ref={captchaRef} sitekey={siteKey}
            onVerify={(t) => {
              setCaptchaToken(t);
              setError((cur) => (cur === RESET_BOT_CHECK_NEEDED || cur === RESET_BOT_CHECK_REFUSED ? null : cur));
            }}
            onExpire={() => setCaptchaToken(null)}
            onError={() => setCaptchaToken(null)} />
        )}
        {showCaptcha && !captchaToken && (
          <p role="status" data-testid="bot-check-hint" style={{ color: 'var(--text-muted)', margin: 0, fontSize: 13 }}>{BOT_CHECK_HINT}</p>
        )}
        <button type="submit" disabled={busy} style={btn}>
          {busy ? 'Sending…' : 'Send reset link'}
        </button>
      </form>

      {error && (
        <p role="alert" style={{ color: 'var(--status-failed, #f66)', margin: 0, fontSize: 14 }}>
          {error}
        </p>
      )}

      <p style={{ fontSize: 14, color: 'var(--text-muted)', margin: 0 }}>
        <a href="/login" style={linkStyle}>Back to sign in</a>
      </p>
    </div>
  );
}
