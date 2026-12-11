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


def machine(tag=None, image=None, state="started"):
    m = {"id": "m1", "state": state, "config": {}}
    if tag is not None:
        m["image_ref"] = {"registry": "registry.fly.io", "repository": "stem-loops", "tag": tag}
    if image is not None:
        m["config"]["image"] = image
    return m


def js(obj):
    return json.dumps(obj)


# (label, machines_text, sha, want_skip, want_level)
CASES = [
    # same SHA -> skip
    ("same full sha via image_ref.tag", js([machine(f"sha-{SHA}")]), SHA, True, "notice"),
    ("same full sha via config.image", js([machine(image=f"{IMG}:sha-{SHA}")]), SHA, True, "notice"),
    ("same sha, upper-case tag and --sha", js([machine(f"SHA-{SHA.upper()}")]), SHA.upper(), True, "notice"),
    ("same sha, config.image with digest", js([machine(image=f"{IMG}:sha-{SHA}@sha256:{'a' * 64}")]), SHA, True,
     "notice"),
    ("same sha, registry with port", js([machine(image=f"reg.example:5000/stem-loops:sha-{SHA}")]), SHA, True,
     "notice"),
    ("same sha, flyctl status shape {Machines: [...]}", js({"Name": "stem-loops", "Machines": [machine(f"sha-{SHA}")]}),
     SHA, True, "notice"),
    ("same sha, destroyed old machine ignored",
     js([machine(f"sha-{OTHER}", state="destroyed"), machine(f"sha-{SHA}")]), SHA, True, "notice"),
    # short vs full SHA
    ("short 7-hex deployed tag, prefix of --sha", js([machine(f"sha-{SHA[:7]}")]), SHA, True, "notice"),
    ("short 12-hex deployed tag, prefix of --sha", js([machine(f"sha-{SHA[:12]}")]), SHA, True, "notice"),
    ("short deployed tag, not a prefix", js([machine(f"sha-{OTHER[:7]}")]), SHA, False, "notice"),
    ("6-hex deployed tag too short", js([machine(f"sha-{SHA[:6]}")]), SHA, False, "warning"),
    ("short --sha refused (deploy)", js([machine(f"sha-{SHA}")]), SHA[:7], False, "warning"),
    # different SHA -> deploy
    ("different full sha", js([machine(f"sha-{OTHER}")]), SHA, False, "notice"),
    ("one of two live machines differs", js([machine(f"sha-{SHA}"), machine(f"sha-{OTHER}")]), SHA, False, "notice"),
    ("one of two live machines differs (order swapped)",
     js([machine(f"sha-{OTHER}"), machine(f"sha-{SHA}")]), SHA, False, "notice"),
    # missing / unparseable -> deploy with warning
    ("empty file (flyctl failed)", "", SHA, False, "warning"),
    ("whitespace only", "  \n", SHA, False, "warning"),
    ("not JSON", "Error: unauthorized", SHA, False, "warning"),
    ("JSON null", "null", SHA, False, "warning"),
    ("JSON object without machines", js({"error": "x"}), SHA, False, "warning"),
    ("empty machine list", "[]", SHA, False, "warning"),
    ("only destroyed machines", js([machine(f"sha-{SHA}", state="destroyed")]), SHA, False, "warning"),
    ("pre-PR default tag deployment-<id>", js([machine("deployment-01JABCDEF")]), SHA, False, "warning"),
    ("no tag and no image", js([machine()]), SHA, False, "warning"),
    ("image without tag", js([machine(image=IMG)]), SHA, False, "warning"),
    ("machine entry not an object", js(["m1"]), SHA, False, "warning"),
    ("tag with trailing junk", js([machine(f"sha-{SHA}-dirty")]), SHA, False, "warning"),
    ("one live machine has no sha tag", js([machine(f"sha-{SHA}"), machine("deployment-1")]), SHA, False, "warning"),
    ("empty --sha", js([machine(f"sha-{SHA}")]), "", False, "warning"),
    ("non-hex --sha", js([machine(f"sha-{SHA}")]), "g" * 40, False, "warning"),
]


class Decide(unittest.TestCase):
    def test_table(self):
        for label, text, sha, want_skip, want_level in CASES:
            with self.subTest(case=label):
                skip, level, msg = dss.decide(text, sha)
                self.assertEqual(skip, want_skip, msg)
                self.assertEqual(level, want_level, msg)
                if skip:
                    self.assertEqual(msg, f"already deployed {sha.lower()}")

    def test_sha_matches(self):
        for deployed, wanted, want in (
            (SHA, SHA, True), (OTHER, SHA, False), (SHA[:7], SHA, True), (SHA[:39], SHA, True),
            (SHA[:6], SHA, False), (OTHER[:7], SHA, False), ("", SHA, False),
            # reversed prefix: a full deployed SHA never matches a different wanted one
            (SHA, SHA[:7] + OTHER[7:], False),
        ):
            with self.subTest(deployed=deployed, wanted=wanted):
                self.assertEqual(dss.sha_matches(deployed, wanted), want)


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
        self.assertIn("::warning", out)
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
