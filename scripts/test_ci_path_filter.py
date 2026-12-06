"""Pins the R6 path filter of .github/workflows/ci.yml (Jon: 26B's #414 note 7459493685).

Browser journeys run their real steps unless a change is docs-only, and the PG 17 worker tests unless it is web-UI or
docs only (fix round 1 of #826: worker and training changes run the journeys too, because the journey stack runs the
real worker; web paths the worker tests read or execute run the PG 17 job too). Both are REQUIRED contexts of ruleset 26478884, so neither job may ever be skipped (a
skipped required check reads as passing): each always runs and, when its suite is untouched, runs one no-op step that
reports success under the same check-run name. What this file checks:

  * scripts/ci_changes.py decides (unit + end to end in throwaway git repos shaped like GitHub's PR test merge):
    - a web-UI-only diff skips the PG 17 job (worker=false), a docs-only diff skips both; nothing else skips;
    - every web file the worker tests open (scanned from apps/worker/tests) and every web file holding SQL runs both;
    - a submodule pointer change is listed even under `ignore = all`; a diff is never limited by pathspec;
    - an unknown diff runs everything: a path outside the listed prefixes, a root file, .github/, scripts/,
      supabase/, fixtures/, packages/types/, a single-parent HEAD, an empty diff, no git repo, an unset event;
    - merge_group and push run everything, whatever the diff;
    - a missing GITHUB_OUTPUT fails the `changes` job (whose empty outputs then run everything);
  * the workflow wiring: exactly the three gated jobs need `changes`; each runs on every event (`!cancelled()` or
    `always()`); its steps are exactly one no-op gated `== 'false'` plus real steps gated `!= 'false'` (so a failed
    or empty `changes` output runs every real step); simulated for 'true', 'false', '' and a missing output;
  * the aggregator's no-op is red unless the shard job succeeded.

The merge-group side (the one allowed event read in `changes`, and that the gated jobs run on merge_group) is pinned
in scripts/test_ci_merge_group.py. Stdlib only. Run: python3 -m unittest scripts/test_ci_path_filter.py
"""
import contextlib
import importlib.util
import io
import os
import re
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
GATED = {  # job id -> (changes output it reads, required context it reports)
    "worker-tests-pg17": ("worker", "Worker tests (PG 17 = production parity)"),
    "browser-journeys-shard": ("web", None),  # feeds the aggregator; its check-runs are not required contexts
    "browser-journeys": ("web", "Browser journeys (real Chromium)"),
}
ALL = {"web": True, "worker": True}


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, rel))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cc = load("ci_changes", "scripts/ci_changes.py")
shards = load("journey_shards_helpers", "scripts/test_browser_journeys_shards.py")


def git(cwd, *args):
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
               GIT_COMMITTER_EMAIL="t@t", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout


def write(cwd, rel, text="x\n"):
    path = os.path.join(cwd, rel)
    os.makedirs(os.path.dirname(path) or cwd, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def pr_merge_repo(tmp, change, merge=True):
    """base commit -> PR commit applying `change` -> (merge=True) GitHub-style test merge of it into base."""
    git(tmp, "init", "-q", "-b", "base")
    for rel in ("apps/web/a.ts", "apps/worker/a.py", "docs/a.md", "README.md"):
        write(tmp, rel)
    git(tmp, "add", "-A")
    git(tmp, "commit", "-qm", "base")
    git(tmp, "checkout", "-qb", "pr")
    change(tmp)
    git(tmp, "add", "-A")
    git(tmp, "commit", "-qm", "pr", "--allow-empty")
    if merge:
        git(tmp, "checkout", "-q", "base")
        write(tmp, "unrelated-base-side.txt")  # base moved on; the merge commit's first parent is the base
        git(tmp, "add", "-A")
        git(tmp, "commit", "-qm", "base moved")
        git(tmp, "merge", "-q", "--no-ff", "--no-edit", "pr")


def run_main(cwd, event="pull_request", output=True):
    with tempfile.TemporaryDirectory() as o:
        out = os.path.join(o, "out")
        env = {} if event is None else {"EVENT_NAME": event}
        if output:
            env["GITHUB_OUTPUT"] = out
        with contextlib.redirect_stdout(io.StringIO()):
            rc = cc.main(env=env, cwd=cwd)
        text = ""
        if os.path.exists(out):
            with open(out, encoding="utf-8") as f:
                text = f.read()
    return rc, dict(l.split("=", 1) for l in text.split("\n") if l)


WEB_DIR_RE = re.compile(r"""["'](?:apps/)?web/([^"'\n]+)["']""")


def worker_test_web_reads():
    """Every apps/web path a worker test builds (`... / "web" / "src" / ...` chains are joined first), plus the web
    files the mutation manifest names (relative to apps/web; test_mutation_manifest opens them)."""
    found = set()
    tests = os.path.join(ROOT, "apps", "worker", "tests")
    for d, _, fs in os.walk(tests):
        for f in fs:
            if not f.endswith(".py"):
                continue
            with open(os.path.join(d, f), encoding="utf-8") as fh:
                src = re.sub(r"""["']\s*/\s*["']""", "/", fh.read())
            for m in WEB_DIR_RE.finditer(src):
                found.add("apps/web/" + m.group(1))
            if f == "manifest.py":
                for m in re.finditer(r"""["']((?:src|test)/[^"'\n:]+\.(?:ts|tsx|mjs))""", src):
                    found.add("apps/web/" + m.group(1))
    return found


class DecideTest(unittest.TestCase):
    def test_single_path_classes(self):
        for p, want in (("apps/web/src/app/page.tsx", {"web"}), ("apps/web/src/components/x.tsx", {"web"}),
                        ("apps/web/x.ts", {"web"}), ("packages/web-browser-gate/journeys/j1.mjs", {"web"}),
                        ("packages/web-browser-gate/stack/up.sh", {"web"}),
                        ("apps/worker/x.py", {"web", "worker"}),
                        ("apps/worker/src/worker/migrate.py", {"web", "worker"}),
                        ("apps/worker/tests/fixtures/supabase_prelude.sql", {"web", "worker"}),
                        ("apps/worker/migrations/090_x.sql", {"web", "worker"}),
                        ("apps/training/model/alphabet.py", {"web", "worker"}),
                        ("apps/web/src/app/api/users/me/route.ts", {"web", "worker"}),
                        ("apps/web/src/lib/billing/entitlements.ts", {"web", "worker"}),
                        ("apps/web/src/chord/play-chords-loader.ts", {"web", "worker"}),
                        ("apps/web/test/account-delete.test.mjs", {"web", "worker"}),
                        ("apps/web/src/app/account/page.tsx", {"web", "worker"}),
                        ("apps/web/src/app/pricing/page.tsx", {"web", "worker"}),
                        ("docs/a.md", set()), ("claude/a.md", set())):
            self.assertEqual(cc.classify(p), want, p)
        self.assertEqual((cc.NONE_PREFIXES, cc.WEB_PREFIXES), (("docs/", "claude/"), ("apps/web/", "packages/web-browser-gate/")))
        self.assertEqual(cc.BOTH_PREFIXES, ("apps/worker/", "apps/training/", "apps/web/src/app/api/", "apps/web/src/lib/",
                                            "apps/web/src/chord/", "apps/web/test/", "apps/web/src/app/account/page.tsx",
                                            "apps/web/src/app/pricing/page.tsx"))
        self.assertFalse(hasattr(cc, "WORKER_PREFIXES"), "a worker-only class would skip journeys that run the real worker")

    def test_every_web_file_the_worker_tests_read_runs_the_pg17_job(self):
        reads = worker_test_web_reads()
        for must in ("apps/web/src/app/api/users/me/route.ts", "apps/web/src/lib/billing/entitlements.ts",
                     "apps/web/src/lib/retention.ts", "apps/web/src/app/api/jobs/route.ts",
                     "apps/web/src/app/api/jobs/[id]/download/route.ts",
                     "apps/web/src/app/api/users/me/claim-jobs/route.ts", "apps/web/src/lib/error-copy.ts",
                     "apps/web/src/chord/play-chords-loader.ts", "apps/web/test/library-route.test.mjs"):
            self.assertIn(must, reads, "scanner is not vacuous")
        for p in sorted(reads):
            self.assertIn("worker", cc.classify(p), p)

    def test_every_web_file_with_sql_runs_the_pg17_job(self):
        n = 0
        for top in ("src", "test"):
            for d, _, fs in os.walk(os.path.join(ROOT, "apps", "web", top)):
                for f in fs:
                    path = os.path.join(d, f)
                    with open(path, encoding="utf-8", errors="replace") as fh:
                        src = fh.read()
                    if re.search(r"\.query\s*[(<]|\bsql`|\b(SELECT|UPDATE|INSERT INTO|DELETE FROM)\s+[\w.*]", src):
                        n += 1
                        rel = os.path.relpath(path, ROOT).replace(os.sep, "/")
                        self.assertIn("worker", cc.classify(rel), rel)
        self.assertGreater(n, 20, "scanner is not vacuous")

    def test_what_still_skips(self):
        self.assertEqual(cc.decide("pull_request", ["apps/worker/src/worker/pipeline.py", "apps/training/x.py"]), ALL)
        self.assertEqual(cc.decide("pull_request", ["apps/web/src/app/page.tsx", "packages/web-browser-gate/j.mjs"]),
                         {"web": True, "worker": False})
        self.assertEqual(cc.decide("pull_request", ["docs/a.md", "claude/b.md"]), {"web": False, "worker": False})
        self.assertEqual(cc.decide("pull_request", ["docs/a.md", "apps/web/x.ts"]), {"web": True, "worker": False})
        self.assertEqual(cc.decide("pull_request", ["apps/web/x.ts", "apps/worker/y.py"]), ALL)
        self.assertEqual(cc.decide("pull_request", ["docs/a.md", "apps/worker/y.py"]), ALL)
        self.assertEqual(cc.decide("pull_request", ["apps/web/x.ts", "apps/web/src/lib/db.ts"]), ALL)

    def test_shared_root_and_unknown_paths_trigger_both(self):
        for p in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "Makefile", "AGENTS.md",
                  ".github/workflows/ci.yml", ".github/actions/x/action.yml", "scripts/ci_changes.py",
                  "supabase/config.toml", "fixtures/contracts/harte-labels.json", "packages/types/src/generated.ts",
                  "packages/new-pkg/x.ts", "evals/x.py", "newdir/x", "apps/webx/a.ts", "apps/web", "apps/worker",
                  "apps/Web/a.ts", "docs", "../apps/web/x.ts", "apps/web/../../package.json", "/apps/web/x", "",
                  "apps/new-app/x.py"):
            self.assertEqual(cc.classify(p), {"web", "worker"}, p)
            self.assertEqual(cc.decide("pull_request", ["apps/web/x.ts", p]), ALL, p)
            self.assertEqual(cc.decide("pull_request", ["apps/worker/x.py", p]), ALL, p)
            self.assertEqual(cc.decide("pull_request", ["docs/x.md", p]), ALL, p)

    def test_unknown_diff_and_non_pr_events_run_everything(self):
        for changed in (None, []):
            self.assertEqual(cc.decide("pull_request", changed), ALL)
        for ev in ("merge_group", "push", "Pull_Request", "pull_request ", "pull_request_target", "", None):
            self.assertEqual(cc.decide(ev, ["docs/a.md"]), ALL, ev)


class EndToEndTest(unittest.TestCase):
    def scenario(self, change, event="pull_request", merge=True):
        with tempfile.TemporaryDirectory() as tmp:
            pr_merge_repo(tmp, change, merge)
            return run_main(tmp, event)

    def test_worker_only_pr_runs_both(self):
        self.assertEqual(self.scenario(lambda t: write(t, "apps/worker/a.py", "y\n")), (0, {"web": "true", "worker": "true"}))

    def test_mixed_pr_with_an_unlisted_path_runs_both(self):
        # kills a diff limited by pathspec (only the listed trees): the root / .github / scripts side must be seen
        for extra in ("package.json", ".github/workflows/x.yml", "scripts/x.py", "pnpm-lock.yaml"):
            for main_path in ("apps/worker/a.py", "apps/web/a.ts", "docs/a.md"):
                def change(t, extra=extra, main_path=main_path):
                    write(t, main_path, "y\n")
                    write(t, extra, "{}\n")
                self.assertEqual(self.scenario(change), (0, {"web": "true", "worker": "true"}), (main_path, extra))

    def test_submodule_pointer_change_is_seen_under_ignore_all(self):
        def change(t):
            write(t, "docs/a.md", "y\n")
            write(t, ".gitmodules", '[submodule "v"]\n\tpath = apps/web/vendor\n\turl = ./v\n\tignore = all\n')
            git(t, "add", ".gitmodules", "docs/a.md")
            git(t, "update-index", "--add", "--cacheinfo", "160000," + "1" * 40 + ",apps/web/vendor")

        def bump(t):
            write(t, "docs/a.md", "z\n")
            git(t, "add", "docs/a.md")
            git(t, "update-index", "--add", "--cacheinfo", "160000," + "2" * 40 + ",apps/web/vendor")

        with tempfile.TemporaryDirectory() as tmp:
            # base already has the submodule (and .gitmodules with ignore = all); the PR only bumps the gitlink
            git(tmp, "init", "-q", "-b", "base")
            for rel in ("apps/web/a.ts", "apps/worker/a.py", "README.md"):
                write(tmp, rel)
            git(tmp, "add", "-A")
            change(tmp)
            git(tmp, "commit", "-qm", "base")
            git(tmp, "checkout", "-qb", "pr")
            bump(tmp)
            git(tmp, "commit", "-qm", "pr")
            git(tmp, "checkout", "-q", "base")
            write(tmp, "unrelated-base-side.txt")
            git(tmp, "add", "unrelated-base-side.txt")
            git(tmp, "commit", "-qm", "base moved")
            git(tmp, "merge", "-q", "--no-ff", "--no-edit", "pr")
            self.assertIn("apps/web/vendor", cc.changed_files(cwd=tmp))
            self.assertEqual(run_main(tmp), (0, {"web": "true", "worker": "false"}))

    def test_web_ui_only_pr(self):
        self.assertEqual(self.scenario(lambda t: write(t, "apps/web/a.ts", "y\n")), (0, {"web": "true", "worker": "false"}))
        self.assertEqual(self.scenario(lambda t: write(t, "apps/web/src/lib/x.ts", "y\n")), (0, {"web": "true", "worker": "true"}))

    def test_docs_only_pr(self):
        self.assertEqual(self.scenario(lambda t: write(t, "docs/a.md", "y\n")), (0, {"web": "false", "worker": "false"}))

    def test_rename_lists_both_sides(self):
        self.assertEqual(self.scenario(lambda t: git(t, "mv", "apps/web/a.ts", "docs/moved.ts")),
                         (0, {"web": "true", "worker": "false"}))
        self.assertEqual(self.scenario(lambda t: git(t, "mv", "docs/a.md", "apps/web/moved.md")),
                         (0, {"web": "true", "worker": "false"}))

    def test_deletion_counts(self):
        self.assertEqual(self.scenario(lambda t: os.remove(os.path.join(t, "apps/web/a.ts"))),
                         (0, {"web": "true", "worker": "false"}))

    def test_root_file_pr_runs_both(self):
        self.assertEqual(self.scenario(lambda t: write(t, "README.md", "y\n")), (0, {"web": "true", "worker": "true"}))

    def test_merge_group_and_push_run_everything_on_a_worker_only_diff(self):
        for ev in ("merge_group", "push", None):
            self.assertEqual(self.scenario(lambda t: write(t, "apps/worker/a.py", "y\n"), event=ev),
                             (0, {"web": "true", "worker": "true"}), ev)

    def test_unknown_diff_runs_everything(self):
        # single-parent HEAD (not a test merge): no trustworthy base
        self.assertEqual(self.scenario(lambda t: write(t, "apps/worker/a.py", "y\n"), merge=False),
                         (0, {"web": "true", "worker": "true"}))
        # empty diff (merge of an empty commit)
        self.assertEqual(self.scenario(lambda t: None), (0, {"web": "true", "worker": "true"}))
        # no repository at all (git fails)
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(run_main(tmp), (0, {"web": "true", "worker": "true"}))
        # git not runnable
        self.assertIsNone(cc.changed_files(cwd="/nonexistent/dir/for/r6"))

    def test_partial_diff_from_a_failing_git_is_not_trusted(self):
        # a git that prints a path and then fails (truncated object, shallow-clone miss) must not filter
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp:
            fake = os.path.join(tmp, "git")
            with open(fake, "w", encoding="utf-8") as f:
                f.write('#!/bin/sh\ncase "$1" in rev-list) echo a b c ;; diff) printf "docs/a.md\\0"; exit 1 ;; esac\n')
            os.chmod(fake, 0o755)
            with mock.patch.dict(os.environ, {"PATH": tmp + os.pathsep + os.environ["PATH"]}):
                self.assertIsNone(cc.changed_files(cwd=tmp))
                with open(fake, "w", encoding="utf-8") as f:
                    f.write('#!/bin/sh\ncase "$1" in rev-list) echo a b c ;; diff) printf "docs/a.md\\0" ;; esac\n')
                self.assertEqual(cc.changed_files(cwd=tmp), ["docs/a.md"])  # non-vacuous: the shim is what ran

    def test_any_exception_runs_everything(self):
        from unittest import mock
        for target in ("changed_files", "decide"):
            with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cc, target, side_effect=RuntimeError("boom")):
                self.assertEqual(run_main(tmp), (0, {"web": "true", "worker": "true"}), target)

    def test_missing_github_output_fails_the_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            pr_merge_repo(tmp, lambda t: write(t, "apps/worker/a.py", "y\n"))
            self.assertEqual(run_main(tmp, output=False), (1, {}))


def raw_if(st):
    m = re.search(r"^      [- ] if:[ ]*(.*?)\s*$", st, re.M)
    return m.group(1) if m else None


def step_runs(cond, k, val):
    """The only step `if:` forms a gated job may use, evaluated for changes output `k` = val (None = missing)."""
    v = "" if val is None else val
    forms = {
        f"needs.changes.outputs.{k} == 'false'": v.lower() == "false",
        f"needs.changes.outputs.{k} != 'false'": v.lower() != "false",
        f"always() && needs.changes.outputs.{k} != 'false'": v.lower() != "false",
    }
    assert cond in forms, f"unpinned step condition {cond!r}"
    return forms[cond]


class WorkflowWiringTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(CI_YML, encoding="utf-8") as f:
            cls.text = f.read()
        cls.jobs = {k: shards.strip_comments(v) for k, v in shards.jobs(cls.text).items()}

    def test_changes_job_shape(self):
        ch = self.jobs["changes"]
        self.assertIsNone(shards.key(ch, "if"))
        self.assertIsNone(shards.key(ch, "continue-on-error"))
        self.assertIn("      web: ${{ steps.filter.outputs.web }}\n", ch)
        self.assertIn("      worker: ${{ steps.filter.outputs.worker }}\n", ch)
        st = shards.step(ch, "Decide which suites this change can affect")
        self.assertIn("        id: filter\n", st)
        self.assertIn("        run: python3 -I scripts/ci_changes.py", st)
        self.assertIn("          fetch-depth: 2", ch)

    def test_exactly_the_gated_jobs_need_changes(self):
        needers = sorted(j for j, b in self.jobs.items() if "changes" in re.findall(r"[\w-]+", shards.key(b, "needs") or ""))
        self.assertEqual(needers, sorted(GATED))
        readers = sorted(j for j, b in self.jobs.items() if "needs.changes." in b)
        self.assertEqual(readers, sorted(GATED))

    def test_gated_jobs_always_run_and_keep_their_names(self):
        gate = load("ci_green_gate", "scripts/ci_green_gate.py")
        for jid, (_, ctx) in GATED.items():
            self.assertIn(shards.key(self.jobs[jid], "if"), ("${{ !cancelled() }}", "always()"), jid)
            if ctx:
                self.assertEqual(shards.key(self.jobs[jid], "name"), ctx)
                self.assertIn(ctx, gate.REQUIRED_CONTEXTS)

    def test_step_gates_noop_xor_every_real_step(self):
        for jid, (k, _) in GATED.items():
            sts = shards.steps(self.jobs[jid])
            other = "worker" if k == "web" else "web"
            self.assertNotIn(f"needs.changes.outputs.{other}", self.jobs[jid], jid)
            # no real step may be softened. By design: the shard job's job-level continue-on-error (the aggregator
            # judges) and the aggregator's evidence download (zero matches must not skip the verdict)
            soft = [i for i, st in enumerate(sts) if "continue-on-error" in st]
            if jid == "browser-journeys":
                self.assertEqual([sts[i].split("\n")[0] for i in soft], ["      - name: Download every shard's evidence"])
            else:
                self.assertEqual(soft, [], jid)
            if jid == "worker-tests-pg17":
                self.assertNotIn("continue-on-error", self.jobs[jid], jid)
            conds = [raw_if(s) for s in sts]
            self.assertNotIn(None, conds, f"{jid}: every step must carry the path gate")
            noops = [i for i, c in enumerate(conds) if c == f"needs.changes.outputs.{k} == 'false'"]
            self.assertEqual(noops, [0], f"{jid}: exactly one no-op, first")
            noop = shards.run_block(sts[0]) if "run: |" in sts[0] else [re.search(r"run: (.*)", sts[0]).group(1)]
            self.assertNotRegex("\n".join(noop), r"pnpm|pip |pytest|journeys\.sh|aggregate|node |exit 0")
            self.assertNotIn("uses:", sts[0])
            for val in ("true", "false", "", None):
                ran = [step_runs(c, k, val) for c in conds]
                if val == "false":
                    self.assertEqual(ran, [True] + [False] * (len(sts) - 1), (jid, val))
                else:
                    self.assertEqual(ran, [False] + [True] * (len(sts) - 1), (jid, val))

    def test_aggregator_noop_is_red_unless_shards_succeeded(self):
        noop = shards.steps(self.jobs["browser-journeys"])[0]
        self.assertIn("NEEDS_RESULT: ${{ needs.browser-journeys-shard.result }}", noop)
        script = "\n".join(shards.run_block(noop)) + "\n"
        for result, rc in (("success", 0), ("failure", 1), ("skipped", 1), ("cancelled", 1), ("", 1)):
            p = subprocess.run(["bash", "-e", "-c", script], env={"NEEDS_RESULT": result, "PATH": os.environ["PATH"]},
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, rc, (result, p.stdout, p.stderr))

    def gate(self, out):
        """{job id: True if its real steps run, False if only its no-op does}, for a `changes` output dict."""
        res = {}
        for jid, (k, _) in GATED.items():
            ran = [step_runs(raw_if(s), k, out.get(k)) for s in shards.steps(self.jobs[jid])]
            self.assertEqual(ran[0], not any(ran[1:]), jid)
            res[jid] = any(ran[1:])
        return res

    def test_docs_only_pr_skips_both_but_reports(self):
        with tempfile.TemporaryDirectory() as tmp:
            pr_merge_repo(tmp, lambda t: write(t, "docs/a.md", "y\n"))
            _, out = run_main(tmp)
        self.assertEqual(self.gate(out), {j: False for j in GATED})

    def test_web_ui_only_pr_skips_pg17_but_reports(self):
        with tempfile.TemporaryDirectory() as tmp:
            pr_merge_repo(tmp, lambda t: write(t, "apps/web/a.ts", "y\n"))
            _, out = run_main(tmp)
        self.assertEqual(self.gate(out), {"worker-tests-pg17": False, "browser-journeys-shard": True, "browser-journeys": True})

    def test_worker_only_pr_runs_the_journeys(self):
        with tempfile.TemporaryDirectory() as tmp:
            pr_merge_repo(tmp, lambda t: write(t, "apps/worker/a.py", "y\n"))
            _, out = run_main(tmp)
        self.assertEqual(self.gate(out), {j: True for j in GATED})


if __name__ == "__main__":
    unittest.main()
