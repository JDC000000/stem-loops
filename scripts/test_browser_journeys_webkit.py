"""Pins the non-required WebKit journeys job `browser-journeys-webkit` in .github/workflows/ci.yml (#583, T1b for #579).

Jon LEDGER-25A row 66, re-affirmed row 115. What must not drift, and what this file checks:

  * the job exists under its own name, which is NOT a required context (scripts/ci_green_gate.py
    REQUIRED_CONTEXTS, the copy of ruleset 26478884) and is not the required Chromium aggregator's or a shard's;
  * it is not wired into the required check: no `needs:` either way, and its artifact name does not match the
    aggregator's download pattern;
  * it runs the iPhone suite (engine.mjs IOS_JOURNEYS = jw1-player-ios) on WebKit with the iPhone 15 device
    profile, installs WebKit (not Chromium), and the run step's exit code is journeys.sh's;
  * timeout-minutes, least permissions (`contents: read` only), the workflow-level concurrency (no job-level
    override), no continue-on-error anywhere in the job, and an `if: always()` evidence upload with hidden files.

Stdlib only (CI runs scripts/test_*.py with plain unittest). ci.yml is read as text with the helpers of
scripts/test_browser_journeys_shards.py: no YAML library is needed or assumed.
Run: python3 -m unittest scripts/test_browser_journeys_webkit.py
"""
import fnmatch
import importlib.util
import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
GATE_PKG = os.path.join(ROOT, "packages", "web-browser-gate")
JOB_ID = "browser-journeys-webkit"
JOB_NAME = "Browser journeys (WebKit, iPhone 15 profile)"
RUN_STEP = "Run the iPhone suite (jw1) on WebKit with the iPhone 15 profile"
EVIDENCE = "packages/web-browser-gate/.evidence/webkit"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


H = _load("_shard_helpers_for_webkit", os.path.join(ROOT, "scripts", "test_browser_journeys_shards.py"))


def read(*parts):
    with open(os.path.join(*parts), encoding="utf-8") as f:
        return f.read()


class WebKitJourneysJobTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = read(CI_YML)
        cls.jobs = H.jobs(cls.text)
        assert JOB_ID in cls.jobs, f"ci.yml has no job {JOB_ID}"
        cls.job = H.strip_comments(cls.jobs[JOB_ID])
        cls.steps = H.steps(cls.job)

    # ---- existence and NOT required ----

    def test_job_exists_under_its_own_unique_name(self):
        self.assertEqual(H.key(self.job, "name"), JOB_NAME)
        named = [jid for jid, body in self.jobs.items() if H.key(body, "name") == JOB_NAME]
        self.assertEqual(named, [JOB_ID])

    def test_job_is_not_a_required_context(self):
        gate = H.load_gate()
        self.assertNotIn(JOB_NAME, gate.REQUIRED_CONTEXTS)
        self.assertNotEqual(JOB_NAME, H.REQUIRED_NAME)
        # and the required Chromium check is still on its aggregator, unchanged
        self.assertIn(H.REQUIRED_NAME, gate.REQUIRED_CONTEXTS)
        self.assertEqual(H.key(H.strip_comments(self.jobs[H.AGG_ID]), "name"), H.REQUIRED_NAME)
        shard_name = H.key(H.strip_comments(self.jobs[H.SHARD_ID]), "name")
        self.assertNotEqual(JOB_NAME, shard_name)

    def test_job_is_not_wired_into_the_required_check(self):
        self.assertIsNone(H.key(self.job, "needs"))
        for jid, body in self.jobs.items():
            needs = H.key(H.strip_comments(body), "needs") or ""
            self.assertNotIn(JOB_ID, needs, f"job {jid} needs {JOB_ID}")
        up = H.step(self.job, "Upload evidence")
        m = re.search(r"^          name: (.*?)\s*$", up, re.M)  # the `with:` artifact name, not the step's
        self.assertIsNotNone(m, "upload step has no artifact name")
        name = m.group(1)
        self.assertEqual(name, "browser-journeys-webkit-evidence-attempt-${{ github.run_attempt }}")
        self.assertFalse(fnmatch.fnmatchcase(name, "browser-journeys-evidence-shard-*"))
        self.assertIn("pattern: browser-journeys-evidence-shard-*", self.jobs[H.AGG_ID])

    # ---- engine, device profile, suite ----

    def test_runs_ios_suite_on_webkit(self):
        st = H.step(self.job, RUN_STEP)
        self.assertRegex(st, r"\n          JOURNEY_BROWSER: webkit\n")
        self.assertRegex(st, r"\n          JOURNEY_SUITE: ios\n")
        self.assertNotIn("JOURNEY_SHARD", self.job)
        # #789: the only Chromium in this job is the install that seeds jw1's demo song.
        self.assertEqual(self.job.lower().count("playwright install"), 1)

    def test_installs_webkit_and_chromium_for_seeding(self):
        st = H.step(self.job, "Install WebKit (engine under test) and Chromium (seeds the demo song, #789)")
        self.assertEqual(H.step_key(st, "run"), "pnpm --filter @stem-loops/web-browser-gate exec playwright install --with-deps webkit chromium")
        self.assertEqual(self.job.count("playwright install"), 1)

    def test_device_profile_is_iphone_15_and_suite_is_jw1(self):
        engine = read(GATE_PKG, "journeys", "engine.mjs")
        self.assertIn("export const IPHONE_DEVICE = 'iPhone 15';", engine)
        m = re.search(r"export const IOS_JOURNEYS = Object\.freeze\(\[(.*?)\]\);", engine, re.S)
        self.assertIsNotNone(m)
        self.assertEqual(re.findall(r"'([^']+)'", m.group(1)), ["jw1-player-ios"])
        self.assertIn("if (v === '') return engine === 'webkit' ? 'ios' : 'main';", engine)
        jw1 = read(GATE_PKG, "journeys", "jw1-player-ios.mjs")
        self.assertIn("newContext({ iphone: true })", jw1)

    def test_run_step_is_journeys_then_its_exit_code(self):
        st = H.step(self.job, RUN_STEP)
        # comment lines inside the block are not commands; drop them before comparing
        self.assertEqual([l for l in H.run_block(st) if not l.lstrip().startswith("#")], [
            "set -uo pipefail",
            f'export JOURNEY_EVIDENCE_DIR="$GITHUB_WORKSPACE/{EVIDENCE}"',
            "rc=0",
            "packages/web-browser-gate/stack/journeys.sh || rc=$?",
            'cat "$JOURNEY_EVIDENCE_DIR/summary.md" >> "$GITHUB_STEP_SUMMARY" || true',
            "exit $rc",
        ])
        self.assertEqual(sorted(re.findall(r"^        ([a-z-]+):", st, re.M)), ["env", "run"])
        self.assertEqual(self.job.count("stack/journeys.sh"), 1, "no retry: #583 specifies none")

    # ---- timeout, permissions, concurrency, continue-on-error ----

    def test_timeout_is_pinned(self):
        self.assertEqual(H.key(self.job, "timeout-minutes"), "25")

    def test_permissions_are_contents_read_only(self):
        m = re.search(r"^    permissions:[ ]*\n((?:      .*\n)+)", self.job + "\n", re.M)
        self.assertIsNotNone(m, "no job-level permissions block")
        entries = [re.sub(r"\s*#.*$", "", l).strip() for l in m.group(1).splitlines()]
        self.assertEqual([e for e in entries if e], ["contents: read"])

    def test_job_level_keys_are_exact(self):
        # no continue-on-error, if, needs, strategy, concurrency, env or defaults at job level
        ks = re.findall(r"^    ([A-Za-z0-9_-]+):", self.job, re.M)
        self.assertEqual(ks, ["name", "runs-on", "timeout-minutes", "permissions", "services", "steps"])

    def test_workflow_concurrency_applies_unchanged(self):
        self.assertIn(
            "concurrency:\n"
            "  group: ci-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number)"
            " || format('run-{0}', github.run_id) }}\n"
            "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
            self.text,
        )

    def test_this_file_is_a_named_file_of_the_script_unit_tests_step(self):
        # the Tests job fails when a named file is missing, so deleting this pin is a visible edit to ci.yml
        tests = H.strip_comments(self.jobs["python-syntax-and-markers"])
        st = H.step(tests, "Script unit tests (scripts/test_*.py, stdlib unittest)")
        loop = st.split("for f in ", 1)[1].split("; do", 1)[0]
        self.assertIn("scripts/test_browser_journeys_webkit.py", loop.split())

    def test_no_step_continues_on_error(self):
        self.assertNotIn("continue-on-error", self.job)

    # ---- stack and evidence ----

    def test_stack_matches_the_chromium_shards(self):
        shard = H.strip_comments(self.jobs[H.SHARD_ID])
        img = re.compile(r"image: (postgres:17-alpine@sha256:[0-9a-f]{64})")
        self.assertEqual(img.findall(self.job), img.findall(shard))
        self.assertRegex(self.job, r"\n          - 55432:5432\n")
        names = [re.search(r"name: (.*)$", s.split("\n")[0]) for s in self.steps]
        names = [m.group(1) if m else None for m in names]
        self.assertLess(names.index("Install WebKit (engine under test) and Chromium (seeds the demo song, #789)"),
                        names.index("Bring up the loopback stack (prelude + migrations, mocks, worker, next build + start)"))
        self.assertLess(names.index("Bring up the loopback stack (prelude + migrations, mocks, worker, next build + start)"),
                        names.index(RUN_STEP))

    def test_evidence_dir_marked_first_and_uploaded_always(self):
        self.assertTrue(self.steps[0].startswith("      - uses: actions/checkout@"), self.steps[0])
        mark = self.steps[1]
        self.assertEqual(mark.split("\n")[0], "      - name: Mark this attempt's evidence dir")
        self.assertEqual(H.run_block(mark)[0], f"mkdir -p {EVIDENCE}")
        up = H.step(self.job, "Upload evidence")
        self.assertEqual(self.steps[-1], up)
        self.assertEqual(H.step_key(up, "if"), "always()")
        self.assertIn("uses: actions/upload-artifact@", up)
        self.assertRegex(up, rf"\n          path: {re.escape(EVIDENCE)}/\n")
        self.assertRegex(up, r"\n          include-hidden-files: true\n")


if __name__ == "__main__":
    unittest.main()
