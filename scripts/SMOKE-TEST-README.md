# Staging billing smoke test

`scripts/smoke_staging.mjs` drives the V3 billing path end-to-end against live
staging (Vercel + Supabase + Stripe BC sandbox). Zero npm dependencies (Node 18+).

## What it does

| # | Step | Result type |
|---|------|-------------|
| 1 | `GET /pricing` returns 200 and does not contain `live plan data is temporarily unavailable` (else FAIL, bail out) | PASS/FAIL |
| 2 | Pricing page shows Pro $4.99 CAD, Studio $12 CAD, and no credit pack (the packs are hidden since 2026-12-23). With `SMOKE_CREDIT_PACKS=on`, for a site that has `PRICING_CREDIT_PACKS=on`: exactly the 20/60/180 packs | PASS/FAIL |
| 3 | Create `smoke-test-<ts>@stemloops.test` via Supabase Admin API, confirm it exists; 3b mint its session via the Admin API (`admin/generate_link` + `verify`) and build the `@supabase/ssr` session cookie | PASS/FAIL |
| 4 | `POST /api/users/me/trial/grant` twice | PASS/FAIL |
| 5 | `GET /api/entitlements` -> `plan_code: free`, `services: [youtube]`, `jobs_quota: 5` | PASS/FAIL |
| 6 | `GET /api/billing/credits/balance` -> `credits_remaining: 0` | PASS/FAIL |
| 7 | `POST /api/billing/checkout {pack_code:'credits_20'}` -> `400 BOT_CHALLENGE_FAILED` (the hCaptcha gate is armed). **Beta:** `403 CHECKOUT_DISABLED` = "checkout hidden (beta) — OK" (PASS), bot gate SKIP | PASS/FAIL, purchase SKIP |
| 8 | `POST /api/billing/checkout {plan_code:'pro'}` -> `checkout_url`, GET it for 200. **Beta:** `403 CHECKOUT_DISABLED` = PASS; must match step 7's posture | PASS/FAIL, card submit SKIP |
| 9 | Expire Stripe sessions, delete Stripe customer, delete user, verify absent from `auth.users` and no rows left in dependent public tables | PASS/FAIL |

**Beta checkout posture (#453).** While checkout is hidden (web env
`BILLING_CHECKOUT_ENABLED` not exactly `true`, PR #455) the route refuses with
`403 {code:"CHECKOUT_DISABLED"}` before auth and the hCaptcha gate. Only that
exact shape passes (`scripts/lib/smoke_checkout.mjs`); any other 403, a non-JSON
body, a 5xx, or steps 7 and 8 disagreeing about the posture still FAIL. With
checkout enabled, steps 7-8 assert exactly what they did before. Tests:
`node --test scripts/smoke_staging_checkout.test.mjs`.

Cleanup (step 9) always runs once a user was created. If it fails, the output
prints the email and id for manual deletion.

## Environment variables

Read from the shell, or from `./.env.staging` (repo root, gitignored by `.env*`;
override path with `SMOKE_ENV_FILE`). Shell values win.

| Var | Required | Where to get it |
|-----|----------|-----------------|
| `SUPABASE_URL` | yes | `https://ylzokjwnsraehmpclnkx.supabase.co` (scheme optional) |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Supabase dashboard > Project Settings > API Keys > the secret key labelled `service` (description: `service_role`; click Reveal), or `vercel env pull .env.staging --environment=preview`. Also mints the test user's session — see "How step 3b signs in" below. |
| `STRIPE_SECRET_KEY` | recommended | Stripe sandbox > Developers > API keys (`sk_test_...`). Enables session verification (mode, CAD, amount) and Stripe cleanup. Without it those parts are skipped. |
| `STAGING_BASE_URL` | no | Default `https://stem-loops-staging.vercel.app` |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | required for any `*.vercel.app` URL (updated 2026-11-29: Deployment Protection is ON for `stem-loops-web`, `all_except_custom_domains`; Vercel serves only stem-loops.com and www publicly, the scripts themselves do not block other origins) | Vercel project > Settings > Deployment Protection |

The app authenticates by `@supabase/ssr` cookie only, so the script still has
to obtain a session as the test user; it does that over the Admin API rather
than a password grant (below). The service-role key must never be committed.

`SUPABASE_ANON_KEY` is **optional for the script** but **still required by CI**:
`.github/workflows/nightly-staging-smoke.yml` preflights the
`STAGING_SUPABASE_ANON_KEY` secret (lines 93 and 99) and hard-fails the run if
it is missing. That check was deliberately left in place, so **do not delete
that secret on the strength of the word "optional" here** — the nightly would go
red at preflight. The script uses the key only as the `apikey` on the public
`/auth/v1/verify` call, to keep the service-role key off an unauthenticated
endpoint; without it the service key is used there instead. If the gateway
rejects that key with 401/403 — which happens when the project's **legacy**
anon JWT has been disabled, as the table below warns — the call is retried
exactly once with the service-role key, so a stale anon secret cannot turn the
nightly red. Any other `/verify` failure, including a real expired-token error,
is reported as-is and never retried.

The retry is bound to the **HTTP status**, never to the error message. The
message embeds the response body, so a bound expressed as a pattern over the
message would be a decision delegated to whatever the remote end returned — a
400, a 500, even a 200 with a non-JSON body could force the service-key retry
just by containing the right substring. That was a real defect and is fixed.

When the fallback fires it is **announced**, not silent: the run prints a
`::warning::` and step 3b's row reads `... -- WITH FALLBACK: ...`. Without that
a permanently rejected anon key would quietly use the service key on every run
and nothing would say the preference had stopped working. **If you see that
warning, replace `STAGING_SUPABASE_ANON_KEY` with the modern publishable key.**

## How step 3b signs in (and why not a password grant)

Two different hCaptcha layers exist in this product and earlier notes in this
repo conflated them:

1. **The app's own bot challenge** — `apps/web/src/lib/hcaptcha.ts`,
   `verifyHcaptchaToken()` against `https://hcaptcha.com/siteverify` with
   `HCAPTCHA_SECRET_KEY`. Fails closed by design. Not what blocks sign-in here.
2. **Supabase Auth's built-in captcha** — Dashboard > Authentication > Attack
   Protection > Captcha protection. While that is on, an **anonymous**
   `POST /auth/v1/token?grant_type=password` (i.e. sent with only the
   publishable key, as this script did) must carry a `captchaToken` or GoTrue
   returns `400 captcha_failed` / `no captcha_token found`.

Layer 2 is what broke `Nightly staging smoke` for five consecutive nights
(Nov 7-10 2026, runs 42388723786 / 42499514523 / 42690172243 / 42863665335 /
42887209202): step 3b failed and steps 4-8 all SKIPped, so the money path went
unexercised.

### Correction (2026-11-11): the password grant was *fixable*, not impossible

An earlier version of this section claimed *every* password grant must carry a
captcha token and that a script therefore could not sign in at all. **That is
false.** GoTrue's captcha middleware skips the check outright when the request
carries admin credentials — `internal/api/middleware.go:247-258`:

```go
func (a *API) verifyCaptcha(w http.ResponseWriter, req *http.Request) (context.Context, error) {
    if !config.Security.Captcha.Enabled { return ctx, nil }
    if _, err := a.requireAdminCredentials(w, req); err == nil {
        // skip captcha validation if authorization header contains an admin role
        return ctx, nil
    }
    ...
```

So adding `Authorization: Bearer <service-role key>` to the existing grant would
also have worked, on all eight captcha-gated routes including `/token`. The
Admin API path below is a **deliberate choice**, not the only option:

- it is the documented, supported way to obtain a session as a user, rather than
  leaning on a captcha-bypass side effect of sending admin credentials to an
  endpoint meant for end users;
- it needs no usable password on the smoke user at all;
- it is unit-tested and mutation-checked (`apps/web/test/smoke-staging-session.test.mjs`).

Neither option can be verified from a sandbox without egress to `*.supabase.co`,
so the one-liner is not safer by virtue of being smaller.

Step 3b mints the session with the service role, which admin endpoints accept
and captcha does not gate:

```
POST /auth/v1/admin/generate_link   { type: 'magiclink', email }
     -> 200 { hashed_token, verification_type, action_link, email_otp, ... }   (sends no email)
POST /auth/v1/verify                { token_hash, type }
     -> 200 { access_token, refresh_token, expires_in, expires_at, token_type, user }
```

The second response has the same shape the password grant returned, so the
existing `sessionCookieHeader()` and steps 4-8 are unchanged. The
implementation and the GoTrue source references that pin each endpoint's shape
live in `scripts/lib/smoke_session.mjs`; its unit tests (stubbed `fetch`,
including a no-credential-leak test) are in
`apps/web/test/smoke-staging-session.test.mjs`.

**Do not disable Supabase's captcha protection to make this test pass.**

### Why every credentialled request sets `redirect: 'manual'`

`fetch` follows redirects by default. undici strips `Authorization` on a
cross-origin hop (per the fetch spec) but **does not strip a custom header such
as `apikey`** — so a 30x from the Supabase host to any other origin would hand
that origin the service-role key, which bypasses RLS. Reproduced locally on
Node v22.23.4 with two servers: with `redirect: 'follow'` the second origin
received the full `apikey`; with `'manual'` the hop never happens.

Every request that carries a credential therefore sets `redirect: 'manual'`
(after any spread, so a caller cannot override it) and treats a 3xx as a
failure: both calls in `scripts/lib/smoke_session.mjs`, plus `sbAdmin()`,
`stripe()` and `authed()` in `scripts/smoke_staging.mjs`.

Two requests deliberately stay on `'follow'`, and the honest reasons are not
the obvious ones:

- **The `GET` of a Stripe `checkout_url`** (steps 7-8) carries no credential of
  ours and legitimately redirects. Straightforward.
- **Step 1's `GET /pricing`** does carry a credential — the Vercel bypass secret
  defeats deployment protection — and it is *not* guaranteed same-origin: step 1
  checks the response for `vercel.com/sso-api`, i.e. it expects a cross-origin
  redirect when protection is on, and with `'follow'` the
  `x-vercel-protection-bypass` header is forwarded to `vercel.com`. That is
  **accepted, not overlooked**: the destination is the secret's own issuer, and
  `'manual'` would replace step 1's actionable *"deployment protection is on.
  Set VERCEL_AUTOMATION_BYPASS_SECRET"* with a bare `HTTP 307`.

### Host pinning

`SUPABASE_URL`'s host is pinned to the staging project
(`ylzokjwnsraehmpclnkx.supabase.co`) unless `SMOKE_ALLOW_PROD=1`, mirroring the
guard `scripts/smoke_staging_sweep.mjs` has always had. Previously only
`STAGING_BASE_URL` was checked, so `SUPABASE_URL` could point at the production
project while the base URL still looked like staging — and every admin call,
including step 9's user `DELETE`, would have landed there. A consequence: this
script will not run against a local or self-hosted Supabase without
`SMOKE_ALLOW_PROD=1`.

## Run

```
node scripts/smoke_staging.mjs
```

Exit codes: `0` all PASS/SKIP, `1` any FAIL, `2` setup problem (missing env; the
public steps 1-2 still run first, then setup instructions print). Expected
runtime is roughly 30 seconds. CI: export the vars as secrets, then run the same
command.

## Manual steps (SKIP in the table)

Entering a card in Stripe Checkout (hCaptcha plus Stripe UI) is not scripted and
is not bypassed. Use test card `4242 4242 4242 4242` on a checkout URL by hand
to exercise the webhook. Sign-in is no longer a manual step: see "How step 3b
signs in" above.

## Known contract differences from the original brief

The script asserts what the code at `v3/main` actually ships:

- Trial grant takes no fingerprint. The first call returns `{granted:true, songs_remaining:3, expires_at, expired}`; the repeat returns HTTP 200 `{granted:false, songs_remaining:3}` (idempotent), not 409 `TRIAL_ALREADY_USED`, and there is no `songs_available` field.
- The pricing page falls back to hard-coded identical prices when the DB is down, so step 2 alone cannot detect degradation; step 1's banner check does.
- `usage_events.user_id` is `ON DELETE SET NULL`, so those rows may survive anonymized.

## Running against prod later

Not recommended without review. Set `STAGING_BASE_URL=https://stem-loops.com`,
the prod `SUPABASE_URL` / keys, a live `STRIPE_SECRET_KEY`, and `SMOKE_ALLOW_PROD=1`
(the script refuses otherwise). Checkout steps create real live-mode sessions
(expired and the customer deleted at cleanup).

## Plan catalog the smoke test expects (migrations 034 + 037)

Step 5 pins the free plan against `034_v3_pricing_model_truth.sql`, which is the
source of truth for plan values. If step 5 fails on `services` or `jobs_quota`,
the target environment is on the pre-034 catalog — apply migrations, do not
loosen the assertion.

| code | tracks / month | price | `services` | `export_stems` | `export_wav24` |
|---|---|---|---|---|---|
| `free` | 5 | $0 | `{youtube}` | false | false |
| `pro` | 50 | $4.99 CAD | `{}` | false | false |
| `studio` | 150 | $12 CAD | `{}` | **true** (037) | false |

Two notes for anyone extending this file:

- **Spotify and SoundCloud are not in `services` and must not be re-added.**
  Neither has an implementation anywhere in the repo. Step 5 now fails if either
  reappears, because the pricing page derives its advertised link-import list
  from this column.
- **`export_stems` is true on Studio only** (migration 037, 2026-11-12), enforced
  by `GET /api/jobs/[id]/download`; this smoke test does not exercise that route.
  **`export_wav24` is false on every plan**: 24-bit WAV loops are available on
  every tier rather than being a paid differentiator.

## Post-merge production web smoke (read-only)

`scripts/smoke_prod_web.mjs` answers one question after a merge to `v3/main`
(Vercel rebuilds production web on every merge that touches the website; J1a, Jon L9): **is production
web up, in the expected posture, and serving the expected build?** It is
**read-only**: unauthenticated `GET`s only. No sign-in, no cookie, no
Authorization header, no POST, no job creation, no spend. Zero npm dependencies
(Node 18+). It is a different script from the staging billing smoke above, and
it needs no secrets.

**`EXPECT_DPL` is required** (platform audit F-V1 i). Unset or empty, the
script exits `2` with `FAIL  config: EXPECT_DPL is required …` before it sends
any GET. A stale or failed Vercel build leaves the previous deployment serving,
and that deployment passes every other check, so a run that does not compare
the deployment id proves nothing about the merge. There is no opt-out flag. The
last line of the output says `build VERIFIED (dpl_...)` or `build NOT verified`;
`NOT verified` comes with a FAIL and exit `1`.

**`SMOKE_CHECKOUT=on|off` is required, with no default.** It names the checkout
posture production must be in: `off` = checkout hidden (the beta, and after a
launch rollback), `on` = checkout live (from the Fri 2026-12-11 launch).
Unset, empty or any other value (`ON`, `true`, ...) exits `2` with
`FAIL  config: SMOKE_CHECKOUT is required …` before any GET. Both modes are
GET-only: `on` never POSTs `/api/billing/checkout`, so it cannot start a
checkout session.

### How 24A runs it after each merge

1. First read the merge commit's Vercel status (newest line first):
   ```
   gh api repos/JDC000000/stem-loops/commits/<merge sha>/statuses \
     --jq '.[] | select(.context | test("stem-loops-web")) | .description'
   ```
   Only if the newest line is `Canceled by Ignored Build Step` did Vercel skip
   this merge on purpose (`docs/ops/vercel-builds.md`). Then there is no
   deployment for the merge commit: take the newest production deployment whose
   state is `success`, use its id as `EXPECT_DPL`, and do not expect `.sha` to be
   the merge commit. Any other description, or no `stem-loops-web` status, is
   not a skip: carry on as below.
   Wait about 2 minutes for the Vercel production build. Then read the GitHub
   production deployment for the merge commit. The environment is
   `Production – stem-loops-web` (with an en dash). The older `production`
   environment is a different, stale one (last entry 61173f9, `failure`).
   ```
   ENV='Production%20%E2%80%93%20stem-loops-web'
   gh api "repos/JDC000000/stem-loops/deployments?environment=$ENV&per_page=1" --jq '.[0] | .sha, .id'
   gh api repos/JDC000000/stem-loops/deployments/<id>/statuses \
     --jq '.[0] | .state, .environment_url'      # want: success, https://stem-loops-<hash>-jdci-nc.vercel.app (updated 2026-11-29: vercel.app aliases now redirect to a Vercel login, so the usable smoke targets are https://stem-loops.com or www; the script does not block a vercel.app URL, it fails at the login redirect)
   ```
   Check that `.sha` is the merge commit and the state is `success`.
2. Get the expected deployment id. **The GitHub record has no `dpl_` id.** It
   has only the deployment URL (`environment_url`, `target_url` and `log_url`,
   which are all the same), and its `payload` is `{}`. Checked on deployment
   8122701813 (75ea4e9). Vercel maps that URL to its id. Use one of:
   - Vercel MCP: `get_deployment` with `idOrUrl=<environment_url host>`. Read
     `.id`, and check that `.meta.githubCommitSha` is the merge SHA and that
     `.alias` includes `stem-loops.com`.
   - Vercel CLI `vercel inspect <environment_url>`, or the Vercel REST API
     `GET https://api.vercel.com/v13/deployments/<host>` with a read token.
     Neither was tried here: this sandbox has no Vercel CLI or token. The MCP
     route was tried, and it returned `dpl_HkpHRQfrn3Bj4e9QYTMu3kHy3LZH` for
     75ea4e9, which matched the live pages.

   Fetching the deployment URL directly from the agent sandbox does not work:
   the egress proxy refuses `*.vercel.app` (CONNECT 403).
3. Run it with the posture production should be in:
   ```
   # today, checkout hidden (before launch, or after a launch rollback):
   SMOKE_CHECKOUT=off EXPECT_DPL=dpl_... node scripts/smoke_prod_web.mjs
   # Friday 2026-12-11 launch, after BILLING_CHECKOUT_ENABLED=true AND the redeploy:
   SMOKE_CHECKOUT=on EXPECT_DPL=dpl_... node scripts/smoke_prod_web.mjs
   ```
   (/terms is static, so it changes only on a redeploy: `on` against a build from
   before the flag was set FAILs /terms with "aren’t on sale". Use the dpl id of
   the redeploy.) (Updated 2026-11-29: the usable `SMOKE_BASE_URL` values are https://stem-loops.com (default) or www. The script accepts a `*.vercel.app` preview URL, but that run fails at the Vercel login redirect. The script header example uses www).
   - Exit `0`: all checks PASS or SKIP, and at least one ran.
   - Exit `1`: any FAIL, including a dpl mismatch, or zero checks ran.
   - Exit `2`: unusable `SMOKE_BASE_URL`, `SMOKE_TIMEOUT_MS` or
     `SMOKE_DEADLINE_MS`, `EXPECT_DPL` unset, empty or not a `dpl_` id, or
     `SMOKE_CHECKOUT` not exactly `on` or `off`, or `SMOKE_CREDIT_PACKS` set to
     anything else.

   Runtime is a few seconds.

`EXPECT_SHA=<sha>` is accepted but can only SKIP, and it never replaces `EXPECT_DPL`. The site exposes no git SHA:
apps/web has no build-id meta, no SHA header and no health route, and the apps
freeze forbids adding one. Step 2 is how a SHA becomes a checkable id.

| Check | Expects (pinned to apps/web at main; file:line is in the script) |
|---|---|
| `/`, `/pricing`, `/login`, `/help`, `/terms`, `/privacy` | HTTP 200 (redirects are not followed). The page's `<title>`, plus a body marker in the rendered markup (not inside a `<script>` payload or a comment). |
| security headers on `/` | `X-Frame-Options: DENY`, `nosniff`, CSP `frame-ancestors 'none'` |
| `/pricing` health | no "live plan data is temporarily unavailable" banner (DB down) |
| checkout live (`on` only) | Every card except Free carries the signed-out purchase link `href="/login?mode=signup&amp;return_to=/pricing"` (a route, not copy) and none carries `data-testid="checkout-unavailable"`; that testid is nowhere on the page. The Pro and Studio plan cards (exact name) must be present. |
| credit packs (both modes) | None on the page, unless `SMOKE_CREDIT_PACKS=on` (use it when the web server has `PRICING_CREDIT_PACKS=on`): then the 20, 60 and 180 cards (label starts "N credits for ") must all be present. |
| checkout hidden (`off` only) | Every card except Free shows `data-testid="checkout-unavailable"` and a label starting "Coming soon" ("Coming soon — check back later" after #837, "Coming soon — free during the beta" before it; only the prefix is matched, so copy edits do not break the smoke). The page has none of `Get Pro`, `Get Studio`, `Buy credits`, `return_to=/pricing`, `/api/billing/checkout` or the hCaptcha label. |
| `/terms` launch copy (`on` only) | has "include tax" (the #837 launch copy, every branch) and does NOT have "aren’t on sale" |
| `/terms` checkout-off copy (`off` only) | "aren’t on sale" (the shared stem of "aren’t on sale right now" after #837 and "aren’t on sale during the beta" before it) |
| demos (every one in `/api/demos`, max 10) | `/demo/<slug>` returns 200 with the exact title "Play along to <title> · stem-loops" and the player body. `/api/jobs/<id>` signed out returns 200 with `done` and `is_demo`, a non-empty `loops`, no owner-only fields and no signed loop URLs. |
| private APIs | A signed-out `GET` of `/api/library`, `/api/billing/credits/balance` or `/api/set-lists` returns exactly 401 with the app's JSON code. A 403, or an HTML 401 from an edge, FAILs. |
| build identity | Every HTML page carries exactly one `dpl=dpl_...`, and all pages carry the same one, and it equals `EXPECT_DPL` (required). |

Bounds:
- 15 s per request (`SMOKE_TIMEOUT_MS`, max 60000) and 100 s overall
  (`SMOKE_DEADLINE_MS`, max 600000).
- One retry, on a network error only. Timeouts and HTTP statuses are never
  retried.

HTML GETs carry `?smoke=<ts>`. Vercel's CDN still answers static pages from
cache with it (`x-vercel-cache: HIT` was observed), so the dpl check, not the
query, is what catches a stale build.

`SMOKE_BASE_URL` (default `https://stem-loops.com`) points the script at
another origin. The usable targets are `https://stem-loops.com` and
`https://www.stem-loops.com`. The script does not block other origins: it
accepts any http(s) origin, `*.vercel.app` included. But Vercel Deployment
Protection is ON for `stem-loops-web`, so a `*.vercel.app` preview target fails
at the Vercel login redirect. `EXPECT_DPL` is required either way.

When checkout is re-enabled in January, the "checkout hidden" and terms checks
are expected to FAIL. Update them in the same change.

Tests use a stub server and no network. CI runs them with the other
`scripts/*.test.mjs` files; by hand: `node --test scripts/smoke_prod_web.test.mjs`.

`.github/workflows/live-site-check.yml` runs this script on a timer (off until
after go-live) and by hand. It reads the build id from the home page, so there
the build check proves that all pages come from one build, not which one. The
repository variable `LIVE_CHECKOUT` (`on` or `off`) is its `SMOKE_CHECKOUT`.
