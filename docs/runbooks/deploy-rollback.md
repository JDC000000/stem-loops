# Runbook: deploy rollback (web on Vercel, worker on Fly)

One page. Repo sources: `.github/workflows/deploy.yml`, `scripts/ci_green_gate.py`,
`apps/worker/fly.toml`, AGENTS.md (M-SA "After each merge" and "Worker deploy"). Rules
source: Jon's standing approvals v1.2 (A2, A2b, G-1), no end date, until Jon revokes. That
file is a Project doc (`claude/handover-22/JON-STANDING-APPROVALS-2026-11-25.md`), not in
this repo. This runbook documents; it grants nothing. Subagents never deploy, roll back,
promote, dispatch workflows, merge, or post on #414.

**Who may do what.**
- **Real worker deploys** (updated 2026-11-29): Jon, until A2 is recorded active (all five activation steps in the
  approvals file). After that, a B-session orchestrator may dispatch `deploy.yml` with `target=worker` (A2).
  **Web is not dispatched (updated 2026-11-29):** Vercel git integration rebuilds production on every merge (J1a).
- **A sessions never run a real deploy.** 22A's only dispatch is G-1: `deploy.yml` with
  `gate_only=true` (gate job only; deploy jobs do not run):
  `gh workflow run deploy.yml --ref v3/main -f target=worker -f gate_only=true` (updated 2026-11-29). `gate_only` and
  environment `production` (both deploy jobs) are on `v3/main` since #445 (4c371ac).
- **Fast path:** Jon's, with one exception (A2b(b), §2).

**AGENTS.md divergence (known).** AGENTS.md "Worker deploy" (D-7) still says: dispatch
`target=worker` only, then check `/health` and the fetch canary within 10 min. A2 is the
later, narrower text: the check is the job-based check in §1, and `/health` is not it. `/health` is the Fly worker URL `https://stem-loops.fly.dev/health`, not a web route (updated 2026-11-29). Until
AGENTS.md is aligned (#444 merged 2026-11-25T16:22Z; AGENTS.md D-7's post-deploy check (/health + fetch canary in 10 min) still differs from A2's job-based check, tracked in #564; updated 2026-11-29), follow A2 and this runbook; where the two differ,
do the stricter of them (e.g. also probe `/health`; it can only add a failure).

## 1 · When to roll back

Run the post-deploy check after every dispatch (A2 (3)). The deploy **failed** if any of:

| Check | Pass means |
|---|---|
| Deploy jobs | `CI green gate (deployed SHA on v3/main)` and `Deploy Worker to Fly.io` if it ran: `success`. Web has no deploy.yml job to check (updated 2026-11-29) |
| Deployed SHA | the deploy run's `head_sha` equals the `v3/main` head you dispatched |
| Real job | a job created **after** the deploy reached `done` with `jobs/<id>/play.chords.json` in R2, within 30 min (A3 read-only SELECT) |
| Web live (after a web-affecting merge) | GitHub deployment `Production – stem-loops-web` is `success` for the merge SHA, with its Vercel dpl id (see `scripts/SMOKE-TEST-README.md`, post-merge section), and the dashboard shows it **Current**, not Staged (updated 2026-11-29) |

- **Email links (30Q).** The Supabase templates "Reset password" and "Magic link" go with the web code that opens
  `/auth/confirm`: change them only after that code is live, and put the old templates back **before** rolling the web
  app back past it. **Bot check:** switch it off in Supabase before rolling back past the release that sends its token.
- Idle queue: not a failure. While A2 is active, A2b(a) allows one fixed public demo song
  as a smoke job (≤ 2/day, recorded in the ledger). Otherwise the ledger row says
  "unverified until next real job" and the next watch must confirm it.
- `/health` is DB-free by design and is **not** the check (liveness only). The
  `Ruleset drift warning (non-blocking)` job only warns and is not part of the check either.
- Tester-facing outage (site down, uploads failing, jobs stuck): message Jon for the fast
  path at once, and start the slow path in parallel.

## 2 · Fast path (minutes)

**Web (Vercel).** Dashboard → project → Production Deployment tile → **Instant Rollback** →
pick the previous production deployment → **Confirm Rollback** (or Deployments tab, filter
the production branch `v3/main`, ⋮ → Instant Rollback). CLI: `vercel rollback <url>`. [V1]
- **Who:** Jon. **A2b(b):** while A2 is active, a session may promote **only the immediately
  previous** Vercel production deployment on a failed §1 check, then message Jon at once.
  Fly rollback, every other Vercel setting, and secrets stay Jon's.
- **Env values:** a rollback reassigns domains to the existing build without a rebuild, so it
  runs with the env values **it was built with**; env changes made since do not apply to
  it. [V1, V2] If a secret or env value was rotated between the two deployments, do not
  instant-rollback: tell Jon and use the slow path.
- **After a rollback, auto-assignment of production domains is off:** the next
  Vercel production build from the next merge is created but not served (updated 2026-11-29: web is not dispatched from `deploy.yml`). [V1] When the slow-path
  redeploy is green, **Jon** undoes the rollback: on the project overview the production
  deployment tile shows a **Manage** button → select the new deployment → **Confirm** (or
  `vercel promote <url>`); this promotes it and restores auto-assignment. [V1] This is Jon's
  only: A2b(b) covers promoting the immediately previous deployment on a failed check, not
  promoting the new one.
- The team is on a paid plan (updated 2026-11-29): rollback to any deployment that served production. [V1] Rollbacks/promotions run one at a time per project.

**Worker (Fly, app `stem-loops`). Jon only.** From `apps/worker/` (current `fly.toml`): [F1, F2, F3]

```bash
fly releases --app stem-loops --image          # image ref of each release; pick the last good one
fly deploy --app stem-loops --image registry.fly.io/stem-loops:deployment-<ID> --ha=false
fly status --app stem-loops && fly logs --app stem-loops   # one Machine; job claims resume
```

- Always `--ha=false`: `--ha` defaults to true and creates spare Machines [F3]; this app must
  stay at one Machine (`fly.toml`, `deploy.yml`).
- The rollback reuses the **current** `fly.toml`, env and secrets, and reverses no DB
  migration. [F1]
- **Drain:** the restart sends `SIGTERM` and waits up to `kill_timeout = 300` s. The worker
  claims nothing new, lets the in-flight job finish within `WORKER_DRAIN_SECONDS` (270), else
  re-queues it. Allow up to 5 min before judging the rollback.

## 3 · Slow path (gated revert + redeploy; 60–75 min)

1. Stop merges (M-5). Open a pure `git revert <merge-sha>` PR (merges are squash, one
   parent) into `v3/main`, as a draft. A revert of a PR that carried an applied migration is
   held for Jon: code and schema must be reconciled by him.
2. Two non-author reviews confirm it is an exact revert (same bar as the original: protected
   and money PRs need the same reviewers and scores). Merge only through
   `scripts/session-merge.sh`, the only merge path (it wraps `or4-merge.sh`; updated 2026-11-29) (the wrapper runs the dry run itself; do not set `DRY_RUN` yourself; direct `or4-merge.sh` use is not a merge path; updated 2026-11-30), with a #414 claim (A1).
3. Wait until `v3/main` CI is **complete and green** on the revert's merge SHA (~25 min).
4. In a DEPLOY window (§4), the deployer (Jon, or a B session under A2) dispatches a **new**
   run from `v3/main`: `gh workflow run deploy.yml --ref v3/main -f target=worker`
   (worker only; never `web` or `all`, updated 2026-11-29). For web, the slow path is merging the revert PR: Vercel rebuilds on merge (J1a). Repeat the §1 check. If web was rolled back, Jon
   promotes the new deployment (§2); until then it is not served.

- **Never `gh run rerun` any deploy run**, including the one that just failed, and never
  "re-run failed jobs" on one. A re-run uses that run's commit and workflow file (an old SHA;
  a run from before #439 has no gate job at all). A1's CI re-run does not cover `deploy.yml`.
- **A red gate is not a failure to work around.** Main CI is still running or red on that
  SHA: wait for green and dispatch again. No `make deploy-*`, no local `flyctl`/`vercel`, no
  other ref. A refused dispatch is OR-1: record it, tell Jon, do not re-route.

## 4 · Deploy windows and the #414 DEPLOY claim

- Windows 18:00Z and 23:00Z (= 11:00 and 16:00 Vancouver, UTC−7 per the session clock, 2026-11-29; updated 2026-11-30). Post on #414: `DEPLOY <session> <sha7> until <YYYY-MM-DDTHH:MMZ>`.
  No merges by either session until its `RELEASE`. Then: main CI complete on the head → dispatch.
- One deploy in flight. Never with a pending migration (A3 SELECT of applied vs repo list).
- Freeze (updated 2026-11-29): `apps/**` from 2026-11-30T01:00Z to 2026-12-03T01:00Z (blockers only); no deploys in that window except a tester-blocking fix, Jon told first.
- Only orchestrators post on #414; an expired unreleased claim is void.

## 5 · Who to tell, what to ledger

- **Jon, at once**, for any failed §1 check, tester-facing outage, or A2b(b) promote: what
  broke, SHA, fast path needed or done (web / worker), slow-path PR number. Information, not a
  question.
- **The other session** via #414: release the DEPLOY claim. Proposed shape (not yet in the
  #414 protocol): `RELEASE <session> deploy <sha7> rolled back`.
- **Ledger row** (session LEDGER): time (UTC), deploy run URL, dispatched SHA vs `head_sha`,
  target, §1 result (or "unverified until next real job"), A3 query + purpose, fast-path
  action and who (Vercel deployment / Fly image), revert PR + merge SHA, redeploy run URL,
  final check, and whether Vercel auto-assignment was restored (promote done).

## 6 · Related runbooks

- [Spend brake (`spend_global`)](spend-brake.md): stop all new paid work (Replicate and
  Klangio) without a deploy. Jon only.
- [Chords `submitting` sentinel and Klangio breaker](chords-submitting-sentinel.md): stuck
  chord submits, the double-bill caveat, and what to do in a Klangio outage.
- [Account deletion and billing](account-deletion-billing.md).

## Sources (read 2026-11-25)
- [V1] Vercel, Instant Rollback: https://vercel.com/docs/instant-rollback
- [V2] Vercel, Promoting Deployments: https://vercel.com/docs/deployments/promoting-a-deployment
- [F1] Fly, Rollback guide: https://docs.fly.io/blueprints/rollback-guide
- [F2] Fly, `fly releases`: https://docs.fly.io/flyctl/cmd/fly_releases.md
- [F3] Fly, `fly deploy`: https://docs.fly.io/flyctl/cmd/fly_deploy.md
