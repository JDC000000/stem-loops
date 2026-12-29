'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import HCaptcha from '@hcaptcha/react-hcaptcha';
import { createBrowserClient } from '@/lib/auth/supabase';
import { AFTER_SIGN_IN, sanitizeReturnTo } from '@/lib/auth/return-to';
import { PASSWORD_MIN_LENGTH, PASSWORD_RULE_TEXT, suggestEmailFix, validatePassword, validateSignupEmail } from '@/lib/auth/password-rules';
import { InAppBrowserNote } from '@/components/InAppBrowserNote';
import { PasswordField } from '@/components/PasswordField';
import {
  appCopyError, authErrorMessage, isEmailNotConfirmed, loginErrorMessage,
  LINK_FAILED_CODES, LINK_FAILED_LINK_KEPT, LINK_FAILED_REPASTE,
  EMAIL_REFUSED_FALLBACK, RESEND_CAPTCHA_HINT, RESEND_CONFIRMATION_FAILED, RESEND_CONFIRMATION_LABEL, RESEND_CONFIRMATION_SENT,
  LINK_NOT_KEPT,
} from '@/lib/auth/login-errors';
import { BOT_CHECK_HINT, BOT_CHECK_NEEDED, BOT_CHECK_REFUSED, RESET_BOT_CHECK_NEEDED, RESET_BOT_CHECK_REFUSED, isCaptchaFailed } from '@/lib/auth/captcha';
import { forgetEmail, recallEmail, rememberEmail } from '@/lib/auth/remembered-email';
import { sendMagicLink } from '@/lib/auth/magic-link';
import { ASK_AGAIN_WAIT, sendResetLink } from '@/lib/auth/reset-link';
import { navigationGrace, trackEvent } from '@/lib/analytics';
import { fieldStyle, buttonBase, disabledButton, primaryButton, secondaryButton, secondaryEmphasisButton, textButton } from '@/lib/ui/form-styles';
import { clearPendingLink, hasPendingLink, isPendingReturnTo, resumeNonce } from '@/lib/pending-link';
import { forgetAccountStateOnInvoluntarySignOut } from '@/lib/forget-local-state';

type Mode = 'signin' | 'signup' | 'reset';
type BusyAction = Mode | 'magic' | 'google' | 'resend';

const input = fieldStyle;
const btn = buttonBase;
// White underlined text actions with a 44px tap target, never lime (brand book §7.10).
const linkBtn = textButton;
const LOGIN_FAILED = 'Sign-in did not complete. Please try again.';

const safeStorage = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export default function LoginForm({
  returnTo, initialError, initialMode = 'signin', botCheck = false,
}: {
  returnTo?: string; initialError?: string; initialMode?: Mode;
  /** Every email action needs a bot check, verified by Supabase (lib/auth/captcha.ts). */
  botCheck?: boolean;
}) {
  const rawDest = sanitizeReturnTo(returnTo, AFTER_SIGN_IN);
  const [mode, setMode] = useState<Mode>(initialMode);
  // The button that changes the mode unmounts when pressed, so focus would drop to <body> and the
  // new form would not be announced. After a mode change the person asked for, focus the heading
  // (not the email field: on a phone that opens the keyboard). Never on mount or any other render.
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The view on screen now: a refusal can arrive after the person has changed it.
  const modeRef = useRef<Mode>(initialMode);
  const focusHeadingNext = useRef(false);
  // Every mode change the person asks for must go through switchMode: a bare setMode elsewhere
  // (e.g. a future automatic change) deliberately does NOT move focus.
  function switchMode(next: Mode) {
    focusHeadingNext.current = true;
    // Reset password has no Google button: a bot check line from Sign in that names it changes with the view.
    if (next === 'reset') setError((cur) => (cur === BOT_CHECK_NEEDED ? RESET_BOT_CHECK_NEEDED : cur === BOT_CHECK_REFUSED ? RESET_BOT_CHECK_REFUSED : cur));
    // And back: leaving Reset password, its bot check line takes the wording that names Google again.
    else setError((cur) => (cur === RESET_BOT_CHECK_NEEDED ? BOT_CHECK_NEEDED : cur === RESET_BOT_CHECK_REFUSED ? BOT_CHECK_REFUSED : cur));
    modeRef.current = next;
    setMode(next);
  }
  useEffect(() => {
    if (!focusHeadingNext.current) return;
    focusHeadingNext.current = false;
    headingRef.current?.focus();
  }, [mode]);
  // A4 (2026-11-21): Google is the first and largest option; every email path (password, sign-up,
  // reset, one-time link) is folded under "Use email instead". It starts OPEN when the visitor is
  // already on an email path: sign-up or reset mode, or an error that is about email/password.
  const [emailOpen, setEmailOpen] = useState<boolean>(initialMode !== 'signin' || !!initialError);
  // Sent here by the home form with a link waiting to start (lib/pending-link.ts). "Not your
  // song?" drops it (and the marker), so whoever signs in here does not start someone else's song.
  const [dropped, setDropped] = useState(false);
  const dest = dropped && isPendingReturnTo(rawDest) ? '/' : rawDest;
  // 29B round 2 A-Q2: Back from /login takes the saved link out (deliberately: ToolForm settles it
  // on every home load without the marker), and Forward then shows this page again with the marker
  // still in return_to. So the promise below needs the saved link itself, checked once mounted
  // (the server cannot see it) and again on every pageshow (a Forward from the back/forward cache
  // runs no effect). Until then assume it is there, so the server and first client render agree.
  const [linkKept, setLinkKept] = useState(true);
  useEffect(() => {
    if (!isPendingReturnTo(dest)) return;
    const check = () => setLinkKept(hasPendingLink(safeStorage(), resumeNonce(dest.slice(1))));
    check();
    window.addEventListener('pageshow', check);
    return () => window.removeEventListener('pageshow', check);
  }, [dest]);
  const linkWaiting = isPendingReturnTo(dest) && linkKept;
  const linkGone = isPendingReturnTo(dest) && !linkKept;
  const [email, setEmail] = useState('');
  const emailRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState('');
  // F57 (copy audit v1.3.1): which action is in flight, not just "something is". Every
  // button stays disabled while any action runs, but only the pressed one changes its label,
  // so the label never names a different action than the one running.
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState<string | null>(loginErrorMessage(initialError));
  const [notice, setNotice] = useState<string | null>(null);
  // 29B round 2 A-Q1 / B-Q4: the address a sign-up confirmation went to. Once set, the form gives
  // way to a "Check your email" screen, as the reset page does (no form, no bot-check prompt).
  const [signupSentTo, setSignupSentTo] = useState<string | null>(null);
  // s29b auth-copy4 (Jon 2026-12-25): a reset request ends on the same "Check your email" screen.
  // It is set for every answer that used to show the neutral "If that email has an account" line
  // (sendResetLink resolves the same way for a known address, an unknown one and the per-address
  // send limit), so the screen never says whether the address has an account.
  const [resetSentTo, setResetSentTo] = useState<string | null>(null);
  const sentHeadingRef = useRef<HTMLHeadingElement>(null);
  // Also the way back: "Use a different email" keeps the mode, so the [mode] effect above does
  // not run, and the pressed button is gone. Focus the form's heading here.
  useEffect(() => {
    if (signupSentTo || resetSentTo) sentHeadingRef.current?.focus();
    else if (focusHeadingNext.current) {
      focusHeadingNext.current = false;
      headingRef.current?.focus();
    }
  }, [signupSentTo, resetSentTo]);
  // Slice 1b: the sign-up route's "If you already have an account, sign in instead…" reply
  // carries `sign_in: true`; the error line then gets a Sign in link beside it.
  const [offerSignIn, setOfferSignIn] = useState(false);
  // QA A-09: the address last checked for a provider typo (on leaving the field, and on
  // submit). The hint shows only while the field still holds that address.
  const [typoChecked, setTypoChecked] = useState<string | null>(null);
  const typoFix = mode === 'signup' && typoChecked !== null && typoChecked === email ? suggestEmailFix(email) : null;
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const captchaRef = useRef<HCaptcha>(null);
  // Also turned on by a `captcha_failed` answer, so a page that was open (or served) before
  // Supabase began to ask for a bot check shows one instead of failing on every press.
  const [botCheckAsked, setBotCheckAsked] = useState(false);
  const allChecked = botCheck || botCheckAsked;
  // Supabase alone decides whether a token is needed. The first press without one is stopped here
  // with a reminder; the next goes through, so a widget that cannot load never locks anyone out by
  // itself (Supabase refuses it only while its own check is on).
  const reminded = useRef(false);
  // QW-7: a password sign-in refused as "email not confirmed" offers a resend, behind its own
  // hCaptcha (the route verifies it, like sign-up).
  const [offerResend, setOfferResend] = useState(false);
  const [resendToken, setResendToken] = useState<string | null>(null);
  const resendCaptchaRef = useRef<HCaptcha>(null);
  // QW-6: an email link that could not finish in this browser (LINK_FAILED_CODES). Set from the
  // callback's ?error= or by the mount check below for a /login?code= that produced no session.
  const [linkFailed, setLinkFailed] = useState<boolean>(!!initialError && LINK_FAILED_CODES.has(initialError));
  // What happened to a waiting song link, once a link failed: still saved here, or in the other browser.
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const siteKey = process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY;
  // One widget serves sign-in, the one-time link, resend and reset. Not loaded while the email
  // options are folded: Google needs none. Sign-up always has it.
  const showCaptcha = !!siteKey && (mode === 'signup' || (allChecked && emailOpen));
  // A token goes with its widget: nothing would report it expired once the widget is gone.
  useEffect(() => {
    if (!showCaptcha) setCaptchaToken(null);
  }, [showCaptcha]);

  // Password-reset emails go through the server callback so the user lands on
  // the set-password form (the SIGNED_IN handler below would send them to
  // the library instead).
  const recoveryUrl = () =>
    `${window.location.origin}/auth/callback?type=recovery&next=${encodeURIComponent('/account/reset-password')}`;

  // Email links and the Google redirect land back on /login with a `?code=`;
  // the browser client exchanges it on init and fires SIGNED_IN, handled below.
  // A server callback route DOES exist (app/auth/callback/route.ts; recoveryUrl()
  // above uses it). Magic-link and Google stay on this self-contained path on
  // purpose -- moving them is a separate change with its own testing.
  const callbackUrl = () =>
    `${window.location.origin}/login?return_to=${encodeURIComponent(dest)}`;

  useEffect(() => {
    let unsub: (() => void) | undefined;
    try {
      const supabase = createBrowserClient();
      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        // SIGNED_OUT here is involuntary: the Sign out button is a form POST and never reaches this
        // page, so it is supabase-js noticing a dead session (refresh token revoked or rejected).
        // It clears the account-linked state (the saved link too, #934) and keeps the device-only
        // data, custom part names and unsent edits (#945, Jon 2026-12-14). A sign-in that is NOT the
        // pending-link round trip drops a saved link (lib/pending-link.ts): another person signing
        // in on this device never inherits it.
        if (event === 'SIGNED_OUT') forgetAccountStateOnInvoluntarySignOut();
        else if (event === 'SIGNED_IN' && !isPendingReturnTo(dest)) clearPendingLink(safeStorage());
        if (event === 'SIGNED_OUT' || event === 'SIGNED_IN') forgetEmail(safeStorage());
        if (event === 'SIGNED_IN' && session) window.location.assign(dest);
      });
      unsub = () => data.subscription.unsubscribe();
    } catch {
      // Missing public env: sign-in attempts will surface the error inline.
    }
    return () => unsub?.();
  }, [dest]);

  // QW-6: a one-time link or the Google return lands here as /login?code=...; the browser client
  // exchanges it while it initialises. When that produces no session (no PKCE verifier in this
  // browser: the link was requested in another one), nothing fired and the visitor saw a blank
  // form. Now: wait for initialisation, and with no session say what happened, open the email
  // options and drop the dead code from the address bar (return_to stays).
  useEffect(() => {
    let cancelled = false;
    let hadCode = false;
    try {
      hadCode = new URLSearchParams(window.location.search).has('code');
    } catch {
      hadCode = false;
    }
    if (!hadCode) return;
    void (async () => {
      let session: unknown = null;
      try {
        const { data } = await createBrowserClient().auth.getSession();
        session = data?.session ?? null;
      } catch {
        session = null;
      }
      if (cancelled || session) return;
      setError(loginErrorMessage('auth_signin_link_failed'));
      setLinkFailed(true);
      setEmailOpen(true);
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete('code');
        window.history.replaceState(window.history.state, '', url.toString());
      } catch {
        /* the copy is shown either way */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // QW-6: once a link has failed, put back the address typed here when the link was asked for
  // (same browser only; lib/auth/remembered-email.ts) and say whether a waiting song survives.
  useEffect(() => {
    if (!linkFailed) return;
    const remembered = recallEmail(safeStorage());
    if (remembered) setEmail((cur) => cur || remembered);
    if (isPendingReturnTo(dest)) {
      setLinkNote(hasPendingLink(safeStorage(), resumeNonce(dest.slice(1))) ? LINK_FAILED_LINK_KEPT : LINK_FAILED_REPASTE);
    } else {
      setLinkNote(null);
    }
  }, [linkFailed, dest]);

  // QA A-11: an error is about what was submitted; once the person edits a field it
  // describes, it goes, so it never sits beside a fresh browser validation bubble.
  function clearError() {
    setError(null);
    setOfferSignIn(false);
  }

  /** True (and a reminder is shown) when this press should wait for the bot check. */
  function botCheckMissing(): boolean {
    if (!allChecked || !showCaptcha || captchaToken || reminded.current) return false;
    reminded.current = true;
    clearError();
    setError(mode === 'reset' ? RESET_BOT_CHECK_NEEDED : BOT_CHECK_NEEDED);
    return true;
  }

  /** Tokens are single-use: always demand a fresh challenge after an attempt, however it ended. */
  function renewBotCheck() {
    reminded.current = false;
    setCaptchaToken(null);
    captchaRef.current?.resetCaptcha();
  }

  async function run(action: BusyAction, fn: () => Promise<string | null>) {
    setBusyAction(action);
    setError(null);
    setNotice(null);
    setOfferSignIn(false);
    setLinkFailed(false);
    setLinkNote(null);
    if (action !== 'resend') setOfferResend(false);
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
    } catch (e) {
      // QA A-08: never e.message from fetch or supabase-js ("Failed to fetch"): one copy map.
      const refused = isCaptchaFailed(e);
      if (refused) { setBotCheckAsked(true); setEmailOpen(true); }
      setError(refused ? (modeRef.current === 'reset' ? RESET_BOT_CHECK_REFUSED : BOT_CHECK_REFUSED) : authErrorMessage(e, action === 'signin' ? LOGIN_FAILED : action === 'resend' ? RESEND_CONFIRMATION_FAILED : undefined));
      setOfferSignIn(e instanceof Error && (e as Error & { signIn?: boolean }).signIn === true);
      if (action === 'signin' && isEmailNotConfirmed(e)) setOfferResend(true);
    } finally {
      if (action !== 'google') renewBotCheck();
      setBusyAction(null);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    // Same rule the server enforces (/api/auth/signup), so the form never
    // accepts a password the server will reject. Sign-in is never checked:
    // existing accounts may predate these rules.
    rememberEmail(safeStorage(), email);
    if (mode === 'signup') {
      // A likely typo is pointed out, never blocked (QA A-09): the address as typed is sent.
      setTypoChecked(email);
      // Same check as the server: an address most providers will bounce is caught here,
      // before a confirmation email is sent to it (Slice 1b).
      const emailError = validateSignupEmail(email);
      if (emailError) { setError(emailError); return; }
      const pwError = validatePassword(password);
      if (pwError) { setError(pwError); return; }
    } else if (botCheckMissing()) return;
    void run(mode, async () => {
      const supabase = createBrowserClient();
      if (mode === 'reset') {
        // Resolves only with the neutral answer (lib/auth/reset-link.ts); any other answer throws
        // and stays on the form as an error, as before.
        await sendResetLink(supabase, email, recoveryUrl(), captchaToken);
        setResetSentTo(email);
        return null;
      }
      if (mode === 'signup') {
        // Signup goes through the server route so the hCaptcha token is
        // verified before Supabase signUp (V3-C1).
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password, hcaptcha_token: captchaToken, return_to: dest }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean; error?: string; needs_confirmation?: boolean; sign_in?: boolean;
        };
        if (!res.ok || !json.ok) {
          // The route only ever sends its own one-line copy (lib/auth/signup-errors.ts).
          throw appCopyError(json.error ?? "We couldn't create your account just now — try again in a minute.", {
            signIn: json.sign_in === true,
          });
        }
        // 2A: the account exists now (confirmed or not). No props: nothing about who.
        trackEvent('signup', {});
        if (json.needs_confirmation) { setSignupSentTo(email); return null; }
        // Signed straight in: give `signup` a bounded moment (≤150 ms) before the navigation.
        await navigationGrace();
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({
          email, password, ...(captchaToken ? { options: { captchaToken } } : {}),
        });
        if (err) throw err;
      }
      window.location.assign(dest);
      return null;
    });
  }

  // #931: the one-time-link and resend buttons sit outside the <form>, so the browser's own email
  // check (which refuses a value with a non-ASCII space such as U+00A0 / U+3000 / U+2003 at an end)
  // never runs for them. Run it by hand, so they refuse what Sign in / Send reset link refuse.
  // An empty field keeps its own line; a refused one gets the browser's bubble, as on submit.
  // #938: with the email options folded the field is hidden, so the browser has nowhere to show
  // its bubble (Resend is the one button still reachable then). Show the browser's own message
  // in the error line instead, which sits under Google while folded. Nothing is sent either way.
  function emailAllowed(): boolean {
    if (!email) { setError('Enter your email first.'); return false; }
    const field = emailRef.current;
    if (field && !field.reportValidity()) {
      clearError();
      if (!emailOpen) setError(field.validationMessage || EMAIL_REFUSED_FALLBACK);
      return false;
    }
    return true;
  }

  function magicLink() {
    if (!emailAllowed() || botCheckMissing()) return;
    rememberEmail(safeStorage(), email);
    void run('magic', async () => {
      return sendMagicLink(createBrowserClient(), email, callbackUrl(), captchaToken);
    });
  }

  // QW-7: send the confirmation email again. Same reply whether or not the address has an
  // account waiting (the route never says), so the notice is the same line every time.
  function resendConfirmation() {
    if (!emailAllowed() || botCheckMissing()) return;
    void run('resend', async () => {
      const res = await fetch('/api/auth/resend-confirmation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, hcaptcha_token: allChecked ? captchaToken : resendToken, return_to: dest }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      // Tokens are single-use: always demand a fresh challenge after an attempt.
      setResendToken(null);
      resendCaptchaRef.current?.resetCaptcha();
      if (!res.ok || !json.ok) throw appCopyError(json.message || RESEND_CONFIRMATION_FAILED);
      setOfferResend(false);
      return RESEND_CONFIRMATION_SENT;
    });
  }

  function google() {
    void run('google', async () => {
      const { error: err } = await createBrowserClient().auth.signInWithOAuth({
        provider: 'google', options: { redirectTo: callbackUrl() },
      });
      if (err) throw err;
      return null;
    });
  }

  const submitOff = busy || (mode === 'signup' && !captchaToken);
  const title = mode === 'signup' ? 'Create account' : mode === 'reset' ? 'Reset password' : 'Sign in';

  // Errors and notices sit under the action that caused them: inside the email options when they
  // are open, under the Google button when they are folded (a Google error must never be hidden).
  const messages = (
    <>
      {error && <p role="alert" style={{ color: 'var(--status-failed, #f66)', margin: 0, fontSize: 14 }}>{error}</p>}
      {error && offerSignIn && mode === 'signup' && (
        <button type="button" style={linkBtn} data-testid="signup-sign-in"
          onClick={() => { setError(null); setOfferSignIn(false); switchMode('signin'); }}>
          Sign in
        </button>
      )}
      {error && linkNote && (
        <p data-testid="login-link-note" style={{ margin: 0, fontSize: 14, color: 'var(--text-secondary)' }}>{linkNote}</p>
      )}
      {offerResend && mode === 'signin' && (emailOpen || !allChecked) && (
        <div data-testid="login-resend" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {siteKey && !allChecked && (
            <HCaptcha ref={resendCaptchaRef} sitekey={siteKey}
              onVerify={(t) => setResendToken(t)}
              onExpire={() => setResendToken(null)}
              onError={() => setResendToken(null)} />
          )}
          {siteKey && !allChecked && !resendToken && (
            <p role="status" style={{ color: 'var(--text-muted)', margin: 0, fontSize: 13 }}>{RESEND_CAPTCHA_HINT}</p>
          )}
          <button type="button" onClick={resendConfirmation} disabled={busy || !siteKey || (!allChecked && !resendToken)}
            data-testid="login-resend-button" style={{ ...btn, ...secondaryButton }}>
            {busyAction === 'resend' ? 'Sending…' : RESEND_CONFIRMATION_LABEL}
          </button>
        </div>
      )}
      {notice && <p role="status" style={{ color: 'var(--status-done, #6c6)', margin: 0, fontSize: 14 }}>{notice}</p>}
    </>
  );

  if (signupSentTo) {
    return (
      <div data-testid="signup-sent" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h1 ref={sentHeadingRef} tabIndex={-1} style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Check your email</h1>
        <p role="status" style={{ color: 'var(--text-secondary)', margin: 0 }}>
          We sent a link to <strong>{signupSentTo}</strong>. Open the link to confirm your account. It works on any device.
        </p>
        <p style={{ color: 'var(--text-muted)', fontSize: 14, margin: 0 }}>
          Can&apos;t find the email? Check your spam folder. Still nothing after a few minutes? Sign in with
          this email and password, and we will offer to send it again.
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 8px', fontSize: 14 }}>
          {/* A typo'd address shows here in bold; this puts the form back with it, to correct. */}
          <button type="button" style={linkBtn} data-testid="signup-sent-change"
            onClick={() => { setSignupSentTo(null); setPassword(''); switchMode('signup'); }}>
            Use a different email
          </button>
          <button type="button" style={linkBtn} data-testid="signup-sent-sign-in"
            onClick={() => { setSignupSentTo(null); setPassword(''); switchMode('signin'); }}>
            Back to sign in
          </button>
        </div>
      </div>
    );
  }

  if (resetSentTo) {
    // The same screen for every address: "If ... has an account", never "we sent" outright.
    return (
      <div data-testid="reset-sent" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h1 ref={sentHeadingRef} tabIndex={-1} style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>Check your email</h1>
        <p role="status" style={{ color: 'var(--text-secondary)', margin: 0 }}>
          If <strong>{resetSentTo}</strong> has an account, a reset link is on its way. Open the link to set a new password.
        </p>
        <p style={{ color: 'var(--text-muted)', fontSize: 14, margin: 0 }}>
          Can&apos;t find the email? Check your spam folder. {ASK_AGAIN_WAIT}
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 8px', fontSize: 14 }}>
          <button type="button" style={linkBtn} data-testid="reset-sent-change"
            onClick={() => { setResetSentTo(null); switchMode('reset'); }}>
            Use a different email
          </button>
          <button type="button" style={linkBtn} data-testid="reset-sent-sign-in"
            onClick={() => { setResetSentTo(null); switchMode('signin'); }}>
            Back to sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <h1 ref={headingRef} tabIndex={-1} style={{ fontSize: 'var(--text-2xl)', margin: 0, color: 'var(--text-primary)' }}>{title}</h1>

      {/* /login cannot tell a new visitor from a returning one whose session lapsed: both are
          sent here from /jobs/[id] with the same return_to. So say both paths; never guess.
          Not when a ?error= is showing: that message already says what to do, and "if you are new,
          create an account" beside "your account was created" would invite a second signup. */}
      {mode === 'signin' && !initialError && dest.startsWith('/jobs/') && (
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-secondary)' }}>
          Sign in to open your player. If you are new, create an account.
        </p>
      )}
      {!initialError && linkWaiting && (
        <div data-testid="login-link-waiting" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {/* True to app/api/jobs/route.ts: every signed-in link job is metered against the
              account's monthly songs (bumpJobsUsed / bumpJobsUsedWithinQuota; a trial song too,
              while one is left), and credits never pay for a link. */}
          <p style={{ margin: 0, fontSize: 16, color: 'var(--text-secondary)' }}>
            Sign in and your song starts straight away. It uses 1 of your monthly songs.
            {mode !== 'reset' && ' New here? Google creates your free account in one step.'}
          </p>
          <button type="button" style={{ ...linkBtn, alignSelf: 'flex-start' }} data-testid="login-link-drop"
            onClick={() => { clearPendingLink(safeStorage()); setDropped(true); }}>
            Not your song? Sign in without it
          </button>
        </div>
      )}
      {!initialError && linkGone && (
        <p data-testid="login-link-gone" style={{ margin: 0, fontSize: 14, color: 'var(--text-secondary)' }}>{LINK_NOT_KEPT}</p>
      )}

      {/* s29b auth-copy4 (Jon 2026-12-25): Reset password offers no Google button (nothing to reset
          there), so no note about Google either. Sign in and Create account keep both. */}
      {mode !== 'reset' && <InAppBrowserNote />}
      {/* Google first and largest. It is the one lime action on the view while the email options
          are folded; once they are open the email form's own button takes the lime, and Google
          steps down to a plain secondary (still first and largest), so there is still exactly one
          lime action, and "New here? Create account" stays the one emphasised secondary. */}
      {mode !== 'reset' && (
        <button type="button" onClick={google} disabled={busy} data-testid="login-google"
          style={{ ...btn, ...(emailOpen ? secondaryButton : primaryButton), minHeight: 56, fontSize: 17 }}>
          {busyAction === 'google' ? 'Opening Google…' : 'Continue with Google'}
        </button>
      )}
      {!emailOpen && messages}

      {/* R3 (Jon 2026-12-24, pictures R3-create-account-*): Create account and Reset password show the
          email form with no "Hide email options". The fold stays on Sign in, and anywhere the form is
          still folded (so it can always be opened). */}
      {(mode === 'signin' || !emailOpen) && (
        <button type="button" style={{ ...linkBtn, alignSelf: 'flex-start' }} data-testid="login-email-toggle"
          aria-expanded={emailOpen} aria-controls="login-email"
          onClick={() => setEmailOpen((o) => !o)}>
          {emailOpen ? 'Hide email options' : 'Use email instead'}
        </button>
      )}

      {/* 29B walk row 1: a new visitor sees the way to create an account on the first screen, without
          opening the email options first. Shown only while they are folded (the "New here? Create
          account" button inside takes over once they are open), so the view still has one emphasised
          secondary. It opens the email options on the sign-up form. Google above is unchanged. */}
      {mode === 'signin' && !emailOpen && (
        <button type="button" data-testid="login-first-signup"
          onClick={() => { setEmailOpen(true); switchMode('signup'); }}
          style={{ ...btn, ...secondaryEmphasisButton }}>
          New here? Create a free account
        </button>
      )}

      <div id="login-email" hidden={!emailOpen} style={{ display: emailOpen ? 'flex' : undefined, flexDirection: 'column', gap: 14 }}>
      <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, color: 'var(--text-secondary)', fontSize: 14 }}>
          Email
          <input ref={emailRef} type="email" required autoComplete="email" value={email}
            onChange={(e) => { setEmail(e.target.value); clearError(); }}
            onBlur={() => setTypoChecked(email)}
            aria-describedby={typoFix ? 'email-typo' : undefined}
            style={input} />
        </label>
        {typoFix && (
          <p id="email-typo" role="status" data-testid="email-typo"
            style={{ margin: '-4px 0 0', fontSize: 14, color: 'var(--text-secondary)' }}>
            Did you mean{' '}
            <button type="button" style={{ ...linkBtn, padding: '0 2px' }} data-testid="email-typo-fix"
              onClick={() => { setEmail(typoFix); setTypoChecked(typoFix); }}>
              {typoFix}
            </button>
            ?
          </p>
        )}
        {mode !== 'reset' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, color: 'var(--text-secondary)', fontSize: 14 }}>
            <PasswordField label="Password" required
              minLength={mode === 'signup' ? PASSWORD_MIN_LENGTH : undefined}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              aria-describedby={mode === 'signup' ? 'password-rule' : undefined}
              value={password} onChange={(e) => { setPassword(e.target.value); clearError(); }} inputStyle={input} />
            {mode === 'signup' && (
              <span id="password-rule" style={{ color: 'var(--text-muted)', fontSize: 13 }}>
                {PASSWORD_RULE_TEXT}
              </span>
            )}
          </div>
        )}
        {showCaptcha && siteKey && (
          <HCaptcha ref={captchaRef} sitekey={siteKey}
            onVerify={(t) => {
              setCaptchaToken(t);
              setError((cur) => ([BOT_CHECK_NEEDED, BOT_CHECK_REFUSED, RESET_BOT_CHECK_NEEDED, RESET_BOT_CHECK_REFUSED].includes(cur ?? '') ? null : cur));
            }}
            onExpire={() => setCaptchaToken(null)}
            onError={() => setCaptchaToken(null)} />
        )}
        {showCaptcha && mode !== 'signup' && !captchaToken && (
          <p role="status" data-testid="bot-check-hint" style={{ color: 'var(--text-muted)', margin: 0, fontSize: 13 }}>{BOT_CHECK_HINT}</p>
        )}
        {mode === 'signup' && !siteKey && (
          <p role="alert" style={{ color: 'var(--status-failed, #f66)', margin: 0, fontSize: 14 }}>
            Sign-up is unavailable right now.
            Existing users can still sign in. Please try again later.
          </p>
        )}
        {mode === 'signup' && siteKey && !captchaToken && (
          <p role="status" style={{ color: 'var(--text-muted)', margin: 0, fontSize: 13 }}>
            Complete the bot check above to enable Create account. If it does not appear,
            disable ad or script blockers, check your connection, then reload the page.
          </p>
        )}
        {/* Lime only while the email options are open (they are hidden otherwise), so the view
            always has exactly one lime action: this, or Google above. */}
        <button type="submit" disabled={submitOff} aria-disabled={submitOff}
          style={{ ...btn, ...(emailOpen ? primaryButton : secondaryButton), ...(submitOff ? disabledButton : {}) }}>
          {busyAction === 'signup' ? 'Creating account…'
            : busyAction === 'reset' ? 'Sending reset link…'
              : busyAction === 'signin' ? 'Signing in…'
                : mode === 'signup' ? 'Create account' : mode === 'reset' ? 'Send reset link' : 'Sign in'}
        </button>
        {/* 29B walk (FINDINGS row 8): sign-up states what the visitor agrees to, with both links. */}
        {mode === 'signup' && (
          <p data-testid="signup-agree" style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
            By creating an account you agree to the{' '}
            <a href="/terms" style={{ color: 'var(--text-secondary)', textUnderlineOffset: 3 }}>Terms</a> and{' '}
            <a href="/privacy" style={{ color: 'var(--text-secondary)', textUnderlineOffset: 3 }}>Privacy policy</a>.
          </p>
        )}
      </form>

      {emailOpen && messages}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 8px', fontSize: 14, color: 'var(--text-muted)' }}>
        {mode === 'signin' && (
          <>
            <button type="button" style={linkBtn} onClick={() => switchMode('reset')}>Forgot password?</button>
          </>
        )}
        {mode === 'signup' && (
          <button type="button" style={linkBtn} onClick={() => switchMode('signin')}>Already have an account? Sign in</button>
        )}
        {mode === 'reset' && (
          <button type="button" style={linkBtn} onClick={() => switchMode('signin')}>Back to sign in</button>
        )}
      </div>

      {mode === 'signin' && (
        <button type="button" onClick={() => switchMode('signup')}
          style={{ ...btn, ...secondaryEmphasisButton }}>
          New here? Create account
        </button>
      )}

      {/* R3: the one-time link signs in an account that already exists, so it is offered on Sign in
          only. Create account and Reset password end at their own form. */}
      {mode === 'signin' && (
        <>
          <hr style={{ border: 0, borderTop: '1px solid var(--border-subtle, #333)', width: '100%', margin: '4px 0' }} />

          <button type="button" onClick={magicLink} disabled={busy} data-testid="login-magic-link"
            style={{ ...btn, ...secondaryButton }}>
            {busyAction === 'magic' ? 'Sending link…' : 'Email me a one-time link'}
          </button>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
            The one-time link signs you in to an account you already have. It does not create one.
          </p>
        </>
      )}
      </div>
    </div>
  );
}
