"""Offline tests for scripts/check_protocol_expiry.py (merge-protocol expiry alert, plan rank 6, session 27A).
Stdlib unittest; runs the tool as a subprocess with --now on a throwaway copy of the CONFIG line.
Run: python3 -m unittest scripts/test_check_protocol_expiry.py
"""
import hashlib
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "check_protocol_expiry.py")
SCRIPT = os.path.join(HERE, "session-merge.sh")
WORKFLOW = os.path.join(HERE, "..", ".github", "workflows", "protocol-expiry.yml")
VT = "2027-01-15T00:00:00Z"
HEAD = '#!/usr/bin/env bash\n# PROTOCOL_VALID_TO=1999-01-01T00:00:00Z (a comment, never read)\nPROTOCOL_ID="PROTOCOL X"\n'


class ProtocolExpiry(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_tool(self, now, body=None, file=None):
        if file is None:
            file = os.path.join(self.tmp.name, "session-merge.sh")
            with open(file, "w", encoding="utf-8") as f:
                f.write(HEAD + (f"PROTOCOL_VALID_TO={VT}\n" if body is None else body) + 'DEPLOY_SLOTS=("18:00 18:30")\n')
        args = [sys.executable, "-I", TOOL, "--file", file] + ([] if now is None else ["--now", now])
        return subprocess.run(args, capture_output=True, text=True, timeout=30)

    def assertState(self, p, state):
        out = p.stdout + p.stderr
        if state == "ok":
            self.assertEqual(p.returncode, 0, out); self.assertTrue(p.stdout.startswith("OK: "), out)
            self.assertNotIn("::warning::", out); self.assertNotIn("::error::", out)
        elif state == "warn":
            self.assertEqual(p.returncode, 0, out); self.assertTrue(p.stdout.startswith("::warning::"), out)
            self.assertNotIn("::error::", out)
        else:
            self.assertEqual(p.returncode, 1, out); self.assertTrue(p.stdout.startswith("::error::"), out)
            self.assertNotIn("::warning::", out)

    # -- the table in the PR body
    def test_more_than_7_days_ok(self):
        p = self.run_tool("2026-12-11T12:00:00Z")
        self.assertState(p, "ok"); self.assertIn("34d 12h 0m left", p.stdout)

    def test_5_days_warn(self):
        p = self.run_tool("2027-01-10T00:00:00Z")
        self.assertState(p, "warn"); self.assertIn("5d 0h 0m left", p.stdout)

    def test_1_day_fail(self):
        p = self.run_tool("2027-01-14T00:00:00Z")
        self.assertState(p, "fail"); self.assertIn("1d 0h 0m left", p.stdout)

    def test_past_fail(self):
        for now in (VT, "2027-01-15T00:00:01Z", "2027-02-01T00:00:00Z"):
            with self.subTest(now=now):
                self.assertState(self.run_tool(now), "fail")
        self.assertIn("-17d 0h 0m left", self.run_tool("2027-02-01T00:00:00Z").stdout)

    def test_boundary_7_days(self):
        self.assertState(self.run_tool("2027-01-08T00:00:00Z"), "ok")      # exactly 7 days: OK
        self.assertState(self.run_tool("2027-01-08T00:00:01Z"), "warn")    # 1 s under: warn
        self.assertState(self.run_tool("2027-01-07T23:59:59Z"), "ok")

    def test_boundary_2_days(self):
        self.assertState(self.run_tool("2027-01-13T00:00:00Z"), "warn")    # exactly 2 days: warn
        self.assertState(self.run_tool("2027-01-13T00:00:01Z"), "fail")    # 1 s under: fail
        self.assertState(self.run_tool("2027-01-12T23:59:59Z"), "warn")

    def test_missing_fail(self):
        for body in ("", "# PROTOCOL_VALID_TO=2027-01-15T00:00:00Z\n", "PROTOCOL_VALID_FROM=2027-01-15T00:00:00Z\n"):
            with self.subTest(body=body):
                p = self.run_tool("2026-12-11T00:00:00Z", body)
                self.assertState(p, "fail"); self.assertIn("missing", p.stdout)

    def test_empty_value_fail(self):
        p = self.run_tool("2026-12-11T00:00:00Z", "PROTOCOL_VALID_TO=\n")
        self.assertState(p, "fail"); self.assertIn("not YYYY-MM-DDTHH:MM:SSZ", p.stdout)

    def test_malformed_fail(self):
        for v in ("2027-01-15", "2027-01-15T00:00:00", "2027-01-15T00:00:00+00:00", "2027-01-15 00:00:00Z", '"2027-01-15T00:00:00Z"',
                  "2027-13-01T00:00:00Z", "2027-02-30T00:00:00Z", "2027-01-15T24:00:00Z", "soon", "$(date)", "2027-01-15T00:00:00ZZ"):
            with self.subTest(v=v):
                p = self.run_tool("2026-12-11T00:00:00Z", f"PROTOCOL_VALID_TO={v}\n")
                self.assertState(p, "fail"); self.assertIn("PROTOCOL_VALID_TO=", p.stdout)

    def test_repeated_assignment_fail(self):
        p = self.run_tool("2026-12-11T00:00:00Z", f"PROTOCOL_VALID_TO={VT}\n  PROTOCOL_VALID_TO=2026-12-12T00:00:00Z\n")
        self.assertState(p, "fail"); self.assertIn("assigned 2 times", p.stdout)

    def test_trailing_comment_and_export_accepted(self):
        self.assertState(self.run_tool("2026-12-11T00:00:00Z", f"PROTOCOL_VALID_TO={VT}   # renewed\n"), "ok")
        self.assertState(self.run_tool("2026-12-11T00:00:00Z", f"export PROTOCOL_VALID_TO={VT}\n"), "ok")

    # -- timezone: the value is UTC ("Z" required) and --now's offset is honoured, never dropped
    def test_now_offset_is_honoured(self):
        # 2027-01-13T01:00+02:00 = 01-12T23:00Z: 2d 1h left = warn (offset dropped: 1d 23h = fail)
        p = self.run_tool("2027-01-13T01:00:00+02:00")
        self.assertState(p, "warn"); self.assertIn("2d 1h 0m left at 2027-01-12T23:00:00Z", p.stdout)
        # 2027-01-07T20:00-08:00 = 01-08T04:00Z: 6d 20h left = warn (offset dropped: 7d 4h = ok)
        self.assertState(self.run_tool("2027-01-07T20:00:00-08:00"), "warn")

    def test_naive_or_bad_now_is_usage_error(self):
        for now in ("2027-01-10T00:00:00", "tomorrow", ""):
            with self.subTest(now=now):
                p = self.run_tool(now)
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr); self.assertIn("usage", p.stderr)

    def test_unreadable_file_exit_2(self):
        p = self.run_tool("2026-12-11T00:00:00Z", file=os.path.join(self.tmp.name, "nope.sh"))
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr); self.assertIn("::error::cannot read", p.stdout)

    def test_real_clock_runs(self):
        p = self.run_tool(None)   # no --now: the wall clock; any of ok/warn/fail, never a usage error or a crash
        self.assertIn(p.returncode, (0, 1), p.stdout + p.stderr); self.assertNotIn("Traceback", p.stderr)

    # -- R1 (Fable B1): readonly/declare forms, the default --file, and the wall clock read as UTC whatever TZ is
    def test_declare_and_readonly_accepted(self):
        for pre in ("readonly ", "declare -r ", "declare -r -x ", "declare "):
            with self.subTest(pre=pre):
                self.assertState(self.run_tool("2026-12-11T00:00:00Z", f"{pre}PROTOCOL_VALID_TO={VT}\n"), "ok")

    def test_default_file_is_session_merge(self):
        p = subprocess.run([sys.executable, "-I", TOOL, "--now", "2026-12-11T00:00:00Z"], capture_output=True, text=True, timeout=30)
        self.assertState(p, "ok"); self.assertIn(SCRIPT, p.stdout)

    def test_wall_clock_is_utc_whatever_TZ(self):
        import datetime as dt
        for tz in ("Etc/GMT-14", "Etc/GMT+12"):   # UTC+14 / UTC-12
            for hours, state in ((7 * 24 + 7, "ok"), (7 * 24 - 7, "warn"), (2 * 24 + 7, "warn"), (2 * 24 - 7, "fail")):
                with self.subTest(tz=tz, hours=hours):
                    vt = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
                    file = os.path.join(self.tmp.name, "tz.sh")
                    with open(file, "w", encoding="utf-8") as f:
                        f.write(f"PROTOCOL_VALID_TO={vt}\n")
                    p = subprocess.run([sys.executable, "-I", TOOL, "--file", file], capture_output=True, text=True, timeout=30,
                                       env={**os.environ, "TZ": tz})
                    self.assertState(p, state)

    # -- the workflow (R1 design fix): the alert never blocks merges, deploys or other PRs
    def _steps(self):
        with open(WORKFLOW, encoding="utf-8") as f:
            text = f.read()
        return re.split(r"(?m)^(?=      - )", text.split("\n    steps:\n", 1)[1])

    def _job_head(self):
        with open(WORKFLOW, encoding="utf-8") as f:
            return f.read().split("\njobs:\n", 1)[1].split("\n    steps:\n", 1)[0]

    def test_workflow_check_step_never_fails_the_job_except_on_dispatch(self):
        steps = self._steps()
        check = [s for s in steps if re.search(r"(?m)^        run: python3 -I scripts/check_protocol_expiry\.py ", s)]
        self.assertEqual(len(check), 1, steps)
        coe = re.findall(r"(?m)^        continue-on-error:(.*)$", check[0])
        self.assertEqual([c.strip() for c in coe], ["${{ github.event_name != 'workflow_dispatch' }}"], check[0])
        with open(WORKFLOW, encoding="utf-8") as f:   # the only continue-on-error in the file, at step level
            self.assertEqual(len(re.findall(r"(?m)^[ \t-]*continue-on-error\s*:", f.read())), 1)
        tests = [s for s in steps if "scripts/test_check_protocol_expiry.py" in s]   # unit tests still fail the job, every trigger
        self.assertEqual(len(tests), 1, steps); self.assertNotIn("continue-on-error", tests[0])
        self.assertEqual(tests[0], "      - name: Unit tests (scripts/test_check_protocol_expiry.py)\n"
                                   "        run: python3 -I scripts/test_check_protocol_expiry.py -v\n")   # no "|| true", no if:
        self.assertEqual(check[0].rstrip("\n").split("\n")[-1],
                         "        run: python3 -I scripts/check_protocol_expiry.py --file scripts/session-merge.sh")
        self.assertIsNone(re.search(r"(?m)^[ \t-]*if\s*:", "".join(steps) + self._job_head()))   # no step or job is skipped

    def test_workflow_triggers_and_read_only(self):
        with open(WORKFLOW, encoding="utf-8") as f:
            text = f.read()
        on = text.split("\non:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(re.findall(r"(?m)^  ([a-z_]+):", on), ["schedule", "workflow_dispatch", "pull_request"])
        self.assertEqual(re.findall(r"(?m)^ *permissions:\n *(\S.*)$", text), ["contents: read", "contents: read"])
        self.assertNotIn("secrets.", text)
        self.assertEqual(re.findall(r"(?m)^ *([a-z-]+): *(read|write|none|read-all|write-all) *$", text), [("contents", "read")] * 2)
        self.assertNotIn("github.token", text); self.assertNotIn("GITHUB_TOKEN", text)
        self.assertIn("\n          persist-credentials: false\n", text)
        self.assertEqual(re.findall(r"(?m)^    - cron: (.*?)(?: +#.*)?$", text), ['"0 15 * * *"'])
        body = "\n".join(l for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#"))
        self.assertEqual(hashlib.sha256(body.encode()).hexdigest(),   # every non-comment line is pinned: change both together
                         "e7cbeef391757c38d1b0781a6390fe3a568eb0c43b15e0b2a56e6d91d4d8cca9")

    # -- the real file
    def test_repo_session_merge_value(self):
        p = self.run_tool("2026-12-11T00:00:00Z", file=SCRIPT)
        self.assertState(p, "ok"); self.assertIn(f"PROTOCOL_VALID_TO={VT}", p.stdout)
        self.assertIn("35d 0h 0m left", p.stdout)


if __name__ == "__main__":
    unittest.main()
