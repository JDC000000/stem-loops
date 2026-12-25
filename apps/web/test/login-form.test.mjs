// LoginForm rendered output (bugs 1, 2, 4). Real render via react-dom/server;
// see test/helpers/render-login-form.mjs for what this can and cannot cover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadLoginForm, loadLoginPage, loadSignupModules, passwordInput } from './helpers/render-login-form.mjs';

const render = await loadLoginForm();

test('sign-in password input has no minLength (6/7-char legacy passwords must be able to sign in)', () => {
  const input = passwordInput(render({}));
  assert.ok(input, 'password input rendered');
  assert.doesNotMatch(input, /minlength/i);
  assert.match(input, /autoComplete="current-password"/);
});

test('signup password input enforces the server minimum (10)', () => {
  const input = passwordInput(render({ initialMode: 'signup' }));
  assert.match(input, /minLength="10"/);
  assert.match(input, /autoComplete="new-password"/);
});

test('reset mode has no password input', () => {
  assert.equal(passwordInput(render({ initialMode: 'reset' })), null);
});

test('?error=auth_callback_failed renders an actionable alert, not a blank form', () => {
  const html = render({ initialError: 'auth_callback_failed' });
  const alert = html.match(/<p role="alert"[^>]*>(.*?)<\/p>/)?.[1];
  assert.ok(alert, 'an alert is rendered');
  assert.match(alert, /expired/i);
  assert.match(alert, /new link/i);
  assert.doesNotMatch(alert, /auth_callback_failed/);
});

test('?error=auth_link_expired renders its own message', () => {
  const alert = render({ initialError: 'auth_link_expired' }).match(/<p role="alert"[^>]*>(.*?)<\/p>/)?.[1];
  assert.match(alert, /has expired/i);
});

test('unrecognised ?error value falls back to generic copy and never echoes the value', () => {
  const html = render({ initialError: '<script>x</script>' });
  const alert = html.match(/<p role="alert"[^>]*>(.*?)<\/p>/)?.[1];
  assert.ok(alert);
  assert.match(alert, /did not complete/i);
  assert.doesNotMatch(html, /<script>x/);
});

test('no ?error renders no alert', () => {
  assert.doesNotMatch(render({}), /role="alert"/);
});

test('signup form tells the user the rule the server enforces', () => {
  assert.match(render({ initialMode: 'signup' }), /At least 10 characters, with a letter and a digit/);
});

// Front door. The one-time link is sent with shouldCreateUser:false, so it only works for an
// account that already exists. The form must say so, and must not say it per-address.
//
// These assert the EXACT rendered sentence, not a substring. The first version matched
// /already (?:have|created)|existing account/ within 600 chars of the button; an adversarial
// review replaced the note with "the one-time link creates one for you" and it stayed green.
// Interaction (clicking the buttons) is in login-form-interaction.test.mjs.
const strip = (html) => html.replace(/<!-- -->/g, ''); // React's SSR text-node separators
const noteAfterLink = (html) => {
  const m = strip(html).match(/Email me a one-time link<\/button><p[^>]*>(.*?)<\/p>/);
  assert.ok(m, 'the one-time-link button is followed by a note');
  return m[1];
};
const LINK_NOTE = 'The one-time link signs you in to an account you already have. It does not create one.';
const INVERSIONS = [/\bcreates\b/i, /\bno need\b/i, /\b(?:do not|don't|does not|doesn't) have to\b/i, /\bwhether or not\b/i];

// s29b auth-copy4 (Jon 2026-12-25): the note no longer repeats "New here? Use Create account.": the
// "New here? Create account" button sits just above it.
test('the one-time-link note says it is for an existing account, and nothing more', () => {
  assert.equal(noteAfterLink(render({})), LINK_NOTE);
});

// s29b auth-copy4 (Jon 2026-12-25): Reset password has no Google button (and so no in-app note
// about Google). Sign in and Create account keep it.
test('Reset password offers no "Continue with Google"; Sign in and Create account do', () => {
  const reset = strip(render({ initialMode: 'reset' }));
  assert.doesNotMatch(reset, /Continue with Google|data-testid="login-google"/);
  assert.match(reset, />Send reset link<\/button>/, 'harness: the reset form is on screen');
  for (const mode of ['signin', 'signup']) {
    assert.match(strip(render({ initialMode: mode })), /data-testid="login-google"[^>]*>Continue with Google<\/button>/, mode);
  }
});

// R3 (Jon 2026-12-24, pictures R3-create-account-desk/phone): Create account and Reset password end
// at their own form. No one-time link (it only signs in an account that exists; it stays on Sign
// in) and no "Hide email options". Fails if either comes back in those modes.
test('R3: Create account and Reset password offer no one-time link and no "Hide email options"', () => {
  for (const mode of ['signup', 'reset']) {
    const html = strip(render({ initialMode: mode }));
    assert.doesNotMatch(html, /one-time link/i, `${mode}: the one-time link is still offered`);
    assert.doesNotMatch(html, /Hide email options|Use email instead|data-testid="login-email-toggle"/, `${mode}: the email fold is still offered`);
    assert.doesNotMatch(html, /<hr\b/, `${mode}: the divider before the one-time link is still there`);
    assert.match(html, /<div id="login-email" style="display:flex/, `${mode}: the email form is on screen`);
  }
  // Sign in keeps both.
  const signin = strip(render({}));
  assert.match(signin, /data-testid="login-magic-link"[^>]*>Email me a one-time link<\/button>/);
  assert.match(signin, /data-testid="login-email-toggle"[^>]*>Use email instead<\/button>/);
});

test('R3: the Create account page reads, in order: Google, Email, Password, rule, Create account, Sign in', () => {
  const html = strip(render({ initialMode: 'signup' }));
  const order = ['>Create account</h1>', '>Continue with Google</button>', '>Email<input', '>Password</label>',
    'At least 10 characters', '>Create account</button>', '>Already have an account? Sign in</button>'];
  const at = order.map((t) => html.indexOf(t));
  assert.ok(at.every((i) => i >= 0), JSON.stringify(order.filter((_, i) => at[i] < 0)));
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the Create account page is out of order');
  const tail = html.slice(at.at(-1) + '>Already have an account? Sign in</button>'.length);
  assert.doesNotMatch(tail, /<button|<a\b/, 'nothing is offered after "Already have an account? Sign in"');
});

test('the one-time-link note never says the link creates an account', () => {
  for (const mode of ['signin']) {
    const note = noteAfterLink(render({ initialMode: mode }));
    for (const re of INVERSIONS) assert.doesNotMatch(note, re, `${mode}: ${re}`);
  }
  // Canary: the ban list still bites on the wording it exists for.
  const inverted = 'The one-time link signs you in if you already have an account, and otherwise creates one for you.';
  assert.ok(INVERSIONS.some((re) => re.test(inverted)), 'ban list no longer matches the known inversion');
});

const createButton = (html) =>
  strip(html).match(/<button type="button"([^>]*)>New here\? Create account<\/button>/);

test('sign-in mode offers Create account as a full-width button that is not disabled', () => {
  const m = createButton(render({}));
  assert.ok(m, 'the "New here? Create an account" button is rendered');
  assert.match(m[1], /width:100%/);
  // A disabled button renders identically to a live one at first paint except for this attribute.
  assert.doesNotMatch(m[1], /\bdisabled\b/i, 'the Create-account button is disabled');
});

test('the Create-account button exists in sign-in mode only', () => {
  assert.equal(createButton(render({ initialMode: 'signup' })), null);
  assert.equal(createButton(render({ initialMode: 'reset' })), null);
});

test('a visitor bounced from a job is pointed at both paths; a bare /login is not', () => {
  assert.match(render({ returnTo: '/jobs/abc-123' }), /Sign in to open your player\. If you are new, create an account\./);
  assert.doesNotMatch(render({}), /open your player/);
  for (const returnTo of ['/pricing', '/account', '/history', '/jobs', '/login']) {
    assert.doesNotMatch(render({ returnTo }), /open your player/, returnTo);
  }
});

test('the job line is a sign-in-mode line: it does not sit under the Create account / Reset password heading', () => {
  // L5: with the `mode === 'signin'` gate removed the line rendered under "Create account".
  for (const initialMode of ['signup', 'reset']) {
    assert.doesNotMatch(render({ returnTo: '/jobs/abc-123', initialMode }), /open your player/, initialMode);
  }
});

test('no job line beside an error: "if you are new, create an account" must not sit next to "your account was created"', () => {
  const html = render({ returnTo: '/jobs/abc-123', initialError: 'auth_signup_link_failed' });
  assert.doesNotMatch(html, /If you are new/);
  assert.match(html, /role="alert"/);
});

test('?error=auth_signup_link_failed: points at password sign-in, with Forgot password as the fallback, and asks for no new link', () => {
  const alert = render({ initialError: 'auth_signup_link_failed' }).match(/<p role="alert"[^>]*>(.*?)<\/p>/)?.[1];
  assert.ok(alert, 'an alert is rendered');
  assert.match(alert, /account was created/i);
  assert.match(alert, /sign in with the email and password you chose/i);
  assert.match(alert, /Forgot password\?/);
  // There is no control that sends a new confirmation link; the old copy told these users to ask for one.
  assert.doesNotMatch(alert, /request a new link|new one/i);
  assert.doesNotMatch(alert, /auth_signup_link_failed/);
});

// ── PR-B (growth funnel, Jon 2026-12-18): /login?mode=signup opens "Create account" ──────────────
// The REAL app/login/page.tsx, rendered with the REAL LoginForm and lib/auth/login-mode.ts.
const renderPage = await loadLoginPage();
const { signupRoute, loginModeLib } = await loadSignupModules();
const h1Text = (html) => strip(html).match(/<h1[^>]*>(.*?)<\/h1>/)?.[1];

test('PR-B: /login?mode=signup renders the Create account form (heading, new-password field, the switch back to sign in)', async () => {
  const html = await renderPage({ mode: 'signup' });
  assert.equal(h1Text(html), 'Create account');
  assert.match(passwordInput(html), /autoComplete="new-password"/);
  assert.match(strip(html), />Already have an account\? Sign in<\/button>/);
  assert.equal(createButton(html), null);
  // Sign-up mode starts with the email options open (LoginForm's own rule, unchanged), and R3 drops
  // the fold there, so the toggle that reported it is gone.
  assert.match(html, /<div id="login-email" style="display:flex/);
  assert.doesNotMatch(html, /aria-expanded=/);
});

test('PR-B: /login with no mode, or any mode other than the exact "signup", is the ordinary sign-in', async () => {
  const MODES = [undefined, '', 'signin', 'SIGNUP', 'Signup', ' signup', 'signup ', 'reset', 'sign-up', ['signup'], ['signup', 'signup']];
  for (const mode of MODES) {
    const html = await renderPage(mode === undefined ? {} : { mode });
    assert.equal(h1Text(html), 'Sign in', JSON.stringify(mode));
    assert.match(passwordInput(html), /autoComplete="current-password"/, JSON.stringify(mode));
    assert.ok(createButton(html), `${JSON.stringify(mode)}: "New here? Create account" is offered`);
  }
  // mode=reset is not a way in to the reset form: only the in-page "Forgot password?" opens it.
  assert.doesNotMatch(await renderPage({ mode: 'reset' }), /Reset password|Send reset link/);
});

test('PR-B: /login keeps passing return_to and error through unchanged, in either mode', async () => {
  for (const mode of [undefined, 'signup']) {
    const job = await renderPage({ mode, return_to: '/jobs/abc-123' });
    assert.equal(/open your player/.test(job), mode === undefined, `${mode}: the job line is sign-in only`);
    const err = await renderPage({ mode, error: 'auth_link_expired' });
    const alerts = [...strip(err).matchAll(/<p role="alert"[^>]*>(.*?)<\/p>/g)].map((m) => m[1]);
    assert.ok(alerts.some((a) => /has expired/i.test(a)), `${mode}: ${alerts.join(' | ')}`);
  }
});

test('PR-B: loginInitialMode accepts only the exact string "signup"', () => {
  const { loginInitialMode } = loginModeLib;
  assert.equal(loginInitialMode('signup'), 'signup');
  for (const v of [undefined, null, '', 'SIGNUP', 'reset', 'signin', ' signup', ['signup'], 1, {}]) {
    assert.equal(loginInitialMode(v), 'signin', JSON.stringify(v));
  }
});

// Each row: the raw return_to, and the exact Location /signup must answer with.
const SIGNUP_ROWS = [
  [null, '/login?mode=signup'],
  ['', '/login?mode=signup'],
  ['/pricing', '/login?mode=signup&return_to=%2Fpricing'],
  ['/jobs/abc-123?x=1&y=2', `/login?mode=signup&return_to=${encodeURIComponent('/jobs/abc-123?x=1&y=2')}`],
  ['https://evil.example', '/login?mode=signup'],
  ['https://evil.example/pricing', '/login?mode=signup'],
  ['//evil.example', '/login?mode=signup'],
  ['/\\evil.example', '/login?mode=signup'],
  ['javascript:alert(1)', '/login?mode=signup'],
  ['pricing', '/login?mode=signup'],
  ['/a\nb', '/login?mode=signup'],
];

test('PR-B: signupHref keeps a same-origin return_to (encoded) and drops anything the guard refuses', () => {
  const { signupHref } = loginModeLib;
  for (const [raw, want] of SIGNUP_ROWS) assert.equal(signupHref(raw), want, JSON.stringify(raw));
  assert.equal(signupHref(undefined), '/login?mode=signup');
  assert.equal(signupHref(['/pricing']), '/login?mode=signup', 'a non-string is dropped');
});

test('PR-B: GET /signup answers 307 to /login?mode=signup, with a valid return_to kept and an unsafe one dropped', async () => {
  assert.equal(signupRoute.dynamic, 'force-dynamic');
  for (const [raw, want] of SIGNUP_ROWS) {
    const url = new URL('https://stem-loops.com/signup');
    if (raw !== null) url.searchParams.set('return_to', raw);
    const res = signupRoute.GET(new Request(url));
    assert.equal(res.status, 307, JSON.stringify(raw));
    assert.equal(res.headers.get('location'), want, JSON.stringify(raw));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), '', JSON.stringify(raw));
    assert.deepEqual([...res.headers.keys()].sort(), ['cache-control', 'location'], JSON.stringify(raw));
    // Same-origin by construction: a path on this site, never a host.
    assert.match(res.headers.get('location'), /^\/login\?mode=signup(?:&return_to=%2F[^&]*)?$/);
  }
  // Other query parameters are not carried along (only return_to is read).
  const res = signupRoute.GET(new Request('https://stem-loops.com/signup?mode=reset&next=https://evil.example'));
  assert.equal(res.headers.get('location'), '/login?mode=signup');
});

test('PR-B: /login?mode=signup&return_to=https://evil.example opens Create account and the form falls back to /history', async () => {
  // The page passes return_to through; LoginForm's sanitizeReturnTo (unchanged) is what refuses it.
  // Rendered, the evil host appears nowhere in the markup.
  const html = await renderPage({ mode: 'signup', return_to: 'https://evil.example' });
  assert.equal(h1Text(html), 'Create account');
  assert.doesNotMatch(html, /evil\.example/);
});
test('PR-B R1: GET /signup reads only the first return_to, as sent, and no other parameter', () => {
  const loc = (qs) => signupRoute.GET(new Request(`https://stem-loops.com/signup${qs}`)).headers.get('location');
  assert.equal(loc('?return_to=/pricing&return_to=/account'), '/login?mode=signup&return_to=%2Fpricing');
  assert.equal(loc('?return_to=https://evil.example&return_to=/pricing'), '/login?mode=signup');
  assert.equal(loc('?return_to=%20/pricing'), '/login?mode=signup');
  assert.equal(loc('?return_to=/pricing%20'), '/login?mode=signup&return_to=%2Fpricing%20');
  assert.equal(loc('?next=/pricing&error=auth_link_expired&mode=reset&code=abc'), '/login?mode=signup');
  assert.equal(loc('?return_to=/pricing&error=auth_link_expired&next=/account'), '/login?mode=signup&return_to=%2Fpricing');
  assert.equal(loc('?return_to=/%252Fevil.example'), '/login?mode=signup&return_to=%2F%252Fevil.example');
  assert.equal(loc('?return_to=/100%25'), '/login?mode=signup&return_to=%2F100%25');
  assert.equal(loc('?return_to=/'), '/login?mode=signup&return_to=%2F');
});
test('PR-B R1: /login with a return_to but no mode stays on Sign in (only ?mode=signup opens Create account)', async () => {
  for (const return_to of ['/pricing', '/account', '/jobs/abc-123']) {
    assert.equal(h1Text(await renderPage({ return_to })), 'Sign in', return_to);
    assert.equal(h1Text(await renderPage({ return_to, error: 'auth_link_expired' })), 'Sign in', return_to);
  }
});
test('PR-B R1s: /login?mode=signup keeps Create account when an error code is also present', async () => {
  for (const error of ['auth_link_expired', 'auth_signup_link_failed']) {
    assert.equal(h1Text(await renderPage({ mode: 'signup', error })), 'Create account', error);
    assert.equal(h1Text(await renderPage({ error })), 'Sign in', error);
  }
});
