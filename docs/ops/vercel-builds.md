# Vercel builds: what builds, what is skipped, and how to undo it

Set up 2026-12-24 (30R) at Jon's request. Builds were about 85% of the Vercel bill, and most of them
were branch pushes that nobody opened.

## The rule in one table

| Push | `stem-loops-web` (stem-loops.com) | `stem-loops-staging` |
|---|---|---|
| Branch, normal commit | no build (previews are off) | skipped |
| Branch, newest commit message contains `[preview]` | no build | **builds** |
| `v3/main`, website files changed | **builds** | skipped only if all of these hold: the last built commit is under 6 hours old and within about 10 commits, no billing, pricing or entitlement path (or a look-alike name) changed since it, and the newest commit is under 9 minutes old. Otherwise **builds** |
| `v3/main`, only `docs`, `claude`, `.claude`, `.github`, `scripts`, `apps/worker`, `apps/web/test`, `packages/web-browser-gate` or a root .md file starting with A, C or R changed (tests in `apps/web/src` and `apps/web/e2e` still build) | skipped | same as the row above |

A skipped build shows as `Canceled` in Vercel and as a green "Canceled by Ignored Build Step" status on
GitHub, so it does not hold up a merge.

## Where the rules live

They are in each Vercel project, not in this repo: Settings, Build and Deployment, **Ignored Build
Step** (API field `commandForIgnoringBuildStep`, at most 256 characters). They run in `apps/web` of a
shallow clone. Exit 0 skips the build; any other exit builds. On `v3/main` both are written so that an
error or a missing commit means **build**. On any other branch, staging skips unless the message has
`[preview]`.

Do not add an `ignoreCommand` to a `vercel.json`: it would override both project settings at once.

`stem-loops-web`: skip only if nothing outside the listed folders changed, both since the last
successful build and in the newest commit. A redeploy of the same commit always builds.

```sh
d(){ git diff --quiet "$1" HEAD -- :/ :!/docs :!/claude :!/apps/worker :!/scripts :!/.github :!/.claude :!/apps/web/test :!/packages/web-browser-gate :!/[ACR]*.md;};p=$VERCEL_GIT_PREVIOUS_SHA;[ "$p" != "$VERCEL_GIT_COMMIT_SHA" ]&&d "$p"&&d HEAD^||exit 1
```

`stem-loops-staging`:

```sh
p=$VERCEL_GIT_PREVIOUS_SHA;r(){ [ "$(git rev-list -1 --since=$1 $2)" ];};case $VERCEL_GIT_COMMIT_REF in v3/main)git diff --quiet $p @ -- *[Bbip][irt][il]*&&r 6.hour $p&&r 9.minute @;;*)case $VERCEL_GIT_COMMIT_MESSAGE in *\[preview]*)false;esac;esac||exit 1
```

If a new top-level folder is not part of the website, add it to the `stem-loops-web` list. Forgetting
to only costs money. Never list a folder the website reads while it builds (`packages/types`, for example).

## Why staging still builds v3/main sometimes

The nightly billing check (`nightly-staging-smoke.yml`) and the staging queue test open
`stem-loops-staging.vercel.app`. They need a recent copy of `v3/main`, not one for every merge.

## Things to know

- **A merge that skips has no new production deployment.** For a merge that touches only the
  folders in the last table row, stem-loops.com correctly stays on the older deployment. The merge
  commit's `stem-loops-web` status then says `Canceled by Ignored Build Step`; anything else is not a skip.
- **To rebuild after changing an environment variable:** redeploy the current deployment. If Vercel
  offers "Use project's Ignore Build Step", untick it.
- **To get staging onto the newest v3/main now:** wait 10 minutes after the last merge, then create a
  deployment of `v3/main` in Vercel (Deployments, Create Deployment). The rule lets it through.
- **Forgot `[preview]`?** Push the next real commit with it in the message.

## What one build costs

Measured 2026-12-24. The build machine setting is Elastic; every measured build ran on Standard (4 CPUs,
8 GB), US$0.014 a minute, rounded up to a full minute.

| | Before | After |
|---|---|---|
| Billable time | 107 to 177 s (2 to 3 minutes) | about 95 s (2 minutes) |
| Saved build cache, as uploaded | about 1,000 MB | 238 MB |
| Cost by the price list | 2.8 to 4.2 cents | 2.8 cents |

The slowest step is the compile (18 to 43 s). Saving the webpack cache took longer than starting from
it saved, so `apps/web/next.config.js` turns it off on Vercel only. Lint and type checks take about
15 s inside the build. Removing them would not reach the next lower full minute, so they stay as a
last check before the live site. No tests run in the Vercel build.

## Undo

| Change | Undo |
|---|---|
| Skip rule, live site | Vercel, `stem-loops-web`, Settings, Build and Deployment, Ignored Build Step: Automatic |
| Skip rule, staging | the same setting in `stem-loops-staging` |
| Smaller cache | remove the `webpack` function from `apps/web/next.config.js` and its two tests |
| Push rules | remove the "Push once, build locally" section from `CLAUDE.md` |

If stem-loops.com does not update after a website merge, undo the first row, then redeploy `v3/main`.
