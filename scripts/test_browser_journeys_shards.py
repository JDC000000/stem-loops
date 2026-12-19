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


def steps(job):
    """[step text] for every step of a job (6-space `- ` items under `steps:`), in order."""
    body = job.split("\n    steps:\n", 1)[1]
    out, buf = [], None
    for line in body.split("\n"):
        if re.match(r"^\S|^    \S", line):
            break
        if line.startswith("      - "):
            if buf is not None:
                out.append("\n".join(buf))
            buf = [line]
        elif buf is not None:
            buf.append(line)
    if buf is not None:
        out.append("\n".join(buf))
    return out


def step(job, name):
    """The one step whose `name:` is exactly `name` (fails loudly on zero or several)."""
    hits = [st for st in steps(job) if re.search(rf"^      [- ] name: {re.escape(name)}\s*$", st, re.M)]
    assert len(hits) == 1, f"expected exactly one step named {name!r}, found {len(hits)}"
    return hits[0]


def step_key(st, k):
    """Value of a step-level (8-space, or on the `- ` line) key, or None. Comments are stripped."""
    m = re.search(rf"^      [- ] {re.escape(k)}:[ ]*(.*?)\s*(?:#.*)?$", st, re.M)
    return m.group(1).strip().strip("'\"") if m else None


def run_block(st):
    """Lines of a step's `run: |` block, de-indented, trailing blanks dropped."""
    m = re.search(r"^        run: \|\n((?:(?:          .*)?\n?)+)", st + "\n", re.M)
    assert m, "step has no `run: |` block"
    lines = [l[10:] for l in m.group(1).split("\n")]
    while lines and not lines[-1].strip():
        lines.pop()
    return lines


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
            r'rc=0\n\s+node packages/web-browser-gate/journeys/aggregate\.mjs --total ([0-9]+) --dir "\$AGG_DIR" --needs-result "\$NEEDS_RESULT" \\\n'
            r'\s+--sha "\$GITHUB_SHA" --run-attempt "\$GITHUB_RUN_ATTEMPT" \|\| rc=\$\?\n(?:.*\n)*?\s+exit \$rc',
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
        self.assertIn("image: ghcr.io/jdc000000/ci-postgres:17-alpine@sha256:", s)
        self.assertIn("packages/web-browser-gate/stack/up.sh", s)
        self.assertIn("if packages/web-browser-gate/stack/journeys.sh; then exit 0; fi", s)
        self.assertIn(".evidence/attempt-2", s)
        self.assertIn("title=Browser journeys flaked::", s)
        self.assertIn("include-hidden-files: true", s)
        self.assertEqual(key(s, "continue-on-error"), "true")
        self.assertIn("JOURNEY_AXE: ${{ steps.axe.outputs.path }}", s)

    # ---- 26C fix round (fable FAIL 89, B1..B5): properties the body and the header above say are kept ----

    def test_B1_shard_evidence_upload_runs_always(self):
        # a RED shard must still upload: its screenshots and both attempts' summaries are the diagnosis, and
        # without them the aggregate can only say "no summary.json" instead of naming the failed journey
        up = step(self.shard, "Upload evidence")
        self.assertEqual(step_key(up, "if"), "always()")
        self.assertIn("uses: actions/upload-artifact@", up)
        self.assertRegex(up, r"\n          path: packages/web-browser-gate/\.evidence/\n")

    def test_B2_combined_evidence_upload_runs_always(self):
        # the combined browser-journeys-evidence artifact matters most on a RED verdict
        up = step(self.agg, "Upload combined evidence")
        self.assertEqual(step_key(up, "if"), "always()")
        self.assertIn("uses: actions/upload-artifact@", up)
        self.assertRegex(up, r"\n          name: browser-journeys-evidence\n")

    def test_B3_aggregator_is_continue_on_error_as_the_single_job_was(self):
        # a red journey makes the required check-run `failure` without turning the workflow run red
        # (auto-merge.yml keys on the run conclusion); changing that must be a deliberate edit here
        self.assertEqual(key(self.agg, "continue-on-error"), "true")

    def test_B4_B5_exactly_one_retry_and_it_is_announced_as_a_warning(self):
        st = step(self.shard, "Run this shard's journeys (one retry on red; both attempts kept as evidence)")
        lines = run_block(st)
        self.assertEqual(len(lines), 5, lines)
        self.assertEqual(lines[0], "set -uo pipefail")
        self.assertEqual(lines[1], "if packages/web-browser-gate/stack/journeys.sh; then exit 0; fi")
        # B4: a GitHub annotation (::warning ...::), not a plain echo of the same text
        self.assertRegex(lines[2], r'^echo "::warning title=Browser journeys flaked::Attempt 1 was RED and is being re-run once\. [^"]+"$')
        # B5: ONE retry, into attempt-2/, and nothing after it (its exit code is the step's)
        self.assertEqual(
            lines[3], 'JOURNEY_EVIDENCE_DIR="$GITHUB_WORKSPACE/packages/web-browser-gate/.evidence/attempt-2" \\'
        )
        self.assertEqual(lines[4], "  packages/web-browser-gate/stack/journeys.sh")
        # and no other step of the shard job runs the suite again
        self.assertEqual(self.shard.count("stack/journeys.sh"), 2)
        self.assertEqual(step_key(st, "if"), None)
        self.assertEqual(step_key(st, "continue-on-error"), None)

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

    # ---- PR #612 R5 fix round (fable FAIL 90, F1 + F2) ----

    def test_verdict_step_is_exactly_aggregate_then_its_exit_code(self):
        # F1: this step IS the required check. Line by line, so nothing (rc=0, a trap, a swallowed exit) can sit
        # between aggregate.mjs and `exit $rc`; and its keys are exactly env + run (no if, continue-on-error,
        # shell override, working-directory, ...). Test text from fable R5 F1, plus the `- name:` line.
        st = step(self.agg, "All shards ran their full share and every journey passed")
        self.assertEqual(st.split("\n")[0], "      - name: All shards ran their full share and every journey passed")
        self.assertEqual(run_block(st), [
            "set -uo pipefail",
            'mkdir -p "$AGG_DIR"',
            "rc=0",
            f'node packages/web-browser-gate/journeys/aggregate.mjs --total {self.n} --dir "$AGG_DIR" --needs-result "$NEEDS_RESULT" \\',
            '  --sha "$GITHUB_SHA" --run-attempt "$GITHUB_RUN_ATTEMPT" || rc=$?',
            'cat "$AGG_DIR/summary.md" >> "$GITHUB_STEP_SUMMARY" || true',
            "exit $rc",
        ])
        self.assertEqual(sorted(re.findall(r"^        ([a-z-]+):", st, re.M)), ["env", "run"])

    def test_verdict_step_under_bash_e_keeps_the_exit_code_and_writes_the_summary(self):
        # #790: GitHub runs `run:` as `bash -e {0}`. Execute the step's own lines that way, with a stub `node` that
        # writes summary.md and exits with a chosen code: the step must exit with that code AND append the summary
        # on red runs too (before #790, `rc=$?` was never reached under -e and the summary was lost).
        import os, subprocess, tempfile
        st = step(self.agg, "All shards ran their full share and every journey passed")
        body = "\n".join(run_block(st)) + "\n"
        for code in (0, 1, 3):
            with tempfile.TemporaryDirectory() as d:
                bindir = os.path.join(d, "bin"); os.mkdir(bindir)
                stub = os.path.join(bindir, "node")
                with open(stub, "w") as f:
                    f.write(f'#!/bin/bash\necho "agg-summary-{code}" > "$AGG_DIR/summary.md"\nexit {code}\n')
                os.chmod(stub, 0o755)
                script = os.path.join(d, "step.sh")
                with open(script, "w") as f:
                    f.write(body)
                summ = os.path.join(d, "step-summary.md")
                env = dict(os.environ, PATH=bindir + os.pathsep + os.environ["PATH"], AGG_DIR=os.path.join(d, "agg"),
                           NEEDS_RESULT="success", GITHUB_SHA="0" * 40, GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=summ)
                r = subprocess.run(["bash", "-e", script], env=env)
                self.assertEqual(r.returncode, code)
                with open(summ) as f:
                    self.assertEqual(f.read(), f"agg-summary-{code}\n")

    def test_no_shell_default_can_swallow_the_verdict(self):
        # F1 follow-on: a `defaults: run: shell:` at workflow or job level would override the verdict step's shell
        # as surely as a step-level `shell:`. The aggregator's job-level keys are pinned exactly, and the workflow
        # has no top-level `defaults:`.
        self.assertIsNone(re.search(r"^defaults:", self.text, re.M))
        ks = re.findall(r"^    ([A-Za-z0-9_-]+):", self.agg, re.M)
        self.assertEqual(
            ks, ["name", "needs", "if", "continue-on-error", "runs-on", "timeout-minutes", "permissions", "steps"]
        )

    def test_each_shard_attempt_creates_its_evidence_dir_right_after_checkout(self):
        # F2 (orchestrator 26A chose fable option a): a shard attempt that fails in setup must still upload an
        # artifact named for THIS run attempt, so a re-run never falls back to an older green attempt -- the
        # aggregator is RED on a latest-attempt artifact with no summary.json (journey-shard.test.mjs).
        sts = steps(self.shard)
        self.assertTrue(sts[0].startswith("      - uses: actions/checkout@"), sts[0])
        mark = sts[1]
        self.assertEqual(mark.split("\n")[0], "      - name: Mark this attempt's evidence dir")
        self.assertEqual(run_block(mark), [
            "mkdir -p packages/web-browser-gate/.evidence",
            'echo "run_attempt=$GITHUB_RUN_ATTEMPT sha=$GITHUB_SHA started=$(date -u +%Y-%m-%dT%H:%M:%SZ)"'
            " > packages/web-browser-gate/.evidence/shard-started.txt",
        ])
        self.assertEqual(sorted(re.findall(r"^        ([a-z-]+):", mark, re.M)), ["run"])
        names = [re.search(r"name: (.*)$", s.split("\n")[0]) for s in sts]
        names = [m.group(1) if m else None for m in names]
        self.assertLess(names.index("Mark this attempt's evidence dir"), names.index("Install deps (pnpm, worker, mocks, ffmpeg, psql)"))
        # the directory it creates is exactly what the if: always() upload uploads, under this attempt's name
        up = step(self.shard, "Upload evidence")
        self.assertRegex(up, r"\n          path: packages/web-browser-gate/\.evidence/\n")
        self.assertEqual(step_key(up, "if"), "always()")
        self.assertEqual(sts[-1], up)

    def test_aggregate_artifact_dir_name_matches_shard_artifact_name(self):
        here = os.path.join(ROOT, "packages", "web-browser-gate", "journeys", "aggregate.mjs")
        with open(here, encoding="utf-8") as f:
            src = f.read()
        self.assertIn("/^browser-journeys-evidence-shard-([0-9]+)-of-([0-9]+)-attempt-([0-9]+)$/", src)


class ServiceImagesTest(unittest.TestCase):
    """#999 (Jon L999): every postgres service image in ci.yml comes from this repo's public ghcr mirror (Jon LIMG)
    of the Docker official image and keeps the version, tag and sha256 digest it had on Docker Hub. The list is exact and in
    file order, so a line that goes back to Docker Hub, loses or swaps its digest, or names another registry or
    repository fails here, and so does a new `image:` line that is not added to this list."""

    PG = "ghcr.io/jdc000000/ci-postgres:"
    PG16 = PG + "16-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139"
    PG17 = PG + "17-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0"
    EXPECTED = [
        ("test", PG16),
        ("worker-tests-pg17", PG17),
        ("fixture-pipeline", PG16),
        ("fixture-pipeline", "bitnamilegacy/minio:2025.7.23-debian-12-r5"),
        ("browser-journeys-shard", PG17),
        ("supabase-prelude-migrations", PG + "${{ matrix.pg }}-alpine"),
        ("advisory-diff-mutants", PG17),
    ]

    @classmethod
    def setUpClass(cls):
        with open(CI_YML, encoding="utf-8") as f:
            cls.jobs = {k: strip_comments(v) for k, v in jobs(f.read()).items()}

    def test_every_service_image_is_exactly_the_pinned_one(self):
        got = [(job, m.group(1).strip()) for job, body in self.jobs.items() for m in re.finditer(r"^\s*image:(.*)$", body, re.M)]
        self.assertEqual(got, self.EXPECTED)

    def test_supabase_matrix_is_16_and_17(self):
        self.assertRegex(self.jobs["supabase-prelude-migrations"], r"\n\s+pg: \['16', '17'\]\n")

    def test_no_job_adds_registry_credentials_or_a_job_container(self):
        for job, body in self.jobs.items():
            with self.subTest(job=job):
                self.assertIsNone(re.search(r"^\s*credentials\s*:", body, re.M))
                self.assertIsNone(key(body, "container"))


class MirrorWorkflowTest(unittest.TestCase):
    """Jon LIMG: mirror-ci-images.yml copies exactly the digests ci.yml pins, is the only workflow that can get
    `packages: write`, uses no secret but the job token and no action, and runs only by hand or on a v3/main push."""

    WF_DIR = os.path.join(os.path.dirname(CI_YML))
    MIRROR = os.path.join(WF_DIR, "mirror-ci-images.yml")
    EXPRESSIONS = {
        "secrets.GITHUB_TOKEN",
        "github.actor",
        "github.repository_owner",
        "matrix.tag",
        "matrix.digest",
    }

    @staticmethod
    def _code(text):
        return "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))

    @classmethod
    def setUpClass(cls):
        with open(cls.MIRROR, encoding="utf-8") as f:
            cls.src = f.read()
        cls.code = cls._code(cls.src)

    def _workflows(self):
        for name in sorted(os.listdir(self.WF_DIR)):
            if name.endswith((".yml", ".yaml")):
                with open(os.path.join(self.WF_DIR, name), encoding="utf-8") as f:
                    yield name, self._code(f.read())

    def test_mirrors_exactly_the_ci_digests(self):
        want = sorted(p.split(":", 1)[1].replace("@", " ") for p in (ServiceImagesTest.PG16, ServiceImagesTest.PG17))
        got = sorted(f"{t} {d}" for t, d in re.findall(r"- tag: (\S+)\n\s+digest: (sha256:[0-9a-f]{64})", self.code))
        self.assertEqual(got, want)
        self.assertEqual(len(re.findall(r"(?m)^\s+- tag:", self.code)), 2)

    def test_copy_is_by_digest_into_this_owners_namespace_and_checked(self):
        lines = [l.strip() for l in self.code.splitlines()]
        self.assertIn("SRC: public.ecr.aws/docker/library/postgres:${{ matrix.tag }}@${{ matrix.digest }}", lines)
        self.assertIn("DST: ghcr.io/${{ github.repository_owner }}/ci-postgres:${{ matrix.tag }}", lines)
        self.assertIn("DIGEST: ${{ matrix.digest }}", lines)
        self.assertIn("set -euo pipefail", lines)
        self.assertIn("SRC2: docker.io/library/postgres:${{ matrix.tag }}@${{ matrix.digest }}", lines)
        self.assertIn('for src in "$SRC" "$SRC2"; do', lines)
        self.assertIn('docker buildx imagetools create --tag "$DST" "$src" && { ok=1; break 2; }', lines)
        self.assertIn('[ "$ok" = 1 ] || { echo "::error::could not copy $DIGEST from either source"; exit 1; }', lines)
        self.assertIn('[ "$got" = "$DIGEST" ] || { echo "::error::digest mismatch: $got != $DIGEST"; exit 1; }', lines)
        self.assertEqual(lines[-1], '[ "$got" = "$DIGEST" ] || { echo "::error::digest mismatch: $got != $DIGEST"; exit 1; }')
        self.assertEqual(len(re.findall(r"\bSRC\b\s*[:=]", self.code)), 1)
        self.assertEqual(len(re.findall(r"\b(?:DST|got|DIGEST)=", self.code)), 2)  # DST="${DST,,}" and got=$(...)

    def test_triggers_are_dispatch_and_main_push_only(self):
        m = re.search(r"\non:\n((?:(?:  .*)?\n)+?)(?=\S)", self.code + "\n")
        self.assertIsNotNone(m)
        self.assertEqual(
            [l for l in m.group(1).splitlines() if l.strip()],
            [
                "  workflow_dispatch:",
                "  push:",
                "    branches: [v3/main]",
                "    paths: ['.github/workflows/mirror-ci-images.yml']",
            ],
        )
        self.assertEqual(len(re.findall(r"(?m)^[\"']?on[\"']?\s*:", self.code)), 1)
        self.assertNotRegex(self.code, r"pull_request|workflow_run|issue_comment|schedule|workflow_call")

    def test_no_expression_in_a_run_script_and_no_secret_but_the_job_token(self):
        self.assertEqual(set(re.findall(r"\$\{\{\s*(.*?)\s*\}\}", self.code)), self.EXPRESSIONS)
        self.assertEqual(re.findall(r"secrets\.\w+", self.code), ["secrets.GITHUB_TOKEN"])
        self.assertNotRegex(self.code, r"(?m)^\s*(?:-\s+)?uses:")
        in_run = False
        for line in self.code.splitlines():
            if re.match(r"\s+run:", line):
                in_run = line.rstrip().endswith("|")
                self.assertNotIn("${{", line)
            elif in_run and re.match(r"\s{10}\S", line):
                self.assertNotIn("${{", line)
            else:
                in_run = False

    def test_packages_write_only_in_the_mirror_job(self):
        hits = []
        for name, body in self._workflows():
            hits += [(name, m) for m in re.findall(r"packages[\"']?\s*:\s*[\"']?([\w-]+)", body)]
            self.assertNotRegex(body, r"write-all", name)
            self.assertRegex(body, r"(?m)^permissions:", f"{name}: no top-level permissions, so the repo default applies")
        self.assertEqual(hits, [("mirror-ci-images.yml", "write")])
        self.assertEqual(re.findall(r"(?m)^  (\S+):\s*$", self.code.split("\njobs:\n", 1)[1]), ["mirror"])
        self.assertEqual(
            re.findall(r"(?m)^( *)permissions:\n((?:\1  \S.*\n)+)", self.code + "\n"),
            [("", "  contents: read\n"), ("    ", "      contents: read\n      packages: write\n")],
        )


if __name__ == "__main__":
    unittest.main()
