"""Review tiers + MODELS receipts (session-merge.sh v2.5, or4-merge.sh v3.9; AGENTS.md "Review tiers (R-T)").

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


# ---------------- acceptance matrix (end-to-end session-merge.sh runs) ----------------
TIER_FILES = {1: ["docs/notes.md"], 2: ["apps/web/src/components/play/Transport.tsx"], 3: ["apps/worker/src/worker/x.py"]}
KINDS = ("good", "same_family", "haiku", "dup_run", "missing")
CLAIMED = 4      # the stub refuses the un-draft: exit 4 = every pre-claim check passed (CLAIM + RELEASE posted)


def expected(tier, n, kind):
    if n == 0:
        return 2                                   # usage
    if n == 1:
        if tier == 3:
            return 20                              # tier 3 needs two review files
        return CLAIMED if kind in ("good", "dup_run") else 21   # one file: a run id cannot repeat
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
    """45 cells: tier 1/2/3 x 0/1/2 review files x 5 receipt kinds, each an end-to-end run at 2026-12-20 15:00Z (receipts required)."""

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
        cells = [(t, n, k) for t in (1, 2, 3) for n in (0, 1, 2) for k in KINDS]
        self.assertEqual(len(cells), 45)
        with ThreadPoolExecutor(tsm.FAN) as ex:
            res = list(ex.map(lambda c: self.cell(*c), cells))
        for (t, n, k), (p, posts) in zip(cells, res):
            with self.subTest(tier=t, files=n, kind=k):
                want = expected(t, n, k)
                self.assertEqual(p.returncode, want, p.stdout + p.stderr)
                if want in (20, 21):
                    self.assertEqual(posts, [], posts)                        # refused before the claim: nothing posted
                    self.assertIn("REFUSED (exit %d): review tier %d" % (want, t), p.stdout)
                if want == CLAIMED:
                    self.assertTrue(posts[0].startswith("CLAIM 23A #500 until "), posts)
                    self.assertIn("review tier %d " % t, p.stdout)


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
        self.assertIn("review tier 3 (money: apps/web/src/lib/job-retry-info.ts)", p.stdout)

    def test_renamed_out_of_tier_3_counts(self):
        for prev in ("apps/worker/x.py", "scripts/x.sh", "apps/web/src/lib/pricing.ts"):
            with self.subTest(prev=prev):
                p = self.one(files=[{"filename": "docs/x.md", "previous_filename": prev, "status": "renamed"}])
                self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
                self.assertEqual(self.posts, [])

    def test_label_title_and_unreadable_pr(self):
        p = self.one(files=["docs/a.md"], pr_labels=[{"name": "needs-jon-approval"}])
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        self.assertIn("review tier 3 (label needs-jon-approval)", p.stdout)
        p = self.one(files=["docs/a.md"], pr_title="[billing] copy")
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        st = {"files": ["docs/a.md"]}
        p = self.run_sm("23A", AFTER, args=["500", tsm.SHA] + self.files_for("good", 1), **st)   # no pr_title: PR read fails
        self.assertEqual(p.returncode, 20, p.stdout + p.stderr)
        self.assertIn("review tier 3 (PR title/labels unreadable)", p.stdout)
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
                self.assertIn("review tier 3 (access-control/CI definition: %s)" % path, p.stdout)
                self.assertEqual(self.posts, [])

    def test_two_files_skip_the_pr_read(self):
        p = self.one(n=2, files=["docs/a.md"])
        self.assertEqual(p.returncode, CLAIMED, p.stdout + p.stderr)
        self.assertFalse(any(m == "GET" and x == "repos/JDC000000/stem-loops/pulls/500" for m, x in self.st["calls"]), self.st["calls"])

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
