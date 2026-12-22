# AGENTS.md history and incident narrative

Moved word for word out of the root `AGENTS.md` by AMD step 1 (Jon, 29A-AMD: "Step 1 moves history and incident narrative to docs/history/ with no rule text changed"). This file holds no rules; `AGENTS.md` is canonical. Each heading names the `AGENTS.md` section the text came from and its line range at `v3/main` 2ff510d.

<a id="s11-intro-21-incident"></a>

## §11 Merge Safety Rules: Opening narrative: the #21 CI-bypass incident

From `AGENTS.md` §11 Merge Safety Rules, line 189-195 at 2ff510d.

The session that landed PRs #16–#26 used `gh pr merge --admin --squash` to
bypass CODEOWNERS self-approval and required-check name mismatches. That is
the intended use — the author-is-reviewer deadlock is why `--admin` exists.
But on PR #21 it also bypassed THREE FAILING status checks (Fixture pipeline,
Tests, Lint) and shipped a migration that broke CI on `v3/main` for every
subsequent PR. Hotfix PR #27 restored green CI. These rules exist so that
cannot recur.

<a id="ag4-private-postgres-row-43"></a>

## Running agents (AG1-AG9), AG4: Private Postgres: the LEDGER-27B row 43 incident

From `AGENTS.md` Running agents (AG1-AG9), AG4, line 176 at 2ff510d.

: a reviewer's `worker.migrate` reached another reviewer's server on port 54890

<a id="ag9-row-108"></a>

## Running agents (AG1-AG9), AG9: AG9: the LEDGER-27B row 108 incident

From `AGENTS.md` Running agents (AG1-AG9), AG9, line 185 at 2ff510d.

: briefs said 60 withDom files after #920 made it 61

<a id="owed-work-guard-27b-idle"></a>

## §11 / M-SA, Owed-work guard: Owed-work guard: the 27B idle incident

From `AGENTS.md` §11 / M-SA, Owed-work guard, line 398 at 2ff510d.

: 27B went idle for ~34 h (12-12 05:10Z to 12-13 15:11Z) with a worker deploy owed for three money merges (#890 #903 #905), missed both 12-12 DEPLOY slots, and did not see `v3/main` go RED at its own merge `bbdc5ae` (27A fixed it in #913)

<a id="m7-landed-why-bot-actor"></a>

## §11 / M-7 status, 2026-11-06: M-7 LANDED: why the Bot actor is the evidence

From `AGENTS.md` §11 / M-7 status, 2026-11-06, line 318-322 at 2ff510d.

That is the field no amount of timing evidence could supply. Until #161,
every auto-merge read `JDC000000` / type `User`, because the workflow fell
back to `BOT_TOKEN` and the API cannot distinguish "Jon's PAT used by
Actions" from "Jon clicked merge". A `Bot` actor can only come from the App
installation token.

<a id="m7-landed-pem-failure"></a>

## §11 / M-7 status, 2026-11-06: M-7 LANDED: the PEM-framing failure

From `AGENTS.md` §11 / M-7 status, 2026-11-06, line 324-332 at 2ff510d.

**The failure, for the record:** `APP_ID` and `APP_PRIVATE_KEY` both existed
as repository secrets and the App was correctly installed with
contents + pull_requests read/write — but the stored PEM had been pasted
**without its `-----BEGIN RSA PRIVATE KEY-----` and `-----END ...-----`
lines**. Those are the PEM framing, not decoration; without them the key does
not parse, `create-github-app-token` fails, and `continue-on-error: true`
converts that into a silent fallback. Three of issue #143's four suspected
causes had already been eliminated; this was the fourth, and it was invisible
in the UI because GitHub never displays a stored secret.

<a id="r7-pairing-note-row-203"></a>

## M-9, R-7 pairings: R-7 pairings: the 2026-12-07 pairing note (row 203)

From `AGENTS.md` M-9, R-7 pairings, line 562 at 2ff510d.

(the 2026-12-07 pairing note that allowed an opus reviewer on an opus PR was wrong; a sonnet second review then found a real money bug, row 203)

<a id="m9-brief-session-8"></a>

## M-9, Every brief must give the reviewer: Every brief: the session 8 stale-tree incident

From `AGENTS.md` M-9, Every brief must give the reviewer, line 605 at 2ff510d.

(session 8: a reviewer read a stale tree and refuted three *true* claims)

<a id="m9-why-90-bar-replaced"></a>

## M-9: Why the ≥90 bar was replaced

From `AGENTS.md` M-9, line 593-601 at 2ff510d.

**Why the ≥90 bar was replaced.** It ran seven rounds on the drift gate:
84 → 88 → 89 → 89 → 86 → 85 → 86. Rounds 1–3 and 6 found real, unobvious
defects — round 6's was that `FATAL:` is the server's *localized* severity,
so the whole message-matching approach could not work in any language. But
rounds 4, 5 and 7 mostly found defects **in the previous round's fix**. The
number created an incentive to keep editing an artifact that was already
correct, and each edit was a fresh chance to introduce something. Round 7
met both conditions above at a score of 86, and that was the right moment to
stop. A bar you can hit by churning is measuring the wrong thing.

<a id="m9-why-hard-rule"></a>

## M-9: Why this is a hard rule

From `AGENTS.md` M-9, line 613-623 at 2ff510d.

**Why this is a hard rule.** Session 9 shipped two CI gates, both verified
against a real database in both directions and believed correct. Round 1
scored **84** and found nine defects, including a migration role that was
not the database owner — which made migration 011's `GRANT USAGE ON SCHEMA
public` execute as `WARNING: no privileges were granted`, swallowed by
psycopg, green chain, wrong ACL. A silent no-op inside the gate built to
catch silent no-ops. Round 2 scored **88** and found a **false green**: a
`--allow-unreachable` flag returning exit 0 for a database that answered
but whose ledger could not be read. Neither round found a typo. Both found
what the author could not see because he had decided what the code meant
before writing it.

<a id="m10-what-it-bought"></a>

## M-10: What it bought, within two minutes of being granted

From `AGENTS.md` M-10, line 763-771 at 2ff510d.

**What it bought, within two minutes of being granted.** An open question
about whether the four Stripe repo secrets existed — which had been queued
for Jon to check by hand and was blocking a merge — was settled by reading
one job log: `Expected source: migration 020 seed` / `OK: all credit pack
prices match Stripe`. That proved the Stripe secrets DO exist (the job runs
`STRICT_RECON=1`, which exits 2 without them) and that
`DATABASE_URL_CREDIT_PACKS_RO` does NOT. The second fact retroactively
justified removing a `ci.yml` secret mapping: had it stayed, every PR would
have gone red. Two facts, one log, no screenshots.
