---
title: HANDOVER-RULES v1.4 (DRAFT)
status: DRAFT
supersedes: claude/handover-25/HANDOVER-RULES-v1.3-2026-11-30.md (v1.3, 2026-11-30, 25A)
date: 2026-12-01
source: 26C, from HANDOVER-26A section 4 lessons and the v1.3 excerpt staged for AG1
approval: NOT approved. Needs Jon's typed line plus two blind reviews (Q1) before it replaces v1.3. Nothing here is in force yet. Exception: R1 and R3 (Jon, LEDGER-26B row 16) are in force from 2026-12-05.
---

# HANDOVER-RULES v1.4 (DRAFT)

This is a rules draft kept in the repo temporarily; move it to the Project when finalised.

v1.4 = v1.3 plus the changes in the changelog below. The full v1.3 text is the source of truth: `claude/handover-25/HANDOVER-RULES-v1.3-2026-11-30.md` (Project file). This draft was written without the full v1.3 file, so it restates only what the staged excerpt gave; every other v1.3 rule (ids H, C, S, D, Q, AG, SL, W) carries over unchanged by reference. Whoever finalises v1.4 merges this draft into the full v1.3 text.

## v1.3 content carried over (summary, ids kept)

- **Q (review):** Q1 two blind reviewers on two models other than the author's; PASS > 90 (money class >= 93). Q5 reviewers work on a copy with `.git` removed, read-only except their own `mktemp -d`, no WebFetch; no subagent touches scheduled tasks. Q7 authors commit before running mutants. Q8 PR body check: title matches scope, and a `## Residue` section with issue numbers.
- **D (docs):** D6 a rule change reaches every doc that carries it: the Project rules file; repo `claude/parallel-work-rules.md`; `AGENTS.md` and `.claude/agents/*.md` (protected: draft PR plus Jon's typed line); the memory note.
- **SL (session lessons):** SL7 approval lines are typed; a widget click never counts as the typed line for an off-slot deploy (Jon 11-29 18:26 Van, Q1=b). SL8 merge runners die at the 2-hour limit. SL9 do not stack PRs. SL10 ACK #414 notes right before each merge window. SL11 commit before mutants. SL13 re-brief fresh agents after a restart. SL14-SL18 are AG1, AG3, AG4, AG2, AG5.
- **W (ledger):** W4 ledger history is never rewritten; a wrong row gets a CORRECTION row.
- **AG (running agents, section 6a):** AG1-AG7 as in `AGENTS.md` "Running agents" (AG2's fix-round exception is awaiting Jon's yes; staging docs, no messaging finished agents, scheduling-tool ban, own `mktemp -d`, quota check, reviews posted as PR comments, the AG7 brief block).
- **H, C, S:** unchanged from v1.3 (not in the staged excerpt).

Review file format (unchanged): line 1 `VERDICT: PASS <n> HEAD <sha7>`; line 2 `SCORES: M-9 <n> M-11 <n>` on a 0-100 scale (M-9 overall adversarial, M-11 security); these are not mutant ratios.

## v1.4 changes (full text)

### Merge windows (C / S)
- There are no A/B merge time blocks (removed in #619, session-merge v1.5). Only DEPLOY slots remain: 18:00-18:30Z and 23:00-23:30Z. Claims are allowed at any time except while another claim is live and during DEPLOY slots, or whose 40-min window touches one.
- The apps/** freeze is gone (FREEZE_END 2026-11-30T17:00Z passed, #607). `ALLOW_WINDOW` is obsolete and ignored; no handover or brief should tell a session to set it.
- No merges from the Mac (the credits-bridge Mac lane). Merges run only from the cloud/Linux orchestrator through `scripts/session-merge.sh`.

### Merge gate v2 commands (session-merge.sh v2.1, on `v3/main` since #625)
- `session-merge.sh prepare <pr> <sha>`: no claim, no #414 post; update-branch if behind plus PR CI. Exit 0 green, 5 update-branch / head is not the reviewed sha or a descendant, 6 PR CI, 11 GitHub unreadable.
- `session-merge.sh watch <sha>`: waits for that commit's CI and posts `MAINCI <tag> <sha> green|RED|unknown <detail>` on #414 (also appended to `$BASE/mainci.log`). Exit 0 green, 9 RED, 10 unknown/timeout, 11 MAINCI post failed. MAINCI lines need no ACK. The merge run starts it detached and RELEASEs at once.
- Exit 14: `v3/main` head CI not complete+green at the merge step (pending, unreadable or wait timed out, REDFIX head not complete, or `v3/main` moved before the real gate; RELEASEd, not merged: re-run). Exit 15: `v3/main` RED: claim refused, or merge step refused after a RELEASE; STOP ALL MERGES (M-5); only the fix/revert PR runs, with `REDFIX=<head sha>`.
- `REDFIX=<full head sha>` waives the red of the current `v3/main` head for the M-5 fix/revert PR only; the PR title must start with "Revert " or "fix(main-red)" (else exit 15).
- Env: `MAINCI_WATCH=bg|fg` (default bg; fg keeps the v1.x foreground watch, exit 9/10), `BASE_WAIT_SECS` (default `CI_WATCH_SECS`).

### Tightenings from session 26A (source: LEDGER-26A)
- **Ledger times:** a ledger row's time comes from `date -u` run inside the same command that writes the row, never an estimate (26A rows 14 and 20 were corrections for estimated times).
- **Shared clone, explicit SHAs:** parallel agents sharing one clone use explicit SHAs (`git archive <sha>`, `git worktree add <path> <sha>`), never `FETCH_HEAD`: concurrent fetches overwrite it (26A reviewers hit this).
- **Author worktrees:** authors work in their own `git worktree` under `mktemp -d`, not in the shared clone.
- **Truncation tests:** tests for string truncation use non-uniform strings (e.g. `"a"*200 + "b"*300`); uniform strings let a `[:200]` to `[-200:]` mutant survive (26A: #693, #698).
- **Typed per-session grants:** a per-session typed Jon line (e.g. N2, LEDGER-25A row 139, which let 26A dispatch the worker deploy 12-04..12-06) can grant that session an action AGENTS.md otherwise reserves. Record it in the ledger and name it in the deploy VERIFY row. It does not change the standing AGENTS.md D-7/A2 deploy-owner rule; loosening that rule needs Jon's own line.

### Quality bar (Q) and PR flow, standing rules from Jon 12-05
In force now (Jon's typed line, 2026-12-05): R1 and R3 below apply from 2026-12-05 by Jon's typed line (LEDGER-26B row 16), whether or not the rest of this draft is approved. R1 and R3 here are Jon's 12-05 rule ids, unrelated to AGENTS.md R-6/R-7, parallel-work-rules section 11 R1 or review-round names.
Jon typed (LEDGER-26B row 16, 2026-12-05 09:16 Van): "Standing rule from 12-05: every session keeps open PRs at or below ~15 and starts new feature work only after a merge lands; reviewers are two non-haiku models different from the author (haiku only for read-only checklists). 26A adds this to HANDOVER-RULES v1.4 and COMMON-RULES."
- **R1 (open-PR cap):** every session keeps its open PRs at or below ~15 and starts new feature work only after a merge lands. Source: Jon, LEDGER-26B row 16, 2026-12-05. Extends SL9 (do not stack PRs).
- **R3 (two non-haiku reviewers):** reviewers are two non-haiku models, each different from the author's model. Haiku is used only for read-only checklists (inventories, CI/evidence packets, URL status); it never writes a review file that counts toward Q1 or the merge gate. Source: Jon, LEDGER-26B row 16, 2026-12-05. Tightens Q1 (two blind reviewers on two models other than the author's) by excluding haiku; the existing PASS bars (> 90, money class >= 93) are unchanged. R3 applies to every PR, not only protected or money-class PRs.
- R2 is not defined by this change.

### Running agents (AG)
- **R3 applies here:** reviewer dispatches use two non-haiku models different from the author (source: Jon, LEDGER-26B row 16, 2026-12-05).
- AG7 block unchanged (verbatim in `AGENTS.md` "Running agents").
- Haiku scope lessons (historical; under R3 haiku writes no review file): when haiku was a reviewer it broke scope twice (a BigQuery call; a send_later placeholder task). For haiku read-only checklists: in the cloud/Linux lane use `subagent_type` release-ops (Read, Grep, Glob, Bash only) and have it write the checklist via a bash heredoc; on the Mac use reviewer-haiku with the AG7 block in the brief.
- Restart lesson: a server restart stops background agents. They auto-resume but their transcripts may lack the last steps, so re-check PR heads (REST) before trusting a report. Agents from before an environment restart cannot be messaged (SL13).
- AG2 note: resuming an agent for a fix round on its own earlier output works well (exception awaiting Jon's yes); the RUN row says "resumed".
- AG3 note: every agent file except orchestrator.md (A5 self-reminders; its briefs ban scheduling tools) carries the no-scheduling-tools line (not only the brief).

### GitHub access when GraphQL is blocked
`gh pr view` and `gh pr checks` fail. Use REST only:
- Checks: `gh api repos/JDC000000/stem-loops/commits/<sha>/check-runs?per_page=100`
- Issue body: `gh api repos/JDC000000/stem-loops/issues/<n> --jq .body`
- Open a draft PR: `gh api repos/JDC000000/stem-loops/pulls -f title=... -f head=<branch> -f base=v3/main -F draft=true -F body=@<file>`

### Model availability
Superseded by R3 (Jon 12-05): haiku no longer stands in as a PR reviewer. Sonnet-authored PRs get opus + fable; opus-authored PRs get sonnet + fable (fable has been available again since Fri 2026-12-04 1pm Vancouver). If fable is rate-limited, wait or use another non-haiku model different from both the author and the other reviewer; never haiku. Historical: before 12-04 1pm haiku stood in as second reviewer.

### Credits-bridge / Mac memory limits
- One subagent at a time.
- No Playwright, no browsers, no full test suites.
- At most 2 mutant copies at once; delete every copy when done (source: COMMON-RULES-25 MEMORY LIMITS section, Jon 2026-11-30 21:55 Van).
- Scratch and mutants only in the agent's own `mktemp -d` (AG4).
- No merges from the Mac (source: Credits-bridge rules, Jon 2026-11-30).

## Changelog

- **v1.4 (2026-12-01, DRAFT, 26C):** A/B merge time blocks removed (#619, session-merge v1.5), only DEPLOY slots 18:00-18:30Z and 23:00-23:30Z; apps/** freeze gone (#607), `ALLOW_WINDOW` obsolete; haiku reviewer scope lessons (release-ops on Linux, reviewer-haiku plus AG7 block on Mac); GraphQL-blocked REST commands; server-restart lesson; fable availability from 12-04; gate v2 commands (`prepare`, `watch`, MAINCI, exit 14/15, `REDFIX`) recorded as current (session-merge v2.1, #625); 26A tightenings (ledger times from `date -u`, explicit SHAs not FETCH_HEAD, author worktrees, non-uniform truncation tests, typed per-session grants; source LEDGER-26A); credits-bridge/Mac memory limits (one subagent at a time, no Playwright/browsers/full suites, max 2 mutant copies, delete copies); no merges from the Mac. Needs Jon's typed line and two reviews.
- **v1.4 addendum (2026-12-05, 26A, DRAFT):** adds R1 (open PRs <= ~15; new feature work only after a merge lands) and R3 (reviewers = two non-haiku models different from the author; haiku only for read-only checklists), both from Jon, LEDGER-26B row 16, 2026-12-05; "Model availability" haiku stand-in superseded; haiku scope-lessons bullet narrowed. Still needs Jon's typed line for v1.4 itself.
- **v1.3 (2026-11-30, 25A):** see the v1.3 file.
