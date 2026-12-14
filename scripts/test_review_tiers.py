"""Review tiers + MODELS receipts (session-merge.sh v2.6, or4-merge.sh v3.9; AGENTS.md "Review tiers (R-T v2)").

v2.6 (R-T v2, Jon L10): tier 3 is split into 3M (money / gate / CI / rules) and 3P (tier3_class, ClassTable); a Fable receipt is required
on 3M always, on 3P unless the author is Fable, and on tier 1/2 with a risk trigger (label fable-trigger / FABLE_TRIGGER); legacy pairs
before GATE_RECEIPTS_FROM are unchanged (FableRule, the 4-tier x 7-kind matrix, WiringV26).

Offline, stdlib unittest. Three layers:
- library tables: `review_tier` (tier from paths / labels / title / MONEY), `receipts_check` (count by tier + MODELS receipts) and the
  #858 money exclusion (`money_paths` of or4-merge.sh), each sourced in library mode (SM_LIB=1 / OR4_LIB=1);
- the ACCEPTANCE MATRIX: tier 1/2/3 x 0/1/2 review files x (good, same-family, haiku, duplicate run id, missing MODELS line), each cell an
  end-to-end session-merge.sh run with the test_session_merge.py stubs (gh/date/sleep/git), expected exit code per cell;
- wiring: the #858 PR, renames, labels, an unreadable PR, the legacy transition (GATE_RECEIPTS_FROM), the pre-gate re-read raising the tier,
  and a one-file tier-1 merge that passes the gate three arguments and posts one review.
Run: python3 -m pytest scripts/test_review_tiers.py -q
"""
import os
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

import test_session_merge as tsm

HERE = os.path.dirname(os.path.abspath(__file__))
SM = os.path.join(HERE, "session-merge.sh")
OR4 = os.path.join(HERE, "or4-merge.sh")
FROM = tsm.ts("2026-12-16T00:00:00Z")          # GATE_RECEIPTS_FROM in session-merge.sh
AFTER = tsm.ts("2026-12-20T15:00:00Z")         # receipts required (no DEPLOY slot, protocol valid)
BEFORE = tsm.ts("2026-12-15T15:00:00Z")        # legacy two-file window
EARLY = tsm.ts("2026-01-01T00:00:00Z")         # long before GATE_RECEIPTS_FROM and before any real run date

PR858 = ["apps/web/src/components/play/PlayerScreen.tsx", "apps/web/src/components/play/Transport.tsx",
         "apps/web/test/player-retry-focus.test.mjs"]


def lib(code, *args, env=None):
    e = {k: v for k, v in os.environ.items() if k not in ("MONEY", "SM_LIB", "OR4_LIB")}
    e.update(env or {})
    return subprocess.run(["bash", "-c", f'SM_LIB=1 . "{SM}" || exit 99\n{code}', "bash", *args],
                          capture_output=True, text=True, errors="replace", env=e)


def models(rev, auth, run):
    return f"MODELS: reviewer {rev} author {auth} run {run}"


class Files:
    def __init__(self):
        self.d = tempfile.mkdtemp()
        self.n = 0

    def review(self, *lines):
        self.n += 1
        p = os.path.join(self.d, f"r{self.n}.md")
        with open(p, "w", newline="") as f:
            f.write("".join(x + "\n" for x in ("VERDICT: PASS 95 HEAD 0123456", "body",) + lines))
        return p

    def paths(self, paths):
        self.n += 1
        p = os.path.join(self.d, f"p{self.n}")
        with open(p, "wb") as f:
            f.write(b"".join((x.encode() if isinstance(x, str) else x) + b"\0" for x in paths))
        return p


class TierTable(unittest.TestCase):
    """review_tier: (paths, labels, title, MONEY) -> tier. Fail closed: anything unreadable is tier 3."""
    ROWS = [
        # tier 1: docs / markdown / CSS / images / test files only
        (["docs/notes.md"], 1), (["apps/web/README.md"], 1), (["apps/web/src/app/globals.css"], 1), (["docs/design/a.png"], 1),
        (["apps/web/test/landing-copy.test.mjs"], 1), (["apps/web/src/components/x/__tests__/y.tsx"], 1),
        (["docs/a.md", "apps/web/test/x.test.ts", "apps/web/src/x.module.css"], 1),
        (["apps/web/test/player-retry-focus.test.mjs"], 1),                      # #858 test file alone: not money, tests-only
        (["packages/ui/src/retry.test.ts"], 1),
        (["apps/web/test/player-retry-retry.test.mjs"], 1),                      # sonnet R1 S9: every "retry" is dropped, not the first
        # tier 2: web logic, not money
        (["apps/web/src/lib/play/engine.ts"], 2), (["apps/web/src/components/play/Transport.tsx"], 2),
        (PR858, 2),                                                               # the #858 PR: tier 2, not money
        (["docs/a.md", "apps/web/src/lib/seo/meta.ts"], 2), (["packages/web-browser-gate/journeys/j13-retry.mjs"], 3),
        (["apps/training/model/cqt_plan.py"], 2), (["requirements-dev.in"], 2),
        # tier 3: money, worker, auth, migrations, scripts/**, .github/**, AGENTS.md (and every protected path)
        (["scripts/x.sh"], 3), (["scripts/test_x.py"], 3), (["scripts/README-or4.md"], 3), (["AGENTS.md"], 3), (["apps/x/AGENTS.md"], 3),
        ([".github/workflows/ci.yml"], 3), ([".github/CODEOWNERS"], 3), (["CLAUDE.md"], 3), (["docs/skills/a/SKILL.md"], 3),
        (["apps/worker/src/worker/models.py"], 3), (["apps/worker/tests/test_retry.py"], 3), (["APPS/WORKER/x.py"], 3),
        (["apps/worker/README.md"], 3), (["pnpm-lock.yaml"], 3), (["requirements.txt"], 3),
        (["apps/worker/migrations/050_x.sql"], 3), (["migrations/001.sql"], 3),
        (["apps/web/src/lib/auth/session.ts"], 3), (["apps/web/src/middleware.ts"], 3), (["apps/web/src/lib/pricing.ts"], 3),
        (["apps/web/src/app/api/checkout/route.ts"], 3), (["apps/web/test/job-retry.test.mjs"], 3),
        (["apps/web/test/toolform-retry-reuses-job.test.mjs"], 3), (["apps/web/test/refund-retry.test.mjs"], 3),
        (["apps/web/src/lib/job-retry-info.ts"], 3), (["apps/web/test/retry/x.test.ts"], 3), (["docs/secrets.md"], 3),
        (PR858 + ["apps/web/src/lib/job-retry-info.ts"], 3),                       # #858 test + a real money path: money
        (["docs/a.md", "apps/worker/x.py"], 3), (["apps/web/test/café.test.mjs"], 3), ([b"docs/caf\xe9.md"], 3),
        ([], 3),
        # R1 fable B2: job named in a directory stays money (the keep-list is matched against the full path)
        (["apps/web/src/lib/jobs/retry-policy.test.ts"], 3), (["apps/web/test/jobs/retry.test.mjs"], 3),
    ]
    # R1 fable B1: access-control / CI-definition paths outside PROTECTED_RE and MONEY_RE (TIER3_EXTRA_RE, case-insensitive)
    EXTRA3 = ["apps/web/src/lib/admin/gate.ts", "apps/web/src/lib/admin/allowlist.ts", "apps/web/src/app/admin-tools/page.tsx",
              "apps/web/src/lib/same-origin.ts", "apps/web/src/lib/Same-Origin.ts", "apps/web/src/lib/csrf.ts",
              "apps/web/package.json", "package.json", "packages/ui/package.json", "pnpm-workspace.yaml", ".npmrc",
              "Makefile", "makefile", ".githooks/pre-commit", "docker-compose.yml", "docker-compose.dev.yaml",
              "packages/web-browser-gate/journeys/run.mjs", "packages/web-browser-gate/stack/start.sh",
              "packages/web-browser-gate/scripts/x.mjs", "apps/web/next.config.js", "apps/web/next.config.mjs", "next.config.ts",
              "apps/web/test/admin/gate.test.mjs",
              # R2 (sonnet R1 B1, fable R2 N1, sentry N-c): web API routes, *-server libs, app-url / youtube-url, lint / typecheck / build
              # inputs, the types codegen scripts and the Sentry PII config
              "apps/web/src/lib/set-lists-server.ts", "apps/web/src/lib/practice-events-server.ts", "apps/web/src/app/api/set-lists/[id]/route.ts",
              "apps/web/src/app/api/history/route.ts", "apps/web/src/app/api/history/set-cookie/route.ts",
              "apps/web/src/app/api/chord-edits/route.ts", "apps/web/src/app/api/events/route.ts", "apps/web/src/app/api/demos/route.ts",
              "apps/web/src/lib/app-url.ts", "apps/web/src/lib/youtube-url.ts", "apps/web/.eslintrc.json", "apps/web/eslint.config.mjs",
              "apps/web/tsconfig.json", "packages/types/tsconfig.json", "tsconfig.base.json", "apps/training/pyproject.toml",
              "packages/types/scripts/codegen.mjs", "packages/types/scripts/codegen.py", "apps/web/sentry.edge.config.ts",
              "apps/web/sentry.server.config.ts", "apps/web/src/lib/sentry-options.ts",
              # R3 fable: extension, depth and anchor breadth of the R2 alternatives
              "apps/web/src/lib/x-server.tsx", "apps/web/src/lib/x-server.mjs", "apps/web/src/lib/x-server.cjs",
              "app-url.ts", "packages/ui/src/youtube-url.tsx", "apps/web/src/lib/app-url.mjs",
              "apps/web/src/app/api/history/verify.ts", "apps/web/src/app/api/demos/route.js", "apps/web/src/app/api/README.txt",
              ".eslintrc.cjs", "eslint.config.js", "pyproject.toml", "packages/types/scripts/lib/x.sh",
              "apps/web/sentry.client.options.ts", "sentry.server.config.mjs", "packages/ui/sentry.client.config.js",
              "apps/web/src/sentry-options/index.ts"]

    def tier(self, paths, labels="", title="", env=None):
        f = Files().paths(paths)
        p = lib('review_tier "$1" "$2" "$3"', f, labels, title, env=env)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout.strip()

    def test_table(self):
        for paths, want in self.ROWS:
            with self.subTest(paths=paths):
                out = self.tier(paths)
                self.assertEqual(out.split()[0], str(want), out)
        for path in self.EXTRA3:
            with self.subTest(extra3=path):
                self.assertEqual(self.tier([path]), "3 access-control/CI definition: " + path)
                self.assertEqual(self.tier(["docs/a.md", path])[0], "3")
        for path in ("apps/web/src/components/AdminBadge.tsx", "apps/web/src/lib/package-json.ts", "apps/web/src/lib/origin.ts",
                     "apps/web/src/lib/server-x.ts", "apps/web/src/components/app-url-copy.tsx",   # R2 near-misses (sonnet R1 B1)
                     "apps/web/src/components/x-server.tsx",                                        # *-server only under lib/
                     "apps/web/src/docs/x.ts"):                                                     # sonnet R1 S23: ^docs/ is anchored
            with self.subTest(extra3_not=path):
                self.assertEqual(self.tier([path])[0], "2")

    def test_labels_title_money_raise_only(self):
        docs = ["docs/a.md"]
        self.assertEqual(self.tier(docs, labels="x,needs-jon-approval")[0], "3")
        self.assertEqual(self.tier(docs, labels="Needs-Jon-Approval")[0], "3")                # R1 fable F2: any case
        self.assertEqual(self.tier(docs, title="[Billing] copy")[0], "3")
        self.assertEqual(self.tier(docs, labels="documentation", title="docs: x")[0], "1")
        for v, want in (("1", "3"), ("yes", "3"), ("0", "1"), ("", "1")):
            with self.subTest(MONEY=v):
                self.assertEqual(self.tier(docs, env={"MONEY": v})[0], want)
        self.assertEqual(self.tier(["scripts/x.sh"], env={"MONEY": "0"})[0], "3")   # MONEY=0 never lowers

    def test_gate_library_missing_or_broken_is_tier_3(self):
        f = Files()
        empty = f.paths([])
        os.truncate(empty, 0)
        stub = os.path.join(f.d, "or4-merge.sh")
        with open(stub, "w") as h:
            h.write("true\n")                                   # sources fine, defines nothing
        p = f.paths(["docs/a.md"])
        errs = []
        for name, body in (("money_paths rc 2", "protected_match(){ return 1; }\nmoney_paths(){ return 2; }\n"),
                           ("protected_match rc 2", "protected_match(){ return 2; }\nmoney_paths(){ return 1; }\n")):
            e = os.path.join(f.d, name.replace(" ", "_") + ".sh")
            with open(e, "w") as h:
                h.write(body)                                   # R1 fable F9/F10: a gate library function error is tier 3
            errs.append(f'SM_GATE_LIB={e}; review_tier "$1" "" ""')
        for code in [f'SM_GATE_LIB={f.d}/nope.sh; review_tier "$1" "" ""', f'SM_GATE_LIB={stub}; review_tier "$1" "" ""',
                     'SM_GATE_LIB=; review_tier "$1" "" ""'] + errs:
            with self.subTest(code=code):
                out = lib(code, p).stdout.strip()
                self.assertEqual(out[0], "3", out)
        self.assertEqual(lib('review_tier "$1" "" ""', empty).stdout.strip(), "3 no changed-file list")


class ClassTable(unittest.TestCase):
    """v2.6 tier3_class: (paths, title, MONEY) -> M or P. Fail closed: anything unreadable is M."""
    M = ["scripts/session-merge.sh", "scripts/or4-merge.sh", "scripts/safe_merge.sh", "scripts/README-or4.md", "scripts/_gate_exit.py",
         "scripts/check_merge_gate.py", "scripts/check_protocol_expiry.py", "scripts/ci_green_gate.py", "scripts/ci_advisory.py",
         "scripts/test_or4_merge.py", "scripts/test_session_merge.py", "scripts/test_review_tiers.py", "scripts/test_ci_merge_group.py",
         "scripts/test_chord_chip_path_gate.py", "scripts/agent_readonly_guard.py", "scripts/test_settings_deny.py",
         "scripts/deploy_should_skip.py", "scripts/test_browser_journeys_shards.py", "scripts/fixtures/session_merge_main_x.json",
         "SCRIPTS/Session-Merge.sh", ".github/workflows/ci.yml", ".github/workflows/new.yml", ".github/CODEOWNERS", ".github/dependabot.yml",
         "CODEOWNERS", "docs/CODEOWNERS", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks.json", "AGENTS.md",
         "package.json", "apps/web/package.json", "pnpm-workspace.yaml", ".npmrc", "Makefile", ".githooks/pre-commit",
         "docker-compose.yml", "packages/web-browser-gate/journeys/run.mjs", "apps/web/next.config.mjs", "apps/web/.eslintrc.json",
         "apps/web/eslint.config.mjs", "tsconfig.base.json", "apps/training/pyproject.toml", "packages/types/scripts/codegen.py",
         # money (or4-merge.sh money_paths, incl. non-ASCII)
         "apps/web/src/lib/pricing.ts", "apps/web/src/app/api/checkout/route.ts", "apps/worker/src/worker/pipeline/x.py",
         "apps/web/test/job-retry.test.mjs", "apps/web/src/lib/auth/session.ts", "supabase/migrations/050_credits.sql",
         "apps/web/test/café.test.mjs",
         # fable R1 F10: TIER3M_RE is case-insensitive (GNU make reads `makefile`; case-insensitive checkouts); no money word in these
         "makefile", "agents.md", ".GitHub/workflows/ci.yml", ".Claude/Settings.json", "Package.json", "scripts/OR4-merge.sh"]
    P = ["apps/worker/src/worker/models.py", "apps/worker/README.md", "pnpm-lock.yaml", "requirements.txt", "migrations/001.sql",
         "apps/x/AGENTS.md", "CLAUDE.md", "docs/skills/a/SKILL.md", ".claude/agents/r.md", ".mcp.json", "scripts/modal_train.sh",
         "scripts/smoke_prod_web.mjs", "scripts/test_x.py", "scripts/perf/x.mjs", "apps/web/src/lib/admin/gate.ts",
         "apps/web/src/lib/csrf.ts", "apps/web/src/app/api/history/route.ts", "apps/web/src/lib/set-lists-server.ts",
         "apps/web/sentry.server.config.ts", "apps/web/src/lib/sentry-options.ts", "apps/web/src/middleware.ts",
         "apps/web/test/player-retry-focus.test.mjs"]

    def cls(self, paths, title="", env=None, code='tier3_class "$1" "$2"'):
        p = lib(code, Files().paths(paths), title, env=env)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout.strip()

    def test_table(self):
        for path in self.M:
            with self.subTest(m=path):
                self.assertEqual(self.cls([path])[0], "M", path)
                self.assertEqual(self.cls(["apps/worker/x.py", path])[0], "M", path)   # any M path makes the PR 3M
        for path in self.P:
            with self.subTest(p=path):
                self.assertEqual(self.cls([path]), "P protected, not money/gate/CI/rules")
        self.assertEqual(self.cls([".github/workflows/ci.yml"]), "M gate/CI/rules: .github/workflows/ci.yml")
        self.assertEqual(self.cls(["apps/web/src/lib/pricing.ts"]), "M money: apps/web/src/lib/pricing.ts")

    def test_title_money_and_fail_closed(self):
        w = ["apps/worker/x.py"]
        self.assertEqual(self.cls(w, title="[Billing] x"), "M [billing] title")
        for v, want in (("1", "M"), ("yes", "M"), ("0", "P"), ("", "P")):
            with self.subTest(MONEY=v):
                self.assertEqual(self.cls(w, env={"MONEY": v})[0], want)
        f = Files()
        empty = f.paths([])
        os.truncate(empty, 0)
        self.assertEqual(lib('tier3_class "$1" ""', empty).stdout.strip(), "M no changed-file list")
        self.assertEqual(lib('tier3_class "$1" ""', os.path.join(f.d, "nope")).stdout.strip(), "M no changed-file list")
        stub = os.path.join(f.d, "lib.sh")
        with open(stub, "w") as h:
            h.write("true\n")
        bad = os.path.join(f.d, "bad.sh")
        with open(bad, "w") as h:
            h.write("money_paths(){ return 2; }\n")
        p = f.paths(w)
        for code in (f'SM_GATE_LIB={f.d}/nope.sh; tier3_class "$1" ""', f'SM_GATE_LIB={stub}; tier3_class "$1" ""',
                     f'SM_GATE_LIB={bad}; tier3_class "$1" ""', 'SM_GATE_LIB=; tier3_class "$1" ""'):
            with self.subTest(code=code):
                self.assertEqual(lib(code, p).stdout.strip()[0], "M")


class MoneyExclusion858(unittest.TestCase):
    """or4-merge.sh v3.9 money_paths: the ONE excluded shape (#858). Everything else that matched MONEY_RE still does."""
    ROWS = [
        ("apps/web/test/player-retry-focus.test.mjs", False), ("apps/web/test/Retry-Banner.test.tsx", False),
        ("packages/ui/src/retry.spec.ts", False), ("apps/web/src/components/x/RetryButton.test.cjs", False),
        ("apps/web/test/job-retry.test.mjs", True), ("apps/web/test/job-retry-pg.test.mjs", True),
        ("apps/web/test/toolform-retry-reuses-job.test.mjs", True), ("apps/web/test/refund-retry.test.mjs", True),
        ("apps/web/test/retry-checkout.test.mjs", True), ("apps/web/test/retry/x.test.ts", True),
        ("apps/web/test/account/retry.test.mjs", True), ("apps/web/test/café-retry.test.mjs", True),
        ("apps/worker/tests/test_retry.py", True), ("apps/web/test/test_retry.py", True), ("apps/web/src/lib/retry.ts", True),
        ("apps/web/src/lib/retry.test.ts.snap", True), ("apps/web/test/player-retry-focus.mjs", True),
        ("Apps/web/test/player-retry.test.mjs", True), ("packages/web-browser-gate/journeys/j13-retry.mjs", True),
        ("apps/web/test/subretryscription.test.mjs", True), ("apps/web/test/plan-retry.test.mjs", True),
        ("apps/web/src/lib/play/engine.ts", False), ("docs/notes.md", False),
        # R1 fable B2 / F15 / F16 / F18: job anywhere in the path (any case), the file-shape anchor, only "retry" is excluded
        ("apps/web/src/lib/jobs/retry-policy.test.ts", True), ("apps/web/test/jobs/retry.test.mjs", True),
        ("apps/web/test/JOB-retry.test.mjs", True), ("apps/web/test/Jobs/Retry.test.mjs", True),
        ("tools/apps/web/test/x-retry.test.mjs", True), ("apps/web/test/upload-flow.test.mjs", True),
        # sonnet R1 B2 / S9: "retry" is removed globally (sed g) before the MONEY_RE re-check
        ("apps/web/test/player-retry-retry.test.mjs", False),
    ]

    def test_table(self):
        for path, money in self.ROWS:
            with self.subTest(path=path):
                p = subprocess.run(["bash", "-c", f'OR4_LIB=1 . "{OR4}" || exit 99\nprintf "%s\\0" "$1" | money_paths | grep -q .',
                                    "bash", path], capture_output=True, text=True)
                self.assertEqual(p.returncode == 0, money, (path, p.stderr))

    def test_list_keeps_other_money_paths(self):
        p = subprocess.run(["bash", "-c", f'OR4_LIB=1 . "{OR4}" || exit 99\nprintf "%s\\0" "$@" | money_paths', "bash",
                            "apps/web/test/player-retry-focus.test.mjs", "apps/web/src/lib/pricing.ts", "apps/web/test/job-retry.test.mjs"],
                           capture_output=True, text=True)
        self.assertEqual(p.stdout.splitlines(), ["apps/web/src/lib/pricing.ts", "apps/web/test/job-retry.test.mjs"])


class ReceiptsTable(unittest.TestCase):
    """receipts_check <now> <tier> <r1> [<r2>]: rc 0 ok, 20 count, 21 receipts."""

    def rc(self, now, tier, *files):
        p = lib('receipts_check "$@"', str(now), str(tier), *files)
        return p.returncode, p.stdout

    def test_rows(self):
        f = Files()
        F = models("fable", "opus", "run-fable-1")
        S = models("sonnet", "opus", "run-sonnet-1")
        good1, good2 = f.review(F), f.review(S)
        bare = f.review()
        rows = [
            ("ok pair", AFTER, 3, [good1, good2], 0),
            ("ok single tier 1", AFTER, 1, [good1], 0), ("ok single tier 2", AFTER, 2, [good1], 0),
            ("single tier 3", AFTER, 3, [good1], 20), ("single tier empty", AFTER, "", [good1], 20), ("single tier x", AFTER, "x", [good1], 20),
            ("haiku author ok", AFTER, 3, [f.review(models("fable", "haiku", "h-run-1")), f.review(models("opus", "haiku", "h-run-2"))], 0),
            ("reviewer haiku", AFTER, 3, [f.review(models("haiku", "opus", "run-h-1")), good2], 21),
            ("reviewer haiku single", AFTER, 1, [f.review(models("haiku", "opus", "run-h-1"))], 21),
            ("same as author", AFTER, 3, [f.review(models("opus", "opus", "run-o-1")), good2], 21),
            ("same as author single", AFTER, 2, [f.review(models("sonnet", "sonnet", "run-s-9"))], 21),
            ("author mismatch", AFTER, 3, [good1, f.review(models("sonnet", "fable", "run-s-2"))], 21),
            ("same reviewer family", AFTER, 3, [good1, f.review(models("fable", "opus", "run-fable-2"))], 21),
            ("same reviewer family tier 1", AFTER, 1, [good1, f.review(models("fable", "opus", "run-fable-2"))], 21),
            ("duplicate run id", AFTER, 3, [good1, f.review(models("sonnet", "opus", "run-fable-1"))], 21),
            ("missing one", AFTER, 3, [good1, bare], 21), ("missing single", AFTER, 1, [bare], 21),
            ("missing single before date", BEFORE, 1, [bare], 21),
            ("legacy pair before date", BEFORE, 3, [bare, f.review("other text")], 0),
            ("legacy pair at the date", FROM, 3, [bare, f.review("other text")], 21),
            ("legacy pair 1 s before", FROM - 1, 3, [bare, f.review("other text")], 0),
            ("half receipts before date", BEFORE, 3, [good1, bare], 21),
            ("bad receipts before date", BEFORE, 3, [f.review(models("haiku", "opus", "run-h-1")), f.review(models("sonnet", "opus", "x-run-2"))], 21),
            ("two MODELS lines", AFTER, 1, [f.review(F, F)], 21),
            ("decorated second line", AFTER, 1, [f.review(F, "**Models:** reviewer opus")], 21),
            ("indented copy", AFTER, 1, [f.review(F, "   MODELS: reviewer fable author opus run run-fable-1")], 21),
            ("lowercase", AFTER, 1, [f.review("models: reviewer fable author opus run run-fable-1")], 21),
            ("CRLF", AFTER, 1, [f.review(F + "\r")], 21),
            ("lone CR hides a line", AFTER, 1, [f.review(F + "\rMODELS: reviewer haiku author opus run zz-1")], 21),
            ("trailing text", AFTER, 1, [f.review(F + " extra")], 21),
            ("unknown family", AFTER, 1, [f.review(models("gpt", "opus", "run-g-1"))], 21),
            ("short run id", AFTER, 1, [f.review(models("fable", "opus", "r1"))], 21),
            ("run id with space", AFTER, 1, [f.review("MODELS: reviewer fable author opus run run 1")], 21),
            ("capital family", AFTER, 1, [f.review(models("Fable", "opus", "run-f-1"))], 21),
            # R1 fable F6 / F7: the haiku and author-family checks apply to the SECOND file too
            ("haiku second", AFTER, 3, [good1, f.review(models("haiku", "opus", "run-h-2"))], 21),
            ("second is author family", AFTER, 3, [good1, f.review(models("opus", "opus", "run-o-2"))], 21),
            ("haiku second before date", BEFORE, 3, [good1, f.review(models("haiku", "opus", "run-h-2"))], 21),
            # R1 fable F8: FF and VT end a line like CR does (a MODELS line hidden after one is counted)
            ("FF hides a line", AFTER, 1, [f.review(F + "\x0cMODELS: reviewer haiku author opus run zz-1")], 21),
            ("VT hides a line", AFTER, 1, [f.review(F + "\x0bMODELS: reviewer haiku author opus run zz-1")], 21),
            ("FF after text hides a line", AFTER, 1, [f.review(F, "note\x0cMODELS: reviewer haiku author opus run zz-1")], 21),
            ("VT after text hides a line", AFTER, 1, [f.review(F, "note\x0bMODELS: reviewer haiku author opus run zz-1")], 21),
            ("CR after text hides a line", AFTER, 1, [f.review(F, "note\rMODELS: reviewer haiku author opus run zz-1")], 21),
            # R1 fable F4: a non-numeric clock fails closed (receipts required)
            ("non-numeric clock", "abc", 3, [bare, f.review("other text")], 21),
            ("empty clock", "", 3, [bare, f.review("other text")], 21),
        ]
        for name, now, tier, files, want in rows:
            with self.subTest(name=name):
                rc, out = self.rc(now, tier, *files)
                self.assertEqual(rc, want, (name, out))

    def test_messages(self):
        f = Files()
        rc, out = self.rc(AFTER, 3, f.review(models("fable", "opus", "run-1x")), f.review(models("fable", "opus", "run-1x")))
        self.assertEqual(rc, 21)
        self.assertIn("same reviewer family (fable)", out)
        self.assertIn("same run id (run-1x)", out)
        rc, out = self.rc(AFTER, 3, f.review(models("fable", "opus", "run-1x")))
        self.assertEqual((rc, out.strip()), (20, "tier 3 needs TWO review files (R-T); got one"))
        # R1 fable F3: an unparsable GATE_RECEIPTS_FROM fails closed (receipts required even before the real date)
        bare, other = f.review(), f.review("other text")
        # (clock 2026-01-01, before any real "today": GNU date reads an empty string as today's midnight, so "" must not reach it)
        for frm, want in (("garbage", 21), ("", 21), ("2026-12-16T00:00:00Z", 0)):
            with self.subTest(GATE_RECEIPTS_FROM=frm):
                p = lib(f'GATE_RECEIPTS_FROM="{frm}"; receipts_check "$@"', str(EARLY), "3", bare, other)
                self.assertEqual(p.returncode, want, p.stdout)


class FableRule(unittest.TestCase):
    """v2.6 receipts_check: a Fable receipt on 3M (always), 3P (unless the author is Fable), tier 1/2 with RT_FABLE_TRIGGER."""

    def rc(self, now, tier, *files, trig=None):
        code = ("" if trig is None else f'RT_FABLE_TRIGGER="{trig}"; ') + 'receipts_check "$@"'
        p = lib(code, str(now), str(tier), *files)
        return p.returncode, p.stdout

    def test_rows(self):
        f = Files()
        FO, SO = f.review(models("fable", "opus", "r-fo-1")), f.review(models("sonnet", "opus", "r-so-1"))
        OH, SH = f.review(models("opus", "haiku", "r-oh-1")), f.review(models("sonnet", "haiku", "r-sh-1"))
        OF, SF = f.review(models("opus", "fable", "r-of-1")), f.review(models("sonnet", "fable", "r-sf-1"))
        FH = f.review(models("fable", "haiku", "r-fh-1"))
        bare, other = f.review(), f.review("other text")
        rows = [
            ("3M fable+sonnet", AFTER, "3M", [FO, SO], None, 0), ("3M sonnet+fable order", AFTER, "3M", [SO, FO], None, 0),
            ("3M no fable", AFTER, "3M", [OH, SH], None, 21), ("3M fable author", AFTER, "3M", [OF, SF], None, 21),
            ("3M haiku author with fable", AFTER, "3M", [FH, OH], None, 0),
            ("plain 3 = 3M", AFTER, 3, [OH, SH], None, 21), ("unknown tier = 3M", AFTER, "x", [OH, SH], None, 21),
            ("empty tier = 3M", AFTER, "", [OH, SH], None, 21),
            ("3P fable+sonnet", AFTER, "3P", [FO, SO], None, 0), ("3P no fable", AFTER, "3P", [OH, SH], None, 21),
            ("3P fable author opus+sonnet", AFTER, "3P", [OF, SF], None, 0),
            ("3P fable author with trigger", AFTER, "3P", [OF, SF], "1", 21),
            ("3P single", AFTER, "3P", [FO], None, 20), ("3M single", AFTER, "3M", [FO], None, 20),
            ("tier 2 sonnet", AFTER, 2, [SO], None, 0), ("tier 2 trigger sonnet", AFTER, 2, [SO], "1", 21),
            ("tier 2 trigger fable", AFTER, 2, [FO], "1", 0), ("tier 2 trigger 0", AFTER, 2, [SO], "0", 0),
            ("tier 2 trigger empty", AFTER, 2, [SO], "", 0), ("tier 2 trigger yes", AFTER, 2, [SO], "yes", 21),
            ("tier 1 trigger sonnet", AFTER, 1, [SO], "1", 21), ("tier 2 trigger pair with fable", AFTER, 2, [SO, FO], "1", 0),
            ("tier 2 trigger fable author", AFTER, 2, [OF], "1", 21),
            ("tier 2 trigger before date single", BEFORE, 2, [SO], "1", 21),
            # legacy: two files without MODELS lines before GATE_RECEIPTS_FROM are unchanged (no Fable check), on every tier
            ("legacy 3M before date", BEFORE, "3M", [bare, other], None, 0), ("legacy 3P before date", BEFORE, "3P", [bare, other], None, 0),
            ("legacy tier 2 trigger before date", BEFORE, 2, [bare, other], "1", 0),
            ("legacy 3M at the date", FROM, "3M", [bare, other], None, 21),
            ("receipts before date still need fable", BEFORE, "3M", [OH, SH], None, 21),
        ]
        for name, now, tier, files, trig, want in rows:
            with self.subTest(name=name):
                rc, out = self.rc(now, tier, *files, trig=trig)
                self.assertEqual(rc, want, (name, out))

    def test_messages(self):
        f = Files()
        rc, out = self.rc(AFTER, "3M", f.review(models("opus", "fable", "r-of-1")), f.review(models("sonnet", "fable", "r-sf-1")))
        self.assertEqual(rc, 21)
        self.assertIn("Fable review required (tier 3M = 3M: money/gate/CI/rules (R-T v2, Jon L10))", out)
        self.assertIn("the author is Fable, so re-author with opus or sonnet (R-7)", out)
        rc, out = self.rc(AFTER, 2, f.review(models("sonnet", "opus", "r-so-1")), trig="1")
        self.assertIn("Fable review required (risk trigger (fable-trigger label / FABLE_TRIGGER, R-T v2 RT-4))", out)
        rc, out = self.rc(AFTER, "3P", f.review(models("fable", "opus", "r-fo-1")), f.review(models("sonnet", "opus", "r-so-1")))
        self.assertEqual((rc, out.strip()), (0, "receipts ok: reviewer(s) fable + sonnet, author opus; "
                                                "Fable required (tier 3P: protected, Fable included (R-T v2))"))
        rc, out = self.rc(AFTER, 2, f.review(models("sonnet", "opus", "r-so-1")))
        self.assertEqual((rc, out.strip()), (0, "receipts ok: reviewer(s) sonnet, author opus; Fable not required"))


# ---------------- acceptance matrix (end-to-end session-merge.sh runs) ----------------
TIER_FILES = {"1": ["docs/notes.md"], "2": ["apps/web/src/components/play/Transport.tsx"], "3P": ["apps/worker/src/worker/x.py"],
              "3M": ["scripts/session-merge.sh"]}
KINDS = ("good", "same_family", "haiku", "dup_run", "missing", "no_fable", "fable_author")   # v2.6: + no_fable, fable_author
CLAIMED = 4      # the stub refuses the un-draft: exit 4 = every pre-claim check passed (CLAIM + RELEASE posted)


def expected(tier, n, kind):
    if n == 0:
        return 2                                   # usage
    if n == 1:
        if tier in ("3P", "3M"):
            return 20                              # tier 3 needs two review files
        return CLAIMED if kind in ("good", "dup_run", "no_fable", "fable_author") else 21   # one file: a run id cannot repeat
    if kind == "no_fable":
        return CLAIMED if tier in ("1", "2") else 21                   # v2.6: 3P and 3M need a Fable receipt
    if kind == "fable_author":
        return 21 if tier == "3M" else CLAIMED                         # v2.6: 3P exempts a Fable author (R-7 opus + sonnet); 3M never
    return CLAIMED if kind == "good" else 21


def review_lines(kind):
    a = [models("fable", "opus", "run-a-0001")]
    b = [models("sonnet", "opus", "run-b-0002")]
    if kind == "same_family":
        a = [models("opus", "opus", "run-a-0001")]
    if kind == "haiku":
        a = [models("haiku", "opus", "run-a-0001")]
    if kind == "dup_run":
        b = [models("sonnet", "opus", "run-a-0001")]
    if kind == "missing":
        a = []
    if kind == "no_fable":                         # valid R-7 pair without Fable: author haiku, reviewers opus + sonnet
        a, b = [models("opus", "haiku", "run-a-0001")], [models("sonnet", "haiku", "run-b-0002")]
    if kind == "fable_author":                     # author fable: R-7 gives opus + sonnet
        a, b = [models("opus", "fable", "run-a-0001")], [models("sonnet", "fable", "run-b-0002")]
    return a, b


GH_LABELS = tsm.GH_STUB.replace('out({"title": st["pr_title"]})', 'out({"title": st["pr_title"], "labels": st.get("pr_labels", [])})')
assert GH_LABELS != tsm.GH_STUB


class E2E(tsm.TailBase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(self.bin, "gh"), "w") as f:
            f.write(GH_LABELS)

    def files_for(self, kind, n):
        a, b = review_lines(kind)
        for p, lines in ((self.rv1, a), (self.rv2, b)):
            with open(p, "w") as f:
                f.write("".join(x + "\n" for x in ["VERDICT: PASS 95 HEAD 0123456", "body"] + lines))
        return [self.rv1, self.rv2][:n]


class AcceptanceMatrix(unittest.TestCase):
    """84 cells: tier 1/2/3P/3M x 0/1/2 review files x 7 receipt kinds, each an end-to-end run at 2026-12-20 15:00Z (receipts required)."""

    def cell(self, tier, n, kind):
        h = E2E("run")
        h.setUp()
        try:
            argv = ["500", tsm.SHA] + h.files_for(kind, n)
            p = h.run_sm("23A", AFTER, files=TIER_FILES[tier], args=argv, pr_title="x: y")
            return p, h.posts
        finally:
            subprocess.run(["rm", "-rf", h.tmp])

    def test_matrix(self):
        cells = [(t, n, k) for t in ("1", "2", "3P", "3M") for n in (0, 1, 2) for k in KINDS]
        self.assertEqual(len(cells), 84)
        with ThreadPoolExecutor(tsm.FAN) as ex:
            res = list(ex.map(lambda c: self.cell(*c), cells))
        for (t, n, k), (p, posts) in zip(cells, res):
            with self.subTest(tier=t, files=n, kind=k):
                want = expected(t, n, k)
                self.assertEqual(p.returncode, want, p.stdout + p.stderr)
                if want in (20, 21):
                    self.assertEqual(posts, [], posts)                        # refused before the claim: nothing posted
                    self.assertIn("REFUSED (exit %d): review tier %s / receipts" % (want, t), p.stdout)
                if want == CLAIMED:
                    self.assertTrue(posts[0].startswith("CLAIM 23A #500 until "), posts)
                    self.assertIn("review tier %s (" % t, p.stdout)


class Wiring(E2E):
    def one(self, kind="good", n=1, now=AFTER, **st):
        st.setdefault("pr_title", "x: y")
        return self.run_sm("23A", now, args=["500", tsm.SHA] + self.files_for(kind, n), **st)

    def test_858_pr_is_tier_2_one_review(self):
        p = self.one(files=PR858)
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
        self.assertIn("review tier 2 (not docs/CSS/tests-only: apps/web/src/components/play/PlayerScreen.tsx)", p.stdout)
        p = self.one(files=PR858 + ["apps/web/src/lib/job-retry-info.ts"])
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        self.assertIn("review tier 3M (money: apps/web/src/lib/job-retry-info.ts) class M: money: apps/web/src/lib/job-retry-info.ts", p.stdout)

    def test_renamed_out_of_tier_3_counts(self):
        for prev in ("apps/worker/x.py", "scripts/x.sh", "apps/web/src/lib/pricing.ts"):
            with self.subTest(prev=prev):
                p = self.one(files=[{"filename": "docs/x.md", "previous_filename": prev, "status": "renamed"}])
                self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
                self.assertEqual(self.posts, [])

    def test_label_title_and_unreadable_pr(self):
        p = self.one(files=["docs/a.md"], pr_labels=[{"name": "needs-jon-approval"}])
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        self.assertIn("review tier 3P (label needs-jon-approval) class P:", p.stdout)
        p = self.one(files=["docs/a.md"], pr_title="[billing] copy")
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        st = {"files": ["docs/a.md"]}
        p = self.run_sm("23A", AFTER, args=["500", tsm.SHA] + self.files_for("good", 1), **st)   # no pr_title: PR read fails
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        self.assertIn("review tier 3M (PR title/labels unreadable) class M: PR title/labels unreadable", p.stdout)
        p = self.one(files=["docs/a.md"], pr_labels=[{"name": "documentation"}])
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
        self.assertIn("review tier 1 (docs/CSS/tests-only)", p.stdout)

    def test_money_env_and_access_control_paths_raise(self):
        p = self.one(files=["docs/a.md"], extra={"MONEY": "1"})
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        for path in ("apps/web/src/lib/admin/gate.ts", "apps/web/package.json", "Makefile",   # R1 fable B1, end to end
                     "apps/web/src/lib/set-lists-server.ts", "apps/web/src/app/api/history/route.ts"):   # R2 sonnet R1 B1
            with self.subTest(path=path):
                p = self.one(files=[path])
                self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
                c = "M" if path in ("apps/web/package.json", "Makefile") else "P"          # v2.6: build definitions are 3M
                self.assertIn("review tier 3%s (access-control/CI definition: %s) class %s:" % (c, path, c), p.stdout)
                self.assertEqual(self.posts, [])

    def test_two_files_read_the_pr_unless_3m(self):
        # v2.6 (was: two files skip the PR read): title/labels are read for every run unless the paths already say 3M
        for files, reads in ((["docs/a.md"], True), (["apps/worker/x.py"], True), (["scripts/session-merge.sh"], False)):
            with self.subTest(files=files):
                p = self.one(n=2, files=files)
                self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
                got = any(m == "GET" and x == "repos/JDC000000/stem-loops/pulls/500" for m, x in self.st["calls"])
                self.assertEqual(got, reads, self.st["calls"])

    def test_legacy_transition(self):
        for name, now, kind, want in (("before", BEFORE, "missing_both", CLAIMED), ("after", AFTER, "missing_both", 21),
                                      ("before, one has a bad receipt", BEFORE, "haiku", 21)):
            with self.subTest(name=name):
                files = self.files_for("good" if kind == "missing_both" else kind, 2)
                if kind == "missing_both":
                    for p_ in files:
                        with open(p_, "w") as f:
                            f.write("VERDICT: PASS 95 HEAD 0123456\nlegacy " + p_ + "\n")
                p = self.run_sm("23A", now, args=["500", tsm.SHA] + files, files=["apps/worker/x.py"])
                self.assertEqual(p.returncode, want, p.stdout + p.stderr)

    def test_usage_zero_and_five_args(self):
        for argv in (["500", tsm.SHA], ["500", tsm.SHA, self.rv1, self.rv2, self.rv2]):
            with self.subTest(n=len(argv)):
                self.assertEqual(self.run_sm("23A", AFTER, args=argv).returncode, 2)


class WiringV26(E2E):
    """v2.6 end to end: the Fable trigger (label / env) on tier 1/2, [billing] title and MONEY raising 3P to 3M, worker listing
    completeness, legacy pairs before GATE_RECEIPTS_FROM unchanged."""
    def run1(self, kind="good", n=1, now=AFTER, files=("apps/web/src/components/play/Transport.tsx",), **st):
        st.setdefault("pr_title", "x: y")
        return self.run_sm("23A", now, args=["500", tsm.SHA] + self.files_for(kind, n), files=list(files), **st)

    def one_sonnet(self):
        with open(self.rv1, "w") as f:
            f.write("VERDICT: PASS 95 HEAD 0123456\n" + models("sonnet", "opus", "run-s-0001") + "\n")
        return ["500", tsm.SHA, self.rv1]

    def test_trigger_label_and_env_tier_2(self):
        t2 = ["apps/web/src/components/play/Transport.tsx"]
        for name, st, extra, want in (
                ("no trigger", {}, {}, CLAIMED),
                ("label", {"pr_labels": [{"name": "fable-trigger"}]}, {}, 21),
                ("label any case", {"pr_labels": [{"name": "x"}, {"name": "Fable-Trigger"}]}, {}, 21),
                ("env 1", {}, {"FABLE_TRIGGER": "1"}, 21), ("env yes", {}, {"FABLE_TRIGGER": "yes"}, 21),
                ("env 0", {}, {"FABLE_TRIGGER": "0"}, CLAIMED), ("env empty", {}, {"FABLE_TRIGGER": ""}, CLAIMED),
                ("other label", {"pr_labels": [{"name": "documentation"}]}, {}, CLAIMED)):
            with self.subTest(name=name):
                p = self.run_sm("23A", AFTER, args=self.one_sonnet(), files=t2, pr_title="x: y", extra=extra, **st)
                self.assertEqual(p.returncode, want, p.stdout + p.stderr)
                if want == 21:
                    self.assertEqual(self.posts, [])
                    self.assertIn("Fable trigger: ", p.stdout)
                    self.assertIn("Fable review required (risk trigger", p.stdout)
        # with a Fable receipt the trigger passes, on tier 1 too
        for files in (t2, ["docs/a.md"]):
            with self.subTest(fable=files):
                p = self.run1(files=files, pr_labels=[{"name": "fable-trigger"}])
                self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
                self.assertIn("Fable required (risk trigger", p.stdout)

    def test_title_and_money_raise_3p_to_3m(self):
        w = ["apps/worker/x.py"]
        p = self.run1("fable_author", n=2, files=w)
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
        self.assertIn("review tier 3P (worker class (touches apps/worker/x.py)) class P:", p.stdout)
        for name, st, extra in (("title", {"pr_title": "[billing] x"}, {}), ("MONEY", {}, {"MONEY": "1"})):
            with self.subTest(name=name):
                p = self.run1("fable_author", n=2, files=w, extra=extra, **st)
                self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
                self.assertIn("review tier 3M (", p.stdout)
                self.assertEqual(self.posts, [])

    def test_unreadable_pr_raises_3p_to_3m(self):
        # fable R1 F4: a 3P listing whose title/labels read fails is 3M (a [billing] title cannot be ruled out): a Fable-authored pair is refused
        p = self.run_sm("23A", AFTER, args=["500", tsm.SHA] + self.files_for("fable_author", 2), files=["apps/worker/x.py"])   # no pr_title
        self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
        self.assertIn("review tier 3M (PR title/labels unreadable) class M: PR title/labels unreadable", p.stdout)
        self.assertEqual(self.posts, [])

    def test_trigger_env_applies_to_two_file_runs(self):
        # fable R1 F27: FABLE_TRIGGER / the label also bind a two-file tier-2 run (an R-7 pair without Fable is refused)
        t2 = ["apps/web/src/components/play/Transport.tsx"]
        for name, st, extra in (("env", {}, {"FABLE_TRIGGER": "1"}), ("label", {"pr_labels": [{"name": "fable-trigger"}]}, {})):
            with self.subTest(name=name):
                p = self.run1("no_fable", n=2, files=t2, extra=extra, **st)
                self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
                self.assertIn("Fable review required (risk trigger", p.stdout)
                self.assertEqual(self.posts, [])
        self.assertEqual(self.run1("no_fable", n=2, files=t2).returncode, CLAIMED)

    def test_worker_listing_incomplete_is_3m(self):
        # a worker path on a full first page (100 entries): more pages are possible, so the class is 3M (fail closed)
        full = ["apps/worker/x.py"] + ["docs/%d.md" % i for i in range(99)]
        p = self.run1("fable_author", n=2, files=full)
        self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
        self.assertIn("class M: worker class, file listing incomplete or unclassified (touches apps/worker/x.py)", p.stdout)
        p = self.run1("fable_author", n=2, files=full[:99])                   # 99 entries: complete, 3P
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
        p = self.run1("good", n=2, files=full)                                # with Fable the incomplete listing passes
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)

    def test_legacy_pair_before_date_unchanged_on_3m(self):
        for files in (["scripts/session-merge.sh"], ["apps/web/src/lib/pricing.ts"], ["apps/worker/x.py"]):
            with self.subTest(files=files):
                for p_ in (self.rv1, self.rv2):
                    with open(p_, "w") as f:
                        f.write("VERDICT: PASS 95 HEAD 0123456\nlegacy " + p_ + "\n")
                p = self.run_sm("23A", BEFORE, args=["500", tsm.SHA, self.rv1, self.rv2], files=files, pr_title="x: y")
                self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
                self.assertIn("receipts not required", p.stdout)


class WiringTail(tsm.TailBase):
    NOW = AFTER

    def setUp(self):
        super().setUp()
        with open(self.rv1, "w") as f:
            f.write("VERDICT: PASS 95 HEAD 0123456\n" + models("fable", "opus", "run-a-0001") + "\n")

    def test_one_file_tier_1_merges_with_three_gate_args(self):
        p = self.go(files=["docs/a.md"], args=["500", tsm.SHA, self.rv1])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 2, gl)
        for line in gl:
            self.assertTrue(line.endswith(f"500 {self.rv1} {tsm.SHA}"), gl)      # no 4th (empty) argument
        pr = self.st.get("pr_posts", [])
        self.assertEqual(len(pr), 2, pr)                                            # one review + the dry run
        self.assertTrue(pr[0].startswith("VERDICT: PASS 95"), pr)

    def test_pre_gate_reread_raises_to_tier_3(self):
        for late in ("apps/worker/x.py", "apps/web/src/lib/pricing.ts", "scripts/x.sh"):
            with self.subTest(late=late):
                p = self.go(files=["docs/a.md"], files2=["docs/a.md", late], changed_files=2, args=["500", tsm.SHA, self.rv1])
                self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
                self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (review tier 3 at the pre-gate re-read: two review files needed)")
                self.assertEqual(self.side(".gate.log"), [])

    def test_pre_gate_fail_closed_worker_class_is_tier_3(self):
        # the re-read lists only docs, but its count is not the PR's changed_files, or the head moved: worker class (fail closed) = tier 3,
        # even though every listed path is tier 1
        for name, st in (("count mismatch", {"files2": ["docs/a.md"], "changed_files": 5}),
                         ("head moved", {"files2": ["docs/a.md"], "changed_files": 1, "class_head": "e" * 40})):
            with self.subTest(name=name):
                p = self.go(files=["docs/a.md"], args=["500", tsm.SHA, self.rv1], **st)
                self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
                self.assertIn("review tier 3 at the pre-gate re-read (worker class (", p.stdout)
                self.assertEqual(self.side(".gate.log"), [])

    def test_pre_gate_reread_raises_3p_to_3m(self):
        # v2.6: a Fable-authored pair (opus + sonnet) passes 3P at the claim; the re-read adds a gate path (3M): RELEASE, exit 21
        for p_, rv, run in ((self.rv1, "opus", "run-o-0001"), (self.rv2, "sonnet", "run-s-0002")):
            with open(p_, "w") as f:
                f.write("VERDICT: PASS 95 HEAD 0123456\n" + models(rv, "fable", run) + "\n")
        w = ["apps/worker/x.py"]
        p = self.go(files=w, files2=w + ["scripts/or4-merge.sh"], changed_files=2)
        self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (review tier 3M at the pre-gate re-read: receipts refused, exit 21)")
        self.assertEqual(self.side(".gate.log"), [])
        p = self.go(files=w, files2=w + ["apps/worker/y.py"], changed_files=2)     # still 3P: merges
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def test_pre_gate_unclassified_worker_class_is_3m(self):
        # fable R1 F1: a fail-closed worker class at the re-read (count mismatch, head moved) is 3M even when every listed path is
        # tier 1 or 3P: a Fable-authored pair (opus + sonnet) that passed at the claim is RELEASEd with exit 21
        for p_, rv, run in ((self.rv1, "opus", "run-o-0001"), (self.rv2, "sonnet", "run-s-0002")):
            with open(p_, "w") as f:
                f.write("VERDICT: PASS 95 HEAD 0123456\n" + models(rv, "fable", run) + "\n")
        for name, st in (("docs, count mismatch", {"files": ["docs/a.md"], "changed_files": 5}),
                         ("docs, head moved", {"files": ["docs/a.md"], "class_head": "e" * 40}),
                         ("worker, head moved", {"files": ["apps/worker/x.py"], "class_head": "e" * 40})):
            with self.subTest(name=name):
                p = self.go(**st)
                self.assertEqual(p.returncode, 21, p.stdout + p.stderr)
                self.assertIn("review tier 3M at the pre-gate re-read (worker class, file listing incomplete or unclassified (", p.stdout)
                self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (review tier 3M at the pre-gate re-read: receipts refused, exit 21)")
                self.assertEqual(self.side(".gate.log"), [])

    def test_pre_gate_recheck_uses_the_pre_claim_clock(self):
        # v2.6: a legacy pair (no MODELS lines) claimed 60 s before GATE_RECEIPTS_FROM stays legacy at the pre-gate re-read even
        # when the clock has passed GATE_RECEIPTS_FROM by then (the re-check differs from the claim-time check only in tier/class)
        for p_ in (self.rv1, self.rv2):
            with open(p_, "w") as f:
                f.write("VERDICT: PASS 95 HEAD 0123456\nlegacy " + p_ + "\n")
        self.NOW = FROM - 60
        p = self.go(files=["scripts/x.sh"], advance_on_pr_ci=600)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("receipts not required", p.stdout)

    def test_one_file_queue_mode_dry_runs_get_three_gate_args(self):
        # sonnet R1 S1: the queue-mode pre-enqueue DRY_RUN passes the gate three arguments too (no 4th, empty, argument)
        p = self.go({"MERGE_MODE": "queue"}, queue="merge", files=["docs/a.md"], args=["500", tsm.SHA, self.rv1])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 2, gl)
        for line in gl:
            self.assertTrue(line.startswith("DRY_RUN=1 "), gl)                    # queue mode: two dry runs, no real gate run
            self.assertTrue(line.endswith(f"500 {self.rv1} {tsm.SHA}"), gl)

    def test_two_files_still_pass_both_to_the_gate(self):
        with open(self.rv2, "w") as f:
            f.write("VERDICT: PASS 95 HEAD 0123456\n" + models("sonnet", "opus", "run-b-0002") + "\n")
        p = self.go(files=["apps/worker/x.py"])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        for line in self.side(".gate.log"):
            self.assertTrue(line.endswith(f"500 {self.rv1} {tsm.SHA} {self.rv2}"), line)


if __name__ == "__main__":
    unittest.main()
