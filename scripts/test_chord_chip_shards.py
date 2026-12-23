"""Pins the sharding of the "Chord chip fit (real Chromium)" check in .github/workflows/ci.yml (s29a CI speed, change C).

  * job `chord-chip-browser-gate` is a 2-shard matrix (shard: [1, 2], fail-fast false). Its test step runs the
    package's own `test` command with node's --test-shard="$SHARD/2" placed BEFORE the file list (after it, node
    ignores the flag and runs every file on every shard), from packages/web-browser-gate, under the path gate's `if:`;
  * the package's `test` script is still exactly the command the step shards, so the two cannot drift apart;
  * job `chord-chip-fit` is the only job named "Chord chip fit (real Chromium)": `needs` the shard job,
    `if: always()`, green only when needs.chord-chip-browser-gate.result is exactly `success` (its shell verdict is
    extracted verbatim and run with bash: red for failure, cancelled, skipped and empty);
  * neither job has continue-on-error, and the shard job keeps its 45-minute cap.

Stdlib only. Run: python3 -m unittest scripts/test_chord_chip_shards.py
"""
import json
import os
import re
import subprocess
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
PKG = os.path.join(ROOT, "packages", "web-browser-gate", "package.json")
NAME = "Chord chip fit (real Chromium)"


def read_jobs():
    with open(CI_YML, encoding="utf-8") as f:
        lines = f.read().split("\n")
    start = lines.index("jobs:")
    ids = [i for i in range(start + 1, len(lines)) if re.match(r"^  [A-Za-z0-9_-]+:\s*$", lines[i])]
    return {lines[i].strip().rstrip(":"): lines[i:(ids[n + 1] if n + 1 < len(ids) else len(lines))] for n, i in enumerate(ids)}


def code(job):
    return "\n".join(l for l in job if not l.lstrip().startswith("#"))


def step(job, name):
    s = next(i for i, l in enumerate(job) if l.strip() == f"- name: {name}")
    e = next((i for i in range(s + 1, len(job)) if re.match(r"^      - ", job[i])), len(job))
    return job[s:e]


def run_body(lines):
    r = next(i for i, l in enumerate(lines) if l.strip() == "run: |")
    ind = len(lines[r]) - len(lines[r].lstrip()) + 2
    body = []
    for l in lines[r + 1:]:
        if l.strip() and (len(l) - len(l.lstrip())) < ind:
            break
        body.append(l[ind:] if l.strip() else "")
    return "\n".join(body).strip("\n") + "\n"


JOBS = read_jobs()
SH = JOBS["chord-chip-browser-gate"]
AGG = JOBS["chord-chip-fit"]


class Shards(unittest.TestCase):
    def test_matrix_and_name(self):
        t = code(SH)
        self.assertRegex(t, r"\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: \[1, 2\]\n")
        self.assertIn("\n    name: Chord chip fit shard ${{ matrix.shard }}/2 (real Chromium)\n", t)
        # PR #1060 R1 sonnet B1: no exclude/include may drop a shard while the matrix result stays success
        self.assertNotRegex(t, r"(?m)^\s+(exclude|include):")
        block = re.search(r"\n    strategy:\n((?:      .*\n|        .*\n)+)", t).group(1)
        self.assertEqual(block, "      fail-fast: false\n      matrix:\n        shard: [1, 2]\n")
        self.assertRegex(t, r"(?m)^    timeout-minutes: 45\b")
        self.assertNotIn("continue-on-error", t)

    def test_step_shards_the_package_test_command(self):
        st = [l.strip() for l in step(SH, "Chord chips fit (real Chromium)")]
        self.assertIn("if: steps.gate.outputs.run == 'true'", st)
        self.assertIn("working-directory: packages/web-browser-gate", st)
        self.assertIn('run: node --experimental-strip-types --test --test-shard="$SHARD/2" test/*.test.mjs', st)
        self.assertIn("SHARD: ${{ matrix.shard }}", st)
        self.assertIn('CHORD_GATE_LOG: "1"', st)
        with open(PKG, encoding="utf-8") as f:
            script = json.load(f)["scripts"]["test"]
        self.assertEqual(script, "node --experimental-strip-types --test test/*.test.mjs")
        run = next(l for l in st if l.startswith("run: "))[5:]
        self.assertEqual(run.replace(' --test-shard="$SHARD/2"', ""), script)
        # the shard total equals the matrix size
        self.assertEqual(re.search(r'--test-shard="\$SHARD/(\d+)"', run).group(1), "2")


class Aggregator(unittest.TestCase):
    def test_only_the_aggregator_has_the_name(self):
        named = [j for j, job in JOBS.items() if any(re.fullmatch(r"    name:\s*\"?" + re.escape(NAME) + r"\"?\s*", l) for l in job)]
        self.assertEqual(named, ["chord-chip-fit"])

    def test_wiring(self):
        t = code(AGG)
        self.assertRegex(t, r"(?m)^    needs: chord-chip-browser-gate$")
        self.assertRegex(t, r"(?m)^    if: always\(\)$")
        self.assertIn("NEEDS_RESULT: ${{ needs.chord-chip-browser-gate.result }}", t)
        self.assertNotIn("continue-on-error", t)
        self.assertEqual(len([l for l in AGG if re.match(r"^      - ", l)]), 1)
        # PR #1060 R1 sonnet B2: the verdict step itself must never carry an if:
        verdict = [l.strip() for l in step(AGG, "Every chord chip shard succeeded")]
        self.assertEqual([l for l in verdict if l.startswith("if:")], [])
        self.assertNotIn("continue-on-error", "\n".join(verdict))

    def test_verdict_green_only_on_success(self):
        body = run_body(step(AGG, "Every chord chip shard succeeded"))

        def rc(v):
            return subprocess.run(["bash", "-e", "-c", body], env=dict(os.environ, NEEDS_RESULT=v), capture_output=True).returncode
        self.assertEqual(rc("success"), 0)
        for v in ("failure", "cancelled", "skipped", "", "success "):
            with self.subTest(result=v):
                self.assertNotEqual(rc(v), 0)


if __name__ == "__main__":
    unittest.main()
