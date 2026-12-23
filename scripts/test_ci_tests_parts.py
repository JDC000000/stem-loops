"""Pins the split of the required "Tests" check in .github/workflows/ci.yml (s29a CI speed, change D).

"Tests" used to be one job that ran pytest, the web unit tests and the Node tests one after another. It is now:
  * job `test`: a 3-leg matrix (part: pytest, web-unit, node), one suite per leg, each leg with its own Postgres
    service and the same migrations, and a last step "This leg ran its suite" that fails the leg when its own suite
    step did not end `success` (so a mistyped guard cannot make a leg green with nothing run);
  * job `tests-aggregate`, named exactly "Tests", `needs: test`, `if: always()`, green only when needs.test.result
    is exactly `success`.

What this file checks:
  * exactly one job is named "Tests" and no other job name starts with "Tests" (so only the aggregator can report
    the required context), and "Tests" is still in scripts/ci_green_gate.py REQUIRED_CONTEXTS;
  * the matrix is exactly [pytest, web-unit, node] with fail-fast false; each suite step keeps its exact command,
    the pytest step keeps its env, and each is guarded by exactly its own part; nothing in either job has
    continue-on-error; the Postgres service and DATABASE_URL stay on the legs; timeouts are not lowered;
  * the two shell verdicts, extracted verbatim from ci.yml and run with bash: the aggregator is green only for
    `success` (red for failure, cancelled, skipped and empty), and the leg check is green only when the leg's own
    suite outcome is `success` (red when it is skipped, failed, cancelled or empty, when another part's step is the one
    that succeeded, and for an unknown part).

Stdlib only (the job that runs scripts/test_*.py installs no packages), so ci.yml is read as text.
Run: python3 -m unittest scripts/test_ci_tests_parts.py
"""
import importlib.util
import os
import re
import subprocess
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")


def read_jobs():
    with open(CI_YML, encoding="utf-8") as f:
        lines = f.read().split("\n")
    start = lines.index("jobs:")
    ids = [i for i in range(start + 1, len(lines)) if re.match(r"^  [A-Za-z0-9_-]+:\s*$", lines[i])]
    out = {}
    for n, i in enumerate(ids):
        end = ids[n + 1] if n + 1 < len(ids) else len(lines)
        out[lines[i].strip().rstrip(":")] = lines[i:end]
    return out


def no_comments(job):
    return "\n".join(l for l in job if not l.lstrip().startswith("#"))


def step(job, name):
    """The lines of the step whose `- name:` is exactly `name`."""
    s = next(i for i, l in enumerate(job) if l.strip() == f"- name: {name}")
    e = next((i for i in range(s + 1, len(job)) if re.match(r"^      - ", job[i])), len(job))
    return job[s:e]


def run_body(step_lines):
    run = next(i for i, l in enumerate(step_lines) if l.strip() == "run: |")
    indent = len(step_lines[run]) - len(step_lines[run].lstrip()) + 2
    body = []
    for l in step_lines[run + 1:]:
        if l.strip() and (len(l) - len(l.lstrip())) < indent:
            break
        body.append(l[indent:] if l.strip() else "")
    return "\n".join(body).strip("\n") + "\n"


def bash(script, env):
    p = subprocess.run(["bash", "-e", "-c", script], env=dict(os.environ, **env), capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


JOBS = read_jobs()
LEGS = JOBS["test"]
AGG = JOBS["tests-aggregate"]


class Names(unittest.TestCase):
    def test_only_the_aggregator_is_named_tests(self):
        names = {}
        for jid, job in JOBS.items():
            m = next((re.match(r"^    name:\s*(.*?)\s*$", l) for l in job if re.match(r"^    name:", l)), None)
            names[jid] = m.group(1).strip("\"'") if m else None
        self.assertEqual([j for j, n in names.items() if n == "Tests"], ["tests-aggregate"])
        self.assertEqual([j for j, n in names.items() if n and n.startswith("Tests") and j != "tests-aggregate"], [])
        self.assertEqual(names["test"], "Test part (${{ matrix.part }})")

    def test_tests_is_still_required(self):
        spec = importlib.util.spec_from_file_location("ci_green_gate", os.path.join(ROOT, "scripts", "ci_green_gate.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertIn("Tests", mod.REQUIRED_CONTEXTS)


class Legs(unittest.TestCase):
    text = no_comments(LEGS)

    def test_matrix_is_the_three_parts_and_never_fails_fast(self):
        self.assertRegex(self.text, r"\n    strategy:\n      fail-fast: false\n      matrix:\n        part: \[pytest, web-unit, node\]\n")
        self.assertEqual(len(re.findall(r"(?m)^\s+part:", self.text)), 1)
        # PR #1060 R1 sonnet B1: an exclude/include under the matrix could drop a leg while needs.test.result stays success
        self.assertNotRegex(self.text, r"(?m)^\s+(exclude|include):")
        block = re.search(r"\n    strategy:\n((?:      .*\n|        .*\n)+)", self.text).group(1)
        self.assertEqual(block, "      fail-fast: false\n      matrix:\n        part: [pytest, web-unit, node]\n")

    def test_no_continue_on_error_and_timeouts_kept(self):
        for job in (LEGS, AGG):
            self.assertNotIn("continue-on-error", no_comments(job))
        self.assertRegex(self.text, r"(?m)^    timeout-minutes: 30$")
        self.assertNotRegex(self.text, r"(?m)^    if:")

    def test_every_leg_keeps_its_postgres_and_database_url(self):
        self.assertIn("\n    services:\n      postgres:\n", self.text)
        self.assertIn("\n    env:\n      DATABASE_URL: postgresql://stemloops:stemloops@localhost:5432/stemloops\n", self.text)
        mig = "\n".join(step(LEGS, "Apply migrations (001-007)"))
        # R1 fable N3: compare the whole stripped line, so "... worker.migrate || true" is caught
        self.assertIn("run: cd apps/worker && PYTHONPATH=src python -m worker.migrate", [l.strip() for l in step(LEGS, "Apply migrations (001-007)")])
        self.assertNotIn("if:", mig)
        deps = "\n".join(step(LEGS, "Install Python deps"))
        self.assertNotIn("if:", deps)

    def test_each_suite_step_is_exactly_its_own_part(self):
        want = {
            "pytest": ("pytest", "pytest", "run: cd apps/worker && python -m pytest tests/ -v"),
            "Web unit tests": ("web_unit", "web-unit", "run: pnpm --filter web test"),
            "Node tests": ("node_tests", "node", "run: pnpm test"),
        }
        for name, (sid, part, cmd) in want.items():
            with self.subTest(step=name):
                st = [l.strip() for l in step(LEGS, name)]
                self.assertIn(f"id: {sid}", st)
                self.assertEqual([l for l in st if l.startswith("if:")], [f"if: matrix.part == '{part}'"])
                self.assertIn(cmd, st)
        py = [l.strip() for l in step(LEGS, "pytest")]
        for kv in ['STUB_MODE: "true"', "R2_ACCESS_KEY_ID: test", "R2_SECRET_ACCESS_KEY: test",
                   "R2_ENDPOINT: http://localhost:9000", "R2_BUCKET_NAME: test-bucket"]:
            self.assertIn(kv, py)

    def test_leg_check_is_last_and_always_runs(self):
        last = [i for i, l in enumerate(LEGS) if re.match(r"^      - ", l)][-1]
        self.assertEqual(LEGS[last].strip(), "- name: This leg ran its suite")
        st = [l.strip() for l in step(LEGS, "This leg ran its suite")]
        self.assertIn("if: always()", st)
        for kv in ["PART: ${{ matrix.part }}", "PYTEST_OUTCOME: ${{ steps.pytest.outcome }}",
                   "WEB_UNIT_OUTCOME: ${{ steps.web_unit.outcome }}", "NODE_OUTCOME: ${{ steps.node_tests.outcome }}"]:
            self.assertIn(kv, st)


class Verdicts(unittest.TestCase):
    LEG = run_body(step(LEGS, "This leg ran its suite"))
    AGGREGATE = run_body(step(AGG, "Every test part succeeded"))

    def leg(self, part, py="skipped", web="skipped", node="skipped"):
        return bash(self.LEG, {"PART": part, "PYTEST_OUTCOME": py, "WEB_UNIT_OUTCOME": web, "NODE_OUTCOME": node})[0]

    def test_aggregator_wiring(self):
        t = no_comments(AGG)
        self.assertRegex(t, r"(?m)^    needs: test$")
        self.assertRegex(t, r"(?m)^    if: always\(\)$")
        self.assertIn("NEEDS_RESULT: ${{ needs.test.result }}", t)
        self.assertEqual(len([l for l in AGG if re.match(r"^      - ", l)]), 1)
        # PR #1060 R1 sonnet B2: the verdict step itself must never carry an if: (if: false would leave the job green)
        verdict = [l.strip() for l in step(AGG, "Every test part succeeded")]
        self.assertEqual([l for l in verdict if l.startswith("if:")], [])
        self.assertNotIn("continue-on-error", "\n".join(verdict))

    def test_aggregator_green_only_on_success(self):
        self.assertEqual(bash(self.AGGREGATE, {"NEEDS_RESULT": "success"})[0], 0)
        for r in ("failure", "cancelled", "skipped", "", "Success", "success "):
            with self.subTest(result=r):
                self.assertNotEqual(bash(self.AGGREGATE, {"NEEDS_RESULT": r})[0], 0)

    def test_leg_green_only_when_its_own_suite_succeeded(self):
        self.assertEqual(self.leg("pytest", py="success"), 0)
        self.assertEqual(self.leg("web-unit", web="success"), 0)
        self.assertEqual(self.leg("node", node="success"), 0)
        for bad in ("skipped", "failure", "cancelled", ""):
            with self.subTest(outcome=bad):
                self.assertNotEqual(self.leg("pytest", py=bad), 0)
                self.assertNotEqual(self.leg("web-unit", web=bad), 0)
                self.assertNotEqual(self.leg("node", node=bad), 0)
        # another part's step succeeding does not count
        self.assertNotEqual(self.leg("pytest", web="success", node="success"), 0)
        self.assertNotEqual(self.leg("web-unit", py="success", node="success"), 0)
        self.assertNotEqual(self.leg("node", py="success", web="success"), 0)
        # unknown part
        self.assertNotEqual(self.leg("pytests", py="success", web="success", node="success"), 0)
        self.assertNotEqual(self.leg("", py="success", web="success", node="success"), 0)


if __name__ == "__main__":
    unittest.main()
