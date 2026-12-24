#!/usr/bin/env bash
# session-merge.sh v2.7 (2026-12-24, 30Q): only #414 comments written by a login in AUTHORS_414
#   (CONFIG; exact match) are protocol lines. pages() drops every other comment as it reads, so CLAIM, RELEASE, DEPLOY, NOTE, PROTOCOL,
#   QUEUE, ACK, MAINCI, the `ack` id check and the post read-back all see the same filtered list. A comment without a string user.login =
#   #414 unreadable (exit 11, fail closed). Dropped comments do not shorten the window: while it holds fewer than 100 of our comments,
#   pages() reads further back, at most PAGES_414_MAX pages in all (then exit 11). A line this script posts under another login counts as
#   a failed post (nobody would read it): exit 11, or 12 for a RELEASE after a merge. NAMED CHANGE: another login's CLAIM, DEPLOY or NOTE
#   no longer stops a run (it did until v2.6). No new exit code; every other check is unchanged.
# v2.6 (2026-12-13, 27A; review rules v2 = AGENTS.md "Review tiers (R-T v2)", Jon L10 LEDGER-27A row 147 + widget row 150).
#   TIGHTENING ONLY relative to v2.5.1 (nothing loosened; T5 old-vs-new tables in the PR): tier 3 is split into 3M and 3P (tier3_class,
#   fail closed = 3M). 3M = money (money_paths of or4-merge.sh, MONEY set and not 0, [billing] title) or a gate/CI/rules path (TIER3M_RE:
#   the gate scripts and their tests, all of .github/, CODEOWNERS, .claude/settings*/hooks*, root AGENTS.md, CI/build definitions); 3P = the
#   rest of tier 3. Both still need two review files. When receipts are checked (from GATE_RECEIPTS_FROM, a one-file run or any MODELS
#   line; two legacy files before it are unchanged) a Fable receipt (`MODELS: reviewer fable`) is REQUIRED on: 3M always (a Fable-authored
#   3M PR cannot merge); 3P unless the author family is fable (R-7 then gives opus + sonnet); tier 1/2 when the PR has a label containing
#   `fable-trigger` (any case) or FABLE_TRIGGER is set and not 0 (the orchestrator sets either when an RT-4 risk trigger fires). Missing
#   Fable = exit 21 before the claim. Title/labels are now read for every run unless the paths already say 3M (was: one-file tier 1/2 runs
#   only); a read error = 3M. A worker-class PR whose file listing stopped early (more pages possible) or is unclassified = 3M. The pre-gate
#   re-read recomputes tier and class (they only rise) and re-runs receipts_check with the pre-claim clock: a refusal RELEASEs (20/21).
#   Mechanical delta reviews (RT-6) need no gate change: two files still go to the gate, whose patch-id check passes an update-branch.
# v2.5.1 (2026-12-13, 27A; MERGE of v2.5 #914 review tiers and v2.4.1 #919 27C tag, nothing else): both texts below are
#   in force unchanged: the v2.5 tier/receipt rules and the v2.4.1 ^[0-9]{2}[ABC]$ session tag (validation, usage text and the #414 parser).
# v2.5 (2026-12-11, 27A, AGENTIC-ADOPTION-PLAN v1.1 rank 3; REVIEW-TIERS-PLAN v1.0 T1/T7/T8; AGENTS.md "Review tiers (R-T)").
#   INTENDED LOOSENING (named): a review TIER 1 or 2 PR may merge with ONE review file (CLI: <pr> <sha> <review-1> [<review-2>]); until
#   v2.4 every run needed two. TIGHTENING (tier 3 and receipts): tier 3 still needs two files, and a one-file tier-3 run is refused before
#   the claim with exit 20 (nothing posted); review files carry a receipt line `MODELS: reviewer <fable|sonnet|opus> author <family> run <id>`
#   and a run is refused with exit 21 (before the claim) when a required receipt is missing or malformed, a reviewer is haiku or the
#   author's family, two files name the same reviewer family, different authors or the same run id. Receipts are required from
#   GATE_RECEIPTS_FROM (CONFIG; 2026-12-16T00:00Z), and before it for any one-file run or when any file has a MODELS line; two legacy files
#   without MODELS lines pass only before it (review files written before this merge have none). Tier (review_tier, fail closed = 3):
#   3 = worker class (WORKER_RE, or unclassified), PROTECTED_RE (scripts/**, .github/**, AGENTS.md, migrations, auth, ...), a money path
#   (or4-merge.sh money_paths, sourced from the sibling gate file; MONEY_RE + non-ASCII), TIER3_EXTRA_RE (admin authz, same-origin/csrf,
#   package.json, pnpm-workspace, .npmrc, Makefile, .githooks, docker-compose, web-browser-gate journeys/stack/scripts, next.config,
#   apps/web/src/app/api/**, apps/web/src/lib/*-server.*, app-url, youtube-url, eslint config, tsconfig*.json, pyproject.toml,
#   packages/types/scripts/**, sentry*.config / sentry*.options / sentry-options),
#   MONEY set and not 0, label needs-jon-approval,
#   [billing] title, an empty list or a missing gate library; 1 = every path is docs/markdown/CSS/image/test (TIER1_RE); 2 = the rest.
#   Paths = filename + previous_filename of the complete R4 listing; title/labels are read only for a one-file run whose paths say 1/2 (a
#   read error = 3). The pre-gate re-read recomputes the tier (it only rises); a one-file run that is tier 3 then RELEASEs, exit 20. The
#   gate gets the second file only when given (3 args otherwise; or4-merge.sh still demands two for protected/money); one review is posted.
#   With the gate v3.9 #858 exclusion (or4-merge.sh header) a web test file whose only money word is "retry" is not money (NAMED LOOSENING).
#   SM_LIB=1 sources the tier/receipt functions only (tests: scripts/test_review_tiers.py); executed with it, the script exits 2.
# v2.4.1 (2026-12-12, 27C; HELD FOR JON: merges only after Jon types the JON row naming it): the session-tag pattern
#   accepts a third concurrent session, C (e.g. 27C): ^[0-9]{2}[ABC]$ at SESSION_TAG validation and in the #414 CLAIM/RELEASE/DEPLOY
#   tag parser (other_live). Nothing else changes: C runs exactly the A/B path (SIDE is set but never read; this script dispatches no
#   deploy for any session), every gate check, claim lock, DEPLOY-slot rule, ACK guard and JON_ROW logic is unchanged.
# v2.4 (2026-12-11, 27A, AGENTIC-ADOPTION-PLAN v1.1 rank 4; TIGHTENING ONLY, nothing removed or loosened): the v3/main
#   CI judgement (claim, merge-step base gate, every queue poll, `watch`) also judges each REQUIRED check by PROVENANCE (prov_once):
#   its producer must be the NEWEST workflow run (created_at, then id) with path exactly PROV_WF (.github/workflows/ci.yml), event
#   push, head_branch v3/main and head_sha exactly the sha judged; only check-runs of THAT run's check suite count, newest per name by
#   id (a re-run attempt's check-run supersedes the earlier attempt's; on a tie a non-success wins). HOLD (pending, never green): no
#   such run, the run queued/in_progress, the run has zero check-runs, a required check missing from it or not completed. BLOCK
#   (red): a required check of that run concluded anything but success (failure, cancelled, timed_out, skipped, neutral,
#   action_required, stale). Same-name check-runs of another suite / workflow / event / sha never satisfy a required check
#   (merge_group / workflow_dispatch / pull_request runs of ci.yml, deploy.yml, ...). ci_main = ci_once first (unchanged: a red or
#   unknown ci_once wins), then BLOCK → "red <why>" (ci_once green) or "red-partial <why>", HOLD → "pending N <why>". Data: the same two
#   reads as v2.3.1 (no new API call); runs_of now also keeps every workflow run in $TMP/wr.json. PR CI (prepare, the PR head) is
#   NOT provenance-judged (pull_request runs; unchanged). A provenance read error is "unknown read-error", except on a red-partial
#   ci_once, which stays red-partial (+ " prov-read-error"; exit 15 as v2.3.1). #885 residue (FAIL CLOSED, ci_once, so PR CI too): a
#   deploy-workflow run with a null check_suite_id no longer drops every suite-less check-run as "deploy"; when such a null AND a
#   suite-less check-run are both present, any failing non-deploy check-run → "red-partial deploy-suite-null …" (v2.3.1 read red here
#   too) and otherwise → "pending N deploy-suite-null", never green (the suite-less runs cannot supersede a failure or fill a gap).
# v2.3 (2026-12-06, 26A, MQ3: Merge flow v1.0 R2 + R4, Jon approved R1-R6 on 2026-12-06, LEDGER-26B row 58; AGENTS.md
#   "Merge flow v1.0"). Two changes, nothing else:
#   R2 (MERGE_MODE=queue only): no 0-behind requirement and no update-branch. The run reads the PR head without the v3/main compare,
#     skips the "behind after the base wait" check (v2.2.2 exit 5) and `prepare` skips its compare + update-branch too (the merge queue
#     tests each PR against the latest v3/main). MERGE_MODE=rest (the default) keeps both exactly as in v2.2.2. Every gate run gets
#     MERGE_MODE explicitly (queue: both DRY_RUNs; rest: the DRY_RUN and the real run): gate v3.8 (or4-merge.sh, same PR) then accepts
#     any numeric behind_by in queue mode and keeps its v3.5 behind guard in rest mode. The gate is fetched from v3/main, so the queue
#     waiver is live once this PR is on v3/main. `prepare` now validates MERGE_MODE as the merge run does (exit 2).
#   R4 (both modes): the DEPLOY slots (DEPLOY_SLOTS) and another session's posted DEPLOY line refuse only a WORKER-class PR. A PR is
#     worker class when any file of its FULL changed-file list (REST pulls/<pr>/files, per_page=100, every page until a short page) is
#     under apps/worker/ (AGENTS.md R4) or is a root lockfile (WORKER_RE; 26A addition, stricter than R4), by filename and, for a rename, by
#     previous_filename too (renames into AND out of apps/worker/ count). Fail closed = worker: a page read error, a page that is not a
#     list of objects with a string filename (or a "renamed" entry without a string previous_filename), 30 full pages (the files API
#     lists at most 3000 files), and, at the pre-gate re-read, a listed count that is not the PR's changed_files or a PR head that is
#     not the checked head. The list is read twice: before the claim (also feeds the freeze check from the same page 1, same rule as
#     v2.2.2) and right before the pre-gate window re-check; the second read can only RAISE the class (web → worker), never lower it.
#     That ONE class is used by every slot / DEPLOY check: the claim, the pre-gate re-check, the queue enqueue check and every queue
#     poll. Web/docs/scripts-only PRs ignore DEPLOY slots and posted DEPLOY lines; PROTOCOL_VALID_TO, the freeze, another session's live
#     CLAIM, the unread-note guard and main-CI gates still apply to every PR. No new exit code: a refused slot is still exit 3.
#   v2.3 R1 fixes (PR #827 round 1): MERGE_MODE=queue (run and `prepare`) first reads the v3/main ruleset ONCE (REST
#     rules/branches/v3/main, `any(.[]; .type=="merge_queue")`); no merge_queue rule → exit 2, ruleset unreadable → exit 11, both before
#     any claim, un-draft, update-branch waiver or ccr/auto_merge (fail closed: R2 needs R1 in force; fable B2). The gate (v3.8) applies
#     the same check. Root lockfiles in WORKER_RE are a 26A addition, stricter than AGENTS.md R4 (which names only apps/worker/**).
# v2.3.1 (2026-12-08, 26A): main/PR CI ignores check-runs of DEPLOY_WORKFLOW (.github/workflows/deploy.yml, identified by
#   check_suite.id via REST actions/runs?head_sha) and, per check name, uses only the latest run by completed_at. Fixes v3/main 1f3b2a2
#   reading "red-partial" for good after the 12-08 17:04Z deploy's "CI green gate" job correctly refused while CI was still running.
#   Any other failing check-run (required or not) still makes the commit red; the ≥10-run floor counts the filtered, one-per-name set.
# v2.3.2 (2026-12-11, 27A, Jon chose option (a); AGENTIC-ADOPTION-PLAN rank 6): PROTOCOL_VALID_TO renewed 2026-12-19T00:00Z →
#   2027-01-15T00:00Z (CONFIG section; PROTOCOL_ID, slots, freeze and every gate check unchanged). New repo-side alert that needs no live
#   session: scripts/check_protocol_expiry.py, run by .github/workflows/protocol-expiry.yml (daily cron, workflow_dispatch,
#   pull_request), reads PROTOCOL_VALID_TO from this file: ::warning:: under 7 days left, fails under 2 days or when the value is
#   missing, repeated or not YYYY-MM-DDTHH:MM:SSZ. Keep exactly one unquoted `PROTOCOL_VALID_TO=<UTC>Z` line.
# v2.2.2 (2026-12-05, 26A, R2b MQ2 + R1/R2 fixes; Jon approved R2b option (a) GitHub merge queue, LEDGER-26B row 16): opt-in
#   MERGE_MODE=queue (default MERGE_MODE=rest = v2.1 behaviour, byte-for-byte the same calls). In queue mode every v2.1 pre-merge step runs
#   unchanged (claim, ACK guard, PR CI, base gate, DRY_RUN of the canonical gate = reviews/SCORES/money bar, patch-id identity, JON_ROW,
#   protected paths; deploy slots, v3/main TOCTOU re-read); then, INSTEAD of the gate's real run (its REST PUT merge), the gate runs a
#   SECOND DRY_RUN (same checks, right before the enqueue; must be clean, else exit 7), v3/main is re-read once more (moved → exit 14), and
#   auto-merge is enabled with `PUT repos/$R/pulls/<pr>/ccr/auto_merge -f merge_method=squash` (the CCR REST route; GraphQL is blocked
#   here; squash = the gate's REST merge_method). The PR is then polled (REST GET every 20 s) until it ends or the deadline
#   now + QUEUE_WAIT_SECS (default 2700 = 45 min; at most QUEUE_WAIT_SECS/20 + 1 polls) passes: merged → RELEASE "merged <sha7>" + the
#   v2.0 main-CI watch as today; closed / dequeued / head moved → DELETE ccr/auto_merge, RELEASE, exit 17; timeout → DELETE
#   ccr/auto_merge, RELEASE, exit 16. Enable error → DELETE (best effort), RELEASE, exit 8. Any other exit while enqueued (signal,
#   error) DELETEs ccr/auto_merge in the trap before the RELEASE. A DELETE that fails (and the PR is not closed) ends in exit 18 and
#   the trap DELETEs once more.
#   v2.2.1 (R1 fixes): right before the PUT: OR4_REPO/OR4_TEST/OR4_LIB set → exit 7; v3/main unreadable → 14; the wait [now, now +
#   QUEUE_WAIT_SECS + 60 s) touches a DEPLOY slot or PROTOCOL_VALID_TO → exit 3; the PR head is re-read and must still be the checked head
#   (moved → 17, unreadable → 11; ccr/auto_merge takes no sha pin that we can verify, #807). EVERY poll while enqueued re-checks the
#   DEPLOY slot / protocol validity and the freeze (→ 3), unread NOTE/PROTOCOL/QUEUE (→ 13), v3/main RED (→ 15, REDFIX head waived),
#   #414 / v3/main unreadable (→ 11), and renews our #414 CLAIM when < 2 min is left (a new "CLAIM <tag> #<pr> until <ISO>" line, never
#   past the queue deadline + 60 s; another live claim → 3); each failure DELETEs ccr/auto_merge and RELEASEs with that exit code.
#   v2.2.2 (R2 fixes): every poll also refuses another session's live CLAIM/DEPLOY (v2.1's last pre-PUT check; → 3), a poll whose
#   PR read fails still runs those re-checks, a DELETE that fails in the trap is named in the RELEASE, a merge whose head is no longer
#   the checked head RELEASEs "merged <sha7> BUT HEAD MOVED …" and exits 19; QUEUE_WAIT_SECS must be 0 or 1-6 digits without a
#   leading 0 (else exit 2; unset or empty = the default 2700).
#   "auto_merge null" counts as a dequeue only after it was seen non-null once, or from poll QNULL_POLLS (3) on (#807 item 2b).
#   A PR read error during a poll skips only the PR checks (the protocol re-checks still run; the next poll re-reads the PR).
#   MERGE_MODE set but empty is a usage error (exit 2).
#   Merged with no merge sha yet: re-read once, still none → RELEASE "merged (merge sha unreadable …)", exit 10 (run `watch` by hand).
#   FLIP THE DEFAULT (after Jon enables the merge queue in the v3/main ruleset; PR-MQ1 #806 adds the merge_group CI triggers): a one-line
#   PR setting DEFAULT_MERGE_MODE=queue in the CONFIG section below. MERGE_MODE=rest on the command line keeps the REST route (it fails at
#   the gate's PUT once the ruleset requires the queue).
# v2.1 (2026-11-30, 25A, AG2 R1 fixes): "green" = every required check of the v3/main ruleset (REST rules/branches/v3/main;
#   named fallback list if unreadable; "Browser journeys (real Chromium)" always) present by name with conclusion success, plus the ≥10-run
#   floor, all check-run pages read; REDFIX needs a PR title starting "Revert " or "fix(main-red)" (else exit 15) and a COMPLETE red head
#   (else exit 14); v3/main is re-read right before the real gate and a moved head RELEASEs + exit 14 (TOCTOU).
#   v2.0 (2026-11-30, 25A, Jon LEDGER-25A row 83, M7): (1) main CI is watched in the BACKGROUND after the merge: the run
#   RELEASEs at once, then a detached `watch <merge sha>` records "MAINCI <tag> <sha> green|RED|unknown <detail>" on #414 and in
#   $BASE/mainci.log. Every NEW claim (both sessions) re-derives "is main red" from GitHub (check-runs of the current v3/main head) plus
#   those records, and refuses while it is RED (exit 15). Pending/unknown main CI does not block the claim; it blocks the MERGE step: under
#   the live claim the run waits (bounded by the claim) for the v3/main head's CI to be complete and green, else RELEASE + exit 14.
#   (2) `prepare <pr> <reviewed_sha>` does update-branch + waits for PR CI with no claim and no #414 post, so the next PR's CI runs
#   during the previous merge's main-CI watch; the merge run then only needs a short claim. REDFIX=<v3/main head sha> waives a red head
#   for the M-5 fix/revert PR only. MAINCI_WATCH=fg keeps the v1.x foreground watch (exit 9/10).
#   v1.5 (2026-11-30, 25A, Jon, LEDGER-25A row 83): the separate A/B merge time blocks are gone (A_BLOCKS removed): an A or a B session may claim at any time when no other
#   CLAIM/DEPLOY is live and the 40-min window touches no DEPLOY slot. ALLOW_WINDOW is obsolete: still accepted (any value), ignored, never required. Freeze, ack, claim lock, gates, exit codes unchanged.
#   v1.4 (2026-11-30, 25A, Jon, LEDGER-25A row 69): FREEZE_END = 2026-11-30T17:00Z (the apps/** freeze ended early at Jon's request; mechanism, FREEZE_AT and BLOCKER unchanged).
#   v1.3 (2026-11-30, 25A, platform audit F-V1 ii): the freeze also covers packages/** and root lockfiles (web builds
#   from @stem-loops/types; a packages/ or pnpm-lock.yaml merge ships a changed web build). FREEZE_AT/FREEZE_END unchanged.
#   v1.2 (2026-11-28, 24A, Jon L12 = LEDGER-24A row 67: FREEZE_AT moved to 2026-11-30T01:00Z, so apps/** merges are
#   open until Sun 11-29 18:00 Vancouver and frozen until Wed 12-02 18:00). v1.1 (2026-11-28, session 24A, Jon L6 = LEDGER-24A row 10: PROTOCOL 2026-11-28 valid to 12-19T00:00Z, freeze end
#   12-03T01:00Z, CI watch 40 min, shared-file warning). v1.0 (2026-11-25, session 23A) — ONE gated merge for an A or a B session. Port of merge1-B.sh v2.5 (22B for 23B+,
# sha256 fd91a6a5…c45c0a) with the #414 protocol made symmetric and an unread-note ACK guard. Run it in the FOREGROUND.
# Usage: SESSION_TAG=23A|23B|23C session-merge.sh <pr> <reviewed_sha_full> <review-1.md> <review-2.md>
#        SESSION_TAG=23A|23B|23C session-merge.sh prepare <pr> <reviewed_sha_full>   (v2.0: no claim, no #414 read/post, no un-draft, no gate;
#          update-branch if behind (v2.3: MERGE_MODE=rest only; queue: no compare, no update-branch), wait for PR CI; exit 0 green,
#          2 usage (incl. a bad MERGE_MODE, v2.3), 5 update-branch / head is not the reviewed sha or a descendant, 6 PR CI, 11 GitHub unreadable)
#        SESSION_TAG=23A|23B|23C session-merge.sh watch <sha_full>   (v2.0: wait for that commit's CI, append it to $BASE/mainci.log, post
#          one MAINCI line on #414; exit 0 green, 9 RED, 10 unknown/timeout, 11 MAINCI post failed. The merge run starts it detached.)
#        SESSION_TAG=23A|23B|23C session-merge.sh ack <comment-id>…      (orchestrators only: posts ONE "ACK <tag> <id>,<id>…" line on #414;
#          every id must be a NOTE/PROTOCOL/QUEUE comment of #414's last two pages, else exit 2 and nothing is posted)
#   Two different review files are required (standing approval A1) (v2.5: one for review tier 1/2, AGENTS.md R-T). It wraps the canonical gate (scripts/or4-merge.sh, re-fetched from
#   v3/main right before DRY_RUN) and adds NO merge route and loosens no gate check (v2.2 MERGE_MODE=queue: the merge is done by GitHub's
#   merge queue after `ccr/auto_merge`, enabled only once the gate's DRY_RUN is clean twice; the ruleset's required checks still apply).
# Env: SESSION_TAG (required, ^[0-9]{2}[ABC]$, v2.4.1) · BASE (default /home/claude/s23) · JON_ROW (default 95 = M-SA D-6 row; set Jon's own row
#   for a PR that needs one) · MERGE_MODE=rest|queue (v2.2; default DEFAULT_MERGE_MODE) · QUEUE_WAIT_SECS (v2.2; default 2700) · ALLOW_WINDOW=<anything> OBSOLETE since v1.5 (there is no A/B block rule left to waive; accepted and
#   ignored so old commands keep working; it never waived a DEPLOY slot, the freeze or a live claim) · BLOCKER=<issue no.> to merge an apps/** PR after the freeze ·
#   ACK_SINCE=<ISO time> cutoff for the unread-note guard (default: the oldest comment of the two-page window) ·
#   REDFIX=<full sha> (v2.0) the CURRENT v3/main head whose RED CI this fix/revert PR repairs (M-5): waives that head's red at the claim
#   and the merge step only; the merge step waives it only once the head's CI is complete (v2.1), and the PR title must start with
#   "Revert " or "fix(main-red)" (v2.1, else exit 15) · MAINCI_WATCH=bg|fg (default bg) · BASE_WAIT_SECS (default CI_WATCH_SECS).
# Tags: 23A/23B/23C-style (v2.4.1) or Jon ("DEPLOY Jon <sha7> until …" ended by "RELEASE DEPLOY Jon …" or "RELEASE Jon …"). Untagged CLAIM/DEPLOY
#   lines count as another session's and last until their "until"; a RELEASE without a session tag releases nothing.
# Protocol (see the CONFIG section): an A, B or C (v2.4.1) session may claim at any time (v1.5), but refuses a window touching a DEPLOY slot and another session's live CLAIM/DEPLOY
#   (v2.3 R4: the DEPLOY slot and a live DEPLOY line refuse only a worker-class PR; a live CLAIM refuses every PR)
#   (live until its "until", or 40 min after posting if none; 120 min if the "until" cannot be parsed — fail closed) unless that
#   session posted a later RELEASE. Freeze: any session's PR with an apps/ or packages/ file or a root lockfile (FROZEN_RE), from FREEZE_AT until FREEZE_END, unless BLOCKER= is set.
# Shared files (v1.1): before claiming, prints "WARNING: open PR #N also changes: <files>" for every other open PR sharing a changed file
#   (a warning only; never refuses; the gate's overlap guard still applies).
# Unread-note guard: before claiming (and again before the gate), every #414 comment of the last two pages whose first line starts with
#   NOTE, PROTOCOL or QUEUE, posted at/after the cutoff, not by this session (first-line token 2 is EXACTLY the own tag:
#   write notes as "NOTE <author-tag> …"; "NOTE 23B: …" is not exempt for 23B) and not covered by an
#   "ACK <own tag> <id>[,<id>…]" line → exit 13, printing id + first line. Read the note, then `session-merge.sh ack <id…>`.
# Main-CI gate (v2.0), at every claim (after the protocol, before the live-claim check) and again at the merge step: v3/main is RED when
#   (a) the head's GitHub check-runs (v2.3.1: deploy-workflow runs dropped, latest run per name) have a completed non-success/skipped/neutral run, (b) the latest MAINCI record (#414 two-page window +
#   $BASE/mainci.log, merged by time) for the head says RED, or (c) the latest MAINCI record of any sha says RED and the head is not green.
#   A later MAINCI green for the same sha clears (b): after a runner-error re-run turns green, run `watch <head sha>` once.
# Exit (v2.5 adds 20 and 21, both before the claim, nothing posted; 20 also after the pre-gate re-read, RELEASEd): 20 review tier 3 with
#   one review file · 21 MODELS receipts refused. Older codes:
# Exit: 0 merged; main CI watch started in the background (fg: AND main CI all green) (ack/prepare/watch: done) · 2 usage (v2.3: also
#   MERGE_MODE=queue while the v3/main ruleset has no merge_queue rule) · 3 window busy / blocked by protocol or freeze
#   (v2.3: a DEPLOY slot or posted DEPLOY refuses only worker-class PRs) · 4 un-draft refused ·
#   5 update-branch (v2.3: MERGE_MODE=rest only; never in queue mode) · 6 PR CI not green · 7 DRY_RUN fail or gate fetch failed · 8 merge failed · 9 main CI RED after merge (STOP ALL
#   MERGES, AGENTS.md M-5; fg/watch only) · 10 main CI unknown/timeout after merge (fg/watch only, or the background watch could not
#   start) · 11 #414 / v3/main head unreadable or a #414 post failed (v2.3: also the v3/main ruleset unreadable in queue mode) · 12 merged but our RELEASE post failed (post it by hand) ·
#   13 unread NOTE/PROTOCOL/QUEUE on #414 (ACK it first) · 14 (v2.0) v3/main head CI not complete+green at the merge step (pending,
#   unreadable or wait timed out, REDFIX head not complete, or v3/main moved before the real gate; RELEASEd, not merged: re-run) · 15 (v2.0) v3/main RED: claim refused, or merge step refused after a
#   RELEASE — STOP ALL MERGES (M-5); only the fix/revert PR runs, with REDFIX=<head sha>. · 16 (v2.2, queue) not merged within
#   QUEUE_WAIT_SECS: auto-merge disabled (DELETE ccr/auto_merge), RELEASEd · 17 (v2.2, queue) dequeued / closed / head moved while queued:
#   auto-merge disabled, RELEASEd; also "PR head moved right before the enqueue" (no PUT). (8 also covers "auto-merge enable failed" in queue mode;
#   3 / 11 / 13 / 15 also end a queue wait, after the DELETE.) · 18 (v2.2.1, queue) not merged and DELETE ccr/auto_merge FAILED: the PR
#   may still be enqueued, disable auto-merge by hand (gh api -X DELETE repos/<R>/pulls/<pr>/ccr/auto_merge, or the PR page), RELEASEd. ·
#   19 (v2.2.2, queue) MERGED, but the merged PR head is not the head whose CI / DRY_RUNs / reviews were checked: unreviewed commits are on
#   v3/main, revert them (RELEASE "merged <sha7> BUT HEAD MOVED …"; the main-CI watch still runs; 9 still wins).
# A trap releases our claim on any exit; kill -9 or a box restart cannot be trapped: after a restart read #414 and release by hand.
# The trap's "INFO <tag> #P window abandoned" post is neither a protocol line nor an unread-note line (needs no ACK).
# Never edit or replace this file while a run is in progress.
set -uo pipefail

# ==================== PROTOCOL CONFIG — PROTOCOL 2026-11-28 (24A, Jon L6 = LEDGER-24A row 10; replaces PROTOCOL 2026-11-25) ====================
# Valid to 2027-01-14T17:00 Vancouver (UTC−7) = 2027-01-15T00:00Z (v2.3.2, 27A renewal; was 2026-12-19T00:00Z); after that every claim
#   is refused (exit 3) until this section is renewed by PR. CI warns 7 days and fails 2 days before (scripts/check_protocol_expiry.py).
# All times UTC, "HH:MM HH:MM" = [start, end) on every day.
PROTOCOL_ID="PROTOCOL 2026-11-28"
PROTOCOL_VALID_TO=2027-01-15T00:00:00Z
DEPLOY_SLOTS=("18:00 18:30" "23:00 23:30")  # DEPLOY slots from 11:00 and 16:00 Vancouver, kept clear for 30 min (v2.3 R4: of worker-class PRs only)
FREEZE_AT=2026-11-30T01:00:00Z              # apps/**, packages/** + root lockfile freeze: Sun 2026-11-29 18:00 Vancouver (Jon L12, LEDGER-24A row 67; was 11-27 23:00Z) …
FREEZE_END=2026-11-30T17:00:00Z             # … ended early at Jon's request, 11-30 09:52 Vancouver, LEDGER-25A row 69 (Mon 10:00 Vancouver; was 12-03T01:00Z): [FREEZE_AT, FREEZE_END)
CLAIM_SECS=2400                             # a claim lasts 40 min
CI_WATCH_SECS=2400                          # wait up to 40 min for PR / main CI to complete (Chromium e2e takes 20–25 min)
DEFAULT_MERGE_MODE=rest                     # v2.2: flip to queue by PR only AFTER Jon enables the merge queue in the v3/main ruleset
WORKER_RE='^apps/worker/|^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|requirements[^/]*\.txt)$'   # v2.3 R4: worker class
AUTHORS_414='["JDC000000"]'                 # v2.7: JSON list of the GitHub logins whose #414 comments are protocol lines; all others are ignored
PAGES_414_MAX=12                            # v2.7: most #414 pages one read may take (two unless other logins fill the window)
GATE_RECEIPTS_FROM=2026-12-16T00:00:00Z     # v2.5: from this UTC time EVERY review file needs a MODELS receipt line (before it: see receipts_check)
# ============================================================================================================

# ---- v2.5 review tiers + receipts (AGENTS.md "Review tiers (R-T)"). Library mode for tests: SM_LIB=1 source this file. ----
SM_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P) || SM_DIR=""
SM_GATE_LIB=${SM_DIR:+$SM_DIR/or4-merge.sh}   # PROTECTED_RE, MONEY_RE and money_paths (with the v3.9 #858 exclusion): one definition
# R1 fable B1: access-control and CI-definition paths outside PROTECTED_RE/MONEY_RE are tier 3 too (case-insensitive): admin authz,
# same-origin / CSRF guards, package.json (defines the required checks' pnpm commands), pnpm-workspace, .npmrc, Makefile, .githooks,
# docker-compose, the web-browser-gate journeys/stack/scripts (a required check) and next.config. Session-only: money/protected unchanged.
# R2 (sonnet R1 B1, fable R2 N1): web API routes (request authz, cookie HMAC, CSRF), apps/web/src/lib/*-server (owner predicate = access
# control), app-url (Stripe return origin), youtube-url (downloader host allowlist), eslint / tsconfig (Lint, typecheck and Web build inputs),
# pyproject.toml (Training/Worker tests), packages/types/scripts (Types drift check) and the Sentry config / sentry-options (PII scrubbing).
TIER3_EXTRA_RE='(^|/)admin(/|[-_.])|same-origin|csrf|(^|/)package\.json$|^pnpm-workspace\.yaml$|^\.npmrc$|^Makefile$|^\.githooks/|^docker-compose[^/]*\.ya?ml$|^packages/web-browser-gate/(journeys|stack|scripts)/|(^|/)next\.config\.[cm]?[jt]s$|^apps/web/src/app/api/|^apps/web/src/lib/[^/]*-server\.[cm]?[jt]sx?$|(^|/)(app-url|youtube-url)\.[cm]?[jt]sx?$|(^|/)\.eslintrc[^/]*$|(^|/)eslint\.config\.[^/]*$|(^|/)tsconfig[^/]*\.json$|(^|/)pyproject\.toml$|^packages/types/scripts/|(^|/)sentry[^/]*\.(config|options)\.[cm]?[jt]s$|sentry-options'
# tier 1 = every changed path is docs / markdown / CSS / image / a test file (nothing tier 3); case-sensitive (narrow)
TIER1_RE='^docs/|\.(md|mdx|css|scss|png|jpe?g|gif|webp|svg)$|(^|/)(test|tests|__tests__)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.py$'
# v2.6 (R-T v2): tier 3M paths = the merge gate and its libraries/tests, CI and workflows, build definitions and the root AGENTS.md rule
# text (case-insensitive). The gate reads paths, not sections: any root AGENTS.md change is 3M (fail closed). Money is added by tier3_class.
TIER3M_RE='^scripts/(session-merge\.sh|or4-merge\.sh|safe_merge\.sh|README-or4\.md|_gate_exit\.py|(test_)?(check_[a-z0-9_]+|ci_[a-z0-9_]+|or4_merge|session_merge|review_tiers|chord_chip_path_gate|agent_readonly_guard|settings_deny|deploy_should_skip|browser_journeys_shards)\.py|fixtures/session_merge_)|^\.github/|(^|/)CODEOWNERS$|^\.claude/(settings|hooks)|^AGENTS\.md$|(^|/)package\.json$|^pnpm-workspace\.yaml$|^\.npmrc$|^Makefile$|^\.githooks/|^docker-compose[^/]*\.ya?ml$|^packages/web-browser-gate/(journeys|stack|scripts)/|(^|/)next\.config\.[cm]?[jt]s$|(^|/)\.eslintrc[^/]*$|(^|/)eslint\.config\.[^/]*$|(^|/)tsconfig[^/]*\.json$|(^|/)pyproject\.toml$|^packages/types/scripts/'
# tier3_class <NUL-separated path file> <title> → prints "M <why>" or "P <why>" for a tier-3 PR. FAIL CLOSED: anything unreadable = M.
# M: empty list, MONEY set and not 0, [billing] title, a TIER3M_RE path, a money path (money_paths: MONEY_RE + non-ASCII, minus #858), or
#    the gate library missing / without money_paths / returning an error. P: the rest (worker, migrations, auth/admin, api, Sentry, ...).
tier3_class(){
  local f=$1 t=${2-} hit rc
  [ -s "$f" ] || { echo "M no changed-file list"; return 0; }
  { [ -z "${MONEY:-}" ] || [ "$MONEY" = 0 ]; } || { echo "M MONEY=$MONEY"; return 0; }
  printf '%s' "$t" | grep -qi '\[billing\]' && { echo "M [billing] title"; return 0; }
  hit=$(LC_ALL=C grep -azEi "$TIER3M_RE" "$f" | tr '\0' '\n' | head -1); [ -n "$hit" ] && { echo "M gate/CI/rules: $hit"; return 0; }
  [ -n "$SM_GATE_LIB" ] && [ -f "$SM_GATE_LIB" ] || { echo "M gate library $SM_GATE_LIB missing"; return 0; }
  hit=$( OR4_LIB=1; . "$SM_GATE_LIB" >/dev/null 2>&1; declare -F money_paths >/dev/null || exit 3
         o=$(money_paths <"$f"); r=$?; [ $r -le 1 ] || exit 3; [ -n "$o" ] && echo "${o%%$'\n'*}"; exit 0 ); rc=$?
  [ $rc = 0 ] || { echo "M gate library error (rc $rc)"; return 0; }
  [ -n "$hit" ] && { echo "M money: $hit"; return 0; }
  echo "P protected, not money/gate/CI/rules"; }
# review_tier <NUL-separated path file> <labels, comma-joined> <title> → prints "<1|2|3> <why>". FAIL CLOSED: anything unreadable = 3.
# 3: empty list, MONEY set and not 0, label needs-jon-approval, [billing] title, a WORKER_RE path (case-insensitive), a PROTECTED_RE
#    path, a money path (money_paths: MONEY_RE + non-ASCII, minus the #858 shape), a TIER3_EXTRA_RE path (case-insensitive), or the gate
#    library missing / without its functions / returning an error.
# 1: every path matches TIER1_RE. 2: anything else.
review_tier(){
  local f=$1 l=${2-} t=${3-} hit rc
  [ -s "$f" ] || { echo "3 no changed-file list"; return 0; }
  { [ -z "${MONEY:-}" ] || [ "$MONEY" = 0 ]; } || { echo "3 MONEY=$MONEY"; return 0; }
  printf '%s' "$l" | grep -qi needs-jon-approval && { echo "3 label needs-jon-approval"; return 0; }
  printf '%s' "$t" | grep -qi '\[billing\]' && { echo "3 [billing] title"; return 0; }
  hit=$(LC_ALL=C grep -azEi "$WORKER_RE" "$f" | tr '\0' '\n' | head -1); [ -n "$hit" ] && { echo "3 worker: $hit"; return 0; }
  [ -n "$SM_GATE_LIB" ] && [ -f "$SM_GATE_LIB" ] || { echo "3 gate library $SM_GATE_LIB missing"; return 0; }
  hit=$( OR4_LIB=1; . "$SM_GATE_LIB" >/dev/null 2>&1; declare -F protected_match money_paths >/dev/null || exit 3
         o=$(protected_match <"$f"); r=$?; [ $r -le 1 ] || exit 3; [ -n "$o" ] && { echo "protected: ${o%%$'\n'*}"; exit 0; }
         o=$(money_paths <"$f"); r=$?; [ $r -le 1 ] || exit 3; [ -n "$o" ] && { echo "money: ${o%%$'\n'*}"; exit 0; }
         exit 0 ); rc=$?
  [ $rc = 0 ] || { echo "3 gate library error (rc $rc)"; return 0; }
  [ -n "$hit" ] && { echo "3 $hit"; return 0; }
  hit=$(LC_ALL=C grep -azEi "$TIER3_EXTRA_RE" "$f" | tr '\0' '\n' | head -1); [ -n "$hit" ] && { echo "3 access-control/CI definition: $hit"; return 0; }
  hit=$(LC_ALL=C grep -azEv "$TIER1_RE" "$f" | tr '\0' '\n' | head -1)
  if [ -n "$hit" ]; then echo "2 not docs/CSS/tests-only: $hit"; else echo "1 docs/CSS/tests-only"; fi; }
# MODELS receipt: exactly ONE counted line (after CR/FF/VT → newline, case-insensitive, any non-letter prefix: "models" then a colon)
# and it is exactly "MODELS: reviewer <family> author <family> run <id>" (raw bytes, no CR). Reviewer families: fable sonnet opus.
MODELS_COUNT_RE='^[^[:alpha:]]*models[^[:alnum:]]*:'
MODELS_STRICT_RE='^MODELS: reviewer (fable|sonnet|opus|haiku) author (fable|sonnet|opus|haiku) run [A-Za-z0-9][A-Za-z0-9._:/-]{3,79}$'
# models_of <file> → prints "<reviewer> <author> <run>"; rc 0 ok, 1 no counted line, 2 more than one / malformed
models_of(){ local n m; n=$(tr '\r\f\v' '\n\n\n' <"$1" 2>/dev/null | LC_ALL=C grep -aciE "$MODELS_COUNT_RE"); n=${n:-0}
  [ "$n" = 0 ] && return 1; [ "$n" = 1 ] || return 2
  m=$(LC_ALL=C grep -aE "$MODELS_STRICT_RE" "$1"); [ -n "$m" ] && [ "$(printf '%s\n' "$m" | wc -l)" = 1 ] || return 2
  awk '{print $3, $5, $7}' <<<"$m"; }
# receipts_check <now epoch> <tier> <review-1> [<review-2>] → prints why; rc 0 ok, 20 too few review files for the tier, 21 receipts refused.
# Count: tier 1 and 2 need one file (the R-T loosening), tier 3 (and any other value) two. Receipts are REQUIRED when now >= GATE_RECEIPTS_FROM,
# when only one file is given, or when any given file has a counted MODELS line; then every file needs a valid line, the reviewer is
# fable|sonnet|opus (never haiku) and not the author's family, and two files name the same author, two different reviewer families and two
# different run ids. A malformed or repeated MODELS line always refuses. Not required = two legacy files before GATE_RECEIPTS_FROM, no MODELS line.
# v2.6 (R-T v2): <tier> is 1, 2, 3P or 3M (anything else counts as 3M). When receipts are required, one file must name `reviewer fable`
# on 3M (always), 3P (unless the author family is fable) and on any tier when RT_FABLE_TRIGGER is set and not 0 (rc 21 otherwise).
receipts_check(){
  local now=$1 tier=$2 r1=$3 r2=${4:-} need=0 f m rc bad=0 from rv au rn a1="" v1="" n1="" fab=0 freq=""
  if [ -z "$r2" ] && [ "$tier" != 1 ] && [ "$tier" != 2 ]; then echo "tier $tier needs TWO review files (R-T); got one"; return 20; fi
  from=0; [ -n "$GATE_RECEIPTS_FROM" ] && { from=$(date -u -d "$GATE_RECEIPTS_FROM" +%s 2>/dev/null) || from=0; }   # unparsable/empty: 0 (fail closed)
  [[ "$from" =~ ^[0-9]+$ ]] || from=0
  [[ "$now" =~ ^[0-9]+$ ]] || now=9999999999
  { [ "$now" -ge "$from" ] || [ -z "$r2" ]; } && need=1
  for f in "$r1" ${r2:+"$r2"}; do models_of "$f" >/dev/null; rc=$?
    [ $rc = 2 ] && { echo "$f: more than one MODELS line, or it is not exactly 'MODELS: reviewer <family> author <family> run <id>'"; bad=1; }
    [ $rc = 1 ] || need=1; done
  [ $bad = 0 ] || return 21
  [ $need = 1 ] || { echo "receipts not required: two review files without MODELS lines before GATE_RECEIPTS_FROM $GATE_RECEIPTS_FROM"; return 0; }
  for f in "$r1" ${r2:+"$r2"}; do m=$(models_of "$f") || { echo "$f: no MODELS receipt line (required: $([ -z "$r2" ] && echo "one review file" || echo "from $GATE_RECEIPTS_FROM"))"; bad=1; continue; }
    read -r rv au rn <<<"$m"; [ "$rv" = fable ] && fab=1
    [ "$rv" = haiku ] && { echo "$f: reviewer family haiku never counts (R-7)"; bad=1; }
    [ "$rv" = "$au" ] && { echo "$f: reviewer family $rv is the author's family (R-7)"; bad=1; }
    if [ -z "$v1" ]; then a1=$au; v1=$rv; n1=$rn
    else [ "$au" = "$a1" ] || { echo "the two files name different author families ($a1, $au)"; bad=1; }
      [ "$rv" = "$v1" ] && { echo "the two files have the same reviewer family ($rv): two families needed"; bad=1; }
      [ "$rn" = "$n1" ] && { echo "the two files have the same run id ($rn)"; bad=1; }; fi; done
  case $tier in 1|2) ;; 3P) [ "$a1" = fable ] || freq="tier 3P: protected, Fable included (R-T v2)";; *) freq="tier ${tier:-?} = 3M: money/gate/CI/rules (R-T v2, Jon L10)";; esac
  { [ -z "${RT_FABLE_TRIGGER:-}" ] || [ "$RT_FABLE_TRIGGER" = 0 ]; } || freq=${freq:-"risk trigger (fable-trigger label / FABLE_TRIGGER, R-T v2 RT-4)"}
  [ -n "$freq" ] && [ $fab = 0 ] && { echo "Fable review required ($freq): no review file has 'MODELS: reviewer fable'$([ "$a1" = fable ] && echo "; the author is Fable, so re-author with opus or sonnet (R-7)")"; bad=1; }
  [ $bad = 0 ] || return 21
  echo "receipts ok: reviewer(s) $v1${r2:+ + $rv}, author $a1; Fable $([ -n "$freq" ] && echo "required ($freq)" || echo "not required")"; return 0; }
if [ "${SM_LIB:-0}" = 1 ]; then
  return 0 2>/dev/null
  echo "SM_LIB set: library mode, NOT a merge" >&2; exit 2
fi

R=JDC000000/stem-loops
DEPLOY_WORKFLOW=.github/workflows/deploy.yml   # v2.3.1: its check-runs (CI green gate, Deploy Web/Worker, Ruleset drift warning) never make main red
usage(){ echo "usage: SESSION_TAG=23A|23B|23C $0 <pr> <reviewed_sha_full> <review-1.md> [<review-2.md>]   (v2.5: one file for review tier 1/2, two for tier 3)"; echo "       SESSION_TAG=23A|23B|23C $0 ack <comment-id>…"; exit 2; }
[[ "${SESSION_TAG:-}" =~ ^[0-9]{2}[ABC]$ ]] || { echo "SESSION_TAG must look like 23A, 23B or 23C"; usage; }
ME=$SESSION_TAG; SIDE=${ME: -1}
BASE=${BASE:-/home/claude/s23}; L=$BASE/git-net.lock; C=/home/claude/stem-loops; GATE=$BASE/or4-merge.sh; JR=${JON_ROW:-95}
TMP=$(mktemp -d) || exit 2
trap 'rm -rf "$TMP"' EXIT   # replaced by cleanup() below, which also removes $TMP
cp "$0" "$TMP/self.sh" 2>/dev/null || :   # v2.0: the background watch runs this copy (the clone is checked out before the merge)
log(){ echo "[$(date -u +%T)] $*"; }
now(){ date -u +%s; }
epoch(){ date -u -d "$1" +%s 2>/dev/null; }
g(){ local o i; for i in 1 2 3 4 5; do o=$(gh api "$@" 2>"$TMP/g.err") && { printf '%s' "$o"; return 0; }; grep -qE 'HTTP 5[0-9][0-9]|No server|timeout' "$TMP/g.err" || { cat "$TMP/g.err" >&2; return 1; }; sleep 15; done; return 1; }
# v2.3 R1 (fable B2): queue mode only with a merge_queue rule in the v3/main ruleset; read once per run; rc 0 ok, 2 none, 11 unreadable
mq_rule(){ local mq; mq=$(g repos/$R/rules/branches/v3/main --jq 'any(.[]; .type=="merge_queue")' 2>/dev/null) || mq=""
  [ -n "$mq" ] || { log "MERGE_MODE=queue refused: v3/main ruleset unreadable (fail closed)"; return 11; }
  [ "$mq" = true ] || { log "MERGE_MODE=queue refused: the v3/main ruleset has no merge_queue rule (R2 needs R1 in force); use MERGE_MODE=rest"; return 2; }
  log "v3/main ruleset has a merge_queue rule (MERGE_MODE=queue)"; return 0; }
# the last two pages of #414 (v2.7: our logins' comments only) into $TMP/pa.json $TMP/pb.json; pages are ~300 KB: always files, never argv (E2BIG, handover R2)
PAGES_OK=0   # v2.2.1: 1 only inside one queue poll (queue_check), so its NOTE and MAINCI reads share one read of #414
# v2.7: only comments by AUTHORS_414; an entry without a string user.login is an error, never "someone else's" (it could be a live CLAIM)
OWN_JQ='if type != "array" then error("not a list") else . end
  | map(if (try .user.login catch null | type) != "string" then error("comment without an author") else . end | select(.user.login | IN($ok[])))'
page414(){ g "repos/$R/issues/414/comments?per_page=100&page=$1" > "$TMP/raw414.json" && jq -e --argjson ok "$AUTHORS_414" "$OWN_JQ" "$TMP/raw414.json"; }
pages(){ local n pg k=2; [ "$PAGES_OK" = 1 ] && return 0; n=$(g repos/$R/issues/414 --jq .comments) || return 1; [[ "$n" =~ ^[0-9]+$ ]] || return 1
  pg=$(( (n+99)/100 )); [ "$pg" -lt 1 ] && pg=1
  echo '[]' > "$TMP/pa.json"; [ "$pg" -gt 1 ] && { page414 $((pg-1)) > "$TMP/pa.json" || return 1; }
  page414 "$pg" > "$TMP/pb.json" || return 1
  pg=$((pg-2))   # v2.7: the next page back, read only while other logins' comments leave fewer than 100 of ours
  while [ "$pg" -ge 1 ]; do n=$(jq -s 'add|length' "$TMP/pa.json" "$TMP/pb.json") && [[ "$n" =~ ^[0-9]+$ ]] || return 1
    [ "$n" -ge 100 ] && break
    k=$((k+1)); [ "$k" -gt "$PAGES_414_MAX" ] && { log "#414: too few comments by $AUTHORS_414 in the last $PAGES_414_MAX pages" >&2; return 1; }
    page414 "$pg" > "$TMP/pc.json" && jq -s 'add' "$TMP/pc.json" "$TMP/pa.json" > "$TMP/pd.json" && mv "$TMP/pd.json" "$TMP/pa.json" || return 1
    pg=$((pg-1)); done
  return 0; }
# every comment of the window, oldest first, as "created_at|first line" (CR stripped)
firstlines(){ pages || return 1
  jq -rs '(.[0]+.[1])[]|"\(.created_at)|\((.body//"")|gsub("\r";"")|split("\n")[0])"' "$TMP/pa.json" "$TMP/pb.json"; }
# protocol lines (CLAIM/RELEASE/DEPLOY) only
recent(){ local f; f=$(firstlines) || return 1; grep -E '^[^|]*\|(CLAIM|RELEASE|DEPLOY) ' <<<"$f"; return 0; }
# post a #414 line once; on an ambiguous error, read back before retrying (no double CLAIM/RELEASE/ACK)
# v2.7: the posting login must be in AUTHORS_414, else no session would read the line (no retry: it is already on #414)
post414(){ local body=$1 i who; for i in 1 2 3; do who=$(gh api -X POST repos/$R/issues/414/comments -f body="$body" --jq '.user.login' 2>"$TMP/p.err") && {
    jq -ne --arg l "$who" --argjson ok "$AUTHORS_414" '$l|IN($ok[])' >/dev/null && return 0
    log "posted on #414 as '$who', not a login of $AUTHORS_414: the line counts for no session, delete it by hand" >&2; return 1; }
  sleep 10; firstlines 2>/dev/null | cut -d'|' -f2- | grep -qxF -- "$body" && return 0; done; cat "$TMP/p.err" >&2; return 1; }
# v2.1 required checks: the contexts of the v3/main ruleset's required_status_checks (REST rules/branches/v3/main), plus "Browser journeys
# (real Chromium)" always; if the ruleset is unreadable or lists none, this named fallback list (= the ruleset on 2026-11-30).
REQ_FALLBACK=("Lint" "Tests" "Types drift check" "Fixture pipeline (stub)" "RLS gate (SL-B26 #1)" "Web build" "Browser journeys (real Chromium)"
  "Worker tests (PG 17 = production parity)" "Migrations on a Supabase-like Postgres (PG 16)" "Migrations on a Supabase-like Postgres (PG 17)")
req_checks(){ local r; [ -s "$TMP/req.json" ] && return 0
  r=$(g repos/$R/rules/branches/v3/main --jq '.[]|select(.type=="required_status_checks")|.parameters.required_status_checks[].context' 2>/dev/null) || r=""
  if [ -z "$r" ]; then r=$(printf '%s\n' "${REQ_FALLBACK[@]}"); fi
  printf '%s\nBrowser journeys (real Chromium)\n' "$r" | grep -v '^$' | jq -R . | jq -sc 'unique' > "$TMP/req.json"; }
runs_of(){ # $1 sha → $TMP/cr.json = every check-run of the commit (per_page=100, all pages); rc 1 on a read error
  local p=1 n; rm -f "$TMP"/crp.*.json
  while :; do g "repos/$R/commits/$1/check-runs?per_page=100&page=$p" --jq '.check_runs' > "$TMP/crp.$p.json" || return 1
    n=$(jq 'length' "$TMP/crp.$p.json") || return 1; [ "$n" -lt 100 ] && break; p=$((p+1)); [ "$p" -gt 20 ] && return 1; done
  if [ "$p" = 1 ]; then cp "$TMP/crp.1.json" "$TMP/cr.json"; else jq -s 'add' "$TMP"/crp.*.json > "$TMP/cr.json"; fi
  # v2.3.1: the check-suite ids of the commit's DEPLOY_WORKFLOW runs (REST actions/runs?head_sha, all pages) → $TMP/dep.json; read AFTER
  # the check-runs, so every deploy check-run read above already has its workflow run; rc 1 on a read error (→ "unknown read-error")
  p=1; rm -f "$TMP"/wrp.*.json
  while :; do g "repos/$R/actions/runs?head_sha=$1&per_page=100&page=$p" --jq '.workflow_runs' > "$TMP/wrp.$p.json" || return 1
    n=$(jq 'length' "$TMP/wrp.$p.json") || return 1; [ "$n" -lt 100 ] && break; p=$((p+1)); [ "$p" -gt 20 ] && return 1; done
  jq -s --arg wf "$DEPLOY_WORKFLOW" '[add[]|select((.path//"")==$wf or ((.path//"")|startswith($wf+"@")))|.check_suite_id]' \
    "$TMP"/wrp.*.json > "$TMP/dep.json" || return 1
  jq -s 'add' "$TMP"/wrp.*.json > "$TMP/wr.json" || return 1; }   # v2.4: every workflow run of the commit (prov_once)
ci_once(){ # ONE read, no wait → "green N" (≥10 runs, none running, every required check present by name with conclusion success, no
  # failing run) | "red <conclusions>" (complete: none running, ≥10 runs, every required name present) | "red-partial <conclusions>"
  # (a completed failing run while CI is not complete) | "pending N [missing:…]" | "unknown read-error"
  # v2.3.1: check-runs of DEPLOY_WORKFLOW runs (by check_suite.id) are not CI and are dropped; then ONE run per name: the latest by
  # completed_at (a run still in progress counts as the latest; on a tie a non-success wins). The ≥10 floor counts what is left.
  # v2.4 (#885 residue, FAIL CLOSED): a null check_suite_id in the deploy list is never a deploy suite (v2.3.1 dropped every
  # suite-less check-run with it). When the list had a null AND a check-run has no check_suite.id: any failing (non-deploy) check-run,
  # whatever its name's latest run says → "red-partial deploy-suite-null <conclusions>"; none failing → "pending N deploy-suite-null"
  # (never green: the suite-less runs v2.3.1 dropped could otherwise supersede a failure, fill a missing name or the ≥10 floor).
  local o; req_checks && runs_of "$1" || { echo "unknown read-error"; return; }
  o=$(jq -r --slurpfile req "$TMP/req.json" --slurpfile dep "$TMP/dep.json" '$req[0] as $q | ($dep[0]|map(select(. != null))) as $d
    | (($dep[0]|any(. == null)) and any(.[]; (.check_suite.id // null) == null)) as $dsn
    | [.[]|select((.check_suite.id // null) as $s | $d|index([$s])|not)]
    | ([.[]|select(.status=="completed" and .conclusion!="success" and .conclusion!="skipped" and .conclusion!="neutral")]) as $rawbad
    | group_by(.name) | map(sort_by([(.completed_at // "~"), (if .conclusion=="success" then 0 else 1 end)])|last)
    | [.[]|{n:.name,s:.status,c:(.conclusion//"none")}] as $r
    | ([$r[]|select(.s=="completed" and .c!="success" and .c!="skipped" and .c!="neutral")]) as $bad
    | ([$r[]|select(.s!="completed")]|length) as $run
    | ($q - [$r[]|select(.s=="completed" and .c=="success")|.n]) as $miss
    | ($q - [$r[]|select(.s=="completed")|.n]) as $absent
    | (($r|length)>=10 and $run==0 and ($absent|length)==0) as $complete
    | if $dsn and ($rawbad|length)>0 then "red-partial deploy-suite-null " + ([$rawbad[]|.conclusion // "none"]|unique|join(","))
      elif ($bad|length)>0 then (if $complete then "red " else "red-partial " end) + ([$r[]|select(.s=="completed")|.c]|unique|join(","))
      elif $dsn then "pending \($r|length) deploy-suite-null"
      elif ($r|length)<10 or $run>0 or ($miss|length)>0 then "pending \($r|length)" + (if ($miss|length)>0 then " missing:" + ($miss|join(";")|gsub(" ";"_")) else "" end)
      else "green \($r|length)" end' "$TMP/cr.json") && [ -n "$o" ] || o="unknown read-error"
  echo "$o"; }
# v2.4: provenance of each REQUIRED check of a v3/main sha (see the v2.4 header). Reads $TMP/cr.json, $TMP/wr.json, $TMP/req.json
# written by ci_once's read of the same sha → "ok" | "hold <why>" | "block <why>" (why: no spaces); anything else = read error.
PROV_WF=.github/workflows/ci.yml   # the expected producer of every required check (event push, branch v3/main)
prov_once(){
  jq -rn --arg sha "$1" --arg wf "$PROV_WF" --slurpfile q "$TMP/req.json" --slurpfile wr "$TMP/wr.json" --slurpfile cr "$TMP/cr.json" '
    ([$wr[0][]|select(type=="object" and .path==$wf and .event=="push" and .head_branch=="v3/main" and .head_sha==$sha)]
      | sort_by([(.created_at // ""), (.id // 0)]) | last) as $run
    | if $run == null then "hold no-ci.yml-push-run-for-sha"
      elif $run.status != "completed" then "hold ci.yml-run-\($run.status // "none")"
      else ([$cr[0][]|select($run.check_suite_id != null and (.check_suite.id // null) == $run.check_suite_id)]) as $jobs
      | if ($jobs|length) == 0 then "hold ci.yml-run-has-no-jobs"
        else [$q[0][] as $n | [$jobs[]|select(.name == $n)]
               | sort_by([(.id // 0), (if .status == "completed" and .conclusion == "success" then 0 else 1 end)]) | last
               | {n: $n, s: (if . == null then "missing" else .status end), c: (if . == null then "none" else (.conclusion // "none") end)}] as $r
        | ([$r[]|select(.s == "completed" and .c != "success")]) as $bad
        | ([$r[]|select(.s != "completed")]) as $wait
        | if ($bad|length) > 0 then "block prov:" + ([$bad[]|"\(.n)=\(.c)"]|join(";")|gsub(" ";"_"))
          elif ($wait|length) > 0 then "hold prov:" + ([$wait[]|"\(.n)=\(.s)"]|join(";")|gsub(" ";"_"))
          else "ok" end end end' 2>/dev/null; }
ci_main(){ # v2.4: $1 = a v3/main sha → ci_once, tightened by prov_once (ci_once red/unknown wins; BLOCK → red, HOLD → pending)
  local o p; o=$(ci_once "$1")
  case "$o" in unknown*|"red "*) echo "$o"; return;; esac
  p=$(prov_once "$1") || p=""
  case "$p" in
    ok) echo "$o";;
    "block "*) if [[ "$o" == green* ]]; then echo "red ${p#block }"; elif [[ "$o" == red-partial* ]]; then echo "$o ${p#block }"; else echo "red-partial ${p#block }"; fi;;
    "hold "*) if [[ "$o" == green* ]]; then echo "pending ${o#green } ${p#hold }"; else echo "$o ${p#hold }"; fi;;
    *) if [[ "$o" == red-partial* ]]; then echo "$o prov-read-error"; else echo "unknown read-error"; fi;;   # red-partial stays RED
  esac; }
cistate(){ # → "green N" | "red …" | "red-partial …" | "unknown …"  (waits up to CI_WATCH_SECS for CI to be complete)
  # v2.4: $2 = main → each read is ci_main (provenance); PR CI (no $2) stays ci_once
  local S=$1 f=ci_once o i; [ "${2:-}" = main ] && f=ci_main
  for i in $(seq 1 $(( CI_WATCH_SECS / 20 ))); do o=$($f "$S"); [[ "$o" == green* || "$o" == "red "* ]] && break; sleep 20; done
  o=$($f "$S"); case "$o" in pending*) o="unknown ${o#pending }";; esac
  echo "$o"; }
# ---- v2.0 main-CI gate helpers ----
main_head(){ local s; s=$(g repos/$R/git/ref/heads/v3/main --jq .object.sha) && [[ "$s" =~ ^[0-9a-f]{40}$ ]] && echo "$s"; }
# MAINCI records, oldest first, as "epoch sha STATE": #414 first lines "MAINCI <tag> <sha40> green|RED|unknown …" + $BASE/mainci.log
mainci_records(){ local f ca ln; f=$(firstlines) || return 1
  { grep -E '^[^|]*\|MAINCI [^ ]+ [0-9a-f]{40} (green|RED|unknown)( |$)' <<<"$f" | while IFS='|' read -r ca ln; do
      echo "$(epoch "$ca") $(awk '{print $3, $4}' <<<"$ln")"; done
    [ -f "$BASE/mainci.log" ] && grep -E '^[0-9]+ [0-9a-f]{40} (green|RED|unknown)( |$)' "$BASE/mainci.log" | awk '{print $1, $2, $3}'
  } | sort -s -n -k1,1; return 0; }
main_red(){ # $1 v3/main head, $2 its ci_main state (v2.4) → rc 0 RED (prints why), 1 not red, 2 #414 unreadable
  local mh=$1 st=$2 recs last lr
  [[ "$st" == red* ]] && { echo "v3/main ${mh:0:7} CI $st (GitHub check-runs)"; return 0; }
  recs=$(mainci_records) || return 2
  last=$(awk -v s="$mh" '$2==s' <<<"$recs" | tail -1)
  [ "$(awk '{print $3}' <<<"$last")" = RED ] && { echo "MAINCI record: v3/main ${mh:0:7} RED"; return 0; }
  lr=$(tail -1 <<<"$recs")
  if [ "$(awk '{print $3}' <<<"$lr")" = RED ] && [[ "$st" != green* ]]; then
    echo "MAINCI record: $(awk '{print substr($2,1,7)}' <<<"$lr") RED and v3/main ${mh:0:7} is not green yet ($st)"; return 0; fi
  return 1; }
watch_main(){ # $1 sha → waits for its CI, records it locally and on #414; rc 0 green, 9 RED, 10 unknown, 11 post failed
  local s=$1 r st det; r=$(cistate "$s" main); case "$r" in green*) st=green;; red*) st=RED;; *) st=unknown;; esac; det=${r#* }
  mkdir -p "$BASE"; echo "$(now) $s $st $det" >> "$BASE/mainci.log"
  log "main CI on ${s:0:7}: $r"
  [ "$st" = RED ] && log "MAIN RED — stop all merges (M-5); re-run once only a job that failed on a GitHub/runner error, then: $0 watch $s"
  if ! post414 "MAINCI $ME $s $st $det"; then log "MAINCI post failed — post by hand on #414: MAINCI $ME $s $st $det"; [ "$st" = RED ] && return 9; return 11; fi
  case "$st" in green) return 0;; RED) return 9;; *) return 10;; esac; }
NEWH=""
upd(){ # $1 head → update-branch; sets NEWH; rc 1 if the head did not move or is still behind v3/main
  local H=$1 H2 B i; g -X PUT repos/$R/pulls/$P/update-branch --jq .message || log "update-branch errored; re-reading"
  H2=$H; for i in $(seq 1 30); do sleep 6; H2=$(g repos/$R/pulls/$P --jq .head.sha) || continue; [ "$H2" != "$H" ] && break; done
  B=$(g repos/$R/compare/v3/main...$H2 --jq .behind_by); { [ "$H2" != "$H" ] && [ "$B" = 0 ]; } || return 1
  NEWH=$H2; log "new head ${H2:0:7}"; sleep 20; return 0; }

# ---- watch subcommand (v2.0) ----
if [ "${1:-}" = watch ]; then
  { [ $# -eq 2 ] && [[ "$2" =~ ^[0-9a-f]{40}$ ]]; } || { echo "usage: SESSION_TAG=23A|23B|23C $0 watch <full 40-hex sha>"; rm -rf "$TMP"; exit 2; }
  watch_main "$2"; rc=$?; rm -rf "$TMP"; exit $rc
fi

# ---- prepare subcommand (v2.0): no claim, no #414 read or post, no un-draft, no gate ----
if [ "${1:-}" = prepare ]; then
  { [ $# -eq 3 ] && [[ "$2" =~ ^[0-9]+$ ]] && [[ "$3" =~ ^[0-9a-f]{40}$ ]]; } || { echo "usage: SESSION_TAG=23A|23B|23C $0 prepare <pr> <reviewed_sha_full>"; rm -rf "$TMP"; exit 2; }
  P=$2; RS=$3
  PM=${MERGE_MODE-$DEFAULT_MERGE_MODE}; [[ "$PM" =~ ^(rest|queue)$ ]] || { echo "MERGE_MODE must be rest or queue"; rm -rf "$TMP"; exit 2; }   # v2.3
  if [ "$PM" = queue ]; then mq_rule; rc=$?; [ $rc -eq 0 ] || { rm -rf "$TMP"; exit $rc; }; fi   # v2.3 R1 (fable B2)
  H=$(g repos/$R/pulls/$P --jq .head.sha) && [[ "$H" =~ ^[0-9a-f]{40}$ ]] || { log "#$P unreadable"; rm -rf "$TMP"; exit 11; }
  if [ "$H" != "$RS" ]; then st=$(g repos/$R/compare/$RS...$H --jq .status) || { log "compare unreadable"; rm -rf "$TMP"; exit 11; }
    [ "$st" = ahead ] || { log "PR head ${H:0:7} is not the reviewed sha ${RS:0:7} or a descendant of it (compare: $st); nothing done"; rm -rf "$TMP"; exit 5; }; fi
  if [ "$PM" = queue ]; then log "prepare #$P head ${H:0:7} (MERGE_MODE=queue: no behind check, no update-branch; R2)"   # v2.3 R2
  else
  B=$(g repos/$R/compare/v3/main...$H --jq .behind_by) || { log "compare unreadable"; rm -rf "$TMP"; exit 11; }
  log "prepare #$P head ${H:0:7} behind=$B"
  if [ "$B" != 0 ]; then upd "$H" || { log "update-branch failed"; rm -rf "$TMP"; exit 5; }; H=$NEWH; fi
  fi
  r=$(cistate "$H"); log "PR CI $r"; [[ "$r" == green* ]] || { rm -rf "$TMP"; exit 6; }
  log "PREPARED #$P head $H (PR CI green). Merge (short claim): SESSION_TAG=$ME $0 $P $RS <review-1.md> [<review-2.md>]"
  rm -rf "$TMP"; exit 0
fi

# ---- ack subcommand ----
if [ "${1:-}" = ack ]; then
  shift; [ $# -ge 1 ] || usage
  ids=(); for x in "$@"; do [[ "$x" =~ ^[0-9]+$ ]] || { echo "comment id must be numeric: $x"; exit 2; }; ids+=("$x"); done
  # every id must be a comment of the two-page window whose first line starts with NOTE/PROTOCOL/QUEUE (same match as the guard)
  pages || { log "cannot read #414"; rm -rf "$TMP"; exit 11; }
  noteids=$(jq -rs '(.[0]+.[1])[] | select(((.body//"")|gsub("\r";"")|split("\n")[0]|sub("^[\\s*_>#`~|-]+";""))
      |test("^(NOTE|PROTOCOL|QUEUE)\\b";"i")) | .id' "$TMP/pa.json" "$TMP/pb.json") || { log "cannot read #414"; rm -rf "$TMP"; exit 11; }
  for x in "${ids[@]}"; do grep -qxF -- "$x" <<<"$noteids" || { echo "#414 comment $x is not a NOTE/PROTOCOL/QUEUE comment of the last two pages; nothing posted"; rm -rf "$TMP"; exit 2; }; done
  line="ACK $ME $(printf '%s\n' "${ids[@]}" | awk '!s[$0]++' | paste -sd,)"
  post414 "$line" || { log "ACK post failed"; rm -rf "$TMP"; exit 11; }
  log "posted: $line"; rm -rf "$TMP"; exit 0
fi

{ [ $# -eq 3 ] || [ $# -eq 4 ]; } || usage   # v2.5: the second review file is optional (review tier 1/2 only; checked below)
P=$1; RS=$2
[[ "$P" =~ ^[0-9]+$ ]] || { echo "pr must be numeric"; exit 2; }
RV2=""; RV1=$(realpath -e "$3") && { [ $# -eq 3 ] || RV2=$(realpath -e "$4"); } || { echo "review file missing"; exit 2; }
[ "$RV1" != "$RV2" ] || { echo "two different review files are required (A1)"; exit 2; }
[[ "$RS" =~ ^[0-9a-f]{40}$ ]] || { echo "reviewed sha must be the full 40-hex SHA"; exit 2; }
[ -z "${BLOCKER:-}" ] || [[ "$BLOCKER" =~ ^[0-9]+$ ]] || { echo "BLOCKER must be an issue number"; exit 2; }
[ -z "${REDFIX:-}" ] || [[ "$REDFIX" =~ ^[0-9a-f]{40}$ ]] || { echo "REDFIX must be the full 40-hex sha of the red v3/main head"; exit 2; }
[ -z "${BASE_WAIT_SECS:-}" ] || [[ "$BASE_WAIT_SECS" =~ ^[0-9]+$ ]] || { echo "BASE_WAIT_SECS must be a number of seconds"; exit 2; }
[[ "${MAINCI_WATCH:-bg}" =~ ^(bg|fg)$ ]] || { echo "MAINCI_WATCH must be bg or fg"; exit 2; }
MM=${MERGE_MODE-$DEFAULT_MERGE_MODE}; [[ "$MM" =~ ^(rest|queue)$ ]] || { echo "MERGE_MODE must be rest or queue"; exit 2; }
QW=${QUEUE_WAIT_SECS:-2700}; [[ "$QW" =~ ^(0|[1-9][0-9]{0,5})$ ]] || { echo "QUEUE_WAIT_SECS must be a number of seconds"; exit 2; }
if [ "$MM" = queue ]; then mq_rule || exit $?; fi   # v2.3 R1 (fable B2): before any claim, waiver or ccr/auto_merge
CUT=""; if [ -n "${ACK_SINCE:-}" ]; then CUT=$(date -u -d "$ACK_SINCE" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || { echo "ACK_SINCE is not a date: $ACK_SINCE"; exit 2; }; fi
mkdir -p "$BASE/reviews"; touch "$L"

# unread NOTE/PROTOCOL/QUEUE comments → "id<TAB>first line"; rc 1 none, 0 some, 2 #414 unreadable
unread(){ local acked cand; pages || return 2
  acked=$(jq -rs --arg me "$ME" '(.[0]+.[1])[]|(.body//"")|gsub("\r";"")|split("\n")[]
      |capture("^ACK (?<t>[^ ]+) (?<ids>[0-9]+(,[0-9]+)*)\\s*$")?|select(.t==$me)|.ids|split(",")[]' "$TMP/pa.json" "$TMP/pb.json") || return 2
  cand=$(jq -rs --arg me "$ME" --arg cut "$CUT" '(.[0]+.[1]) as $all | ($all|map(.created_at)|min) as $start
      | $all[] | select(.created_at >= (if $cut=="" then $start else $cut end))
      | ((.body//"")|gsub("\r";"")|split("\n")[0]) as $l | ($l|sub("^[\\s*_>#`~|-]+";"")) as $s
      | select($s|test("^(NOTE|PROTOCOL|QUEUE)\\b";"i"))
      | select((($s|split(" ")|map(select(.!=""))|.[1]) // "") != $me)   # own note only if token 2 is exactly our tag
      | "\(.id)\t\($l)"' "$TMP/pa.json" "$TMP/pb.json") || return 2
  cand=$(awk -F'\t' 'NR==FNR{if($0!="")a[$0]=1;next} $1!="" && !($1 in a)' <(printf '%s\n' "$acked") <(printf '%s\n' "$cand"))
  [ -n "$cand" ] || return 1; printf '%s\n' "$cand"; return 0; }

expiry(){ # $1 created_at, $2 line → epoch the line expires
  local ca=$1 ln=$2 u c0 e; c0=$(epoch "$ca") || { echo 9999999999; return; }
  u=$(grep -oE 'until [^ ]+' <<<"$ln" | head -1 | cut -d' ' -f2)
  if [ -z "$u" ]; then echo $((c0+CLAIM_SECS)); return; fi
  if [[ "$u" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]]; then e=$(epoch "$u") && { echo "$e"; return; }; fi
  if [[ "$u" =~ ^([0-9]{2}:[0-9]{2})(:[0-9]{2})?Z$ ]]; then e=$(epoch "${ca%%T*}T${BASH_REMATCH[1]}:00Z") && { [ "$e" -lt "$c0" ] && e=$((e+86400)); echo "$e"; return; }; fi
  echo $((c0+7200)); }
other_live(){ # prints the first live CLAIM/DEPLOY of another session, if any
  local lines ca ln who t; lines=$(recent) || return 2; t=$(now)
  local -A rel=() relany=(); local subj
  while IFS= read -r x; do [ -z "$x" ] && continue; ca=${x%%|*}; ln=${x#*|}; who=$(awk '{print $2}' <<<"$ln"); subj=$(awk '{print $3}' <<<"$ln")
    [[ "$ln" == "RELEASE DEPLOY "* ]] && { who=$subj; subj=deploy; }   # Jon's form: "RELEASE DEPLOY Jon <sha> …"
    [[ "$who" =~ ^([0-9]{2}[ABC]|Jon)$ ]] || continue   # a RELEASE without a session tag releases nothing
    case "$ln" in RELEASE*) rel["$who $subj"]=$(epoch "$ca"); relany[$who]=$(epoch "$ca");; esac; done <<<"$lines"
  while IFS= read -r x; do [ -z "$x" ] && continue; ca=${x%%|*}; ln=${x#*|}; who=$(awk '{print $2}' <<<"$ln"); subj=$(awk '{print $3}' <<<"$ln")
    [[ "$who" =~ ^([0-9]{2}[ABC]|Jon)$ ]] || { who="?"; subj="?"; }   # untagged lines count as another session's
    case "$ln" in CLAIM*|DEPLOY*) [ "$who" = "$ME" ] && continue
      [[ "$ln" == DEPLOY* ]] && [ "$WORKER" = 0 ] && continue   # v2.3 R4: a posted DEPLOY refuses only a worker-class PR
      # a CLAIM ends with that session's RELEASE of the same subject (#pr); a DEPLOY with any later RELEASE of that session
      if [[ "$ln" == CLAIM* ]]; then [ "${rel["$who $subj"]:-0}" -ge "$(epoch "$ca")" ] && continue
      else [ "${relany[$who]:-0}" -ge "$(epoch "$ca")" ] && continue; fi
      [ "$t" -le "$(expiry "$ca" "$ln")" ] && { echo "$ln"; return 0; };; esac; done <<<"$lines"
  return 1; }
window_bad(){ # $1 start, $2 end (epochs, [start,end)) → prints why the window is not ours to use; rc 0 = refused
  local s0=$1 e0=$2 d day s e w; d=$(date -u -d "@$s0" +%F)
  [ "$s0" -lt "$(epoch $PROTOCOL_VALID_TO)" ] || { echo "$PROTOCOL_ID expired at $PROTOCOL_VALID_TO (renew the CONFIG section by PR)"; return 0; }
  [ "$WORKER" = 0 ] && return 1   # v2.3 R4: DEPLOY slots refuse only a worker-class PR (unclassified = worker)
  for day in "$(date -u -d "$d -1 day" +%F)" "$d" "$(date -u -d "$d +1 day" +%F)"; do
    for w in "${DEPLOY_SLOTS[@]}"; do set -- $w; s=$(epoch "${day}T$1:00Z"); e=$(epoch "${day}T$2:00Z")
      [ "$s0" -lt "$e" ] && [ "$e0" -gt "$s" ] && { echo "DEPLOY slot ${day}T$1Z–$2Z"; return 0; }; done
  done
  return 1; }
# the freeze covers apps/**, packages/** and root lockfiles (v1.3, audit F-V1 ii): a PR with none of them (e.g. docs/, scripts/) is not frozen
FROZEN_RE='^(apps/|packages/)|^(package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|uv\\.lock|poetry\\.lock|requirements[^/]*\\.txt)$'
frozen(){ local t; t=$(now); [ "$t" -ge "$(epoch $FREEZE_AT)" ] && [ "$t" -lt "$(epoch $FREEZE_END)" ] && [ -z "${BLOCKER:-}" ] && [ "${APPS_FILES:-1}" != 0 ]; }
# shared-file WARNING (never a refusal): names every other open PR that changes a file this PR changes. Unreadable listings are
# reported and skipped; the gate's own overlap/hot-file guard (or4-merge.sh) still runs at DRY_RUN.
shared_warn(){ local mine others n f s
  mine=$(g "repos/$R/pulls/$P/files?per_page=100" --jq '.[].filename' | sort -u) || { log "WARN shared-file check skipped (#$P files unreadable)"; return 0; }
  others=$(g "repos/$R/pulls?state=open&per_page=100" --jq '.[].number') || { log "WARN shared-file check skipped (open PRs unreadable)"; return 0; }
  for n in $others; do [[ "$n" =~ ^[0-9]+$ ]] || continue; [ "$n" = "$P" ] && continue
    f=$(g "repos/$R/pulls/$n/files?per_page=100" --jq '.[].filename' | sort -u) || { log "WARN shared-file check: #$n files unreadable"; continue; }
    s=$(comm -12 <(printf '%s\n' "$mine") <(printf '%s\n' "$f") | grep -v '^$' | paste -sd' ')
    [ -n "$s" ] && log "WARNING: open PR #$n also changes: $s"; done
  return 0; }
protocol_block(){ local t; t=$(now); window_bad "$t" $((t+CLAIM_SECS)) && return 0
  frozen && { echo "apps/**, packages/** + root lockfile freeze since $FREEZE_AT (set BLOCKER=<issue>)"; return 0; }; return 1; }
CLAIMED=0; DONE=0; TAKEN=0; QUEUED=0; HEADMOVED=
# v2.2: disable auto-merge (leave the merge queue); rc 0 = DELETE accepted, or (R1 fable N4) refused on a PR that is already closed/merged
q_off(){ local s; g -X DELETE repos/$R/pulls/$P/ccr/auto_merge >/dev/null && { QUEUED=0; return 0; }
  s=$(g repos/$R/pulls/$P --jq .state) && [ "$s" = closed ] && { QUEUED=0; return 0; }; return 1; }
QNULL_POLLS=3   # v2.2.1: polls before an auto_merge that was never seen non-null counts as a dequeue (R1 fable N1)
# v2.2.1 (R1 fable B1): every poll while enqueued re-checks what v2.1 re-checks right before its PUT merge: DEPLOY slot / protocol
# validity, freeze, unread NOTE/PROTOCOL/QUEUE, another session's live CLAIM/DEPLOY (v2.2.2), v3/main RED (M-5; REDFIX head waived), and our claim (renewed with < 2 min left, never past
# the queue deadline + 60 s, which the enqueue check kept clear of DEPLOY slots). rc 0 ok, else the exit code; QWHY = why.
QWHY=""
queue_check(){ local t w u rc o ne nu
  t=$(now)
  w=$(window_bad "$t" $((t+1))) && { QWHY="protocol while queued: $w"; return 3; }
  frozen && { QWHY="freeze while queued"; return 3; }
  pages || { QWHY="#414 unreadable while queued"; return 11; }
  PAGES_OK=1; u=$(unread); rc=$?
  [ $rc -eq 2 ] && { PAGES_OK=0; QWHY="#414 unreadable while queued"; return 11; }
  [ $rc -eq 0 ] && { PAGES_OK=0; log "UNREAD #414 notes (read them, then: SESSION_TAG=$ME $0 ack <id…>):"; printf '%s\n' "$u" | tr '\t' ' ' | sed 's/^/  /'
    QWHY="unread #414 note while queued"; return 13; }
  o=$(other_live); rc=$?; [ $rc -eq 2 ] && { PAGES_OK=0; QWHY="#414 unreadable while queued"; return 11; }   # v2.2.2 (R2 fable B2)
  [ $rc -eq 0 ] && { PAGES_OK=0; QWHY="another CLAIM/DEPLOY is live while queued: $o"; return 3; }
  QMH=$(main_head) || { PAGES_OK=0; QWHY="v3/main head unreadable while queued"; return 11; }
  o=$(main_red "$QMH" "$(ci_main "$QMH")"); rc=$?; PAGES_OK=0
  [ $rc -eq 2 ] && { QWHY="#414 unreadable while queued"; return 11; }
  if [ $rc -eq 0 ] && [ "${REDFIX:-}" != "$QMH" ]; then log "MAIN RED — stop all merges (M-5): $o"; QWHY="v3/main ${QMH:0:7} RED while queued"; return 15; fi
  if [ "$t" -ge $(( UE - 120 )) ] && [ "$UE" -lt $(( QEND + 60 )) ]; then   # no other live CLAIM/DEPLOY: checked above
    ne=$(( t + CLAIM_SECS )); [ "$ne" -gt $(( QEND + 60 )) ] && ne=$(( QEND + 60 ))
    nu=$(date -u -d "@$ne" +%Y-%m-%dT%H:%M:%SZ)
    post414 "CLAIM $ME #$P until $nu" || { QWHY="claim renewal post failed"; return 11; }
    UE=$ne; U=$nu; log "claim renewed until $nu (queued)"; fi
  return 0; }
cleanup(){ local qf=""; if [ "$QUEUED" = 1 ]; then q_off || { qf="; DELETE ccr/auto_merge FAILED: the PR may still be enqueued, disable auto-merge by hand"; log "DELETE ccr/auto_merge FAILED — disable auto-merge on #$P by hand"; }; fi
  if [ "$CLAIMED" = 1 ] && [ "$DONE" = 0 ]; then
    if [ "$TAKEN" = 1 ]; then post414 "INFO $ME #$P window abandoned (another session's claim is live; this is not a RELEASE)"; else post414 "RELEASE $ME #$P not merged (aborted$qf)"; fi; fi
  rm -rf "$TMP"; }
trap cleanup EXIT
RELFAIL=0
fin(){ DONE=1; if post414 "RELEASE $ME #$P $1"; then log "RELEASE: $1"; else RELFAIL=1; log "RELEASE POST FAILED — post by hand on #414: RELEASE $ME #$P $1"; fi; }
notes_gate(){ # $1 = "pre" (before claim) or "held" (claim held: release first); exits on unread notes / unreadable #414
  local u rc; u=$(unread); rc=$?
  [ $rc -eq 2 ] && { [ "$1" = held ] && fin "not merged (#414 unreadable)"; log "cannot read #414"; exit 11; }
  [ $rc -eq 0 ] && { log "UNREAD #414 notes (read them, then: SESSION_TAG=$ME $0 ack <id…>):"; printf '%s\n' "$u" | tr '\t' ' ' | sed 's/^/  /'
    [ "$1" = held ] && fin "not merged (unread #414 note)"; exit 13; }
  return 0; }

# v2.3 R4: per files page → "<entries><TAB><first worker-class path or empty>"; jq error (→ worker) on anything but a list of objects
# with a string filename, a previous_filename that is a string or absent/null, and a string previous_filename on every "renamed" entry
CLASS_JQ='if type != "array" then error("not a list") else . end
  | map(if type != "object" or (.filename|type) != "string" then error("no filename")
        elif ((.previous_filename|type) as $t | $t != "string" and $t != "null") then error("bad previous_filename")
        elif .status == "renamed" and (.previous_filename|type) != "string" then error("rename without previous_filename")
        else [.filename] + (if .previous_filename == null then [] else [.previous_filename] end) end)
  | "\(length)\t\([.[][]|select(test($re))][0] // "")"'
files_class(){ # $1 = the PR's changed_files the list must add up to (pre-gate read) or empty → prints "0|1 <why>" (1 = worker)
  local p=1 r n hit tot=0; rm -f "$TMP"/fp.*.json
  while :; do
    g "repos/$R/pulls/$P/files?per_page=100&page=$p" > "$TMP/fp.$p.json" || { echo "1 files page $p unreadable"; return; }
    r=$(jq -r --arg re "$WORKER_RE" "$CLASS_JQ" "$TMP/fp.$p.json" 2>/dev/null) && [[ "$r" =~ ^[0-9]+$'\t' ]] || { echo "1 files page $p malformed"; return; }
    n=${r%%$'\t'*}; hit=${r#*$'\t'}; tot=$((tot+n))
    [ -n "$hit" ] && { echo "1 touches $hit"; return; }
    [ "$n" -lt 100 ] && break
    p=$((p+1)); [ "$p" -gt 30 ] && { echo "1 3000+ files listed (the files API lists at most 3000)"; return; }
  done
  [ -z "$1" ] || [ "$tot" = "$1" ] || { echo "1 listed $tot files, the PR has changed_files=$1"; return; }
  echo "0 $tot files, none under apps/worker/ and no root lockfile"; }
WORKER=""; WCLASS="not classified"   # "" (unclassified) counts as worker everywhere
classify(){ # $1 = changed_files (or empty); the class can only go up: once worker, always worker
  local c; c=$(files_class "${1:-}")
  if [ "${c%% *}" != 0 ]; then WORKER=1; WCLASS=${c#* }; elif [ "$WORKER" != 1 ]; then WORKER=0; WCLASS=${c#* }; fi
  if [ "$WORKER" = 0 ]; then log "R4 class: web/docs ($WCLASS): DEPLOY slots and posted DEPLOY lines do not apply"
  else log "R4 class: worker ($WCLASS): DEPLOY slots and posted DEPLOY lines apply"; fi; }
classify
# the freeze listing (v1.3): the same rule as v2.2.2's single per_page=100 read, now on page 1 of the R4 read
APPS_FILES=$(jq -r "if length>=100 then 1 else [.[].filename|select(test(\"$FROZEN_RE\"))]|length end" "$TMP/fp.1.json" 2>/dev/null) || APPS_FILES=1
[[ "$APPS_FILES" =~ ^[0-9]+$ ]] || APPS_FILES=1
# v2.5 review tier (AGENTS.md R-T) from the R4 file list: a worker-class (or unclassified) PR is tier 3 without another read; else every
# filename + previous_filename of the complete listing. The tier only rises (pre-gate re-read). Pre-claim refusals: 20 = tier needs two
# files, 21 = receipts; nothing posted.
# v2.6 (R-T v2): tier 3 has a class, 3M or 3P (tier3_class over the same paths; it only rises P → M). A worker-class PR is classed from its
# listing only when the listing is complete (WCLASS "touches …" and the last page has < 100 entries); otherwise 3M. Title/labels are read
# unless the class is already 3M (a read error = 3M). RT_FABLE_TRIGGER = FABLE_TRIGGER (set, not 0) or a label containing fable-trigger.
TIER=0; TWHY=""; TCLASS=""; TCWHY=""; TLAB=""; TTTL=""; TMETA=0; RT_FABLE_TRIGGER=0; TTRIG=""
list_complete(){ local last n; [[ "$WCLASS" == "touches "* ]] || return 1
  last=$(ls "$TMP" 2>/dev/null | sed -nE 's/^fp\.([0-9]+)\.json$/\1/p' | sort -n | tail -1); [ -n "$last" ] || return 1
  n=$(jq 'length' "$TMP/fp.$last.json" 2>/dev/null) && [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -lt 100 ]; }
tier_now(){ local o c
  jq -j '.[]|.filename,"\u0000",(.previous_filename // empty|.,"\u0000")' "$TMP"/fp.*.json > "$TMP/tierpaths" 2>/dev/null || : > "$TMP/tierpaths"
  if [ "$WORKER" != 0 ]; then o="3 worker class ($WCLASS)"
  else o=$(review_tier "$TMP/tierpaths" "$TLAB" "$TTTL"); fi
  [[ "${o%% *}" =~ ^[123]$ ]] || o="3 tier unreadable"
  [ "${o%% *}" -gt "$TIER" ] && { TIER=${o%% *}; TWHY=${o#* }; }
  if [ "$TIER" = 3 ]; then
    if [ "$WORKER" != 0 ] && ! list_complete; then c="M worker class, file listing incomplete or unclassified ($WCLASS)"
    else c=$(tier3_class "$TMP/tierpaths" "$TTTL"); fi
    [[ "$c" =~ ^[MP]\  ]] || c="M class unreadable"
    if [ "${c%% *}" = M ] && [ "$TCLASS" != M ]; then TCLASS=M; TCWHY=${c#* }; elif [ -z "$TCLASS" ]; then TCLASS=P; TCWHY=${c#* }; fi
  fi; return 0; }
tier_now
if [ "$TCLASS" != M ]; then
  g repos/$R/pulls/$P > "$TMP/prmeta.json" 2>/dev/null && TTTL=$(jq -er '.title|strings' "$TMP/prmeta.json") \
    && TLAB=$(jq -er '[(.labels // [])[]|.name|strings]|join(",")' "$TMP/prmeta.json") && TMETA=1 \
    || { TIER=3; TWHY="PR title/labels unreadable"; TCLASS=M; TCWHY="PR title/labels unreadable"; }
  [ "$TMETA" = 1 ] && tier_now; fi
{ [ -z "${FABLE_TRIGGER:-}" ] || [ "$FABLE_TRIGGER" = 0 ]; } || { RT_FABLE_TRIGGER=1; TTRIG="FABLE_TRIGGER=$FABLE_TRIGGER"; }
printf '%s' "$TLAB" | grep -qi fable-trigger && { RT_FABLE_TRIGGER=1; TTRIG="${TTRIG:+$TTRIG, }label fable-trigger"; }
log "review tier $TIER$TCLASS ($TWHY)${TCLASS:+ class $TCLASS: $TCWHY}; review files: $([ -n "$RV2" ] && echo 2 || echo 1)${TTRIG:+; Fable trigger: $TTRIG}"
RCNOW=$(now)
why=$(receipts_check "$RCNOW" "$TIER$TCLASS" "$RV1" "$RV2"); rc=$?; [ -n "$why" ] && log "$why"
[ $rc = 0 ] || { log "REFUSED (exit $rc): review tier $TIER$TCLASS / receipts (AGENTS.md R-T); nothing posted"; exit $rc; }
shared_warn
notes_gate pre
why=$(protocol_block) && { log "protocol: $why"; exit 3; }
# v2.0 main-CI gate at the claim: re-derived from GitHub (+ MAINCI records) every time; RED refuses, pending/unknown is left to the merge step
# v2.1: REDFIX is only for a fix/revert PR: its title must start with "Revert " or "fix(main-red)"
if [ -n "${REDFIX:-}" ]; then T=$(g repos/$R/pulls/$P --jq .title) || { log "#$P title unreadable"; exit 11; }
  [[ "$T" == "Revert "* || "$T" == "fix(main-red)"* ]] || { log "REDFIX refused: #$P title must start with \"Revert \" or \"fix(main-red)\" (is: $T)"; exit 15; }; fi
MH=$(main_head) || { log "v3/main head unreadable"; exit 11; }
MS=$(ci_main "$MH"); why=$(main_red "$MH" "$MS"); rc=$?
[ $rc -eq 2 ] && { log "cannot read #414"; exit 11; }
if [ $rc -eq 0 ]; then
  if [ "${REDFIX:-}" = "$MH" ]; then log "REDFIX: $why — waived for this fix/revert PR only (M-5)"
  else log "MAIN RED — stop all merges (M-5): $why"; [ -n "${REDFIX:-}" ] && log "REDFIX ${REDFIX:0:7} is not the v3/main head ${MH:0:7}"; exit 15; fi
fi
log "v3/main ${MH:0:7} CI $MS at claim time"
o=$(other_live); rc=$?; [ $rc -eq 2 ] && { log "cannot read #414"; exit 11; }; [ $rc -eq 0 ] && { log "OTHER LIVE: $o"; exit 3; }
U=$(date -u -d "@$(( $(now) + CLAIM_SECS ))" +%Y-%m-%dT%H:%MZ)
post414 "CLAIM $ME #$P until $U" || { log "claim post failed"; exit 11; }; CLAIMED=1; sleep 3
o=$(other_live); rc=$?; [ $rc -eq 0 ] && { TAKEN=1; log "race: $o"; exit 3; }; [ $rc -eq 2 ] && exit 11
log "claimed until $U"
g -X POST repos/$R/pulls/$P/ccr/ready_for_review --jq '"draft=\(.draft)"' || { fin "not merged (un-draft refused)"; exit 4; }
if [ "$MM" = queue ]; then   # v2.3 R2: the merge queue tests against the latest v3/main: no behind check, no update-branch
  H=$(g repos/$R/pulls/$P --jq .head.sha) || exit 11
  log "head ${H:0:7} (MERGE_MODE=queue: no behind check / update-branch, R2)"
else
H=$(g repos/$R/pulls/$P --jq .head.sha) && B=$(g repos/$R/compare/v3/main...$H --jq .behind_by) || exit 11
log "head ${H:0:7} behind=$B"
if [ "$B" != 0 ]; then upd "$H" || { fin "not merged (update-branch)"; exit 5; }; H=$NEWH; fi
fi
r=$(cistate $H); log "PR CI $r"; [[ "$r" == green* ]] || { fin "not merged (PR CI: $r)"; exit 6; }
# v2.0 base gate (under the live claim): the v3/main head this PR merges onto must have COMPLETE, green CI. Waits for a pipelined
# previous merge's main CI, bounded by our claim (5 min margin) and BASE_WAIT_SECS; pending / unreadable / timeout → exit 14 (fail closed).
UE=$(epoch "${U/Z/:00Z}"); n=$(( (UE - 300 - $(now)) / 20 )); cap=$(( ${BASE_WAIT_SECS:-$CI_WATCH_SECS} / 20 ))
[ "$n" -gt "$cap" ] && n=$cap; [ "$n" -lt 0 ] && n=0
MS="unknown not-read"
for i in $(seq 0 $n); do [ "$i" -gt 0 ] && sleep 20
  MH2=$(main_head) || { MS="unknown head-unreadable"; continue; }; MH=$MH2
  MS=$(ci_main "$MH"); [[ "$MS" == green* || "$MS" == "red "* ]] && break
  [[ "$MS" == red-partial* ]] && [ "${REDFIX:-}" != "$MH" ] && break; done   # REDFIX: a red head must be COMPLETE before it is waived
case "$MS" in
  red-partial*) if [ "${REDFIX:-}" = "$MH" ]; then fin "not merged (v3/main ${MH:0:7} CI not complete for REDFIX: $MS)"; exit 14; fi
        log "MAIN RED — stop all merges (M-5): v3/main ${MH:0:7} CI $MS"; fin "not merged (v3/main ${MH:0:7} RED)"; exit 15;;
  "red "*) if [ "${REDFIX:-}" = "$MH" ]; then log "REDFIX: v3/main ${MH:0:7} CI $MS — waived for this fix/revert PR only (M-5)"
        else log "MAIN RED — stop all merges (M-5): v3/main ${MH:0:7} CI $MS"; fin "not merged (v3/main ${MH:0:7} RED)"; exit 15; fi;;
  green*) why=$(main_red "$MH" "$MS"); rc=$?
        [ $rc -eq 2 ] && { fin "not merged (#414 unreadable)"; log "cannot read #414"; exit 11; }
        if [ $rc -eq 0 ]; then
          if [ "${REDFIX:-}" = "$MH" ]; then log "REDFIX: $why — waived for this fix/revert PR only (M-5)"
          else log "MAIN RED — stop all merges (M-5): $why"; fin "not merged (v3/main ${MH:0:7} RED: $why)"; exit 15; fi; fi;;
  *) fin "not merged (v3/main ${MH:0:7} CI not green: $MS)"; exit 14;;
esac
log "base v3/main ${MH:0:7} CI $MS"
if [ "$MM" = rest ]; then   # v2.3 R2: rest mode only
B=$(g repos/$R/compare/v3/main...$H --jq .behind_by) || B="unreadable"
[ "$B" = 0 ] || { fin "not merged (behind v3/main ${MH:0:7} after the base wait: $B; re-run)"; exit 5; }
fi
# v2.3 R4: re-read the class at the checked head (changed_files must match the listed count; another head → worker); it only rises
cf=$(g repos/$R/pulls/$P --jq '"\(.head.sha) \(.changed_files)"') || cf=""; read -r ch cn <<<"$cf"
if [ "$ch" = "$H" ] && [[ "$cn" =~ ^[0-9]+$ ]]; then classify "$cn"; else WORKER=1; WCLASS="PR head/changed_files unreadable or head moved"; log "R4 class: worker ($WCLASS)"; fi
tier_now   # v2.5: the review tier from the same re-read; it only rises. A one-file run that is tier 3 now stops here.
[ -z "$RV2" ] && [ "$TIER" = 3 ] && { log "review tier 3 at the pre-gate re-read ($TWHY): two review files needed (AGENTS.md R-T)"; fin "not merged (review tier 3 at the pre-gate re-read: two review files needed)"; exit 20; }
# v2.6: the class may have risen (P → M, 2 → 3P/3M): the receipts again, at the pre-claim clock (only the tier/class can differ)
why=$(receipts_check "$RCNOW" "$TIER$TCLASS" "$RV1" "$RV2"); rc=$?
[ $rc = 0 ] || { log "$why"; log "review tier $TIER$TCLASS at the pre-gate re-read (${TCWHY:-$TWHY}): receipts refused (AGENTS.md R-T)"; fin "not merged (review tier $TIER$TCLASS at the pre-gate re-read: receipts refused, exit $rc)"; exit $rc; }
o=$(other_live); rc=$?; [ $rc -eq 0 ] && { TAKEN=1; log "window taken: $o"; exit 3; }; [ $rc -eq 2 ] && exit 11
notes_gate held
frozen && { fin "not merged (freeze)"; exit 3; }
# re-check our own window right before the gate: claim not about to expire, still allowed for this side, not frozen
[ "$(now)" -lt "$(( $(epoch "${U/Z/:00Z}") - 120 ))" ] || { fin "not merged (own claim expiring; re-claim)"; exit 3; }
t=$(now); why=$(window_bad "$t" $((t+1))) && { fin "not merged (now: $why)"; exit 3; }
rm -f "$GATE"; flock "$L" git -C $C fetch -q --depth=1 origin v3/main && git -C $C show origin/v3/main:scripts/or4-merge.sh > "$GATE" && [ -s "$GATE" ] || { fin "not merged (gate fetch failed)"; exit 7; }
cd $C && git checkout -q --detach origin/v3/main || { fin "not merged (checkout)"; exit 7; }
DR=$BASE/reviews/PR$P-DRYRUN.txt
DRY_RUN=1 MERGE_MODE=$MM JON_ROW=$JR JON_PR=$P bash "$GATE" $P "$RV1" $RS ${RV2:+"$RV2"} > $DR 2>&1; drc=$?; cat $DR   # v2.3: MERGE_MODE → gate
# the gate's exact summary line (or4-merge.sh: echo "DRY_RUN fail=$fail (no merge)") AND its exit code 0
{ [ "$drc" = 0 ] && grep -qxF "DRY_RUN fail=0 (no merge)" $DR; } || { fin "not merged (DRY_RUN rc=$drc)"; exit 7; }
(echo '```'; cat $DR; echo '```') > "$TMP/dr$P.md"
for f in "$RV1" ${RV2:+"$RV2"} "$TMP/dr$P.md"; do gh api -X POST repos/$R/issues/$P/comments -F body=@"$f" --jq .id >/dev/null || { fin "not merged (could not post $(basename "$f") on the PR)"; exit 7; }; done
# v2.1 TOCTOU: the head this PR merges onto must still be the one whose CI was checked, right before the real gate (PUT merge)
MH3=$(main_head) || MH3="unreadable"
[ "$MH3" = "$MH" ] || { fin "not merged (v3/main moved ${MH:0:7} → ${MH3:0:7} after the base gate; re-run)"; exit 14; }
if [ "$MM" = rest ]; then
MERGE_MODE=rest JON_ROW=$JR JON_PR=$P bash "$GATE" $P "$RV1" $RS ${RV2:+"$RV2"} 2>&1 | tail -3
M=$(g repos/$R/pulls/$P --jq 'if .merged then .merge_commit_sha else "" end') || { fin "merge state UNKNOWN (PR read failed; check #$P by hand)"; exit 8; }
[ -n "$M" ] || { fin "not merged (gate/PUT)"; exit 8; }
else   # v2.2 queue mode: the gate's real run (REST PUT merge) is replaced by a second clean DRY_RUN + main re-read + ccr/auto_merge
  # v2.2.1 (R1 fable B3): the gate refuses its test seam on a real run; queue mode never does one, so the seam is refused here
  { [ -z "${OR4_REPO:-}" ] && [ -z "${OR4_TEST:-}" ] && [ -z "${OR4_LIB:-}" ]; } || { fin "not merged (OR4_REPO/OR4_TEST/OR4_LIB set: test seam refused in queue mode)"; exit 7; }
  DR2=$BASE/reviews/PR$P-DRYRUN2.txt
  DRY_RUN=1 MERGE_MODE=queue JON_ROW=$JR JON_PR=$P bash "$GATE" $P "$RV1" $RS ${RV2:+"$RV2"} > $DR2 2>&1; drc=$?; tail -3 $DR2
  { [ "$drc" = 0 ] && grep -qxF "DRY_RUN fail=0 (no merge)" $DR2; } || { fin "not merged (pre-enqueue DRY_RUN rc=$drc)"; exit 7; }
  MH4=$(main_head) || { fin "not merged (v3/main head unreadable before the enqueue)"; exit 14; }
  [ "$MH4" = "$MH" ] || { fin "not merged (v3/main moved ${MH:0:7} → ${MH4:0:7} before the enqueue; re-run)"; exit 14; }
  # v2.2.1 (R1 fable B1): the whole queue wait (+60 s) must stay inside the protocol window (DEPLOY slots, PROTOCOL_VALID_TO)
  QT0=$(now); QEND=$((QT0+QW)); why=$(window_bad "$QT0" $((QEND+60))) && { fin "not merged (queue wait would cross: $why)"; exit 3; }
  [ $((QEND+60)) -le "$(epoch $PROTOCOL_VALID_TO)" ] || { fin "not merged (queue wait would cross: $PROTOCOL_ID expiry at $PROTOCOL_VALID_TO)"; exit 3; }
  # v2.2.1 (R1 race): the PR head right before the PUT must still be the head whose CI and DRY_RUNs were checked
  H5=$(g repos/$R/pulls/$P --jq .head.sha) || { fin "not merged (PR head unreadable before the enqueue)"; exit 11; }
  [ "$H5" = "$H" ] || { fin "not merged (PR head moved ${H:0:7} → ${H5:0:7} before the enqueue)"; exit 17; }
  log "MERGE_MODE=queue: enabling auto-merge (merge_method=squash) on #$P head ${H:0:7}"
  QUEUED=1   # set before the PUT: an ambiguous error may still have enabled it, so every exit path DELETEs
  g -X PUT repos/$R/pulls/$P/ccr/auto_merge -f merge_method=squash >/dev/null || {
    off="auto-merge enable failed"; q_off || { off="$off; DELETE ccr/auto_merge FAILED: disable auto-merge by hand"; log "$off"; }
    fin "not merged ($off)"; [ "$QUEUED" = 0 ] || exit 18; exit 8; }
  M=""; why=""; rq=17; SEEN_ON=0; MERGED=0; qh=$H
  # bounded by BOTH QW/20 + 1 polls and the deadline QEND (real polls take longer than 20 s; the enqueue check cleared [QT0, QEND+60))
  for i in $(seq 0 $(( QW / 20 ))); do if [ "$i" -gt 0 ]; then sleep 20; [ "$(now)" -lt "$QEND" ] || break; fi
    if s=$(g repos/$R/pulls/$P --jq '"\(.state) \(.merged) \(.merge_commit_sha // "-") \(.head.sha) \(if .auto_merge == null then "off" else "on" end)"'); then
      read -r qs qm qc qh qa <<<"$s"
      [ "$qm" = true ] && { MERGED=1; M=$qc; break; }
      [ "$qs" = open ] || { why="closed without merge"; break; }
      [ "$qh" = "$H" ] || { why="head moved ${H:0:7} → ${qh:0:7} while queued"; break; }
      # R1 fable N1: auto_merge null counts as a dequeue only once it was seen non-null, or from poll QNULL_POLLS on (#807 item 2b)
      if [ "$qa" = on ]; then SEEN_ON=1; elif [ "$SEEN_ON" = 1 ] || [ "$i" -ge "$QNULL_POLLS" ]; then why="dequeued (auto-merge off)"; break; fi
    else log "queue poll $i: PR read failed; the protocol re-checks still run, the next poll re-reads the PR"; fi   # R2 fable N-a
    queue_check; qrc=$?; [ "$qrc" = 0 ] || { why=$QWHY; rq=$qrc; break; }
  done
  if [ "$MERGED" = 0 ]; then
    [ -n "$why" ] || { why="not merged within ${QW}s (QUEUE_WAIT_SECS)"; rq=16; }
    off="auto-merge disabled"; q_off || { off="DELETE ccr/auto_merge FAILED: disable auto-merge by hand"; log "$off"; }
    s=$(g repos/$R/pulls/$P --jq 'if .merged then "\(.merge_commit_sha // "-") \(.head.sha)" else "" end') || s=""   # merged between the last poll and the DELETE?
    read -r M qh2 <<<"$s"; [ -n "$M" ] && qh=$qh2
    if [ -z "$M" ]; then log "queue: $why"; fin "not merged (queue: $why; $off)"
      [ "$QUEUED" = 0 ] || exit 18   # R1 fable B4: the DELETE failed, the PR may still be enqueued
      exit $rq; fi
  fi
  QUEUED=0
  # R2 fable N-c: merged, but not at the checked head (commits pushed while queued): say so, exit 19 after the RELEASE + watch
  [ "$qh" = "$H" ] || { HEADMOVED="${H:0:7} → ${qh:0:7}"; log "MERGED WITH A MOVED HEAD $HEADMOVED: unreviewed commits on v3/main, revert (M-5)"; }
  # R1 fable N2: merged, but the merge sha was not set yet: re-read it once; still missing → RELEASE + exit 10 (no main-CI watch)
  [ "$M" = - ] && { M=$(g repos/$R/pulls/$P --jq '.merge_commit_sha // ""') || M=""; [[ "$M" =~ ^[0-9a-f]{40}$ ]] || {
    fin "merged (merge sha unreadable; run: $0 watch <merge sha>)${HEADMOVED:+ BUT HEAD MOVED $HEADMOVED: unreviewed commits merged, revert (M-5)}"
    [ -n "$HEADMOVED" ] && exit 19; [ "$RELFAIL" = 1 ] && exit 12; exit 10; }; }
fi
fin "merged ${M:0:7}${HEADMOVED:+ BUT HEAD MOVED $HEADMOVED: unreviewed commits merged, revert (M-5)}"
if [ "${MAINCI_WATCH:-bg}" = fg ]; then   # v1.x behaviour: watch main CI in the foreground after the RELEASE
  sleep 30; watch_main "$M"; wrc=$?
  [ $wrc -eq 9 ] && exit 9
  [ -n "$HEADMOVED" ] && exit 19
  [ "$RELFAIL" = 1 ] && { log "merged, but the RELEASE is missing on #414 (exit 12)"; exit 12; }
  case $wrc in 0) exit 0;; 10) exit 10;; *) exit 11;; esac
fi
# v2.0 default: the claim is already RELEASEd; a detached watch records main CI durably (#414 MAINCI line + $BASE/mainci.log). It dies
# at a box restart or the 2-hour limit (SL1/SL8): the next claim re-derives "main red" from GitHub check-runs regardless.
mkdir -p "$BASE/mainci"; WS=$BASE/mainci/watch-$M.sh; WL=$BASE/mainci/watch-$M.log
if cp "$TMP/self.sh" "$WS" && SESSION_TAG=$ME BASE=$BASE setsid -f nohup bash "$WS" watch "$M" > "$WL" 2>&1 < /dev/null; then
  log "main CI watch on ${M:0:7} runs in the background (log $WL): it posts \"MAINCI $ME $M green|RED|unknown\" on #414 and appends $BASE/mainci.log"
  log "next PR: $0 prepare <pr> <sha> may run now; every new claim refuses while v3/main is RED (exit 15) and every merge step waits for it to be green"
else
  log "could not start the background watch — run it by hand now: SESSION_TAG=$ME BASE=$BASE $0 watch $M"
  [ -n "$HEADMOVED" ] && exit 19; [ "$RELFAIL" = 1 ] && exit 12; exit 10
fi
[ -n "$HEADMOVED" ] && exit 19
[ "$RELFAIL" = 1 ] && { log "merged, but the RELEASE is missing on #414 (exit 12)"; exit 12; }
exit 0
