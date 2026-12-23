"""Tests for scripts/unittest_shard.py and for the CI step that uses it (s29a, CI speed).

The "Script unit tests" step of `python-syntax-and-markers` in .github/workflows/ci.yml runs scripts/test_*.py as N
parallel shards. These tests check that:

  * the shards are a partition: for every N, the N shares are disjoint, together hold every test exactly once
    (duplicate ids included), differ in size by at most one, and do not depend on the order of discovery;
  * --count reports what `unittest discover` itself collects (the real scripts/ suite included), and the digest is
    the same for any discovery order and changes when a test is added, removed or renamed;
  * a module that fails to import still fails a shard (unittest's _FailedTest is a test like any other);
  * --ids lists exactly the tests a shard STARTED, and the shards' lists, sorted, hash to the --count digest;
  * the CI step itself, extracted verbatim from ci.yml and run with bash in a throwaway tree: green only when every
    shard passes, ends in a bare OK and the shards ran exactly the tests a single discover collects. It goes red on a
    failure, an error, a skip, an expected failure, a shard that saw a different set of tests, a count that did not
    see what the shards ran, a missing named file, a total below the floor, a shard that exits non-zero with a clean
    log, a shard whose process renamed a test (same count), and a split that runs one test twice and another never
    (same count and same whole-suite digest: only the started-ids check sees it).

Stdlib only. Run: python3 -m unittest scripts/test_unittest_shard.py
"""
import importlib.util
import os
import random
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HELPER = os.path.join(ROOT, "scripts", "unittest_shard.py")
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
STEP_NAME = "- name: Script unit tests (scripts/test_*.py, stdlib unittest)"


def load():
    spec = importlib.util.spec_from_file_location("unittest_shard", HELPER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


us = load()


def fake(ids):
    """TestCase objects whose id() is each of ids (repeats allowed)."""
    out = []
    for i in ids:
        t = unittest.FunctionTestCase(lambda: None)  # not a module-level TestCase: discovery must not collect it
        t.id = (lambda v: (lambda: v))(i)
        out.append(t)
    return out


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        f.write(textwrap.dedent(text))


def module(n, prefix="test_x", fail=None, skip=None, xfail=None):
    """Source of a test module with n passing tests; fail/skip/xfail: index of a test to make fail/skip/xfail."""
    lines = ["import unittest", "", "", "class T(unittest.TestCase):"]
    for k in range(n):
        if k == skip:
            lines.append("    @unittest.skip('s')")
        if k == xfail:
            lines.append("    @unittest.expectedFailure")
        body = "self.assertTrue(False)" if k in (fail, xfail) else "pass"
        lines += [f"    def {prefix}_{k:03d}(self):", f"        {body}", ""]
    return "\n".join(lines) + "\n"


class ParseShard(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(us.parse_shard("1/4"), (1, 4))
        self.assertEqual(us.parse_shard("4/4"), (4, 4))
        self.assertEqual(us.parse_shard("1/1"), (1, 1))
        self.assertEqual(us.parse_shard("12/12"), (12, 12))

    def test_invalid(self):
        for bad in ("0/4", "5/4", "1/0", "0/0", "-1/4", "1/-4", "a/b", "1/", "/4", "1/4 ", " 1/4", "01/4", "1/04",
                    "1-4", "", None, "1/4/4", "1.0/4", "1\n/4", "1/4\n"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    us.parse_shard(bad)


class Partition(unittest.TestCase):
    def check(self, ids, n):
        tests = fake(ids)
        shares = [us.select(tests, i, n) for i in range(1, n + 1)]
        seen = [id(t) for s in shares for t in s]
        self.assertEqual(sorted(seen), sorted(id(t) for t in tests), "union is not the whole suite exactly once")
        self.assertEqual(len(seen), len(set(seen)), "a test is on two shards")
        sizes = [len(s) for s in shares]
        self.assertLessEqual(max(sizes) - min(sizes), 1, sizes)
        for s in shares:  # discovery order within a shard
            pos = [tests.index(t) for t in s]
            self.assertEqual(pos, sorted(pos))
        return shares

    def test_partition_for_many_sizes(self):
        rng = random.Random(29)
        for total in (0, 1, 2, 3, 4, 5, 7, 8, 9, 31, 208, 631):
            ids = [f"test_m{rng.randrange(9)}.C{rng.randrange(5)}.test_{k}" for k in range(total)]
            for n in range(1, 8):
                with self.subTest(total=total, n=n):
                    self.check(ids, n)

    def test_duplicate_ids_are_each_run_once(self):
        ids = ["a.T.test_1", "a.T.test_1", "a.T.test_1", "b.T.test_2"]
        for n in (1, 2, 3, 4, 5):
            with self.subTest(n=n):
                self.check(ids, n)

    def test_shares_do_not_depend_on_discovery_order(self):
        ids = [f"m{k % 7}.C{k % 3}.test_{k:03d}" for k in range(100)]
        a = fake(ids)
        b = list(a)
        random.Random(1).shuffle(b)
        for i in range(1, 5):
            self.assertEqual({t.id() for t in us.select(a, i, 4)}, {t.id() for t in us.select(b, i, 4)})

    def test_one_module_is_spread_over_every_shard(self):
        ids = [f"test_session_merge.C.test_{k:03d}" for k in range(208)] + [f"test_z.C.test_{k}" for k in range(20)]
        for i in range(1, 5):
            share = us.select(fake(ids), i, 4)
            self.assertEqual(sum(t.id().startswith("test_session_merge.") for t in share), 52)

    def test_out_of_range_shard_refused(self):
        for i, n in ((0, 4), (5, 4), (1, 0)):
            with self.assertRaises(ValueError):
                us.select(fake(["a"]), i, n)

    def test_digest_order_free_and_sensitive_to_the_set(self):
        ids = ["a.T.test_1", "b.T.test_2", "c.T.test_3"]
        d = us.digest(fake(ids))
        self.assertEqual(d, us.digest(fake(list(reversed(ids)))))
        self.assertRegex(d, r"^[0-9a-f]{64}$")
        for other in (ids[:2], ids + ["d.T.test_4"], ["a.T.test_1", "b.T.test_2", "c.T.test_3x"], ids + ["a.T.test_1"]):
            self.assertNotEqual(d, us.digest(fake(other)), other)


class Discovery(unittest.TestCase):
    def test_count_matches_unittest_discover_on_the_real_suite(self):
        want = unittest.TestLoader().discover(os.path.join(ROOT, "scripts"), pattern="test_*.py").countTestCases()
        got = us.discover(os.path.join(ROOT, "scripts"), "test_*.py")
        self.assertEqual(len(got), want)
        self.assertGreater(want, 600)
        self.assertIn("test_unittest_shard.Discovery.test_count_matches_unittest_discover_on_the_real_suite",
                      {t.id() for t in got})

    def test_cli_on_a_tree_with_an_import_error(self):
        with tempfile.TemporaryDirectory() as d:
            s = os.path.join(d, "s")
            write(s, "test_a.py", module(5, "test_a"))
            write(s, "test_b.py", module(3, "test_b"))
            write(s, "test_broken.py", "import does_not_exist_s29a\n")
            write(s, "helper.py", module(4, "test_h"))  # not test_*.py: not collected
            cmd = [sys.executable, "-I", "-u", HELPER]
            out = subprocess.run(cmd + ["--count", "-s", s, "-p", "test_*.py"], capture_output=True, text=True, check=True)
            total, dg = out.stdout.split()
            self.assertEqual(total, "9")
            # R1 fable B2: --count prints the digest of the WHOLE suite (h4: digest(tests[:1]) survived)
            self.assertEqual(dg, us.digest(us.discover(s, "test_*.py")))
            ran, rcs, started = 0, [], []
            for i in (1, 2, 3):
                ids = os.path.join(d, f"ut-{i}.ids")
                p = subprocess.run(cmd + ["--shard", f"{i}/3", "-s", s, "-p", "test_*.py", "--ids", ids],
                                   capture_output=True, text=True)
                with open(ids, encoding="utf-8") as f:
                    mine = f.read().splitlines()
                started += mine
                self.assertEqual(len(mine), 3, mine)
                self.assertEqual(p.stdout, "")
                first = p.stderr.split("\n", 1)[0]
                self.assertRegex(first, rf"^unittest_shard: shard {i}/3 selected 3 of 9 digest {dg}$")
                ran += int(re.search(r"^Ran (\d+) tests? in ", p.stderr, re.M).group(1))
                rcs.append(p.returncode)
                if "test_broken" in p.stderr:
                    self.assertEqual(p.returncode, 1)
                    self.assertNotEqual(p.stderr.rstrip("\n").rsplit("\n", 1)[-1], "OK")
                else:
                    self.assertEqual(p.returncode, 0, p.stderr)
                    self.assertEqual(p.stderr.rstrip("\n").rsplit("\n", 1)[-1], "OK")
            self.assertEqual(ran, 9)
            self.assertEqual(sorted(rcs), [0, 0, 1])
            self.assertIn("unittest.loader._FailedTest.test_broken", started)
            self.assertEqual(us.hashlib.sha256("".join(x + "\n" for x in sorted(started)).encode()).hexdigest(), dg)

    def test_ids_lists_only_the_tests_that_started(self):
        # a class whose setUpClass fails never starts its tests: they must not be in the --ids file
        with tempfile.TemporaryDirectory() as d:
            s = os.path.join(d, "s")
            write(s, "test_a.py", module(3, "test_a"))
            write(s, "test_c.py", "import unittest\n\n\nclass C(unittest.TestCase):\n"
                                  "    @classmethod\n    def setUpClass(cls):\n        raise RuntimeError('no')\n\n"
                                  "    def test_c_1(self):\n        pass\n\n    def test_c_2(self):\n        pass\n")
            ids = os.path.join(d, "ids")
            p = subprocess.run([sys.executable, "-I", "-u", HELPER, "--shard", "1/1", "-s", s, "-p", "test_*.py",
                                "--ids", ids], capture_output=True, text=True)
            self.assertEqual(p.returncode, 1, p.stderr)
            with open(ids, encoding="utf-8") as f:
                self.assertEqual(f.read(), "test_a.T.test_a_000\ntest_a.T.test_a_001\ntest_a.T.test_a_002\n")

    def test_warnings_are_shown_as_python_m_unittest_shows_them(self):
        # R1 fable N4: TextTestRunner(warnings="default"), as unittest.main passes when no -W is given
        with tempfile.TemporaryDirectory() as d:
            s = os.path.join(d, "s")
            write(s, "test_w.py", "import unittest, warnings\n\n\nclass T(unittest.TestCase):\n"
                                  "    def test_w(self):\n        warnings.warn('old_s29a', DeprecationWarning)\n")
            cmd = [sys.executable, "-I", "-u", HELPER, "--shard", "1/1", "-s", s, "-p", "test_*.py"]
            p = subprocess.run(cmd, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn("DeprecationWarning: old_s29a", p.stderr)
            ref = subprocess.run([sys.executable, "-I", "-u", "-m", "unittest", "discover", "-s", s, "-p", "test_*.py"],
                                 capture_output=True, text=True)
            self.assertIn("DeprecationWarning: old_s29a", ref.stderr)

    def test_ids_file_is_created_even_when_the_shard_is_empty(self):
        with tempfile.TemporaryDirectory() as d:
            s = os.path.join(d, "s")
            write(s, "test_a.py", module(1, "test_a"))
            ids = os.path.join(d, "ids")
            p = subprocess.run([sys.executable, "-I", "-u", HELPER, "--shard", "2/2", "-s", s, "-p", "test_*.py",
                                "--ids", ids], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(ids, encoding="utf-8") as f:
                self.assertEqual(f.read(), "")

    def test_cli_refuses_bad_arguments(self):
        cmd = [sys.executable, "-I", "-u", HELPER]
        for args in (["--shard", "0/4"], ["--shard", "5/4"], ["--shard", "x"], [], ["--count", "--shard", "1/2"],
                     ["--count", "--ids", os.devnull]):
            with self.subTest(args=args):
                p = subprocess.run(cmd + args + ["-s", ROOT, "-p", "test_nothing_*.py"], capture_output=True, text=True)
                self.assertEqual(p.returncode, 2, p.stderr)


# ---------------------------------------------------------------- the CI step, run for real
def ci_step():
    """(step text, run-block body) of the Script unit tests step, verbatim from ci.yml."""
    with open(CI_YML, encoding="utf-8") as f:
        lines = f.read().split("\n")
    start = next(i for i, l in enumerate(lines) if l.rstrip() == "  python-syntax-and-markers:")
    end = next(i for i in range(start + 1, len(lines)) if re.match(r"^  [A-Za-z0-9_-]+:\s*$", lines[i]))
    job = lines[start:end]
    s = next(i for i, l in enumerate(job) if l.strip() == STEP_NAME)
    e = next((i for i in range(s + 1, len(job)) if job[i].startswith("      - ")), len(job))
    step = job[s:e]
    r = next(i for i, l in enumerate(step) if l.strip() == "run: |")
    body = []
    for l in step[r + 1:]:
        if l.strip() and not l.startswith("          "):
            break
        body.append(l[10:])
    return "\n".join(step), "\n".join(body).strip("\n") + "\n"


STEP, BODY = ci_step()
FLOOR = int(re.search(r'\[ "\$\{n:-0\}" -ge (\d+) \]', BODY).group(1))
NAMED = re.findall(r"scripts/test_[a-z0-9_]+\.py", BODY.split("; do", 1)[0])


class CiStep(unittest.TestCase):
    """Runs the shipped step under `bash -e` (what Actions uses) in a tree with fixture tests."""

    def tree(self, d, floor, extra=None, helper=None):
        # every named file exists and holds tests; the floor is lowered so a small tree can pass it
        for k, rel in enumerate(NAMED):
            write(d, rel, module(3, f"test_n{k}"))
        with open(HELPER, encoding="utf-8") as f:
            src = f.read()
        write(d, "scripts/unittest_shard.py", helper(src) if helper else src)
        for rel, text in (extra or {}).items():
            write(d, rel, text)
        return BODY.replace(f"-ge {FLOOR} ]", f"-ge {floor} ]").replace(f"(floor {FLOOR})", f"(floor {floor})")

    def run_step(self, extra=None, floor=1, drop=None, helper=None, body=None):
        with tempfile.TemporaryDirectory() as d:
            script = self.tree(d, floor, extra, helper)
            if body:
                script = body(script)
            if drop:
                os.remove(os.path.join(d, drop))
            rt = os.path.join(d, "rt")
            os.mkdir(rt)
            env = dict(os.environ, RUNNER_TEMP=rt)
            bindir = os.path.join(d, "bin")
            os.mkdir(bindir)
            os.symlink(sys.executable, os.path.join(bindir, "python"))  # CI's setup-python provides `python`
            env["PATH"] = bindir + os.pathsep + env.get("PATH", "")
            p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-c", script], cwd=d, env=env,
                               capture_output=True, text=True, timeout=300)
            return p.returncode, p.stdout + p.stderr

    def test_green_tree_passes_and_counts_every_test_once(self):
        rc, out = self.run_step({"scripts/test_more.py": module(7, "test_more")})
        self.assertEqual(rc, 0, out)
        total = 3 * len(NAMED) + 7
        self.assertIn(f"all 4 shards OK: {total} tests, each exactly once", out)
        # R1 fable N6: verbosity=2, so every shard log names each test it ran
        for k in range(7):
            self.assertRegex(out, rf"(?m)^test_more_{k:03d} \(test_more\.T\.test_more_{k:03d}\) \.\.\. ok$")

    def test_floor_is_enforced_on_the_summed_count(self):
        total = 3 * len(NAMED)
        rc, out = self.run_step(floor=total)
        self.assertEqual(rc, 0, out)
        rc, out = self.run_step(floor=total + 1)
        self.assertNotEqual(rc, 0, out)
        self.assertIn(f"only {total} tests ran", out)

    def test_red_on_failure_error_skip_xfail(self):
        for name, src in (("fail", module(5, "test_f", fail=2)), ("skip", module(5, "test_s", skip=1)),
                          ("xfail", module(5, "test_x", xfail=3)), ("error", "import nope_s29a\n"),
                          ("usuccess", "import unittest\nclass T(unittest.TestCase):\n"
                                       "    @unittest.expectedFailure\n    def test_u(self):\n        pass\n")):
            with self.subTest(case=name):
                rc, out = self.run_step({f"scripts/test_bad_{name}.py": src})
                self.assertNotEqual(rc, 0, out)

    def test_red_when_a_shard_sees_a_different_set_of_tests(self):
        # this module grows a test only in the process that runs shard 1: its universe (digest) differs
        src = module(4, "test_v") + textwrap.dedent("""
            import sys
            if "--shard" in sys.argv and sys.argv[sys.argv.index("--shard") + 1].startswith("1/"):
                def test_only_in_shard_1(self):
                    pass
                T.test_only_in_shard_1 = test_only_in_shard_1
            """)
        rc, out = self.run_step({"scripts/test_varies.py": src})
        self.assertNotEqual(rc, 0, out)

    def test_red_when_a_shard_exits_non_zero_with_a_clean_log(self):
        # R1 fable B1: only the --shard 2/ process exits 7 after printing a clean log (bare OK last)
        src = module(4, "test_e") + textwrap.dedent("""
            import atexit, os, sys
            if "--shard" in sys.argv and sys.argv[sys.argv.index("--shard") + 1].startswith("2/"):
                atexit.register(lambda: os._exit(7))
            """)
        rc, out = self.run_step({"scripts/test_exit7.py": src})
        self.assertNotEqual(rc, 0, out)
        self.assertIn("===== shard 2/4: exit 7 =====", out)
        self.assertIn("a shard exited non-zero", out)

    RENAME = module(4, "test_a") + textwrap.dedent("""
        import sys
        if "--shard" in sys.argv and sys.argv[sys.argv.index("--shard") + 1].startswith("2/"):
            T.test_zzz = T.test_a_000
            del T.test_a_000
        """)

    def test_red_when_a_shard_renames_a_test_without_changing_the_count(self):
        # R1 fable B2 fix 1: same count in every process, different ids in shard 2's
        rc, out = self.run_step({"scripts/test_f2.py": self.RENAME})
        self.assertNotEqual(rc, 0, out)
        self.assertIn("shard 2 did not partition the suite --count saw", out)

    def test_started_ids_check_alone_catches_the_rename(self):
        # R1 fable B2 fix 2: with the per-shard digest line gone, the started-ids hash still goes red
        line = next(l for l in BODY.split("\n") if "did not partition the suite" in l)
        rc, out = self.run_step({"scripts/test_f2.py": self.RENAME}, body=lambda b: b.replace(line + "\n", ""))
        self.assertNotEqual(rc, 0, out)
        self.assertIn("are not each test --count saw exactly once", out)

    def test_red_when_the_split_runs_one_test_twice_and_another_never(self):
        # R1 fable B2 fix 2: a select() bug keeps every count and every whole-suite digest; only the ids see it
        def bad_select(src):
            a = "    mine = select(tests, i, n)\n"
            self.assertEqual(src.count(a), 1)
            return src.replace(a, a + "    if i == 2:\n        mine[0] = mine[1]\n")
        rc, out = self.run_step({"scripts/test_more.py": module(9, "test_more")}, helper=bad_select)
        self.assertNotEqual(rc, 0, out)
        self.assertIn("are not each test --count saw exactly once", out)
        self.assertNotIn("did not partition", out)
        self.assertNotIn("a shard exited non-zero", out)

    def test_red_when_the_count_misses_tests_the_shards_run(self):
        src = module(4, "test_c") + textwrap.dedent("""
            import sys
            if "--count" in sys.argv:
                del T.test_c_000
            """)
        rc, out = self.run_step({"scripts/test_counted.py": src})
        self.assertNotEqual(rc, 0, out)

    def test_red_when_a_named_file_is_missing(self):
        for rel in (NAMED[0], NAMED[-1], "scripts/test_unittest_shard.py"):
            with self.subTest(missing=rel):
                rc, out = self.run_step(drop=rel)
                self.assertNotEqual(rc, 0, out)
                self.assertIn(f"missing {rel}", out)

    def test_every_shard_log_is_printed(self):
        rc, out = self.run_step({"scripts/test_more.py": module(9, "test_more")})
        self.assertEqual(rc, 0, out)
        n = int(re.search(r"^SHARDS=([0-9]+)$", BODY, re.M).group(1))
        for i in range(1, n + 1):
            self.assertRegex(out, rf"(?m)^unittest_shard: shard {i}/{n} selected [0-9]+ of [0-9]+ digest [0-9a-f]{{64}}$")
        self.assertEqual(len(re.findall(r"(?m)^Ran [0-9]+ tests? in ", out)), n)


class CiStepText(unittest.TestCase):
    """What the step must keep saying (the fail-closed shape is pinned in test_chord_chip_path_gate.py)."""

    def test_named_files_include_this_file_and_the_helper_runs_from_scripts(self):
        self.assertIn("scripts/test_unittest_shard.py", NAMED)
        self.assertIn("scripts/test_session_merge.py", NAMED)
        self.assertGreaterEqual(len(NAMED), 11)
        self.assertIn("python -I -u scripts/unittest_shard.py --count -s scripts -p 'test_*.py'", BODY)
        self.assertIn("python -I -u scripts/unittest_shard.py --shard \"$i/$SHARDS\" -s scripts -p 'test_*.py'"
                      " --ids \"$RUNNER_TEMP/ut-$i.ids\"", BODY)

    def test_shard_count_is_at_least_two(self):
        self.assertGreaterEqual(int(re.search(r"^SHARDS=([0-9]+)$", BODY, re.M).group(1)), 2)


if __name__ == "__main__":
    unittest.main()
