"""Pins the sharded browser-journeys jobs in .github/workflows/ci.yml (s25a, Jon LEDGER-25A row 83 item 6).

"Browser journeys (real Chromium)" is a REQUIRED status context (ruleset 26478884; REQUIRED_CONTEXTS in
scripts/ci_green_gate.py). Since sharding it is the name of an AGGREGATOR job that runs no browser and judges
the matrix job `browser-journeys-shard`. What must not drift, and what this file checks:

  * exactly one job carries the required name, it is job `browser-journeys`, and the name is in REQUIRED_CONTEXTS;
  * the aggregator needs the shard job, runs `if: always()` (a skipped required check reads as passing), passes
    needs.browser-journeys-shard.result into journeys/aggregate.mjs, and fails when that script fails;
  * the shard count N agrees everywhere: matrix list 1..N, JOURNEY_SHARD "<shard>/N", the job name, the artifact
    name, and the aggregator's --total N;
  * no shard check-run can be named like the required context;
  * each shard keeps the stack setup (postgres service, up.sh), the one retry with attempt-2 evidence, and a
    uniquely named evidence upload with hidden files.

Stdlib only (CI runs scripts/test_*.py with plain unittest). ci.yml is read as text, job by job, the same way
scripts/test_chord_chip_path_gate.py reads it: no YAML library is needed or assumed.
Run: python3 -m unittest scripts/test_browser_journeys_shards.py
"""
import importlib.util
import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
REQUIRED_NAME = "Browser journeys (real Chromium)"
AGG_ID = "browser-journeys"
SHARD_ID = "browser-journeys-shard"


def load_gate():
    spec = importlib.util.spec_from_file_location("ci_green_gate", os.path.join(ROOT, "scripts", "ci_green_gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def jobs(text):
    """{job_id: job text} for every top-level job under `jobs:`."""
    lines = text.split("\n")
    start = lines.index("jobs:")
    out, cur, buf = {}, None, []
    for line in lines[start + 1:]:
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            if cur:
                out[cur] = "\n".join(buf)
            cur, buf = m.group(1), []
        elif re.match(r"^\S", line):
            break
        else:
            buf.append(line)
    if cur:
        out[cur] = "\n".join(buf)
    return out


def key(job, k):
    """Value of a job-level (4-space) key, or None. Comments are stripped."""
    m = re.search(rf"^    {re.escape(k)}:[ ]*(.*?)\s*(?:#.*)?$", job, re.M)
    return m.group(1).strip().strip("'\"") if m else None


def strip_comments(job):
    return "\n".join(l for l in job.split("\n") if not l.lstrip().startswith("#"))


class ShardedJourneysTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(CI_YML, encoding="utf-8") as f:
            cls.text = f.read()
        cls.jobs = jobs(cls.text)
        cls.agg = strip_comments(cls.jobs[AGG_ID])
        cls.shard = strip_comments(cls.jobs[SHARD_ID])
        m = re.search(r"^        shard: \[([0-9, ]+)\]\s*$", cls.shard, re.M)
        assert m, "browser-journeys-shard has no `shard: [..]` matrix list"
        cls.matrix = [int(x) for x in m.group(1).split(",")]
        cls.n = len(cls.matrix)

    def test_required_name_is_on_exactly_one_job_the_aggregator(self):
        named = [jid for jid, body in self.jobs.items() if key(body, "name") == REQUIRED_NAME]
        self.assertEqual(named, [AGG_ID])
        self.assertIn(REQUIRED_NAME, load_gate().REQUIRED_CONTEXTS)

    def test_aggregator_needs_shards_and_always_runs(self):
        self.assertEqual(key(self.agg, "needs"), SHARD_ID)
        self.assertEqual(key(self.agg, "if"), "always()")
        self.assertIsNone(re.search(r"^\s+strategy:", self.agg, re.M), "the aggregator must be ONE check-run")

    def test_aggregator_judges_evidence_and_needs_result(self):
        self.assertIn("NEEDS_RESULT: ${{ needs.browser-journeys-shard.result }}", self.agg)
        m = re.search(
            r'node packages/web-browser-gate/journeys/aggregate\.mjs --total ([0-9]+) --dir "\$AGG_DIR" --needs-result "\$NEEDS_RESULT" \\\n'
            r'\s+--sha "\$GITHUB_SHA" --run-attempt "\$GITHUB_RUN_ATTEMPT"\n'
            r"\s+rc=\$\?\n(?:.*\n)*?\s+exit \$rc",
            self.agg,
        )
        self.assertIsNotNone(m, "aggregate.mjs must run with --total/--dir/--needs-result and its exit code must be the step's")
        self.assertEqual(int(m.group(1)), self.n, "aggregator --total != matrix size")
        self.assertIn("pattern: browser-journeys-evidence-shard-*", self.agg)
        self.assertIn("node --test packages/web-browser-gate/test/journey-shard.test.mjs", self.agg)
        # the verdict step itself must never be skipped or allowed to fail silently
        verdict = self.agg.split("All shards ran their full share", 1)[1].split("- name:", 1)[0]
        self.assertNotIn("continue-on-error", verdict)
        self.assertNotIn("if:", verdict)

    def test_shard_count_agrees_everywhere(self):
        self.assertIn(self.n, (2, 3, 4))
        self.assertEqual(self.matrix, list(range(1, self.n + 1)))
        self.assertEqual(key(self.shard, "name"), f"Browser journeys shard ${{{{ matrix.shard }}}}/{self.n} (real Chromium)")
        self.assertRegex(self.shard, rf"\n\s+JOURNEY_SHARD: \$\{{\{{ matrix\.shard \}}\}}/{self.n}\n")
        self.assertIn(
            f"name: browser-journeys-evidence-shard-${{{{ matrix.shard }}}}-of-{self.n}-attempt-${{{{ github.run_attempt }}}}\n", self.shard
        )
        self.assertRegex(self.shard, r"\n\s+fail-fast: false\n")

    def test_no_shard_check_run_can_carry_a_required_name(self):
        gate = load_gate()
        template = key(self.shard, "name")
        for i in self.matrix:
            rendered = template.replace("${{ matrix.shard }}", str(i))
            self.assertNotIn(rendered, gate.REQUIRED_CONTEXTS)
            self.assertNotEqual(rendered, REQUIRED_NAME)

    def test_each_shard_keeps_stack_retry_and_evidence(self):
        s = self.shard
        self.assertIn("image: postgres:17-alpine@sha256:", s)
        self.assertIn("packages/web-browser-gate/stack/up.sh", s)
        self.assertIn("if packages/web-browser-gate/stack/journeys.sh; then exit 0; fi", s)
        self.assertIn(".evidence/attempt-2", s)
        self.assertIn("title=Browser journeys flaked::", s)
        self.assertIn("include-hidden-files: true", s)
        self.assertEqual(key(s, "continue-on-error"), "true")
        self.assertIn("JOURNEY_AXE: ${{ steps.axe.outputs.path }}", s)

    def test_no_job_repeats_a_job_level_key(self):
        # PyYAML silently keeps the LAST of two duplicate keys, so a merge that adds `permissions:` a second time
        # parses fine here and is only an actionlint error. Check every job, as text.
        for jid, body in self.jobs.items():
            ks = re.findall(r"^    ([A-Za-z0-9_-]+):", body, re.M)
            dup = sorted({k for k in ks if ks.count(k) > 1})
            self.assertEqual(dup, [], f"job {jid} repeats {dup}")

    def test_timeouts_and_permissions_are_pinned(self):
        # Raising a timeout or widening/deleting permissions on either job must be a deliberate edit here.
        self.assertEqual(key(self.shard, "timeout-minutes"), "25")
        self.assertEqual(key(self.agg, "timeout-minutes"), "5")
        for jid, body in ((SHARD_ID, self.shard), (AGG_ID, self.agg)):
            m = re.search(r"^    permissions:[ ]*\n((?:      .*\n)+)", body + "\n", re.M)
            self.assertIsNotNone(m, f"{jid} has no job-level permissions block")
            entries = [re.sub(r"\s*#.*$", "", l).strip() for l in m.group(1).splitlines()]
            self.assertEqual([e for e in entries if e], ["contents: read"], f"{jid} permissions")

    def test_combined_evidence_upload_overwrites_on_rerun(self):
        block = self.agg.split("name: Upload combined evidence", 1)[1]
        self.assertIn("name: browser-journeys-evidence\n", block)
        self.assertRegex(block, r"\n\s+overwrite: true\n")

    def test_aggregate_artifact_dir_name_matches_shard_artifact_name(self):
        here = os.path.join(ROOT, "packages", "web-browser-gate", "journeys", "aggregate.mjs")
        with open(here, encoding="utf-8") as f:
            src = f.read()
        self.assertIn("/^browser-journeys-evidence-shard-([0-9]+)-of-([0-9]+)-attempt-([0-9]+)$/", src)


if __name__ == "__main__":
    unittest.main()
