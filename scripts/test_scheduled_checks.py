"""Pins the checks that only report: webkit-journeys.yml, live-site-check.yml, queue-test-staging.yml (30R).

They run on v3/main, where one red or missing-looking check holds every merge. So:

  * every step has an id, `continue-on-error: true` and its own timeout, and the timeouts add up to less than the
    job's (a job timeout fails the job whatever its steps say);
  * the job has no continue-on-error (it would leave a red check-run), no service container and no matrix;
  * the last step reads every step's outcome, writes the summary and sends ONE Sentry event when something failed.
    The script is run here for real, with a stub curl;
  * the `schedule:` timers are present but commented out until after go-live;
  * no job takes a required check's name, and nothing starts them but a person (or, later, the timer);
  * the queue test gets staging's credentials only.

Stdlib only (no PyYAML): the workflows are read as text. Run: python3 -m unittest scripts/test_scheduled_checks.py
"""
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF = os.path.join(ROOT, ".github", "workflows")
FILES = ("webkit-journeys.yml", "live-site-check.yml", "queue-test-staging.yml")
TIMED = FILES[:2]


def read(name):
    with open(os.path.join(WF, name), encoding="utf-8") as f:
        return f.read()


def code(text):
    """The workflow without comment lines and trailing comments."""
    lines = [re.sub(r"\s+#\s.*$", "", l) for l in text.splitlines() if not re.match(r"\s*#", l)]
    return "\n".join(lines) + "\n"


def job(text):
    """(job-level lines, [step text]) of the workflow's one job."""
    body = code(text).split("\njobs:\n", 1)[1]
    ids = re.findall(r"(?m)^  ([\w-]+):$", body)
    assert len(ids) == 1, ids
    head, steps = body.split("\n    steps:\n", 1)
    parts = re.split(r"(?m)^      - ", steps)
    assert not parts[0].strip()
    return head, ["        " + p for p in parts[1:]]


def key(step, name):
    m = re.findall(rf"(?m)^        {name}: ?(.*)$", step)
    assert len(m) <= 1, (name, m)
    return m[0] if m else None


def script(step):
    return "\n".join(l[10:] for l in step.split("        run: |\n", 1)[1].splitlines()) + "\n"


class ShapeTests(unittest.TestCase):
    def each(self):
        for name in FILES:
            text = read(name)
            with self.subTest(name):
                yield (name, text, *job(text))

    def test_every_step_has_an_id_a_timeout_and_continue_on_error(self):
        for name, _, head, steps in self.each():
            ids = [key(s, "id") for s in steps]
            self.assertNotIn(None, ids)
            self.assertEqual(len(set(ids)), len(ids))
            for s in steps:
                self.assertEqual(key(s, "continue-on-error"), "true", key(s, "name"))
                self.assertRegex(key(s, "timeout-minutes") or "", r"^\d+$", key(s, "name"))
            limit = int(re.search(r"(?m)^    timeout-minutes: (\d+)$", head)[1])
            self.assertLess(sum(int(key(s, "timeout-minutes")) for s in steps), limit)

    def test_nothing_outside_a_step_can_fail_the_job(self):
        for name, _, head, _ in self.each():
            for word in ("continue-on-error", "services:", "container:", "strategy:", "needs:"):
                self.assertNotIn(word, head)

    def test_only_a_person_can_start_them_and_the_timers_wait_commented_out(self):
        for name, text, _, _ in self.each():
            on = re.search(r"(?ms)^on:\n(.*?)^(?=\S)", code(text))[1]
            self.assertEqual(re.findall(r"(?m)^  (\w+):", on), ["workflow_dispatch"])
            waiting = re.findall(r"(?m)^  # schedule:\n  #   - cron: '([\d,*/ ]+)'", text)
            self.assertEqual(len(waiting), 1 if name in TIMED else 0)
            if name in TIMED:
                self.assertIn("OFF until after go-live", text)

    def test_they_only_read_the_repo_and_never_cancel_a_run(self):
        for name, text, _, _ in self.each():
            self.assertIn("\npermissions:\n  contents: read\n\n", code(text))
            self.assertEqual(code(text).count("permissions:"), 1)
            self.assertIn("cancel-in-progress: false", code(text))

    def test_no_required_check_name(self):
        sys.path.insert(0, os.path.join(ROOT, "scripts"))
        try:
            import ci_green_gate
        finally:
            sys.path.pop(0)
        required = set(ci_green_gate.REQUIRED_CONTEXTS)
        self.assertGreater(len(required), 3)
        for name, _, head, _ in self.each():
            self.assertNotIn(re.search(r"(?m)^    name: (.*)$", head)[1], required)

    def test_a_forced_failure_can_be_asked_for(self):
        for name, text, _, steps in self.each():
            forced = [s for s in steps if key(s, "id") == "forced"]
            self.assertEqual(len(forced), 1)
            self.assertEqual((key(forced[0], "if"), key(forced[0], "run")), ("inputs.force_fail", "exit 1"))
            self.assertRegex(text, r"force_fail:\n(?: {8}.*\n)*? {8}default: false\n")

    def test_the_last_step_reports_and_is_the_same_in_all_three(self):
        scripts = set()
        for name, _, _, steps in self.each():
            last = steps[-1]
            self.assertEqual((key(last, "id"), key(last, "if")), ("report", "always()"))
            self.assertIn("STEPS: ${{ toJSON(steps) }}", last)
            main = re.search(r"(?m)^          MAIN: (\w+)$", last)[1]
            self.assertIn(main, [key(s, "id") for s in steps])
            scripts.add(script(last))
        self.assertEqual(len(scripts), 1)

    def test_secrets(self):
        for name, text, _, steps in self.each():
            names = set(re.findall(r"secrets\.(\w+)", text))
            staging = {n for n in names if n.startswith("STAGING_")}
            self.assertEqual(names - staging, {"CI_SENTRY_DSN"})
            self.assertEqual(bool(staging), name == "queue-test-staging.yml")
            for s in steps:
                if "        run: |\n" in s:
                    self.assertNotIn("${{", script(s))

    def test_the_queue_test_always_sweeps_after_itself(self):
        steps = {key(s, "id"): s for s in job(read("queue-test-staging.yml"))[1]}
        self.assertLess(list(steps).index("queue"), list(steps).index("sweep"))
        self.assertEqual(key(steps["sweep"], "if"), "always()")
        self.assertEqual(key(steps["sweep"], "run"), "node scripts/queue_test_staging.mjs sweep")

    def test_the_main_step_ends_with_its_command_s_exit_code(self):
        for name, _, _, steps in self.each():
            main_id = re.search(r"(?m)^          MAIN: (\w+)$", steps[-1])[1]
            main = [s for s in steps if key(s, "id") == main_id][0]
            if name == "webkit-journeys.yml":
                self.assertIn("packages/web-browser-gate/stack/journeys.sh || code=$?\n", script(main))
                self.assertTrue(script(main).rstrip().endswith('exit "$code"'))
            elif name == "live-site-check.yml":
                self.assertIn("if node scripts/smoke_prod_web.mjs; then exit 0; fi", script(main))
                self.assertTrue(script(main).rstrip().endswith("exit 1"))
            else:
                self.assertEqual(key(main, "run"), "node scripts/queue_test_staging.mjs run")

    def test_the_checkout_keeps_no_token_actions_are_pinned_and_forks_do_not_run_them(self):
        for name, _, head, steps in self.each():
            self.assertIn("\n    if: github.repository == 'JDC000000/stem-loops'\n", head)
            uses = [key(s, "uses") for s in steps if key(s, "uses")]
            for u in uses:
                self.assertRegex(u, r"^[\w./-]+@[0-9a-f]{40}$")
            self.assertEqual([u.split("@")[0] for u in uses].count("actions/checkout"), 1)
            self.assertIn("persist-credentials: false", next(s for s in steps if (key(s, "uses") or "").startswith("actions/checkout@")))

    def test_only_the_queue_test_and_its_sweep_see_staging_s_credentials(self):
        steps = job(read("queue-test-staging.yml"))[1]
        self.assertEqual([key(s, "id") for s in steps if "secrets.STAGING_" in s], ["queue", "sweep"])
        for name, _, head, steps in self.each():
            self.assertNotIn("secrets.", head)
            self.assertEqual([key(s, "id") for s in steps if "secrets.CI_SENTRY_DSN" in s], ["report"])

    def test_runs_of_one_workflow_wait_for_each_other(self):
        for name, text, _, _ in self.each():
            self.assertIn("\nconcurrency:\n  group: %s\n  cancel-in-progress: false\n" % name[:-4], code(text))

    def test_a_site_that_fails_both_tries_fails_the_step(self):
        steps = {key(s, "id"): s for s in job(read("live-site-check.yml"))[1]}
        with tempfile.TemporaryDirectory() as d:
            for tool in ("node", "sleep", "curl"):
                path = os.path.join(d, tool)
                with open(path, "w") as f:
                    f.write("#!/bin/bash\nexit %d\n" % (1 if tool == "node" else 0))
                os.chmod(path, 0o755)
            p = subprocess.run(["bash", "-e", "-c", script(steps["site"])], env={"PATH": f"{d}:{os.environ['PATH']}"}, capture_output=True, timeout=30)
        self.assertEqual(p.returncode, 1)

    def test_the_webkit_run_is_webkit_with_the_policy_on(self):
        step = [s for s in job(read("webkit-journeys.yml"))[1] if key(s, "id") == "journeys"][0]
        self.assertIn("          JOURNEY_BROWSER: webkit\n          JOURNEY_ENFORCE_CSP: '1'\n", step)


class ReportTests(unittest.TestCase):
    """The report script, run as Actions runs it (`bash -e`), with a curl that only writes down what it got."""

    DSN = "https://abc123@o1.ingest.example.test/42"

    def report(self, steps, dsn=DSN, curl_exit=0):
        body = script(job(read(FILES[0]))[1][-1])
        with tempfile.TemporaryDirectory() as d:
            curl = os.path.join(d, "curl")
            with open(curl, "w") as f:
                f.write(f'#!/bin/bash\nprintf "%s\\n" "$*" >> {d}/args\ncat >> {d}/sent\nexit {curl_exit}\n')
            os.chmod(curl, os.stat(curl).st_mode | stat.S_IXUSR)
            with open(os.path.join(d, "step.sh"), "w") as f:
                f.write(body)
            env = {"PATH": f"{d}:{os.environ['PATH']}", "GITHUB_STEP_SUMMARY": f"{d}/summary", "GITHUB_SHA": "f" * 40,
                   "CHECK": "Some check", "MAIN": "journeys", "DSN": dsn, "RUN_URL": "https://example.test/run/1",
                   "STEPS": steps if isinstance(steps, str) else json.dumps({k: {"outputs": {}, "outcome": v, "conclusion": "success"} for k, v in steps.items()})}
            p = subprocess.run(["bash", "-e", f"{d}/step.sh"], env=env, capture_output=True, text=True, timeout=30)

            def got(n):
                path = os.path.join(d, n)
                if not os.path.exists(path):
                    return ""
                with open(path, encoding="utf-8") as f:
                    return f.read()
            return p, got("summary"), got("args").splitlines(), got("sent").splitlines()

    def test_all_good_is_a_summary_and_no_event(self):
        p, summary, calls, _ = self.report({"checkout": "success", "journeys": "success", "forced": "skipped"})
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("## Some check: passed", summary)
        self.assertIn("| journeys | success |", summary)
        self.assertEqual(calls, [])

    def test_a_failed_step_is_one_event_that_names_it(self):
        p, summary, calls, sent = self.report({"checkout": "success", "stack": "failure", "journeys": "skipped", "forced": "skipped"})
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("## Some check: FAILED (stack: failure, journeys: skipped)", summary)
        self.assertEqual(len(calls), 1)
        self.assertIn("https://o1.ingest.example.test/api/42/envelope/", calls[0])
        self.assertIn("sentry_key=abc123", calls[0])
        head, item, event = (json.loads(l) for l in sent)
        self.assertEqual((head["event_id"], item["type"]), (event["event_id"], "event"))
        self.assertRegex(event["event_id"], r"^[0-9a-f]{32}$")
        self.assertEqual(event["message"], "Some check failed: stack: failure, journeys: skipped")
        self.assertEqual(event["fingerprint"], ["scheduled-check", "Some check"])

    def test_every_way_of_not_passing_is_reported(self):
        for steps in ({"journeys": "failure"}, {"journeys": "cancelled"}, {"journeys": "skipped"}, {"checkout": "success"},
                      {"journeys": "success", "forced": "failure"}, "", "not json"):
            with self.subTest(steps):
                p, summary, calls, _ = self.report(steps)
                self.assertIn("FAILED", summary)
                self.assertEqual(len(calls), 1, p.stderr)

    def test_an_alert_that_cannot_be_sent_is_a_failed_step(self):
        p, summary, calls, _ = self.report({"journeys": "failure"}, dsn="")
        self.assertEqual((p.returncode, calls), (1, []))
        self.assertIn("No Sentry event was sent", summary)
        p, *_ = self.report({"journeys": "failure"}, curl_exit=22)
        self.assertNotEqual(p.returncode, 0)


if __name__ == "__main__":
    unittest.main()
