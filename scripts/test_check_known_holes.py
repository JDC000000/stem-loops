"""Tests for scripts/check_known_holes.py (Lint: secret scan, pip-audit, pnpm audit). Offline: gitleaks, pip-audit and pnpm are small
stand-ins, the GitHub advisory database is a local HTTP server. Run: python3 -m unittest scripts/test_check_known_holes.py"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_known_holes", HERE / "check_known_holes.py")
kh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kh)
SHIPPED_BLOCK_EVERYWHERE = kh.BLOCK_EVERYWHERE

GHSA = "GHSA-aaaa-bbbb-cccc"
OSV, GH = "/api.osv.dev/v1/vulns", "/api.github.com/advisories"


class Base(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = Path(d.name)
        env = mock.patch.dict(os.environ)   # each test says which CI event it runs under; none = a serious advisory fails
        env.start()
        switch = mock.patch.object(kh, "BLOCK_EVERYWHERE", False)   # the per-event rules; the shipped value has its own test
        switch.start()
        self.addCleanup(switch.stop)
        self.addCleanup(env.stop)
        os.environ.pop("GITHUB_EVENT_NAME", None)

    def tool(self, name, stdout="", stderr="", rc=0):
        """A stand-in program that prints fixed text and records its arguments."""
        (self.dir / f"{name}.out").write_text(stdout)
        (self.dir / f"{name}.err").write_text(stderr)
        p = self.dir / name
        p.write_text(f'#!/bin/sh\necho "$@" >> "{p}.args"\ncat "{p}.err" >&2\ncat "{p}.out"\nexit {rc}\n')
        p.chmod(0o755)
        return str(p)

    def main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = kh.main(list(argv))
        return rc, out.getvalue()


class Ratings(BaseHTTPRequestHandler):
    table: dict = {}
    asked: list = []
    fail: list = []   # the status codes of the first answers

    def do_GET(self):
        self.asked.append(self.path)
        body = self.table.get(self.path)
        self.send_response(self.fail.pop(0) if self.fail else 200 if body is not None else 404)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def log_message(self, *a):
        pass


class Pip(Base):
    def setUp(self):
        super().setUp()
        Ratings.table, Ratings.asked, Ratings.fail = {}, [], []
        self.req = self.dir / "req.txt"
        self.req.write_text("# a comment\nold==1.0  # why\n\nok==1\n")
        srv = HTTPServer(("127.0.0.1", 0), Ratings)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.urls = [(p, u.replace("https://", f"http://127.0.0.1:{srv.server_port}/")) for p, u in kh.RATING_URLS]
        for m in (mock.patch.object(kh, "RATING_URLS", self.urls), mock.patch.object(kh, "RATING_PAUSE", 0),
                  mock.patch.dict(os.environ, {"no_proxy": "127.0.0.1"})):
            m.start()
            self.addCleanup(m.stop)

    def audit(self, *vulns, stderr="", rc=1, deps=None):
        deps = deps if deps is not None else [{"name": "ok", "version": "1", "vulns": []}, {"name": "old", "version": "1.0", "vulns": list(vulns)}]
        return self.main("pip", "--pip-audit", self.tool("pip-audit", json.dumps({"dependencies": deps, "fixes": []}), stderr, rc), str(self.req))

    @staticmethod
    def vuln(fix=("2.0",), id="CVE-2026-1", aliases=(GHSA,)):
        return {"id": id, "fix_versions": list(fix), "aliases": list(aliases), "description": "d"}

    def test_severity_decides_when_a_fix_exists(self):
        for sev, want in (("critical", 1), ("high", 1), ("medium", 0), ("low", 0)):
            with self.subTest(sev=sev):
                Ratings.table = {f"{GH}/{GHSA}": {"severity": sev}}
                rc, out = self.audit(self.vuln())
                self.assertEqual(rc, want, out)
                self.assertIn(f"old 1.0 {GHSA}: {sev}, fixed in 2.0", out)

    def test_osv_first_then_github(self):
        gh = {f"{GH}/{GHSA}": {"severity": "high"}}
        for osv, want in (({"severity": [{"type": "CVSS_V3", "score": "x"}], "database_specific": {"severity": "CRITICAL"}}, 1),
                          ({"database_specific": {"severity": "MODERATE"}}, 0),   # answered: GitHub is not asked
                          ({"severity": [{"type": "CVSS_V3", "score": "x"}]}, 1), ({"database_specific": {}}, 1), ([], 1), (None, 1)):
            with self.subTest(osv=osv):
                Ratings.table, Ratings.asked[:] = {**gh, f"{OSV}/{GHSA}": osv}, []
                self.assertEqual(self.audit(self.vuln())[0], want)
                self.assertEqual(Ratings.asked[0], f"{OSV}/{GHSA}")
        self.assertEqual({u.split("/")[3] for _, u in self.urls}, {"api.osv.dev", "api.github.com"})

    def test_no_fixed_version_does_not_fail(self):
        Ratings.table = {f"{GH}/{GHSA}": {"severity": "critical"}}
        rc, out = self.audit(self.vuln(fix=()))
        self.assertEqual(rc, 0)
        self.assertIn("no fixed version yet", out)

    def test_cve_only_advisory_is_rated_by_cve(self):
        Ratings.table = {f"{GH}?cve_id=CVE-2026-1": [{"severity": "high"}]}
        self.assertEqual(self.audit(self.vuln(aliases=()))[0], 1)
        self.assertEqual(self.audit(self.vuln(id="PYSEC-2026-1", aliases=("CVE-2026-1",)))[0], 1)
        self.assertEqual(self.audit(self.vuln())[0], 1)   # the GHSA page is missing: the CVE is asked next

    def test_unknown_severity_warns_and_says_so(self):
        for table, why in (({}, "404"), ({f"{GH}/{GHSA}": {"severity": "unknown"}}, "no rating"), ({f"{GH}?cve_id=CVE-2026-1": []}, "no rating")):
            with self.subTest(table=table):
                Ratings.table = table
                rc, out = self.audit(self.vuln())
                self.assertEqual(rc, 0)
                self.assertIn(f"::warning::old 1.0 {GHSA}: fixed in 2.0, severity unknown", out)
        with mock.patch.object(kh, "RATING_URLS", [(".*", "http://127.0.0.1:9/{}")]):
            self.assertIn("rating not readable", self.audit(self.vuln())[1])

    def test_one_bad_advisory_among_others_fails(self):
        Ratings.table = {f"{GH}/{GHSA}": {"severity": "high"}}
        self.assertEqual(self.audit(self.vuln(id="X-1", aliases=()), self.vuln(), self.vuln(fix=()))[0], 1)

    def test_accepted_is_by_exact_id_and_has_a_reason(self):
        Ratings.table = {f"{GH}/{GHSA}": {"severity": "high"}}
        with mock.patch.dict(kh.ACCEPTED, {GHSA: "why not"}):
            rc, out = self.audit(self.vuln())
            self.assertEqual(rc, 0)
            self.assertIn("accepted: why not", out)
        for i, why in kh.ACCEPTED.items():
            self.assertRegex(i, r"^(GHSA(-[0-9a-z]{4}){3}|CVE-\d{4}-\d+)$")
            self.assertRegex(why, r"\(20\d\d-\d\d-\d\d\)$")

    def test_outage_warns_other_errors_fail(self):
        for err, want in (("requests.exceptions.ConnectionError: HTTPSConnectionPool", 0), ("pip_audit._service.interface.ServiceError", 0),
                          ("ERROR:pip_audit._cli:Could not connect to PyPI's vulnerability feed", 0),
                          ("requirement foo is not pinned to an exact version: foo>=1", 2), ("", 2)):
            with self.subTest(err=err):
                rc, out = self.main("pip", "--pip-audit", self.tool("pip-audit", "", err, 1), str(self.req))
                self.assertEqual(rc, want, out)
                self.assertIn("::warning::" if want == 0 else "::error::", out)
        self.assertEqual(self.audit(deps=[])[0], 2)
        self.assertEqual(self.main("pip", "--pip-audit", str(self.dir / "none"), str(self.req))[0], 2)

    def test_unpinned_line_named_like_an_outage_fails(self):
        err = "ERROR:pip_audit._cli:requirement ETIMEDOUT is not pinned to an exact version: ETIMEDOUT>=1"
        self.req.write_text("old==1.0\nETIMEDOUT>=1\n")
        self.assertEqual(self.main("pip", "--pip-audit", self.tool("pip-audit", "", err, 1), str(self.req))[0], 2)

    def test_only_exact_pins_are_audited(self):
        for line in ("foo", "foo>=1", "foo==1.*", "foo==1,<2", "-r other.txt", "-e .", "foo @ https://example.test/foo.whl", "foo[bar]==1", "foo==1 \\"):
            with self.subTest(line=line):
                self.req.write_text(f"old==1.0\n{line}\n")
                rc, out = self.audit()
                self.assertEqual(rc, 2, out)
                self.assertIn("every line must be name==version", out)
        self.assertFalse((self.dir / "pip-audit.args").exists())   # refused before the tool runs
        self.req.unlink()
        self.assertEqual(self.audit()[0], 2)
        self.req = HERE.parent / "apps/worker/constraints-prod.txt"
        self.assertEqual(self.audit(rc=0)[0], 0)

    def test_a_rating_gets_three_tries(self):
        Ratings.table = {f"{OSV}/{GHSA}": {"database_specific": {"severity": "CRITICAL"}}}
        for codes, want, asked in (([503, 429], 1, 3), ([403], 1, 2), ([503] * 3, 0, 5)):   # 3 at osv.dev, then a 404 at GitHub for each id
            with self.subTest(codes=codes):
                Ratings.fail, Ratings.asked[:] = list(codes), []
                rc, out = self.audit(self.vuln())
                self.assertEqual((rc, len(Ratings.asked)), (want, asked), out)
        Ratings.table, Ratings.asked[:] = {}, []
        self.audit(self.vuln())
        self.assertEqual(len(Ratings.asked), 3)   # 404 is an answer: each address once

    def test_ratings_stop_when_the_time_is_up(self):
        Ratings.table = {f"{OSV}/{GHSA}": {"database_specific": {"severity": "CRITICAL"}}}
        with mock.patch.object(kh, "RATING_BUDGET", -1):
            rc, out = self.audit(self.vuln())
        self.assertEqual((rc, Ratings.asked), (0, []))
        self.assertIn("::warning::old 1.0 " + GHSA + ": fixed in 2.0, severity unknown (rating not readable: TimeoutError)", out)

    def test_slow_service_is_an_outage(self):
        slow = self.dir / "slow"
        slow.write_text("#!/bin/sh\nexec sleep 30\n")
        slow.chmod(0o755)
        with mock.patch.object(kh, "TOOL_TIMEOUT", 0.2):
            rc, out = self.main("pip", "--pip-audit", str(slow), str(self.req))
        self.assertEqual(rc, 0)
        self.assertIn("::warning::", out)

    def test_skipped_package_is_reported(self):
        self.assertIn("::warning::gone: not audited: not on PyPI", self.audit(deps=[{"name": "gone", "skip_reason": "not on PyPI"}])[1])

    def test_outside_text_cannot_start_a_workflow_command(self):
        out = self.audit(deps=[{"name": "x\n::error::y", "skip_reason": "a\r\n::add-mask::b"}])[1]
        self.assertFalse([x for x in out.splitlines() if x.startswith(("::add-mask", "::error"))], out)


class NpmBase(Base):
    def audit(self, out, stderr="", rc=1):
        self.tool("pnpm", out if isinstance(out, str) else json.dumps(out), stderr, rc)
        with mock.patch.dict(os.environ, {"PATH": f"{self.dir}{os.pathsep}{os.environ['PATH']}"}):
            return self.main("npm")

    @staticmethod
    def doc(sev, patched=">=2.0.0", total=5):
        return {"advisories": {"1": {"id": 1, "module_name": "old", "severity": sev, "patched_versions": patched, "github_advisory_id": GHSA,
                                     "findings": [{"version": "1.0.0", "paths": []}]}}, "metadata": {"totalDependencies": total}}


class Npm(NpmBase):
    def test_severity_and_fix(self):
        for sev, patched, want in (("critical", ">=2.0.0", 1), ("high", ">=2.0.0", 1), ("moderate", ">=2.0.0", 0), ("low", ">=2.0.0", 0),
                                   ("critical", "<0.0.0", 0), ("high", "", 0), ("odd", ">=2.0.0", 0)):
            with self.subTest(sev=sev, patched=patched):
                rc, out = self.audit(self.doc(sev, patched))
                self.assertEqual(rc, want, out)
        self.assertIn("severity unknown (npm says 'odd')", out)
        self.assertEqual((self.dir / "pnpm.args").read_text().splitlines()[0], "audit --prod --json")

    def test_clean(self):
        self.assertEqual(self.audit({"advisories": {}, "metadata": {"totalDependencies": 5}}, rc=0)[0], 0)

    def test_outage_warns_other_errors_fail(self):
        for doc, want in (({"error": {"code": "ECONNREFUSED", "message": "m"}}, 0), ({"error": {"code": "ERR_PNPM_AUDIT_BAD_RESPONSE", "message": "503"}}, 0),
                          ({"error": {"code": "ERR_PNPM_AUDIT_NO_LOCKFILE", "message": "m"}}, 2), ("not json", 2), ({}, 2), (self.doc("low", total=0), 2)):
            with self.subTest(doc=doc):
                self.assertEqual(self.audit(doc)[0], want)


class Blocks(NpmBase):
    """Where a serious advisory fails the run and where it only warns."""
    DEPS = ("package.json", "apps/web/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "apps/worker/constraints-prod.txt",
            "apps/worker/requirements.txt", "apps/worker/requirements-dev.txt", ".github/pip-audit-requirements.txt", "apps/worker/pyproject.toml")
    SCAN = ("scripts/check_known_holes.py", "scripts/test_check_known_holes.py", ".github/workflows/ci.yml", ".github/gitleaks.toml")
    OTHER = ("AGENTS.md", "apps/web/src/package.json.ts", "docs/requirements.md", "apps/worker/main.py", "scripts/session-merge.sh")

    def setUp(self):
        super().setUp()
        old = os.getcwd()
        self.addCleanup(os.chdir, old)
        self.repo = self.dir / "repo"
        self.repo.mkdir()
        os.chdir(self.repo)
        self.git("init", "-q", "-b", "base")
        self.commit("gone/package.json", "start.txt")

    def git(self, *a):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", *a], check=True, capture_output=True)

    def commit(self, *files):
        for f in files:
            Path(f).parent.mkdir(parents=True, exist_ok=True)
            with open(f, "a") as h:
                h.write("x\n")
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "c")

    def run_as(self, event, sev="critical"):
        os.environ["GITHUB_EVENT_NAME"] = event
        return self.audit(self.doc(sev))

    def test_scope(self):
        for f in self.DEPS + self.SCAN:
            self.assertTrue(kh.SCOPE_RE.search(f), f)
        for f in self.OTHER:
            self.assertFalse(kh.SCOPE_RE.search(f), f)
        tracked = subprocess.run(["git", "ls-files"], cwd=HERE.parent, capture_output=True, text=True, check=True).stdout.splitlines()
        for f in self.DEPS + self.SCAN:
            self.assertIn(f, tracked)

    def test_pull_request_and_queue(self):
        for event in ("pull_request", "merge_group"):
            for f, want in (("pnpm-lock.yaml", 1), ("apps/worker/constraints-prod.txt", 1), ("scripts/check_known_holes.py", 1), ("AGENTS.md", 0)):
                with self.subTest(event=event, f=f):
                    self.commit("README.md", f)
                    rc, out = self.run_as(event)
                    self.assertEqual(rc, want, out)
                    self.assertIn(("::error::" if want else "::warning::") + f"old 1.0.0 {GHSA}: critical, fixed in >=2.0.0. Update it.", out)
                    self.assertIn(f"touches {f}" if want else "Warning only: this change touches no dependency file", out)

    def test_removed_or_renamed_manifest_is_a_change(self):
        self.git("mv", "gone/package.json", "gone/other.txt")
        self.commit()
        self.assertEqual(self.run_as("pull_request")[0], 1)

    def test_only_the_change_itself_counts(self):
        # as in CI: HEAD is a merge whose first parent is the base. The base moved a lockfile; the PR did not.
        self.git("checkout", "-q", "-b", "pr")
        self.commit("AGENTS.md")
        self.git("checkout", "-q", "base")
        self.commit("pnpm-lock.yaml")
        self.git("merge", "-q", "--no-ff", "-m", "m", "pr")
        self.assertEqual(self.run_as("pull_request")[0], 0)
        self.git("checkout", "-q", "pr")
        self.commit("package.json")
        self.commit("AGENTS.md")   # not the PR's last commit
        self.git("checkout", "-q", "base")
        self.git("merge", "-q", "--no-ff", "-m", "m", "pr")
        self.assertEqual(self.run_as("pull_request")[0], 1)

    def test_push_warns(self):
        self.commit("pnpm-lock.yaml")
        rc, out = self.run_as("push")
        self.assertEqual(rc, 0)
        self.assertIn("::warning::", out)
        self.assertNotIn("::error::", out)

    def test_not_known_fails(self):
        self.commit("AGENTS.md")
        for event in ("", "schedule", "workflow_dispatch"):
            self.assertEqual(self.run_as(event)[0], 1, event)
        self.git("checkout", "-q", "--orphan", "alone")   # no first parent to compare with
        self.commit("AGENTS.md")
        for event in ("pull_request", "merge_group"):
            rc, out = self.run_as(event)
            self.assertEqual(rc, 1)
            self.assertIn("the changed files could not be read", out)

    def test_the_switch_blocks_everywhere(self):
        self.commit("AGENTS.md")
        self.assertIs(SHIPPED_BLOCK_EVERYWHERE, True)   # JON 30Q-EXTRA (b), 2026-12-24
        with mock.patch.object(kh, "BLOCK_EVERYWHERE", True):
            for event in ("push", "pull_request", "merge_group"):
                self.assertEqual(self.run_as(event)[0], 1, event)
                self.assertEqual(self.run_as(event, "moderate")[0], 0, event)

    def test_not_checked_fails_on_every_event(self):
        for event in ("push", "pull_request"):
            os.environ["GITHUB_EVENT_NAME"] = event
            self.assertEqual(self.audit("not json")[0], 2)


class Secrets(Base):
    HIT = {"RuleID": "r", "File": "a.py", "StartLine": 3, "Commit": "f" * 40, "Secret": "REDACTED"}

    def setUp(self):
        super().setUp()
        self.repo = self.dir / "repo"
        self.repo.mkdir()
        for a in (["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "a"], ["commit", "-q", "--allow-empty", "-m", "b"]):
            subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", *a], cwd=self.repo, check=True)

    def fake(self, files=(), commits=(), rc=None, err=""):
        """A stand-in gitleaks: writes the given hits as its report, exit 9 when there are any."""
        p = self.dir / "gitleaks"
        p.write_text(f'''#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
open({str(p) + ".args"!r}, "a").write(json.dumps(a) + "\\n")
hits = {{"dir": {list(files)!r}, "git": {list(commits)!r}}}[a[0]]
sys.stderr.write({err!r})
json.dump(hits, open(a[a.index("--report-path") + 1], "w"))
sys.exit({rc!r} if {rc!r} is not None else 9 if hits else 0)
''')
        p.chmod(0o755)
        return str(p)

    def scan(self, binary, *extra):
        old = os.getcwd()
        os.chdir(self.repo)
        try:
            return self.main("secrets", "--gitleaks", binary, *extra)
        finally:
            os.chdir(old)

    def test_files_and_commits(self):
        self.assertEqual(self.scan(self.fake())[0], 0)
        self.assertEqual(self.scan(self.fake(files=[self.HIT]))[0], 1)
        for event in ("push", "pull_request", "merge_group"):   # a secret fails on every event
            with mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": event}):
                self.assertEqual(self.scan(self.fake(files=[self.HIT]))[0], 1)
        (self.dir / "gitleaks.args").unlink()
        self.assertEqual(self.scan(self.fake())[0], 0)
        self.assertEqual(self.scan(self.fake())[0], 0)
        rc, out = self.scan(self.fake(commits=[self.HIT]), "--range", "HEAD^..HEAD")
        self.assertEqual(rc, 1)
        self.assertIn("possible secret in the commits: r at a.py:3 ffffffffffff", out)
        self.assertEqual(self.scan(self.fake(commits=[self.HIT]))[0], 0)   # no range: files only
        last = [json.loads(x) for x in (self.dir / "gitleaks.args").read_text().splitlines()]
        self.assertTrue(all("--redact" in a and "--ignore-gitleaks-allow" in a for a in last))
        self.assertIn("--log-opts=--diff-merges=first-parent HEAD^..HEAD", last[3])

    def test_a_scan_that_did_not_run_fails(self):
        self.assertEqual(self.scan(self.fake(rc=1))[0], 2)
        self.assertEqual(self.scan(self.fake(rc=9))[0], 2)
        self.assertEqual(self.scan(self.fake(err="1:00PM ERR failed to scan Git repository"))[0], 2)
        self.assertEqual(self.scan(self.fake(), "--range", "nope..HEAD")[0], 2)

    def test_ignore_file_refused(self):
        (self.repo / ".gitleaksignore").write_text("a.py:r:3\n")
        self.assertEqual(self.scan(self.fake())[0], 2)

    def test_download_is_checked_against_the_pin(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as t:
            info = tarfile.TarInfo("gitleaks")
            info.size = 2
            t.addfile(info, io.BytesIO(b"hi"))
        data = buf.getvalue()
        with mock.patch.object(kh.urllib.request, "urlopen", lambda *a, **k: contextlib.closing(io.BytesIO(data))):
            with self.assertRaisesRegex(kh.NotChecked, "SHA-256"):
                kh.fetch_gitleaks(self.dir)
            with mock.patch.object(kh, "GITLEAKS_SHA256", hashlib.sha256(data).hexdigest()):
                self.assertEqual(kh.fetch_gitleaks(self.dir).read_bytes(), b"hi")


class Wiring(unittest.TestCase):
    """The three steps are in the required Lint job and nothing there makes them optional."""

    def setUp(self):
        text = (HERE.parent / ".github/workflows/ci.yml").read_text()
        self.lint = re.search(r"\n  lint:\n(.*?)\n  [a-z][\w-]*:\n", text, re.S).group(1)

    def test_steps(self):
        self.assertIn("\n    name: Lint\n", "\n" + self.lint)
        for cmd in ('check_known_holes.py secrets "${range[@]}"', "apps/worker/constraints-prod.txt\n", "check_known_holes.py npm\n", '--range "HEAD^1..HEAD^2"'):
            self.assertIn(cmd, self.lint)
        self.assertNotIn("continue-on-error", self.lint)
        self.assertNotRegex(self.lint, r"(?m)^\s+if:")
        self.assertIn("install -q --require-hashes -r .github/pip-audit-requirements.txt", self.lint)
        self.assertNotIn("GITHUB_EVENT_NAME", self.lint)   # the script reads the real event; no step sets it
        self.assertNotRegex(self.lint, r"check_known_holes\.py[^\n]*\|\|")
        self.assertLess(self.lint.index("secrets"), self.lint.index("Install Python deps"))

    def test_pinned(self):
        self.assertRegex(kh.GITLEAKS_URL, r"/v\d+\.\d+\.\d+/")
        self.assertRegex(kh.GITLEAKS_SHA256, r"^[0-9a-f]{64}$")
        pins = [x for x in (HERE.parent / ".github/pip-audit-requirements.txt").read_text().splitlines() if x and x[0] not in "# "]
        self.assertTrue(pins and all(re.match(r"[\w.-]+==[\w.]+ ", x) for x in pins), pins)

    def test_allow_list_is_path_and_whole_value(self):
        import tomllib
        cfg = tomllib.loads((HERE.parent / ".github/gitleaks.toml").read_text())
        self.assertEqual(set(cfg), {"title", "extend", "allowlists"})
        self.assertEqual(cfg["extend"], {"useDefault": True})
        for a in cfg["allowlists"]:
            self.assertEqual(set(a), {"description", "targetRules", "condition", "paths", "regexes"})
            self.assertTrue(a["targetRules"])   # without it gitleaks skips the whole file, not just the listed value
            self.assertEqual(a["condition"], "AND")
            for x in a["paths"] + a["regexes"]:
                self.assertTrue(x.startswith("^") and x.endswith("$") and ".*" not in x, x)
            for x in a["paths"]:   # test-only files: the two test folders, the browser journeys, or a *.test.mjs file
                self.assertTrue(x.startswith(("^apps/web/test/", "^apps/worker/tests/", "^packages/web-browser-gate/journeys/"))
                                or x.endswith(r"\.test\.mjs$"), x)
                if "/journeys/" in x:   # journeys are named one by one: letters, or a list of names in brackets
                    self.assertRegex(x, r"^\^packages/web-browser-gate/journeys/(?:[\w-]+|\([\w-]+(?:\|[\w-]+)*\))\\\.mjs\$$")
            for x in a["regexes"]:   # whole literal values, no open pattern
                self.assertRegex(x, r"^\^(?:[\w-]|\[\w+\]|\((?:[\w\[\]-]|\|)+\))+\$$")


if __name__ == "__main__":
    unittest.main()
