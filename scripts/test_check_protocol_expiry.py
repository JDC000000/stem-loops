"""Offline tests for scripts/check_protocol_expiry.py (merge-protocol expiry alert, plan rank 6, session 27A).
Stdlib unittest; runs the tool as a subprocess with --now on a throwaway copy of the CONFIG line.
Run: python3 -m unittest scripts/test_check_protocol_expiry.py
"""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "check_protocol_expiry.py")
SCRIPT = os.path.join(HERE, "session-merge.sh")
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

    # -- the real file
    def test_repo_session_merge_value(self):
        p = self.run_tool("2026-12-11T00:00:00Z", file=SCRIPT)
        self.assertState(p, "ok"); self.assertIn(f"PROTOCOL_VALID_TO={VT}", p.stdout)
        self.assertIn("35d 0h 0m left", p.stdout)


if __name__ == "__main__":
    unittest.main()
