# or4-merge.sh — orchestrator merge gate (OR-4 v3.6.2, §11 R6)

**One gate for both sessions.** 19A (agentic/ops) and 19B (product) both merge through this script. v3.5 replaces 19A's v3.4
(#382) and 19B's v3.4-R2 (#385, Jon approved the design 2026-11-23 23:29Z, "structurally solve" merge contention). Do not run a
local fork of it; change it here, by PR (protected path). Tightening-only gate changes may be self-approved under M-SA with two reviewers;
loosening changes are HELD for Jon (AGENTS.md M-8). When in doubt whether a change loosens a control, treat it as HELD.

| Version | Where | Behind rule | Notable |
|---|---|---|---|
| v3.3-R2 | main (S18) | `behind_by == 0` | protected class + `JON_ROW`/`JON_PR` |
| v3.4 | main, #382 (19A) | 1..20 behind for ANY PR if file-disjoint and no hot file | snapshot pin every run; `OR4_REPO` only in test mode |
| v3.4-R2 | 19B local copy, #385 | opt-in `ALLOW_BEHIND=1`; non-protected only; ≤ 5; no overlap; no coupled file; no main deletions/renames | `branches/v3/main` re-checked right before the PUT |
| v3.5 | main | strictest union of both (below) | + #384: git env scrub, `git replace` refs FAIL, `OR4_REPO` guard tested for rc and zero network calls |
| v3.5.1 | main | unchanged from v3.5 | **tightening only** (#391, #393): strict `DRY_RUN`/`ALLOW_BEHIND`; PUT `sha=<head>` and pre-PUT main-moved tests; gate text names the `JON_ROW` ledger row |
| v3.6 | main | unchanged | **tightening only** (D-7, #396): money class (marker >= 93 + `SCORES:` line 2); protected needs two review files; one `VERDICT:` line per review; `LC_ALL=C`; merge-tail fails closed |
| v3.6.1 | main | unchanged | **tightening only** (#406): wider `MONEY_RE` (250 -> 337 of the 1352 files tracked at 596371c; re-measured for #430 at f9f92f3: 342 of 1388 match v3.6.2's `MONEY_RE`); any non-ASCII path = money; `VERDICT:`/`SCORES:` counted case-insensitively and when indented |
| v3.6.2 | main (#427; #430 residue) | unchanged | **tightening only** (#413): `MONEY_RE` += `library-server`, `emails/dispatch`, `jobs/[id]/page.tsx`; reworded markers (`**VERDICT: FAIL**`, `> VERDICT:`, NBSP) count as VERDICT/SCORES lines; mutant-killing tests; #430: `SCORES (final): 40` counts, CRLF line numbers |
| v3.7, v3.8 | main | v3.8: queue mode only | merge queue enqueue mode (see the script header) |
| **v3.9** | **main** (review tiers) | unchanged | **named loosening, one shape** (#858): `money_paths` drops an ASCII web/package test file whose only money word is `retry` in its basename (no `job` anywhere in its path); see "v3.9" below |

The orchestrator's merge gate. It squash-merges a PR **only** if every check below
passes; otherwise it prints each `FAIL:` line and exits 1 without merging. It is
the scripted counterpart to Jon's `scripts/safe_merge.sh`; never use a bare
`PUT .../merge` instead (E-S18-2).

## Usage

```sh
DRY_RUN=1 scripts/or4-merge.sh <pr> <review-file> <reviewed-sha>   # ALWAYS run this first: every check, never merges
scripts/or4-merge.sh <pr> <review-file> <reviewed-sha> [<review-file-2>]   # real merge, only after a clean dry run
JON_ROW=95 JON_PR=<pr> scripts/or4-merge.sh ...                    # protected PRs only (D-6 standing approval row), see below
ALLOW_BEHIND=1 DRY_RUN=1 scripts/or4-merge.sh ...                  # allow a NON-protected PR 1..5 behind (see check 4)
```

- `<pr>` — numeric PR number on `JDC000000/stem-loops`.
- `<review-file>` — local path to the reviewer's write-up.
- `<reviewed-sha>` — the full commit SHA the reviewer actually reviewed.
- `<review-file-2>` — (v3.6) 4th positional arg (no env var): REQUIRED for protected PRs; see below.

Exit 0 = merged (or, under `DRY_RUN=1`, would merge). Exit 1 = refused.
The script fetches into the main clone at `/home/claude/stem-loops`.

## What it checks (all must pass; any failure refuses)

| # | Check | Detail |
|---|---|---|
| 1 | Verdict marker | Last `^VERDICT: ` line in the review file must be exactly `VERDICT: PASS <91–100> HEAD <sha>`, where `<sha>` (7–40 hex) is a prefix of `<reviewed-sha>`. No marker = refuse (no fallback). |
| 2 | SHA named | Review file must contain the first 7 chars of `<reviewed-sha>`. |
| 3 | PR-content equality | `git diff --binary --full-index -M` from merge-base(v3/main) to each of `<reviewed-sha>` and PR head, piped through `git patch-id --stable`, hashed. Must be equal. **Fails closed** if either side can't be computed or is empty. |
| 4 | Behind guard (v3.5) | `behind_by == 0` passes. `behind_by > 0` passes only if **all** hold: `ALLOW_BEHIND=1`; the PR is **not protected** (check 8's class: label, `[billing]` title or path; `JON_ROW` does not help); `behind_by ≤ 5` (`MAX_BEHIND` may lower it, never raise it); PR files and main files since the merge-base are **disjoint**; **no hot/coupled file** (below) on either side; and main **deleted or renamed nothing** since the merge-base. Else `FAIL: ... update-branch first` listing up to 5 paths. Any listing error or empty listing while behind fails closed. |
| 5 | Not draft | PR `draft == false`. |
| 6 | No merge-bot labels | None of `fast-path`, `rollback-safe`, `adversarial-reviewed`. |
| 7 | Checks green | Every check-run on the head SHA has conclusion `success` or `skipped` (pending counts as failing). |
| 8 | Protected class (v3.3) | A PR labelled `needs-jon-approval`, titled `[billing]`, or touching a protected path **fails** unless `JON_ROW=<numeric ledger row>` is set (see below). |
| 9 | Check-run count (v3.2) | At least 10 check-runs must be registered on the head SHA, or refuse. |
| 10 | Commit statuses (v3.2) | Every commit status on the head must be `success` (failure/error/pending refuse). |
| 10a | Snapshot pin (v3.4, v3.5) | Every run: compare `base_commit.sha` == `GET branches/v3/main` == local `origin/v3/main`, and compare `merge_base_commit.sha` == the local merge-base; else `FAIL: main moved during gate`. |
| 10b | Clone integrity (v3.5, #384) | `git replace -l` in the clone must be empty (else FAIL). At start the gate unsets `GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_REPLACE_REF_BASE GIT_NAMESPACE GIT_COMMON_DIR` and exports `GIT_NO_REPLACE_OBJECTS=1`. It keeps `GIT_CONFIG_*`, `GIT_ASKPASS`, `GIT_SSL_CAINFO` (proxy/auth). |
| 10c | Main unmoved (v3.5) | Immediately before the PUT, `branches/v3/main` is re-read; if it differs from the pinned SHA: `FAIL: main moved; re-run`, exit 1, no PUT. |
| 11 | Merge | `PUT pulls/<pr>/merge` with `merge_method=squash` and `sha=<head>` pinned, so a push between check and merge is rejected by GitHub. Exit 1 unless the PUT succeeds **and** `merged_at` is set. |

## v3.5.1 (tightening only; no check removed or loosened)

- **Strict switches (#391).** `DRY_RUN` and `ALLOW_BEHIND` must each be unset, `0` or `1`. Any other value (`true`, `yes`, `TRUE`, `2`, ` 1`, empty)
  exits 1 with `FAIL: DRY_RUN must be 0 or 1` / `FAIL: ALLOW_BEHIND must be 0 or 1` before any `gh`/`git` call (and before the `OR4_REPO` guard).
  Previously any non-`1` value silently meant "real merge" / "behind not allowed".
- **Tests (#391 M38, M09).** The merge PUT is captured from a shimmed `gh` and must carry `-f sha=<head>` and `merge_method=squash`; a main move between the
  snapshot and the pre-PUT re-check must print `FAIL: main moved; re-run`, exit 1 and issue no PUT.
- **Gate text (#393).** The header and the protected-PR FAIL message now say `JON_ROW = ledger row of the approval (D-6 standing row 95 for self-approved merges, per AGENTS.md M-8)`.
  Text only: the check is unchanged (numeric `JON_ROW`, `JON_PR` equal to the PR).

## v3.6 (tightening only; no check removed or loosened)

- **Money class (D-7, AGENTS.md M-SA condition 6).** A PR is *money* if a changed path matches `MONEY_RE` or its title has `[billing]` (title read with `jq`;
  an unreadable/unparsable PR = money, fail closed), or the orchestrator sets `MONEY=1`. **`MONEY_RE` is a floor, not the classification:** it over-matches
  on purpose (billing, stripe, entitlement, auth/login/oauth, credits, sessions, service-role, secret, rls, roles, grants, webhook, job creation/admission/access,
  claim-jobs, uploads, retention/cleanup, spend, replicate, klangio, worker pipeline, r2, pricing/price/plan-/checkout/subscription/refund/trial/payment/quota,
  `users/me`, ...) and still misses money code at paths with no such word. The orchestrator keeps classifying by reading the changed-file list and sets
  `MONEY=1` when in doubt. `MONEY` must be unset, `0` or `1` (anything else fails before any network call); it can only **raise** the class, `MONEY=0`
  never lowers it. The `needs-jon-approval` label is protected, **not** money. **Money implies protected:** a money PR gets every protected requirement
  (numeric `JON_ROW` + matching `JON_PR`, behind 0 and `ALLOW_BEHIND` refused, two review files) even when no path matches `PROTECTED_RE`. For every review
  file the gate sees, a money PR also needs line 1 = `VERDICT: PASS <93-100> HEAD <sha>` (nothing after the sha) and **line 2 exactly**
  `SCORES: M-9 <n> M-11 <n>` (both integers 93-100, no extra text, no CRLF) as the **only** `SCORES:` line. Free-text or table scores do not count.
- **Review file format (all PRs).** Every review file must have exactly one `VERDICT:` line (any case counted), it must be line 1, and it must be a PASS marker.
  An earlier FAIL followed by a quoted later PASS line therefore refuses.
- **Two reviews for protected PRs.** The second review file is the **4th positional argument** (not an env var). Both need a valid PASS marker at the same
  `<reviewed-sha>` and must name it; they must be different files (not the same path or a hard/symlink), not byte-identical, and not identical after
  normalisation (CRLF -> LF, trailing whitespace stripped, blank lines dropped). **This is a byte-level check, not proof of independence:** an edited copy
  still passes. Non-protected PRs still need one. A money+protected PR needs line 1 and `SCORES` in both.
- **Locale.** The gate exports `LC_ALL=C` and matches paths with `grep -a`, so a path containing a non-UTF-8 byte cannot be skipped as "binary" under a UTF-8 locale.
- **Merge tail (#396).** The pre-PUT main re-check fails closed on any `gh` error (`FAIL: cannot re-read v3/main`, no PUT). A PUT error exits 1 with
  `FAIL: merge PUT failed, NOT merged: <gh output>`, and a PUT response without `merged=true` exits 1. After the PUT the PR is re-read: a `gh` error or a null/empty
  `merged_at` exits 1.
- **Not enforced (process):** that the reviewers are on different models, or that the second file is really a second reviewer's work; the orchestrator verifies and
  logs both reviewers (M-SA).

## v3.6.1 (tightening only; #406, from the R2 reviews of #401)

- **`MONEY_RE` widened** (a floor, still: the orchestrator classifies and sets `MONEY=1` when in doubt). Added: `api/library` (incl. `remake`), `remake`, worker `reaper` and
  `consumer`, `stem-urls` / `stem-keys`, signed/presigned URLs, `account` path segment (pages, deletion), `db.ts` / `db-*`, `job_failure`, `retry`, `delete`/`deletion`,
  `erase`, `allowance`, `debit`, `commercial`, `seed_plans`, `fetch_gates`, `rate-limit` / `demo-rate` / `client-ip`, `chords-claim`, `job-page-gate`, `download-gate`,
  `receipt`, `success/` (post-checkout), `job_attempts`, `NNN_jobs` migrations. Survey of `git ls-files` at 596371c: 1352 files, **250 money before, 337 after (+87)**.
  Accepted false positives: `apps/web/src/lib/db-ssl.ts` and its test, design screenshots under `docs/design/` whose names contain `account`/`retry`/`delete`/`remake`,
  `account/layout.tsx`, `packages/web-browser-gate/journeys/j13-retry.mjs`, test files for the same areas. Over-matching costs a second review, never a merge.
- **Non-ASCII = money.** `LC_ALL=C` has no Unicode case folding (U+017F would hide `stripe`), so any changed path with a byte >= 0x80 is money (and therefore protected).
- **Strict counting.** `VERDICT:` and `SCORES:` lines are counted case-insensitively **and** with leading whitespace (`^[[:space:]]*`). A later reworded-case or indented
  `VERDICT: FAIL` / second `SCORES:` line now fails the one-line rule. The line-1 / line-2 requirements are unchanged.

## v3.6.2 (tightening only; #413, from the R1 reviews of #411 / #410)

- `MONEY_RE` also covers `apps/web/src/lib/library-server.ts`, `apps/web/src/app/jobs/[id]/page.tsx`, `apps/web/src/lib/emails/dispatch.ts`.
- `MONEY_RE` also covers `jobs/[id]/JobView.tsx` and `emails/resend.ts`.
- Case-insensitive counting predates v3.6.1; v3.6.1 added only indentation. v3.6.2 counts a line when, after a prefix of non-letters (indent, tab, NBSP, `>`, `**`, `#`, `|`, `- `, `1.`, `2)`, backtick), `[x]` boxes and short labels (1-3 letters + digits: `R1`, `M2`, `F3`, `PR4`), it has `VERDICT` followed by a colon (only non-alphanumerics between) or by `PASS`/`FAIL` (at most one word between), or `SCORES` followed by a colon, a number, or `M-9`/`M-11` (at most one word between). Lone CR, form feed, VT, NEL, U+2028 and U+2029 count as line breaks. The FAIL message names the counted line numbers.

  | Shape | Counted? |
  |---|---|
  | `**VERDICT: FAIL**`, `> VERDICT: FAIL`, NBSP/ZWSP + `VERDICT: FAIL`, `VERDICT : FAIL`, `VERDICT (final): FAIL`, fullwidth colon | yes |
  | `1. VERDICT: FAIL`, `- [x] VERDICT: FAIL`, `R1 VERDICT: FAIL`, `\| VERDICT \| FAIL \|`, `VERDICT PASS 99`, `VERDICT - FAIL` | yes |
  | `R1 SCORES: M-9 1 M-11 1`, `SCORES 40 40`, `SCORES M-9 1`, `**SCORES**: ...` | yes |
  | `## Verdict`, `**Scores**`, `\| M2 VERDICT count back to ... \|`, `- SCORES on line 2, both 93-100`, `verdict_unique`, `The verdict was good`, `Final verdict: FAIL` | no |

- **Reviewers: outside line 1 (and line 2 for money) no line may begin, after indentation / quote / list / table / heading markup, numbering, `[x]` or a short label such as `R1`, `M2`, `F3`, with `VERDICT` then a colon or `PASS`/`FAIL`, or with `SCORES` then a colon, a number or `M-9`/`M-11`.** Headings, table rows and prose that only mention the words are fine.
- **Residual (still hidden):** zero-width characters or homoglyphs inside the word, the bare word alone on a line, two or more words before `PASS`/`FAIL`, underscore-joined forms, the word + space + prose (`VERDICT changed to FAIL`), the word not at line start (`Final verdict: FAIL`), the word split across two lines, edited copies as a second review, marker score vs `min(M-9, M-11)`.

### #430 residue (tightening only; still v3.6.2; from the 21A reviews of #427)

- `SCORES` + **one** word (letter first: `final`, `(R2)`) + a colon + a number is now counted too: `SCORES (final): 40 40`, `SCORES final: 40`, `**SCORES (final)**: 40`.
  Still not counted (prose): `Scores below 93 fail` (no colon), `Scores breakdown: see the table` (no number), `Scores per axis: 95` (two words), `SCORES_final: 40` (underscore-joined).
- Pinned by tests, behaviour unchanged: `PASS`/`FAIL` must be a whole word (`Verdict passes muster`, `VERDICT failed to parse` are not counted; `VERDICT PASS.`, `VERDICT FAIL_x` are);
  `VERDICT<form feed>: FAIL` fails the file because the raw count (2) differs from the normalised count (1) and `marker_one` needs both to be 1.
- The FAIL message's counted line numbers: CRLF is folded to LF first, so a CRLF file is numbered as an editor shows it; a lone CR / FF / VT / NEL / U+2028 / U+2029
  inside a line still starts a new number. Folding CRLF only removes empty lines, which are never counted, so the counts are unchanged.
- Checked against every real review file on disk before review (the 20 review comments on #409, #410, #411, #426, #427, #428): counts identical to v3.6.2 on `v3/main`,
  and no line in `git ls-files` at f9f92f3 is newly counted.

## v3.9 (named loosening of the money class, one shape; REVIEW-TIERS-PLAN T8, #858)

- `money_paths` (and so the money class, and session-merge.sh's review tier) no longer counts a path that is ALL of: ASCII; an `apps/web/**` or
  `packages/<p>/**` test file named `*.test.*` / `*.spec.*` (`MONEY_TEST_FILE_RE`, case-sensitive); `retry` in its basename
  (`MONEY_TEST_WORD`, any case); no `job` anywhere in its full path, any case (`MONEY_TEST_KEEP_RE`: job retry is re-admission, money since #406; R1 fable B2); and no
  other `MONEY_RE` match once `retry` is removed from the basename. Example: #858's `apps/web/test/player-retry-focus.test.mjs`.
- Still money: `job-retry*.test.mjs`, `JOB-retry.test.mjs`, `apps/web/src/lib/jobs/retry-policy.test.ts`, `apps/web/test/jobs/retry.test.mjs` (job in a directory), `toolform-retry-reuses-job.test.mjs`, `refund-retry.test.mjs`, `apps/web/test/retry/x.test.ts` (the word is
  in a directory), worker tests (`apps/worker/tests/test_retry.py`), `j13-retry.mjs` (not `*.test.*`), and every other money path of the PR.
- Table test: `scripts/test_review_tiers.py` `MoneyExclusion858`.

## Behind guard and `ALLOW_BEHIND` (v3.5)

Jon turned off "require branches up to date" on ruleset 26478884 (2026-11-23 16:34 Vancouver, LEDGER-19A rows 63/65), so
the gate need not force update-branch + a full CI rerun after every merge. v3.5 keeps that, but only on explicit request:

- `ALLOW_BEHIND` unset or anything but `1` → any `behind_by > 0` FAILS (update-branch first). This is the default.
- `ALLOW_BEHIND=1` → a **non-protected** PR may be 1..5 behind when the file conditions hold. A **protected** PR always needs
  `behind_by == 0`, even with `ALLOW_BEHIND=1` and a valid `JON_ROW`/`JON_PR` (the standing approval covers the content, not a stale base).

Hot/coupled files (any depth, case-insensitive; exact regexes in `or4-merge.sh`):
- **PR side:** `HOT_RE ∪ COUPLED_RE`.
- **Main side:** `HOT_RE ∪ (COUPLED_MAIN_RE minus MAIN_EXEMPT_RE)`. The exemption (`scripts/or4-merge.sh`, `scripts/test_or4_merge.py`,
  which no CI job runs or imports) applies to `COUPLED_MAIN_RE` only, never to `HOT_RE`; so `AGENTS.md`/`CODEOWNERS` on main still FAIL.
- `HOT_RE` (v3.4): lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `uv.lock`, `poetry.lock`, `Cargo.lock`), any
  `package.json`, any `migrations/` path, `AGENTS.md`, `CODEOWNERS`, `.github/workflows/**`, `tsconfig*.json`, `next.config.*`,
  `pnpm-workspace.yaml`, Python pins (`constraints*.txt`, `requirements*.txt`, `pyproject.toml`), `.npmrc`, `.nvmrc`, `turbo.json`,
  `Dockerfile*`, `fly.toml`, `docker-compose*.yml`, `Makefile`, `.eslintrc*`, and `packages/types/{schema/contract.schema.json,src/generated.ts}`.
- `COUPLED_RE` (19B, PR side) adds: `.node-version`, `.python-version`, `.tool-versions`, `setup.cfg`, `conftest.py`, `models.py`,
  `generated.ts`, `*.config.{js,ts,mjs,cjs,mts,cts}`, `.prettier*`/`.eslint*`, all of `.github/`, `scripts/`, `**/.claude/`, and any
  path containing `AGENTS.md` or `CLAUDE`.
- `COUPLED_MAIN_RE` (19B, main side): the same build/test inputs, but only `.github/{workflows,actions}/` and code files under any
  `scripts/` dir; docs, `CLAUDE*`, `.claude/` on main are not build/test inputs.

Main deletions/renames: `git diff --no-renames --diff-filter=D <merge-base> origin/v3/main` must be empty (a rename is a delete+add).

**Snapshot pin (v3.4 R2, unconditional since R3; v3.5 adds `GET branches/v3/main`):** right after the fetch, one `compare` call returns `behind_by`, `base_commit.sha` and `merge_base_commit.sha`, and `branches/v3/main` is read. Behind or not, the gate FAILS
(`main moved during gate; re-run`) unless the base equals the local `origin/v3/main` and the merge-base equals the `$mb` used for the file
listings. v3.5 re-reads main right before the PUT (check 10c), so the remaining window is one API round-trip. A hot file changed on either side forces update-branch even without overlap.

**Residual risk:** a semantic conflict with no file overlap (PR A changes a function's contract, PR B calls it from another
file) can still land. The backstop is v3/main push CI (M-5: main red means all merges stop). Checks 7, 9, 10, 3 and the
`sha=<head>` pin on the merge PUT are unchanged.

## Protected class and `JON_ROW` (v3.3; D-6 standing row from v3.5)

Protected paths (always case-insensitive): `.github/`, `scripts/`, `**/.claude/`, and at ANY depth `AGENTS.md`,
`CLAUDE*`, `.mcp.json`, `SKILL.md`; plus `CODEOWNERS`, any `migrations/`, `.env*`, and any path containing
`billing`, `stripe`, `entitlement`, `auth` (as a directory or `auth.*` file), `authz`, `oauth`, `middleware`,
`webhook`, `service-role`/`service_role`, or `secret`. The exact regex is `PROTECTED_RE` in `or4-merge.sh`.
The path list is `git diff --no-renames --name-only -z` with `core.quotePath=false`, so a rename lists both the
old and the new name and non-ASCII names are not quoted. The gate FAILS CLOSED if the merge-base or the diff
fails or lists nothing, or if the PR labels/title cannot be read.

Such a PR is refused unless **both** are set: `JON_ROW=<ledger row>` (**95**: the JON D-6 standing approval, 2026-11-23 19:50 Vancouver, "stop asking me to merge") and `JON_PR=<pr>` equal to the PR number being merged (ties the approval to this PR;
a stale exported JON_ROW cannot approve another PR). The gate prints both. It cannot verify the ledger row
itself. The gate only checks that both are numeric and `JON_PR` equals the PR (any numeric row passes). Set them only for a PR that meets M-SA (canonical: AGENTS.md M-8): a reviewer-agent PASS review, and a second reviewer on a third model for every protected-class PR. A HELD change (gate loosening, M-SA, CODEOWNERS, settings, rulesets, workflow merge logic) is not self-merged. The gate does not check reviewer model, a second review, or dry-run order; those are process duties. Always run `DRY_RUN=1` first (`DRY_RUN` must be unset, `0` or `1`; anything else FAILs; #391), and unset both after the run.

`OR4_LIB=1` is for tests only: sourcing defines the functions; executing the script with it prints
`OR4_LIB set: library mode, NOT a merge` to stderr and exits 2.

## Tests

`python3 scripts/test_or4_merge.py` (offline, no network; 53 tests). It sources `or4-merge.sh` with `OR4_LIB=1`, which defines the
regexes and functions and returns before any network call, so the tests exercise the script's own definitions:
- protected-path regex (35 protected paths, 6 ordinary), `protected_decision` (JON_ROW/JON_PR/label/title/paths), `is_protected_pr`;
- `overlap_decision`: v3.4 cases (disjoint, overlap, hot file either side, lookalikes, listing failure, cap, renames) and `R2Harness`,
  a 54-case table derived from 19B's v3.4-R2 rules (the 52-case harness itself was not attached to #385): ALLOW_BEHIND, protected,
  ≤5, coupled PR/main files, main exemptions, main deletions/renames;
- end-to-end `GateWiring` (`DRY_RUN=1`, `OR4_REPO` temp clone, PATH-shimmed `gh`): pin (compare + branches), ALLOW_BEHIND, protected+behind,
  behind 6, main deletion and rename, coupled/exempt files on main, replace refs, `GIT_DIR`-style env redirect neutralised;
- `Hardening`: env scrub keeps proxy/auth vars, `replace_check`, `main_unmoved` and that it is the last command before the PUT;
  the `OR4_REPO` guard exits 1 with zero `gh`/`git` calls (logging shims, #384 I1);
- rename/non-ASCII listing regressions, fail-closed listing, verdict markers `PASS 91..100` accepted, `PASS 90`/`FAIL 95`/missing `HEAD`/bad SHA refused.

## When a rebase changes the patch-id (delta-review path)

Rebasing onto a newer v3/main (needed when check 4 fails) normally keeps the patch-id,
so the original review still applies. If the rebase **changes the PR content**
(conflict resolution, dropped/added hunks), check 3 fails, by design. Then:

1. Get a **delta review** of the new head: the reviewer diffs old reviewed SHA vs
   new head (`git range-diff` / `git diff <old>..<new>`), confirms the change, and
   writes a new review file ending in `VERDICT: PASS <91–100> HEAD <new-head-sha>`.
2. Re-run the gate with the new review file and `<reviewed-sha>` = the new head.

Never pass the new head as `<reviewed-sha>` with the old review file; check 1/2
will refuse it and that is the point.

`OR4_REPO` (test clone override) is honoured only with `DRY_RUN=1` AND `OR4_TEST=1`; set in any other run the gate exits 1 (`FAIL: OR4_REPO set outside test mode`).

## session-merge.sh — the one session wrapper (A, B and C; replaces per-session copies such as merge1-B.sh v2.5)

`scripts/session-merge.sh` claims a merge window on #414, un-drafts, updates the branch, waits for green CI, re-fetches **this gate**
from `origin/v3/main`, runs `DRY_RUN=1` first, posts both reviews + the dry run on the PR, runs the real gate, and RELEASEs on #414.
It adds **no merge route** and loosens no gate check: every merge still goes through `or4-merge.sh`. Orchestrators only; run in the foreground.

```sh
SESSION_TAG=23A scripts/session-merge.sh <pr> <reviewed_sha_full> <review-1.md> [<review-2.md>] # v2.5: one file for review tier 1/2, two for tier 3
SESSION_TAG=23B scripts/session-merge.sh ack <comment-id>...                                   # post one "ACK 23B <id>,<id>" line on #414
SESSION_TAG=23A scripts/session-merge.sh prepare <pr> <reviewed_sha_full>                        # v2.0: update-branch + PR CI, no claim
SESSION_TAG=23A scripts/session-merge.sh watch <sha_full>                                        # v2.0: record a commit's main CI (MAINCI)
```

**v2.5 (27A, AGENTS.md "Review tiers (R-T)"): review count by tier + MODELS receipts.** Tiers 1-2 with one review file are the
**intended loosening** (named); everything for tier 3 is tightening only.

| | until v2.4 | v2.5 |
|---|---|---|
| Review files | always two (`<review-1> <review-2>`) | tier 1/2: one or two; tier 3: two, one file → **exit 20** before the claim (nothing posted), or after the pre-gate re-read (RELEASEd) |
| Tier | (none) | `review_tier`, fail closed = 3. **3:** worker class (`WORKER_RE` or unclassified), `PROTECTED_RE` (scripts/**, .github/**, AGENTS.md, migrations, auth, ...), money (`money_paths` of the sibling `or4-merge.sh`), `MONEY` set and not `0`, label `needs-jon-approval` (any case), `[billing]` title, empty list, gate library missing or erroring, and (R1 fable B1, `TIER3_EXTRA_RE`, any case) access-control / CI-definition paths: admin authz (`admin/`, `admin-*`), `same-origin`, `csrf`, any `package.json`, `pnpm-workspace.yaml`, `.npmrc`, `Makefile`, `.githooks/`, `docker-compose*.yml`, `packages/web-browser-gate/{journeys,stack,scripts}/`, `next.config.*`, and (R2, sonnet R1 B1 / fable R2 N1) `apps/web/src/app/api/**`, `apps/web/src/lib/*-server.*`, `app-url.*`, `youtube-url.*`, `.eslintrc*`, `eslint.config.*`, `tsconfig*.json`, `pyproject.toml`, `packages/types/scripts/`, `sentry*.config.*` / `sentry*.options.*` / `sentry-options` (Sentry PII scrubbing). **1:** every path docs / markdown / CSS / image / test file (`TIER1_RE`). **2:** the rest. Paths = filename + previous_filename of the complete listing; title/labels read only for a one-file run (read error = 3) |
| Receipts | (none) | one line `MODELS: reviewer <fable\|sonnet\|opus> author <fable\|sonnet\|opus\|haiku> run <id>` (id `[A-Za-z0-9][A-Za-z0-9._:/-]{3,79}`); no other line may begin (after any non-letters, any case) with `models` + colon. **Exit 21** (before the claim): missing (when required), malformed or repeated, reviewer haiku, reviewer = author family, two files with the same reviewer family, different authors or the same run id |
| When receipts apply | — | from `GATE_RECEIPTS_FROM` (CONFIG, 2026-12-16T00:00Z) for every file; before it for any one-file run or when any file has a MODELS line. Review files written before this change have no MODELS line: two such files still pass until that time |
| Gate call | `or4-merge.sh <pr> <r1> <sha> <r2>` | the 4th argument only when given (or4 still demands two for protected/money); one review + the dry run posted on the PR |

`SM_LIB=1` sources only the tier/receipt functions (tests); executed with it the script exits 2. Tests: `scripts/test_review_tiers.py`
(acceptance matrix: tier 1/2/3 × 0/1/2 files × good / same-family / haiku / duplicate run id / missing MODELS, end to end; tier, receipt and
#858 tables; wiring), in the CI "Script unit tests" named-file list. Not enforced by the gate (process, AGENTS.md R-T): Fable first for tier 3,
the ≥ 93 + SCORES bar for non-money tier 3, the round structure and the frozen mutant list.

**v2.7 (30Q): only our own lines on #414 count.** Comments by a login not in `AUTHORS_414` (CONFIG, now `JDC000000` alone) are dropped as the
pages are read, for every use: claims, releases, deploys, notes, ACKs, MAINCI records, the `ack` id check and the post read-back. A comment with
no author, or too few of our comments in the last `PAGES_414_MAX` pages, means "#414 unreadable" (exit 11). A line posted under another login is
a failed post. Named change: another login's CLAIM or NOTE no longer stops a run. Tests: `Author414` in `scripts/test_session_merge.py`.

**v2.6 (27A, AGENTS.md "Review tiers (R-T) — v2", Jon L10 LEDGER-27A row 147 + row 150): 3M / 3P and Fable receipts. Tightening only**
relative to v2.5.1 (old-vs-new tables over every tracked path and the receipt fixtures in the R-T v2 PR body).

| | v2.5.1 | v2.6 |
|---|---|---|
| Tier 3 | one class | `tier3_class`, fail closed = **3M**. **3M:** money (`money_paths`, `MONEY` set and not `0`, `[billing]` title) or `TIER3M_RE` (gate scripts + libraries + their tests, all of `.github/`, `CODEOWNERS`, `.claude/settings*`/`hooks*`, root `AGENTS.md`, CI/build definitions), an empty list, a gate-library error, an unreadable PR, or a worker-class listing that stopped on a full page / is unclassified. **3P:** the rest of tier 3 |
| Fable receipt | never required | when receipts apply: **3M** always (a Fable author is refused); **3P** unless the author is `fable`; **tier 1/2** when a PR label contains `fable-trigger` (any case) or `FABLE_TRIGGER` is set and not `0`. Missing → **exit 21** before the claim |
| Title/labels read | one-file tier 1/2 runs only | every run unless the paths already say 3M (read error = 3M) |
| Pre-gate re-read | tier only (one-file tier 3 → 20) | tier + class (only rise); `receipts_check` re-run with the pre-claim clock; a refusal RELEASEs with exit 20/21 |
| Legacy pair before `GATE_RECEIPTS_FROM` | passes | unchanged (no Fable check) |

Mechanical delta reviews (RT-6) need no gate change: the gate's patch-id check already passes an `update-branch`. Tests:
`scripts/test_review_tiers.py` `ClassTable`, `FableRule`, the 84-cell matrix (tier 1/2/3P/3M × 0/1/2 files × 7 kinds incl. no-Fable and
Fable-author pairs) and `WiringV26`.

**v2.0 (25A, Jon LEDGER-25A row 83, M7): background main-CI watch + pipelined prepare.**

| | v1.3 (before) | v2.0 (after) |
|---|---|---|
| Claim held through | update-branch → PR CI (10–20 min) → DRY_RUN → merge → RELEASE → main-CI watch (≤ 40 min) | (prepared PR) base-CI wait → DRY_RUN → merge → RELEASE; main CI is watched detached |
| Next PR's update-branch + PR CI | only after the previous run exits | `prepare <pr> <sha>` any time (no claim, no #414 read/post, no un-draft, no gate, no window/freeze check) |
| Main CI after a merge | foreground, exit 9 RED / 10 unknown | detached `watch <merge sha>`: appends `epoch sha STATE detail` to `$BASE/mainci.log`, posts `MAINCI <tag> <sha> green\|RED\|unknown <detail>` on #414; run exits 0 after RELEASE (`MAINCI_WATCH=fg` = old behaviour) |
| "Main is red" at a new claim | operator memory | re-derived every claim: GitHub check-runs of the current `v3/main` head **and** MAINCI records (#414 two-page window + local log); RED → **exit 15**, nothing posted |
| Merge onto pending main | possible (watch ran after RELEASE) | refused: under the live claim the run waits (≤ claim − 5 min, `BASE_WAIT_SECS`) for the head's CI to be complete and green; pending / unreadable / timeout → RELEASE + **exit 14** |

Operator loop (one session; all sessions use the same commands):

```sh
SESSION_TAG=25A scripts/session-merge.sh 601 <sha601> r1.md r2.md      # merges, RELEASEs, starts the background watch on the merge sha
SESSION_TAG=25A scripts/session-merge.sh prepare 602 <sha602>          # meanwhile: update-branch + PR CI for the next PR (no claim)
SESSION_TAG=25A scripts/session-merge.sh 602 <sha602> r1.md r2.md      # short claim: waits for #601's main CI green, then DRY_RUN + merge
```

- **Main RED rule** (claim and merge step): RED when (a) the head's check-runs have any completed run that is not success/skipped/neutral
  (even while others still run), (b) the latest MAINCI record for the head says `RED`, or (c) the latest MAINCI record of any sha says
  `RED` and the head is not yet green. A later `MAINCI … green` for the same sha clears (b): after a runner-error job is re-run green,
  run `watch <head sha>` once. v2.3.1: check-runs of `.github/workflows/deploy.yml` runs (matched by `check_suite.id` against REST
  `actions/runs?head_sha=`) are ignored, and per check name only the latest run by `completed_at` counts (a run still in progress
  is the latest; on a tie a failure wins); any other failing check-run, required or not, is still RED. v2.4 (tightening only;
  AGENTIC-ADOPTION-PLAN v1.1 rank 4): each **required** check is also judged by **provenance**: it must come from the newest
  `.github/workflows/ci.yml` run with event `push`, branch `v3/main` and `head_sha` = the judged sha (REST `actions/runs?head_sha=`,
  `check_suite_id`; newest per name by check-run id inside that suite, so a re-run attempt supersedes the earlier one). HOLD (pending,
  never green): no such run, the run queued/in_progress, zero check-runs in its suite, a required check missing there or not completed.
  BLOCK (RED): that check concluded failure, cancelled, timed_out, skipped, neutral, action_required or stale. Same-name checks of
  another suite / workflow / event (merge_group, workflow_dispatch, pull_request) / sha never satisfy a required check. A deploy run
  with a null `check_suite_id` no longer drops suite-less check-runs (#885 residue); fail closed: with such a null AND a suite-less
  check-run present, any failing non-deploy check-run reads `red-partial deploy-suite-null` and otherwise `pending N
  deploy-suite-null` (never green; also for PR CI). A provenance read error is `unknown read-error`, but a `red-partial` stays
  RED (`… prov-read-error`). A required check added to the ruleset that ci.yml does not produce on push HOLDs every merge
  (`prov:<name>=missing`) until ci.yml produces it. PR CI (`prepare`, the PR head) is not provenance-judged. Pending/unknown main CI does **not** block the claim (the claim is what lets the pipelined PR wait); it
  blocks the merge (fail closed).
- **"Green" (v2.1):** every required check of the `v3/main` ruleset (`gh api repos/JDC000000/stem-loops/rules/branches/v3/main`, contexts of
  `required_status_checks`; a named fallback list in the script if unreadable; `Browser journeys (real Chromium)` always) is present **by
  name** with conclusion `success`, at least 10 check-runs exist (floor), none is still running and none failed. Every page of
  check-runs is read (`per_page=100&page=N`). PR CI, the merge-step base gate and `watch` all use this rule.
- **Fix/revert of a red main (M-5):** `REDFIX=<full sha of the red v3/main head>` waives that head's RED at the claim and at the merge
  step for that one run; any other sha is refused (exit 15). v2.1: the PR title must start with `Revert ` or `fix(main-red)` (else exit 15),
  and the merge step waives only a **complete** red (runs still in progress: it waits, then exit 14).
- **TOCTOU (v2.1):** `v3/main` is re-read right before the real gate run (the PUT merge); if it moved since the base gate, the run
  RELEASEs and exits 14 (re-run).
- The background watch is a detached copy of the script (`$BASE/mainci/watch-<sha>.sh`, log `…/watch-<sha>.log`). It dies at a box
  restart or the 2-hour limit (SL1/SL8); nothing depends on it finishing: GitHub check-runs are re-read at every claim and merge step.

- **Protocol** (one marked CONFIG section in the script; `PROTOCOL 2026-11-28` (v1.1, Jon L6, LEDGER-24A row 10), valid to 2026-12-19T00:00Z = 2026-12-18 17:00 Vancouver,
  after which every claim is refused until the section is renewed by PR): an **A**, **B** or **C** session may claim **at any time** (v1.5, LEDGER-25A row 83:
  the separate A/B merge time blocks are gone) **except** that **all** refuse a window touching
  a DEPLOY slot (18:00–18:30Z, 23:00–23:30Z) and any other session's live CLAIM/DEPLOY (untagged lines count as another session's).
  Freeze: any session's PR with an `apps/` or `packages/` file or a root lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`,
  `uv.lock`, `poetry.lock`, `requirements*.txt`; `FROZEN_RE`, v1.3, audit F-V1 ii) from 2026-11-30T01:00Z (Sun 11-29 18:00 Vancouver; v1.2, Jon L12) until 2026-11-30T17:00Z (`FREEZE_AT`, `FREEZE_END`; v1.4: ended early at Jon's request, 11-30 09:52 Vancouver,
  LEDGER-25A row 69, Mon 10:00 Vancouver; was 12-03T01:00Z) unless `BLOCKER=<issue>`; a listing of 100+ files counts as apps (fail closed).
- **Shared files (v1.1):** before claiming, prints `WARNING: open PR #N also changes: <files>` for every other open PR that changes a file this
  PR changes. A warning only: it never refuses, and an unreadable listing is reported (`WARN shared-file check skipped …`) and skipped.
- **CI watch:** PR CI (and, in `watch` / `MAINCI_WATCH=fg`, main CI) is awaited up to `CI_WATCH_SECS` = 2400 s (40 min) before `unknown`.
- **Unread-note guard:** before claiming and again before the gate, every comment of #414's last two pages whose first line starts with
  `NOTE`, `PROTOCOL` or `QUEUE` (case-insensitive, after markdown markup), posted at/after the cutoff, not by this session (first-line
  token 2 is exactly the own tag: write notes as `NOTE <author-tag> -> <reader-tag>[, <reader-tag>…]: …`, e.g. `NOTE 23B -> 23A: hold #500`, never `NOTE <reader> <- <author>`; `NOTE 23B: …` is not exempt for 23B) and not covered by an `ACK <own tag> <id>[,<id>…]` line (any line of any comment) stops the run with **exit 13**,
  printing id + first line. Read it, then `ack` it. An ACK of another id, or another session's ACK, does not count.
  `ack` refuses (exit 2, nothing posted) any id that is not a NOTE/PROTOCOL/QUEUE comment of the last two pages. The trap's
  `INFO <tag> #P window abandoned …` post is neither a protocol line nor a note, so it needs no ACK.
- **First adoption:** the first run exits 13 until every older NOTE/PROTOCOL/QUEUE line in the two-page window is ACKed. Either read and
  `ack` them, or, once they are read, run with `ACK_SINCE=<ISO time of adoption>` (e.g. `ACK_SINCE=2026-11-25T23:00:00Z`) so only later notes count.
- The dry run passes only if the gate exits 0 **and** prints the exact line `DRY_RUN fail=0 (no merge)`.
- **Env:** `SESSION_TAG` (required, `^[0-9]{2}[ABC]$`; C since v2.4.1, held for Jon) · `BASE` (default `/home/claude/s23`) · `JON_ROW` (default 95) ·
  `ALLOW_WINDOW` (**obsolete since v1.5**: accepted with any value so old commands keep working, ignored, never required; there is no A/B block rule left to waive) ·
  `BLOCKER=<issue>` · `ACK_SINCE=<ISO time>` (note cutoff; default = oldest comment in the two-page window) · v2.0: `REDFIX=<sha>` ·
  `MAINCI_WATCH=bg|fg` (default bg) · `BASE_WAIT_SECS` (merge-step wait cap, default `CI_WATCH_SECS`).
- **Exit codes:** 0 merged, background watch started (fg: and main CI green; `ack`/`prepare`/`watch`: done, green) · 2 usage ·
  3 window busy / protocol / freeze · 4 un-draft refused · 5 update-branch (prepare: also head is not the reviewed sha or a descendant;
  merge: behind main after the base wait) · 6 PR CI not green · 7 DRY_RUN fail or gate fetch failed · 8 merge failed · 9 main CI RED
  (`watch` / fg; stop all merges, M-5) · 10 main CI unknown (`watch` / fg, or the background watch could not start: run `watch` by hand) ·
  11 #414 / v3/main head unreadable or a #414 post failed · 12 merged but RELEASE post failed (post by hand) · 13 unread #414 note ·
  **14** v3/main head CI not complete+green at the merge step, REDFIX head red but not complete, or v3/main moved before the real gate (RELEASEd, not merged; re-run) · **15** v3/main RED (claim refused, or
  merge step refused after RELEASE): STOP ALL MERGES (M-5); only the fix/revert PR runs, with `REDFIX`. · 16–19 queue mode (script header) ·
  **20** (v2.5) review tier 3 with one review file · **21** (v2.5) MODELS receipts refused (v2.6: also a missing Fable receipt on 3M / 3P / triggered tier 1-2).
- #414 pages are written to files, never argv; every #414 post reads back after an error before retrying (no double CLAIM/RELEASE/ACK);
  a trap RELEASEs the claim on any exit (not on kill -9 or a restart: release by hand).
- Tests: `python3 -m pytest scripts/test_session_merge.py -q` (offline; `gh`, `date`, `sleep` stubbed via PATH; claims at any time for A, B and C,
  DEPLOY slots (half-open edges), `ALLOW_WINDOW` ignored, live/untagged claims, unread notes + ACK, `ack` 5xx read-back, freeze with/without `apps/`, `packages/` or root-lockfile files, freeze end, protocol expiry,
  shared-file warning, CI watch length; v2.0: main-RED claim gate from GitHub / #414 / local records, REDFIX (+ title guard, completeness), merge-step base wait, required checks by name + count floor + pagination, TOCTOU re-read,
  `prepare` (no claim, no post), `watch`, background watch). Not yet run by ci.yml (it lists other `scripts/test_*.py`).
