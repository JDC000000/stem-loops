# stem-loops V2

Context for this repo lives in **AGENTS.md** at the repo root.

Read AGENTS.md first. It is the single source of truth for build order, anti-goals, secret convention, and make targets.

## Push once, build locally (Jon, 2026-12-24, LEDGER-30R row 1)

Every Vercel build costs money. These rules apply to every Claude thread:

1. **Test and build on your own machine first** (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` for web changes).
2. **Push once, when a piece of work is ready.** Do not push after every small fix.
3. **A branch push does not build a site.** If someone needs to open the branch, put `[preview]` in the message of the newest commit you push. `stem-loops-staging` then builds it. Do not add `[preview]` otherwise.
4. Do not change Vercel build settings, or add an `ignoreCommand` to a `vercel.json`, without reading `docs/ops/vercel-builds.md`.
