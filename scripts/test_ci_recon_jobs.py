"""Pins the audit F-G3 step 1 shape of the two credit-pack recon jobs in .github/workflows/ci.yml.

Plain-text parse (stdlib only: the CI step that runs scripts/test_*.py installs nothing and allows no skips).
- credit-pack-price-recon (pull_request only): maps NO secret, references no environment, forgives exit 3 (only) itself; it does
  not declare RECON_ALLOW_UNCONFIGURED, which stays declared exactly once ("0"; apps/worker/tests/test_check_credit_pack_prices.py).
- credit-pack-price-recon-stripe (push to v3/main only): environment ci-stripe, the 4 Stripe secrets, RECON_ALLOW_UNCONFIGURED "0".
- both pin their pip install with ==.
The run blocks are executed under bash with a stub `python` to prove that only exit 3 is forgiven, and only on the PR job.
Run: python3 -m unittest scripts/test_ci_recon_jobs.py  (or python3 -m pytest scripts/test_ci_recon_jobs.py)
"""
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CI = HERE.parent / ".github" / "workflows" / "ci.yml"
SECRET_EXPR = re.compile(r"\$\{\{[^}]*\bsecrets\b")  # any expression reading secrets: dot, bracket or toJSON(secrets)
SECRETS = ("STRIPE_SECRET_KEY", "STRIPE_PRICE_CREDITS_20", "STRIPE_PRICE_CREDITS_60", "STRIPE_PRICE_CREDITS_180")


def jobs(text):
    """{job id: job text} for the top-level jobs (2-space indented `id:` lines under `jobs:`)."""
    body = text.split("\njobs:\n", 1)[1]
    out, name = {}, None
    for line in body.splitlines():
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            name = m.group(1)
        if name:
            out.setdefault(name, []).append(line)
    return {k: "\n".join(v) for k, v in out.items()}


def code(job):
    """Job text without comment-only lines and trailing comments (so a comment naming a secret does not count)."""
    keep = []
    for line in job.splitlines():
        if line.lstrip().startswith("#"):
            continue
        keep.append(re.sub(r"\s+#\s.*$", "", line))
    return "\n".join(keep)


def run_blocks(job):
    out, cur, ind = [], None, None
    for line in job.splitlines():
        if cur is not None:
            if line.strip() == "" or (len(line) - len(line.lstrip())) > ind:
                cur.append(line[ind + 2:] if len(line) > ind + 2 else ""); continue
            out.append("\n".join(cur)); cur = None
        if line.strip() == "run: |":
            cur, ind = [], len(line) - len(line.lstrip())
    if cur is not None:
        out.append("\n".join(cur))
    return out


def env_value(job, key):
    m = re.search(r"^\s+" + key + r':\s*"([^"]*)"', code(job), re.M)
    return m.group(1) if m else None


class ReconJobs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        j = jobs(CI.read_text())
        cls.pr = j.get("credit-pack-price-recon", "")
        cls.st = j.get("credit-pack-price-recon-stripe", "")

    def test_both_jobs_exist(self):
        self.assertIn('name: "Credit pack price recon (audit M5)"', self.pr)
        self.assertTrue(self.st, "credit-pack-price-recon-stripe job missing")

    def test_pr_job_maps_no_secret_and_no_environment(self):
        c = code(self.pr)
        self.assertNotRegex(c, SECRET_EXPR)
        for s in SECRETS + ("DATABASE_URL",):
            self.assertNotRegex(c, re.compile(r"^\s+" + s + r":", re.M), s)
        self.assertNotRegex(c, re.compile(r"^\s+environment:", re.M), "the PR job must not reference an environment")

    def test_only_the_stripe_job_can_see_a_stripe_secret(self):
        # #576 R1 fable B1: no workflow-level secret mapping (it would reach every job, the PR job included), and no
        # job but the push-only Stripe job reads any secret (GITHUB_TOKEN excepted: check-tsd-refs uses it)
        text = CI.read_text()
        self.assertNotRegex(code(text.split("\njobs:\n", 1)[0]), SECRET_EXPR, "no workflow-level secret mapping")
        users = sorted(k for k, v in jobs(text).items()
                       if SECRET_EXPR.search(code(v).replace("${{ secrets.GITHUB_TOKEN }}", "")))
        self.assertEqual(users, ["credit-pack-price-recon-stripe"])

    def test_pr_job_runs_on_pull_request_only(self):
        self.assertRegex(code(self.pr), re.compile(r"^    if: github\.event_name == 'pull_request'\s*$", re.M))

    def test_switch_declared_once_in_the_stripe_job(self):
        self.assertIsNone(env_value(self.pr, "RECON_ALLOW_UNCONFIGURED"))
        self.assertEqual(len(re.findall(r"^\s+RECON_ALLOW_UNCONFIGURED:", code(CI.read_text()), re.M)), 1)

    def test_stripe_job_never_on_pull_request(self):
        m = re.search(r"^    if: (.*)$", code(self.st), re.M)
        self.assertIsNotNone(m, "the Stripe job needs an if:")
        cond = m.group(1)
        self.assertIn("github.event_name == 'push'", cond)
        self.assertIn("github.ref == 'refs/heads/v3/main'", cond)
        self.assertNotIn("||", cond)

    def test_stripe_job_uses_ci_stripe_and_maps_the_secrets(self):
        c = code(self.st)
        self.assertRegex(c, re.compile(r"^    environment: ci-stripe\s*$", re.M))
        for s in SECRETS:
            self.assertRegex(c, re.compile(r"^\s+" + s + r": \$\{\{ secrets\." + s + r" \}\}\s*$", re.M), s)
        self.assertEqual(env_value(self.st, "RECON_ALLOW_UNCONFIGURED"), "0")

    def test_pip_installs_pinned(self):
        for name, job in (("pr", self.pr), ("stripe", self.st)):
            lines = [l for l in code(job).splitlines() if "pip install" in l]
            self.assertEqual(len(lines), 1, name)
            pkgs = re.findall(r"'([^']+)'", lines[0])
            self.assertEqual(sorted(pkgs), ["psycopg[binary]==3.3.9", "stripe==17.1.0"], (name, lines[0]))

    def _run(self, job, rc, allow=""):
        (block,) = run_blocks(job)
        with tempfile.TemporaryDirectory() as d:
            stub = Path(d) / "python"
            stub.write_text(f"#!/usr/bin/env bash\nexit {rc}\n")
            stub.chmod(0o755)
            env = {"PATH": f"{d}:{os.environ['PATH']}"}
            if allow is not None:
                env["RECON_ALLOW_UNCONFIGURED"] = allow
            return subprocess.run(["bash", "-e", "-c", block], env=env, capture_output=True, text=True)

    def test_pr_run_block_forgives_only_exit_3(self):
        # whatever the switch says (unset, "0", "1"): the PR job forgives 3 and nothing else
        for allow in (None, "0", "1"):
            for rc in (0, 1, 2, 3):
                with self.subTest(allow=allow, rc=rc):
                    p = self._run(self.pr, rc, allow)
                    self.assertEqual(p.returncode, 0 if rc in (0, 3) else rc, p.stdout + p.stderr)
                    if rc == 3:
                        self.assertIn("::warning title=Credit pack price recon NOT RUN on PRs", p.stdout)

    def test_stripe_run_block_as_shipped_forgives_nothing(self):
        allow = env_value(self.st, "RECON_ALLOW_UNCONFIGURED")
        for rc in (0, 1, 2, 3):
            with self.subTest(rc=rc):
                self.assertEqual(self._run(self.st, rc, allow).returncode, rc)
        # and the switch still means what it says: "1" forgives exit 3 only
        for rc, want in ((3, 0), (1, 1), (2, 2)):
            with self.subTest(allow="1", rc=rc):
                self.assertEqual(self._run(self.st, rc, "1").returncode, want)


if __name__ == "__main__":
    unittest.main()
