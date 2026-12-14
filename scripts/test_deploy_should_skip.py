"""Table-driven tests for scripts/deploy_should_skip.py (stdlib unittest, no network)."""
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import deploy_should_skip as dss  # noqa: E402

SHA = "5eb93b3fbfa2a0c28d0ed09682a0db9dffda3846"
OTHER = "0123456789abcdef0123456789abcdef01234567"
IMG = "registry.fly.io/stem-loops"


def machine(tag=None, image=None, state="started", checks=None, **extra):
    m = {"id": "m1", "state": state, "config": {}}
    if tag is not None:
        m["image_ref"] = {"registry": "registry.fly.io", "repository": "stem-loops", "tag": tag}
    if image is not None:
        m["config"]["image"] = image
    if checks is not None:
        m["checks"] = checks
    m.update(extra)
    return m


def nostate(**kw):
    m = machine(**kw)
    del m["state"]
    return m


def js(obj):
    return json.dumps(obj)


GOOD = f"sha-{SHA}"
PASS = {"name": "servicecheck-00-http-8080", "status": "passing"}

# (label, machines_text, sha, want_skip, want_level)
CASES = [
    # exact SHA, every live Machine started (+ passing checks) -> skip
    ("same full sha via image_ref.tag", js([machine(GOOD)]), SHA, True, "notice"),
    ("same full sha via config.image", js([machine(image=f"{IMG}:{GOOD}")]), SHA, True, "notice"),
    ("same sha, image_ref.tag and config.image agree", js([machine(GOOD, image=f"{IMG}:{GOOD}")]), SHA, True,
     "notice"),
    ("same sha, all checks passing", js([machine(GOOD, checks=[PASS, dict(PASS, name="b", status="PASSING")])]),
     SHA, True, "notice"),
    ("same sha, empty checks list", js([machine(GOOD, checks=[])]), SHA, True, "notice"),
    ("same sha, checks null", js([dict(machine(GOOD), checks=None)]), SHA, True, "notice"),
    ("same sha, state STARTED (case-insensitive)", js([machine(GOOD, state="STARTED")]), SHA, True, "notice"),
    ("same sha, config.image with digest", js([machine(image=f"{IMG}:{GOOD}@sha256:{'a' * 64}")]), SHA, True,
     "notice"),
    ("same sha, registry with port", js([machine(image=f"reg.example:5000/stem-loops:{GOOD}")]), SHA, True,
     "notice"),
    ("same sha, flyctl status shape {Machines: [...]}", js({"Name": "stem-loops", "Machines": [machine(GOOD)]}),
     SHA, True, "notice"),
    ("same sha, destroyed old machine ignored",
     js([machine(f"sha-{OTHER}", state="destroyed"), machine(GOOD)]), SHA, True, "notice"),
    ("same sha, Destroyed (capitalised) old machine ignored",
     js([machine(f"sha-{OTHER}", state="Destroyed"), machine(GOOD)]), SHA, True, "notice"),
    ("same sha, destroying old machine ignored",
     js([machine(f"sha-{OTHER}", state="destroying"), machine(GOOD)]), SHA, True, "notice"),
    ("two started machines on same sha", js([machine(GOOD), machine(GOOD, id="m2")]), SHA, True, "notice"),
    # Machine state not exactly started -> deploy (27A decision 1)
    ("state stopped", js([machine(GOOD, state="stopped")]), SHA, False, "warning"),
    ("state suspended", js([machine(GOOD, state="suspended")]), SHA, False, "warning"),
    ("state failed", js([machine(GOOD, state="failed")]), SHA, False, "warning"),
    ("state created", js([machine(GOOD, state="created")]), SHA, False, "warning"),
    ("state replacing", js([machine(GOOD, state="replacing")]), SHA, False, "warning"),
    ("state starting", js([machine(GOOD, state="starting")]), SHA, False, "warning"),
    ("state padded ' started'", js([machine(GOOD, state=" started")]), SHA, False, "warning"),
    ("state missing", js([nostate(tag=GOOD)]), SHA, False, "warning"),
    ("state null", js([machine(GOOD, state=None)]), SHA, False, "warning"),
    ("state not a string", js([machine(GOOD, state=1)]), SHA, False, "warning"),
    ("one of two machines stopped", js([machine(GOOD), machine(GOOD, id="m2", state="stopped")]), SHA, False,
     "warning"),
    ("one of two machines stopped (order swapped)", js([machine(GOOD, id="m2", state="stopped"), machine(GOOD)]),
     SHA, False, "warning"),
    ("one of two machines failed", js([machine(GOOD), machine(GOOD, id="m2", state="failed")]), SHA, False,
     "warning"),
    ("one of two machines created", js([machine(GOOD), machine(GOOD, id="m2", state="created")]), SHA, False,
     "warning"),
    ("one of two machines replacing", js([machine(GOOD), machine(GOOD, id="m2", state="replacing")]), SHA, False,
     "warning"),
    ("one of two machines suspended", js([machine(GOOD), machine(GOOD, id="m2", state="suspended")]), SHA, False,
     "warning"),
    ("one of two machines starting", js([machine(GOOD), machine(GOOD, id="m2", state="starting")]), SHA, False,
     "warning"),
    ("one of two machines stopping", js([machine(GOOD), machine(GOOD, id="m2", state="stopping")]), SHA, False,
     "warning"),
    ("one of two machines suspending", js([machine(GOOD), machine(GOOD, id="m2", state="suspending")]), SHA, False,
     "warning"),
    ("one of two machines with empty state", js([machine(GOOD), machine(GOOD, id="m2", state="")]), SHA, False,
     "warning"),
    ("second machine Destroyed (ignored, case-insensitive)",
     js([machine(GOOD), machine(GOOD, id="m2", state="Destroyed")]), SHA, True, "notice"),
    # checks not all passing -> deploy
    ("check critical", js([machine(GOOD, checks=[{"name": "c", "status": "critical"}])]), SHA, False, "warning"),
    ("check warning", js([machine(GOOD, checks=[{"name": "c", "status": "warning"}])]), SHA, False, "warning"),
    ("one of two checks critical", js([machine(GOOD, checks=[PASS, {"name": "c", "status": "critical"}])]), SHA,
     False, "warning"),
    ("first of two checks critical", js([machine(GOOD, checks=[{"name": "c", "status": "critical"}, PASS])]), SHA,
     False, "warning"),
    ("check without status", js([machine(GOOD, checks=[{"name": "c"}])]), SHA, False, "warning"),
    ("check status null", js([machine(GOOD, checks=[{"name": "c", "status": None}])]), SHA, False, "warning"),
    ("check entry not an object", js([machine(GOOD, checks=["passing"])]), SHA, False, "warning"),
    ("checks not a list", js([machine(GOOD, checks={"status": "passing"})]), SHA, False, "warning"),
    ("second machine has a critical check",
     js([machine(GOOD), machine(GOOD, id="m2", checks=[{"name": "c", "status": "critical"}])]), SHA, False,
     "warning"),
    # image_ref.tag vs config.image disagree -> deploy (both orders)
    ("image_ref sha-X, config.image deployment-1", js([machine(GOOD, image=f"{IMG}:deployment-1")]), SHA, False,
     "warning"),
    ("image_ref deployment-1, config.image sha-X", js([machine("deployment-1", image=f"{IMG}:{GOOD}")]), SHA, False,
     "warning"),
    ("image_ref sha-X, config.image sha-OTHER", js([machine(GOOD, image=f"{IMG}:sha-{OTHER}")]), SHA, False,
     "warning"),
    ("image_ref sha-OTHER, config.image sha-X", js([machine(f"sha-{OTHER}", image=f"{IMG}:{GOOD}")]), SHA, False,
     "warning"),
    ("empty image_ref.tag, config.image sha-X", js([machine("", image=f"{IMG}:{GOOD}")]), SHA, False, "warning"),
    ("image_ref.tag null, config.image sha-X", js([dict(machine(image=f"{IMG}:{GOOD}"),
                                                       image_ref={"tag": None})]), SHA, True, "notice"),
    # short SHAs: no prefix matching any more (27A decision 1)
    ("short 7-hex deployed tag", js([machine(f"sha-{SHA[:7]}")]), SHA, False, "warning"),
    ("short 12-hex deployed tag", js([machine(f"sha-{SHA[:12]}")]), SHA, False, "warning"),
    ("39-hex deployed tag", js([machine(f"sha-{SHA[:39]}")]), SHA, False, "warning"),
    ("41-hex deployed tag", js([machine(f"sha-{SHA}0")]), SHA, False, "warning"),
    ("short --sha refused (deploy)", js([machine(GOOD)]), SHA[:7], False, "warning"),
    ("short --sha, short tag (deploy)", js([machine(f"sha-{SHA[:7]}")]), SHA[:7], False, "warning"),
    ("41-hex --sha refused", js([machine(GOOD)]), SHA + "0", False, "warning"),
    ("--sha with trailing newline refused", js([machine(GOOD)]), SHA + "\n", False, "warning"),
    ("upper-case --sha refused", js([machine(f"sha-{SHA.upper()}")]), SHA.upper(), False, "warning"),
    ("upper-case tag", js([machine(f"SHA-{SHA.upper()}")]), SHA, False, "warning"),
    ("tag padded with space", js([machine(f" {GOOD}")]), SHA, False, "warning"),
    # different SHA -> deploy
    ("different full sha", js([machine(f"sha-{OTHER}")]), SHA, False, "notice"),
    ("one of two live machines differs", js([machine(GOOD), machine(f"sha-{OTHER}")]), SHA, False, "notice"),
    ("one of two live machines differs (order swapped)",
     js([machine(f"sha-{OTHER}"), machine(GOOD)]), SHA, False, "notice"),
    # missing / unparseable / odd entries -> deploy with warning
    ("empty file (flyctl failed)", "", SHA, False, "warning"),
    ("whitespace only", "  \n", SHA, False, "warning"),
    ("not JSON", "Error: unauthorized", SHA, False, "warning"),
    ("JSON null", "null", SHA, False, "warning"),
    ("JSON object without machines", js({"error": "x"}), SHA, False, "warning"),
    ("empty machine list", "[]", SHA, False, "warning"),
    ("only destroyed machines", js([machine(GOOD, state="destroyed")]), SHA, False, "warning"),
    ("pre-PR default tag deployment-<id>", js([machine("deployment-01JABCDEF")]), SHA, False, "warning"),
    ("no tag and no image", js([machine()]), SHA, False, "warning"),
    ("image without tag", js([machine(image=IMG)]), SHA, False, "warning"),
    ("machine entry not an object", js(["m1"]), SHA, False, "warning"),
    ("[null, good machine]", js([None, machine(GOOD)]), SHA, False, "warning"),
    ("[good machine, null]", js([machine(GOOD), None]), SHA, False, "warning"),
    ("[good machine, string]", js([machine(GOOD), "m2"]), SHA, False, "warning"),
    ("tag with trailing junk", js([machine(f"{GOOD}-dirty")]), SHA, False, "warning"),
    ("one live machine has no sha tag", js([machine(GOOD), machine("deployment-1")]), SHA, False, "warning"),
    ("empty --sha", js([machine(GOOD)]), "", False, "warning"),
    ("None --sha", js([machine(GOOD)]), None, False, "warning"),
    ("non-hex --sha", js([machine(GOOD)]), "g" * 40, False, "warning"),
]


class Decide(unittest.TestCase):
    def test_gone_states_is_exactly_destroyed_and_destroying(self):
        self.assertEqual(dss.GONE_STATES, {"destroyed", "destroying"})

    def test_table(self):
        for label, text, sha, want_skip, want_level in CASES:
            with self.subTest(case=label):
                skip, level, msg = dss.decide(text, sha)
                self.assertEqual(skip, want_skip, msg)
                self.assertEqual(level, want_level, msg)
                if skip:
                    self.assertEqual(msg, f"already deployed {sha}")
                else:
                    self.assertTrue(msg.startswith("deploying"), msg)

    def test_sha_matches_is_exact_equality(self):
        for deployed, wanted, want in (
            (SHA, SHA, True), (OTHER, SHA, False), (SHA[:7], SHA, False), (SHA[:39], SHA, False),
            ("", SHA, False), (SHA, SHA[:7] + OTHER[7:], False),
        ):
            with self.subTest(deployed=deployed, wanted=wanted):
                self.assertEqual(dss.sha_matches(deployed, wanted), want)

    def test_warning_names_the_reason(self):
        for text, needle in (
            (js([machine(GOOD, state="stopped")]), "state 'stopped' is not started"),
            (js([machine(GOOD, checks=[{"name": "c", "status": "critical"}])]), "check 'c' status 'critical'"),
            (js([machine(GOOD, image=f"{IMG}:deployment-1")]), "!= config.image tag 'deployment-1'"),
            (js([None, machine(GOOD)]), "non-object entry None"),
            (js([machine(f"sha-{SHA[:7]}")]), "names no full SHA"),
        ):
            with self.subTest(needle=needle):
                skip, level, msg = dss.decide(text, SHA)
                self.assertEqual((skip, level), (False, "warning"))
                self.assertIn(needle, msg)


class Main(unittest.TestCase):
    def _run(self, text, sha=SHA, write=True):
        with tempfile.TemporaryDirectory() as d:
            mpath = os.path.join(d, "machines.json")
            opath = os.path.join(d, "out")
            if write:
                Path(mpath).write_text(text, encoding="utf-8")
            Path(opath).write_text("earlier=1\n", encoding="utf-8")
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = dss.main(["--sha", sha, "--machines", mpath, "--github-output", opath])
            return rc, buf.getvalue(), Path(opath).read_text(encoding="utf-8")

    def test_skip_writes_output_and_notice(self):
        rc, out, gho = self._run(js([machine(f"sha-{SHA}")]))
        self.assertEqual(rc, 0)
        self.assertEqual(gho, "earlier=1\nskip=true\n")
        self.assertEqual(out.strip(), f"::notice title=deploy skipped::already deployed {SHA}")

    def test_deploy_on_different_sha(self):
        rc, out, gho = self._run(js([machine(f"sha-{OTHER}")]))
        self.assertEqual((rc, gho), (0, "earlier=1\nskip=false\n"))
        self.assertTrue(out.startswith("::notice title=deploy skip check::deploying"), out)

    def test_missing_file_deploys_with_warning(self):
        rc, out, gho = self._run("", write=False)
        self.assertEqual((rc, gho), (0, "earlier=1\nskip=false\n"))
        self.assertIn("::warning title=deploy skip check::cannot read", out)
        self.assertIn("deploying: no Fly machine list", out)
        self.assertNotIn("skip=true", gho)

    def test_unexpected_error_deploys(self):
        orig = dss.decide
        dss.decide = lambda *_: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            rc, out, gho = self._run(js([machine(f"sha-{SHA}")]))
        finally:
            dss.decide = orig
        self.assertEqual((rc, gho), (0, "earlier=1\nskip=false\n"))
        self.assertIn("::warning title=deploy skip check::deploying: skip check error RuntimeError", out)

    def test_usage_error_exits_2(self):
        with redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as cm:
            import contextlib
            with contextlib.redirect_stderr(io.StringIO()):
                dss.main(["--sha", SHA])
        self.assertEqual(cm.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
