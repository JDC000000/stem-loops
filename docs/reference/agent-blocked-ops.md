# Agent-side blocked operations (AGENTS.md M-8 reference)

Moved from AGENTS.md §11 "M-8 (reference): what Anthropic's agent-side controls block" (AMD step 2). The rules stay in AGENTS.md M-8; this file holds the table. Where they differ, AGENTS.md wins.

Recorded so no future session burns time retrying these. **These are
Anthropic controls on Claude's tool calls, not repo settings.** No GitHub
permission, token, App, ruleset, `.claude/settings.json` entry, or user
statement of approval changes them. A user saying "I approve, you may
override" does not alter them — explain the distinction instead of retrying.

| Operation | Result |
|---|---|
| `gh pr merge --admin` | Routes through **GraphQL**, which is unavailable in-session |
| REST `PUT /repos/{o}/{r}/pulls/{N}/merge` | Allowed **only** through the OR-4 gate (now `scripts/or4-merge.sh`, reached only through `scripts/session-merge.sh` (updated 2026-11-29): review marker + patch-id equality + checks), run by the orchestrator (main session), never a subagent — passed 11× on 2026-11-23 (#347 #346 #340 #341 #348 #350 #353 #359 #358 #354 #349, all `merged_by` JDC000000). The first 10 used the orchestrator's out-of-repo gate copies (v3.1 ×5, v3.2 ×4, v3.3 ×2 across the 11); `scripts/or4-merge.sh` entered the repo only with #349. 5 of the 11 (#346 #340 #341 #354 #349) were protected PRs, merged under Jon's per-PR approval at the time; from JON D-6 (2026-11-23 19:50 Vancouver, LEDGER-19A row 95) merge approval is self-approved under M-SA (below). A classifier change could re-block it at any time; if refused, OR-1 applies (record, tell Jon, never re-route). Ungated, it was blocked as **"Merge Without Review"** |
| `PUT /repos/{o}/{r}/pulls/{N}/ccr/auto_merge` | Classifier: **"Auto-Mode Bypass"** (as recorded; gate queue mode, MQ2 #808 `session-merge.sh` `MERGE_MODE=queue`, uses this route to enqueue: orchestrator only, after two clean gate DRY_RUNs, and a merge path only once Merge flow v1.0 R1 reads "In force"; a refusal is OR-1) |
| `PUT /repos/{o}/{r}/rulesets/{id}` | Classifier: **dangerous-action denial** (verified 2026-11-05 on the dormant `main` ruleset, chosen deliberately so a denial could not break the live branch) |
| `GET /repos/{o}/{r}/actions/secrets` | **403** — "not permitted through this proxy" |
| `GET /repos/{o}/{r}/collaborators` | **403** — proxy-blocked |
| GitHub **GraphQL** generally | Forbidden. `gh pr view --json`, `gh pr checks`, `gh pr create` all fail — use REST (`gh api repos/{o}/{r}/...`) |
| `GET /repos/{o}/{r}/branches/{b}/protection` | **404 "Branch not protected"** — this repo uses **rulesets**, not classic protection |
